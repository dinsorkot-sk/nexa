import { AccessError, ConcurrencyError, ValidationError, type FieldDef, type ResolvedModel } from '../contracts/index.js';
import { currentTransactionRoot, defaultsProvider, recordGuards, type EnvImpl, type RecordGuards } from '../orm/env.js';
import { isColumn, type ResolvedField } from '../orm/registry.js';
import { companyValueTableName, quoteIdent } from '../schema/sync.js';
import { assertSystem } from '../services/common.js';
import { currentPolicyIndex, markPolicyDirty, policyIndex, type ModelEntry, type ParentLink, type PolicyIndex, type Referrer } from './lifecycle.js';
import {
  enforceDateLocks, enforceRatchets, limitPeriodLockWait, lockPeriodCreates, lockPeriodMutations, periodNowaitClause, ratchetFields,
  readLockRows, snapshotPeriodScopes,
  type DateLock, type LockSubject,
} from './datelock.js';
import { checkFieldLocks } from './fieldlock.js';
import { takeWriteToken, type TokenGrant } from './token.js';

/*
 * Known limits (ADR 0004 P1, by design; see the ADR notes):
 * - A create token names the model and fields but not a record, so it is only as narrow as the
 *   one-shot rule: the first create of that model inside the token scope consumes it.
 * - Writes the ORM splits per id (monetary / delegated fields on several records) never match a
 *   multi-id token; they fail closed.
 * - Frozen children are one level: each model is frozen only by its own parent's lifecycle, not
 *   transitively through grandparents.
 * - Legacy lifecycle locks only check many2many writes made through the guarded model itself.
 * - Module data loading and uninstall go through the ORM, so they are refused on locked records too
 *   (the policy applies to the superuser): an upgrade that rewrites a posted record fails closed.
 * - Database cascades are checked one level (see checkReferrers).
 */

/** A guarded operation was refused by an `ir.lifecycle` policy. */
export class LifecycleError extends ValidationError {}

type Vals = Record<string, unknown>;
type Field = FieldDef & { name: string; model: string };

const MAGIC = new Set(['id', 'create_date', 'write_date', 'create_uid', 'write_uid', 'parent_path']);
const MAX_ATTEMPTS = 3;

function isBlank(v: unknown): boolean {
  return v === null || v === undefined || v === false || v === '' || (Array.isArray(v) && v.length === 0);
}
function isX2many(f: Field): boolean { return f.type === 'one2many' || f.type === 'many2many'; }
/** A plain stored column the user can write (not delegated, not magic, not x2many). */
function scalarColumn(f: Field | undefined): f is Field {
  return !!f && !f.delegated && !MAGIC.has(f.name) && isColumn(f) && !isX2many(f);
}

/** Collects what a refused operation would need a token to cover. */
class Refusal {
  private readonly reasons = new Map<string, string>();
  private general: string | undefined;
  need(message: string, ...fields: string[]): void {
    this.general ??= message;
    for (const f of fields) if (!this.reasons.has(f)) this.reasons.set(f, message);
  }
  /** Throws unless the token covers every refused field (the message names the first uncovered one). */
  assert(grant: TokenGrant | undefined): void {
    if (this.general === undefined) return;
    if (grant) {
      const uncovered = [...this.reasons].find(([field]) => !grant.fields.has(field));
      if (!uncovered) return;
      throw new LifecycleError(uncovered[1]);
    }
    throw new LifecycleError(this.general);
  }
}

function mapLockError(err: unknown): unknown {
  const code = (err as { code?: string }).code;
  if (code === '55P03') return new ConcurrencyError('The record is locked by another operation; try again', { cause: err });
  if (code === '40P01') return new ConcurrencyError('Concurrent update conflict (deadlock); try again', { cause: err });
  return err;
}
async function lockErrors<T>(fn: () => Promise<T>): Promise<T> {
  try { return await fn(); } catch (err) { throw mapLockError(err); }
}

/**
 * Locks the parents' rows FOR NO KEY UPDATE (parents before children, ids ascending): a concurrent
 * transition of a parent takes FOR UPDATE, so it either waits for this operation or is seen by it.
 * NO KEY UPDATE (not SHARE) because two line edits of one document would otherwise both hold SHARE and
 * then deadlock when the stored-compute recompute updates the parent row; it serializes line edits per
 * document instead, still allows FK checks (FOR KEY SHARE) of other inserts, and the recompute's own
 * UPDATE needs the same lock level, so no upgrade happens. A NULL state counts as the initial state.
 */
async function lockParents(env: EnvImpl, want: Map<ParentLink, Set<number>>): Promise<Map<ParentLink, Map<number, string | null>>> {
  const out = new Map<ParentLink, Map<number, string | null>>();
  const links = [...want.keys()].sort((a, b) => (a.parentModel + a.field < b.parentModel + b.field ? -1 : 1));
  for (const link of links) {
    const ids = [...want.get(link)!].sort((a, b) => a - b);
    const states = new Map<number, string | null>();
    out.set(link, states);
    if (!ids.length) continue;
    const meta = env.registry.get(link.parentModel);
    const rows = await lockErrors(() => env.db.query<{ id: number; s: string | null }>({
      text: `SELECT t.id, COALESCE(t."${link.policy.stateField}", $2) AS s FROM "${meta.table}" t WHERE t.id = ANY($1) ORDER BY t.id FOR NO KEY UPDATE${periodNowaitClause()}`,
      params: [ids, link.policy.initialState],
    }));
    for (const r of rows) states.set(Number(r.id), r.s);
  }
  return out;
}

function frozenBy(link: ParentLink, states: Map<ParentLink, Map<number, string | null>>, parentId: number | null | undefined): string | null {
  if (parentId === null || parentId === undefined) return null;
  const state = states.get(link)?.get(parentId);
  if (state === null || state === undefined) return null;
  return link.policy.locks.get(state)?.frozenChildren.has(link.field) ? state : null;
}

