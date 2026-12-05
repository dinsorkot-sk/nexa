import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  ConcurrencyError, EngineError, MetadataStore, PgliteTenantManager, ValidationError,
  type ModelDef, type TenantHandle,
} from '../src/index.js';

const models: ModelDef[] = [
  { name: 'x.seed', origin: 'module', fields: { name: { type: 'char', required: true } } },
];

let manager: PgliteTenantManager;
let handle: TenantHandle;
let metadata: MetadataStore;

beforeEach(async () => {
  manager = new PgliteTenantManager({ models: async () => models });
  handle = await manager.open('revisions');
  metadata = MetadataStore.for(handle);
}, 60_000);

afterEach(async () => manager.closeAll());

const columnNames = async (table: string): Promise<string[]> => (await handle.driver.query<{ column_name: string }>({
  text: `SELECT column_name FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = $1`,
  params: [table],
})).map(({ column_name }) => column_name);

describe('metadata revision lifecycle', () => {
  it('creates one draft from the active snapshot, edits it, then publishes metadata and schema', async () => {
    const initial = await metadata.getActiveRevision();
    expect(initial).toMatchObject({ status: 'published', baseRevisionId: null, snapshot: { models: [], fields: [] } });

    const draft = await metadata.createDraft({ authorId: 7, summary: 'Add revision item' });
    const reused = await metadata.createDraft({ authorId: 8, summary: 'This draft is already open' });
    expect(reused).toMatchObject({ id: draft.id, status: 'draft', baseRevisionId: initial.id, authorId: 7, summary: 'Add revision item' });
    expect(await metadata.getDraftRevision()).toMatchObject({ id: draft.id, snapshot: initial.snapshot });

    await metadata.draftCreateModel(draft.id, {
      name: 'x_revision_item', description: 'Revision item', recName: 'x_name',
      fields: { x_name: { type: 'char', required: true }, x_note: { type: 'text' } },
    });
    const updated = await metadata.getRevision(draft.id);
    expect(updated?.snapshot.models).toContainEqual(expect.objectContaining({ name: 'x_revision_item', rec_name: 'x_name' }));
    expect(updated?.snapshot.fields.map((field) => field.name)).toEqual(['x_name', 'x_note']);
    expect(handle.registry.models.has('x_revision_item')).toBe(false);

    const published = await metadata.publishRevision(draft.id);
    expect(published.revision).toMatchObject({ id: draft.id, status: 'published', baseRevisionId: initial.id, authorId: 7 });
    expect(published.revision.publishedAt).toEqual(expect.any(String));
    expect(published.migrationOps.length).toBeGreaterThan(0);
    expect(await metadata.getActiveRevision()).toMatchObject({ id: draft.id, status: 'published' });
    expect(handle.registry.models.get('x_revision_item')?.fields.has('x_note')).toBe(true);
    expect(await columnNames('x_revision_item')).toEqual(expect.arrayContaining(['x_name', 'x_note']));

    const row = await handle.env({ uid: 1 }).model('x_revision_item').create({ x_name: 'Published', x_note: 'Live' });
    expect((await row.read(['x_name', 'x_note']))[0]).toMatchObject({ x_name: 'Published', x_note: 'Live' });
    expect((await metadata.listRevisions()).activeRevisionId).toBe(draft.id);
  }, 60_000);

  it('rolls back to a published snapshot as a new revision and updates registry and physical schema', async () => {
    const firstDraft = await metadata.createDraft();
    await metadata.draftCreateModel(firstDraft.id, {
      name: 'x_rollback_item', fields: { x_title: { type: 'char', required: true } },
    });
    const first = await metadata.publishRevision(firstDraft.id);
    const item = await handle.env({ uid: 1 }).model('x_rollback_item').create({ x_title: 'Keep me' });

    const secondDraft = await metadata.createDraft({ summary: 'Add optional note' });
    await metadata.draftAddField(secondDraft.id, 'x_rollback_item', 'x_note', { type: 'text' });
    const second = await metadata.publishRevision(secondDraft.id);
    await item.write({ x_note: 'Remove this field on rollback' });
    expect(handle.registry.get('x_rollback_item').fields.has('x_note')).toBe(true);

    const rollback = await metadata.rollbackToRevision(first.revision.id, {
      authorId: 12, summary: 'Restore the first schema', allowDestructive: true,
    });
    expect(rollback.revision).toMatchObject({
      status: 'published', baseRevisionId: second.revision.id, authorId: 12, summary: 'Restore the first schema',
    });
    expect(rollback.revision.id).not.toBe(first.revision.id);
    expect(rollback.revision.snapshot.fields.map((field) => field.name)).toEqual(['x_title']);
    expect(await metadata.getActiveRevision()).toMatchObject({ id: rollback.revision.id });
    expect(handle.registry.get('x_rollback_item').fields.has('x_note')).toBe(false);
    expect(await columnNames('x_rollback_item')).not.toContain('x_note');
    expect((await handle.env({ uid: 1 }).model('x_rollback_item').searchRead([], ['x_title']))[0].x_title).toBe('Keep me');
    expect(rollback.migrationOps.some((op) => op.destructive)).toBe(true);
  }, 60_000);

  it('rejects invalid draft operations and preserves a draft after publish validation rolls back', async () => {
    const initial = await metadata.getActiveRevision();
    const draft = await metadata.createDraft({ summary: 'Invalid snapshot' });
    await expect(metadata.draftCreateModel(draft.id, { name: 'bad_model' })).rejects.toThrow(ValidationError);
    await expect(metadata.updateDraft(9999, () => undefined)).rejects.toThrow(/Unknown metadata revision/);
    await expect(metadata.rollbackToRevision(draft.id)).rejects.toThrow(/was never published/);

    await metadata.draftCreateModel(draft.id, { name: 'x_invalid_order', order: 'no_such_field desc' });
    const registryBefore = handle.registry.models;
    await expect(metadata.publishRevision(draft.id)).rejects.toThrow(EngineError);
    expect(handle.registry.models).toBe(registryBefore);
    expect(handle.registry.models.has('x_invalid_order')).toBe(false);
    expect((await metadata.getRevision(draft.id))?.status).toBe('draft');
    expect((await metadata.getActiveRevision()).id).toBe(initial.id);
    expect((await handle.driver.query({ text: `SELECT 1 FROM nx_model WHERE name = 'x_invalid_order'`, params: [] }))).toHaveLength(0);
  }, 60_000);

  it('rejects publishing a stale draft after live metadata advances the active revision', async () => {
    const initial = await metadata.getActiveRevision();
    const draft = await metadata.createDraft({ summary: 'Based on old live state' });
    await metadata.draftCreateModel(draft.id, { name: 'x_stale_draft' });

    await metadata.createModel({ name: 'x_live_change', fields: { x_name: { type: 'char' } } });
    const active = await metadata.getActiveRevision();
    expect(active.id).not.toBe(initial.id);
    await expect(metadata.publishRevision(draft.id)).rejects.toThrow(ConcurrencyError);
    expect((await metadata.getRevision(draft.id))?.status).toBe('draft');
    expect((await metadata.getActiveRevision()).id).toBe(active.id);
    expect(handle.registry.models.has('x_stale_draft')).toBe(false);
    expect(handle.registry.models.has('x_live_change')).toBe(true);
  }, 60_000);

  it('updates draft record names and expressions through the public draft API', async () => {
    const draft = await metadata.createDraft();
    await metadata.draftCreateModel(draft.id, {
      name: 'x_draft_api', fields: { x_title: { type: 'char' }, x_count: { type: 'integer' } },
    });

    const withRecName = await metadata.draftSetRecName(draft.id, 'x_draft_api', 'x_title');
    expect(withRecName.snapshot.models.find((m) => m.name === 'x_draft_api')?.rec_name).toBe('x_title');
    const cleared = await metadata.draftSetRecName(draft.id, 'x_draft_api', null);
    expect(cleared.snapshot.models.find((m) => m.name === 'x_draft_api')?.rec_name).toBeNull();
    await expect(metadata.draftSetRecName(draft.id, 'x_draft_api', 'x_count')).rejects.toThrow(ValidationError);
    await expect(metadata.draftSetRecName(draft.id, 'x_unknown_model', null)).rejects.toThrow(/Unknown custom model/);

    const withExpressions = await metadata.draftSetExpressions(draft.id, 'x_draft_api', {
      onchange: { x_title: "'changed'" },
      constraints: [{ name: 'x_count_nonnegative', expression: 'x_count >= 0', fields: ['x_count'], message: 'Must be nonnegative' }],
    });
    expect(withExpressions.snapshot.models.find((m) => m.name === 'x_draft_api')?.expression_hooks).toMatchObject({
      onchange: { x_title: "'changed'" },
      constraints: [{ name: 'x_count_nonnegative', expression: 'x_count >= 0', fields: ['x_count'], message: 'Must be nonnegative' }],
    });
    await expect(metadata.draftSetExpressions(draft.id, 'x_draft_api', { onchange: { 'Not valid': 'true' } })).rejects.toThrow(ValidationError);
    await expect(metadata.draftSetExpressions(draft.id, 'x_draft_api', { onchange: { x_title: 'x_count >' } })).rejects.toThrow(ValidationError);
    await expect(metadata.draftSetExpressions(draft.id, 'x_unknown_model', {})).rejects.toThrow(/Unknown custom model/);
  }, 60_000);

  it('upserts custom model views, replaces primary views, and rejects unsupported targets', async () => {
    const draft = await metadata.createDraft();
    await metadata.draftCreateModel(draft.id, {
      name: 'x_view_item', fields: { x_title: { type: 'char' } },
    });
    const view = (xmlId: string, arch: unknown) => ({
      module: 'studio_customization', xml_id: xmlId, model: 'x_view_item', type: 'form', priority: 16,
      arch, inherit_from: null, patches: null, groups: [],
    });
    await metadata.draftUpsertView(draft.id, view('studio_customization.view_item_form', {
      tag: 'form', children: [{ tag: 'field', attrs: { name: 'x_title' } }],
    }));
    const replaced = await metadata.draftUpsertView(draft.id, view('studio_customization.view_item_form_v2', {
      tag: 'form', children: [{ tag: 'field', attrs: { name: 'id' } }],
    }));
    expect(replaced.snapshot.views).toHaveLength(1);
    expect(replaced.snapshot.views[0]).toMatchObject({ xml_id: 'studio_customization.view_item_form_v2', model: 'x_view_item' });

    const sameXmlId = await metadata.draftUpsertView(draft.id, {
      ...view('studio_customization.view_item_form_v2', { tag: 'form' }), type: 'tree',
    });
    expect(sameXmlId.snapshot.views).toHaveLength(1);
    expect(sameXmlId.snapshot.views[0]?.type).toBe('tree');
    await expect(metadata.draftUpsertView(draft.id, {
      ...view('studio_customization.module_model_view', { tag: 'form' }), model: 'x.seed',
    })).rejects.toThrow(/only be added to custom models/);
    await expect(metadata.draftUpsertView(draft.id, view('studio_customization.invalid_field_view', {
      tag: 'form', children: [{ tag: 'field', attrs: { name: 'x_missing' } }],
    }))).rejects.toThrow(/Unknown field 'x_missing'/);
  }, 60_000);

  it('discards only drafts and rejects unknown or published revisions', async () => {
    const draft = await metadata.createDraft({ summary: 'Discard me' });
    await metadata.discardDraft(draft.id);
    expect((await metadata.getRevision(draft.id))?.status).toBe('archived');
    expect(await metadata.getDraftRevision()).toBeNull();
    await expect(metadata.discardDraft(draft.id)).rejects.toThrow(/is not a draft/);
    await expect(metadata.discardDraft(9999)).rejects.toThrow(/Unknown metadata revision/);

    const published = await metadata.getActiveRevision();
    await expect(metadata.discardDraft(published.id)).rejects.toThrow(/is not a draft/);
    expect((await metadata.getActiveRevision()).id).toBe(published.id);
  }, 60_000);
});
