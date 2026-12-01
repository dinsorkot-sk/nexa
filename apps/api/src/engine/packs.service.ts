import { Injectable } from '@nestjs/common';
import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { applyPatches, assertSlug, compileDomain, menuSlug, SLUG_RE, ConfigParameterService, ExternalIdService, MetadataStore, ModuleService, parseSelector, validateViews, ValidationError, VIEW_TYPES, type Env, type EnvImpl, type TenantHandle, type ViewNode, type ViewPatch } from '@nexa/engine';
import { z } from 'zod';
import { assertStudioTarget, createStudioField, createStudioModel, modelName, studioField, studioModel, studioRecName } from './studio-ops';

/** Built-in starter packs shipped with the API (apps/api/packs/*.json). */
const PACK_DIR = join(__dirname, '..', '..', 'packs');
const PACK_NAME = /^[a-z][a-z0-9_]{0,40}$/;
const RECORD_ID = /^[a-z0-9][a-z0-9_]{0,150}$/;
const MAX_STEPS = 2000;
/** largest JSON (characters) of one stored domain, context or view arch */
const MAX_UI_JSON = 60_000;
const MAX_ARCH_NODES = 600;
const MAX_UI_DEPTH = 8;

/** Characters of the JSON text of a value; Infinity when it cannot be written (too deep, cyclic). */
function jsonSize(value: unknown): number {
  try { return JSON.stringify(value)?.length ?? 0; } catch { return Number.POSITIVE_INFINITY; }
}
/** True when objects/arrays nest deeper than `max` (iterative, so a hostile value cannot overflow the stack). */
function nestsDeeperThan(value: unknown, max: number): boolean {
  const stack: [unknown, number][] = [[value, 1]];
  while (stack.length) {
    const [v, depth] = stack.pop()!;
    if (v && typeof v === 'object') {
      if (depth > max) return true;
      for (const child of Array.isArray(v) ? v : Object.values(v as Record<string, unknown>)) stack.push([child, depth + 1]);
    }
  }
  return false;
}
const MAX_ARCH_DEPTH = 16;

const recordStep = z.strictObject({
  id: z.string().regex(RECORD_ID),
  model: modelName,
  values: z.record(z.string(), z.unknown()),
  /** keep administrator edits: an existing record is not rewritten on re-apply */
  noupdate: z.boolean().optional(),
  /** one record per target company (needs the `company` parameter) */
  perCompany: z.boolean().optional(),
});
/**
 * A menu entry of the tenant, with the window action it opens when `model` is given. Stored as `nx_menu` / `nx_action`
 * rows named `pack_<name>.menu_<id>` / `pack_<name>.action_<id>`; visible only to `groups` (empty: everybody) and
 * only when the user may read the model (the engine checks that when the menu list is built).
 */
const menuObject = z.strictObject({
  id: z.string().regex(RECORD_ID),
  /** URL segment under the parent (`invoices` → /app/sales/invoices); derived from `id` when omitted */
  slug: z.string().regex(SLUG_RE).optional(),
  name: z.string().trim().min(1).max(120),
  /** a menu id of this pack, or an external id such as base.menu_settings */
  parent: z.string().regex(/^[a-z0-9_.]{1,150}$/).optional(),
  model: modelName.optional(),
  sequence: z.number().int().min(0).max(10_000).optional(),
  groups: z.array(z.string().regex(/^[a-z][a-z0-9_]*[.][a-z][a-z0-9_]*$/)).max(20).optional(),
  /** view types the action offers (default: list and form) */
  viewTypes: z.array(z.enum(VIEW_TYPES)).min(1).max(VIEW_TYPES.length).optional(),
  /** a domain (JSON terms) applied by the action; only with `model` */
  domain: z.array(z.unknown()).max(50).optional(),
  /** `defaults` (field values for new records), `lang`, or `nx_*` keys the screen reads (for example `nx_page`) */
  context: z.record(z.string(), z.unknown()).optional(),
});
const refineMenu = (m: z.infer<typeof menuObject>, ctx: z.RefinementCtx): void => {
  if ((m.domain || m.context || m.viewTypes) && !m.model) ctx.addIssue({ code: 'custom', message: `menu '${m.id}': domain, context and viewTypes need a model` });
  if (m.domain && nestsDeeperThan(m.domain, MAX_UI_DEPTH)) ctx.addIssue({ code: 'custom', message: `menu '${m.id}': domain is nested too deeply` });
  else if (m.domain && jsonSize(m.domain) > MAX_UI_JSON) ctx.addIssue({ code: 'custom', message: `menu '${m.id}': domain is too large` });
  if (m.context && nestsDeeperThan(m.context, MAX_UI_DEPTH)) {
    ctx.addIssue({ code: 'custom', message: `menu '${m.id}': context is nested too deeply (at most ${MAX_UI_DEPTH} levels)` });
  } else if (m.context) {
    for (const key of Object.keys(m.context)) {
      if (key !== 'defaults' && key !== 'lang' && !/^nx_[a-z0-9_]{1,40}$/.test(key)) ctx.addIssue({ code: 'custom', message: `menu '${m.id}': context key '${key}' is not allowed (defaults, lang or nx_*)` });
    }
    if (m.context.defaults !== undefined && (typeof m.context.defaults !== 'object' || m.context.defaults === null || Array.isArray(m.context.defaults))) {
      ctx.addIssue({ code: 'custom', message: `menu '${m.id}': context.defaults must be an object` });
    }
    if (jsonSize(m.context) > MAX_UI_JSON) ctx.addIssue({ code: 'custom', message: `menu '${m.id}': context is too large` });
  }
};
const menuStep = menuObject.superRefine(refineMenu);
/**
 * `POST studio/menu` (Settings administrators): a menu entry and window action for a model created in Studio, so the people
 * of the tenant can open it. Same limits as the pack `menu` step; `name` defaults to the model's description.
 */
