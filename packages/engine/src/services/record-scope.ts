import { AccessError, ValidationError, type Env, type FieldType } from '../contracts/index.js';
import { extractDependencies, type ExprValue } from '../expr/index.js';
import { evaluateEnvExpression, registerExpressionHelper } from '../orm/expr-helpers.js';
import type { EnvImpl } from '../orm/env.js';
import { isColumn } from '../orm/registry.js';
import { hiddenFields, userSecurity } from '../security/access.js';

/** Record-evaluation helpers shared by server actions and future policy/transition/match code. */

export function jsonValue(value: unknown): ExprValue {
  return value === undefined ? null : JSON.parse(JSON.stringify(value)) as ExprValue;
}

/** Where a flat record read by readRecord came from, so expressions can follow its many2one fields. */
export const recordOrigin = new WeakMap<object, { model: string; id: number }>();

export async function readRecord(env: Env, model: string, id: number): Promise<Record<string, ExprValue>> {
  const [row] = await env.model(model).browse(id).read();
  if (!row) throw new AccessError('Record is unavailable');
  const record = jsonValue(row) as Record<string, ExprValue>;
  recordOrigin.set(record, { model, id });
  return record;
}

/** Options of one action-side expression evaluation. */
export interface EvalOptions {
  /** Guards and messages: helpers with side effects (sequence_next) are refused. */
  readOnly?: boolean;
  /** Charge rows read to follow relations (the action's row budget). */
  charge?: (rows: number) => void;
  /** Follow relations of paths written as `<prefix>.<field>...` (e.g. `line`) instead of bare field paths. */
  prefix?: string;
}

const MAX_RELATION_PATHS = 64;
const MAX_RELATION_DEPTH = 16;
const MAX_RELATION_ROWS = 1000;

type PathTree = Map<string, PathTree>;

/**
 * GAP-REL-1: the expression's dotted paths that start at a relational field are loaded with the
 * caller's access (ACL + record rules, never sudo) so `x_product_id.name` and
 * `x_line_ids.sum('x_price_subtotal')` work. Only the paths the expression references are read
 * (statically extracted, like computeExpr dependencies). Bounds: 64 paths, depth 16, 1000 rows per
 * evaluation; inside a server action the rows are also charged to the action's row budget.
 *
 * Semantics:
 * - A traversed many2one becomes an object carrying `id` and the referenced fields; an x2many a list
 *   of such objects. A relational field the expression does not traverse stays the raw id / id list,
 *   so `x_partner_id == 5` keeps working. An expression that both traverses a many2one and uses it
 *   bare is refused (write `x_partner_id.id`): the bare use would silently compare an object.
 * - Fail closed: if a referenced related record is not readable by the caller (ACL or record rule),
 *   the evaluation raises AccessError instead of seeing null (guards, messages and values alike).
 * - Fields of the record that read() leaves out (non-stored computed/related fields) are read when
 *   the expression names them, so guards and values see them. A field restricted to groups the caller
 *   lacks then raises AccessError instead of reading as null (fail closed). Inside a transition, these
 *   values are read at evaluation time, i.e. after earlier effects of the same transition.
 * - Expressions whose dependencies cannot be extracted statically keep the flat record.
 */
