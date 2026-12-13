import {
  AccessError, ConcurrencyError, EngineError, ValidationError, VIEW_TYPES, type Env, type FieldDef, type FieldType, type ModelDef, type OnDelete, type ResolvedModel,
  type SqlDriver, type TenantHandle, type ViewNode,
} from '../contracts/index.js';
import { validateViews } from '../ui-meta/views.js';
import { compileOrder } from '../domain/compile.js';
import { validateComputedRuleOptions } from '../domain/expand-computed.js';
import { parseExpression } from '../expr/index.js';
import { recompute } from '../orm/compute.js';
import { EnvImpl, SUPERUSER_ID } from '../orm/env.js';
import { ModelRegistry, PRECISION_NAME_RE, tableName, validateCompanyDependentOptions, validateLockAfterCreate } from '../orm/registry.js';
import { applyMigration, companyValueTableName, planMigration, upgradeNaiveTimestamps, type MigrationOp } from '../schema/sync.js';
import { withDriverLock } from '../modules/lock.js';
import { userSecurity } from '../security/access.js';
import { ButtonService } from '../services/actions.js';

/** Custom (no-code) names must carry the `x_` prefix so they never clash with module names. */
const CUSTOM_MODEL_RE = /^x_[a-z0-9_]*(\.[a-z][a-z0-9_]*)*$/;
const CUSTOM_FIELD_RE = /^x_[a-z0-9_]+$/;
const FIELD_TYPES: ReadonlySet<FieldType> = new Set<FieldType>([
  'char', 'text', 'html', 'integer', 'float', 'monetary', 'boolean', 'date', 'datetime', 'selection', 'reference', 'json', 'binary',
  'many2one', 'one2many', 'many2many',
]);
const ON_DELETES: ReadonlySet<OnDelete> = new Set<OnDelete>(['cascade', 'set null', 'restrict']);

/** Engine-owned metadata tables; created at tenant open. */
export async function ensureMetadataTables(db: SqlDriver): Promise<void> {
  await db.transaction(async (tx) => {
    await tx.query({
      text: `CREATE TABLE IF NOT EXISTS nx_model (
        id SERIAL PRIMARY KEY, name TEXT NOT NULL UNIQUE, description TEXT, "order" TEXT,
        create_date TIMESTAMPTZ NOT NULL DEFAULT now())`, params: [],
    });
    await tx.query({ text: `ALTER TABLE nx_model ADD COLUMN IF NOT EXISTS expression_hooks JSONB NOT NULL DEFAULT '{}'::jsonb`, params: [] });
    // the field that names a record (display name, name_search); NULL keeps the engine default (see orm/rec-name.ts)
    await tx.query({ text: `ALTER TABLE nx_model ADD COLUMN IF NOT EXISTS rec_name TEXT`, params: [] });
    // the opt-in archive flag of a custom model; NULL keeps today's rule (see orm/active-field.ts)
    await tx.query({ text: `ALTER TABLE nx_model ADD COLUMN IF NOT EXISTS active_field TEXT`, params: [] });
    await tx.query({
      text: `CREATE TABLE IF NOT EXISTS nx_field (
        id SERIAL PRIMARY KEY, model TEXT NOT NULL, name TEXT NOT NULL, ttype TEXT NOT NULL, string TEXT, help TEXT,
        required BOOLEAN NOT NULL DEFAULT false, readonly BOOLEAN NOT NULL DEFAULT false,
        "index" BOOLEAN NOT NULL DEFAULT false, "unique" BOOLEAN NOT NULL DEFAULT false,
        default_value JSONB, selection JSONB, comodel TEXT, inverse_name TEXT, relation_table TEXT, ondelete TEXT,
        create_date TIMESTAMPTZ NOT NULL DEFAULT now(), UNIQUE (model, name))`, params: [],
    });
    // Existing tenant metadata is upgraded additively; older rows keep an empty options object.
    await tx.query({ text: `ALTER TABLE nx_field ADD COLUMN IF NOT EXISTS field_options JSONB NOT NULL DEFAULT '{}'::jsonb`, params: [] });
    // Abstract mixins attached through metadata (custom models, or module models by an administrator).
    await tx.query({
      text: `CREATE TABLE IF NOT EXISTS nx_model_mixin (
        id SERIAL PRIMARY KEY, model TEXT NOT NULL, mixin TEXT NOT NULL,
        create_date TIMESTAMPTZ NOT NULL DEFAULT now(), UNIQUE (model, mixin))`, params: [],
    });
    // tenants created before T26b used naive TIMESTAMP (UTC wall clock)
    for (const table of ['nx_model', 'nx_field', 'nx_model_mixin']) await upgradeNaiveTimestamps(tx, table, ['create_date']);
    await tx.query({
      text: `CREATE TABLE IF NOT EXISTS nx_metadata_revision (
        id SERIAL PRIMARY KEY,
        status TEXT NOT NULL CHECK (status IN ('draft', 'published', 'archived')),
        base_revision_id INTEGER,
        author_id BIGINT,
        summary TEXT,
        snapshot JSONB NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        published_at TIMESTAMPTZ
      )`, params: [],
    });
    await tx.query({
      text: `CREATE TABLE IF NOT EXISTS nx_metadata_state (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        active_revision_id INTEGER REFERENCES nx_metadata_revision(id)
      )`, params: [],
    });
  });
}

interface ModelRow { name: string; description: string | null; order: string | null; rec_name: string | null; active_field: string | null; expression_hooks: CustomModelExpressions }
interface FieldRow {
  model: string; name: string; ttype: FieldType; string: string | null; help: string | null;
  required: boolean; readonly: boolean; index: boolean; unique: boolean;
  default_value: unknown; selection: [string, string][] | null; comodel: string | null;
  inverse_name: string | null; relation_table: string | null; ondelete: OnDelete | null;
  field_options: Pick<FieldDef, 'digits' | 'translate' | 'companyDependent' | 'copy' | 'aggregator' | 'currencyField' | 'computeExpr' | 'inverseExpr' | 'searchExpr' | 'defaultExpr' | 'depends' | 'store' | 'tracking' | 'checkCompany' | 'writeGroups' | 'lockAfterCreate' | 'ratchet' | 'groups'>;
}

function rowToField(r: FieldRow): FieldDef {
  const f: FieldDef = { type: r.ttype };
  if (r.field_options?.currencyField !== undefined) f.currencyField = r.field_options.currencyField;
  if (r.field_options?.digits !== undefined) f.digits = r.field_options.digits;
  if (r.field_options?.translate !== undefined) f.translate = r.field_options.translate;
  if (r.field_options?.companyDependent !== undefined) f.companyDependent = r.field_options.companyDependent;
  if (r.field_options?.copy !== undefined) f.copy = r.field_options.copy;
  if (r.field_options?.aggregator !== undefined) f.aggregator = r.field_options.aggregator;
  if (r.field_options?.computeExpr !== undefined) f.computeExpr = r.field_options.computeExpr;
  if (r.field_options?.inverseExpr !== undefined) f.inverseExpr = r.field_options.inverseExpr;
  if (r.field_options?.searchExpr !== undefined) f.searchExpr = r.field_options.searchExpr;
  if (r.field_options?.defaultExpr !== undefined) f.defaultExpr = r.field_options.defaultExpr;
  if (r.field_options?.depends !== undefined) f.depends = r.field_options.depends;
  if (r.field_options?.store !== undefined) f.store = r.field_options.store;
  if (r.field_options?.tracking !== undefined) f.tracking = r.field_options.tracking;
  if (r.field_options?.checkCompany !== undefined) f.checkCompany = r.field_options.checkCompany;
  if (r.field_options?.writeGroups !== undefined) f.writeGroups = r.field_options.writeGroups;
  if (r.field_options?.lockAfterCreate !== undefined) f.lockAfterCreate = r.field_options.lockAfterCreate;
  if (r.field_options?.ratchet !== undefined) f.ratchet = r.field_options.ratchet;
  if (r.field_options?.groups !== undefined) f.groups = r.field_options.groups;
  if (r.string !== null) f.string = r.string;
  if (r.help !== null) f.help = r.help;
  if (r.required) f.required = true;
  if (r.readonly) f.readonly = true;
  if (r.index) f.index = true;
  if (r.unique) f.unique = true;
  // copying a unique value always collides, so unique fields are not copied unless stated otherwise
  if (f.unique && f.copy === undefined) f.copy = false;
  if (r.default_value !== null && r.default_value !== undefined) f.default = r.default_value;
  if (r.selection) f.selection = r.selection.map(([v, l]) => [v, l] as const);
  if (r.comodel !== null) f.comodel = r.comodel;
  if (r.inverse_name !== null) f.inverseName = r.inverse_name;
  if (r.relation_table !== null) f.relationTable = r.relation_table;
  if (r.ondelete !== null) f.ondelete = r.ondelete;
  return f;
}

/**
 * Read nx_model/nx_field into ModelDefs (origin 'custom'). Custom models come first; fields on
 * models not in nx_model become extensions (`extends: [name]`) appended after module defs.
 */
export async function loadCustomDefs(db: SqlDriver): Promise<ModelDef[]> {
  const models = await db.query<ModelRow>({ text: `SELECT name, description, "order", rec_name, active_field, expression_hooks FROM nx_model ORDER BY id`, params: [] });
  const mixinRows = await db.query<{ model: string; mixin: string }>({ text: `SELECT model, mixin FROM nx_model_mixin ORDER BY id`, params: [] });
  const mixins = new Map<string, string[]>();
  for (const r of mixinRows) mixins.set(r.model, [...(mixins.get(r.model) ?? []), r.mixin]);
  const fields = await db.query<FieldRow>({
    text: `SELECT model, name, ttype, string, help, required, readonly, "index", "unique", default_value, selection,
      comodel, inverse_name, relation_table, ondelete, field_options FROM nx_field ORDER BY id`, params: [],
  });
  const byModel = new Map<string, Record<string, FieldDef>>();
  for (const r of fields) {
    let fs = byModel.get(r.model);
    if (!fs) byModel.set(r.model, (fs = {}));
    fs[r.name] = rowToField(r);
  }
  const custom = new Set(models.map((m) => m.name));
  const out: ModelDef[] = models.map((m) => ({
    name: m.name, origin: 'custom', fields: byModel.get(m.name) ?? {},
    ...(mixins.has(m.name) ? { extends: mixins.get(m.name)! } : {}),
    ...(m.description !== null ? { description: m.description } : {}),
    ...(m.order !== null ? { order: m.order } : {}),
    ...(m.rec_name !== null && m.rec_name !== undefined ? { recName: m.rec_name } : {}),
    ...(m.active_field !== null && m.active_field !== undefined ? { activeField: m.active_field } : {}),
    ...modelExpressions(m.expression_hooks ?? {}),
  }));
  // Extensions of module models: custom fields and/or attached mixins, one def per model.
  const extended = new Set([...byModel.keys(), ...mixins.keys()].filter((model) => !custom.has(model)));
  for (const model of extended) {
    out.push({ name: model, extends: [model, ...(mixins.get(model) ?? [])], origin: 'custom', fields: byModel.get(model) ?? {} });
  }
  return out;
}

