import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { AccessError, ConcurrencyError, ValidationError, type AccessRule, type FieldDef, type ModelDef, type Recordset, type Registry } from '../contracts/index.js';
import { createExpressionHelpers, evaluateExpression, extractDependencies, isHelperName, parseExpression, type ExprNode, type ExprValue } from '../expr/index.js';
import { evaluateEnvExpression, ExpressionError } from '../orm/expr-helpers.js';
import { currentTransactionRoot, type EnvImpl } from '../orm/env.js';
import { quoteIdent } from '../schema/sync.js';
import { isColumn } from '../orm/registry.js';
import { userSecurity } from '../security/access.js';
import { assertSystem } from '../services/common.js';
import { jsonValue } from '../services/record-scope.js';
import { assertPolicyTarget, markPolicyDirty } from './lifecycle.js';

/*
 * ADR 0004 P3: `ir.date.lock` (period locks) and field ratchets.
 *
 * - `hard` binds EVERYONE: users, managers, the superuser, sudo envs and write tokens (transitions).
 * - `soft` binds everyone except the superuser / sudo envs and callers in `bypass_groups`. Internal
 *   sudo operations (stored recomputes, automations that sudo) therefore count as superuser for soft locks.
 * - Legacy `when`, `hard` and `soft` are trusted admin configuration (like record rules): they are evaluated
 *   with a sudo env so a caller's ACL gaps on company / settings records cannot weaken the lock or make
 *   it fail. Only the lock decision leaks (a refusal message names the model and the locked date).
 * - Expressions may follow many2one chains (`x_company_id.x_hard_lock_date`), not x2many fields.
 * - A metadata period is a hard lock. Its interval is [from, to), with exactly one
 *   matching row required by default. A shared advisory lock protects the full
 *   match predicate from inserts, moves and closure without granting access to the period.
 *   Its condition is evaluated from explicit stored fields and deterministic helpers.
 * - Both the old and the new values of a write are checked; a record without a date is never locked.
 *   Datetimes are compared by their UTC date.
 */

export class DateLockError extends ValidationError {}

export type DateLockOp = 'create' | 'write' | 'unlink';
const OPS: readonly DateLockOp[] = ['create', 'write', 'unlink'];
const MAX_PATHS = 16;
const MAX_DEPTH = 4;
const MAX_GROUPS = 50;
const MAX_MESSAGE = 500;

/**
 * Period selector metadata names the period model, company and branch paths on the
 * document, and the branch/start/end/closed columns on the period. Company ownership
 * on the period always comes from the model's standard company column.
 */
export interface PeriodLock {
  readonly model: string;
  readonly table: string;
  readonly company: string;
  readonly branch: string;
  readonly companyField: string;
  readonly branchField: string;
  readonly fromField: string;
  readonly toField: string;
  readonly closedField: string;
  readonly allowMissing: boolean;
}

/** Compiled `ir.date.lock` row. */
export interface DateLock {
  readonly id: number | undefined;
  readonly model: string;
  readonly field: string;
  readonly datetime: boolean;
  readonly period: PeriodLock | null;
  readonly message: string | null;
  readonly when: string | null;
  readonly hard: string | null;
  readonly soft: string | null;
  readonly bypass: ReadonlySet<string>;
  readonly ops: ReadonlySet<DateLockOp>;
  /** field names the guard must read from the existing record (roots of every path, plus the date) */
  readonly reads: readonly string[];
  /** Every path read by the lock, including selectors and expression dependencies. */
  readonly paths: readonly string[];
}

export interface DateLockRow {
  id?: number;
  model: string;
  date: string;
  when: string | null;
  hard: string | null;
  soft: string | null;
  bypass_groups: unknown;
  ops: unknown;
  active?: boolean | null;
  period?: unknown;
  message?: string | null;
}

export const dateLockModels: ModelDef[] = [
  {
    name: 'ir.date.lock', origin: 'module', module: 'base', order: 'model asc, id asc', recName: 'model', description: 'Date Lock',
    fields: {
      model: { type: 'char', required: true, string: 'Model', help: 'Technical name of the model whose records are locked by date' },
      date: { type: 'char', required: true, string: 'Date Field', help: 'Stored date / datetime field of the model holding the record date' },
      when: { type: 'text', string: 'When', help: 'Optional NX-Expr; the lock only applies to records for which it is true (e.g. state == \'posted\')' },
      hard: { type: 'text', string: 'Hard Lock Date', help: 'NX-Expr yielding a date (e.g. x_company_id.x_hard_lock_date); records dated on or before it cannot be created, changed or deleted by anyone' },
      soft: { type: 'text', string: 'Soft Lock Date', help: 'NX-Expr yielding a date; like the hard lock, but the superuser and the bypass groups are exempt' },
      bypass_groups: { type: 'json', string: 'Bypass Groups', help: 'List of group codes exempt from the soft lock' },
      ops: { type: 'json', string: 'Operations', help: 'Subset of ["create","write","unlink"]; empty means all' },
      active: { type: 'boolean', default: true },
      period: { type: 'json', string: 'Period selector', help: 'Hard lock by company, branch and date. Set missing to "allow" to allow a write when there is no matching period.' },
      message: { type: 'char', string: 'Refusal message', help: 'Custom message if a write is blocked' },
    },
    constraints: [{ name: 'ir_date_lock_valid', check: checkDateLockRecords }],
  },
];