export async function relationalScope(env: Env, source: string, record: Record<string, ExprValue>, options: EvalOptions): Promise<Record<string, ExprValue>> {
  const origin = recordOrigin.get(record);
  if (!origin) return record;
  let paths: string[];
  try { paths = extractDependencies(source); } catch { return record; }
  const registry = (env as EnvImpl).registry;
  const fields = registry.get(origin.model).fields;
  const tree: PathTree = new Map();
  const bare = new Set<string>();
  // read() returns stored fields only: non-stored computed/related fields the expression names are read explicitly
  const unread = new Set<string>();
  let count = 0;
  for (const path of paths) {
    let parts = path.split('.');
    if (options.prefix !== undefined) {
      if (parts[0] !== options.prefix) continue;
      parts = parts.slice(1);
      if (!parts.length) continue;
    }
    if (fields.has(parts[0]!) && !(parts[0]! in record)) unread.add(parts[0]!);
    const type = fields.get(parts[0]!)?.type;
    if (type !== 'many2one' && type !== 'one2many' && type !== 'many2many') continue;
    if (parts.length === 1) { bare.add(parts[0]!); continue; }
    if (++count > MAX_RELATION_PATHS || parts.length > MAX_RELATION_DEPTH) throw new ValidationError('Expression relation quota exceeded');
    let node = tree;
    for (const part of parts) {
      if (!node.has(part)) node.set(part, new Map());
      node = node.get(part)!;
    }
  }
  let rows = 0;
  if (unread.size) {
    const names = [...unread].filter((name) => !tree.has(name));
    if (names.length) {
      // one row, charged like a relation read (the computes' own dependency reads are not counted)
      rows += 1;
      options.charge?.(1);
      const [row] = await env.model(origin.model).browse(origin.id).read(names);
      if (!row) throw new AccessError('Record is unavailable');
      const merged = { ...record };
      for (const name of names) merged[name] = jsonValue(row[name]);
      recordOrigin.set(merged, origin);
      record = merged;
    }
  }
  if (!tree.size) return record;
  for (const root of tree.keys()) {
    if (bare.has(root) && fields.get(root)!.type === 'many2one') {
      throw new ValidationError(`Expression uses '${root}' both as an id and as a record; write '${root}.id' for the id`);
    }
  }
  const load = async (model: string, ids: number[], children: PathTree): Promise<Map<number, Record<string, ExprValue>>> => {
    const unique = [...new Set(ids)];
    const out = new Map<number, Record<string, ExprValue>>();
    if (!unique.length) return out;
    rows += unique.length;
    if (rows > MAX_RELATION_ROWS) throw new ValidationError('Expression relation row quota exceeded');
    options.charge?.(unique.length);
    const meta = registry.get(model);
    for (const name of children.keys()) if (name !== 'id' && !meta.fields.has(name)) throw new ValidationError(`Unknown field '${model}.${name}'`);
    const names = [...children.keys()].filter((name) => name !== 'id');
    const read = await env.model(model).browse(unique).read(names.length ? names : ['id']);
    if (read.length !== unique.length) throw new AccessError(`A related '${model}' record is not readable`);
    for (const row of read) out.set(row.id as number, { id: row.id as number });
    for (const name of names) {
      const field = meta.fields.get(name)!;
      const sub = children.get(name)!;
      const relational = field.type === 'many2one' || field.type === 'one2many' || field.type === 'many2many';
      if (!sub.size || !relational) {
        if (sub.size) throw new ValidationError(`Field '${model}.${name}' is not relational`);
        for (const row of read) out.get(row.id as number)![name] = jsonValue(row[name]);
        continue;
      }
      const targets = (value: unknown): number[] => field.type === 'many2one'
        ? (typeof value === 'number' ? [value] : [])
        : (Array.isArray(value) ? value.filter((x): x is number => typeof x === 'number') : []);
      const nested = await load(field.comodel!, read.flatMap((row) => targets(row[name])), sub);
      for (const row of read) {
        const ids = targets(row[name]);
        out.get(row.id as number)![name] = field.type === 'many2one'
          ? (ids.length ? nested.get(ids[0]!)! : null)
          : ids.map((id) => nested.get(id)!);
      }
    }
    return out;
  };
  const self = (await load(origin.model, [origin.id], tree)).get(origin.id)!;
  const out = { ...record };
  for (const root of tree.keys()) out[root] = self[root] ?? null;
  return out;
}

export async function evaluateFor(env: Env, source: string, record: Record<string, ExprValue> | null, options: EvalOptions = {}): Promise<ExprValue> {
  const readOnly = { readOnly: !!options.readOnly };
  if (!record) return evaluateEnvExpression(env, source, {}, readOnly);
  const scope = await relationalScope(env, source, record, options);
  return evaluateEnvExpression(env, source, { ...scope, record: scope }, readOnly);
}