/**
 * Registry source combining module definitions with the tenant's custom metadata.
 * Custom extensions or relational fields that target models no longer present (e.g. the module
 * defining them became an orphan) are skipped and reported via `onSkip`, so the tenant still opens.
 */
export function combinedSource(
  db: SqlDriver, moduleDefs: () => Promise<readonly ModelDef[]>, onSkip?: (what: string) => void,
): () => Promise<ModelDef[]> {
  return async () => {
    const custom = await loadCustomDefs(db);
    const mods = await moduleDefs();
    // custom models first so module-independent; extensions of module models after module defs
    const isExtension = (d: ModelDef) => !!d.extends?.includes(d.name);
    const customModels = custom.filter((d) => !isExtension(d));
    const known = new Set([...mods.map((d) => d.name), ...customModels.map((d) => d.name)]);
    const moduleNames = new Set(mods.map((d) => d.name));
    const keep: ModelDef[] = [];
    for (const def of [...customModels, ...custom.filter(isExtension)]) {
      let d = def;
      if (isExtension(d) && !known.has(d.name)) {
        onSkip?.(`custom fields on missing model '${d.name}'`);
        continue;
      }
      if (d.extends) {
        const parents = d.extends.filter((p) => {
          if (p === d.name || moduleNames.has(p)) return true;
          onSkip?.(`mixin '${p}' on '${d.name}' (mixin missing)`);
          return false;
        });
        d = { ...d, extends: parents };
        if (!parents.length) delete d.extends;
      }
      const fields = Object.fromEntries(Object.entries(d.fields).filter(([n, f]) => {
        if (!f.comodel || known.has(f.comodel)) return true;
        onSkip?.(`custom field '${d.name}.${n}' (target '${f.comodel}' missing)`);
        return false;
      }));
      keep.push({ ...d, fields });
    }
    return [...mods, ...keep];
  };
}

export interface CustomModelInput {
  name: string;
  description?: string;
  order?: string;
  /** Field that names a record (display name and `name_search`); must be one of `fields`. Default: `x_name` when present. */
  recName?: string;
  /** Archive flag: a stored boolean field of `fields`; searches then hide records where it is not true. */
  activeField?: string;
  fields?: Record<string, FieldDef>;
  expressions?: CustomModelExpressions;
}

/** A record name must be a stored text column the model owns, so it can be shown and searched. */
function checkRecName(model: string, name: string, f: FieldDef | undefined): void {
  if (!CUSTOM_FIELD_RE.test(name) || !f) throw new ValidationError(`Record name field '${model}.${name}' does not exist`);
  if ((f.type !== 'char' && f.type !== 'text') || f.store === false || f.computeExpr || f.companyDependent) {
    throw new ValidationError(`Record name field '${model}.${name}' must be a stored text (char or text) field`);
  }
}

/** The archive flag must be a plain stored boolean the model owns, so the ORM can filter on it in SQL. */
function checkActiveField(model: string, name: string, f: FieldDef | undefined): void {
  if (!CUSTOM_FIELD_RE.test(name) || !f) throw new ValidationError(`Archive field '${model}.${name}' does not exist`);
  if (f.type !== 'boolean' || f.store === false || f.compute || f.computeExpr || f.related || f.companyDependent) {
    throw new ValidationError(`Archive field '${model}.${name}' must be a stored boolean field`);
  }
}

export interface CustomModelExpressions {
  onchange?: Record<string, string>;
  constraints?: { name: string; expression: string; fields?: string[]; message?: string }[];
}

/** Additive metadata operations available on a live store or inside an atomic schema batch. */
export interface MetadataWriter {
  readonly models: ReadonlyMap<string, ResolvedModel>;
  createModel(input: CustomModelInput, afterInsert?: (tx: SqlDriver) => Promise<void>): Promise<void>;
  addField(model: string, name: string, def: FieldDef): Promise<void>;
  setModelRecName(model: string, field: string | null): Promise<void>;
  /** Choose (or clear) the archive flag; turning it on also sets NULL values of that column to true. */
  setModelActiveField(model: string, field: string | null): Promise<void>;
  setModelExpressions(model: string, input: CustomModelExpressions): Promise<void>;
  setFieldGroups(model: string, field: string, groups: string[] | null): Promise<void>;
}

export interface MetadataBatchOptions { summary?: string }

interface MetadataBatchOperations {
  createModel(input: CustomModelInput, afterInsert?: (tx: SqlDriver) => Promise<void>): Promise<void>;
  addField(model: string, name: string, def: FieldDef): Promise<void>;
  setModelRecName(model: string, field: string | null): Promise<void>;
  setModelActiveField(model: string, field: string | null): Promise<void>;
  setModelExpressions(model: string, input: CustomModelExpressions): Promise<void>;
  setFieldGroups(model: string, field: string, groups: string[] | null): Promise<void>;
}

/** Staged additive metadata writer passed to `MetadataStore.batch`. */
export class MetadataBatch implements MetadataWriter {
  private open = true;
  private failed = false;
  private failure: unknown;
  private tail: Promise<void> = Promise.resolve();
  private operationCount = 0;

  constructor(
    private readonly currentModels: () => ReadonlyMap<string, ResolvedModel>,
    private readonly operations: MetadataBatchOperations,
  ) {}

  get models(): ReadonlyMap<string, ResolvedModel> { return this.currentModels(); }

  get hasOperations(): boolean { return this.operationCount > 0; }

  createModel(input: CustomModelInput, afterInsert?: (tx: SqlDriver) => Promise<void>): Promise<void> {
    return this.enqueue(() => this.operations.createModel(input, afterInsert));
  }

  addField(model: string, name: string, def: FieldDef): Promise<void> {
    return this.enqueue(() => this.operations.addField(model, name, def));
  }

  setModelRecName(model: string, field: string | null): Promise<void> {
    return this.enqueue(() => this.operations.setModelRecName(model, field));
  }

  setModelActiveField(model: string, field: string | null): Promise<void> {
    return this.enqueue(() => this.operations.setModelActiveField(model, field));
  }

  setModelExpressions(model: string, input: CustomModelExpressions): Promise<void> {
    return this.enqueue(() => this.operations.setModelExpressions(model, input));
  }

  setFieldGroups(model: string, field: string, groups: string[] | null): Promise<void> {
    return this.enqueue(() => this.operations.setFieldGroups(model, field, groups));
  }

  /**
   * @internal Wait until every operation the callback started (awaited or not) has finished, then close the
   * writer in the same tick as the last check, so no later operation can race with the flush on the same tx.
   */
  async drain(): Promise<void> {
    let tail: Promise<void>;
    do {
      tail = this.tail;
      await tail;
    } while (tail !== this.tail);
    this.open = false;
    if (this.failed) throw this.failure;
  }

  /** @internal Prevent a saved writer reference from mutating metadata after its transaction. */
  close(): void { this.open = false; }

  private enqueue(operation: () => Promise<void>): Promise<void> {
    if (!this.open) return Promise.reject(new EngineError('Metadata batch is no longer open'));
    this.operationCount++;
    const result = this.tail.then(async () => {
      if (this.failed) throw this.failure;
      if (!this.open) throw new EngineError('Metadata batch is no longer open');
      await operation();
    });
    this.tail = result.then(() => undefined, (error: unknown) => {
      if (!this.failed) {
        this.failed = true;
        this.failure = error;
      }
    });
    return result;
  }
}

export interface SnapshotModel {
  name: string;
  description: string | null;
  order: string | null;
  rec_name: string | null;
  /** Absent in revisions saved before the archive flag existed (same as null). */
  active_field?: string | null;
  expression_hooks: CustomModelExpressions;
}

export interface SnapshotField {
  model: string;
  name: string;
  ttype: FieldType;
  string: string | null;
  help: string | null;
  required: boolean;
  readonly: boolean;
  index: boolean;
  unique: boolean;
  default_value: unknown;
  selection: [string, string][] | null;
  comodel: string | null;
  inverse_name: string | null;
  relation_table: string | null;
  ondelete: OnDelete | null;
  field_options: FieldRow['field_options'];
}

export interface SnapshotMixin { model: string; mixin: string }

export interface SnapshotView {
  module: string;
  xml_id: string;
  model: string;
  type: string;
  priority: number;
  arch: unknown;
  inherit_from: string | null;
  patches: unknown;
  groups: string[];
}

export interface SnapshotAction {
  module: string;
  xml_id: string;
  type: string;
  name: string;
  model: string | null;
  view_types: string[] | null;
  domain: unknown;
  context: unknown;
  code: string | null;
}

export interface SnapshotMenu {
  module: string;
  xml_id: string;
  name: string;
  parent: string | null;
  action: string | null;
  sequence: number;
  groups: string[];
}

export interface SnapshotAccess {
  module: string;
  model: string;
  group_code: string;
  perm_read: boolean;
  perm_write: boolean;
  perm_create: boolean;
  perm_unlink: boolean;
}

export interface MetadataSnapshot {
  models: SnapshotModel[];
  fields: SnapshotField[];
  mixins: SnapshotMixin[];
  views: SnapshotView[];
  actions?: SnapshotAction[];
  menus?: SnapshotMenu[];
  access?: SnapshotAccess[];
}

export type MetadataRevisionStatus = 'draft' | 'published' | 'archived';

export interface MetadataRevision {
  id: number;
  status: MetadataRevisionStatus;
  baseRevisionId: number | null;
  authorId: number | null;
  summary: string | null;
  snapshot: MetadataSnapshot;
  createdAt: string;
  publishedAt: string | null;
}

export interface MetadataRevisionSummary {
  id: number;
  status: MetadataRevisionStatus;
  baseRevisionId: number | null;
  authorId: number | null;
  summary: string | null;
  createdAt: string;
  publishedAt: string | null;
}

export interface DestructiveOptions {
  /** must be true: removing custom fields/models drops columns/tables and their data */
  allowDestructive: boolean;
}

interface MetadataChangeOptions {
  destructive?: DestructiveOptions;
  target?: (op: MigrationOp) => boolean;
  dropTables?: string[];
  initialize?: (tx: SqlDriver, models: Map<string, ResolvedModel>) => Promise<void>;
}

function checkExpression(expression: string, label: string): void {
  if (typeof expression !== 'string' || !expression.trim()) throw new ValidationError(`${label} requires an NX-Expr expression`);
  try {
    parseExpression(expression);
  } catch (error) {
    throw new ValidationError(`${label}: ${error instanceof Error ? error.message : 'Invalid NX-Expr expression'}`);
  }
}

