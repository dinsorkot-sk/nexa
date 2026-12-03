import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { EngineError, MetadataStore, PgliteTenantManager, ValidationError, type ModelDef, type TenantHandle } from '../src/index.js';

const models: ModelDef[] = [
  { name: 'seed.item', origin: 'module', fields: { name: { type: 'char', required: true } } },
  { name: 'seed.optional.mixin', origin: 'module', abstract: true, fields: { x_mixin_note: { type: 'char' } } },
  { name: 'seed.required.mixin', origin: 'module', abstract: true, fields: { x_required_code: { type: 'char', required: true } } },
];

let manager: PgliteTenantManager;
let handle: TenantHandle;
let metadata: MetadataStore;

beforeEach(async () => {
  manager = new PgliteTenantManager({ models: async () => models });
  handle = await manager.open('metadata-api');
  metadata = MetadataStore.for(handle);
}, 60_000);

afterEach(async () => manager.closeAll());

const columns = async (table: string): Promise<string[]> => (await handle.driver.query<{ column_name: string }>({
  text: 'SELECT column_name FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = $1',
  params: [table],
})).map(({ column_name }) => column_name);

describe('MetadataStore public mutation APIs', () => {
  it('sets record names and expressions, validates input, and lists persisted custom definitions', async () => {
    await metadata.createModel({
      name: 'x_api_item', fields: { x_title: { type: 'char' }, x_count: { type: 'integer' } },
    });
    await metadata.setModelRecName('x_api_item', 'x_title');
    expect((await metadata.list()).find((m) => m.name === 'x_api_item')?.recName).toBe('x_title');
    await metadata.setModelRecName('x_api_item', null);
    expect((await metadata.list()).find((m) => m.name === 'x_api_item')?.recName).toBeUndefined();
    await expect(metadata.setModelRecName('x_api_item', 'x_count')).rejects.toThrow(ValidationError);
    await expect(metadata.setModelRecName('seed.item', 'name')).rejects.toThrow(/Unknown custom model/);

    await metadata.setModelExpressions('x_api_item', {
      onchange: { x_title: "'updated'" },
      constraints: [{ name: 'x_count_positive', expression: 'x_count >= 0', fields: ['x_count'], message: 'Must be nonnegative' }],
    });
    const listed = (await metadata.list()).find((m) => m.name === 'x_api_item');
    expect(listed).toMatchObject({
      onchange: { x_title: "'updated'" },
      constraints: [{ name: 'x_count_positive', expression: 'x_count >= 0', fields: ['x_count'], message: 'Must be nonnegative' }],
    });
    await expect(metadata.setModelExpressions('x_api_item', { onchange: { 'Bad Name': 'true' } })).rejects.toThrow(ValidationError);
    await expect(metadata.setModelExpressions('x_api_item', { onchange: { x_title: 'x_count >' } })).rejects.toThrow(ValidationError);
    await expect(metadata.setModelExpressions('x_missing', {})).rejects.toThrow(/Unknown custom model/);
  }, 60_000);

  it('adds fields, rejects duplicates and invalid relations, and removes fields only with destructive approval', async () => {
    await metadata.addField('seed.item', 'x_label', { type: 'char', index: true });
    expect(handle.registry.get('seed.item').fields.has('x_label')).toBe(true);
    expect(await columns('seed_item')).toContain('x_label');
    await expect(metadata.addField('seed.item', 'x_label', { type: 'char' })).rejects.toThrow(/already exists/);
    await expect(metadata.addField('x_missing', 'x_label', { type: 'char' })).rejects.toThrow(/Unknown model/);
    await expect(metadata.addField('seed.item', 'x_bad', { type: 'many2one', comodel: 'x_no_such_model' })).rejects.toThrow(/unknown model/);
    await expect(metadata.addField('seed.item', 'x_cascade', { type: 'many2one', comodel: 'seed.item', ondelete: 'cascade' }))
      .rejects.toThrow(/only allowed on custom models/);

    const registryBefore = handle.registry.models;
    await expect(metadata.removeField('seed.item', 'x_label', { allowDestructive: false })).rejects.toThrow(EngineError);
    expect(handle.registry.models).toBe(registryBefore);
    expect(handle.registry.get('seed.item').fields.has('x_label')).toBe(true);
    expect(await columns('seed_item')).toContain('x_label');
    await metadata.removeField('seed.item', 'x_label', { allowDestructive: true });
    expect(handle.registry.get('seed.item').fields.has('x_label')).toBe(false);
    expect(await columns('seed_item')).not.toContain('x_label');
    await expect(metadata.removeField('seed.item', 'x_label', { allowDestructive: true })).rejects.toThrow(/No custom field/);
  }, 60_000);

  it('refuses removal of referenced models and rolls back failed changes before destructive removal', async () => {
    await metadata.createModel({ name: 'x_api_target', fields: { x_title: { type: 'char' } } });
    await metadata.createModel({ name: 'x_api_source', fields: { x_target_id: { type: 'many2one', comodel: 'x_api_target' } } });
    const before = handle.registry.models;
    await expect(metadata.removeModel('x_api_target', { allowDestructive: true })).rejects.toThrow(/still referenced by x_api_source.x_target_id/);
    expect(handle.registry.models).toBe(before);
    expect((await metadata.list()).some((m) => m.name === 'x_api_target')).toBe(true);

    await expect(metadata.removeModel('x_api_target', { allowDestructive: false })).rejects.toThrow(EngineError);
    expect(await columns('x_api_target')).toContain('x_title');
    await metadata.removeField('x_api_source', 'x_target_id', { allowDestructive: true });
    await metadata.removeModel('x_api_target', { allowDestructive: true });
    expect(handle.registry.models.has('x_api_target')).toBe(false);
    expect((await metadata.list()).some((m) => m.name === 'x_api_target')).toBe(false);
    expect(await handle.driver.query({ text: "SELECT 1 FROM information_schema.tables WHERE table_name = 'x_api_target'", params: [] })).toHaveLength(0);
    await expect(metadata.removeModel('x_api_target', { allowDestructive: true })).rejects.toThrow(/No custom model/);
  }, 60_000);

  it('attaches, lists and detaches mixins; required mixins cannot be added to populated models', async () => {
    await metadata.createModel({ name: 'x_api_mixin_target', fields: { x_title: { type: 'char' } } });
    const admin = handle.env({ uid: 1 });
    await expect(metadata.addMixin('x_api_mixin_target', 'seed.optional.mixin')).rejects.toThrow();
    await metadata.addMixin('x_api_mixin_target', 'seed.optional.mixin', { actor: admin });
    expect(handle.registry.get('x_api_mixin_target').fields.has('x_mixin_note')).toBe(true);
    await expect(metadata.addMixin('x_api_mixin_target', 'seed.optional.mixin', { actor: admin })).rejects.toThrow(/already inherits/);
    expect(await metadata.listMixins()).toEqual([{ model: 'x_api_mixin_target', mixin: 'seed.optional.mixin' }]);
    expect(await metadata.listMixins('x_api_mixin_target')).toEqual([{ model: 'x_api_mixin_target', mixin: 'seed.optional.mixin' }]);
    expect(await metadata.listMixins('x_missing')).toEqual([]);
    await expect(metadata.removeMixin('x_api_mixin_target', 'seed.optional.mixin', { allowDestructive: false, actor: admin }))
      .rejects.toThrow(EngineError);
    expect(handle.registry.get('x_api_mixin_target').fields.has('x_mixin_note')).toBe(true);
    await metadata.removeMixin('x_api_mixin_target', 'seed.optional.mixin', { allowDestructive: true, actor: admin });
    expect(handle.registry.get('x_api_mixin_target').fields.has('x_mixin_note')).toBe(false);
    expect(await metadata.listMixins('x_api_mixin_target')).toEqual([]);

    await metadata.createModel({ name: 'x_api_populated', fields: { x_title: { type: 'char' } } });
    await handle.env({ uid: 1 }).model('x_api_populated').create({ x_title: 'already here' });
    const registryBefore = handle.registry.models;
    await expect(metadata.addMixin('x_api_populated', 'seed.required.mixin', { actor: admin })).rejects.toThrow(/required fields/);
    expect(handle.registry.models).toBe(registryBefore);
    expect(handle.registry.get('x_api_populated').fields.has('x_required_code')).toBe(false);
    expect(await metadata.listMixins('x_api_populated')).toEqual([]);
  }, 60_000);

  it('records changeLive mutations as revisions and rolls back a failed callback', async () => {
    await metadata.createModel({ name: 'x_api_live', description: 'before', fields: { x_title: { type: 'char' } } });
    const activeBefore = await metadata.getActiveRevision();
    const result = await metadata.changeLive(async (tx) => {
      await tx.query({ text: 'UPDATE nx_model SET description = $1 WHERE name = $2', params: ['after', 'x_api_live'] });
      return 'committed';
    });
    expect(result).toBe('committed');
    const liveRevision = await metadata.getActiveRevision();
    expect(liveRevision.id).not.toBe(activeBefore.id);
    expect(liveRevision.summary).toBe('Live metadata change');
    expect(liveRevision.snapshot.models.find((m) => m.name === 'x_api_live')?.description).toBe('after');

    await expect(metadata.changeLive(async (tx) => {
      await tx.query({ text: 'UPDATE nx_model SET description = $1 WHERE name = $2', params: ['rolled back', 'x_api_live'] });
      throw new Error('abort metadata change');
    })).rejects.toThrow('abort metadata change');
    expect((await metadata.getActiveRevision()).id).toBe(liveRevision.id);
    expect((await metadata.list()).find((m) => m.name === 'x_api_live')?.description).toBe('after');
  }, 60_000);
});
