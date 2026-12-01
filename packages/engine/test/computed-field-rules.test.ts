import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  AccessError, baseModule, compileDomain, ConcurrencyError, ModuleCatalog, PgliteTenantManager, resolveModels,
  SavedFilterService, type Domain, type Env, type FieldDef, type ModuleManifest, type TenantHandle,
} from '../src/index.js';

const model = 'cr.item';
const parent = 'cr.parent';
const ruleModel = 'cr.rule';
const perms = { read: true, write: true, create: true, unlink: true };
const fixture: ModuleManifest = {
  name: 'cr_fixture', version: '1.0.0', depends: ['base'],
  models: [
    { name: model, origin: 'module', fields: {
      name: { type: 'char' },
      base: { type: 'integer' },
      adjustment: { type: 'integer', default: 0 },
      ceiling: { type: 'integer', default: 1000 },
      visible: { type: 'boolean', default: true },
      secret: { type: 'integer', groups: ['base.group_system'] },
      locked: { type: 'integer', writeGroups: ['base.group_system'] },
      company_value: { type: 'integer', default: 3, companyDependent: true },
      total: { type: 'integer', computeExpr: 'base + adjustment', inverseExpr: { base: 'value - record.adjustment' } },
      stored_total: { type: 'integer', computeExpr: 'base + adjustment', store: true, inverseExpr: { base: 'value - record.adjustment' } },
      old_compute: { type: 'integer', computeExpr: 'base * 2', store: true },
      secret_total: { type: 'integer', computeExpr: 'base + secret', inverseExpr: { base: 'value - record.secret' } },
      restricted_total: { type: 'integer', groups: ['base.group_system'], computeExpr: 'base * 2', inverseExpr: { base: 'value / 2' }, searchExpr: { '=': "[['base', '=', value / 2]]" } },
      locked_total: { type: 'integer', computeExpr: 'locked + 1', inverseExpr: { locked: 'value - 1' } },
      proxy: { type: 'integer', computeExpr: 'base', searchExpr: {
        '=': "[['base', '=', value], ['adjustment', '>', 0]]",
        '>': "[['base', '>', value]]",
        in: "[['base', 'in', value]]",
      } },
      indirectly: { type: 'integer', computeExpr: 'base', searchExpr: {
        '=': "[['proxy', '=', value]]",
        '!=': "[['secret', '!=', value]]",
      } },
      loop: { type: 'integer', computeExpr: 'base', searchExpr: { '=': "[['loop_second', '=', value]]" } },
      loop_second: { type: 'integer', computeExpr: 'base', searchExpr: { '=': "[['loop', '=', value]]" } },
      invalid_result: { type: 'integer', computeExpr: 'base', searchExpr: { '=': "[['missing', '=', value]]", '>': 'value' } },
      expansion: { type: 'integer', computeExpr: 'base', searchExpr: {
        '=': `[${Array.from({ length: 25 }, () => "['base', '=', value]").join(', ')}]`,
        in: `[['base', 'in', [${Array.from({ length: 129 }, (_, i) => i).join(',')}]]]`,
      } },
    }, constraints: [{ name: 'below_limit', fields: ['base', 'ceiling'], expression: 'base <= ceiling', message: 'Above ceiling' }] },
    { name: parent, origin: 'module', fields: { item_id: { type: 'many2one', comodel: model } } },
    { name: ruleModel, origin: 'module', fields: {
      base: { type: 'integer' },
      alias: { type: 'integer', computeExpr: 'base', searchExpr: { '=': "[['base', '=', value]]" } },
    } },
  ],
  access: [model, parent, ruleModel].map((name) => ({ model: name, group: 'base.group_user', perms })),
  rules: [
    { name: 'visible items', model, groups: [], perms, domain: [['visible', '=', true], ['base', '>=', 0]] },
    { name: 'explicitly unsupported computed rule', model: ruleModel, groups: [], perms, domain: [['alias', '=', 5]] },
  ],
};

let manager: PgliteTenantManager;
let handle: TenantHandle;
let su: Env;
let uid: number;
let company: number;
const member = () => handle.env({ uid });
const row = async (values: Record<string, unknown>): Promise<number> => (await su.model(model).create(values)).ids[0]!;