function modelExpressions(input: CustomModelExpressions): CustomModelExpressions {
  const onchange = Object.entries(input.onchange ?? {});
  const constraints = input.constraints ?? [];
  if (onchange.length > 100 || constraints.length > 100) throw new ValidationError('Too many model expressions');
  for (const [name, expression] of onchange) {
    if (!/^[a-z][a-z0-9_]*$/.test(name)) throw new ValidationError(`Invalid onchange field '${name}'`);
    checkExpression(expression, `Onchange '${name}'`);
  }
  const names = new Set<string>();
  for (const constraint of constraints) {
    if (!/^[a-z][a-z0-9_]*$/.test(constraint.name) || names.has(constraint.name)) {
      throw new ValidationError(`Duplicate or invalid constraint name '${constraint.name}'`);
    }
    names.add(constraint.name);
    checkExpression(constraint.expression, `Constraint '${constraint.name}'`);
  }
  return {
    ...(onchange.length ? { onchange: Object.fromEntries(onchange) } : {}),
    ...(constraints.length ? { constraints: constraints.map(({ name, expression, fields, message }) => ({ name, expression, fields, message })) } : {}),
  };
}

const RATCHET_TYPES: ReadonlySet<FieldType> = new Set<FieldType>(['date', 'datetime', 'integer', 'float', 'monetary']);
/** Types without a plain comparable column (x2many), or where uniqueness is meaningless or unindexable. */
const UNIQUE_REFUSED_TYPES: ReadonlySet<FieldType> = new Set<FieldType>(['one2many', 'many2many', 'boolean', 'text', 'html', 'json', 'binary', 'reference']);

/** A literal default must be plain JSON matching the field type. */
function checkLiteralDefault(model: string, name: string, f: FieldDef): void {
  const v = f.default;
  const bad = () => new ValidationError(`Default of '${model}.${name}' does not match type '${f.type}'`);
  switch (f.type) {
    case 'char': case 'text': case 'html': if (typeof v !== 'string') throw bad(); break;
    case 'integer': if (typeof v !== 'number' || !Number.isInteger(v)) throw bad(); break;
    case 'float': case 'monetary': if (typeof v !== 'number' || !Number.isFinite(v)) throw bad(); break;
    case 'boolean': if (typeof v !== 'boolean') throw bad(); break;
    case 'date': if (typeof v !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(v) || Number.isNaN(Date.parse(v))) throw bad(); break;
    case 'datetime': if (typeof v !== 'string' || Number.isNaN(Date.parse(v))) throw bad(); break;
    case 'selection': if (typeof v !== 'string' || !(f.selection ?? []).some(([k]) => k === v)) throw bad(); break;
    case 'json': break;
    default: throw new ValidationError(`'${model}.${name}' of type '${f.type}' cannot have a literal default`);
  }
}

function validateField(model: string, name: string, f: FieldDef): void {
  if (!CUSTOM_FIELD_RE.test(name)) throw new ValidationError(`Custom field '${model}.${name}' must match ${CUSTOM_FIELD_RE}`);
  if (!FIELD_TYPES.has(f.type)) throw new ValidationError(`Unknown field type '${String(f.type)}'`);
  validateCompanyDependentOptions(model, name, f);
  if (f.relationTable !== undefined || f.column1 !== undefined || f.column2 !== undefined) {
    throw new ValidationError(`Custom field '${model}.${name}' cannot choose its relation table or columns`);
  }
  if (typeof f.default === 'function' || f.compute || f.related || (f.depends && !f.computeExpr)) {
    throw new ValidationError(`Custom field '${model}.${name}' cannot use code (default function, compute, related)`);
  }
  if (f.computeExpr !== undefined) checkExpression(f.computeExpr, `Compute '${model}.${name}'`);
  validateComputedRuleOptions(model, name, f);
  if (f.defaultExpr !== undefined) {
    if (f.default !== undefined || f.computeExpr !== undefined) throw new ValidationError('A default expression cannot coexist with a literal default or compute expression');
    checkExpression(f.defaultExpr, `Default '${model}.${name}'`);
  }
  if (f.store !== undefined && (typeof f.store !== 'boolean' || f.computeExpr === undefined)) {
    throw new ValidationError('Store requires a compute expression');
  }
  if (f.depends && (!Array.isArray(f.depends) || f.depends.length > 100 || f.depends.some((dep) => typeof dep !== 'string'))) {
    throw new ValidationError('Invalid compute dependencies');
  }
  if (f.groups !== undefined) {
    if (!Array.isArray(f.groups) || !f.groups.length || f.groups.length > 20 ||
        f.groups.some((g) => typeof g !== 'string' || !/^[a-z][a-z0-9_]*[.][a-z][a-z0-9_]*$/.test(g))) {
      throw new ValidationError(`Invalid groups on '${model}.${name}'`);
    }
    if (f.required && f.default === undefined && f.defaultExpr === undefined) {
      throw new ValidationError(`'${model}.${name}' is required with groups, so it needs a default (other users could not create records)`);
    }
  }
  if (f.selectionAdd) throw new ValidationError(`Custom field '${model}.${name}' cannot extend a selection`);
  if (f.digits !== undefined) {
    const valid = typeof f.digits === 'string'
      ? PRECISION_NAME_RE.test(f.digits)
      : Array.isArray(f.digits) && f.digits.length === 2 && f.digits.every((n) => Number.isInteger(n)) && f.digits[0] >= 1 && f.digits[0] <= 1000 && f.digits[1] >= 0 && f.digits[1] <= f.digits[0];
    if (f.type !== 'float' || !valid) throw new ValidationError(`Invalid digits on '${model}.${name}'`);
  }
  if (f.translate !== undefined && (typeof f.translate !== 'boolean' || (f.translate && !['char', 'text', 'html'].includes(f.type)))) throw new ValidationError('Invalid translate flag');
  if (f.translate && f.unique) throw new ValidationError('Translated fields cannot be unique');
  if (f.unique !== undefined && typeof f.unique !== 'boolean') throw new ValidationError(`Invalid unique flag on '${model}.${name}'`);
  // a unique index needs a stored column. A stored compute is allowed (a composite key such as
  // product:location); if its backfill collides on existing rows, the whole metadata change rolls back.
  if (f.unique && (UNIQUE_REFUSED_TYPES.has(f.type) || ((f.computeExpr || f.compute || f.related) && !f.store))) {
    throw new ValidationError(`'${model}.${name}' cannot be unique (requires a stored char, integer, float, monetary, date, datetime, selection or many2one field)`);
  }
  // a literal default gives every record the same value; copying a unique value always collides
  if (f.unique && f.default !== undefined) throw new ValidationError(`'${model}.${name}' is unique, so it cannot have a literal default`);
  if (f.unique && f.copy === true) throw new ValidationError(`'${model}.${name}' is unique, so it cannot be copied`);
  if (f.copy !== undefined && typeof f.copy !== 'boolean') throw new ValidationError('Invalid copy flag');
  if (f.tracking !== undefined && typeof f.tracking !== 'boolean') throw new ValidationError('Invalid tracking flag');
  if (f.aggregator !== undefined && !['sum', 'avg', 'min', 'max', 'count', 'count_distinct'].includes(f.aggregator)) throw new ValidationError('Invalid aggregator');
  if (f.ondelete !== undefined && (f.type !== 'many2one' || !ON_DELETES.has(f.ondelete))) {
    throw new ValidationError(`Invalid ondelete '${String(f.ondelete)}' on '${model}.${name}' (many2one: cascade, set null or restrict)`);
  }
  if (f.checkCompany !== undefined && (typeof f.checkCompany !== 'boolean' || (f.checkCompany && f.type !== 'many2one'))) {
    throw new ValidationError(`checkCompany on '${model}.${name}' requires a many2one field`);
  }
  for (const flag of ['index', 'readonly'] as const) {
    if (f[flag] !== undefined && typeof f[flag] !== 'boolean') throw new ValidationError(`Invalid ${flag} flag on '${model}.${name}'`);
  }
  if (f.index && (f.type === 'one2many' || f.type === 'many2many')) throw new ValidationError(`'${model}.${name}' has no column to index`);
  if (f.writeGroups !== undefined && (!Array.isArray(f.writeGroups) || f.writeGroups.length > 50
    || f.writeGroups.some((g) => typeof g !== 'string' || !g))) {
    throw new ValidationError(`Invalid writeGroups on '${model}.${name}'`);
  }
  if (f.writeGroups?.length && f.required && f.default === undefined && f.defaultExpr === undefined) {
    throw new ValidationError(`'${model}.${name}' is required with writeGroups, so it needs a default (other users could not create records)`);
  }
  validateLockAfterCreate(model, name, f);
  if (f.ratchet !== undefined && (f.ratchet !== 'up' || !RATCHET_TYPES.has(f.type))) {
    throw new ValidationError(`ratchet 'up' on '${model}.${name}' requires a date, datetime, integer, float or monetary field`);
  }
  if (f.default !== undefined && !f.companyDependent) checkLiteralDefault(model, name, f);
  if (f.selection && !f.selection.every((p) => Array.isArray(p) && p.length === 2 && p.every((s) => typeof s === 'string'))) {
    throw new ValidationError(`Invalid selection for '${model}.${name}'`);
  }
}

function inheritsModel(registry: ModelRegistry, model: string, mixin: string, seen = new Set<string>()): boolean {
  if (seen.has(model) || !registry.models.has(model)) return false;
  seen.add(model);
  return (registry.get(model).def.extends ?? []).some((p) => p === mixin || (p !== model && inheritsModel(registry, p, mixin, seen)));
}

interface RevisionRow {
  id: number;
  status: MetadataRevisionStatus;
  base_revision_id: number | null;
  author_id: string | number | null;
  summary: string | null;
  snapshot: MetadataSnapshot;
  created_at: Date | string;
  published_at: Date | string | null;
}

function toRevisionSummary(r: Omit<RevisionRow, 'snapshot'>): MetadataRevisionSummary {
  return {
    id: r.id,
    status: r.status,
    baseRevisionId: r.base_revision_id,
    authorId: r.author_id === null || r.author_id === undefined ? null : Number(r.author_id),
    summary: r.summary,
    createdAt: r.created_at instanceof Date ? r.created_at.toISOString() : String(r.created_at),
    publishedAt: r.published_at === null || r.published_at === undefined
      ? null
      : (r.published_at instanceof Date ? r.published_at.toISOString() : String(r.published_at)),
  };
}

function toRevision(r: RevisionRow): MetadataRevision {
  return { ...toRevisionSummary(r), snapshot: r.snapshot };
}

