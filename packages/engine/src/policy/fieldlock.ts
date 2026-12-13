import { ValidationError, type AccessRule, type Domain, type FieldDef, type ModelDef, type Recordset, type Registry } from '../contracts/index.js';
import { compileDomain } from '../domain/compile.js';
import type { EnvImpl } from '../orm/env.js';
import { isColumn } from '../orm/registry.js';
import { userSecurity } from '../security/access.js';
import { assertSystem } from '../services/common.js';
import { assertPolicyTarget, markPolicyDirty } from './lifecycle.js';

/** A guarded field write was refused by an `ir.field.lock` policy. */
export class FieldLockError extends ValidationError {}

const LOCKABLE_TYPES = new Set<string>([
  'char', 'text', 'integer', 'float', 'monetary', 'boolean', 'date', 'datetime', 'selection', 'many2one',
]);
const MAGIC = new Set(['id', 'create_date', 'write_date', 'create_uid', 'write_uid', 'parent_path']);
const MAX_GROUPS = 50;
const MAX_MESSAGE = 500;
const LOCK_MOMENT_RE = /^(\d{4}-\d{2}-\d{2})(?:[T ](\d{2}:\d{2})(?::(\d{2})(?:\.(\d+))?)?\s*(Z|[+-]\d{2}(?::?\d{2})?)?)?$/i;

export interface FieldLockRow {
  id?: number;
  model: string;
  field: string;
  related_model: string;
  related_field: string;
  domain: unknown;
  bypass_groups: unknown;
  message?: string | null;
  active?: boolean | null;
}

/** Compiled `ir.field.lock` row. */
export interface FieldLock {
  readonly id: number | undefined;
  readonly model: string;
  readonly field: string;
  readonly relatedModel: string;
  readonly relatedField: string;
  readonly domain: Domain;
  readonly bypass: ReadonlySet<string>;
  readonly message: string | null;
}

export const fieldLockModels: ModelDef[] = [
  {
    name: 'ir.field.lock', origin: 'module', module: 'base', order: 'model asc, field asc, id asc', recName: 'model', description: 'Field Lock',
    fields: {
      model: { type: 'char', required: true, string: 'Model', help: 'Technical name of the model whose field is guarded' },
      field: { type: 'char', required: true, string: 'Field', help: 'Stored scalar or many2one field on the model to lock when the condition matches' },
      related_model: { type: 'char', required: true, string: 'Related Model', help: 'Model whose matching records trigger the field lock' },
      related_field: { type: 'char', required: true, string: 'Related Field', help: 'Stored many2one field on the related model pointing to the guarded model' },
      domain: { type: 'json', string: 'Condition Domain', help: 'Optional domain on the related model; empty matches any linked record' },
      bypass_groups: { type: 'json', string: 'Bypass Groups', help: 'List of group codes exempt from the lock' },
      message: { type: 'char', string: 'Refusal Message', help: 'Custom message if a write is blocked' },
      active: { type: 'boolean', default: true },
    },
    constraints: [{ name: 'ir_field_lock_valid', check: checkFieldLockRecords }],
  },
];

export const fieldLockAccess: AccessRule[] = [
  { model: 'ir.field.lock', group: 'base.group_system', perms: { read: true, write: true, create: true, unlink: true } },
];

function json(value: unknown): unknown {
  if (typeof value !== 'string') return value;
  try { return JSON.parse(value) as unknown; } catch { return undefined; }
}

function plainLockable(f: FieldDef | undefined, name: string): boolean {
  return !!f && !MAGIC.has(name) && LOCKABLE_TYPES.has(f.type) && isColumn(f)
    && !f.delegated && !f.related && !f.compute && !f.computeExpr && !f.companyDependent;
}

/**
 * Compiles one `ir.field.lock` row. Strict mode (saving a record) throws ValidationError on anything
 * invalid. Lenient mode (rebuilding the index) records problems and returns null so the caller fails closed.
 */
