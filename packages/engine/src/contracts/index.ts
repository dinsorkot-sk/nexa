// Engine contracts (ADR 0001). Implementations live in sibling folders (orm, domain, schema, ...).
import type { ExprValue } from '../expr/index.js';

// ---------- Fields ----------
export type ScalarFieldType =
  | 'char' | 'text' | 'html' | 'integer' | 'float' | 'monetary' | 'boolean'
  | 'date' | 'datetime' | 'selection' | 'reference' | 'json' | 'binary';
export type RelationalFieldType = 'many2one' | 'one2many' | 'many2many';
export type FieldType = ScalarFieldType | RelationalFieldType;

export type OnDelete = 'cascade' | 'set null' | 'restrict';

export interface FieldDef {
  type: FieldType;
  /** Registry-generated delegation route; module definitions must not set this. */
  delegated?: { model: string; via: string; field: string };
  string?: string;
  help?: string;
  required?: boolean;
  readonly?: boolean;
  index?: boolean;
  unique?: boolean;
  default?: unknown | ((env: Env) => unknown);
  /** NX-Expr evaluated when the field has no explicit value or contextual default. */
  defaultExpr?: string;
  /** selection options */
  selection?: ReadonlyArray<readonly [value: string, label: string]>;
  /** Options appended to an inherited selection; existing keys update their label. */
  selectionAdd?: ReadonlyArray<readonly [value: string, label: string]>;
  /**
   * Float precision: a [precision, scale] pair stored as NUMERIC, or the name of a
   * `decimal.precision` record (column stays DOUBLE PRECISION; values are rounded on write
   * to the record's digits, 2 when the record is missing).
   */
  digits?: readonly [precision: number, scale: number] | string;
  /** Store language-specific values for a textual field. */
  translate?: boolean;
  /** Store an optional override per record and company. Staged: absent from normal ORM fields. */
  companyDependent?: boolean;
  copy?: boolean;
  aggregator?: 'sum' | 'avg' | 'min' | 'max' | 'count' | 'count_distinct';
  /** relational */
  comodel?: string;
  inverseName?: string;       // one2many
  relationTable?: string;     // many2many (default '<t1>_<t2>_rel', tables sorted)
  column1?: string;           // many2many: column pointing at this model
  column2?: string;           // many2many: column pointing at comodel
  ondelete?: OnDelete;
  /** computed / related */
  compute?: string | ComputeFn;
  /** NX-Expr compute, distinct from the legacy compute method name. */
  computeExpr?: string;
  /** Write-only inverse mapping: local source field ? pure NX-Expr over `value` and `record.<dependency>`. */
  inverseExpr?: Readonly<Record<string, string>>;
  /** Non-stored scalar search: per-operator pure NX-Expr over `value`, returning a local domain. */
  searchExpr?: Readonly<Partial<Record<ComputedSearchOperator, string>>>;
  depends?: string[];
  store?: boolean;
  related?: string;           // dotted path e.g. 'partner_id.country_id'
  /** money */
  currencyField?: string;
  /** Enforce company consistency for this many2one relation during create and write. */
  checkCompany?: boolean;
  /** groups allowed to read the field */
  groups?: string[];
  /** groups allowed to WRITE the field (others may still read it); e.g. res.users.login */
  writeGroups?: string[];
  /**
   * Set on create, then locked: a later write may not change the stored value (scalar and many2one), unless the
   * caller is su or an elevated automation on this model. Create is not restricted. Unlike `readonly`, which
   * stays a UI hint, this is enforced in the ORM write path.
   */
  lockAfterCreate?: boolean;
  /**
   * Monotonic constraint: the value may only increase (date/datetime/integer/float/monetary).
   * Enforced by the policy guard, not by the ORM write path itself.
   */
  ratchet?: 'up';
  /**
   * Track value changes in the chatter (mail module): only on models inheriting `mail.thread`,
   * for scalar and many2one fields written directly. Ignored elsewhere.
   */
  tracking?: boolean;
}

/**
 * Compute values for a batch of records; return a value per id (missing ids get null).
 * Read dependencies through `records.read([...])`; the engine recomputes stored fields when
 * any `depends` path changes.
 */
export type ComputeFn = (records: Recordset) => ComputedValues | Promise<ComputedValues>;
export type ComputedValues = Record<number, unknown> | Map<number, unknown>;

