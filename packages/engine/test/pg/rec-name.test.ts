import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MetadataStore, ModuleCatalog, ValidationError, baseModule, type Env, type TenantHandle } from '../../src/index.js';
import { DataImportService } from '../../src/services/data-transfer.js';
import type { PgTenantManager } from '../../src/tenant/pg.js';
import { pgManager, pgUrl } from './helpers.js';

describe.skipIf(!pgUrl)('real PostgreSQL: record name of custom models', () => {
  let manager: PgTenantManager;
  let h: TenantHandle;
  let root: Env;
  let store: MetadataStore;
  const names = async (model: string, text: string) => (await root.model(model).nameSearch(text)).map((r) => r.display_name);

  beforeAll(async () => {
    manager = pgManager({ catalog: new ModuleCatalog([baseModule]) });
    h = await manager.create('recname', ['base']);
    root = h.env({ uid: 1 });
    store = MetadataStore.for(h);
  });
  afterAll(async () => { await manager?.closeAll(); });

  it('uses x_name by default and the chosen field when one is set', async () => {
    await store.createModel({ name: 'x_acct', fields: { x_name: { type: 'char' }, x_title: { type: 'char' } } });
    await root.model('x_acct').create({ x_name: 'Revenue', x_title: 'Sales title' });
    expect(await names('x_acct', 'Rev')).toEqual(['Revenue']);
    expect(await names('x_acct', 'Sales')).toEqual([]);
    await store.setModelRecName('x_acct', 'x_title');
    expect(await names('x_acct', 'Sales')).toEqual(['Sales title']);
    await store.setModelRecName('x_acct', null);
    expect(await names('x_acct', 'Rev')).toEqual(['Revenue']);
  });

  it('refuses a record name that is not a stored text field, and a module model', async () => {
    await store.createModel({ name: 'x_bad', fields: { x_count: { type: 'integer' } } });
    await expect(store.setModelRecName('x_bad', 'x_count')).rejects.toBeInstanceOf(ValidationError);
    await expect(store.setModelRecName('x_bad', 'x_missing')).rejects.toBeInstanceOf(ValidationError);
    await expect(store.setModelRecName('res.partner', 'x_name')).rejects.toBeInstanceOf(ValidationError);
  });

  it('falls back to the default when the field is removed', async () => {
    await store.createModel({ name: 'x_gone', recName: 'x_title', fields: { x_name: { type: 'char' }, x_title: { type: 'char' } } });
    await root.model('x_gone').create({ x_name: 'By name', x_title: 'By title' });
    expect(await names('x_gone', 'title')).toEqual(['By title']);
    await store.removeField('x_gone', 'x_title', { allowDestructive: true });
    expect(await names('x_gone', 'name')).toEqual(['By name']);
  });

  it('ignores a stored record name that points at a missing field, and imports a many2one by x_name', async () => {
    await store.createModel({ name: 'x_dmg', fields: { x_name: { type: 'char' } } });
    await root.model('x_dmg').create({ x_name: 'Intact' });
    await h.driver.query({ text: `UPDATE nx_model SET rec_name = 'x_vanished' WHERE name = 'x_dmg'`, params: [] });
    await store.addField('x_dmg', 'x_extra', { type: 'char' });
    expect(await names('x_dmg', 'Intact')).toEqual(['Intact']);
    await store.createModel({ name: 'x_job', fields: { x_dmg_id: { type: 'many2one', comodel: 'x_dmg' } } });
    const res = await new DataImportService(root).load('x_job', ['x_dmg_id'], [['intact']]);
    expect(res.errors).toEqual([]);
    expect(res.ok).toBe(true);
  });
});