interface DiffSpec { name: string; value: unknown; always: boolean; json: boolean }
interface RowInfo { id: number; state: string | null; parents: ParentLink[]; parentIds: Map<ParentLink, number | null>; changed: Set<string> }

function diffSpecs(meta: ResolvedModel, vals: Vals, only?: ReadonlySet<string>): DiffSpec[] {
  const out: DiffSpec[] = [];
  for (const [name, value] of Object.entries(vals)) {
    const f = meta.fields.get(name) as Field | undefined;
    if (!scalarColumn(f) || (only && !only.has(name))) continue;
    const blank = value === null || value === undefined || (value === false && f.type !== 'boolean');
    out.push({
      name, always: !!f.translate, json: f.type === 'json',
      value: blank ? null : f.type === 'boolean' ? Boolean(value) : f.type === 'json' ? JSON.stringify(value) : value,
    });
  }
  return out;
}

/**
 * Reads the pre-state of `ids` under row locks (`FOR UPDATE ... ORDER BY id`), after the parents'
 * parent locks. The diff against `vals` runs in SQL (IS DISTINCT FROM), so unchanged values of a
 * full-record save are ignored. A diff that fails on bad input (cast errors) counts as changed; the
 * ORM validates the value properly afterwards.
 */
async function readLocked(
  env: EnvImpl, model: string, entry: ModelEntry, ids: readonly number[], diff: DiffSpec[], newParents: Map<ParentLink, number>,
): Promise<{ rows: RowInfo[]; parentStates: Map<ParentLink, Map<number, string | null>> }> {
  const meta = env.registry.get(model);
  const table = meta.table!;
  const policy = entry.policy;
  const stateCol = policy?.stateField && policy.locks.size ? policy.stateField : null;
  const links = entry.parents;
  const sorted = [...new Set(ids)].sort((a, b) => a - b);
  const select = (withDiff: boolean): { text: string; params: unknown[] } => {
    const params: unknown[] = [sorted];
    const cols = ['t.id'];
    if (stateCol) { params.push(policy!.initialState); cols.push(`COALESCE(t."${stateCol}", $${params.length}) AS "__state"`); }
    links.forEach((l, i) => cols.push(`t."${l.inverse}" AS "__p${i}"`));
    if (withDiff) {
      diff.forEach((d, i) => {
        if (d.always) { cols.push(`true AS "__d${i}"`); return; }
        params.push(d.value);
        cols.push(`(t."${d.name}" IS DISTINCT FROM $${params.length}${d.json ? '::jsonb' : ''}) AS "__d${i}"`);
      });
    }
    return { text: `SELECT ${cols.join(', ')} FROM "${table}" t WHERE t.id = ANY($1) ORDER BY t.id FOR UPDATE${periodNowaitClause()}`, params };
  };
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    let parentStates = new Map<ParentLink, Map<number, string | null>>();
    const want = new Map<ParentLink, Set<number>>(links.map((l) => [l, new Set<number>()]));
    if (links.length) {
      if (sorted.length) {
        const pre = await env.db.query<Record<string, unknown>>({
          text: `SELECT t.id, ${links.map((l, i) => `t."${l.inverse}" AS "__p${i}"`).join(', ')} FROM "${table}" t WHERE t.id = ANY($1) ORDER BY t.id`,
          params: [sorted],
        });
        for (const r of pre) links.forEach((l, i) => { const p = r[`__p${i}`]; if (p !== null && p !== undefined) want.get(l)!.add(Number(p)); });
      }
      for (const [l, p] of newParents) want.get(l)?.add(p);
      parentStates = await lockParents(env, want);
    }
    let raw: Record<string, unknown>[] = [];
    let diffOk = true;
    if (sorted.length) {
      try {
        const q = select(true);
        // savepoint: a cast error in the diff must not abort the surrounding transaction
        raw = diff.length
          ? await env.db.transaction((tx) => tx.query<Record<string, unknown>>({ text: q.text, params: q.params }))
          : await env.db.query<Record<string, unknown>>({ text: q.text, params: q.params });
      } catch (err) {
        const code = String((err as { code?: string }).code ?? '');
        if (!(code.startsWith('22') || code.startsWith('42'))) throw mapLockError(err);
        diffOk = false;
        const q = select(false);
        raw = await lockErrors(() => env.db.query<Record<string, unknown>>({ text: q.text, params: q.params }));
      }
    }
    const stable = raw.every((r) => links.every((l, i) => {
      const p = r[`__p${i}`];
      return p === null || p === undefined || want.get(l)!.has(Number(p));
    }));
    if (!stable) continue; // a child moved to another parent between the first read and the lock: retry
    const rows = raw.map((r): RowInfo => ({
      id: Number(r.id),
      state: stateCol ? (r.__state as string | null) : null,
      parents: links,
      parentIds: new Map(links.map((l, i) => [l, r[`__p${i}`] === null || r[`__p${i}`] === undefined ? null : Number(r[`__p${i}`])])),
      changed: new Set(diff.filter((d, i) => !diffOk || r[`__d${i}`] === true).map((d) => d.name)),
    }));
    return { rows, parentStates };
  }
  throw new ConcurrencyError('The record changed while it was being locked; try again');
}

/** True when a full-record save sends the same id list the record already has. */
async function x2manyUnchanged(env: EnvImpl, meta: ResolvedModel, name: string, ids: readonly number[], value: unknown): Promise<boolean> {
  if (!Array.isArray(value) || !value.every((x) => Number.isInteger(x))) return false;
  const f = meta.fields.get(name)!;
  const want = [...new Set(value as number[])].sort((a, b) => a - b).join(',');
  let rows: { owner: number; id: number }[];
  if (f.type === 'one2many') {
    const co = env.registry.get(f.comodel!);
    rows = await env.db.query({ text: `SELECT t."${f.inverseName}" AS owner, t.id FROM "${co.table}" t WHERE t."${f.inverseName}" = ANY($1)`, params: [[...ids]] });
  } else {
    rows = await env.db.query({ text: `SELECT r."${f.column1}" AS owner, r."${f.column2}" AS id FROM "${f.relationTable}" r WHERE r."${f.column1}" = ANY($1)`, params: [[...ids]] });
  }
  const byOwner = new Map<number, number[]>(ids.map((id) => [id, []]));
  for (const r of rows) byOwner.get(Number(r.owner))?.push(Number(r.id));
  return [...byOwner.values()].every((list) => list.sort((a, b) => a - b).join(',') === want);
}