export const dateLockAccess: AccessRule[] = [
  { model: 'ir.date.lock', group: 'base.group_system', perms: { read: true, write: true, create: true, unlink: true } },
];

function plainStored(field: FieldDef): boolean {
  return isColumn(field) && field.store !== false && !field.delegated && !field.related && !field.compute && !field.computeExpr
    && !field.companyDependent && !field.translate;
}
// Period guards observe writes to business fields. Magic or hierarchy fields
// can change outside that guarded write, or have no stored value at all.
const MANAGED_PERIOD_FIELDS = new Set([
  'id', 'display_name', 'write_date', 'create_date', 'write_uid', 'create_uid', 'parent_path', '__last_update',
]);
const textField = (field: FieldDef): boolean => field.type === 'char' || field.type === 'text' || field.type === 'selection';

const periodWhenHelpers = createExpressionHelpers();

/** Disallow dependencies that cannot be observed by the record write guards. */
function validatePeriodWhen(node: ExprNode): void {
  switch (node.kind) {
    case 'path': {
      const [root, ...rest] = node.parts;
      if (root === 'record' && !rest.length) throw new ValidationError('period condition must name explicit record fields');
      if (root && isHelperName(root)) throw new ValidationError(`period condition cannot read '${root}'; use explicit record fields`);
      break;
    }
    case 'call':
      if (node.callee.kind !== 'path' || node.callee.parts.length !== 1 || !Object.hasOwn(periodWhenHelpers, node.callee.parts[0]!)) {
        const name = node.callee.kind === 'path' ? node.callee.parts.join('.') : 'expression';
        throw new ValidationError(`period condition cannot call '${name}'; use deterministic built-in helpers`);
      }
      node.args.forEach(validatePeriodWhen);
      break;
    case 'method': validatePeriodWhen(node.receiver); node.args.forEach(validatePeriodWhen); break;
    case 'array': node.values.forEach(validatePeriodWhen); break;
    case 'unary': validatePeriodWhen(node.value); break;
    case 'binary': validatePeriodWhen(node.left); validatePeriodWhen(node.right); break;
    case 'conditional': validatePeriodWhen(node.test); validatePeriodWhen(node.yes); validatePeriodWhen(node.no); break;
    case 'literal': break;
  }
}

function matchesPeriodWhen(src: string, scope: Record<string, ExprValue>): boolean {
  try {
    return evaluateExpression(src, { ...scope, record: scope, ...periodWhenHelpers }) === true;
  } catch (error) {
    if (error instanceof TypeError || error instanceof RangeError) throw new ExpressionError(`Expression failed: ${error.message}`);
    throw error;
  }
}

const json = (v: unknown): unknown => { if (typeof v !== 'string') return v; try { return JSON.parse(v) as unknown; } catch { return undefined; } };

function strings(v: unknown, what: string): string[] {
  const x = json(v ?? []);
  if (!Array.isArray(x) || x.length > MAX_GROUPS || x.some((s) => typeof s !== 'string' || !s)) {
    throw new ValidationError(`Date lock ${what} must be a list of at most ${MAX_GROUPS} names`);
  }
  return [...new Set(x as string[])];
}

