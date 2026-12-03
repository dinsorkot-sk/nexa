import { createHash } from 'node:crypto';
import { EngineError, type FieldDef, type Registry, type ResolvedModel, type SqlDriver } from '../contracts/index.js';
import { COMPANY_VALUES_PREFIX, isColumn } from '../orm/registry.js';

/** Table of res.users; its id 1 is reserved for the superuser. */
const USERS_TABLE = 'res_users';

const IDENT_RE = /^[a-z_][a-z0-9_]*$/;

/** Validate an SQL identifier before quoting it (never interpolate unchecked names). */
export function quoteIdent(name: string): string {
  if (!IDENT_RE.test(name) || name.length > 63) throw new EngineError(`Invalid SQL identifier '${name}'`);
  return `"${name}"`;
}

/** Postgres column type for a stored field. */
export function columnType(f: FieldDef): string {
  if (f.translate) {
    if (!['char', 'text', 'html'].includes(f.type)) throw new EngineError('Invalid translated field type');
    return 'JSONB';
  }
  switch (f.type) {
    case 'char': case 'text': case 'html': case 'selection': case 'reference': return 'TEXT';
    case 'integer': return 'INTEGER';
    case 'float': {
      if (!f.digits || typeof f.digits === 'string') return 'NUMERIC';
      const [precision, scale] = f.digits;
      if (!Number.isInteger(precision) || precision < 1 || precision > 1000 || !Number.isInteger(scale) || scale < 0 || scale > precision) {
        throw new EngineError('Invalid float digits');
      }
      return `NUMERIC(${precision},${scale})`;
    }
    case 'monetary': return 'NUMERIC';
    case 'boolean': return 'BOOLEAN';
    case 'date': return 'DATE';
    // every datetime (incl. magic create_date/write_date) is an instant: timestamptz
    case 'datetime': return 'TIMESTAMP WITH TIME ZONE';
    case 'json': return 'JSONB';
    case 'binary': return 'BYTEA';
    case 'many2one': return 'INTEGER';
    default: throw new Error(`No column type for '${f.type}'`);
  }
}

/** information_schema.columns.data_type for each DDL type. */
const DATA_TYPE: Record<string, string> = {
  TEXT: 'text', INTEGER: 'integer', 'DOUBLE PRECISION': 'double precision', NUMERIC: 'numeric',
  BOOLEAN: 'boolean', DATE: 'date', TIMESTAMP: 'timestamp without time zone', 'TIMESTAMP WITH TIME ZONE': 'timestamp with time zone', JSONB: 'jsonb', BYTEA: 'bytea',
};

/**
 * Deterministic, unambiguous index name: readable prefix + hash of the exact (table, column) pair,
 * so `x_a`.`x_b_c` and `x_a_x_b`.`c` never collide (index names are schema-wide in Postgres).
 */
export function indexName(table: string, column: string, unique: boolean): string {
  const h = createHash('sha1').update(`${table}\0${column}`).digest('hex').slice(0, 12);
  return `${table.slice(0, 22)}_${column.slice(0, 20)}_${h}_${unique ? 'uniq' : 'idx'}`;
}

/** Stable identifier for the storage of one declared field on a concrete owner table. */
export function companyValueTableName(ownerTable: string, field: string): string {
  const key = createHash('sha256').update(`${ownerTable}\0${field}`).digest('hex').slice(0, 32);
  return COMPANY_VALUES_PREFIX + key;
}

export type MigrationOp =
  | { kind: 'create_table'; table: string; destructive: false }
  | { kind: 'add_column'; table: string; column: string; field: FieldDef; destructive: false }
  | { kind: 'create_index'; table: string; column: string; name: string; unique: boolean; destructive: false }
  | { kind: 'alter_type'; table: string; column: string; from: string; to: string; translated?: boolean; jsonConversion?: boolean; destructive: boolean }
  | { kind: 'drop_column'; table: string; column: string; destructive: true }
  | { kind: 'drop_table'; table: string; destructive: true }
  | { kind: 'create_relation'; table: string; column1: string; table1: string; column2: string; table2: string; destructive: false }
  | { kind: 'create_company_values'; table: string; owner: string; company: string; target?: string; field: FieldDef; destructive: false }
  | { kind: 'create_constraint'; table: string; name: string; sql: string; destructive: false };

type CompanyValuesOp = Extract<MigrationOp, { kind: 'create_company_values' }>;
interface ColumnInfo {
  column_name: string; data_type: string; numeric_precision: number | null; numeric_scale: number | null;
  is_nullable: 'YES' | 'NO'; column_default: string | null;
}