export const studioMenuRequest = z.strictObject({
  model: modelName,
  slug: z.string().regex(SLUG_RE).optional(),
  name: z.string().trim().min(1).max(120).optional(),
  parent: z.string().regex(/^[a-z0-9_.]{1,150}$/).optional(),
  sequence: z.number().int().min(0).max(10_000).optional(),
  groups: z.array(z.string().regex(/^[a-z][a-z0-9_]*[.][a-z][a-z0-9_]*$/)).max(20).optional(),
  viewTypes: z.array(z.enum(VIEW_TYPES)).min(1).max(VIEW_TYPES.length).optional(),
  domain: z.array(z.unknown()).max(50).optional(),
  context: z.record(z.string(), z.unknown()).optional(),
}).superRefine((m, ctx) => refineMenu({ id: 'studio', name: m.name ?? m.model, ...m }, ctx));
export type StudioMenuRequest = z.infer<typeof studioMenuRequest>;
const viewNode: z.ZodType<ViewNode> = z.lazy(() => z.strictObject({
  tag: z.string().regex(/^[a-z][a-z0-9_]{0,30}$/),
  attrs: z.record(z.string(), z.unknown()).optional(),
  children: z.array(viewNode).max(200).optional(),
}));
/**
 * A view of a model (`nx_view` row `pack_<name>.view_<id>`): a primary `arch` tree, or an `inherit` of another view with
 * patches. `groups` limits it to those groups (empty: everybody); the lowest `priority` the user qualifies for wins.
 */
const viewStep = z.strictObject({
  id: z.string().regex(RECORD_ID),
  model: modelName,
  type: z.enum(VIEW_TYPES),
  priority: z.number().int().min(0).max(1000).optional(),
  groups: z.array(z.string().regex(/^[a-z][a-z0-9_]*[.][a-z][a-z0-9_]*$/)).max(20).optional(),
  arch: viewNode.optional(),
  inherit: z.strictObject({
    from: z.string().regex(/^[a-z0-9_.]{1,150}$/),
    patches: z.array(z.strictObject({
      target: z.string().min(1).max(200),
      position: z.enum(['before', 'after', 'inside', 'replace', 'attributes']),
      node: viewNode.optional(),
      attrs: z.record(z.string(), z.unknown()).optional(),
    })).min(1).max(100),
  }).optional(),
}).superRefine((v, ctx) => {
  if (!!v.arch === !!v.inherit) ctx.addIssue({ code: 'custom', message: `view '${v.id}': needs exactly one of arch or inherit` });
});
const step = z.union([
  z.strictObject({ model: studioModel }),
  z.strictObject({ field: studioField }),
  // names the records of a model the pack created (put it after the model's fields)
  z.strictObject({ recName: studioRecName }),
  z.strictObject({ record: recordStep }),
  z.strictObject({ menu: menuStep }),
  z.strictObject({ view: viewStep }),
  z.strictObject({ update: z.strictObject({ model: modelName, target: z.unknown(), values: z.record(z.string(), z.unknown()) }) }),
]);
const packSchema = z.strictObject({
  name: z.string().regex(PACK_NAME),
  version: z.string().max(40),
  /** tenants that applied an older version than this cannot be upgraded in place: they are refused */
  freshFrom: z.string().regex(/^[0-9]+(\.[0-9]+){0,3}$/).optional(),
  title: z.string().max(200),
  description: z.string().max(2000),
  modules: z.array(z.string().max(80)).max(50),
  params: z.record(z.string().regex(/^[a-z][a-z0-9_]*$/), z.strictObject({ model: modelName, label: z.string().max(200) })),
  requires: z.strictObject({ currency: z.string().regex(/^[A-Z][A-Z0-9]{0,7}$/).optional() }).optional(),
  steps: z.array(step).max(MAX_STEPS),
});
export type StarterPack = z.infer<typeof packSchema>;

export const applyPackRequest = z.strictObject({
  params: z.record(z.string(), z.number().int().positive().max(2_147_483_647)).default({}),
});