/** Strict compile of one row against the registry; throws ValidationError on anything wrong. */
export function compileDateLock(registry: Registry, row: DateLockRow): DateLock {
  const label = `Date lock for '${row.model}'`;
  const fail = (m: string): never => { throw new ValidationError(`${label}: ${m}`); };
  const meta = assertPolicyTarget(registry, row.model, label);
  const periodField = (model: string, name: string, what: string, path = name): FieldDef => {
    if (MANAGED_PERIOD_FIELDS.has(name)) return fail(`${what}: '${path}' uses ORM-managed field '${model}.${name}'`);
    const resolved = registry.get(model);
    const field = resolved.fields.get(name) ?? resolved.companyDependentFields?.get(name);
    if (!field) return fail(`${what}: unknown field '${name}' on '${model}'`);
    if (!plainStored(field)) return fail(`${what}: '${path}' must use plain stored fields written through the ORM`);
    return field;
  };
  const pathField = (p: string, what: string, stored = false) => {
    const parts = p.split('.');
    if (parts.length > MAX_DEPTH) return fail(`${what}: path '${p}' is too deep`);
    let model = row.model;
    for (const [i, part] of parts.entries()) {
      const fd = stored ? periodField(model, part, what, p) : registry.get(model).fields.get(part);
      if (!fd) return fail(`${what}: unknown field '${part}' on '${model}'`);
      if (i === parts.length - 1) return fd;
      if (fd.type !== 'many2one' || !fd.comodel) {
        return fail(`${what}: '${part}' is not a many2one; only many2one chains can be followed`);
      }
      model = fd.comodel;
    }
    return fail(`${what}: invalid path '${p}'`);
  };
  const rawPeriod = json(row.period);
  let period: PeriodLock | null = null;
  if (row.period != null) {
    const keys = ['model', 'company', 'branch', 'branchField', 'fromField', 'toField', 'closedField'] as const;
    if (!rawPeriod || typeof rawPeriod !== 'object' || Array.isArray(rawPeriod)) return fail('period must be an object');
    const input = rawPeriod as Record<string, unknown>;
    if (keys.some((key) => !Object.hasOwn(input, key) || typeof input[key] !== 'string' || !input[key])
      || Object.keys(input).some((key) => key !== 'missing' && !(keys as readonly string[]).includes(key))) {
      return fail(`period requires ${keys.join(', ')} and accepts an optional missing mode`);
    }
    if (Object.hasOwn(input, 'missing') && input.missing !== 'allow' && input.missing !== 'reject') {
      return fail('period missing must be "allow" or "reject"');
    }
    const spec = input as Record<typeof keys[number], string>;
    if (row.hard?.trim() || row.soft?.trim()) return fail('period cannot be combined with hard or soft');
    const target = assertPolicyTarget(registry, spec.model, label);
    if (spec.model === row.model) return fail('period must use a separate model');
    const companyField = target.def.origin === 'custom' && !target.fields.has('company_id') ? 'x_company_id' : 'company_id';
    const company = pathField(spec.company, 'period company', true);
    const branch = pathField(spec.branch, 'period branch', true);
    if (company.type !== 'many2one' || company.comodel !== 'res.company' || !textField(branch)) return fail('period requires a company and text branch');
    const owner = periodField(spec.model, companyField, 'period company owner');
    if (owner.type !== 'many2one' || owner.comodel !== 'res.company') return fail('period model requires a stored company owner');
    const fields = [spec.branchField, spec.fromField, spec.toField, spec.closedField];
    if (new Set([companyField, ...fields]).size !== fields.length + 1) return fail('period fields must be distinct');
    const columns = fields.map((name) => periodField(spec.model, name, 'period model field'));
    if (!textField(columns[0]!) || columns[1]!.type !== 'date' || columns[2]!.type !== 'date' || columns[3]!.type !== 'boolean') {
      return fail('period fields must be text branch, date bounds and boolean closed');
    }
    period = {
      model: spec.model, table: target.table!, company: spec.company, branch: spec.branch, companyField,
      branchField: spec.branchField, fromField: spec.fromField, toField: spec.toField, closedField: spec.closedField,
      allowMissing: input.missing === 'allow',
    };
  }
  const f = period ? pathField(row.date, 'date', true) : meta.fields.get(row.date);
  if (!f) return fail(`unknown field '${row.date}'`);
  if ((f.type !== 'date' && f.type !== 'datetime') || f.delegated || !isColumn(f as FieldDef)) return fail(`'${row.date}' must be a stored date or datetime field`);
  const message = row.message?.trim() || null;
  if (message && message.length > MAX_MESSAGE) return fail(`message must be at most ${MAX_MESSAGE} characters`);
  const ops = strings(row.ops, 'ops');
  for (const o of ops) if (!OPS.includes(o as DateLockOp)) fail(`unknown operation '${o}'`);
  const bypass = strings(row.bypass_groups, 'bypass_groups');
  const exprs: Record<'when' | 'hard' | 'soft', string | null> = { when: null, hard: null, soft: null };
  const paths = new Set<string>([row.date]);
  const expressionPaths = new Set<string>();
  if (period) {
    paths.add(period.company);
    paths.add(period.branch);
  }
  for (const k of ['when', 'hard', 'soft'] as const) {
    const src = row[k];
    if (src === null || src === undefined || !String(src).trim()) continue;
    if (typeof src !== 'string') return fail(`${k} must be an NX-Expr string`);
    let deps: string[];
    try {
      const ast = parseExpression(src);
      if (period) validatePeriodWhen(ast);
      deps = extractDependencies(src);
    } catch (e) {
      return fail(`${k}: ${e instanceof Error ? e.message : 'invalid expression'}`);
    }
    for (const p of deps) {
      pathField(p, k, period !== null);
      paths.add(p);
      expressionPaths.add(p);
    }
    exprs[k] = src;
  }
  if (!period && !exprs.hard && !exprs.soft) return fail('needs a hard or a soft lock expression');
  if (paths.size > MAX_PATHS) return fail(`at most ${MAX_PATHS} field paths`);
  // a root used both bare and traversed would compare an object with an id
  for (const p of period ? expressionPaths : paths) {
    if ((period || !p.includes('.')) && [...paths].some((q) => q.startsWith(p + '.'))) fail(`'${p}' is used both as an id and as a record`);
  }
  return {
    id: row.id, model: row.model, field: row.date, datetime: f.type === 'datetime', period, message, ...exprs, bypass: new Set(bypass),
    ops: new Set(ops.length ? (ops as DateLockOp[]) : OPS), reads: [...new Set([...paths].map((p) => p.split('.')[0]!))], paths: [...paths],
  };
}