export function fieldDefToSnapshot(model: string, name: string, f: FieldDef): SnapshotField {
  return {
    model,
    name,
    ttype: f.type,
    string: f.string ?? null,
    help: f.help ?? null,
    required: !!f.required,
    readonly: !!f.readonly,
    index: !!f.index,
    unique: !!f.unique,
    default_value: f.default === undefined ? null : f.default,
    selection: f.selection ? f.selection.map(([v, l]) => [v, l]) : null,
    comodel: f.comodel ?? null,
    inverse_name: f.inverseName ?? null,
    relation_table: f.relationTable ?? null,
    ondelete: f.ondelete ?? null,
    field_options: {
      ...(f.digits !== undefined ? { digits: f.digits } : {}),
      ...(f.translate !== undefined ? { translate: f.translate } : {}),
      ...(f.companyDependent !== undefined ? { companyDependent: f.companyDependent } : {}),
      ...(f.copy !== undefined ? { copy: f.copy } : {}),
      ...(f.aggregator !== undefined ? { aggregator: f.aggregator } : {}),
      ...(f.currencyField !== undefined ? { currencyField: f.currencyField } : {}),
      ...(f.computeExpr !== undefined ? { computeExpr: f.computeExpr } : {}),
      ...(f.inverseExpr !== undefined ? { inverseExpr: f.inverseExpr } : {}),
      ...(f.searchExpr !== undefined ? { searchExpr: f.searchExpr } : {}),
      ...(f.defaultExpr !== undefined ? { defaultExpr: f.defaultExpr } : {}),
      ...(f.depends !== undefined ? { depends: f.depends } : {}),
      ...(f.store !== undefined ? { store: f.store } : {}),
      ...(f.tracking !== undefined ? { tracking: f.tracking } : {}),
      ...(f.checkCompany !== undefined ? { checkCompany: f.checkCompany } : {}),
      ...(f.writeGroups !== undefined ? { writeGroups: f.writeGroups } : {}),
      ...(f.lockAfterCreate !== undefined ? { lockAfterCreate: f.lockAfterCreate } : {}),
      ...(f.ratchet !== undefined ? { ratchet: f.ratchet } : {}),
      ...(f.groups !== undefined ? { groups: f.groups } : {}),
    },
  };
}

export function snapshotToModelDefs(snapshot: MetadataSnapshot): ModelDef[] {
  const mixins = new Map<string, string[]>();
  for (const r of snapshot.mixins) mixins.set(r.model, [...(mixins.get(r.model) ?? []), r.mixin]);
  const byModel = new Map<string, Record<string, FieldDef>>();
  for (const r of snapshot.fields) {
    let fs = byModel.get(r.model);
    if (!fs) byModel.set(r.model, (fs = {}));
    fs[r.name] = rowToField(r);
  }
  const custom = new Set(snapshot.models.map((m) => m.name));
  const out: ModelDef[] = snapshot.models.map((m) => ({
    name: m.name, origin: 'custom', fields: byModel.get(m.name) ?? {},
    ...(mixins.has(m.name) ? { extends: mixins.get(m.name)! } : {}),
    ...(m.description !== null ? { description: m.description } : {}),
    ...(m.order !== null ? { order: m.order } : {}),
    ...(m.rec_name !== null && m.rec_name !== undefined ? { recName: m.rec_name } : {}),
    ...(m.active_field !== null && m.active_field !== undefined ? { activeField: m.active_field } : {}),
    ...modelExpressions(m.expression_hooks ?? {}),
  }));
  const extended = new Set([...byModel.keys(), ...mixins.keys()].filter((model) => !custom.has(model)));
  for (const model of extended) {
    out.push({ name: model, extends: [model, ...(mixins.get(model) ?? [])], origin: 'custom', fields: byModel.get(model) ?? {} });
  }
  return out;
}

export function validateCustomField(model: string, name: string, f: FieldDef): void {
  validateField(model, name, f);
}

export function validateCustomExpressions(input: CustomModelExpressions): CustomModelExpressions {
  return modelExpressions(input);
}

/**
 * No-code metadata service. Each change runs in one transaction: write nx_* rows, build the new
 * registry, migrate the schema; only after commit is the new registry swapped in. Any failure
 * rolls back the rows and DDL and keeps the previous registry.
 */
export class MetadataStore implements MetadataWriter {
  constructor(private readonly db: SqlDriver, private readonly registry: ModelRegistry, private readonly tenant = '') {}

  get models(): ReadonlyMap<string, ResolvedModel> { return this.registry.models; }

  static for(handle: TenantHandle): MetadataStore {
    if (!(handle.registry instanceof ModelRegistry)) throw new EngineError('Tenant registry does not support metadata changes');
    return new MetadataStore(handle.driver, handle.registry, handle.tenant);
  }

  async createModel(input: CustomModelInput, afterInsert?: (tx: SqlDriver) => Promise<void>): Promise<void> {
    await this.batch((writer) => writer.createModel(input, afterInsert), { summary: 'Live metadata change' });
  }

  /**
   * Choose the field that names the records of a custom model (display name and `name_search`), or pass null to go back
   * to the default. The field must already exist on the model and be a stored char/text field.
   */
  async setModelRecName(model: string, field: string | null): Promise<void> {
    await this.batch((writer) => writer.setModelRecName(model, field), { summary: 'Live metadata change' });
  }

  /**
   * Choose the boolean field that archives the records of a custom model, or pass null to stop filtering. The field must
   * already exist (or be added earlier in the same batch). Turning the flag on sets NULL values of that column to true,
   * so no record disappears; records that are already false stay archived.
   */
  async setModelActiveField(model: string, field: string | null): Promise<void> {
    await this.batch((writer) => writer.setModelActiveField(model, field), { summary: 'Live metadata change' });
  }

  async setModelExpressions(model: string, input: CustomModelExpressions): Promise<void> {
    await this.batch((writer) => writer.setModelExpressions(model, input), { summary: 'Live metadata change' });
  }

  async setFieldGroups(model: string, field: string, groups: string[] | null): Promise<void> {
    await this.batch((writer) => writer.setFieldGroups(model, field, groups), { summary: 'Live metadata change' });
  }

  async addField(model: string, name: string, def: FieldDef): Promise<void> {
    await this.batch((writer) => writer.addField(model, name, def), { summary: 'Live metadata change' });
  }

  /** Run additive metadata mutations as one locked transaction, migration, revision and registry swap. */
  async batch<T>(fn: (writer: MetadataWriter) => Promise<T>, opts: MetadataBatchOptions = {}): Promise<T> {
    // The registry swap must happen inside the lock callback, right after the commit (as changeLocked does):
    // a driver may still throw after the callback (e.g. PgDriver.withSchemaLock on a lost lock connection), and the
    // committed metadata must already be live in the registry by then.
    return withDriverLock(this.db, async () => {
      let committedModels: Map<string, ResolvedModel> | undefined;
      const value = await this.db.transaction(async (tx) => {
      const active = await this.ensureActiveRevisionTx(tx);
      let staged = new Map(this.registry.models);
      const initializers: ((models: Map<string, ResolvedModel>) => Promise<void>)[] = [];
      const rebuild = async (): Promise<void> => {
        staged = await this.registry.build();
        for (const model of staged.values()) {
          if (model.def.origin === 'custom' && model.table) compileOrder(model, undefined);
        }
      };
      const queueBackfill = (model: string, name: string, def: FieldDef): void => {
        if (def.computeExpr && def.store) {
          initializers.push((models) => this.initializeStoredExpression(tx, models, model, name));
        }
      };
      const writer = new MetadataBatch(() => staged, {
        createModel: async (input, afterInsert) => {
          if (!CUSTOM_MODEL_RE.test(input.name)) throw new ValidationError(`Custom model '${input.name}' must match ${CUSTOM_MODEL_RE}`);
          const table = tableName(input.name);
          if (table.length > 63) throw new ValidationError(`Custom model '${input.name}' produces a table name longer than 63 characters`);
          if (!staged.has(input.name) && [...staged.values()].some((m) => m.table === table)) {
            throw new ValidationError(`Custom model '${input.name}' conflicts with an existing table name`);
          }
          const fields = input.fields ?? {};
          for (const [name, def] of Object.entries(fields)) validateField(input.name, name, def);
          const expressions = modelExpressions(input.expressions ?? {});
          if (input.recName !== undefined) checkRecName(input.name, input.recName, fields[input.recName]);
          if (input.activeField !== undefined) checkActiveField(input.name, input.activeField, fields[input.activeField]);
          const dup = await tx.query({ text: `SELECT 1 FROM nx_model WHERE name = $1`, params: [input.name] });
          if (dup.length || staged.has(input.name)) throw new ValidationError(`Model '${input.name}' already exists`);
          await tx.query({
            text: `INSERT INTO nx_model (name, description, "order", rec_name, active_field, expression_hooks) VALUES ($1, $2, $3, $4, $5, $6::jsonb)`,
            params: [input.name, input.description ?? null, input.order ?? null, input.recName ?? null, input.activeField ?? null, JSON.stringify(expressions)],
          });
          for (const [name, def] of Object.entries(fields)) await this.insertField(tx, input.name, name, def, staged);
          await afterInsert?.(tx);
          await rebuild();
          for (const [name, def] of Object.entries(fields)) queueBackfill(input.name, name, def);
        },
        addField: async (model, name, def) => {
          validateField(model, name, def);
          const target = staged.get(model);
          if (!target) throw new ValidationError(`Unknown model '${model}'`);
          if (target.fields.has(name) || target.companyDependentFields?.has(name)) {
            throw new ValidationError(`Field '${model}.${name}' already exists`);
          }
          // a DB-level cascade would delete module-owned rows around ACLs, rules, hooks and immutability
          if (def.ondelete === 'cascade' && target.def.origin !== 'custom') {
            throw new ValidationError(`ondelete 'cascade' is only allowed on custom models; '${model}' is module-owned (use 'restrict' or 'set null')`);
          }
          await this.insertField(tx, model, name, def, staged);
          await rebuild();
          queueBackfill(model, name, def);
        },
        setModelRecName: async (model, field) => {
          const target = staged.get(model);
          const rows = await tx.query({ text: `SELECT 1 FROM nx_model WHERE name = $1`, params: [model] });
          if (!target || !rows.length) throw new ValidationError(`Unknown custom model '${model}'`);
          if (field !== null) checkRecName(model, field, target.def.fields[field]);
          await tx.query({ text: `UPDATE nx_model SET rec_name = $2 WHERE name = $1`, params: [model, field] });
          await rebuild();
        },
        setModelActiveField: async (model, field) => {
          const target = staged.get(model);
          const rows = await tx.query({ text: `SELECT 1 FROM nx_model WHERE name = $1`, params: [model] });
          if (!target || !rows.length) throw new ValidationError(`Unknown custom model '${model}'`);
          if (field !== null) checkActiveField(model, field, target.def.fields[field]);
          await tx.query({ text: `UPDATE nx_model SET active_field = $2 WHERE name = $1`, params: [model, field] });
          await rebuild();
          // the column may only be created when this batch is flushed: backfill after the migration, in the same transaction
          if (field !== null) initializers.push((models) => this.backfillActiveField(tx, models, model, field));
        },
        setModelExpressions: async (model, input) => {
          const expressions = modelExpressions(input);
          const rows = await tx.query({
            text: `UPDATE nx_model SET expression_hooks = $2::jsonb WHERE name = $1 RETURNING id`,
            params: [model, JSON.stringify(expressions)],
          });
          if (!rows.length) throw new ValidationError(`Unknown custom model '${model}'`);
          await rebuild();
        },
        setFieldGroups: async (model, field, groups) => {
          const target = staged.get(model);
          const existing = target?.fields.get(field) ?? target?.companyDependentFields?.get(field);
          const rows = await tx.query<{ field_options: Record<string, unknown> | null }>({
            text: `SELECT field_options FROM nx_field WHERE model = $1 AND name = $2`,
            params: [model, field],
          });
          if (!target || !existing || !rows.length) throw new ValidationError(`Unknown custom field '${model}.${field}'`);
          if (groups !== null) {
            if (!Array.isArray(groups) || !groups.length || groups.length > 20 ||
                groups.some((g) => typeof g !== 'string' || !/^[a-z][a-z0-9_]*[.][a-z][a-z0-9_]*$/.test(g))) {
              throw new ValidationError(`Invalid groups on '${model}.${field}'`);
            }
            if (existing.required && existing.default === undefined && existing.defaultExpr === undefined) {
              throw new ValidationError(`'${model}.${field}' is required with groups, so it needs a default (other users could not create records)`);
            }
            await this.checkGroupCodes(tx, staged, groups, 'groups');
          }
          const nextOpts: Record<string, unknown> = { ...(rows[0]!.field_options ?? {}) };
          if (groups === null) delete nextOpts.groups;
          else nextOpts.groups = groups;
          await tx.query({
            text: `UPDATE nx_field SET field_options = $3::jsonb WHERE model = $1 AND name = $2`,
            params: [model, field, JSON.stringify(nextOpts)],
          });
          await rebuild();
        },
      });

      try {
        const result = await fn(writer);
        await writer.drain();
        if (writer.hasOperations) {
          await this.flushMetadata(tx, active.id, staged, {
            initializers, summary: opts.summary ?? 'Live metadata batch',
          });
          committedModels = staged;
        }
        return result;
      } catch (error) {
        try { await writer.drain(); } catch { /* preserve the original batch failure */ }
        writer.close();
        throw error;
      }
      });
      if (committedModels) this.registry.swap(committedModels);
      return value;
    });
  }

