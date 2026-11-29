import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  MetadataStore, ModuleCatalog, PgliteTenantManager, ValidationError, baseModule,
  type Env, type TenantHandle,
} from '../src/index.js';

let manager: PgliteTenantManager;
let h: TenantHandle;
let root: Env;
let store: MetadataStore;

const names = async (model: string, text: string): Promise<string[]> =>
  (await root.model(model).nameSearch(text)).map((r) => r.display_name);

beforeAll(async () => {
  manager = new PgliteTenantManager({ catalog: new ModuleCatalog([baseModule]) });
  h = await manager.create('recname', ['base']);
  root = h.env({ uid: 1 });
  store = MetadataStore.for(h);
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