function tableColumns(db: SqlDriver, table: string): Promise<ColumnInfo[]> {
  return db.query<ColumnInfo>({
    text: `SELECT column_name, data_type, numeric_precision, numeric_scale, is_nullable, column_default
           FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = $1`,
    params: [table],
  });
}

async function assertCompanyValuesTable(db: SqlDriver, op: CompanyValuesOp): Promise<void> {
  const incompatible = () => new EngineError(`Company-value table '${op.table}' has incompatible storage; an explicit migration is required`);
  const cols = new Map((await tableColumns(db, op.table)).map((col) => [col.column_name, col]));
  if (cols.size !== 3 || ['record_id', 'company_id'].some((name) => {
    const col = cols.get(name);
    return col?.data_type !== 'integer' || col.is_nullable !== 'NO' || col.column_default !== null;
  })) throw incompatible();
  const value = cols.get('value');
  const ddl = columnType(op.field);
  if (!value || value.data_type !== (ddl.startsWith('NUMERIC(') ? 'numeric' : DATA_TYPE[ddl])
    || value.is_nullable !== 'YES' || value.column_default !== null
    || (Array.isArray(op.field.digits) && (value.numeric_precision !== op.field.digits[0] || value.numeric_scale !== op.field.digits[1]))
    || (ddl === 'NUMERIC' && value.numeric_precision !== null)) throw incompatible();

  const constraints = await db.query<{
    kind: string; columns: string[]; target_columns: string[]; target: string | null; same_schema: boolean; action: string;
  }>({
    text: `SELECT c.contype AS kind, c.confdeltype AS action, target.relname AS target, tn.oid = n.oid AS same_schema,
      ARRAY(SELECT a.attname::text FROM unnest(c.conkey) WITH ORDINALITY AS k(num, pos)
        JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = k.num ORDER BY k.pos) AS columns,
      ARRAY(SELECT a.attname::text FROM unnest(c.confkey) WITH ORDINALITY AS k(num, pos)
        JOIN pg_attribute a ON a.attrelid = c.confrelid AND a.attnum = k.num ORDER BY k.pos) AS target_columns
      FROM pg_constraint c JOIN pg_class src ON src.oid = c.conrelid
      JOIN pg_namespace n ON n.oid = src.relnamespace
      LEFT JOIN pg_class target ON target.oid = c.confrelid LEFT JOIN pg_namespace tn ON tn.oid = target.relnamespace
      WHERE n.nspname = current_schema() AND src.relname = $1 AND c.convalidated AND c.contype IN ('p', 'f')`,
    params: [op.table],
  });
  const fk = (column: string, target: string, action: string) => constraints.some((c) => c.kind === 'f'
    && c.columns.join(',') === column && c.target_columns.join(',') === 'id'
    && c.target === target && c.same_schema && c.action === action);
  if (constraints.length !== (op.target ? 4 : 3)
    || !constraints.some((c) => c.kind === 'p' && c.columns.join(',') === 'record_id,company_id')
    || !fk('record_id', op.owner, 'c') || !fk('company_id', op.company, 'c')
    || (op.target && !fk('value', op.target, op.field.ondelete === 'restrict' ? 'r' : 'n'))) throw incompatible();
}
export interface MigrationPlan {
  ops: MigrationOp[];
  /** model map the plan was computed for (needed for FK targets) */
  models: ReadonlyMap<string, ResolvedModel>;
}

export interface PlanOptions {
  /** tables no longer in the registry that should be dropped (only these are ever dropped) */
  dropTables?: string[];
  /** Confirm source columns are translated JSONB when explicitly converting them to text. */
  translatedFrom?: string[];
  /** Confirm source columns are ordinary JSONB when explicitly converting them to text. */
  jsonFrom?: string[];
}

function modelsOf(src: Registry | ReadonlyMap<string, ResolvedModel>): ReadonlyMap<string, ResolvedModel> {
  return src instanceof Map ? src : (src as Registry).models;
}

/**
 * Diff the registry against the live database. Additive ops are non-destructive; column drops,
 * type changes and table drops are flagged `destructive` and only run with `allowDestructive`.
 */