  async removeField(model: string, name: string, opts: DestructiveOptions): Promise<void> {
    let table: string | null = null;
    const dropTables: string[] = [];
    await this.change(async (tx) => {
      // resolve the table inside the transaction, from the registry as it stands now
      const target = this.registry.models.get(model);
      table = target?.table ?? null;
      if (table && target?.companyDependentFields?.has(name)) dropTables.push(companyValueTableName(table, name));
      const del = await tx.query({ text: `DELETE FROM nx_field WHERE model = $1 AND name = $2 RETURNING id`, params: [model, name] });
      if (!del.length) throw new ValidationError(`No custom field '${model}.${name}'`);
      // the record name falls back to the default when its field goes away
      await tx.query({ text: `UPDATE nx_model SET rec_name = NULL WHERE name = $1 AND rec_name = $2`, params: [model, name] });
      await tx.query({ text: `UPDATE nx_model SET active_field = NULL WHERE name = $1 AND active_field = $2`, params: [model, name] });
      if (!table) throw new ValidationError(`Model '${model}' has no table`);
    }, {
      destructive: opts, dropTables,
      target: (op) => dropTables.length ? op.kind === 'drop_table' && dropTables.includes(op.table)
        : op.kind === 'drop_column' && op.table === table && op.column === name,
    });
  }

  async removeModel(name: string, opts: DestructiveOptions): Promise<void> {
    const table = this.registry.models.get(name)?.table ?? tableName(name);
    const dropTables: string[] = [];
    await this.change(async (tx) => {
      const del = await tx.query({ text: `DELETE FROM nx_model WHERE name = $1 RETURNING id`, params: [name] });
      if (!del.length) throw new ValidationError(`No custom model '${name}'`);
      const refs = await tx.query<{ model: string; name: string }>({
        text: `SELECT model, name FROM nx_field WHERE comodel = $1 AND model <> $1 ORDER BY model, name`, params: [name],
      });
      if (refs.length) {
        throw new ValidationError(`Model '${name}' is still referenced by ${refs.map((r) => `${r.model}.${r.name}`).join(', ')}`);
      }
      await tx.query({ text: `DELETE FROM nx_field WHERE model = $1`, params: [name] });
      await tx.query({ text: `DELETE FROM nx_model_mixin WHERE model = $1`, params: [name] });
      for (const field of this.registry.models.get(name)?.companyDependentFields?.keys() ?? []) {
        dropTables.push(companyValueTableName(table, field));
      }
      dropTables.push(table);
    }, { destructive: opts, target: (op) => op.kind === 'drop_table' && dropTables.includes(op.table), dropTables });
  }

  /**
   * Attach an abstract module mixin (e.g. 'mail.thread', 'mail.activity.mixin') to a model; it is
   * persisted in nx_model_mixin and reapplied on every registry rebuild, and the schema is synced.
   * Only administrators may do this, on any target: `actor` must be the superuser (uid 1) or a
   * member of base.group_system; sudo() does not count. Stored computed fields the mixin adds are
   * initialized on existing rows; a mixin with required fields cannot be added to a populated table.
   */
  async addMixin(model: string, mixin: string, opts: { actor?: Env } = {}): Promise<void> {
    await this.checkMixinTarget(model, mixin, opts.actor);
    const check = () => {
      const parent = this.registry.models.get(mixin);
      if (!parent || !parent.def.abstract || parent.def.origin !== 'module') throw new ValidationError(`'${mixin}' is not an abstract module mixin`);
      if (inheritsModel(this.registry, model, mixin)) throw new ValidationError(`Model '${model}' already inherits '${mixin}'`);
      return parent;
    };
    check(); // fail fast before taking the metadata lock
    let added: { name: string; required?: boolean }[] = [];
    let existing = this.registry.get(model);
    await this.change(async (tx) => {
      // recompute under the metadata lock: another change may have altered the model meanwhile
      const parent = check();
      existing = this.registry.get(model);
      added = [...parent.fields.values()].filter((f) => !existing.fields.has(f.name));
      await tx.query({ text: `INSERT INTO nx_model_mixin (model, mixin) VALUES ($1, $2)`, params: [model, mixin] });
      const required = added.filter((f) => f.required);
      if (required.length) {
        const rows = await tx.query({ text: `SELECT 1 FROM "${existing.table}" LIMIT 1`, params: [] });
        if (rows.length) throw new ValidationError(`Mixin '${mixin}' adds required fields (${required.map((f) => f.name).join(', ')}) to '${model}', which has records`);
      }
    }, {
      initialize: async (tx, models) => {
        const target = models.get(model)!;
        for (const f of added) {
          const field = target.fields.get(f.name);
          if (field && (field.compute || field.computeExpr || field.related) && field.store) await this.initializeStoredExpression(tx, models, model, f.name);
        }
      },
    });
  }

  /** Detach a mixin attached with addMixin. Columns the mixin added are dropped (destructive). */
  async removeMixin(model: string, mixin: string, opts: DestructiveOptions & { actor?: Env }): Promise<void> {
    await this.checkMixinTarget(model, mixin, opts.actor);
    const table = this.registry.models.get(model)?.table ?? null;
    const own = new Set(this.registry.models.get(mixin)?.fields.keys() ?? []);
    await this.change(async (tx) => {
      const del = await tx.query({ text: `DELETE FROM nx_model_mixin WHERE model = $1 AND mixin = $2 RETURNING id`, params: [model, mixin] });
      if (!del.length) throw new ValidationError(`Mixin '${mixin}' was not attached to '${model}' through metadata`);
    }, { destructive: opts, target: (op) => op.kind === 'drop_column' && op.table === table && own.has(op.column) });
  }

  /** Mixins attached through metadata, optionally for one model (metadata read, like list(); callers gate access). */
  async listMixins(model?: string): Promise<{ model: string; mixin: string }[]> {
    return this.db.query<{ model: string; mixin: string }>(model === undefined
      ? { text: `SELECT model, mixin FROM nx_model_mixin ORDER BY id`, params: [] }
      : { text: `SELECT model, mixin FROM nx_model_mixin WHERE model = $1 ORDER BY id`, params: [model] });
  }

  private async checkMixinTarget(model: string, mixin: string, actor?: Env): Promise<void> {
    if (typeof model !== 'string' || typeof mixin !== 'string') throw new ValidationError('Model and mixin names are required');
    const target = this.registry.models.get(model);
    if (!target || !target.table) throw new ValidationError(`Unknown concrete model '${model}'`);
    const denied = () => new AccessError(`Changing mixins of '${model}' requires an administrator`);
    if (!actor) throw denied();
    if (this.tenant && actor.tenant !== this.tenant) throw new AccessError('Actor belongs to another tenant');
    if (actor.uid === SUPERUSER_ID) return;
    // decide on the real user: a sudo() env of a normal user is not an administrator
    const user = new EnvImpl({ tenant: this.tenant || actor.tenant, uid: actor.uid, registry: this.registry, db: this.db });
    if (!(await userSecurity(user)).groups.has('base.group_system')) throw denied();
  }

  async list(): Promise<ModelDef[]> {
    const defs = await loadCustomDefs(this.db);
    // This inventory backs Studio; staged fields are only visible to the schema loader.
    return defs.map((def) => ({
      ...def, fields: Object.fromEntries(Object.entries(def.fields).filter(([, field]) => !field.companyDependent)),
    }));
  }

  /** Records created before the flag existed hold NULL; the ORM filter is `= true`, so make them active. False stays false. */
  private async backfillActiveField(
    tx: SqlDriver, models: ReadonlyMap<string, ResolvedModel>, model: string, field: string,
  ): Promise<void> {
    const table = models.get(model)?.table;
    if (!table || !CUSTOM_FIELD_RE.test(field)) return;
    await tx.query({ text: `UPDATE "${table}" SET "${field}" = TRUE WHERE "${field}" IS NULL`, params: [] });
  }

  private async initializeStoredExpression(
    tx: SqlDriver, models: Map<string, ResolvedModel>, model: string, field: string,
  ): Promise<void> {
    const registry = new ModelRegistry(async () => []);
    registry.swap(models);
    const env = new EnvImpl({ tenant: this.tenant, uid: SUPERUSER_ID, registry, db: tx, context: { activeTest: false } });
    let afterId = 0;
    while (true) {
      const records = await env.model(model).search([['id', '>', afterId]], { limit: 250, order: 'id asc' });
      if (!records.ids.length) return;
      await recompute(env, new Map([[model, new Map([[field, new Set(records.ids)]])]]));
      afterId = records.ids[records.ids.length - 1]!;
      env.cache.invalidate();
    }
  }

  private async checkGroupCodes(
    tx: SqlDriver, models: ReadonlyMap<string, ResolvedModel>, codes: string[] | undefined, label: string,
  ): Promise<void> {
    if (!codes?.length) return;
    const groups = models.get('res.groups');
    if (!groups?.table) throw new ValidationError(`${label} requires the base module`);
    const marks = codes.map((_, i) => `$${i + 1}`).join(', ');
    const found = await tx.query<{ code: string }>({ text: `SELECT code FROM "${groups.table}" WHERE code IN (${marks})`, params: codes });
    const have = new Set(found.map((r) => r.code));
    const unknown = codes.filter((g) => !have.has(g));
    if (unknown.length) throw new ValidationError(`Unknown group(s) in ${label}: ${unknown.join(', ')}`);
  }