export interface PackSummary { name: string; version: string; title: string; description: string; modules: string[]; params: StarterPack['params'] }
export interface PackResult {
  pack: string; version: string;
  created: { models: number; fields: number; records: number; menus: number; views: number };
  updated: number; unchanged: number;
}

/**
 * Applies a declarative starter pack with the caller's own rights (a Settings administrator):
 * Studio models and fields go through the same checks as the Studio endpoints, records through
 * the ORM (ACL, record rules, constraints and policy guards apply). Re-applying is idempotent:
 * existing models and fields are kept, records are found again by their external id
 * (`pack_<name>.<id>`, per company `pack_<name>_c<company>.<id>`) and rewritten unless `noupdate`.
 * Each step commits on its own; after a failure, fix the cause and apply again.
 */
@Injectable()
export class PacksService {
  private readonly applyLocks = new Map<string, Promise<void>>();

  async list(): Promise<PackSummary[]> {
    const files = (await readdir(PACK_DIR)).filter((f) => f.endsWith('.json')).sort();
    const packs = await Promise.all(files.map(async (f) => this.parse(await readFile(join(PACK_DIR, f), 'utf8'), f)));
    return packs.map(({ name, version, title, description, modules, params }) => ({ name, version, title, description, modules, params }));
  }

  async load(name: string): Promise<StarterPack> {
    if (!PACK_NAME.test(name)) throw new ValidationError(`Unknown starter pack '${name}'`);
    const file = `${name.replace(/_/g, '-')}.json`;
    if (!(await readdir(PACK_DIR)).includes(file)) throw new ValidationError(`Unknown starter pack '${name}'`);
    const pack = this.parse(await readFile(join(PACK_DIR, file), 'utf8'), file);
    if (pack.name !== name) throw new ValidationError(`Starter pack file '${file}' declares '${pack.name}'`);
    return pack;
  }

  /**
   * `freshEnv` must return a new Env for the caller: Studio steps rebuild the registry, and record
   * steps need an Env that sees the new models and fields.
   */
  async apply(handle: TenantHandle, freshEnv: () => Promise<Env>, pack: StarterPack, params: Record<string, number>): Promise<PackResult> {
    const key = `${handle.tenant}:${pack.name}`;
    const previous = this.applyLocks.get(key) ?? Promise.resolve();
    let complete!: () => void;
    const current = new Promise<void>((resolve) => { complete = resolve; });
    this.applyLocks.set(key, current);
    await previous;
    try {
      return await this.applyLocked(handle, freshEnv, pack, params);
    } finally {
      complete();
      if (this.applyLocks.get(key) === current) this.applyLocks.delete(key);
    }
  }

  private async applyLocked(handle: TenantHandle, freshEnv: () => Promise<Env>, pack: StarterPack, params: Record<string, number>): Promise<PackResult> {
    return this.applyLockedBody(handle, freshEnv, pack, params);
  }