/** Constraint of `ir.date.lock`: system-only, strict compile, groups must exist. Drops the policy index. */
export async function checkDateLockRecords(records: Recordset): Promise<void> {
  const env = records.env as EnvImpl;
  await assertSystem(env);
  const rows = await env.db.query<DateLockRow>({
    text: `SELECT id, model, "date", "when", hard, soft, bypass_groups, ops, active, period, message FROM ir_date_lock WHERE id = ANY($1) ORDER BY id`,
    params: [[...records.ids]],
  });
  markPolicyDirty(env);
  for (const row of rows) {
    const lock = compileDateLock(env.registry, row);
    if (lock.bypass.size) {
      const found = await env.db.query<{ code: string }>({ text: `SELECT code FROM res_groups WHERE code = ANY($1)`, params: [[...lock.bypass]] });
      const known = new Set(found.map((g) => g.code));
      for (const g of lock.bypass) if (!known.has(g)) throw new ValidationError(`Date lock for '${row.model}': group '${g}' does not exist`);
    }
  }
}

// ---------- evaluation ----------

type Vals = Record<string, unknown>;
type Tree = Map<string, Tree>;

function dateOf(v: unknown): string | null {
  if (v === null || v === undefined || v === false || v === '') return null;
  if (v instanceof Date) return Number.isNaN(v.getTime()) ? null : v.toISOString().slice(0, 10);
  if (typeof v === 'string' && /^\d{4}-\d{2}-\d{2}/.test(v)) return v.slice(0, 10);
  return null;
}

interface PeriodCheck {
  readonly actor: EnvImpl;
  readonly parents: Set<string>;
  readonly openPeriods: Set<string>;
}

async function lockPeriodParents(env: EnvImpl, check: PeriodCheck, model: string, ids: readonly number[]): Promise<void> {
  const key = (id: number) => `${model}:${id}`;
  const fresh = [...new Set(ids)].filter((id) => !check.parents.has(key(id)));
  if (!fresh.length) return;
  const table = env.registry.get(model).table;
  if (!table) throw new DateLockError('The period document is unavailable');
  const visible = check.actor.model(model).browse(fresh);
  if ((await visible.read(['id'])).length !== fresh.length) throw new AccessError('The period document is unavailable');
  const rows = await lockPeriodQuery(env, `SELECT id FROM ${quoteIdent(table)} WHERE id = ANY($1) ORDER BY id FOR NO KEY UPDATE${periodNowaitClause()}`, [fresh]);
  if (rows.length !== fresh.length) throw new AccessError('The period document is unavailable');
  // Re-read after taking the lock, including when this env has cached the selector.
  env.cache.invalidate(model, fresh);
  if ((await visible.read(['id'])).length !== fresh.length) throw new AccessError('The period document is unavailable');
  for (const id of fresh) check.parents.add(key(id));
}

async function lockDirectPeriodParents(env: EnvImpl, check: PeriodCheck, lock: DateLock, subjects: readonly LockSubject[]): Promise<void> {
  const targets = new Map<string, number[]>();
  const fields = env.registry.get(lock.model).fields;
  for (const path of lock.paths) {
    const [root, child] = path.split('.');
    if (!root || !child) continue;
    const model = fields.get(root)!.comodel!;
    const ids = targets.get(model) ?? [];
    for (const subject of subjects) {
      const id = subject.values[root];
      if (typeof id === 'number') ids.push(id);
    }
    targets.set(model, ids);
  }
  for (const model of [...targets.keys()].sort()) await lockPeriodParents(env, check, model, targets.get(model)!);
}

/** Loads the many2one chains the expressions follow, with a sudo env, into object values. */
async function scopeOf(
  env: EnvImpl, model: string, record: Vals, paths: readonly string[], check?: PeriodCheck,
): Promise<Record<string, ExprValue>> {
  const tree: Tree = new Map();
  for (const p of paths) {
    const parts = p.split('.');
    if (parts.length < 2) continue;
    let node = tree;
    for (const part of parts.slice(0, -1).concat(parts.slice(-1))) {
      if (!node.has(part)) node.set(part, new Map());
      node = node.get(part)!;
    }
  }
  const load = async (m: string, id: unknown, children: Tree): Promise<Record<string, ExprValue> | null> => {
    if (typeof id !== 'number') return null;
    const meta = env.registry.get(m);
    if (check) await lockPeriodParents(env, check, m, [id]);
    const names = [...children.keys()].filter((n) => n !== 'id');
    const [row] = await env.model(m).browse(id).read(names.length ? names : ['id']);
    if (!row) return null;
    const out: Record<string, ExprValue> = { id };
    for (const n of names) {
      const sub = children.get(n)!;
      out[n] = sub.size ? await load(meta.fields.get(n)!.comodel!, row[n], sub) : jsonValue(row[n]);
    }
    return out;
  };
  const meta = env.registry.get(model);
  const scope: Record<string, ExprValue> = {};
  for (const [k, v] of Object.entries(record)) scope[k] = jsonValue(v);
  for (const [root, sub] of tree) scope[root] = await load(meta.fields.get(root)!.comodel!, record[root], sub);
  return scope;
}