  private async insertField(
    tx: SqlDriver, model: string, name: string, f: FieldDef, models: ReadonlyMap<string, ResolvedModel>,
  ): Promise<void> {
    await this.checkGroupCodes(tx, models, f.writeGroups, 'writeGroups');
    await this.checkGroupCodes(tx, models, f.groups, 'groups');
    if (f.comodel && f.comodel !== model && !models.has(f.comodel)) {
      const known = await tx.query({ text: `SELECT 1 FROM nx_model WHERE name = $1`, params: [f.comodel] });
      if (!known.length) throw new ValidationError(`Field '${model}.${name}' references unknown model '${f.comodel}'`);
    }
    await tx.query({
      text: `INSERT INTO nx_field (model, name, ttype, string, help, required, readonly, "index", "unique",
        default_value, selection, comodel, inverse_name, relation_table, ondelete, field_options)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb, $11::jsonb, $12, $13, $14, $15, $16::jsonb)`,
      params: [
        model, name, f.type, f.string ?? null, f.help ?? null, !!f.required, !!f.readonly, !!f.index, !!f.unique,
        f.default === undefined ? null : JSON.stringify(f.default),
        f.selection ? JSON.stringify(f.selection) : null,
        f.comodel ?? null, f.inverseName ?? null, f.relationTable ?? null, f.ondelete ?? null,
        JSON.stringify({
          digits: f.digits, translate: f.translate, companyDependent: f.companyDependent, copy: f.copy, aggregator: f.aggregator, currencyField: f.currencyField,
          computeExpr: f.computeExpr, inverseExpr: f.inverseExpr, searchExpr: f.searchExpr, defaultExpr: f.defaultExpr, depends: f.depends, store: f.store, tracking: f.tracking,
          checkCompany: f.checkCompany, writeGroups: f.writeGroups, lockAfterCreate: f.lockAfterCreate, ratchet: f.ratchet, groups: f.groups,
        }),
      ],
    });
  }

  /**
   * Run `mutate`, rebuild the registry from the (uncommitted) metadata and migrate the schema.
   * Destructive ops are applied only when they match `target` and the caller passed allowDestructive;
   * unrelated destructive drift in the database is left untouched.
   */
  private async change(
    mutate: (tx: SqlDriver) => Promise<void>,
    opts: MetadataChangeOptions = {},
  ): Promise<void> {
    if (opts.target && opts.destructive?.allowDestructive !== true) {
      throw new EngineError('Removing custom metadata drops data; pass { allowDestructive: true }');
    }
    // shared with ModuleService so module and metadata changes never interleave
    await withDriverLock(this.db, () => this.changeLocked(mutate, opts));
  }

  async changeLive<T>(mutate: (tx: SqlDriver) => Promise<T>): Promise<T> {
    return withDriverLock(this.db, () =>
      this.db.transaction(async (tx) => {
        const active = await this.ensureActiveRevisionTx(tx);
        const result = await mutate(tx);
        await this.recordLiveRevisionTx(tx, active.id);
        return result;
      }),
    );
  }

  private async changeLocked(
    mutate: (tx: SqlDriver) => Promise<void>,
    { destructive, target, dropTables, initialize }: MetadataChangeOptions,
  ): Promise<void> {
    const next = await this.db.transaction(async (tx) => {
      const active = await this.ensureActiveRevisionTx(tx);
      await mutate(tx);
      const models: Map<string, ResolvedModel> = await this.registry.build();
      // reject metadata that would break queries later (e.g. an invalid default order)
      for (const m of models.values()) if (m.def.origin === 'custom' && m.table) compileOrder(m, undefined);
      await this.flushMetadata(tx, active.id, models, {
        destructive, target, dropTables, initialize,
      });
      return models;
    });
    this.registry.swap(next);
  }

  private async flushMetadata(
    tx: SqlDriver,
    baseRevisionId: number,
    models: Map<string, ResolvedModel>,
    options: MetadataChangeOptions & {
      initializers?: ((models: Map<string, ResolvedModel>) => Promise<void>)[];
      summary?: string;
    } = {},
  ): Promise<void> {
    const { destructive, target, dropTables, initialize, initializers = [], summary = 'Live metadata change' } = options;
    const plan = await planMigration(models, tx, { dropTables });
    const ops = plan.ops.filter((op) => !op.destructive || (target?.(op) ?? false));
    await applyMigration({ ...plan, ops }, tx, { allowDestructive: destructive?.allowDestructive === true });
    await initialize?.(tx, models);
    for (const run of initializers) await run(models);
    await this.recordLiveRevisionTx(tx, baseRevisionId, summary);
  }

  private async recordLiveRevisionTx(tx: SqlDriver, baseRevisionId: number, summary = 'Live metadata change'): Promise<void> {
    const snapshot = await this.captureLiveSnapshot(tx);
    const [revision] = await tx.query<RevisionRow>({
      text: `INSERT INTO nx_metadata_revision (status, base_revision_id, summary, snapshot, published_at)
             VALUES ('published', $1, $3, $2::jsonb, now())
             RETURNING id, status, base_revision_id, author_id, summary, snapshot, created_at, published_at`,
      params: [baseRevisionId, JSON.stringify(snapshot), summary],
    });
    await tx.query({ text: `UPDATE nx_metadata_state SET active_revision_id = $1 WHERE id = 1`, params: [revision!.id] });
  }

  private async tableExists(tx: SqlDriver, name: string): Promise<boolean> {
    const [row] = await tx.query<{ ok: boolean }>({ text: `SELECT to_regclass($1) IS NOT NULL AS ok`, params: [name] });
    return !!row?.ok;
  }

  async captureLiveSnapshot(tx: SqlDriver = this.db): Promise<MetadataSnapshot> {
    const models = await tx.query<SnapshotModel>({
      text: `SELECT name, description, "order", rec_name, active_field, expression_hooks FROM nx_model ORDER BY id`, params: [],
    });
    const fields = await tx.query<SnapshotField>({
      text: `SELECT model, name, ttype, string, help, required, readonly, "index", "unique", default_value, selection,
        comodel, inverse_name, relation_table, ondelete, field_options FROM nx_field ORDER BY id`, params: [],
    });
    const mixins = await tx.query<SnapshotMixin>({
      text: `SELECT model, mixin FROM nx_model_mixin ORDER BY id`, params: [],
    });
    const views = (await this.tableExists(tx, 'nx_view'))
      ? await tx.query<SnapshotView>({
        text: `SELECT module, xml_id, model, type, priority, arch, inherit_from, patches, groups
               FROM nx_view WHERE module = 'studio' ORDER BY id`, params: [],
      })
      : [];
    const actions = (await this.tableExists(tx, 'nx_action'))
      ? await tx.query<SnapshotAction>({
        text: `SELECT module, xml_id, type, name, model, view_types, domain, context, code
               FROM nx_action WHERE module = 'studio' ORDER BY id`, params: [],
      })
      : [];
    const menus = (await this.tableExists(tx, 'nx_menu'))
      ? await tx.query<SnapshotMenu>({
        text: `SELECT module, xml_id, name, parent, action, sequence, groups
               FROM nx_menu WHERE module = 'studio' ORDER BY id`, params: [],
      })
      : [];
    const access = (await this.tableExists(tx, 'nx_access'))
      ? await tx.query<SnapshotAccess>({
        text: `SELECT module, model, group_code, perm_read, perm_write, perm_create, perm_unlink
               FROM nx_access WHERE module = 'studio' ORDER BY id`, params: [],
      })
      : [];
    return { models, fields, mixins, views, actions, menus, access };
  }

  private async ensureActiveRevisionTx(tx: SqlDriver): Promise<MetadataRevision> {
    await ensureMetadataTables(tx);
    const state = await tx.query<{ active_revision_id: number | null }>({
      text: `SELECT active_revision_id FROM nx_metadata_state WHERE id = 1 FOR UPDATE`, params: [],
    });
    if (state[0]?.active_revision_id) {
      const [rev] = await tx.query<RevisionRow>({
        text: `SELECT id, status, base_revision_id, author_id, summary, snapshot, created_at, published_at
               FROM nx_metadata_revision WHERE id = $1`,
        params: [state[0].active_revision_id],
      });
      if (rev) return toRevision(rev);
    }
    const snapshot = await this.captureLiveSnapshot(tx);
    const [inserted] = await tx.query<RevisionRow>({
      text: `INSERT INTO nx_metadata_revision (status, base_revision_id, summary, snapshot, published_at)
             VALUES ('published', NULL, 'Initial live state', $1::jsonb, now())
             RETURNING id, status, base_revision_id, author_id, summary, snapshot, created_at, published_at`,
      params: [JSON.stringify(snapshot)],
    });
    await tx.query({
      text: `INSERT INTO nx_metadata_state (id, active_revision_id) VALUES (1, $1)
             ON CONFLICT (id) DO UPDATE SET active_revision_id = EXCLUDED.active_revision_id`,
      params: [inserted!.id],
    });
    return toRevision(inserted!);
  }

  async listRevisions(): Promise<{ activeRevisionId: number | null; revisions: MetadataRevisionSummary[] }> {
    await ensureMetadataTables(this.db);
    const state = await this.db.query<{ active_revision_id: number | null }>({
      text: `SELECT active_revision_id FROM nx_metadata_state WHERE id = 1`, params: [],
    });
    const rows = await this.db.query<Omit<RevisionRow, 'snapshot'>>({
      text: `SELECT id, status, base_revision_id, author_id, summary, created_at, published_at
             FROM nx_metadata_revision ORDER BY id DESC`, params: [],
    });
    return { activeRevisionId: state[0]?.active_revision_id ?? null, revisions: rows.map(toRevisionSummary) };
  }

  async getRevision(id: number): Promise<MetadataRevision | null> {
    await ensureMetadataTables(this.db);
    const [row] = await this.db.query<RevisionRow>({
      text: `SELECT id, status, base_revision_id, author_id, summary, snapshot, created_at, published_at
             FROM nx_metadata_revision WHERE id = $1`, params: [id],
    });
    return row ? toRevision(row) : null;
  }

  async getActiveRevision(): Promise<MetadataRevision> {
    return this.db.transaction((tx) => this.ensureActiveRevisionTx(tx));
  }

  async getDraftRevision(): Promise<MetadataRevision | null> {
    await ensureMetadataTables(this.db);
    const [row] = await this.db.query<RevisionRow>({
      text: `SELECT id, status, base_revision_id, author_id, summary, snapshot, created_at, published_at
             FROM nx_metadata_revision WHERE status = 'draft' ORDER BY id DESC LIMIT 1`, params: [],
    });
    return row ? toRevision(row) : null;
  }