const RULE_COLUMNS = ['branch', 'category', 'date_from', 'date_to'] as const;
const RULE_COLUMN_TYPES: readonly (readonly FieldType[])[] = [
  ['many2one'], ['char', 'selection', 'many2one'], ['char', 'selection', 'many2one'], ['date'], ['date'],
];

function lookupKey(value: ExprValue | undefined, type: FieldType): boolean {
  return type === 'many2one'
    ? typeof value === 'number' && Number.isSafeInteger(value) && value > 0 && value <= 2_147_483_647
    : typeof value === 'string' && value.length > 0 && value.length <= 128;
}

/**
 * rule_lookup(model, company, branch, category, day, field = 'id', columns = RULE_COLUMNS)
 * Returns one stored field of the unique readable rule for [date_from, date_to).
 * Optional columns are four local field names in branch / category / start / end order.
 * The owner field is the registry's company_id, or x_company_id on a custom model
 * without company_id.
 * Uses the caller's active companies, ACL, record rules and ordinary active filter.
 */
registerExpressionHelper('rule_lookup', {
  resolve: async (env, args) => {
    const [model, company, branch, category, date, output = 'id', columns = RULE_COLUMNS] = args;
    if (args.length < 5 || args.length > 7 || typeof model !== 'string' || typeof output !== 'string'
      || !Array.isArray(columns) || columns.length !== RULE_COLUMNS.length || new Set(columns).size !== RULE_COLUMNS.length
      || !lookupKey(company, 'many2one')) {
      throw new ValidationError('Invalid rule_lookup arguments');
    }
    const day = typeof date === 'string' ? date.replace(/T00:00:00\.000Z$/, '') : '';
    const parsed = new Date(`${day}T00:00:00.000Z`);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || day.startsWith('0000-')
      || !Number.isFinite(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== day) {
      throw new ValidationError('rule_lookup requires a valid calendar date');
    }

    const impl = env as EnvImpl;
    if (!env.su && !(await userSecurity(impl)).companyIds.includes(company as number)) {
      throw new AccessError('Rule lookup company is not allowed');
    }
    const meta = impl.registry.get(model);
    const companyField = meta.def.origin === 'custom' && !meta.fields.has('company_id') ? 'x_company_id' : 'company_id';
    if (columns.includes(companyField)) throw new ValidationError('Rule lookup owner cannot be a configurable selector');
    const hidden = await hiddenFields(impl, model);
    const fields = [companyField, ...columns].map((name, index) => {
      if (typeof name === 'string' && hidden.has(name)) throw new AccessError(`Field '${model}.${name}' is restricted`);
      const field = typeof name === 'string' ? meta.fields.get(name) : undefined;
      if (!field || !isColumn(field) || field.translate
        || !RULE_COLUMN_TYPES[index]!.includes(field.type) || (index === 0 && field.comodel !== 'res.company')) {
        throw new ValidationError('Invalid rule_lookup selector column');
      }
      return field;
    });
    if (!lookupKey(branch, fields[1]!.type) || !lookupKey(category, fields[2]!.type)) {
      throw new ValidationError('Invalid rule_lookup branch or category');
    }
    if (output !== 'id') {
      const field = meta.fields.get(output);
      if (!field || !isColumn(field) || field.type === 'binary' || field.type === 'json') {
        throw new ValidationError('rule_lookup result must be a stored scalar or many2one field');
      }
    }

    const [, branchField, categoryField, fromField, toField] = fields;
    const rules = await env.model(model).search([
      [companyField!, '=', company], [branchField!.name, '=', branch], [categoryField!.name, '=', category],
      [fromField!.name, '<=', day], [toField!.name, '>', day],
    ], { limit: 2, order: 'id' });
    if (rules.ids.length !== 1) throw new ValidationError('rule_lookup requires exactly one matching rule');
    const [row] = await rules.read([output]);
    if (!row || !Object.hasOwn(row, output)) throw new AccessError('Rule lookup result is not readable');
    return jsonValue(row[output]);
  },
});