type Hit = { kind: 'hard' | 'soft'; date: string; limit: string; lock: DateLock };

async function evalDate(env: EnvImpl, lock: DateLock, scope: Record<string, ExprValue>, src: string, what: string): Promise<string | null> {
  const v = await evaluateEnvExpression(env, src, { ...scope, record: scope }, { readOnly: true });
  if (v === null || v === undefined || v === false || v === '') return null;
  const d = dateOf(v);
  if (!d) throw new DateLockError(`Date lock for '${lock.model}': ${what} did not evaluate to a date`);
  return d;
}

function valueAt(scope: Record<string, ExprValue>, path: string): ExprValue | undefined {
  let value: ExprValue | undefined = scope;
  for (const field of path.split('.')) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
    value = (value as Record<string, ExprValue>)[field];
  }
  return value;
}

async function lockPeriodQuery<T = { id: number }>(
  env: EnvImpl, text: string, params: unknown[],
): Promise<T[]> {
  try {
    return await env.db.query<T>({ text, params });
  } catch (error) {
    if (['40P01', '55P03', '40001'].includes(String((error as { code?: string }).code))) {
      throw new ConcurrencyError('Concurrent period lock conflict; try again', { cause: error });
    }
    throw error;
  }
}

function periodKey(table: string, company: number, branch: string): bigint {
  return createHash('sha256').update(JSON.stringify(['nx.accounting-period', table, company, branch])).digest().readBigInt64BE();
}

// This bit only decides whether to wait. Never use it to skip taking a lock:
// PostgreSQL can release locks on savepoint rollback.
const startedPeriodLocks = new WeakSet<object>();
const startedExclusivePeriodLocks = new WeakSet<object>();
const boundedPeriodTransactions = new WeakSet<object>();
const PERIOD_LOCK_WAIT_MS = 50;
const PERIOD_LOCK_POLL_MS = 5;

/** Treat a rolled-back savepoint conservatively when deciding whether another lock can wait. */
export function hasStartedExclusivePeriodLock(): boolean {
  const root = currentTransactionRoot();
  return root !== undefined && startedExclusivePeriodLocks.has(root);
}

/** Includes failures before the first exclusive key, such as a blocked parent row. */
export function hasBoundedPeriodLockWait(): boolean {
  const root = currentTransactionRoot();
  return root !== undefined && boundedPeriodTransactions.has(root);
}

/** A transaction with an exclusive period key must not wait for a document row. */
export function periodNowaitClause(): string {
  return hasStartedExclusivePeriodLock() ? ' NOWAIT' : '';
}

async function takePeriodKey(env: EnvImpl, key: bigint, mode: 'shared' | 'exclusive', tryLock: boolean): Promise<boolean> {
  const acquire = mode === 'exclusive' ? 'pg_try_advisory_xact_lock($1::bigint)'
    : tryLock ? 'pg_try_advisory_xact_lock_shared($1::bigint)'
      : 'TRUE FROM pg_advisory_xact_lock_shared($1::bigint)';
  const [row] = await lockPeriodQuery<{ isolation: string; acquired: boolean }>(env, `
    SELECT current_setting('transaction_isolation') AS isolation,
      CASE WHEN current_setting('transaction_isolation') IN ('read committed', 'read uncommitted')
        THEN (SELECT ${acquire})
        ELSE FALSE END AS acquired`, [key.toString()]);
  if (row?.isolation !== 'read committed' && row?.isolation !== 'read uncommitted') {
    throw new DateLockError('Accounting period locks require read committed isolation');
  }
  return row.acquired;
}

async function tryExclusiveBatch(env: EnvImpl, keys: readonly bigint[]): Promise<boolean> {
  if (keys.length === 1) return takePeriodKey(env, keys[0]!, 'exclusive', true);
  const rollback = new Error('Release tentative period locks');
  try {
    await env.transaction(async () => {
      for (const key of keys) {
        if (!await takePeriodKey(env, key, 'exclusive', true)) throw rollback;
      }
    });
    return true;
  } catch (err) {
    if (err !== rollback) throw err;
    return false;
  }
}

async function lockPeriodKeys(env: EnvImpl, keys: Iterable<bigint>, mode: 'shared' | 'exclusive', nowait = false): Promise<void> {
  const ordered = [...new Set(keys)].sort((a, b) => a < b ? -1 : a > b ? 1 : 0);
  if (!ordered.length) return;
  const root = currentTransactionRoot();
  if (!root) throw new DateLockError('Period locks require an enclosing transaction');
  if (mode === 'exclusive') {
    // A caller can already hold a document row. Never enqueue an exclusive
    // advisory wait in PostgreSQL. Release incomplete batches before polling.
    const deadline = performance.now() + PERIOD_LOCK_WAIT_MS;
    while (!await tryExclusiveBatch(env, ordered)) {
      const remaining = deadline - performance.now();
      if (nowait || startedPeriodLocks.has(root) || remaining <= 0) {
        throw new ConcurrencyError('Concurrent period lock conflict; try again');
      }
      await delay(Math.min(remaining, PERIOD_LOCK_POLL_MS));
      if (performance.now() >= deadline) throw new ConcurrencyError('Concurrent period lock conflict; try again');
    }
    startedExclusivePeriodLocks.add(root);
    startedPeriodLocks.add(root);
    return;
  }
  // Posting without exclusive keys can wait for a period change to finish.
  for (const key of ordered) {
    if (!await takePeriodKey(env, key, 'shared', startedExclusivePeriodLocks.has(root))) {
      throw new ConcurrencyError('Concurrent period lock conflict; try again');
    }
    startedPeriodLocks.add(root);
  }
}