export async function planMigration(
  src: Registry | ReadonlyMap<string, ResolvedModel>, db: SqlDriver, opts: PlanOptions = {},
): Promise<MigrationPlan> {
  const models = modelsOf(src);
  if (opts.translatedFrom?.some(name => opts.jsonFrom?.includes(name))) throw new EngineError('A source column cannot be both translated and generic JSON');
  const ops: MigrationOp[] = [];
  const tables = [...models.values()].filter((m) => m.table);
  const existingTables = new Set((await db.query<{ table_name: string }>({
    text: `SELECT table_name FROM information_schema.tables WHERE table_schema = current_schema()`, params: [],
  })).map((r) => r.table_name));
  const hasCompanyValueTables = [...existingTables].some((table) => table.startsWith(COMPANY_VALUES_PREFIX));
  const companyValueTables = new Set<string>();

  for (const m of tables) if (!existingTables.has(m.table!)) ops.push({ kind: 'create_table', table: m.table!, destructive: false });

  for (const m of tables) {
    const table = m.table!;
    quoteIdent(table);
    const cols = new Map((await tableColumns(db, table)).map((r) => [r.column_name, r]));
    for (const [parentName, linkName] of Object.entries(m.def.delegates ?? {})) {
      if (!cols.has(linkName)) continue;
      const parentTable = models.get(parentName)?.table;
      const fk = await db.query<{ target: string; delete_action: string }>({
        text: `SELECT target.relname AS target, c.confdeltype AS delete_action FROM pg_constraint c
          JOIN pg_class source ON source.oid = c.conrelid JOIN pg_class target ON target.oid = c.confrelid
          JOIN pg_namespace ns ON ns.oid = source.relnamespace JOIN pg_namespace target_ns ON target_ns.oid = target.relnamespace
          JOIN pg_attribute a ON a.attrelid = source.oid AND a.attnum = c.conkey[1]
          JOIN pg_attribute referenced ON referenced.attrelid = target.oid AND referenced.attnum = c.confkey[1]
          WHERE c.contype = 'f' AND c.convalidated AND ns.nspname = current_schema() AND target_ns.nspname = current_schema()
          AND source.relname = $1 AND a.attname = $2 AND referenced.attname = 'id' AND array_length(c.conkey, 1) = 1 AND array_length(c.confkey, 1) = 1`,
        params: [table, linkName],
      });
      if (!fk.some(row => row.target === parentTable && (row.delete_action === 'r' || row.delete_action === 'a'))) {
        throw new EngineError(`Delegation link '${table}.${linkName}' needs an existing restricting foreign key to '${parentTable}'`);
      }
      const missing = await db.query({ text: `SELECT 1 FROM ${quoteIdent(table)} WHERE ${quoteIdent(linkName)} IS NULL LIMIT 1`, params: [] });
      if (missing.length) throw new EngineError(`Delegation link '${table}.${linkName}' has unlinked records`);
    }
    const idx = new Set((await db.query<{ indexname: string }>({
      text: `SELECT indexname FROM pg_indexes WHERE schemaname = current_schema() AND tablename = $1`, params: [table],
    })).map((r) => r.indexname));

    const wanted = new Set<string>(['id']);
    for (const f of m.fields.values()) {
      if (f.name === 'id') continue;
      if (hasCompanyValueTables && existingTables.has(companyValueTableName(table, f.name))) {
        throw new EngineError(`Cannot turn company-dependent field '${m.name}.${f.name}' into an ordinary column without an explicit migration`);
      }
      if (!isColumn(f)) continue;
      wanted.add(f.name);
      const have = cols.get(f.name);
      const ddlType = columnType(f);
      if (have === undefined) {
        ops.push({ kind: 'add_column', table, column: f.name, field: f, destructive: false });
      } else if (isNaiveToTz(have.data_type, ddlType) || isDoubleToNumeric(have.data_type, ddlType)) {
        // lossless: naive values were written in UTC (session TimeZone), reinterpreted as UTC instants
        // lossless: double precision -> unconstrained NUMERIC preserves finite decimal/float values
        ops.push({ kind: 'alter_type', table, column: f.name, from: have.data_type, to: ddlType, destructive: false });
      } else if (have.data_type !== (ddlType.startsWith('NUMERIC(') ? 'numeric' : DATA_TYPE[ddlType]) ||
        (Array.isArray(f.digits) && (have.numeric_precision !== f.digits[0] || have.numeric_scale !== f.digits[1])) ||
        (ddlType === 'NUMERIC' && have.numeric_precision !== null)) {
        ops.push({ kind: 'alter_type', table, column: f.name, from: have.data_type, to: ddlType, ...((f.translate || opts.translatedFrom?.includes(`${table}.${f.name}`)) ? { translated: true } : {}), ...(opts.jsonFrom?.includes(`${table}.${f.name}`) ? { jsonConversion: true } : {}), destructive: true });
      }
      if (f.unique || f.index) {
        const name = indexName(table, f.name, !!f.unique);
        if (!idx.has(name)) ops.push({ kind: 'create_index', table, column: f.name, name, unique: !!f.unique, destructive: false });
      }
    }
    // NOTE: any column not owned by a field is proposed for dropping (destructive). Callers that apply
    // destructive ops must filter them to an explicit target (see MetadataStore), never apply blindly.
    for (const c of cols.keys()) if (!wanted.has(c)) ops.push({ kind: 'drop_column', table, column: c, destructive: true });

    for (const f of m.companyDependentFields?.values() ?? []) {
      if (cols.has(f.name)) {
        throw new EngineError(`Cannot turn existing column '${table}.${f.name}' into a company-dependent field without an explicit migration`);
      }
      const company = models.get('res.company')?.table;
      const target = f.type === 'many2one' ? models.get(f.comodel!)?.table ?? undefined : undefined;
      if (!company || (f.type === 'many2one' && !target)) throw new EngineError('Company-dependent storage requires concrete FK targets');
      const side = companyValueTableName(table, f.name);
      if (companyValueTables.has(side)) throw new EngineError(`Duplicate company-value table '${side}'`);
      companyValueTables.add(side);
      const create: CompanyValuesOp = { kind: 'create_company_values', table: side, owner: table, company, target, field: f, destructive: false };
      const exists = existingTables.has(side);
      if (exists) await assertCompanyValuesTable(db, create);
      else ops.push(create);
      const indexes = exists ? await db.query<{ indexname: string }>({
        text: 'SELECT indexname FROM pg_indexes WHERE schemaname = current_schema() AND tablename = $1', params: [side],
      }) : [];
      for (const column of target || f.index ? ['company_id', 'value'] : ['company_id']) {
        const name = indexName(side, column, false);
        if (!indexes.some((idx) => idx.indexname === name)) ops.push({ kind: 'create_index', table: side, column, name, unique: false, destructive: false });
      }
    }
  }

  // many2many relation tables (shared by both sides; created once)
  const relations = new Set<string>();
  for (const m of tables) {
    for (const f of m.fields.values()) {
      if (f.delegated || f.type !== 'many2many' || f.compute || f.computeExpr || f.related || !f.relationTable) continue;
      if (relations.has(f.relationTable)) continue;
      if (existingTables.has(f.relationTable)) {
        // reuse only a table that really is this relation
        const cols = new Set((await db.query<{ column_name: string }>({
          text: `SELECT column_name FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = $1`,
          params: [f.relationTable],
        })).map((r) => r.column_name));
        if (cols.size !== 2 || !cols.has(f.column1!) || !cols.has(f.column2!)) {
          throw new EngineError(`Existing table '${f.relationTable}' is not the relation table of '${m.name}.${f.name}'`);
        }
        relations.add(f.relationTable);
        continue;
      }
      relations.add(f.relationTable);
      ops.push({
        kind: 'create_relation', table: f.relationTable, destructive: false,
        column1: f.column1!, table1: m.table!, column2: f.column2!, table2: models.get(f.comodel!)!.table!,
      });
    }
  }

  // SQL constraints (module code only), named <table>_<constraint>
  const existingConstraints = new Set((await db.query<{ conname: string }>({
    text: `SELECT c.conname FROM pg_constraint c JOIN pg_namespace n ON n.oid = c.connamespace WHERE n.nspname = current_schema()`,
    params: [],
  })).map((r) => r.conname));
  for (const m of tables) {
    for (const c of m.def.constraints ?? []) {
      if (!c.sql) continue;
      if (m.def.origin !== 'module') throw new EngineError(`SQL constraint '${c.name}' is only allowed in module code`);
      const name = `${m.table}_${c.name}`;
      quoteIdent(name);
      if (existingConstraints.has(name)) continue;
      existingConstraints.add(name);
      ops.push({ kind: 'create_constraint', table: m.table!, name, sql: c.sql, destructive: false });
    }
  }

  const live = new Set([...tables.map((m) => m.table), ...companyValueTables]);
  for (const t of opts.dropTables ?? []) {
    if (live.has(t)) throw new EngineError(`Table '${t}' is still used by a model`);
    if (existingTables.has(t)) ops.push({ kind: 'drop_table', table: t, destructive: true });
  }
  return { ops, models };
}