// ---------- Models ----------
export interface ModelDef {
  name: string;               // e.g. 'res.partner'
  description?: string;
  table?: string;             // default derived from name
  abstract?: boolean;         // no table (mixin)
  transient?: boolean;        // wizard; eligible for privileged vacuum
  extends?: string[];         // Odoo _inherit (mixin / extension)
  delegates?: Record<string, string>; // Odoo _inherits: comodel -> m2o field
  order?: string;
  recName?: string;
  /**
   * Opt-in archive flag: a stored boolean field of this model. Searches hide records where it is not true unless the
   * caller filters on it or passes `activeTest: false`. Models without it keep today's rule (an `active` column).
   */
  activeField?: string;
  /** Extra fields matched (OR) by nameSearch besides recName, e.g. ['email', 'vat']. */
  nameSearchFields?: string[];
  fields: Record<string, FieldDef>;
  constraints?: ConstraintDef[];
  onchange?: Record<string, OnchangeFn | string>;
  methods?: Record<string, ModelMethod>;
  origin: 'module' | 'custom'; // code (low-code) vs nx_model (no-code)
  module?: string;
  /** Reference data (shared, read-mostly): record rules on it must be group rules, never global. */
  referenceData?: boolean;
}

export interface ConstraintDef {
  name: string;
  sql?: string;                                       // e.g. 'UNIQUE(code, company_id)'
  check?: (records: Recordset) => void | Promise<void>; // throw ValidationError
  /** NX-Expr predicate for each record; it must return true to pass. */
  expression?: string;
  fields?: string[];
  message?: string;
}

export type OnchangeFn = (draft: Record<string, unknown>, env: Env) => Partial<Record<string, unknown>> | Promise<Partial<Record<string, unknown>>>;
export type ModelMethod = (records: Recordset, ...args: unknown[]) => unknown;

// ---------- Domain (Odoo-style polish notation) ----------
export type DomainOperator =
  | '=' | '!=' | '>' | '>=' | '<' | '<=' | 'in' | 'not in'
  | 'like' | 'ilike' | 'not like' | 'not ilike' | '=like' | '=ilike'
  | 'child_of' | 'parent_of' | 'any' | 'not any';
export type ComputedSearchOperator = '=' | '!=' | '<' | '<=' | '>' | '>=' | 'in' | 'not in';

export type DomainLeaf = readonly [field: string, op: DomainOperator, value: unknown];
export type DomainTerm = '&' | '|' | '!' | DomainLeaf;
export type Domain = ReadonlyArray<DomainTerm>;

export interface CompiledSql {
  text: string;
  params: unknown[];
}