const lockedMessage = (model: string, id: number, state: string, field: string) =>
  `${model}(${id}) is locked in state '${state}': field '${field}' cannot be changed`;

async function checkExistingDates(
  env: EnvImpl, model: string, ids: readonly number[], locks: readonly DateLock[], vals?: Vals,
): Promise<void> {
  if (!locks.length) return;
  const oldRows = await readLockRows(env, model, ids, locks);
  if (!vals) {
    await enforceDateLocks(env, locks, 'unlink', oldRows);
    return;
  }
  const newRows = oldRows.map((r) => ({ id: r.id, values: { ...r.values, ...vals } }));
  await enforceDateLocks(env, locks, 'write', [...oldRows, ...newRows]);
}

export interface CompanyWriteSnapshot {
  readonly before: readonly LockSubject[];
  readonly checksStoredCompanies: boolean;
}

/** Lock the document first, then any stored values that a move or delete affects. */
async function storedValueCompanies(env: EnvImpl, model: string, ids: readonly number[]): Promise<Map<number, Set<number>>> {
  const meta = env.registry.get(model);
  const byId = new Map<number, Set<number>>();
  if (!ids.length) return byId;
  for (const field of [...(meta.companyDependentFields?.keys() ?? [])].sort()) {
    const table = quoteIdent(companyValueTableName(meta.table!, field));
    const rows = await lockErrors(() => env.db.query<{ record_id: number; company_id: number }>({
      text: `SELECT record_id, company_id FROM ${table}
        WHERE record_id = ANY($1) ORDER BY record_id, company_id FOR UPDATE${periodNowaitClause()}`, params: [ids],
    }));
    for (const { record_id, company_id } of rows) {
      const companies = byId.get(record_id) ?? new Set<number>();
      companies.add(company_id);
      byId.set(record_id, companies);
    }
  }
  return byId;
}

function forStoredCompanies(rows: readonly LockSubject[], companies: ReadonlyMap<number, Set<number>>): LockSubject[] {
  return rows.flatMap((row) => [...(companies.get(row.id!) ?? [])].map((valueCompany) => ({ ...row, valueCompany })));
}

// Reuse the rules already loaded by beforeCreate, even when policy metadata is
// dirty and another lookup would query the DB again.
const createPeriodRules = new WeakMap<object, Map<string, readonly DateLock[]>>();

export async function checkCreatedPeriodRules(env: EnvImpl, model: string, ids: readonly number[]): Promise<void> {
  const root = currentTransactionRoot();
  const rules = root ? createPeriodRules.get(root)?.get(model) : undefined;
  if (!rules?.length || !ids.length) return;
  try {
    const rows = await readLockRows(env, model, ids, rules);
    const companies = await storedValueCompanies(env, model, ids);
    await enforceDateLocks(env, rules, 'create', [...rows, ...forStoredCompanies(rows, companies)]);
  } finally {
    // Do not leave policy reads cached on the returned recordset.
    env.cache.invalidate(model, ids);
  }
}

interface PeriodDependents {
  readonly related: Map<DateLock, Set<number>>;
  /** Direct writes have already passed ORM write access checks. Recheck their persisted condition. */
  readonly written: Map<DateLock, readonly number[]>;
}

function periodDependents(): PeriodDependents {
  return { related: new Map(), written: new Map() };
}

async function collectPeriodDependents(
  env: EnvImpl, index: PolicyIndex, model: string, ids: readonly number[], fields: readonly string[],
  affected: PeriodDependents['related'], deleting?: ReadonlyMap<string, Set<number>>,
): Promise<void> {
  const incoming = index.periodDependencies.get(model);
  const paths = fields.flatMap((field) => incoming?.get(field) ?? []);
  if (!ids.length || !paths.length) return;
  const locked = async (owner: string, field: string, targets: readonly number[], nowait = true): Promise<number[]> => {
    const table = quoteIdent(env.registry.get(owner).table!);
    const rows = await lockErrors(() => env.db.query<{ id: number }>({
      text: `SELECT id FROM ${table} WHERE ${quoteIdent(field)} = ANY($1)
        ORDER BY id FOR UPDATE${nowait ? ' NOWAIT' : periodNowaitClause()}`, params: [targets],
    }));
    return rows.map((row) => row.id);
  };
  // Lock parents before finding their descendants. FK inserts need KEY SHARE,
  // so a new link cannot enter a path once its referenced row is locked.
  // NOWAIT on descendants avoids a cycle with a child edit already locking its parents.
  const roots = await locked(model, 'id', ids, false);
  const reached = new Map<string, number[]>();
  for (const { lock, hops } of paths) {
    let targets = roots;
    let key = '';
    for (const { model: owner, field } of [...hops].reverse()) {
      if (!targets.length) break;
      key += `/${owner}.${field}`;
      const known = reached.get(key);
      targets = known ?? await locked(owner, field, targets);
      if (!known) reached.set(key, targets);
    }
    const pending = affected.get(lock) ?? new Set<number>();
    for (const id of targets) if (!deleting?.get(lock.model)?.has(id)) pending.add(id);
    if (pending.size) affected.set(lock, pending);
  }
}