/**
 * timestamp -> timestamptz is the one safe retype: every connection pins TimeZone to UTC (and PGlite's
 * default session zone was already UTC), so naive values hold UTC wall-clock time and
 * `col AT TIME ZONE 'UTC'` keeps the same instants. Applied by additive sync, never blocked.
 */
export function isNaiveToTz(from: string, to: string): boolean {
  return from === 'timestamp without time zone' && to === 'TIMESTAMP WITH TIME ZONE';
}

/**
 * double precision -> unconstrained NUMERIC is lossless for finite values: existing float
 * columns without `digits` (or with string `decimal.precision`) migrate non-destructively.
 */
export function isDoubleToNumeric(from: string, to: string): boolean {
  return from === 'double precision' && to === 'NUMERIC';
}

/**
 * Upgrade engine-owned (nx_*) columns that older tenants created as naive TIMESTAMP to timestamptz,
 * keeping the same UTC instants. Idempotent; a no-op once converted.
 */
export async function upgradeNaiveTimestamps(db: SqlDriver, table: string, columns: string[]): Promise<void> {
  const naive = await db.query<{ column_name: string }>({
    text: `SELECT column_name FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = $1
      AND column_name = ANY($2::text[]) AND data_type = 'timestamp without time zone'`,
    params: [table, columns],
  });
  for (const { column_name } of naive) {
    const c = quoteIdent(column_name);
    await db.query({ text: `ALTER TABLE ${quoteIdent(table)} ALTER COLUMN ${c} TYPE TIMESTAMP WITH TIME ZONE USING ${c} AT TIME ZONE 'UTC'`, params: [] });
  }
}