// ---------- Persistence ----------
export interface SqlDriver {
  query<T = Record<string, unknown>>(sql: CompiledSql): Promise<T[]>;
  transaction<T>(fn: (tx: SqlDriver) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

/** A driver that can subscribe to Postgres NOTIFY on a channel; the callback sees only committed notifications. */
export interface ListenableSqlDriver extends SqlDriver {
  /**
   * `onReconnect` runs after a lost LISTEN connection was re-established: notifications sent while it
   * was down are lost, so subscribers must resynchronize.
   */
  listen(channel: string, onPayload: (payload: string) => void, opts?: { onReconnect?: () => void }): Promise<() => Promise<void>>;
}

/**
 * A driver shared by several processes (a PostgreSQL server) that can exclude concurrent schema changes
 * in other processes. Re-entrant within one async context. PGlite drivers do not implement it.
 */
export interface SchemaLockableSqlDriver extends SqlDriver {
  withSchemaLock<T>(fn: () => Promise<T>): Promise<T>;
}

export interface TenantManager {
  open(tenant: string): Promise<TenantHandle>;
  create(tenant: string, modules: string[]): Promise<TenantHandle>;
  list(): Promise<string[]>;
}

export interface TenantHandle {
  tenant: string;
  driver: SqlDriver;
  registry: Registry;
  env(ctx: { uid: number; companyIds?: number[]; context?: Context }): Env;
}

// ---------- Registry & environment ----------
export interface Registry {
  readonly models: ReadonlyMap<string, ResolvedModel>;
  /**
   * Catalog modules installed in this registry's tenant, built and swapped together with `models`
   * (undefined when the registry has no module source). Module expression helpers and callable
   * methods run only where their owning module is in this set.
   */
  readonly modules?: ReadonlySet<string>;
  get(name: string): ResolvedModel;
  /** rebuild from modules + nx_model rows; atomic swap */
  reload(): Promise<void>;
}

export interface ResolvedModel {
  name: string;
  table: string | null;
  fields: ReadonlyMap<string, FieldDef & { name: string; model: string }>;
  /** Internal schema metadata until company-aware ORM reads, writes and domains are enabled. */
  companyDependentFields?: ReadonlyMap<string, FieldDef & { name: string; model: string }>;
  def: ModelDef;
}

export type Context = Record<string, unknown> & { lang?: string; tz?: string; activeTest?: boolean };

export interface Env {
  readonly tenant: string;
  readonly uid: number;
  readonly companyIds: number[];
  readonly context: Context;
  readonly su: boolean;
  model(name: string): Recordset;
  sudo(): Env;
  withContext(patch: Partial<Context>): Env;
  /** run fn atomically; nested calls join the outer transaction */
  transaction<T>(fn: (env: Env) => Promise<T>): Promise<T>;
  /** Shorthand for `model(name).browse(ids).lock(opts)`. */
  lock(model: string, ids: number | number[], opts?: LockOptions): Promise<number[]>;
}

/**
 * Row locking (SELECT ... FOR NO KEY UPDATE: blocks lockers, writers and deletes, not inserts referencing the row). Locks last until the enclosing transaction ends, so callers
 * must run inside `env.transaction()`. Only records the caller may write (ACL + write rules) are locked.
 */
export interface LockOptions {
  /** Skip rows locked by another transaction instead of waiting (SKIP LOCKED). */
  skipLocked?: boolean;
  /** Fail immediately when a row is locked by another transaction (NOWAIT). */
  nowait?: boolean;
}

export interface SearchLockedOptions extends LockOptions {
  /** Required upper bound on claimed rows (max 1000). */
  limit: number;
  order?: string;
}

export interface WriteOptions {
  /**
   * Optimistic concurrency: expected write_date per record id (as returned by read()). The write
   * fails with ConcurrencyError when a listed record was modified since.
   */
  checkWriteDate?: Record<number, string | Date>;
}

export interface SearchOptions {
  offset?: number;
  limit?: number;
  order?: string;
}

export type GroupAggregate = { field: string; op: 'sum' | 'avg' | 'min' | 'max' | 'count' | 'count_distinct' };

export interface Recordset {
  readonly env: Env;
  readonly model: string;
  readonly ids: readonly number[];
  browse(ids: number | number[]): Recordset;
  search(domain: Domain, opts?: SearchOptions): Promise<Recordset>;
  searchCount(domain: Domain): Promise<number>;
  searchRead(domain: Domain, fields?: string[], opts?: SearchOptions): Promise<Record<string, unknown>[]>;
  nameSearch(name: string, domain?: Domain, opts?: SearchOptions): Promise<{ id: number; display_name: string }[]>;
  readGroup(domain: Domain, groupBy: string[], aggregates: GroupAggregate[], opts?: SearchOptions): Promise<Record<string, unknown>[]>;
  fieldsGet(fields?: string[]): Promise<Record<string, Record<string, unknown>>>;
  defaultGet(fields: string[]): Promise<Record<string, unknown>>;
  read(fields?: string[], options?: { withRowVersion?: boolean }): Promise<Record<string, unknown>[]>;
  create(vals: Record<string, unknown> | Record<string, unknown>[]): Promise<Recordset>;
  write(vals: Record<string, unknown>, opts?: WriteOptions): Promise<void>;
  /** Lock these records FOR NO KEY UPDATE (write access required); returns the ids actually locked. */
  lock(opts?: LockOptions): Promise<number[]>;
  /**
   * Queue/claim pattern: search writable records matching domain and lock them; by default
   * already-locked rows are skipped (SKIP LOCKED).
   */
  searchLocked(domain: Domain, opts: SearchLockedOptions): Promise<Recordset>;
  unlink(): Promise<void>;
  copy(defaults?: Record<string, unknown>): Promise<Recordset>;
  /** Remove transient records last updated before the cutoff; superuser only. */
  vacuum(before: Date): Promise<number>;
  call(method: string, ...args: unknown[]): Promise<unknown>;
  checkAccess(op: AccessOperation): Promise<void>;
  /** Run onchange handlers for `field` on unsaved values; returns the resulting values patch. */
  onchange(values: Record<string, unknown>, field: string): Promise<Record<string, unknown>>;
}

export interface LineVersionCheck {
  check_version?: string;
  /** Versions of delegated fields actually read, keyed by field on the line. */
  check_sources?: Record<string, string>;
}

/** Relational write commands (Odoo Command equivalents) */
export type X2ManyCommand =
  | { op: 'create'; values: Record<string, unknown> }
  | ({ op: 'update'; id: number; values: Record<string, unknown> } & LineVersionCheck)
  | ({ op: 'delete'; id: number } & LineVersionCheck)
  | { op: 'unlink'; id: number }
  | { op: 'link'; id: number }
  | { op: 'clear' }
  | { op: 'set'; ids: number[] };

// ---------- Security ----------
export type AccessOperation = 'read' | 'write' | 'create' | 'unlink';

export interface AccessRule {
  model: string;
  group: string | null;  // null = everyone
  perms: Record<AccessOperation, boolean>;
}

export interface RecordRule {
  name: string;
  model: string;
  groups: string[];      // empty = global (always applied, AND)
  domain: Domain | string; // string = sandboxed expression evaluated with { user, companyIds }
  perms: Record<AccessOperation, boolean>;
}

// ---------- Modules ----------
export interface ModuleManifest {
  name: string;
  version: string;
  summary?: string;
  depends: string[];
  models?: ModelDef[];
  access?: AccessRule[];
  rules?: RecordRule[];
  views?: ViewDef[];
  actions?: ActionDef[];
  menus?: MenuDef[];
  data?: DataRecord[];
  /**
   * NX-Expr helpers contributed by this module (name -> helper). ModuleCatalog registers them
   * process-wide tagged with this module; they fail at call time in tenants where it is not installed.
   */
  expressionHelpers?: Record<string, ModuleExpressionHelper>;
  /** Model methods this module exposes to `call_method` server actions (registered by ModuleCatalog). */
  callableMethods?: ModuleCallableMethod[];
  hooks?: {
    preInit?: (env: Env) => Promise<void>;
    postInit?: (env: Env) => Promise<void>;
    migrate?: Record<string, (env: Env) => Promise<void>>; // by version
    uninstall?: (env: Env) => Promise<void>;
  };
}

/**
 * A module NX-Expr helper: exactly one of `sync` / `resolve` (see registerExpressionHelper). It runs
 * only in tenants where the owning module is installed.
 *
 * Limitation: the installed-module gate needs the caller's registry, so module helpers are offered
 * only to ORM-evaluated expressions (computes, defaults, constraints, onchange, server actions,
 * button guards). Synchronous template evaluation (mail templates, report bodies) does not offer
 * them; there a module helper is an unknown function. Expose the value as a computed field on the
 * model and render that field instead.
 */
export interface ModuleExpressionHelper {
  /** Deterministic helpers (result depends only on arguments) may be used in stored computes. */
  pure?: boolean;
  sync?: (...args: ExprValue[]) => ExprValue;
  /** Runs with the caller's env; must apply that env's access rights. */
  resolve?: (env: Env, args: ExprValue[]) => Promise<ExprValue> | ExprValue;
  /** Changes data; unavailable in read-only evaluations. */
  sideEffects?: boolean;
  /**
   * Extra models that must exist in the tenant registry for the helper to run (the owning module must
   * always be installed there); default: the models the owning module defines. Required when the
   * module defines no models.
   */
  requires?: string[];
}

/** A model method exposed to `call_method` server actions. */
export interface ModuleCallableMethod {
  model: string;
  method: string;
}

export interface DataRecord {
  xmlId: string;          // stable external id, e.g. 'base.main_company'
  model: string;
  values: Record<string, unknown>;
  noUpdate?: boolean;
}

// ---------- UI metadata ----------
export const VIEW_TYPES = ['list', 'form', 'kanban', 'search', 'calendar', 'pivot', 'graph', 'gantt', 'map'] as const;
export type ViewType = (typeof VIEW_TYPES)[number];

export interface ViewNode {
  tag: string;            // 'field' | 'group' | 'notebook' | 'page' | 'button' | 'header' | ...
  attrs?: Record<string, unknown>;
  children?: ViewNode[];
}

export interface ViewDef {
  xmlId: string;
  model: string;
  type: ViewType;
  priority?: number;
  arch?: ViewNode;
  inherit?: { from: string; patches: ViewPatch[] };
  groups?: string[];
}

export interface ViewPatch {
  target: string;         // selector e.g. "field[name=partner_id]"
  position: 'before' | 'after' | 'inside' | 'replace' | 'attributes';
  node?: ViewNode;
  attrs?: Record<string, unknown>;
}

export interface ActionDef {
  xmlId: string;
  type: 'window' | 'server' | 'url' | 'report' | 'client';
  name: string;
  model?: string;
  viewTypes?: ViewType[];
  domain?: Domain;
  context?: Context;
  code?: string;          // server action (sandboxed)
}

export interface MenuDef {
  xmlId: string;
  name: string;
  parent?: string;
  action?: string;
  sequence?: number;
  groups?: string[];
  /** URL segment under the parent (`invoices` in /app/sales/invoices); derived from the xml id when omitted. */
  slug?: string;
}

// ---------- Errors ----------
export class EngineError extends Error {}
export class AccessError extends EngineError {}
export class ValidationError extends EngineError {}
export class MissingRecordError extends EngineError {}
export class UserError extends EngineError {}
/** Optimistic concurrency conflict: the record changed since the client read it (HTTP 409 candidate). */
export class ConcurrencyError extends ValidationError {}