export function compileFieldLock(
  registry: Registry,
  row: FieldLockRow,
  strict = true,
  problems: string[] = [],
): FieldLock | null {
  const label = `Field lock for '${row.model}.${row.field}'`;
  const fail = (message: string): null => {
    if (strict) throw new ValidationError(`${label}: ${message}`);
    problems.push(`${label}: ${message}`);
    return null;
  };

  let meta;
  try {
    meta = assertPolicyTarget(registry, row.model, label);
  } catch (error) {
    return fail(error instanceof Error ? error.message.replace(`${label}: `, '') : String(error));
  }

  const targetField = meta.fields.get(row.field);
  if (!plainLockable(targetField, row.field)) {
    return fail(`'${row.field}' must be a plain stored scalar or many2one field of '${row.model}'`);
  }

  const relMeta = registry.models.get(row.related_model);
  if (!relMeta || relMeta.def.abstract || relMeta.def.transient || !relMeta.table) {
    return fail(`related model '${row.related_model}' must be a concrete model`);
  }

  const relField = relMeta.fields.get(row.related_field);
  if (!relField || relField.type !== 'many2one' || relField.comodel !== row.model
    || !isColumn(relField as FieldDef) || relField.delegated || relField.related
    || relField.compute || relField.computeExpr || relField.companyDependent) {
    return fail(`related field '${row.related_model}.${row.related_field}' must be a stored many2one to '${row.model}'`);
  }

  let domain: Domain = [];
  if (row.domain !== null && row.domain !== undefined) {
    const parsed = json(row.domain);
    if (!Array.isArray(parsed)) return fail('domain must be a list');
    try {
      compileDomain(registry, relMeta, parsed as Domain, [], 't', undefined, 'en_US');
    } catch (error) {
      return fail(`invalid domain: ${error instanceof Error ? error.message : String(error)}`);
    }
    domain = parsed as Domain;
  }

  let bypass: string[] = [];
  if (row.bypass_groups !== null && row.bypass_groups !== undefined) {
    const raw = json(row.bypass_groups);
    if (!Array.isArray(raw) || raw.length > MAX_GROUPS || raw.some((g) => typeof g !== 'string' || !g)) {
      return fail(`bypass_groups must be a list of up to ${MAX_GROUPS} group codes`);
    }
    bypass = [...new Set(raw as string[])];
  }

  let message: string | null = null;
  if (row.message !== null && row.message !== undefined && row.message !== '') {
    if (typeof row.message !== 'string') return fail('message must be text');
    if (row.message.length > MAX_MESSAGE) return fail(`message must be at most ${MAX_MESSAGE} characters`);
    message = row.message;
  }

  return {
    id: row.id,
    model: row.model,
    field: row.field,
    relatedModel: row.related_model,
    relatedField: row.related_field,
    domain,
    bypass: new Set(bypass),
    message,
  };
}

/** Constraint of `ir.field.lock`: system-only, strict compile, bypass groups must exist. Drops the policy index. */
export async function checkFieldLockRecords(records: Recordset): Promise<void> {
  const env = records.env as EnvImpl;
  await assertSystem(env);
  const rows = await env.db.query<FieldLockRow>({
    text: `SELECT id, model, field, related_model, related_field, domain, bypass_groups, message, active
      FROM ir_field_lock WHERE id = ANY($1) ORDER BY id`,
    params: [[...records.ids]],
  });
  markPolicyDirty(env);
  for (const row of rows) {
    const lock = compileFieldLock(env.registry, row, true);
    if (lock && lock.bypass.size) {
      const found = await env.db.query<{ code: string }>({ text: `SELECT code FROM res_groups WHERE code = ANY($1)`, params: [[...lock.bypass]] });
      const known = new Set(found.map((g) => g.code));
      for (const g of lock.bypass) if (!known.has(g)) throw new ValidationError(`Field lock for '${row.model}.${row.field}': group '${g}' does not exist`);
    }
  }
}