const ON_DELETE = { cascade: 'CASCADE', 'set null': 'SET NULL', restrict: 'RESTRICT' } as const;

function ddlFor(op: MigrationOp, models: ReadonlyMap<string, ResolvedModel>): string {
  const t = quoteIdent(op.table);
  switch (op.kind) {
    case 'create_table': return `CREATE TABLE IF NOT EXISTS ${t} (id SERIAL PRIMARY KEY)`;
    case 'add_column': {
      let ddl = `ALTER TABLE ${t} ADD COLUMN ${quoteIdent(op.column)} ${columnType(op.field)}`;
      if (op.field.type === 'many2one') {
        const ref = models.get(op.field.comodel!)?.table;
        if (!ref) throw new EngineError(`Field '${op.table}.${op.column}' references a model without table`);
        ddl += ` REFERENCES ${quoteIdent(ref)}(id) ON DELETE ${ON_DELETE[op.field.ondelete ?? 'set null']}`;
      }
      return ddl;
    }
    case 'create_index':
      // no IF NOT EXISTS: a name clash must fail loudly instead of silently skipping a unique index
      return `CREATE ${op.unique ? 'UNIQUE ' : ''}INDEX ${quoteIdent(op.name)} ON ${t} (${quoteIdent(op.column)})`;
    case 'alter_type': {
      if (!(op.to in DATA_TYPE) && !/^NUMERIC\((?:[1-9]\d{0,2}|1000),(?:\d{1,3}|1000)\)$/.test(op.to)) throw new EngineError(`Unsupported column type '${op.to}'`);
      const c = quoteIdent(op.column);
      // Existing naive datetimes were stored as UTC; do not depend on the session timezone.
      const using = isNaiveToTz(op.from, op.to)
        ? `${c} AT TIME ZONE 'UTC'`
        : op.from === 'text' && op.to === 'JSONB' && op.translated
          ? `CASE WHEN ${c} IS NULL THEN NULL ELSE jsonb_build_object('en_US', ${c}) END`
          : op.from === 'jsonb' && op.to === 'TEXT' && op.translated
            ? `${c}->>'en_US'`
            : `${c}::${op.to}`;
      return `ALTER TABLE ${t} ALTER COLUMN ${c} TYPE ${op.to} USING ${using}`;
    }
    case 'drop_column': return `ALTER TABLE ${t} DROP COLUMN ${quoteIdent(op.column)}`;
    case 'drop_table': return `DROP TABLE ${t}`;
    case 'create_relation': {
      const c1 = quoteIdent(op.column1);
      const c2 = quoteIdent(op.column2);
      return `CREATE TABLE ${t} (${c1} INTEGER NOT NULL REFERENCES ${quoteIdent(op.table1)}(id) ON DELETE CASCADE, `
        + `${c2} INTEGER NOT NULL REFERENCES ${quoteIdent(op.table2)}(id) ON DELETE CASCADE, PRIMARY KEY (${c1}, ${c2}))`;
    }
    case 'create_company_values': {
      const target = op.target ? ` REFERENCES ${quoteIdent(op.target)}(id) ON DELETE ${ON_DELETE[op.field.ondelete ?? 'set null']}` : '';
      // A missing row is unset. A stored NULL is an explicit override; the value has no SQL default.
      return `CREATE TABLE ${t} (
        record_id INTEGER NOT NULL REFERENCES ${quoteIdent(op.owner)}(id) ON DELETE CASCADE,
        company_id INTEGER NOT NULL REFERENCES ${quoteIdent(op.company)}(id) ON DELETE CASCADE,
        value ${columnType(op.field)}${target},
        PRIMARY KEY (record_id, company_id))`;
    }
    // module-defined SQL (trusted code, never from no-code metadata)
    case 'create_constraint': return `ALTER TABLE ${t} ADD CONSTRAINT ${quoteIdent(op.name)} ${op.sql}`;
  }
}