/** Rows deleted by a nested ORM command already passed its unlink guard. */
export async function checkPeriodDependents(env: EnvImpl, affected: PeriodDependents, allowMissing = false): Promise<void> {
  const check = async (lock: DateLock, ids: readonly number[], related: boolean): Promise<void> => {
    const subjects = await readLockRows(env, lock.model, ids, [lock], allowMissing);
    const existing = subjects.map((subject) => subject.id!);
    if (!existing.length) return;
    if (related && !env.su && (await env.model(lock.model).browse(existing).read(['id'])).length !== existing.length) {
      throw new AccessError('Cannot change the period lock inputs because related records are unavailable');
    }
    const companies = await storedValueCompanies(env, lock.model, existing);
    await enforceDateLocks(env, [lock], 'write', [...subjects, ...forStoredCompanies(subjects, companies)]);
  };
  for (const [lock, ids] of affected.related) await check(lock, [...ids], true);
  for (const [lock, ids] of affected.written) await check(lock, ids, false);
}

export async function checkRecordBeforeWrite(
  env: EnvImpl, model: string, ids: readonly number[], vals: Vals, prepared?: PolicyIndex,
): Promise<PeriodDependents> {
  const affected = periodDependents();
  const installed = recordGuards();
  if (installed === policyGuards) await policyGuards.beforeWrite(env, model, ids, vals, affected, prepared);
  else await installed?.beforeWrite(env, model, ids, vals);
  return affected;
}

/** Load the same policy index used by the write guard, before any optimistic row lock. */
export async function preparePeriodWrite(
  env: EnvImpl, model: string, ids: readonly number[], vals: Vals, prepared?: PolicyIndex,
): Promise<PolicyIndex | undefined> {
  if (recordGuards() !== policyGuards) return undefined;
  const index = prepared ?? await policyIndex(env);
  await preparePeriodRowLock(env, model, ids, () => vals, index);
  return index;
}

/** Pre-lock the calendar scopes before SQL that locks period rows ahead of the write guard. */
export async function preparePeriodRowLock(
  env: EnvImpl, model: string, ids: readonly number[], updates?: (id: number) => Vals | undefined,
  index = currentPolicyIndex(env), nowait = false,
): Promise<void> {
  const periods = index?.periodTargets.get(model);
  if (periods?.length) await lockPeriodMutations(env, [{ periods, ids, updates }], nowait);
}

/** Set the limit before the first row lock, including locks taken by hooks or lifecycle guards. */
export async function beginPeriodMutationWait(
  env: EnvImpl, model: string, fields: readonly string[] = [], compiled?: PolicyIndex, effectTargets: readonly string[] = [],
): Promise<PolicyIndex | undefined> {
  const index = compiled ?? (recordGuards() === policyGuards ? await policyIndex(env) : undefined);
  if (index && (index.periodDeleteTargets.has(model) || index.periodParentTargets.has(model)
    || fields.some(field => index.periodMutationFields.get(model)?.has(field))
    || effectTargets.some(target => index.periodDeleteTargets.has(target) || index.periodParentTargets.has(target)))) {
    await limitPeriodLockWait(env);
  }
  return index;
}

/** Snapshot selectors before the owner write, while deferring selection of the upsert company. */
export async function capturePeriodCompanyWrite(
  env: EnvImpl, model: string, ids: readonly number[], vals: Vals,
): Promise<CompanyWriteSnapshot | undefined> {
  const meta = env.registry.get(model);
  if (!meta.companyDependentFields?.size) return;
  const locks = (await policyIndex(env)).get(model)?.dateLocks.filter((lock) => lock.period && lock.ops.has('write')) ?? [];
  if (!locks.length) return;
  const checksStoredCompanies = locks.some((lock) => lock.reads.some((field) => Object.hasOwn(vals, field)))
    || Object.keys(vals).some((field) => meta.fields.get(field)?.delegated);
  if (!checksStoredCompanies && !Object.keys(vals).some((field) => meta.companyDependentFields!.has(field))) return;
  const rows = await readLockRows(env, model, ids, locks);
  return { before: await snapshotPeriodScopes(env, locks, rows), checksStoredCompanies };
}

/** Called with the same company that will be used by the side-table upsert. */
export async function checkPeriodCompanyValueWrite(
  env: EnvImpl, model: string, ids: readonly number[], valueCompany: number | undefined, op: 'create' | 'write',
  snapshot?: CompanyWriteSnapshot,
): Promise<void> {
  const entry = (await policyIndex(env)).get(model);
  if (entry?.broken) throw new LifecycleError(entry.broken);
  const locks = entry?.dateLocks.filter((lock) => lock.period && lock.ops.has(op)) ?? [];
  if (!locks.length) return;
  const rows = await readLockRows(env, model, ids, locks);
  const subjects = [...(snapshot?.before ?? []), ...rows];
  const companies = snapshot?.checksStoredCompanies ? await storedValueCompanies(env, model, ids) : new Map<number, Set<number>>();
  if (valueCompany !== undefined) {
    for (const id of ids) {
      const owners = companies.get(id) ?? new Set<number>();
      owners.add(valueCompany);
      companies.set(id, owners);
    }
  }
  await enforceDateLocks(env, locks, op, forStoredCompanies(subjects, companies));
}