export async function limitPeriodLockWait(env: EnvImpl): Promise<string> {
  // A successful mutation retains its advisory keys until the transaction
  // ends. Later SQL can still create an inverse wait, so retain the limit too.
  const [row] = await lockPeriodQuery<{ previous: string }>(env, `
    WITH old AS MATERIALIZED (SELECT current_setting('lock_timeout') AS previous)
    SELECT previous, set_config('lock_timeout', $1, true) FROM old`, [`${PERIOD_LOCK_WAIT_MS}ms`]);
  const root = currentTransactionRoot();
  if (root) boundedPeriodTransactions.add(root);
  return row!.previous;
}

async function restorePeriodLockWait(env: EnvImpl, previous: string): Promise<void> {
  await lockPeriodQuery(env, "SELECT set_config('lock_timeout', $1, true)", [previous]);
}

function mutationKeys(periods: readonly PeriodLock[], values: Vals): bigint[] {
  return periods.flatMap((period) => {
    const company = values[period.companyField];
    const branch = values[period.branchField];
    // Refuse an implicit text cast that could store a branch unlike the input key.
    if ((company != null && company !== false && (typeof company !== 'number' || !Number.isSafeInteger(company)))
      || (branch != null && branch !== false && typeof branch !== 'string')) {
      throw new DateLockError('A period row requires an integer company and text branch');
    }
    return typeof company === 'number' && typeof branch === 'string' ? [periodKey(period.table, company, branch)] : [];
  });
}

export async function lockPeriodCreates(env: EnvImpl, periods: readonly PeriodLock[], values: readonly Vals[]): Promise<void> {
  const keys = values.flatMap((row) => mutationKeys(periods, row));
  if (!keys.length) return;
  await limitPeriodLockWait(env);
  await lockPeriodKeys(env, keys, 'exclusive');
}

interface PeriodMutation {
  readonly periods: readonly PeriodLock[];
  readonly ids: readonly number[];
  readonly updates?: (id: number) => Vals | undefined;
}

export async function lockPeriodMutations(env: EnvImpl, mutations: readonly PeriodMutation[], nowait = false): Promise<void> {
  const targets = mutations.filter(({ periods, ids }) => periods.length && ids.length);
  if (!targets.length) return;
  const previousTimeout = await limitPeriodLockWait(env);
  const keys: bigint[] = [];
  const snapshots: { read: (locking: boolean) => Promise<Vals[]>; rows: Vals[] }[] = [];
  for (const { periods, ids, updates } of targets) {
    const table = quoteIdent(periods[0]!.table);
    const fields = [...new Set(periods.flatMap((period) => [period.companyField, period.branchField]))].sort();
    const read = (locking: boolean) => lockPeriodQuery<Vals>(env,
      `SELECT id, ${fields.map(quoteIdent).join(', ')} FROM ${table} WHERE id = ANY($1)
        ORDER BY id${locking ? ' FOR UPDATE NOWAIT' : ''}`, [[...ids]]);
    const rows = await read(false);
    for (const row of rows) keys.push(...mutationKeys(periods, row), ...mutationKeys(periods, { ...row, ...updates?.(Number(row.id)) }));
    snapshots.push({ read, rows });
  }
  await lockPeriodKeys(env, keys, 'exclusive', nowait);
  for (const { read, rows } of snapshots) {
    // A writer could have moved the row while we waited for the old key.
    // Do not wait on a caller's explicit row lock while holding advisory keys.
    if (JSON.stringify(await read(true)) !== JSON.stringify(rows)) {
      throw new ConcurrencyError('Accounting period changed; reload and try again');
    }
  }
  if (!keys.length) await restorePeriodLockWait(env, previousTimeout);
}

interface PeriodLookup {
  readonly lock: DateLock;
  readonly company: number;
  readonly branch: string;
  readonly instant: ExprValue | undefined;
  readonly date: string;
}