/** Apply a plan in one transaction. Refuses (before running anything) if it holds destructive ops and they are not allowed. */
export async function applyMigration(
  plan: MigrationPlan, db: SqlDriver, opts: { allowDestructive?: boolean } = {},
): Promise<void> {
  const bad = plan.ops.filter((o) => o.destructive);
  if (bad.length && !opts.allowDestructive) {
    throw new EngineError(`Migration has destructive operations (${bad.map((o) => `${o.kind} ${o.table}${'column' in o ? '.' + o.column : ''}`).join(', ')}); pass allowDestructive to apply`);
  }
  // tables first, then columns (FKs need target tables), then indexes, then destructive ops
  const rank: Record<MigrationOp['kind'], number> = {
    create_table: 0, add_column: 1, alter_type: 2, create_relation: 3, create_company_values: 3,
    create_index: 4, create_constraint: 5, drop_column: 6, drop_table: 7,
  };
  const ordered = [...plan.ops].sort((a, b) => rank[a.kind] - rank[b.kind]);
  await db.transaction(async (tx) => {
    for (const op of ordered) {
      if (op.kind === 'alter_type' && op.from === 'jsonb' && op.to === 'TEXT' && !op.translated && !op.jsonConversion) {
        throw new EngineError(`JSONB to text conversion for '${op.table}.${op.column}' requires explicit source classification`);
      }
      if (op.kind === 'alter_type' && op.from === 'jsonb' && op.to === 'TEXT' && op.translated) {
        const c = quoteIdent(op.column);
        const invalid = await tx.query({
          text: `SELECT 1 FROM ${quoteIdent(op.table)} WHERE ${c} IS NOT NULL AND (jsonb_typeof(${c}) <> 'object' OR ${c}->>'en_US' IS NULL) LIMIT 1`, params: [],
        });
        if (invalid.length) throw new EngineError(`Cannot convert translated field '${op.table}.${op.column}' without an en_US value`);
      }
      await tx.query({ text: ddlFor(op, plan.models), params: [] });
      // uid 1 is the superuser (SUPERUSER_ID): no real user row may ever receive id 1
      if (op.kind === 'create_table' && op.table === USERS_TABLE) {
        await tx.query({ text: `ALTER SEQUENCE ${quoteIdent(USERS_TABLE + '_id_seq')} RESTART WITH 2`, params: [] });
      }
    }
  });
}

/** Refuse schema activation if runtime SQL would use an incompatible physical type. */
export function assertCompatibleMigration(plan: MigrationPlan): void {
  const incompatible = plan.ops.filter((op): op is Extract<MigrationOp, { kind: 'alter_type' }> => op.kind === 'alter_type' &&
    ((op.from === 'jsonb' && op.to === 'TEXT') || (!!op.translated && op.from === 'text' && op.to === 'JSONB')));
  if (incompatible.length) {
    throw new EngineError(`Schema requires an explicitly approved migration before opening: ${incompatible.map(op => `${op.table}.${op.column}`).join(', ')}`);
  }
}

/**
 * Additive schema sync: create missing tables, columns and indexes (unique / btree).
 * Never drops or retypes columns — destructive changes go through planMigration/applyMigration.
 */
export async function syncSchema(registry: Registry | ReadonlyMap<string, ResolvedModel>, db: SqlDriver): Promise<void> {
  await db.transaction(async (tx) => {
    const plan = await planMigration(registry, tx);
    assertCompatibleMigration(plan);
    await applyMigration({ ...plan, ops: plan.ops.filter((o) => !o.destructive) }, tx);
  });
}
