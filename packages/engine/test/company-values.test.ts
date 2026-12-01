import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  AccessError, baseModule, ConcurrencyError, ModuleCatalog, PgliteTenantManager, ValidationError,
  type Domain, type Env, type ModuleManifest, type TenantHandle,
} from '../src/index.js';

const entries = 'cv.entry';
const targets = 'cv.target';
const access = { read: true, write: true, create: true, unlink: true };
const fixture: ModuleManifest = {
  name: 'cv_fixture', version: '1.0.0', depends: ['base'],
  models: [
    { name: entries, origin: 'module', fields: {
      name: { type: 'char' },
      company_id: { type: 'many2one', comodel: 'res.company' },
      amount: { type: 'integer', companyDependent: true, default: 17 },
      amount_copy: {
        type: 'integer', depends: ['name'],
        compute: async (records) => Object.fromEntries((await records.read(['amount'])).map((row) => [Number(row.id), row.amount])),
      },
      guarded_total: {
        type: 'integer', store: true, depends: ['name'],
        compute: async (records) => {
          const rows = await records.read(['name']);
          if (rows.some((row) => row.name === 'compute-guard')) await records.read(['amount']);
          return Object.fromEntries(rows.map((row) => [Number(row.id), 1]));
        },
      },
      flag: { type: 'boolean', companyDependent: true, default: true },
      target_id: { type: 'many2one', companyDependent: true, comodel: targets },
      secret: { type: 'integer', companyDependent: true, groups: ['base.group_system'] },
      manager_value: { type: 'integer', companyDependent: true, writeGroups: ['base.group_system'] },
    }, constraints: [{
      name: 'company-value-method-guard', fields: ['name'],
      check: async (records) => {
        const rows = await records.read(['name']);
        if (rows.some((row) => row.name === 'constraint-guard')) await records.read(['amount']);
      },
    }] },
    { name: targets, origin: 'module', fields: {
      name: { type: 'char' }, visible: { type: 'boolean' }, company_id: { type: 'many2one', comodel: 'res.company' },
    } },
    { name: 'cv.parent', origin: 'module', fields: { entry_id: { type: 'many2one', comodel: entries } } },
  ],
  access: [entries, targets, 'cv.parent'].map(model => ({ model, group: 'base.group_user', perms: access })),
  rules: [
    { name: 'entry company isolation', model: entries, groups: [], domain: ['|', ['company_id', '=', null], ['company_id', 'in', { $ctx: 'company_ids' }]], perms: access },
    { name: 'target visibility', model: targets, groups: [], domain: [['visible', '=', true]], perms: { ...access, write: false, create: false, unlink: false } },
  ],
};

let manager: PgliteTenantManager;
let handle: TenantHandle;
let su: Env;
let a: number, b: number, c: number, uid: number;
let serial = 0;

beforeAll(async () => {
  manager = new PgliteTenantManager({ catalog: new ModuleCatalog([baseModule, fixture]) });
  handle = await manager.create('company_runtime', ['cv_fixture']);
  su = handle.env({ uid: 1 });
  [a, b, c] = (await su.model('res.company').create([{ name: 'CV A' }, { name: 'CV B' }, { name: 'CV C' }])).ids;
  const [group] = (await su.model('res.groups').search([['code', '=', 'base.group_user']])).ids;
  [uid] = (await su.model('res.users').create({
    login: 'company_runtime_user', name: 'Company Runtime', company_id: a, company_ids: [a, b], group_ids: [group],
  })).ids;
}, 120_000);
afterAll(() => manager?.closeAll());

function env(...companyIds: number[]): Env {
  return handle.env({ uid, companyIds });
}

async function newEntry(values: Record<string, unknown> = {}): Promise<number> {
  return (await su.model(entries).create({ name: `Entry ${++serial}`, ...values })).ids[0]!;
}