  async createDraft(opts: { authorId?: number; summary?: string } = {}): Promise<MetadataRevision> {
    return withDriverLock(this.db, () =>
      this.db.transaction(async (tx) => {
        const active = await this.ensureActiveRevisionTx(tx);
        const [existing] = await tx.query<RevisionRow>({
          text: `SELECT id, status, base_revision_id, author_id, summary, snapshot, created_at, published_at
                 FROM nx_metadata_revision WHERE status = 'draft' ORDER BY id DESC LIMIT 1 FOR UPDATE`, params: [],
        });
        if (existing) return toRevision(existing);
        const [created] = await tx.query<RevisionRow>({
          text: `INSERT INTO nx_metadata_revision (status, base_revision_id, author_id, summary, snapshot)
                 VALUES ('draft', $1, $2, $3, $4::jsonb)
                 RETURNING id, status, base_revision_id, author_id, summary, snapshot, created_at, published_at`,
          params: [active.id, opts.authorId ?? null, opts.summary ?? null, JSON.stringify(active.snapshot)],
        });
        return toRevision(created!);
      }),
    );
  }

  async updateDraft(revisionId: number, mutate: (snapshot: MetadataSnapshot) => void | Promise<void>): Promise<MetadataRevision> {
    return withDriverLock(this.db, () =>
      this.db.transaction(async (tx) => {
        await ensureMetadataTables(tx);
        const [row] = await tx.query<RevisionRow>({
          text: `SELECT id, status, base_revision_id, author_id, summary, snapshot, created_at, published_at
                 FROM nx_metadata_revision WHERE id = $1 FOR UPDATE`, params: [revisionId],
        });
        if (!row) throw new ValidationError(`Unknown metadata revision ${revisionId}`);
        if (row.status !== 'draft') throw new ValidationError(`Metadata revision ${revisionId} is '${row.status}', not 'draft'`);
        const snapshot = structuredClone(row.snapshot);
        await mutate(snapshot);
        const [updated] = await tx.query<RevisionRow>({
          text: `UPDATE nx_metadata_revision SET snapshot = $2::jsonb WHERE id = $1
                 RETURNING id, status, base_revision_id, author_id, summary, snapshot, created_at, published_at`,
          params: [revisionId, JSON.stringify(snapshot)],
        });
        return toRevision(updated!);
      }),
    );
  }

  async discardDraft(revisionId: number): Promise<void> {
    await withDriverLock(this.db, () =>
      this.db.transaction(async (tx) => {
        await ensureMetadataTables(tx);
        const [row] = await tx.query<{ status: string }>({
          text: `SELECT status FROM nx_metadata_revision WHERE id = $1 FOR UPDATE`, params: [revisionId],
        });
        if (!row) throw new ValidationError(`Unknown metadata revision ${revisionId}`);
        if (row.status !== 'draft') throw new ValidationError(`Metadata revision ${revisionId} is not a draft`);
        await tx.query({ text: `UPDATE nx_metadata_revision SET status = 'archived' WHERE id = $1`, params: [revisionId] });
      }),
    );
  }

  async draftCreateModel(
    revisionId: number,
    input: CustomModelInput,
    studioMeta?: { action?: SnapshotAction; menu?: SnapshotMenu; access?: SnapshotAccess },
  ): Promise<MetadataRevision> {
    if (!CUSTOM_MODEL_RE.test(input.name)) throw new ValidationError(`Custom model '${input.name}' must match ${CUSTOM_MODEL_RE}`);
    const table = tableName(input.name);
    if (table.length > 63) throw new ValidationError(`Custom model '${input.name}' produces a table name longer than 63 characters`);
    if (!this.registry.models.has(input.name) && [...this.registry.models.values()].some((m) => m.table === table)) {
      throw new ValidationError(`Custom model '${input.name}' conflicts with an existing table name`);
    }
    const fields = input.fields ?? {};
    for (const [n, f] of Object.entries(fields)) validateField(input.name, n, f);
    const expressions = modelExpressions(input.expressions ?? {});
    if (input.recName !== undefined) checkRecName(input.name, input.recName, fields[input.recName]);
    if (input.activeField !== undefined) checkActiveField(input.name, input.activeField, fields[input.activeField]);
    return this.updateDraft(revisionId, (snap) => {
      if (snap.models.some((m) => m.name === input.name) || this.registry.models.has(input.name)) {
        throw new ValidationError(`Model '${input.name}' already exists`);
      }
      snap.models.push({
        name: input.name,
        description: input.description ?? null,
        order: input.order ?? null,
        rec_name: input.recName ?? null,
        active_field: input.activeField ?? null,
        expression_hooks: expressions,
      });
      for (const [n, f] of Object.entries(fields)) snap.fields.push(fieldDefToSnapshot(input.name, n, f));
      if (studioMeta?.action) (snap.actions ??= []).push(studioMeta.action);
      if (studioMeta?.menu) (snap.menus ??= []).push(studioMeta.menu);
      if (studioMeta?.access) (snap.access ??= []).push(studioMeta.access);
    });
  }

  async draftAddField(revisionId: number, model: string, name: string, def: FieldDef): Promise<MetadataRevision> {
    validateField(model, name, def);
    return this.updateDraft(revisionId, (snap) => {
      const inSnap = snap.models.some((m) => m.name === model);
      const inReg = this.registry.models.has(model);
      if (!inSnap && !inReg) throw new ValidationError(`Unknown model '${model}'`);
      if (snap.fields.some((f) => f.model === model && f.name === name)
        || this.registry.models.get(model)?.fields.has(name)
        || this.registry.models.get(model)?.companyDependentFields?.has(name)) {
        throw new ValidationError(`Field '${model}.${name}' already exists`);
      }
      if (def.ondelete === 'cascade' && !inSnap && this.registry.models.get(model)?.def.origin !== 'custom') {
        throw new ValidationError(`ondelete 'cascade' is only allowed on custom models; '${model}' is module-owned (use 'restrict' or 'set null')`);
      }
      if (def.comodel && def.comodel !== model && !this.registry.models.has(def.comodel) && !snap.models.some((m) => m.name === def.comodel)) {
        throw new ValidationError(`Field '${model}.${name}' references unknown model '${def.comodel}'`);
      }
      snap.fields.push(fieldDefToSnapshot(model, name, def));
    });
  }

  async draftSetRecName(revisionId: number, model: string, field: string | null): Promise<MetadataRevision> {
    return this.updateDraft(revisionId, (snap) => {
      const target = snap.models.find((m) => m.name === model);
      if (!target) throw new ValidationError(`Unknown custom model '${model}'`);
      if (field !== null) {
        const snapField = snap.fields.find((f) => f.model === model && f.name === field);
        checkRecName(model, field, snapField ? rowToField(snapField) : this.registry.models.get(model)?.def.fields[field]);
      }
      target.rec_name = field;
    });
  }

  async draftSetExpressions(revisionId: number, model: string, input: CustomModelExpressions): Promise<MetadataRevision> {
    const expressions = modelExpressions(input);
    return this.updateDraft(revisionId, (snap) => {
      const target = snap.models.find((m) => m.name === model);
      if (!target) throw new ValidationError(`Unknown custom model '${model}'`);
      target.expression_hooks = expressions;
    });
  }

  async draftUpsertView(
    revisionId: number, view: SnapshotView, validate?: (snapshot: MetadataSnapshot) => Promise<void>,
  ): Promise<MetadataRevision> {
    return this.updateDraft(revisionId, async (snap) => {
      const isCustom = snap.models.some((m) => m.name === view.model) || this.registry.models.get(view.model)?.def.origin === 'custom';
      if (!isCustom) throw new ValidationError('Studio views can only be added to custom models');
      const knownFields = new Set<string>(this.registry.models.get(view.model)?.fields.keys() ?? []);
      if (snap.models.some((m) => m.name === view.model)) {
        for (const magic of ['id', 'create_date', 'write_date', 'create_uid', 'write_uid']) knownFields.add(magic);
      }
      for (const f of snap.fields) if (f.model === view.model) knownFields.add(f.name);
      const visit = (node: { tag?: string; attrs?: Record<string, unknown>; children?: unknown[] }) => {
        if (node.tag === 'field') {
          const name = node.attrs?.name;
          if (typeof name !== 'string' || !knownFields.has(name)) {
            throw new ValidationError(`Unknown field '${String(name)}' on '${view.model}'`);
          }
        }
        for (const child of node.children ?? []) visit(child as typeof node);
      };
      if (view.arch && typeof view.arch === 'object') visit(view.arch as { tag?: string; attrs?: Record<string, unknown>; children?: unknown[] });
      // In draft mode, replacing the primary view for (model, type) or an existing xml_id is allowed.
      snap.views = snap.views.filter((v) =>
        v.xml_id !== view.xml_id && !(view.inherit_from === null && v.inherit_from === null && v.model === view.model && v.type === view.type),
      );
      snap.views.push(view);
      await validate?.(snap);
    });
  }

  async publishRevision(
    revisionId: number,
    opts: { allowDestructive?: boolean } = {},
  ): Promise<{ revision: MetadataRevision; migrationOps: MigrationOp[] }> {
    const result = await withDriverLock(this.db, async () => {
      let migrationOps: MigrationOp[] = [];
      let published!: MetadataRevision;
      const next = await this.db.transaction(async (tx) => {
        const active = await this.ensureActiveRevisionTx(tx);
        const [row] = await tx.query<RevisionRow>({
          text: `SELECT id, status, base_revision_id, author_id, summary, snapshot, created_at, published_at
                 FROM nx_metadata_revision WHERE id = $1 FOR UPDATE`, params: [revisionId],
        });
        if (!row) throw new ValidationError(`Unknown metadata revision ${revisionId}`);
        if (row.status !== 'draft') throw new ValidationError(`Metadata revision ${revisionId} is '${row.status}', not 'draft'`);
        if (row.base_revision_id !== active.id) {
          throw new ConcurrencyError(
            `Draft revision ${revisionId} is based on revision ${row.base_revision_id}, but active revision is ${active.id}`,
          );
        }
        const snap = row.snapshot;
        this.validateSnapshot(snap);
        const models = await this.applySnapshotTx(tx, snap, opts, (ops) => { migrationOps = ops; });
        const [upd] = await tx.query<RevisionRow>({
          text: `UPDATE nx_metadata_revision SET status = 'published', published_at = now(), snapshot = $2::jsonb WHERE id = $1
                 RETURNING id, status, base_revision_id, author_id, summary, snapshot, created_at, published_at`,
          params: [revisionId, JSON.stringify(snap)],
        });
        await tx.query({ text: `UPDATE nx_metadata_state SET active_revision_id = $1 WHERE id = 1`, params: [revisionId] });
        published = toRevision(upd!);
        return models;
      });
      this.registry.swap(next);
      return { revision: published, migrationOps };
    });
    return result;
  }