async function resolvePeriods(sudo: EnvImpl, lock: DateLock, subject: LockSubject, check: PeriodCheck): Promise<PeriodLookup[]> {
  const env = check.actor;
  const period = lock.period!;
  const scope = subject.periodScopes?.get(lock.id ?? lock) ?? await scopeOf(sudo, lock.model, subject.values, lock.paths, check);
  // A branch path may traverse the same company relation used as the owner selector.
  const companyRef = valueAt(scope, period.company);
  const company = companyRef && typeof companyRef === 'object' ? valueAt(scope, `${period.company}.id`) : companyRef;
  if (!env.su) {
    const security = await userSecurity(env);
    const allowed = subject.valueCompany === undefined ? security.companyIds : security.allowedCompanyIds;
    const unavailable = (id: number) => !allowed.includes(id) || (env.companyIds.length > 0 && !env.companyIds.includes(id));
    if ((typeof company === 'number' && unavailable(company))
      || (subject.valueCompany !== undefined && unavailable(subject.valueCompany))) {
      throw new AccessError('The period document is unavailable');
    }
  }
  if (lock.when && !matchesPeriodWhen(lock.when, scope)) return [];
  const branch = valueAt(scope, period.branch);
  const instant = valueAt(scope, lock.field);
  const date = dateOf(instant);
  if (typeof company !== 'number' || !Number.isSafeInteger(company) || company < 1 || typeof branch !== 'string' || !branch || !date) {
    throw new DateLockError('A valid company, branch and date are required for the period lock');
  }
  const lookups = [{ lock, company, branch, instant, date }];
  if (subject.valueCompany !== undefined && subject.valueCompany !== company) {
    lookups.push({ lock, company: subject.valueCompany, branch, instant, date });
  }
  return lookups;
}

async function requireOpenPeriod(sudo: EnvImpl, check: PeriodCheck, lookup: PeriodLookup): Promise<void> {
  const { lock, company, branch, instant, date } = lookup;
  const period = lock.period!;
  // The database stores datetime as timestamptz with a UTC session zone. Use the
  // same cast as storage, then take its UTC date, even when the input has an offset.
  const day = lock.datetime ? "($3::timestamptz AT TIME ZONE 'UTC')::date" : '$3::date';
  const value = lock.datetime ? instant : date;
  const key = JSON.stringify([period.table, period.companyField, period.branchField, period.fromField, period.toField,
    period.closedField, company, branch, lock.datetime, value, period.allowMissing]);
  if (check.openPeriods.has(key)) return;
  // SQL is deliberately scoped by the company's trusted owner column and the document's branch.
  // Do not let record rules hiding period rows silently disable a hard guard. No period data is returned to the caller.
  // The preceding advisory lock covers the predicate, even if it has no rows.
  const rows = await lockPeriodQuery<{ closed: boolean | null }>(sudo, `
    SELECT ${quoteIdent(period.closedField)} AS closed FROM ${quoteIdent(period.table)}
    WHERE ${quoteIdent(period.companyField)} = $1 AND ${quoteIdent(period.branchField)} = $2
      AND ${quoteIdent(period.fromField)} <= ${day} AND ${quoteIdent(period.toField)} > ${day}
    ORDER BY id LIMIT 2`, [company, branch, value]);
  if (rows.length > 1 || (!rows.length && !period.allowMissing)) {
    throw new DateLockError('Exactly one matching accounting period is required');
  }
  if (rows.length && rows[0]!.closed !== false) throw new DateLockError(lock.message ?? 'The accounting period is closed');
  check.openPeriods.add(key);
}

async function hitOf(env: EnvImpl, lock: DateLock, record: Vals): Promise<Hit | null> {
  const date = dateOf(record[lock.field]);
  if (!date) return null;
  const scope = await scopeOf(env, lock.model, record, lock.paths);
  if (lock.when && (await evaluateEnvExpression(env, lock.when, { ...scope, record: scope }, { readOnly: true })) !== true) return null;
  if (lock.hard) {
    const limit = await evalDate(env, lock, scope, lock.hard, 'hard');
    if (limit && date <= limit) return { kind: 'hard', date, limit, lock };
  }
  if (lock.soft) {
    const limit = await evalDate(env, lock, scope, lock.soft, 'soft');
    if (limit && date <= limit) return { kind: 'soft', date, limit, lock };
  }
  return null;
}

/** One record state to check: `id` set for an existing record (its row values are in `values`). */
export interface LockSubject {
  id?: number;
  values: Vals;
  /** The company whose explicitly stored value the operation affects. */
  valueCompany?: number;
  /** Resolved paths before the mutation, including fields read through a parent. */
  periodScopes?: ReadonlyMap<number | DateLock, Record<string, ExprValue>>;
}

export async function snapshotPeriodScopes(env: EnvImpl, locks: readonly DateLock[], subjects: readonly LockSubject[]): Promise<LockSubject[]> {
  const sudo = env.sudo() as EnvImpl;
  const check: PeriodCheck = { actor: env, parents: new Set(), openPeriods: new Set() };
  for (const lock of locks) await lockDirectPeriodParents(sudo, check, lock, subjects);
  const snapshots: LockSubject[] = [];
  for (const subject of subjects) {
    const periodScopes = new Map<number | DateLock, Record<string, ExprValue>>();
    for (const lock of locks) periodScopes.set(lock.id ?? lock, await scopeOf(sudo, lock.model, subject.values, lock.paths, check));
    snapshots.push({ ...subject, periodScopes });
  }
  return snapshots;
}

/**
 * Refuses the operation when a record state falls into a locked period. `subjects` are old states
 * (write / unlink) and new states (create / write); the caller built the new state of a write by
 * overlaying the written values on the old row.
 */