beforeAll(async () => {
  manager = new PgliteTenantManager({ catalog: new ModuleCatalog([baseModule, fixture]) });
  handle = await manager.create('computed_rules', ['cr_fixture']);
  su = handle.env({ uid: 1 });
  [company] = (await su.model('res.company').search([])).ids;
  const [group] = (await su.model('res.groups').search([['code', '=', 'base.group_user']])).ids;
  [uid] = (await su.model('res.users').create({ name: 'CR member', login: 'cr_member', company_id: company, company_ids: [company], group_ids: [group] })).ids;
}, 120_000);
afterAll(() => manager?.closeAll());

describe('computed field inverse and search rules', () => {
  it('evaluates the inverse per record, uses the normal write pipeline, and supports stored inverses', async () => {
    const a = await row({ base: 4, adjustment: 3 });
    const b = await row({ base: 5, adjustment: 7 });
    const records = member().model(model).browse([b, a]);
    await records.write({ total: 22, name: 'ordinary write', company_value: 9 });
    expect(await records.read(['base', 'total', 'stored_total', 'old_compute', 'name', 'company_value'])).toEqual([
      { id: b, base: 15, total: 22, stored_total: 22, old_compute: 30, name: 'ordinary write', company_value: 9 },
      { id: a, base: 19, total: 22, stored_total: 22, old_compute: 38, name: 'ordinary write', company_value: 9 },
    ]);
    await records.write({ stored_total: 25 });
    expect((await records.read(['total'])).map(({ total }) => total)).toEqual([25, 25]);
    await expect(records.write({ total: 20, base: 10 })).rejects.toThrow(/conflicting inverse/i);
    await expect(records.write({ total: 20, stored_total: 20 })).rejects.toThrow(/conflicting inverse/i);
    await expect(records.write({ old_compute: 22 })).rejects.toThrow(/computed and cannot be written/);
    await expect(member().model(model).create({ base: 1, total: 90 })).rejects.toThrow(/computed and cannot be written/);
  });

  it('checks computed and source ACLs plus record rules before and after write', async () => {
    const id = await row({ base: 4, secret: 3, locked: 5 });
    const privateId = await row({ base: 6, visible: false });
    const records = member().model(model);
    await expect(records.browse(id).write({ restricted_total: 16 })).rejects.toThrow(AccessError);
    await expect(records.browse(id).write({ secret_total: 16 })).rejects.toThrow(AccessError);
    await expect(records.browse(id).write({ locked_total: 16 })).rejects.toThrow(AccessError);
    await expect(records.browse([id, privateId]).write({ total: 16 })).rejects.toThrow(AccessError);
    await expect(records.browse(id).write({ total: -1 })).rejects.toThrow(AccessError);
    expect((await records.browse(id).read(['base']))[0].base).toBe(4);
  });

  it('rejects stale writes and rolls back all underlying writes, including inside an outer transaction', async () => {
    const a = await row({ base: 4 });
    const b = await row({ base: 5, ceiling: 10 });
    const env = member();
    const [original] = await env.model(model).browse(a).read(['write_date']);
    await env.model(model).browse(a).write({ total: 8 });
    await expect(env.model(model).browse(a).write({ total: 6 }, { checkWriteDate: { [a]: original.write_date as Date } })).rejects.toThrow(ConcurrencyError);
    await env.transaction(async () => {
      const records = env.model(model).browse([a, b]);
      await expect(records.write({ total: 30, company_value: 11 })).rejects.toThrow(/Above ceiling/);
      expect((await records.read(['base', 'company_value'])).map(({ base, company_value }) => [base, company_value])).toEqual([[8, 3], [5, 3]]);
    });
    expect((await env.model(model).browse(a).read(['base']))[0].base).toBe(8);
  });

  it('preserves nested boolean logic, search/count/pagination and record rules', async () => {
    const a = await row({ name: 'E05 alpha', base: 41, adjustment: 1 });
    const b = await row({ name: 'E05 beta', base: 41, adjustment: 0 });
    const c = await row({ name: 'E05 gamma', base: 42, adjustment: 1 });
    const d = await row({ name: 'E05 private', base: 42, adjustment: 1, visible: false });
    const user = member().model(model);
    const nested: Domain = ['&', ['id', 'in', [a, b, c, d]], '|', '!', ['indirectly', '=', 41], ['id', '=', a]];
    expect((await user.search(nested, { order: 'id asc' })).ids).toEqual([a, b, c]);
    expect(await user.searchCount(nested)).toBe(3);
    expect(await user.readGroup(nested, [], [])).toEqual([{ __count: 3 }]);
    expect((await user.search(nested, { order: 'id asc', offset: 1, limit: 1 })).ids).toEqual([b]);
    expect((await user.nameSearch('gamma', nested)).map(({ id }) => id)).toEqual([c]);
    const both: Domain = [['id', 'in', [a, b, c, d]], ['proxy', '=', 41], ['company_value', '=', 3]];
    expect(await user.searchCount(both)).toBe(1);
    await member().transaction(async () => {
      const found = await user.searchLocked(both, { limit: 1 });
      expect(found.ids).toEqual([a]);
    });
    const saved = new SavedFilterService(member());
    const filter = await saved.create({ name: 'Computed search rule', model, domain: nested });
    expect((await saved.list(model)).find(({ id }) => id === filter)?.domain).toEqual(nested);
    await expect(saved.update(filter, { domain: [['indirectly', '!=', 41]] })).rejects.toThrow(AccessError);
    expect(() => compileDomain(handle.registry, handle.registry.get(model), [['proxy', '=', 41]], [])).toThrow(/direct user filter/);
    await expect(member().model(ruleModel).searchCount([])).rejects.toThrow(/direct user filter/);
    await expect(member().model(parent).searchCount([['item_id.proxy', '=', 41]])).rejects.toThrow(/direct user filter/);
  });

  it('checks access to the original and expanded leaves and fails closed for bad domains', async () => {
    const user = member().model(model);
    await expect(user.searchCount([['restricted_total', '=', 4]])).rejects.toThrow(AccessError);
    await expect(user.searchCount([['indirectly', '!=', 4]])).rejects.toThrow(AccessError);
    await expect(user.searchCount([['proxy', '<', 4]])).rejects.toThrow(/no computed search rule/);
    await expect(user.searchCount([['proxy', '=', 'bad']])).rejects.toThrow(/operator or value/);
    await expect(user.searchCount([['invalid_result', '=', 4]])).rejects.toThrow(/local scalar/);
    await expect(user.searchCount([['invalid_result', '>', 4]])).rejects.toThrow(/must return a domain/);
    await expect(user.searchCount([['loop', '=', 4]])).rejects.toThrow(/cycle/);
    await expect(user.searchCount([['proxy', 'in', Array.from({ length: 129 }, (_, i) => i)]])).rejects.toThrow(/operator or value/);
    await expect(user.searchCount([['expansion', 'in', [1]]])).rejects.toThrow(/operator or value/);
    await expect(user.searchCount([['expansion', '=', 4]])).rejects.toThrow(/limits/);
    await expect(user.searchCount(Array.from({ length: 33 }, () => ['proxy', '=', 4] as const))).rejects.toThrow(/limits/);
    await expect(user.searchCount([...Array<'!'>(25).fill('!'), ['proxy', '=', 4]])).rejects.toThrow(/limits/);
  });

  it('rejects invalid mappings and source dependencies when resolving metadata', () => {
    const resolve = (def: FieldDef) => resolveModels([...(baseModule.models ?? []), { name: 'cr.validation', origin: 'module', fields: {
      x: { type: 'integer' }, readonly_value: { type: 'integer', readonly: true },
      company_value: { type: 'integer', companyDependent: true },
      derived: def,
    } }]);
    expect(() => resolve({ type: 'integer', inverseExpr: { x: 'value' } })).toThrow(/computed scalar/);
    expect(() => resolve({ type: 'integer', computeExpr: 'readonly_value', inverseExpr: { readonly_value: 'value' } })).toThrow(/Invalid inverse target/);
    expect(() => resolve({ type: 'integer', computeExpr: 'x', inverseExpr: { derived: 'value' } })).toThrow(/Invalid inverse target/);
    expect(() => resolve({ type: 'integer', computeExpr: 'x', inverseExpr: { x: 'value + record.id' } })).toThrow(/declared record dependencies/);
    expect(() => resolve({ type: 'integer', computeExpr: 'x', inverseExpr: { x: 'abs(value)' } })).toThrow(/no helper calls/);
    expect(() => resolve({ type: 'integer', computeExpr: 'x', store: true, searchExpr: { '=': "[['x', '=', value]]" } })).toThrow(/compatible/);
    expect(() => resolve({ type: 'integer', computeExpr: 'company_value', searchExpr: { '=': "[['x', '=', value]]" } })).toThrow(/dependency on company-dependent field/);
  });
});
