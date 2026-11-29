import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  MetadataStore, ModuleCatalog, PgliteTenantManager, ValidationError, baseModule,
  type Env, type TenantHandle,
} from '../src/index.js';
import { DataImportService } from '../src/services/data-transfer.js';
import { recNameField } from '../src/orm/rec-name.js';

let manager: PgliteTenantManager;
let h: TenantHandle;
let root: Env;
let store: MetadataStore;
let alice: Env;

const names = async (model: string, text: string): Promise<string[]> =>
  (await root.model(model).nameSearch(text)).map((r) => r.display_name);

beforeAll(async () => {
  manager = new PgliteTenantManager({ catalog: new ModuleCatalog([baseModule]) });
  h = await manager.create('recname', ['base']);
  root = h.env({ uid: 1 });
  store = MetadataStore.for(h);
  const [group] = await h.driver.query<{ res_id: number }>({ text: `SELECT res_id FROM nx_model_data WHERE module = 'base' AND name = 'group_user'`, params: [] });
  const [company] = await h.driver.query<{ res_id: number }>({ text: `SELECT res_id FROM nx_model_data WHERE module = 'base' AND name = 'main_company'`, params: [] });
  const [uid] = (await root.model('res.users').create({ name: 'Alice', login: 'alice', company_id: Number(company!.res_id), company_ids: [Number(company!.res_id)], group_ids: [Number(group!.res_id)] })).ids;
  alice = h.env({ uid: uid! });
}, 120_000);

afterAll(async () => {
  await manager?.close?.();
});