  async rollbackToRevision(
    targetRevisionId: number,
    opts: { authorId?: number; summary?: string; allowDestructive?: boolean } = {},
  ): Promise<{ revision: MetadataRevision; migrationOps: MigrationOp[] }> {
    return withDriverLock(this.db, async () => {
      let migrationOps: MigrationOp[] = [];
      let published!: MetadataRevision;
      const next = await this.db.transaction(async (tx) => {
        const active = await this.ensureActiveRevisionTx(tx);
        const [target] = await tx.query<RevisionRow>({
          text: `SELECT id, status, base_revision_id, author_id, summary, snapshot, created_at, published_at
                 FROM nx_metadata_revision WHERE id = $1`, params: [targetRevisionId],
        });
        if (!target) throw new ValidationError(`Unknown metadata revision ${targetRevisionId}`);
        if (target.published_at === null) throw new ValidationError(`Revision ${targetRevisionId} was never published`);
        const snap = target.snapshot;
        this.validateSnapshot(snap);
        const models = await this.applySnapshotTx(tx, snap, opts, (ops) => { migrationOps = ops; });
        const summary = opts.summary ?? `Rollback to revision #${targetRevisionId}`;
        const [inserted] = await tx.query<RevisionRow>({
          text: `INSERT INTO nx_metadata_revision (status, base_revision_id, author_id, summary, snapshot, published_at)
                 VALUES ('published', $1, $2, $3, $4::jsonb, now())
                 RETURNING id, status, base_revision_id, author_id, summary, snapshot, created_at, published_at`,
          params: [active.id, opts.authorId ?? null, summary, JSON.stringify(snap)],
        });
        await tx.query({ text: `UPDATE nx_metadata_state SET active_revision_id = $1 WHERE id = 1`, params: [inserted!.id] });
        published = toRevision(inserted!);
        return models;
      });
      this.registry.swap(next);
      return { revision: published, migrationOps };
    });
  }

  private validateSnapshot(snap: MetadataSnapshot): void {
    const modelMap = new Map<string, SnapshotModel>();
    for (const m of snap.models) {
      if (!CUSTOM_MODEL_RE.test(m.name)) throw new ValidationError(`Custom model '${m.name}' must match ${CUSTOM_MODEL_RE}`);
      if (tableName(m.name).length > 63) throw new ValidationError(`Custom model '${m.name}' produces a table name longer than 63 characters`);
      if (modelMap.has(m.name)) throw new ValidationError(`Duplicate model '${m.name}' in snapshot`);
      modelExpressions(m.expression_hooks ?? {});
      modelMap.set(m.name, m);
    }
    const fieldsByModel = new Map<string, Record<string, FieldDef>>();
    for (const f of snap.fields) {
      const def = rowToField(f);
      validateField(f.model, f.name, def);
      let map = fieldsByModel.get(f.model);
      if (!map) fieldsByModel.set(f.model, (map = {}));
      map[f.name] = def;
    }
    for (const m of snap.models) {
      if (m.rec_name !== null && m.rec_name !== undefined) {
        checkRecName(m.name, m.rec_name, fieldsByModel.get(m.name)?.[m.rec_name]);
      }
      if (m.active_field !== null && m.active_field !== undefined) {
        checkActiveField(m.name, m.active_field, fieldsByModel.get(m.name)?.[m.active_field]);
      }
    }
    const primaryViews = new Set<string>();
    for (const v of snap.views) {
      if (v.inherit_from === null) {
        const key = `${v.model}:${v.type}`;
        if (primaryViews.has(key)) throw new ValidationError(`A primary ${v.type} view already exists for '${v.model}'`);
        primaryViews.add(key);
      }
    }
  }

  private async applySnapshotTx(
    tx: SqlDriver,
    snap: MetadataSnapshot,
    opts: { allowDestructive?: boolean },
    onPlan: (ops: MigrationOp[]) => void,
  ): Promise<Map<string, ResolvedModel>> {
    const liveModelRows = await tx.query<{ name: string; active_field: string | null }>({ text: `SELECT name, active_field FROM nx_model`, params: [] });
    const liveActiveFields = new Map(liveModelRows.map((row) => [row.name, row.active_field]));
    const nextModelNames = new Set(snap.models.map((m) => m.name));
    const dropTables: string[] = [];
    for (const row of liveModelRows) {
      if (!nextModelNames.has(row.name)) {
        const tbl = this.registry.models.get(row.name)?.table ?? tableName(row.name);
        for (const field of this.registry.models.get(row.name)?.companyDependentFields?.keys() ?? []) {
          dropTables.push(companyValueTableName(tbl, field));
        }
        dropTables.push(tbl);
      }
    }
    const nextFieldKeys = new Set(snap.fields.map((f) => `${f.model}.${f.name}`));
    for (const [mName, resolved] of this.registry.models) {
      if (!resolved.table || !resolved.companyDependentFields) continue;
      for (const fName of resolved.companyDependentFields.keys()) {
        if (!nextFieldKeys.has(`${mName}.${fName}`)) dropTables.push(companyValueTableName(resolved.table, fName));
      }
    }

    await tx.query({ text: `DELETE FROM nx_model_mixin`, params: [] });
    await tx.query({ text: `DELETE FROM nx_field`, params: [] });
    await tx.query({ text: `DELETE FROM nx_model`, params: [] });
    for (const m of snap.models) {
      await tx.query({
        text: `INSERT INTO nx_model (name, description, "order", rec_name, active_field, expression_hooks) VALUES ($1, $2, $3, $4, $5, $6::jsonb)`,
        params: [m.name, m.description, m.order, m.rec_name, m.active_field ?? null, JSON.stringify(m.expression_hooks ?? {})],
      });
    }
    for (const f of snap.fields) {
      await tx.query({
        text: `INSERT INTO nx_field (model, name, ttype, string, help, required, readonly, "index", "unique",
          default_value, selection, comodel, inverse_name, relation_table, ondelete, field_options)
          VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb, $11::jsonb, $12, $13, $14, $15, $16::jsonb)`,
        params: [
          f.model, f.name, f.ttype, f.string, f.help, f.required, f.readonly, f.index, f.unique,
          f.default_value === undefined || f.default_value === null ? null : JSON.stringify(f.default_value),
          f.selection ? JSON.stringify(f.selection) : null,
          f.comodel, f.inverse_name, f.relation_table, f.ondelete, JSON.stringify(f.field_options ?? {}),
        ],
      });
    }
    for (const mx of snap.mixins) {
      await tx.query({ text: `INSERT INTO nx_model_mixin (model, mixin) VALUES ($1, $2)`, params: [mx.model, mx.mixin] });
    }


    if (await this.tableExists(tx, 'nx_action')) {
      await tx.query({ text: `DELETE FROM nx_action WHERE module = 'studio'`, params: [] });
      for (const a of snap.actions ?? []) {
        await tx.query({
          text: `INSERT INTO nx_action (module, xml_id, type, name, model, view_types, domain, context, code)
                 VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8::jsonb, $9)`,
          params: [
            a.module || 'studio', a.xml_id, a.type, a.name, a.model, a.view_types,
            a.domain === null || a.domain === undefined ? null : JSON.stringify(a.domain),
            a.context === null || a.context === undefined ? null : JSON.stringify(a.context),
            a.code,
          ],
        });
      }
    }
    if (await this.tableExists(tx, 'nx_menu')) {
      await tx.query({ text: `DELETE FROM nx_menu WHERE module = 'studio'`, params: [] });
      for (const mn of snap.menus ?? []) {
        await tx.query({
          text: `INSERT INTO nx_menu (module, xml_id, name, parent, action, sequence, groups)
                 VALUES ($1, $2, $3, $4, $5, $6, $7)`,
          params: [mn.module || 'studio', mn.xml_id, mn.name, mn.parent, mn.action, mn.sequence ?? 10, mn.groups ?? []],
        });
      }
    }
    if (await this.tableExists(tx, 'nx_access')) {
      await tx.query({ text: `DELETE FROM nx_access WHERE module = 'studio'`, params: [] });
      for (const ac of snap.access ?? []) {
        await tx.query({
          text: `INSERT INTO nx_access (module, model, group_code, perm_read, perm_write, perm_create, perm_unlink)
                 VALUES ($1, $2, $3, $4, $5, $6, $7)`,
          params: [ac.module || 'studio', ac.model, ac.group_code, ac.perm_read, ac.perm_write, ac.perm_create, ac.perm_unlink],
        });
      }
    }

    const models: Map<string, ResolvedModel> = await this.registry.build();
    for (const m of models.values()) if (m.def.origin === 'custom' && m.table) compileOrder(m, undefined);
    const plan = await planMigration(models, tx, { dropTables });
    onPlan(plan.ops);
    if (plan.ops.some((o) => o.destructive) && opts.allowDestructive !== true) {
      throw new ValidationError('This revision drops existing columns or tables; pass confirmDestructive: true to apply');
    }
    await applyMigration(plan, tx, { allowDestructive: opts.allowDestructive === true });
    // a restored revision may switch the flag on for a model whose rows were written while it was off
    for (const m of snap.models) {
      if (m.active_field && m.active_field !== liveActiveFields.get(m.name)) await this.backfillActiveField(tx, models, m.name, m.active_field);
    }
    if (await this.tableExists(tx, 'nx_view')) {
      const tempRegistry = new ModelRegistry(async () => []);
      tempRegistry.swap(models);
      const tempEnv = new EnvImpl({ tenant: this.tenant, uid: SUPERUSER_ID, registry: tempRegistry, db: tx });
      const buttons = new ButtonService(tempEnv);
      const studioViews = new Map<string, { arch: ViewNode; groups: string[] }[]>();
      for (const view of snap.views) {
        if ((!view.module || view.module === 'studio') && view.arch) {
          const list = studioViews.get(view.model) ?? [];
          list.push({ arch: view.arch as ViewNode, groups: view.groups });
          studioViews.set(view.model, list);
        }
      }
      for (const [model, views] of studioViews) await buttons.validateViewButtons(model, views);
      await tx.query({ text: `DELETE FROM nx_view WHERE module = 'studio'`, params: [] });
      for (const v of snap.views) {
        await tx.query({
          text: `INSERT INTO nx_view (module, xml_id, model, type, priority, arch, inherit_from, patches, groups)
                 VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8::jsonb, $9)`,
          params: [
            v.module || 'studio', v.xml_id, v.model, v.type, v.priority ?? 16,
            v.arch === null || v.arch === undefined ? null : JSON.stringify(v.arch),
            v.inherit_from, v.patches === null || v.patches === undefined ? null : JSON.stringify(v.patches),
            v.groups ?? [],
          ],
        });
      }
      const dupPrimary = await tx.query<{ model: string; type: string }>({
        text: `SELECT model, type FROM nx_view WHERE inherit_from IS NULL GROUP BY model, type HAVING COUNT(*) > 1`,
        params: [],
      });
      if (dupPrimary.length) {
        throw new ValidationError(`A primary ${dupPrimary[0]!.type} view already exists for '${dupPrimary[0]!.model}'`);
      }
      for (const v of snap.views) {
        const type = VIEW_TYPES.find((candidate) => candidate === v.type);
        if (!type) throw new ValidationError(`Unknown view type '${v.type}'`);
        await validateViews(tempEnv, { model: v.model, type });
      }
    }
    return models;
  }
}