/** A change to a shared relation is a write on every guarded field backed by the affected link. */
export async function checkPeriodRelationWrite(
  env: EnvImpl, field: ResolvedField, sourceId: number, sourceOp: 'create' | 'write',
  adding: boolean, targetIds: readonly number[] | null,
): Promise<void> {
  if (targetIds?.length === 0) return;
  const index = await policyIndex(env);
  const entries = (index.periodRelations.get(field.relationTable!) ?? []).map((side) => {
    const entry = index.get(side.model);
    const op = side.ownerColumn === field.column1 ? sourceOp : 'write';
    return { ...side, op, broken: entry?.broken, locks: entry?.dateLocks.filter((lock) => lock.period) ?? [] };
  });
  if (!entries.some((side) => side.broken || side.locks.some((lock) => lock.ops.has(side.op)))) return;
  // Lock the source even if only the other side has a policy. This blocks new
  // links competing with a clear through the FK on the source row.
  const source = quoteIdent(env.registry.get(field.model).table!);
  await lockErrors(() => env.db.query({ text: `SELECT id FROM ${source} WHERE id = $1 FOR UPDATE${periodNowaitClause()}`, params: [sourceId] }));
  const c1 = quoteIdent(field.column1!);
  const c2 = quoteIdent(field.column2!);
  const rel = quoteIdent(field.relationTable!);
  const rows = await lockErrors(() => env.db.query<{ id: number }>({
    text: `SELECT ${c2} AS id FROM ${rel} WHERE ${c1} = $1${targetIds ? ` AND ${c2} = ANY($2)` : ''} ORDER BY ${c2} FOR UPDATE${periodNowaitClause()}`,
    params: targetIds ? [sourceId, targetIds] : [sourceId],
  }));
  const current = new Set(rows.map((row) => row.id));
  const changed = adding ? [...new Set(targetIds)].filter((id) => !current.has(id)) : [...current];
  if (!changed.length) return;
  for (const model of [...new Set(entries.map((side) => side.model))].sort()) {
    const sides = entries.filter((side) => side.model === model);
    const locks = sides[0]!.locks;
    const active = sides.filter((side) => side.broken || locks.some((lock) => lock.ops.has(side.op)));
    if (!active.length) continue;
    const byOp = (op: 'create' | 'write') => new Set(active.filter((side) => side.op === op)
      .flatMap((side) => side.ownerColumn === field.column1 ? [sourceId] : changed));
    const createIds = byOp('create');
    const writeIds = byOp('write');
    const ids = [...new Set([...createIds, ...writeIds])].sort((a, b) => a - b);
    const oldRows = await lockErrors(() => readLockRows(env, model, ids, locks));
    const reverseIds = active.some((side) => side.ownerColumn !== field.column1) ? changed : [];
    if (!env.su && reverseIds.length && (await env.model(model).browse(reverseIds).read(['id'])).length !== reverseIds.length) {
      throw new AccessError('Cannot change the relation because related records are unavailable');
    }
    if (sides[0]!.broken) throw new LifecycleError(sides[0]!.broken!);
    const newRows = oldRows.map((row) => {
      const values = { ...row.values };
      for (const side of sides) {
        const links = values[side.field];
        if (!Array.isArray(links)) continue;
        const fromSource = side.ownerColumn === field.column1;
        if (fromSource ? row.id !== sourceId : !changed.includes(row.id!)) continue;
        const affected = new Set(fromSource ? changed : [sourceId]);
        values[side.field] = adding ? [...new Set([...links, ...affected])] : links.filter((id) => !affected.has(id));
      }
      return { ...row, values };
    });
    const changesPeriod = sides.some((side) => locks.some((lock) => lock.reads.includes(side.field)));
    const companies = changesPeriod ? await storedValueCompanies(env, model, ids) : new Map<number, Set<number>>();
    const creations = newRows.filter((row) => createIds.has(row.id!));
    const writes = [...oldRows, ...newRows].filter((row) => writeIds.has(row.id!));
    await enforceDateLocks(env, locks, 'create', [...creations, ...forStoredCompanies(creations, companies)]);
    await enforceDateLocks(env, locks, 'write', [...writes, ...forStoredCompanies(writes, companies)]);
  }
}