describe('record name of custom models', () => {
  it('uses x_name by default, for the display name and for name_search', async () => {
    await store.createModel({ name: 'x_acct', fields: { x_name: { type: 'char' }, x_note: { type: 'char' } } });
    const [id] = (await root.model('x_acct').create({ x_name: 'Revenue from sales', x_note: 'hidden word' })).ids;
    await root.model('x_acct').create({ x_name: 'Bank', x_note: 'other' });
    expect(await names('x_acct', 'Rev')).toEqual(['Revenue from sales']);
    expect(await names('x_acct', 'hidden')).toEqual([]);
    const [row] = await root.model('x_acct').browse([id!]).read(['display_name']);
    expect(row!.display_name).toBe('Revenue from sales');
  });

  it('keeps the id fallback when a custom model has no x_name and no recName', async () => {
    await store.createModel({ name: 'x_plain', fields: { x_title: { type: 'char' } } });
    const [id] = (await root.model('x_plain').create({ x_title: 'Alpha' })).ids;
    expect(await names('x_plain', 'Alpha')).toEqual([]);
    expect((await root.model('x_plain').nameSearch(String(id))).map((r) => r.id)).toEqual([id]);
    const [row] = await root.model('x_plain').browse([id!]).read(['display_name']);
    expect(row!.display_name).toBe(String(id));
  });

  it('takes the field chosen at creation over x_name', async () => {
    await store.createModel({ name: 'x_titled', recName: 'x_title', fields: { x_name: { type: 'char' }, x_title: { type: 'char' } } });
    await root.model('x_titled').create({ x_name: 'internal', x_title: 'Shown title' });
    expect(await names('x_titled', 'Shown')).toEqual(['Shown title']);
    expect(await names('x_titled', 'internal')).toEqual([]);
    expect((await store.list()).find((m) => m.name === 'x_titled')!.recName).toBe('x_title');
  });

  it('sets, changes and clears the record name of an existing model', async () => {
    await store.createModel({ name: 'x_later', fields: { x_title: { type: 'char' }, x_other: { type: 'text' } } });
    await root.model('x_later').create({ x_title: 'First', x_other: 'Second' });
    expect(await names('x_later', 'First')).toEqual([]);
    await store.setModelRecName('x_later', 'x_title');
    expect(await names('x_later', 'First')).toEqual(['First']);
    await store.setModelRecName('x_later', 'x_other');
    expect(await names('x_later', 'First')).toEqual([]);
    expect(await names('x_later', 'Second')).toEqual(['Second']);
    await store.setModelRecName('x_later', null);
    expect(await names('x_later', 'Second')).toEqual([]);
  });

  it('refuses a record name that is missing, not text, computed or on a module model', async () => {
    await store.createModel({ name: 'x_bad', fields: { x_name: { type: 'char' }, x_count: { type: 'integer' }, x_ref: { type: 'many2one', comodel: 'x_acct' } } });
    await expect(store.setModelRecName('x_bad', 'x_missing')).rejects.toBeInstanceOf(ValidationError);
    await expect(store.setModelRecName('x_bad', 'x_count')).rejects.toBeInstanceOf(ValidationError);
    await expect(store.setModelRecName('x_bad', 'x_ref')).rejects.toBeInstanceOf(ValidationError);
    await expect(store.setModelRecName('x_bad', 'name; drop table')).rejects.toBeInstanceOf(ValidationError);
    await expect(store.setModelRecName('res.partner', 'x_name')).rejects.toBeInstanceOf(ValidationError);
    await expect(store.setModelRecName('x_nothing', 'x_name')).rejects.toBeInstanceOf(ValidationError);
    await expect(store.createModel({ name: 'x_bad2', recName: 'x_count', fields: { x_count: { type: 'integer' } } })).rejects.toBeInstanceOf(ValidationError);
    await expect(store.createModel({ name: 'x_bad3', recName: 'x_nope', fields: { x_name: { type: 'char' } } })).rejects.toBeInstanceOf(ValidationError);
    await expect(store.createModel({ name: 'x_bad4', recName: 'x_name' })).rejects.toBeInstanceOf(ValidationError);
    expect((await store.list()).some((m) => ['x_bad2', 'x_bad3', 'x_bad4'].includes(m.name))).toBe(false);
    expect((await store.list()).find((m) => m.name === 'x_bad')!.recName).toBeUndefined();
  });

  it('falls back to the default when the field that names the records is removed', async () => {
    await store.createModel({ name: 'x_gone', recName: 'x_title', fields: { x_name: { type: 'char' }, x_title: { type: 'char' } } });
    await root.model('x_gone').create({ x_name: 'By name', x_title: 'By title' });
    expect(await names('x_gone', 'title')).toEqual(['By title']);
    await store.removeField('x_gone', 'x_title', { allowDestructive: true });
    expect((await store.list()).find((m) => m.name === 'x_gone')!.recName).toBeUndefined();
    expect(await names('x_gone', 'name')).toEqual(['By name']);
  });

  it('does not change a module model when a custom x_name field is added to it', async () => {
    await root.model('res.partner').create({ name: 'Plain Partner' });
    await store.addField('res.partner', 'x_name', { type: 'char' });
    const [id] = (await root.model('res.partner').create({ name: 'Other Partner', x_name: 'zzz-extra' })).ids;
    expect(await names('res.partner', 'zzz-extra')).toEqual([]);
    expect(await names('res.partner', 'Plain')).toEqual(['Plain Partner']);
    const [row] = await root.model('res.partner').browse([id!]).read(['display_name']);
    expect(row!.display_name).toBe('Other Partner');
  });
});