  private async applyLockedBody(handle: TenantHandle, freshEnv: () => Promise<Env>, pack: StarterPack, params: Record<string, number>): Promise<PackResult> {
    let env = await freshEnv();
    await this.checkModules(handle, pack);
    for (const name of Object.keys(params)) if (!(name in pack.params)) throw new ValidationError(`Unknown pack parameter '${name}'`);
    for (const [name, spec] of Object.entries(pack.params)) {
      const id = params[name];
      if (id === undefined) throw new ValidationError(`Pack parameter '${name}' is required (${spec.label})`);
      if ((await env.model(spec.model).search([['id', '=', id]])).ids.length !== 1) {
        throw new ValidationError(`Pack parameter '${name}': no readable '${spec.model}' record ${id}`);
      }
    }
    if (pack.requires?.currency) {
      const companyId = params.company;
      if (companyId === undefined) throw new ValidationError(`Pack '${pack.name}' requires the 'company' parameter`);
      const [company] = await env.model('res.company').browse(companyId).read(['currency_id', 'name']) as { currency_id?: number; name?: string }[];
      if (!company?.currency_id) throw new ValidationError(`Pack '${pack.name}' requires company '${companyId}' to have the '${pack.requires.currency}' currency`);
      const [currency] = await env.model('res.currency').browse(company.currency_id).read(['name']);
      if (currency?.name !== pack.requires.currency) {
        throw new ValidationError(`Pack '${pack.name}' requires currency '${pack.requires.currency}', but company '${company.name ?? companyId}' uses '${String(currency?.name ?? 'unknown')}'`);
      }
    }
    const module = `pack_${pack.name}`;
    const companyModule = params.company !== undefined ? `pack_${pack.name}_c${params.company}` : undefined;
    const result: PackResult = { pack: pack.name, version: pack.version, created: { models: 0, fields: 0, records: 0, menus: 0, views: 0 }, updated: 0, unchanged: 0 };
    await this.checkVersion(env, pack);
    let stale = false;
    const current = async () => { if (stale) { env = await freshEnv(); stale = false; } return env; };

    const resolve = async (value: unknown, path: string): Promise<unknown> => {
      if (Array.isArray(value)) return Promise.all(value.map((v, i) => resolve(v, `${path}[${i}]`)));
      if (value === null || typeof value !== 'object') return value;
      const entries = Object.entries(value);
      if (entries.length === 1) {
        const [key, arg] = entries[0]!;
        if (key === '$param') {
          if (typeof arg !== 'string' || params[arg] === undefined) throw new ValidationError(`${path}: unknown parameter '${String(arg)}'`);
          return params[arg];
        }
        if (key === '$jsonText') return JSON.stringify(await resolve(arg, path));
        if (key === '$ref') return this.ref(await current(), String(arg), module, companyModule, path);
        if (key === '$search') return this.search(await current(), arg, path);
      }
      const out: Record<string, unknown> = {};
      for (const [k, v] of entries) {
        if (k === '__proto__' || k === 'constructor' || k === 'prototype') throw new ValidationError(`${path}: invalid key '${k}'`);
        out[k] = await resolve(v, `${path}.${k}`);
      }
      return out;
    };

    for (const [index, s] of pack.steps.entries()) {
      const where = `step ${index + 1}`;
      if ('model' in s) {
        const existing = handle.registry.models.get(s.model.name);
        if (existing) {
          if (existing.def.origin !== 'custom') throw new ValidationError(`${where}: '${s.model.name}' exists and is not a custom model`);
          result.unchanged++;
        } else {
          await createStudioModel(handle, s.model);
          result.created.models++; stale = true;
        }
      } else if ('field' in s) {
        const existing = handle.registry.models.get(s.field.model)?.fields.get(s.field.name);
        if (existing) {
          const f = s.field;
          const same = existing.type === f.type && (f.comodel ?? undefined) === (existing.comodel ?? undefined)
            && (f.inverseName ?? undefined) === (existing.inverseName ?? undefined)
            && (f.computeExpr ?? undefined) === (existing.computeExpr ?? undefined)
            && Boolean(f.required) === Boolean(existing.required)
            && JSON.stringify((f.selection ?? []).map(([k]) => k)) === JSON.stringify(((existing.selection as [string, string][] | undefined) ?? []).map(([k]) => k));
          if (!same) throw new ValidationError(`${where}: field '${f.model}.${f.name}' exists with a different definition`);
          result.unchanged++;
        } else {
          await createStudioField(await current(), handle, s.field);
          result.created.fields++; stale = true;
        }
      } else if ('recName' in s) {
        const { model, field } = s.recName;
        const target = handle.registry.models.get(model);
        if (!target || target.def.origin !== 'custom') throw new ValidationError(`${where}: '${model}' is not a custom model of this tenant`);
        if ((target.def.recName ?? null) === field) {
          result.unchanged++;
        } else {
          await MetadataStore.for(handle).setModelRecName(model, field);
          result.updated++; stale = true;
        }
      } else if ('record' in s) {
        const r = s.record;
        const ns = r.perCompany ? companyModule : module;
        if (!ns) throw new ValidationError(`${where}: per-company record '${r.id}' needs the 'company' parameter`);
        const e = await current();
        await e.transaction(async () => {
          const values = await resolve(r.values, `${where} (${r.id})`) as Record<string, unknown>;
          const ids = new ExternalIdService(e);
          const bound = await ids.lookup(ns, r.id);
          const alive = bound && bound.model === r.model
            && (await e.withContext({ activeTest: false }).model(r.model).search([['id', '=', bound.resId]])).ids.length === 1;
          if (bound && alive) {
            if (r.noupdate) { result.unchanged++; return; }
            await e.model(r.model).browse(bound.resId).write(values);
            result.updated++;
            return;
          }
          const created = (await e.model(r.model).create(values)).ids[0]!;
          await ids.bind(ns, r.id, r.model, created, r.noupdate ?? false);
          result.created.records++;
        });
      } else if ('menu' in s) {
        const outcome = await upsertMenuEntry(await current(), handle, s.menu, module, where);
        if (outcome === 'created') result.created.menus++; else result[outcome === 'updated' ? 'updated' : 'unchanged']++;
      } else if ('view' in s) {
        const e = await current();
        const view = s.view;
        const outcome = view.type === 'gantt' || view.type === 'map'
          ? await e.transaction(async (tx) => {
            const saved = await upsertView(tx, handle, view, module, where);
            await validateViews(tx, { model: view.model, type: view.type });
            return saved;
          })
          : await upsertView(e, handle, view, module, where);
        if (outcome === 'created') result.created.views++; else result[outcome === 'updated' ? 'updated' : 'unchanged']++;
      } else {
        const e = await current();
        await e.transaction(async () => {
          const target = await resolve(s.update.target, `${where} target`);
          if (typeof target !== 'number') throw new ValidationError(`${where}: update target must resolve to a record id`);
          const values = await resolve(s.update.values, where) as Record<string, unknown>;
          const [current] = await e.model(s.update.model).browse(target).read(Object.keys(values));
          if (!current) throw new ValidationError(`${where}: update target ${target} is not readable`);
          if (Object.entries(values).every(([k, v]) => JSON.stringify(current[k] ?? null) === JSON.stringify(v ?? null))) { result.unchanged++; return; }
          await e.model(s.update.model).browse(target).write(values);
          result.updated++;
        });
      }
    }
    // record the version only when it moves forward: re-applying an older pack never makes the tenant look older
    const config = new ConfigParameterService(await current());
    const key = `pack.${pack.name}.version`;
    const recorded = await config.get(key);
    if (recorded === null || compareVersions(recorded, pack.version) < 0) await config.set(key, pack.version);
    return result;
  }