export const policyGuards = {
  async beforeCreate(env, model, vals, effective) {
    const index = await policyIndex(env);
    const meta = env.registry.get(model);
    await beginPeriodMutationWait(env, model, [
      ...(effective ?? vals).flatMap(row => Object.keys(row)), ...Object.values(meta.def.delegates ?? {}),
    ], index);
    const periods = index.periodTargets.get(model);
    if (periods?.length) await lockPeriodCreates(env, periods, effective ?? vals);
    const entry = index.get(model);
    const root = currentTransactionRoot();
    const remembered = root ? createPeriodRules.get(root) : undefined;
    remembered?.delete(model);
    if (!entry) return;
    if (entry.broken) throw new LifecycleError(entry.broken);
    // values injected by the caller's context (default_<field>) or by stored ir.default rows are the
    // caller's choice, not the field's own default: they count as explicitly supplied
    const stored = entry.policy && (entry.policy.transitionOnly.size || entry.policy.engineFields.size)
      ? await defaultsProvider()?.(env, model) : undefined;
    const periodLocks = entry.dateLocks.filter((lock) => lock.period);
    const conditional = periodLocks.filter((lock) => lock.when && lock.ops.has('create'));
    if (root && conditional.length) {
      const models = remembered ?? new Map<string, readonly DateLock[]>();
      models.set(model, conditional);
      createPeriodRules.set(root, models);
    }
    for (let i = 0; i < vals.length; i++) {
      const raw = vals[i]!;
      const eff = effective?.[i] ?? raw;
      const grant = takeWriteToken(env, 'create', model, []);
      const refusal = new Refusal();
      const policy = entry.policy;
      if (policy) {
        if (policy.stateField && eff[policy.stateField] !== policy.initialState) {
          refusal.need(`${model}: a new record must start in state '${policy.initialState}'`, policy.stateField);
        }
        for (const name of Object.keys(raw)) {
          if (name === policy.stateField || !meta.fields.has(name) || isBlank(raw[name])) continue;
          if (policy.transitionOnly.has(name)) refusal.need(`${model}: field '${name}' can only be set by a transition`, name);
          else if (policy.engineFields.has(name)) refusal.need(`${model}: field '${name}' is maintained by the engine`, name);
        }
        for (const name of [...policy.transitionOnly, ...policy.engineFields]) {
          if (name === policy.stateField || Object.hasOwn(raw, name) || isBlank(eff[name])) continue;
          if (Object.hasOwn(env.context, 'default_' + name) || stored?.has(name)) {
            refusal.need(`${model}: field '${name}' cannot be set through a context or stored default`, name);
          }
        }
      }
      if (entry.parents.length) {
        const want = new Map<ParentLink, Set<number>>();
        const newParents = new Map<ParentLink, number>();
        for (const link of entry.parents) {
          const p = eff[link.inverse];
          if (Number.isInteger(p) && (p as number) > 0) { want.set(link, new Set([p as number])); newParents.set(link, p as number); }
        }
        if (want.size) {
          const states = await lockParents(env, want);
          for (const [link, p] of newParents) {
            const state = frozenBy(link, states, p);
            if (state !== null) {
              refusal.need(`${model}: cannot add rows to ${link.parentModel}(${p}) in state '${state}' (its '${link.field}' are frozen)`,
                link.inverse, ...Object.keys(raw).filter((n) => !isBlank(raw[n])));
            }
          }
        }
      }
      if (periodLocks.length) await enforceDateLocks(env, periodLocks, 'create', [{ values: eff }]);
      refusal.assert(grant);
    }
    const legacyLocks = entry.dateLocks.filter((lock) => !lock.period);
    if (legacyLocks.length) {
      await enforceDateLocks(env, legacyLocks, 'create', vals.map((raw, i) => ({ values: effective?.[i] ?? raw })));
    }
  },

  async beforeWrite(env, model, ids, vals, dependents?: PeriodDependents, prepared?: PolicyIndex) {
    const index = prepared ?? await policyIndex(env);
    if (!prepared) await preparePeriodRowLock(env, model, ids, () => vals, index);
    const entry = index.get(model);
    const checkDependents = async () => {
      if (!dependents || !index.periodDependencies.has(model)) return;
      await collectPeriodDependents(env, index, model, ids, Object.keys(vals), dependents.related);
      await checkPeriodDependents(env, dependents);
    };
    if (entry?.broken) throw new LifecycleError(entry.broken);
    const ratchets = ratchetFields(env.registry, model);
    if (!entry) {
      if (ratchets.length) await enforceRatchets(env, model, ratchets, ids, vals);
      await checkDependents();
      return;
    }
    const meta = env.registry.get(model);
    const policy = entry.policy;
    const grant = takeWriteToken(env, 'write', model, ids);
    const guarded = new Set<string>([...(policy?.transitionOnly ?? []), ...(policy?.engineFields ?? [])]);
    const lockedModel = !!policy && policy.locks.size > 0;
    const keys = Object.keys(vals).filter((k) => {
      const f = meta.fields.get(k) as Field | undefined;
      return !!f && !f.delegated && !MAGIC.has(k);
    });
    const touchesRatchet = keys.some((k) => ratchets.includes(k));
    let refusal: Refusal | undefined;
    if (lockedModel || entry.parents.length || keys.some((k) => guarded.has(k)) || touchesRatchet) {
      // Ratchet checks must observe the row after acquiring its lock. readLocked follows the global
      // parent-before-child order, and the lock remains held through the ORM write.
      const full = lockedModel || entry.parents.length > 0 || touchesRatchet;
      const diff = diffSpecs(meta, vals, full ? undefined : guarded);
      const x2m = keys.filter((k) => isX2many(meta.fields.get(k) as Field) && (full || guarded.has(k)));
      const newParents = new Map<ParentLink, number>();
      for (const link of entry.parents) {
        const p = vals[link.inverse];
        if (Number.isInteger(p) && (p as number) > 0) newParents.set(link, p as number);
      }
      const { rows, parentStates } = await readLocked(env, model, entry, ids, diff, newParents);
      if (ratchets.length) await enforceRatchets(env, model, ratchets, ids, vals);

      const changedX2m = new Set<string>();
      for (const k of x2m) if (!(await x2manyUnchanged(env, meta, k, rows.map((r) => r.id), vals[k]))) changedX2m.add(k);

      refusal = new Refusal();
      for (const row of rows) {
        const lock = policy && row.state !== null ? policy.locks.get(row.state) : undefined;
        const changed = [...row.changed, ...changedX2m];
        for (const name of changed) {
          if (policy?.stateField === name) {
            refusal.need(`${model}(${row.id}): field '${name}' can only be changed by a transition`, name);
          } else if (policy?.transitionOnly.has(name)) {
            refusal.need(`${model}(${row.id}): field '${name}' can only be changed by a transition`, name);
          } else if (policy?.engineFields.has(name)) {
            refusal.need(`${model}(${row.id}): field '${name}' is maintained by the engine`, name);
          } else if (lock && !lock.writable.has(name) && !lock.frozenChildren.has(name)) {
            refusal.need(lockedMessage(model, row.id, row.state!, name), name);
          }
        }
        if (entry.parents.length && changed.length) {
          for (const link of entry.parents) {
            const targets = new Set<number>();
            const current = row.parentIds.get(link);
            if (current !== null && current !== undefined) targets.add(current);
            const moved = newParents.get(link);
            if (moved !== undefined && row.changed.has(link.inverse)) targets.add(moved);
            for (const p of targets) {
              const state = frozenBy(link, parentStates, p);
              if (state !== null) {
                refusal.need(`${model}(${row.id}): '${link.field}' of ${link.parentModel}(${p}) are frozen in state '${state}'`, ...changed);
              }
            }
          }
        }
      }
    }
    // Once normal document/parent locks are held, prefer the period's refusal message
    // when both the lifecycle and the period prohibit the write.
    const periodLocks = entry.dateLocks.filter((lock) => lock.period);
    await checkExistingDates(env, model, ids, periodLocks, vals);
    refusal?.assert(grant);
    await checkExistingDates(env, model, ids, entry.dateLocks.filter((lock) => !lock.period), vals);
    await checkFieldLocks(env, model, ids, vals, entry.fieldLocks);
    await checkDependents();
    // The proposed values were checked above. Recheck after coercion and rounding
    // when a write may change a conditional lock's inputs.
    for (const lock of periodLocks) {
      if (lock.when && lock.ops.has('write') && lock.reads.some((field) => Object.hasOwn(vals, field))) {
        dependents?.written.set(lock, ids);
      }
    }
  },

  async beforeUnlink(env, model, ids) {
    if (model === 'ir.lifecycle' || model === 'ir.date.lock' || model === 'ir.field.lock') {
      await assertSystem(env);
      markPolicyDirty(env);
      return;
    }
    const index = await policyIndex(env);
    await preparePeriodRowLock(env, model, ids, undefined, index);
    const referrers = index.referrers.get(model);
    if (referrers) await checkReferrers(env, model, referrers, ids);
    const entry = index.get(model);
    if (!entry) return;
    if (entry.broken) throw new LifecycleError(entry.broken);
    const policy = entry.policy;
    const grant = takeWriteToken(env, 'unlink', model, ids);
    let refusal: Refusal | undefined;
    if ((policy && policy.locks.size > 0) || entry.parents.length) {
      const { rows, parentStates } = await readLocked(env, model, entry, ids, [], new Map());
      refusal = new Refusal();
      for (const row of rows) {
        const lock = policy && row.state !== null ? policy.locks.get(row.state) : undefined;
        if (lock && !lock.unlink) refusal.need(`${model}(${row.id}) cannot be deleted in state '${row.state}'`);
        for (const link of entry.parents) {
          const p = row.parentIds.get(link);
          const state = frozenBy(link, parentStates, p);
          if (state !== null) refusal.need(`${model}(${row.id}): '${link.field}' of ${link.parentModel}(${p}) are frozen in state '${state}'`);
        }
      }
    }
    await checkExistingDates(env, model, ids, entry.dateLocks.filter((lock) => lock.period));
    refusal?.assert(grant);
    await checkExistingDates(env, model, ids, entry.dateLocks.filter((lock) => !lock.period));
  },

  async copyExcluded(env, model) {
    const policy = (await policyIndex(env)).get(model)?.policy;
    if (!policy) return undefined;
    return new Set([...(policy.stateField ? [policy.stateField] : []), ...policy.transitionOnly, ...policy.engineFields]);
  },
} satisfies RecordGuards;