describe('record name hardening', () => {
  const open = (name: string) => async (tx: { query: (q: { text: string; params: unknown[] }) => Promise<unknown> }) => {
    await tx.query({
      text: `INSERT INTO nx_access (module, model, group_code, perm_read, perm_write, perm_create, perm_unlink) VALUES ('studio', $1, 'base.group_user', true, true, true, true)`,
      params: [name],
    });
  };

  it('ignores a stored record name that points at a field the model does not have', async () => {
    await store.createModel({ name: 'x_dmg', fields: { x_name: { type: 'char' }, x_other: { type: 'char' } } });
    const [id] = (await root.model('x_dmg').create({ x_name: 'Intact', x_other: 'Other' })).ids;
    // damaged metadata: the row names a field that was never there (edited in the database)
    await h.driver.query({ text: `UPDATE nx_model SET rec_name = 'x_vanished' WHERE name = 'x_dmg'`, params: [] });
    await store.addField('x_dmg', 'x_extra', { type: 'char' }); // rebuilds the registry from the stored rows
    expect(h.registry.get('x_dmg').def.recName).toBe('x_vanished');
    expect(recNameField(h.registry.get('x_dmg'))).toBe('x_name');
    expect(await names('x_dmg', 'Intact')).toEqual(['Intact']);
    const [row] = await root.model('x_dmg').browse([id!]).read(['display_name']);
    expect(row!.display_name).toBe('Intact');
    // a model with neither x_name nor a usable name still falls back to the id
    await store.createModel({ name: 'x_dmg2', fields: { x_title: { type: 'char' } } });
    await h.driver.query({ text: `UPDATE nx_model SET rec_name = 'x_vanished' WHERE name = 'x_dmg2'`, params: [] });
    await store.addField('x_dmg2', 'x_extra', { type: 'char' });
    const [id2] = (await root.model('x_dmg2').create({ x_title: 'T' })).ids;
    expect(recNameField(h.registry.get('x_dmg2'))).toBeNull();
    expect((await root.model('x_dmg2').nameSearch(String(id2))).map((r) => r.id)).toEqual([id2]);
  });

  it('imports a many2one by the name of a custom model that has x_name, and refuses a missing or ambiguous name', async () => {
    await store.createModel({ name: 'x_cust', fields: { x_name: { type: 'char' } } });
    await store.createModel({ name: 'x_job', fields: { x_title: { type: 'char' }, x_cust_id: { type: 'many2one', comodel: 'x_cust' } } });
    const [acme] = (await root.model('x_cust').create({ x_name: 'Acme' })).ids;
    await root.model('x_cust').create({ x_name: 'Twin' });
    await root.model('x_cust').create({ x_name: 'Twin' });
    const ok = await new DataImportService(root).load('x_job', ['x_title', 'x_cust_id'], [['J1', 'Acme'], ['J2', 'acme']]);
    expect(ok.errors).toEqual([]);
    expect(ok.ok).toBe(true);
    const jobs = await root.model('x_job').searchRead([], ['x_title', 'x_cust_id'], { order: 'id' });
    expect(jobs.map((j) => [j.x_title, j.x_cust_id])).toEqual([['J1', acme], ['J2', acme]]);
    const bad = await new DataImportService(root).load('x_job', ['x_title', 'x_cust_id'], [['J3', 'Nobody'], ['J4', 'Twin']]);
    expect(bad.ok).toBe(false);
    expect(bad.errors).toEqual(expect.arrayContaining([
      expect.objectContaining({ row: 1, field: 'x_cust_id', message: expect.stringContaining('No') }),
      expect.objectContaining({ row: 2, field: 'x_cust_id', message: expect.stringContaining('Several') }),
    ]));
    expect(await root.model('x_job').searchCount([])).toBe(2);
  });

  it('does not let name_search reveal a record name the caller may not read', async () => {
    // x_name is a stored computed field restricted to administrators: it is still the default record name
    await store.createModel({ name: 'x_sec', fields: { x_code: { type: 'char' } } }, open('x_sec'));
    await store.addField('x_sec', 'x_name', { type: 'char', store: true, computeExpr: 'x_code', groups: ['base.group_system'] });
    await root.model('x_sec').create({ x_code: 'TopSecret' });
    expect(await names('x_sec', 'Top')).toEqual(['TopSecret']);
    expect((await alice.model('x_sec').nameSearch('Top')).map((r) => r.display_name)).toEqual([]);
    // listing without text is refused outright (the engine's rule for a restricted record name), never answered with the name
    await expect(alice.model('x_sec').nameSearch('')).rejects.toThrow(/restricted/);
    const [id] = (await root.model('x_sec').search([])).ids;
    await expect(alice.model('x_sec').browse([id!]).read(['display_name'])).rejects.toThrow();
  });
});