  /**
   * A tenant that applied this pack before versions were recorded (it has pack records but no version parameter),
   * or at a version older than `freshFrom`, is refused: re-applying would keep its old access rights. A fresh tenant
   * gets the version recorded at once, so a first apply that fails half way can be repeated.
   */
  private async checkVersion(env: Env, pack: StarterPack): Promise<void> {
    const config = new ConfigParameterService(env);
    const key = `pack.${pack.name}.version`;
    let stored = await config.get(key);
    if (stored === null) {
      const [row] = await (env as EnvImpl).db.query<{ n: number }>({
        text: `SELECT count(*)::int AS n FROM nx_model_data WHERE module = $1 OR module LIKE $2`,
        params: [`pack_${pack.name}`, `pack_${pack.name}_c%`],
      });
      if ((row?.n ?? 0) === 0) { await config.set(key, pack.version); return; }
      stored = '0';
    }
    if (pack.freshFrom && compareVersions(stored, pack.freshFrom) < 0) {
      throw new ValidationError(
        `ไม่รองรับการอัปเกรด tenant ที่ติดตั้ง pack '${pack.name}' รุ่น ${stored === '0' ? 'เก่าที่ไม่ระบุรุ่น' : stored} เป็น ${pack.version}: ให้สร้าง tenant ใหม่ / ` +
        `Pack '${pack.name}' ${pack.version} cannot be applied over an older install (${stored === '0' ? 'unversioned' : stored}); create a new tenant`,
      );
    }
  }

  private parse(text: string, file: string): StarterPack {
    return parseStarterPack(text, file);
  }

  private async checkModules(handle: TenantHandle, pack: StarterPack): Promise<void> {
    const installed = new Set((await ModuleService.for(handle).list()).filter((m) => m.state !== 'uninstalled').map((m) => m.name));
    const missing = pack.modules.filter((m) => !installed.has(m));
    if (missing.length) throw new ValidationError(`Starter pack '${pack.name}' needs the modules: ${missing.join(', ')}`);
  }

  /** `id` = a record of this pack (company scope first), `module.name` = any external id. */
  private async ref(env: Env, raw: string, module: string, companyModule: string | undefined, path: string): Promise<number> {
    const ids = new ExternalIdService(env);
    const candidates: [string, string][] = raw.includes('.')
      ? [[raw.slice(0, raw.indexOf('.')), raw.slice(raw.indexOf('.') + 1)]]
      : [...(companyModule ? [[companyModule, raw] as [string, string]] : []), [module, raw]];
    for (const [m, n] of candidates) {
      const row = await ids.lookup(m, n);
      if (row) {
        if ((await env.withContext({ activeTest: false }).model(row.model).search([['id', '=', row.resId]])).ids.length !== 1) {
          throw new ValidationError(`${path}: reference '${raw}' points to a deleted or unreadable '${row.model}' record`);
        }
        return row.resId;
      }
    }
    throw new ValidationError(`${path}: unknown reference '${raw}'`);
  }

  private async search(env: Env, arg: unknown, path: string): Promise<number> {
    const spec = z.strictObject({ model: modelName, domain: z.array(z.unknown()).max(20) }).safeParse(arg);
    if (!spec.success) throw new ValidationError(`${path}: $search needs { model, domain }`);
    const found = await env.withContext({ activeTest: false }).model(spec.data.model).search(spec.data.domain as never, { limit: 2 });
    if (found.ids.length !== 1) throw new ValidationError(`${path}: $search on '${spec.data.model}' must match exactly one record (found ${found.ids.length})`);
    return found.ids[0]!;
  }
}

/** Numeric dotted versions: '1.10.0' > '1.9'; missing parts count as 0. */
function compareVersions(a: string, b: string): number {
  const pa = a.split('.').map(Number);
  const pb = b.split('.').map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d !== 0) return d < 0 ? -1 : 1;
  }
  return 0;
}