function lockMoment(type: 'date' | 'datetime', v: unknown): unknown {
  if (v instanceof Date) return Number.isFinite(v.getTime()) ? (type === 'date' ? v.toISOString().slice(0, 10) : v.toISOString()) : null;
  if (typeof v !== 'string') return v;
  const m = LOCK_MOMENT_RE.exec(v.trim());
  if (!m) return v;
  if (type === 'date') return m[1];
  const zone = (m[5] ?? 'Z').toUpperCase();
  const offset = zone.length === 3 && zone !== 'Z' ? `${zone}:00` : zone.length === 5 ? `${zone.slice(0, 3)}:${zone.slice(3)}` : zone;
  const ms = Date.parse(`${m[1]}T${m[2] ?? '00:00'}:${m[3] ?? '00'}.${`${m[4] ?? ''}000`.slice(0, 3)}${offset}`);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : v;
}

function comparableValue(f: FieldDef, v: unknown): string {
  let x: unknown = v;
  if (Array.isArray(x)) x = x[0];
  else if (x && typeof x === 'object' && 'id' in x) x = (x as { id: unknown }).id;
  if (x === '' || (x === false && f.type !== 'boolean')) x = null;
  if (f.type === 'boolean') return JSON.stringify(Boolean(x));
  if (f.type === 'date' || f.type === 'datetime') x = lockMoment(f.type, x);
  if (typeof x === 'string' && ['integer', 'float', 'monetary', 'many2one'].includes(f.type) && x.trim() !== '' && Number.isFinite(Number(x))) {
    x = Number(x);
  }
  return JSON.stringify(x ?? null);
}

/**
 * Enforces `ir.field.lock` rules on `write` for `model`.
 * Superuser (`env.su`) and callers in a lock's `bypass_groups` are exempt.
 * Writing the same value that is already stored is allowed (no-op save).
 */
export async function checkFieldLocks(
  env: EnvImpl,
  model: string,
  ids: readonly number[],
  vals: Record<string, unknown>,
  locks: readonly FieldLock[],
): Promise<void> {
  if (!locks.length || env.su || !ids.length) return;
  const touched = locks.filter((l) => Object.hasOwn(vals, l.field));
  if (!touched.length) return;

  let active = touched;
  if (touched.some((l) => l.bypass.size > 0)) {
    const sec = await userSecurity(env);
    active = touched.filter((l) => !l.bypass.size || ![...l.bypass].some((g) => sec.groups.has(g)));
    if (!active.length) return;
  }

  const meta = env.registry.get(model);
  const fields = [...new Set(active.map((l) => l.field))];
  const sorted = [...new Set(ids)].sort((a, b) => a - b);
  const rows = await env.db.query<Record<string, unknown>>({
    text: `SELECT t.id, ${fields.map((f) => `t."${f}"`).join(', ')} FROM "${meta.table}" t WHERE t.id = ANY($1) ORDER BY t.id FOR NO KEY UPDATE`,
    params: [sorted],
  });

  for (const lock of active) {
    const fieldDef = meta.fields.get(lock.field)!;
    const incoming = comparableValue(fieldDef, vals[lock.field]);
    const changedIds: number[] = [];
    for (const row of rows) {
      if (comparableValue(fieldDef, row[lock.field]) !== incoming) changedIds.push(Number(row.id));
    }
    if (!changedIds.length) continue;

    const relMeta = env.registry.get(lock.relatedModel);
    const params: unknown[] = [changedIds];
    const domainSql = lock.domain.length ? compileDomain(env.registry, relMeta, lock.domain, params, 't', undefined, 'en_US') : '';
    const where = domainSql ? `t."${lock.relatedField}" = ANY($1) AND (${domainSql})` : `t."${lock.relatedField}" = ANY($1)`;
    const hits = await env.db.query<{ target_id: number }>({
      text: `SELECT t."${lock.relatedField}" AS target_id FROM "${relMeta.table}" t WHERE ${where} LIMIT 1`,
      params,
    });
    if (hits.length) {
      throw new FieldLockError(
        lock.message ?? `${model}(${hits[0]!.target_id}): field '${lock.field}' is locked because a matching '${lock.relatedModel}' record exists`,
      );
    }
  }
}