describe('company-dependent runtime', () => {
  it('preserves old data and resolves unset, null, false and zero in selection order', async () => {
    const id = await newEntry({ name: 'Existing row' });
    const primary = env().model(entries).browse(id);
    const firstA = env(a, b).model(entries).browse(id);
    const firstB = env(b, a).model(entries).browse(id);
    const values = ['name', 'amount', 'flag'];
    expect((await primary.read(values))[0]).toMatchObject({ name: 'Existing row', amount: 17, flag: true });
    await firstA.write({ amount: 0, flag: false });
    expect((await primary.read(values))[0]).toMatchObject({ amount: 0, flag: false });
    expect((await firstB.read(values))[0]).toMatchObject({ amount: 17, flag: true });
    await firstB.write({ amount: null, flag: null });
    expect((await firstB.read(values))[0]).toMatchObject({ amount: null, flag: null });
    expect((await firstA.read(values))[0]).toMatchObject({ amount: 0, flag: false });
    await expect(env(a, c).model(entries).browse(id).read(values)).rejects.toThrow(AccessError);
    await expect(env(a, c).sudo().model(entries).browse(id).read(['amount'])).rejects.toThrow(AccessError);
    await expect(su.model(entries).browse(id).read(['amount'])).rejects.toThrow(/selected or primary company/);
  });

  it('filters before pagination and makes boolean null distinct from false in search and count', async () => {
    const ids = [await newEntry(), await newEntry(), await newEntry()];
    const first = env(a, b).model(entries);
    await first.browse(ids[0]!).write({ amount: 0, flag: false });
    await first.browse(ids[1]!).write({ amount: null, flag: null });
    const eligible: Domain = [['id', 'in', ids], ['amount', 'in', [17, 0]]];
    expect(await first.searchCount(eligible)).toBe(2);
    expect((await first.searchRead(eligible, ['amount'], { order: 'id asc', limit: 1, offset: 1 }))[0].amount).toBe(17);
    expect(await env(b, a).model(entries).searchCount(eligible)).toBe(3);
    expect((await first.search([['id', 'in', ids], ['flag', '=', false]])).ids).toEqual([ids[0]]);
    expect((await first.search([['id', 'in', ids], ['flag', '=', null]])).ids).toEqual([ids[1]]);
    await expect(first.search(eligible, { order: 'amount' })).rejects.toThrow(/Cannot sort/);
    await expect(first.readGroup(eligible, ['amount'], [])).rejects.toThrow(/cannot be grouped/);
    await expect(env(a).model('cv.parent').search([['entry_id.amount', '=', 0]])).rejects.toThrow(/direct scalar filters/);
  });

  it('enforces field groups and record rules before and after a company-value write', async () => {
    const own = await newEntry({ company_id: a });
    const other = await newEntry({ company_id: c });
    const model = env(a, b).model(entries);
    await expect(model.browse(own).read(['secret'])).rejects.toThrow(AccessError);
    await expect(model.searchCount([['secret', '=', 0]])).rejects.toThrow(AccessError);
    await expect(model.browse(own).write({ manager_value: 3 })).rejects.toThrow(AccessError);
    await expect(model.browse(other).write({ amount: 10 })).rejects.toThrow(AccessError);
    await expect(model.browse(own).write({ company_id: c, amount: 51 })).rejects.toThrow(AccessError);
    expect((await model.browse(own).read(['company_id', 'amount']))[0]).toMatchObject({ company_id: a, amount: 17 });
    expect(await model.searchCount([['id', '=', other], ['amount', '=', 17]])).toBe(0);
  });

  it('guards stored compute and constraint methods and rolls back while ordinary compute stays company scoped', async () => {
    const id = await newEntry({ name: 'Guard source' });
    const recordA = env(a).model(entries).browse(id);
    await expect(recordA.write({ name: 'compute-guard' })).rejects.toThrow(/company-dependent fields are unavailable/i);
    expect(await recordA.read(['name', 'guarded_total'])).toEqual([{ id, name: 'Guard source', guarded_total: 1 }]);

    await expect(recordA.write({ name: 'constraint-guard' })).rejects.toThrow(/company-dependent fields are unavailable/i);
    expect(await recordA.read(['name', 'guarded_total'])).toEqual([{ id, name: 'Guard source', guarded_total: 1 }]);

    await env(a).model(entries).browse(id).write({ amount: 21 });
    await env(b).model(entries).browse(id).write({ amount: 32 });
    expect((await env(a).model(entries).browse(id).read(['amount_copy']))[0]).toMatchObject({ amount_copy: 21 });
    expect((await env(b).model(entries).browse(id).read(['amount_copy']))[0]).toMatchObject({ amount_copy: 32 });
  });

  it('masks unavailable many2one targets in read and search and refuses writing them', async () => {
    const id = await newEntry();
    const [known, crossCompany, privateTarget] = (await su.model(targets).create([
      { name: 'Visible in A', visible: true, company_id: a },
      { name: 'Visible in B', visible: true, company_id: b },
      { name: 'Hidden in A', visible: false, company_id: a },
    ])).ids;
    const model = env(a, b).model(entries);
    const record = model.browse(id);
    await record.write({ target_id: known });
    expect((await record.read(['target_id']))[0].target_id).toBe(known);
    expect(await model.searchCount([['id', '=', id], ['target_id', '=', known]])).toBe(1);
    await expect(record.write({ target_id: crossCompany })).rejects.toThrow(AccessError);
    await expect(record.write({ target_id: privateTarget })).rejects.toThrow(AccessError);
    await su.model(targets).browse(known).write({ visible: false });
    expect((await record.read(['target_id']))[0].target_id).toBeNull();
    expect(await model.searchCount([['id', '=', id], ['target_id', '=', known]])).toBe(0);
    expect(await model.searchCount([['id', '=', id], ['target_id', '=', null]])).toBe(1);
    await expect(model.searchCount([['target_id.name', '=', 'Hidden']])).rejects.toThrow(/direct scalar filters/);
  });

  it('rolls back values and optimistic versions and serializes simultaneous writes for different companies', async () => {
    const id = await newEntry();
    const currentA = env(a, b);
    const currentB = env(b, a);
    const recordA = currentA.model(entries).browse(id);
    const recordB = currentB.model(entries).browse(id);
    const initial = (await recordA.read(['write_date']))[0].write_date as Date;
    await expect(currentA.transaction(async () => {
      await recordA.write({ amount: 81 });
      expect((await recordA.read(['amount']))[0].amount).toBe(81);
      throw new Error('rollback test');
    })).rejects.toThrow('rollback test');
    expect((await recordA.read(['amount']))[0].amount).toBe(17);
    await Promise.all([recordA.write({ amount: 21 }), recordB.write({ amount: 32 })]);
    expect((await recordA.read(['amount']))[0].amount).toBe(21);
    expect((await recordB.read(['amount']))[0].amount).toBe(32);
    await expect(recordA.write({ amount: 99 }, { checkWriteDate: { [id]: initial } })).rejects.toThrow(ConcurrencyError);
    expect((await recordA.read(['amount']))[0].amount).toBe(21);
    await expect(recordB.onchange({ amount: 1 }, 'amount')).rejects.toThrow(ValidationError);
  });
});