export async function enforceDateLocks(env: EnvImpl, locks: readonly DateLock[], op: DateLockOp, subjects: readonly LockSubject[]): Promise<void> {
  const sudo = env.sudo() as EnvImpl;
  let soft: Hit | undefined;
  const check: PeriodCheck = { actor: env, parents: new Set(), openPeriods: new Set() };
  const lookups: PeriodLookup[] = [];
  for (const lock of locks) {
    if (!lock.ops.has(op)) continue;
    if (lock.period) await lockDirectPeriodParents(sudo, check, lock, subjects.filter((subject) => !subject.periodScopes?.has(lock.id ?? lock)));
    for (const s of subjects) {
      if (lock.period) {
        lookups.push(...await resolvePeriods(sudo, lock, s, check));
        continue;
      }
      const hit = await hitOf(sudo, lock, s.values);
      if (!hit) continue;
      if (hit.kind === 'hard') {
        throw new DateLockError(lock.message ?? `${lock.model}${s.id ? `(${s.id})` : ''}: dated ${hit.date}, on or before the hard lock date ${hit.limit}; ${op} refused`);
      }
      soft ??= hit;
    }
  }
  await lockPeriodKeys(sudo, lookups.map(({ lock, company, branch }) => periodKey(lock.period!.table, company, branch)), 'shared');
  for (const lookup of lookups) await requireOpenPeriod(sudo, check, lookup);
  if (!soft || env.su) return;
  const groups = (await userSecurity(env)).groups;
  const bypassed = (h: Hit): boolean => [...h.lock.bypass].some((g) => groups.has(g));
  // every soft hit must be bypassed; recompute them (cheap, cached reads) to judge each one
  for (const lock of locks) {
    if (lock.period || !lock.ops.has(op)) continue;
    for (const s of subjects) {
      const hit = await hitOf(sudo, lock, s.values);
      if (hit?.kind === 'soft' && !bypassed(hit)) {
        throw new DateLockError(lock.message ?? `${lock.model}${s.id ? `(${s.id})` : ''}: dated ${hit.date}, on or before the soft lock date ${hit.limit}; ${op} refused`);
      }
    }
  }
}

/** Existing rows' values for the fields the locks read (locked FOR UPDATE in id order, trusted sudo read). */
export async function readLockRows(
  env: EnvImpl, model: string, ids: readonly number[], locks: readonly DateLock[], allowMissing = false,
): Promise<LockSubject[]> {
  if (!ids.length) return [];
  const table = env.registry.get(model).table;
  if (table) {
    const rows = await lockPeriodQuery(env,
      `SELECT id FROM "${table}" WHERE id = ANY($1) ORDER BY id FOR UPDATE${periodNowaitClause()}`, [[...ids].sort((a, b) => a - b)]);
    env.cache.invalidate(model, ids);
    if (allowMissing) ids = rows.map((row) => row.id);
  }
  if (!ids.length) return [];
  const names = [...new Set(locks.flatMap((l) => l.reads))];
  const rows = await env.sudo().model(model).browse([...ids]).read(names);
  return rows.map((r) => ({ id: r.id as number, values: r as Vals }));
}

// ---------- ratchet ----------

const NUMERIC = new Set(['integer', 'float', 'monetary']);
function comparable(f: FieldDef, v: unknown): number | null {
  if (v === null || v === undefined || v === false || v === '') return null;
  if (NUMERIC.has(f.type)) { const n = Number(v); return Number.isNaN(n) ? null : n; }
  const t = v instanceof Date ? v.getTime() : Date.parse(String(v));
  return Number.isNaN(t) ? null : t;
}

/** Fields with `ratchet: 'up'` of a model (stored columns only). */
export function ratchetFields(registry: Registry, model: string): string[] {
  const out: string[] = [];
  for (const [name, f] of registry.get(model).fields) if (f.ratchet === 'up' && !f.delegated && isColumn(f as FieldDef)) out.push(name);
  return out;
}

export async function enforceRatchets(env: EnvImpl, model: string, fields: readonly string[], ids: readonly number[], vals: Vals): Promise<void> {
  const touched = fields.filter((n) => Object.hasOwn(vals, n));
  if (!touched.length || !ids.length) return;
  // Always read the floor after taking its row lock. The caller acquires any lifecycle parent locks
  // first; repeating FOR UPDATE here is safe and also covers models without a lifecycle/date policy.
  const table = env.registry.get(model).table;
  if (table) {
    await lockPeriodQuery(env,
      `SELECT id FROM "${table}" WHERE id = ANY($1) ORDER BY id FOR UPDATE${periodNowaitClause()}`, [[...ids].sort((a, b) => a - b)]);
    env.cache.invalidate(model, ids);
  }
  const meta = env.registry.get(model);
  const rows = await env.sudo().model(model).browse([...ids]).read(touched);
  for (const row of rows) {
    for (const n of touched) {
      const f = meta.fields.get(n)!;
      const before = comparable(f, row[n]);
      if (before === null) continue;
      const after = comparable(f, vals[n]);
      if (after === null || after < before) {
        throw new DateLockError(`${model}(${row.id as number}): '${n}' can only increase (it cannot be lowered or cleared)`);
      }
    }
  }
}