async function checkPeriodOwnerUnlink(env: EnvImpl, model: string, ids: readonly number[], locks: readonly DateLock[]): Promise<void> {
  const relevant = locks.filter((lock) => lock.ops.has('unlink'));
  if (!ids.length || !relevant.length) return;
  const rows = await readLockRows(env, model, ids, relevant);
  const companies = await storedValueCompanies(env, model, ids);
  await enforceDateLocks(env, relevant, 'unlink', [...rows, ...forStoredCompanies(rows, companies)]);
}

/** Run after unlink automations so their changes are considered before the FK acts. */
export async function checkPeriodDeleteEffects(env: EnvImpl, model: string, ids: readonly number[]): Promise<PeriodDependents> {
  const dependents = periodDependents();
  if (model === 'ir.lifecycle' || model === 'ir.date.lock' || model === 'ir.field.lock') return dependents;
  const index = await policyIndex(env);
  const entry = index.get(model);
  if (entry?.broken) throw new LifecycleError(entry.broken);
  await checkPeriodReferrers(env, index, model, ids, dependents);
  if (env.registry.get(model).companyDependentFields?.size) {
    await checkPeriodOwnerUnlink(env, model, ids, entry?.dateLocks.filter((lock) => lock.period) ?? []);
  }
  return dependents;
}