type UiOutcome = 'created' | 'updated' | 'unchanged';
type MenuSpec = z.infer<typeof menuStep>;
type ViewSpec = z.infer<typeof viewStep>;
/** JSON with object keys sorted: the database (jsonb) does not keep the key order we wrote. */
function canonical(value: unknown): string {
  return JSON.stringify(value ?? null, (_key, v: unknown) => (v && typeof v === 'object' && !Array.isArray(v)
    ? Object.fromEntries(Object.entries(v as Record<string, unknown>).sort(([x], [y]) => (x < y ? -1 : x > y ? 1 : 0))) : v));
}
const sameJson = (a: unknown, b: unknown) => canonical(a) === canonical(b);

/** The domain must compile against the model (field names, operators): a bad one would only fail when somebody opens the screen. */
function assertDomain(handle: TenantHandle, model: string, domain: unknown, where: string): void {
  const meta = handle.registry.models.get(model);
  if (!meta) return;
  try { compileDomain(handle.registry, meta, domain as never, []); } catch (err) {
    throw new ValidationError(`${where}: domain ไม่ถูกต้อง / invalid domain: ${err instanceof Error ? err.message : String(err)}`);
  }
}

async function assertGroupsExist(env: Env, codes: readonly string[], where: string): Promise<void> {
  for (const code of new Set(codes)) {
    if ((await env.sudo().model('res.groups').search([['code', '=', code]])).ids.length !== 1) throw new ValidationError(`${where}: ไม่พบกลุ่ม '${code}' / unknown group '${code}'`);
  }
}

/**
 * Creates or updates a menu entry (and the window action it opens when `model` is given) as `<module>.menu_<id>` /
 * `<module>.action_<id>`. Used by the pack `menu` step and by `POST studio/menu`. Idempotent: an identical entry is left alone.
 */
export async function upsertMenuEntry(env: Env, handle: TenantHandle, m: MenuSpec, module: string, where: string): Promise<UiOutcome> {
  if (m.model) {
    const target = handle.registry.models.get(m.model);
    if (!target || target.def.abstract || !target.table) throw new ValidationError(`${where}: เมนู '${m.id}' เปิดโมเดลที่ไม่รู้จัก '${m.model}' / menu '${m.id}' opens unknown model '${m.model}'`);
  }
  const db = (env as EnvImpl).db;
  await assertGroupsExist(env, m.groups ?? [], `${where}: menu '${m.id}'`);
  if (m.domain && m.model) assertDomain(handle, m.model, m.domain, `${where}: menu '${m.id}'`);
  const menuId = `${module}.menu_${m.id}`;
  const actionId = m.model ? `${module}.action_${m.id}` : null;
  let parent: string | null = null;
  if (m.parent) {
    parent = m.parent.includes('.') ? m.parent : `${module}.menu_${m.parent}`;
    if (!(await db.query({ text: 'SELECT 1 FROM nx_menu WHERE xml_id = $1', params: [parent] })).length) throw new ValidationError(`${where}: เมนู '${m.id}' ไม่พบเมนูแม่ '${m.parent}' / menu '${m.id}' has unknown parent '${m.parent}'`);
    // a menu may not sit under itself or under one of its own descendants (it would vanish from the tree)
    let at: string | null = parent;
    for (let depth = 0; at && depth < 20; depth++) {
      if (at === menuId) throw new ValidationError(`${where}: เมนู '${m.id}' อยู่ใต้ตัวเองไม่ได้ / menu '${m.id}' cannot be placed under itself`);
      const rows: { parent: string | null }[] = await db.query<{ parent: string | null }>({ text: 'SELECT parent FROM nx_menu WHERE xml_id = $1', params: [at] });
      at = rows[0]?.parent ?? null;
    }
  }
  const groups = m.groups ?? [];
  const sequence = m.sequence ?? 10;
  const viewTypes = m.viewTypes ?? ['list', 'form'];
  const slug = m.slug ?? null;
  if (slug) assertSlug(slug, `${where}: menu '${m.id}'`);
  // the URL segment must be unique among the siblings (its own or derived from the xml id)
  const wanted = menuSlug(menuId, slug);
  const siblings = await db.query<{ xml_id: string; slug: string | null }>({
    text: 'SELECT xml_id, slug FROM nx_menu WHERE parent IS NOT DISTINCT FROM $1 AND xml_id <> $2', params: [parent, menuId],
  });
  const clash = siblings.find((s) => menuSlug(s.xml_id, s.slug) === wanted);
  if (clash) throw new ValidationError(`${where}: เมนู '${m.id}' ใช้ slug '${wanted}' ซ้ำกับเมนู '${clash.xml_id}' / slug '${wanted}' is already used by '${clash.xml_id}'`);
  const [before] = await db.query<{ name: string; parent: string | null; action: string | null; sequence: number; groups: string[]; slug: string | null }>({
    text: 'SELECT name, parent, action, sequence, groups, slug FROM nx_menu WHERE xml_id = $1', params: [menuId],
  });
  let actionChanged = false;
  if (actionId) {
    const [a] = await db.query<{ name: string; model: string | null; view_types: string[] | null; domain: unknown; context: unknown }>({
      text: 'SELECT name, model, view_types, domain, context FROM nx_action WHERE xml_id = $1', params: [actionId],
    });
    actionChanged = !a || a.name !== m.name || a.model !== m.model || !sameJson(a.view_types, viewTypes) || !sameJson(a.domain, m.domain) || !sameJson(a.context, m.context);
    if (actionChanged) {
      await db.query({
        text: `INSERT INTO nx_action (module, xml_id, type, name, model, view_types, domain, context) VALUES ($1, $2, 'window', $3, $4, $5, $6::jsonb, $7::jsonb)
               ON CONFLICT (xml_id) DO UPDATE SET name = EXCLUDED.name, model = EXCLUDED.model, view_types = EXCLUDED.view_types,
               domain = EXCLUDED.domain, context = EXCLUDED.context`,
        params: [module, actionId, m.name, m.model, viewTypes, m.domain ? JSON.stringify(m.domain) : null, m.context ? JSON.stringify(m.context) : null],
      });
    }
  }
  const same = before && before.name === m.name && before.parent === parent && before.action === actionId && Number(before.sequence) === sequence
    && JSON.stringify(before.groups) === JSON.stringify(groups) && (before.slug ?? null) === slug;
  if (same) return actionChanged ? 'updated' : 'unchanged';
  await db.query({
    text: `INSERT INTO nx_menu (module, xml_id, name, parent, action, sequence, groups, slug) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
           ON CONFLICT (xml_id) DO UPDATE SET name = EXCLUDED.name, parent = EXCLUDED.parent, action = EXCLUDED.action,
           sequence = EXCLUDED.sequence, groups = EXCLUDED.groups, slug = EXCLUDED.slug`,
    params: [module, menuId, m.name, parent, actionId, sequence, groups, slug],
  });
  return before ? 'updated' : 'created';
}

