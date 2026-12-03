import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  MetadataStore, PgliteTenantManager, ValidationError, type FieldDef, type ModelDef, type TenantHandle,
} from '../src/index.js';
import {
  fieldDefToSnapshot, snapshotToModelDefs, validateCustomExpressions, validateCustomField,
  type MetadataSnapshot, type SnapshotAction, type SnapshotAccess, type SnapshotMenu, type SnapshotModel,
} from '../src/metadata/store.js';

const seedModels: ModelDef[] = [
  { name: 'seed.item', origin: 'module', fields: { name: { type: 'char' } } },
  { name: 'seed.mixin', origin: 'module', abstract: true, fields: { x_mixin_tag: { type: 'char' } } },
];

let manager: PgliteTenantManager;
let handle: TenantHandle;
let metadata: MetadataStore;

beforeEach(async () => {
  manager = new PgliteTenantManager({ models: async () => seedModels });
  handle = await manager.open('snapshot_coverage');
  metadata = MetadataStore.for(handle);
}, 60_000);

afterEach(async () => manager.closeAll());

describe('metadata snapshot conversion and validation exports', () => {
  it('converts custom models, field options, mixins, and fields extending a module model', () => {
    const model: SnapshotModel = {
      name: 'x_snapshot_item', description: 'Snapshot item', order: 'x_title desc', rec_name: 'x_title',
      expression_hooks: { onchange: { x_title: "'updated'" } },
    };
    const snapshot: MetadataSnapshot = {
      models: [model],
      fields: [
        fieldDefToSnapshot('x_snapshot_item', 'x_title', {
          type: 'char', string: 'Title', required: true, translate: true, groups: ['base.group_user'],
        }),
        fieldDefToSnapshot('x_snapshot_item', 'x_amount', {
          type: 'float', digits: [12, 2], aggregator: 'sum', default: 0,
        }),
        fieldDefToSnapshot('seed.item', 'x_external_note', { type: 'text', help: 'Added by customization' }),
      ],
      mixins: [
        { model: 'x_snapshot_item', mixin: 'seed.mixin' },
        { model: 'seed.item', mixin: 'seed.mixin' },
      ],
      views: [{ module: 'studio', xml_id: 'studio.view_snapshot_item', model: 'x_snapshot_item', type: 'form', priority: 16,
        arch: { tag: 'form' }, inherit_from: null, patches: null, groups: [] }],
      actions: [{ module: 'studio', xml_id: 'studio.action_snapshot_item', type: 'window', name: 'Items', model: 'x_snapshot_item',
        view_types: ['tree', 'form'], domain: [], context: {}, code: null } satisfies SnapshotAction],
      menus: [{ module: 'studio', xml_id: 'studio.menu_snapshot_item', name: 'Items', parent: null, action: 'studio.action_snapshot_item',
        sequence: 10, groups: [] } satisfies SnapshotMenu],
      access: [{ module: 'studio', model: 'x_snapshot_item', group_code: 'base.group_user', perm_read: true, perm_write: true,
        perm_create: true, perm_unlink: false } satisfies SnapshotAccess],
    };

    const defs = snapshotToModelDefs(snapshot);
    expect(defs).toHaveLength(2);
    expect(defs[0]).toMatchObject({
      name: 'x_snapshot_item', origin: 'custom', extends: ['seed.mixin'], description: 'Snapshot item',
      order: 'x_title desc', recName: 'x_title', onchange: { x_title: "'updated'" },
      fields: {
        x_title: { type: 'char', required: true, translate: true, groups: ['base.group_user'] },
        x_amount: { type: 'float', digits: [12, 2], aggregator: 'sum', default: 0 },
      },
    });
    expect(defs[1]).toMatchObject({
      name: 'seed.item', origin: 'custom', extends: ['seed.item', 'seed.mixin'],
      fields: { x_external_note: { type: 'text', help: 'Added by customization' } },
    });
    expect(snapshot.views[0]).toMatchObject({ model: 'x_snapshot_item', type: 'form' });
  });

  it('validates supported custom fields and rejects invalid types, expressions, and option combinations', () => {
    const valid: FieldDef[] = [
      { type: 'char', translate: true },
      { type: 'float', digits: [8, 2], defaultExpr: '1 + 2' },
      { type: 'integer', computeExpr: 'x_base + 1', depends: ['x_base'], store: true, groups: ['base.group_user'] },
      { type: 'many2one', comodel: 'seed.item', ondelete: 'set null', checkCompany: true },
      { type: 'selection', selection: [['draft', 'Draft']], default: 'draft' },
    ];
    valid.forEach((field, index) => expect(() => validateCustomField('x_snapshot_item', `x_field_${index}`, field)).not.toThrow());

    const invalid: FieldDef[] = [
      { type: 'unknown' as FieldDef['type'] },
      { type: 'char', defaultExpr: 'x_base +' },
      { type: 'integer', store: true },
      { type: 'char', translate: true, unique: true },
      { type: 'float', digits: [2, 3] },
      { type: 'char', relationTable: 'chosen_by_caller' },
      { type: 'selection', selectionAdd: [['x', 'X']] },
      { type: 'integer', default: 1.5 },
    ];
    invalid.forEach((field, index) => expect(() => validateCustomField('x_snapshot_item', `x_invalid_${index}`, field)).toThrow(ValidationError));
    expect(() => validateCustomField('x_snapshot_item', 'bad-name', { type: 'char' })).toThrow(/must match/);
  });

  it('validates expression maps and constraints, including duplicates, malformed names, syntax and size limits', () => {
    expect(validateCustomExpressions({
      onchange: { x_title: "'ready'" },
      constraints: [{ name: 'x_title_present', expression: "x_title != ''", fields: ['x_title'], message: 'Required' }],
    })).toEqual({
      onchange: { x_title: "'ready'" },
      constraints: [{ name: 'x_title_present', expression: "x_title != ''", fields: ['x_title'], message: 'Required' }],
    });
    expect(validateCustomExpressions({})).toEqual({});
    expect(() => validateCustomExpressions({ onchange: { 'X Title': 'true' } })).toThrow(ValidationError);
    expect(() => validateCustomExpressions({ onchange: { x_title: 'x_base >' } })).toThrow(ValidationError);
    expect(() => validateCustomExpressions({ constraints: [
      { name: 'x_same', expression: 'true' }, { name: 'x_same', expression: 'false' },
    ] })).toThrow(/Duplicate or invalid constraint/);
    expect(() => validateCustomExpressions({ constraints: [{ name: 'Bad', expression: 'true' }] })).toThrow(/Duplicate or invalid constraint/);
    expect(() => validateCustomExpressions({ onchange: Object.fromEntries(Array.from({ length: 101 }, (_, i) => [`x_${i}`, 'true'])) })).toThrow(/Too many model expressions/);
  });

  it('publishes a snapshot containing fields, mixins, views, actions, menus, and access rows', async () => {
    const draft = await metadata.createDraft({ summary: 'All snapshot collections' });
    await metadata.draftCreateModel(draft.id, {
      name: 'x_snapshot_publish', fields: { x_title: { type: 'char', required: true } },
    });
    await metadata.updateDraft(draft.id, (snapshot) => {
      snapshot.mixins.push({ model: 'x_snapshot_publish', mixin: 'seed.mixin' });
      snapshot.fields.push(fieldDefToSnapshot('x_snapshot_publish', 'x_rank', { type: 'integer', default: 4 }));
      snapshot.views.push({ module: 'studio', xml_id: 'studio.view_snapshot_publish', model: 'x_snapshot_publish', type: 'form',
        priority: 16, arch: { tag: 'form', children: [{ tag: 'field', attrs: { name: 'x_title' } }] }, inherit_from: null, patches: null, groups: [] });
      snapshot.actions = [{ module: 'studio', xml_id: 'studio.action_snapshot_publish', type: 'window', name: 'Snapshot', model: 'x_snapshot_publish',
        view_types: ['tree', 'form'], domain: [], context: {}, code: null }];
      snapshot.menus = [{ module: 'studio', xml_id: 'studio.menu_snapshot_publish', name: 'Snapshot', parent: null,
        action: 'studio.action_snapshot_publish', sequence: 10, groups: [] }];
      snapshot.access = [{ module: 'studio', model: 'x_snapshot_publish', group_code: 'base.group_user', perm_read: true,
        perm_write: true, perm_create: true, perm_unlink: false }];
    });

    const published = await metadata.publishRevision(draft.id);
    expect(published.revision.snapshot).toMatchObject({
      mixins: [{ model: 'x_snapshot_publish', mixin: 'seed.mixin' }],
      actions: [{ xml_id: 'studio.action_snapshot_publish' }],
      menus: [{ xml_id: 'studio.menu_snapshot_publish' }],
      access: [{ model: 'x_snapshot_publish', perm_unlink: false }],
    });
    expect(handle.registry.get('x_snapshot_publish').fields.has('x_mixin_tag')).toBe(true);
    expect(handle.registry.get('x_snapshot_publish').fields.has('x_rank')).toBe(true);
    const viewRows = await handle.driver.query({ text: 'SELECT xml_id FROM nx_view WHERE module = $1', params: ['studio'] });
    const actionRows = await handle.driver.query({ text: 'SELECT xml_id FROM nx_action WHERE module = $1', params: ['studio'] });
    const menuRows = await handle.driver.query({ text: 'SELECT xml_id FROM nx_menu WHERE module = $1', params: ['studio'] });
    const accessRows = await handle.driver.query({ text: 'SELECT model FROM nx_access WHERE module = $1', params: ['studio'] });
    expect(viewRows).toContainEqual({ xml_id: 'studio.view_snapshot_publish' });
    expect(actionRows).toContainEqual({ xml_id: 'studio.action_snapshot_publish' });
    expect(menuRows).toContainEqual({ xml_id: 'studio.menu_snapshot_publish' });
    expect(accessRows).toContainEqual({ model: 'x_snapshot_publish' });
  }, 60_000);

  it('rejects an invalid custom field in a revision and preserves active registry and schema', async () => {
    const active = await metadata.getActiveRevision();
    const draft = await metadata.createDraft({ summary: 'Invalid custom field row' });
    await metadata.draftCreateModel(draft.id, { name: 'x_snapshot_invalid', fields: { x_name: { type: 'char' } } });
    await metadata.updateDraft(draft.id, (snapshot) => {
      snapshot.fields.push(fieldDefToSnapshot('x_snapshot_invalid', 'x_bad', { type: 'char', unique: true, translate: true }));
    });

    const registryBefore = handle.registry.models;
    await expect(metadata.publishRevision(draft.id)).rejects.toThrow(ValidationError);
    expect(handle.registry.models).toBe(registryBefore);
    expect(handle.registry.models.has('x_snapshot_invalid')).toBe(false);
    expect((await metadata.getActiveRevision()).id).toBe(active.id);
    expect(await handle.driver.query({ text: "SELECT 1 FROM nx_model WHERE name = 'x_snapshot_invalid'", params: [] })).toHaveLength(0);
  }, 60_000);
});