/** Inspect the same FK changes the database will make, including cascades through unguarded models. */
async function checkPeriodReferrers(
  env: EnvImpl, index: PolicyIndex, model: string, ids: readonly number[], dependents: PeriodDependents,
): Promise<void> {
  if (!index.periodReferrers.has(model)) return;
  const deleting = new Map<string, Set<number>>();
  const clearing = new Map<string, Map<number, Vals>>();
  const clearingCompanyValues = new Map<string, Map<number, Set<number>>>();
  const queue = [{ model, ids }];
  for (const target of queue) {
    const seen = deleting.get(target.model) ?? new Set<number>();
    const fresh = target.ids.filter((id) => !seen.has(id));
    if (!fresh.length) continue;
    for (const id of fresh) seen.add(id);
    deleting.set(target.model, seen);
    const edges = index.periodReferrers.get(target.model);
    if (!edges?.length) continue;
    // Lock the referenced rows first so another transaction cannot attach a new FK
    // between the scan and DELETE. The child locks stabilize the rows we inspect.
    const table = quoteIdent(env.registry.get(target.model).table!);
    await preparePeriodRowLock(env, target.model, fresh, undefined, index, true);
    // A transition can already hold a referring document and be about to ask
    // for our period key. Abort this delete on contention so rollback frees it.
    const waitClause = index.periodDeleteTargets.has(model) ? ' NOWAIT' : periodNowaitClause();
    await lockErrors(() => env.db.query({
      text: `SELECT id FROM ${table} WHERE id = ANY($1) ORDER BY id FOR UPDATE${waitClause}`, params: [fresh],
    }));
    for (const edge of edges) {
      const source = quoteIdent(env.registry.get(edge.model).table!);
      const relation = edge.relation;
      const lockRows = !index.periodTargets.has(edge.model) || !!relation;
      const rows = await lockErrors(() => env.db.query<{ id: number; company_id?: number }>({
        text: relation
          ? `SELECT owner.id${relation.companyValues ? ', rel.company_id' : ''} FROM ${source} owner
            JOIN ${quoteIdent(relation.table)} rel ON rel.${quoteIdent(relation.ownerColumn)} = owner.id
            WHERE rel.${quoteIdent(relation.targetColumn)} = ANY($1)
            ORDER BY owner.id, rel.${quoteIdent(relation.companyValues ? 'company_id' : relation.targetColumn)} FOR UPDATE OF owner, rel${waitClause}`
          : `SELECT id FROM ${source} WHERE ${quoteIdent(edge.field)} = ANY($1) ORDER BY id${lockRows ? ` FOR UPDATE${waitClause}` : ''}`,
        params: [fresh],
      }));
      if (!rows.length) continue;
      if (edge.cascade) {
        queue.push({ model: edge.model, ids: rows.map((row) => Number(row.id)) });
      } else if (relation?.companyValues) {
        const byId = clearingCompanyValues.get(edge.model) ?? new Map<number, Set<number>>();
        for (const row of rows) {
          const id = Number(row.id);
          const companies = byId.get(id) ?? new Set<number>();
          companies.add(Number(row.company_id));
          byId.set(id, companies);
        }
        clearingCompanyValues.set(edge.model, byId);
      } else {
        const byId = clearing.get(edge.model) ?? new Map<number, Vals>();
        for (const row of rows) {
          const id = Number(row.id);
          const changes = byId.get(id) ?? {};
          if (!relation) changes[edge.field] = null;
          byId.set(id, changes);
        }
        clearing.set(edge.model, byId);
      }
    }
  }

  // The referenced rows already stabilize the FK scan. Acquire all discovered
  // calendar keys before locking the affected period rows, including cascades.
  await lockPeriodMutations(env, [...index.periodTargets].flatMap(([target, periods]) => {
    const deleted = deleting.get(target);
    const updates = clearing.get(target);
    const ids = [...new Set([...(deleted ?? []), ...(updates?.keys() ?? [])])];
    return ids.length ? [{ periods, ids, updates: (id: number) => deleted?.has(id) ? undefined : updates?.get(id) }] : [];
  }), true);

  for (const [owner, byId] of clearing) {
    const byField = new Map<string, number[]>();
    for (const [id, vals] of byId) {
      if (deleting.get(owner)?.has(id)) continue;
      for (const field of Object.keys(vals)) {
        const rows = byField.get(field) ?? [];
        rows.push(id);
        byField.set(field, rows);
      }
    }
    for (const [field, rows] of byField) await collectPeriodDependents(env, index, owner, rows, [field], dependents.related, deleting);
  }
  await checkPeriodDependents(env, dependents);

  const explicit = new Set(ids);
  for (const affected of new Set([...deleting.keys(), ...clearing.keys(), ...clearingCompanyValues.keys()])) {
    const entry = index.get(affected);
    const locks = entry?.dateLocks.filter((lock) => lock.period) ?? [];
    const deletions = deleting.get(affected);
    const updates = clearing.get(affected);
    const companyUpdates = clearingCompanyValues.get(affected);
    const deleted = entry?.broken || locks.some((lock) => lock.ops.has('unlink'))
      ? [...(deletions ?? [])].filter((id) => affected !== model || !explicit.has(id)) : [];
    const cleared = entry?.broken || locks.some((lock) => lock.ops.has('write'))
      ? [...new Set([...(updates?.keys() ?? []), ...(companyUpdates?.keys() ?? [])])].filter((id) => !deletions?.has(id)) : [];
    const affectedIds = [...deleted, ...cleared];
    if (!affectedIds.length) continue;
    if (!env.su && (await env.model(affected).browse(affectedIds).read(['id'])).length !== affectedIds.length) {
      throw new AccessError('Cannot delete the record because related records are unavailable');
    }
    if (entry?.broken) throw new LifecycleError(entry.broken);
    await checkPeriodOwnerUnlink(env, affected, deleted, locks);
    const oldRows = await readLockRows(env, affected, cleared, locks);
    const newRows = oldRows.map((row) => ({ ...row, values: { ...row.values, ...updates?.get(row.id!) } }));
    const moved = newRows.filter((row, i) => locks.some((lock) => lock.reads.some((name) =>
      row.values[name] !== oldRows[i]!.values[name]))).map((row) => row.id!);
    const companies = await storedValueCompanies(env, affected, moved);
    for (const [id, touched] of companyUpdates ?? []) {
      companies.set(id, new Set([...(companies.get(id) ?? []), ...touched]));
    }
    const subjects = [...oldRows, ...newRows];
    await enforceDateLocks(env, locks, 'write', [...subjects, ...forStoredCompanies(subjects, companies)]);
  }
}

/**
 * Deleting a master record cascades / nulls many2one columns at the database level, bypassing the ORM
 * guards. Refuse when that would delete or change a row that is locked (or a frozen child of a locked
 * parent). Direct references only: a chain of cascades through unlocked intermediate rows is not followed.
 */
async function checkReferrers(env: EnvImpl, master: string, referrers: readonly Referrer[], ids: readonly number[]): Promise<void> {
  for (const r of referrers) {
    const table = env.registry.get(r.model).table!;
    const sf = r.policy.stateField!;
    let rows: { id: number }[];
    if (r.via) {
      const states = [...r.policy.locks].filter(([, l]) => l.frozenChildren.has(r.via!.field)).map(([s]) => s);
      if (!states.length) continue;
      const parent = env.registry.get(r.via.parentModel).table!;
      rows = await env.db.query({
        text: `SELECT t.id FROM "${table}" t JOIN "${parent}" p ON p.id = t."${r.via.inverse}"
          WHERE t."${r.field}" = ANY($1) AND COALESCE(p."${sf}", $2) = ANY($3) LIMIT 1`,
        params: [[...ids], r.policy.initialState, states],
      });
    } else {
      const states = [...r.policy.locks].filter(([, l]) => (r.cascade ? !l.unlink : !l.writable.has(r.field))).map(([s]) => s);
      if (!states.length) continue;
      rows = await env.db.query({
        text: `SELECT t.id FROM "${table}" t WHERE t."${r.field}" = ANY($1) AND COALESCE(t."${sf}", $2) = ANY($3) LIMIT 1`,
        params: [[...ids], r.policy.initialState, states],
      });
    }
    if (rows.length) {
      throw new LifecycleError(`${master} cannot be deleted: a locked ${r.model} record references it through '${r.field}' (${r.cascade ? 'delete' : 'clear'} cascade)`);
    }
  }
}