/** Walks an arch: size and depth limits, every `field` node names a field of the model, `attrs.groups` are existing group codes. */
async function checkViewTree(env: Env, node: ViewNode, fields: ReadonlySet<string>, model: string, where: string, budget: { nodes: number }, domainCheck: (domain: unknown) => void, depth = 1): Promise<void> {
  if (++budget.nodes > MAX_ARCH_NODES) throw new ValidationError(`${where}: view ใหญ่เกิน ${MAX_ARCH_NODES} node / view has more than ${MAX_ARCH_NODES} nodes`);
  if (depth > MAX_ARCH_DEPTH) throw new ValidationError(`${where}: view ซ้อนลึกเกิน ${MAX_ARCH_DEPTH} ชั้น / view is nested deeper than ${MAX_ARCH_DEPTH}`);
  if (node.tag === 'field') {
    const name = node.attrs?.name;
    if (typeof name !== 'string' || !fields.has(name)) throw new ValidationError(`${where}: ไม่พบฟิลด์ '${String(name)}' ในโมเดล '${model}' / unknown field '${String(name)}' on '${model}'`);
  }
  const groups = node.attrs?.groups;
  if (groups !== undefined) {
    if (!Array.isArray(groups) || !groups.every((g) => typeof g === 'string' && /^[a-z][a-z0-9_]*[.][a-z][a-z0-9_]*$/.test(g))) {
      throw new ValidationError(`${where}: attrs.groups ต้องเป็นรายการรหัสกลุ่ม เช่น ['th_acc.accountant'] / attrs.groups must be a list of group codes`);
    }
    await assertGroupsExist(env, groups as string[], where);
  }
  if (node.tag === 'filter' && Array.isArray(node.attrs?.domain)) domainCheck(node.attrs.domain);
  for (const child of node.children ?? []) await checkViewTree(env, child, fields, model, where, budget, domainCheck, depth + 1);
}

/**
 * Creates or updates a view as `<module>.view_<id>`. An arch is checked against the model (unknown fields, bad group codes) and
 * an inheriting view against its parent (the patch targets must exist), with Thai and English messages. Idempotent.
 */
async function upsertView(env: Env, handle: TenantHandle, v: ViewSpec, module: string, where: string): Promise<UiOutcome> {
  const here = `${where}: view '${v.id}'`;
  const meta = handle.registry.models.get(v.model);
  if (!meta || meta.def.abstract || !meta.table) throw new ValidationError(`${here} ใช้โมเดลที่ไม่รู้จัก '${v.model}' / unknown model '${v.model}'`);
  const fieldNames = new Set(meta.fields.keys());
  await assertGroupsExist(env, v.groups ?? [], here);
  const db = (env as EnvImpl).db;
  const budget = { nodes: 0 };
  const domainCheck = (domain: unknown) => assertDomain(handle, v.model, domain, here);
  let inheritFrom: string | null = null;
  if (v.arch) {
    if (jsonSize(v.arch) > MAX_UI_JSON) throw new ValidationError(`${here}: view ใหญ่เกินไป / view is too large`);
    await checkViewTree(env, v.arch, fieldNames, v.model, here, budget, domainCheck);
  } else if (v.inherit) {
    if (jsonSize(v.inherit) > MAX_UI_JSON) throw new ValidationError(`${here}: view ใหญ่เกินไป / view is too large`);
    inheritFrom = v.inherit.from.includes('.') ? v.inherit.from : `${module}.view_${v.inherit.from}`;
    const [parent] = await db.query<{ model: string; arch: ViewNode | null }>({ text: 'SELECT model, arch FROM nx_view WHERE xml_id = $1', params: [inheritFrom] });
    if (!parent) throw new ValidationError(`${here}: ไม่พบ view แม่ '${v.inherit.from}' / unknown parent view '${v.inherit.from}'`);
    if (parent.model !== v.model) throw new ValidationError(`${here}: view แม่เป็นของโมเดล '${parent.model}' / the parent view belongs to '${parent.model}'`);
    for (const p of v.inherit.patches) {
      parseSelector(p.target);
      if (p.node) await checkViewTree(env, p.node, fieldNames, v.model, here, budget, domainCheck);
      if (p.attrs?.groups !== undefined) await checkViewTree(env, { tag: 'x', attrs: { groups: p.attrs.groups } }, fieldNames, v.model, here, budget, domainCheck);
    }
    if (parent.arch) {
      try { applyPatches(parent.arch, v.inherit.patches as ViewPatch[], here); } catch (err) {
        throw new ValidationError(`${here}: ใช้ patch กับ view แม่ไม่ได้ / the patches do not apply: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }
  const xmlId = `${module}.view_${v.id}`;
  const row = {
    model: v.model, type: v.type, priority: v.priority ?? 16, groups: v.groups ?? [],
    arch: v.arch ?? null, inherit_from: inheritFrom, patches: v.inherit?.patches ?? null,
  };
  const [before] = await db.query<{ model: string; type: string; priority: number; groups: string[]; arch: unknown; inherit_from: string | null; patches: unknown }>({
    text: 'SELECT model, type, priority, groups, arch, inherit_from, patches FROM nx_view WHERE xml_id = $1', params: [xmlId],
  });
  if (before && before.model === row.model && before.type === row.type && Number(before.priority) === row.priority && sameJson(before.groups, row.groups)
    && sameJson(before.arch, row.arch) && before.inherit_from === row.inherit_from && sameJson(before.patches, row.patches)) return 'unchanged';
  await db.query({
    text: `INSERT INTO nx_view (module, xml_id, model, type, priority, arch, inherit_from, patches, groups) VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8::jsonb, $9)
           ON CONFLICT (xml_id) DO UPDATE SET model = EXCLUDED.model, type = EXCLUDED.type, priority = EXCLUDED.priority, arch = EXCLUDED.arch,
           inherit_from = EXCLUDED.inherit_from, patches = EXCLUDED.patches, groups = EXCLUDED.groups`,
    params: [module, xmlId, row.model, row.type, row.priority, row.arch ? JSON.stringify(row.arch) : null, row.inherit_from, row.patches ? JSON.stringify(row.patches) : null, row.groups],
  });
  return before ? 'updated' : 'created';
}

/** Parses and validates the text of a starter pack (the same checks as loading one from the packs folder). */
export function parseStarterPack(text: string, file: string): StarterPack {
  let raw: unknown;
  try { raw = JSON.parse(text); } catch { throw new ValidationError(`Starter pack '${file}' is not valid JSON`); }
  const parsed = packSchema.safeParse(raw);
  if (!parsed.success) throw new ValidationError(`Starter pack '${file}' is invalid: ${parsed.error.issues[0]?.message ?? 'schema'}`);
  return parsed.data;
}

/**
 * Creates or updates the app menu of a Studio model: `studio.menu_app_<model>` opening `studio.action_app_<model>`. The caller
 * must already be a Settings administrator (the controller checks). Only models created in Studio, never module models.
 */
export async function createStudioMenu(env: Env, handle: TenantHandle, req: StudioMenuRequest): Promise<{ menu: string; action: string; outcome: UiOutcome }> {
  assertStudioTarget(handle, req.model);
  const meta = handle.registry.models.get(req.model)!;
  if (meta.def.origin !== 'custom') throw new ValidationError(`เมนูนี้ใช้กับโมเดลที่สร้างใน Studio เท่านั้น ('${req.model}' เป็นโมเดลของโมดูล) / only for models created in Studio`);
  const { model, name, slug, ...rest } = req;
  // default URL segment: the model name without the custom prefix (x_purchase_request → purchase-request)
  const spec: MenuSpec = { id: `app_${model}`, name: name ?? meta.def.description ?? model, model, slug: slug ?? menuSlug(`studio.${model.replace(/^x_/, '')}`), ...rest };
  const outcome = await upsertMenuEntry(env, handle, spec, 'studio', `studio/menu '${model}'`);
  return { menu: `studio.menu_app_${model}`, action: `studio.action_app_${model}`, outcome };
}
