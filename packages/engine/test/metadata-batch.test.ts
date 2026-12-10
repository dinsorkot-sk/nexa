import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  MetadataStore, PgliteTenantManager,
  type MetadataWriter, type ModelDef, type SqlDriver, type TenantHandle,
} from '../src/index.js';
import * as schemaSync from '../src/schema/sync.js';

const models: ModelDef[] = [
  { name: 'batch.seed', origin: 'module', fields: { x_base: { type: 'integer', required: true } } },
];

let manager: PgliteTenantManager;
let handle: TenantHandle;
let metadata: MetadataStore;

beforeEach(async () => {
  manager = new PgliteTenantManager({ models: async () => models });
  handle = await manager.open('metadata-batch');
  metadata = MetadataStore.for(handle);
}, 60_000);

afterEach(async () => {
  vi.restoreAllMocks();
  await manager.closeAll();
});

const revisionCount = async (): Promise<number> => {
  const [row] = await handle.driver.query<{ count: number }>({
    text: `SELECT count(*)::int AS count FROM nx_metadata_revision`, params: [],
  });
  return row!.count;
};

describe('MetadataStore.batch', () => {
  it('stages models, fields, record names and merged expressions with one migration, revision and swap', async () => {
    await metadata.getActiveRevision(); // establish the initial live snapshot before measuring batch revisions
    const revisionsBefore = await revisionCount();
    const plan = vi.spyOn(schemaSync, 'planMigration');
    const apply = vi.spyOn(schemaSync, 'applyMigration');
    const swap = vi.spyOn(handle.registry, 'swap');
    let liveModels: ReadonlyMap<string, unknown> | undefined;

    await metadata.batch(async (writer) => {
      liveModels = metadata.models;
      expect([...writer.models.keys()]).toEqual([...liveModels.keys()]);
      expect('removeField' in writer).toBe(false);
      expect('removeModel' in writer).toBe(false);
      expect('addMixin' in writer).toBe(false);

      await writer.createModel({ name: 'x_batch_parent', fields: { x_name: { type: 'char' }, x_note: { type: 'char' } } });
      await writer.createModel({ name: 'x_batch_child', fields: { x_name: { type: 'char' } } });
      await writer.addField('x_batch_child', 'x_parent_id', { type: 'many2one', comodel: 'x_batch_parent' });
      await writer.addField('x_batch_parent', 'x_child_ids', {
        type: 'one2many', comodel: 'x_batch_child', inverseName: 'x_parent_id',
      });
      await writer.setModelRecName('x_batch_parent', 'x_name');
      await writer.setModelExpressions('x_batch_parent', {
        onchange: { x_name: "'first'" },
        constraints: [{ name: 'x_name_nonempty', expression: "x_name != ''", fields: ['x_name'] }],
      });

      const staged = writer.models.get('x_batch_parent')!;
      await writer.setModelExpressions('x_batch_parent', {
        onchange: { ...staged.def.onchange, x_note: "'second'" },
        constraints: [
          ...(staged.def.constraints ?? []),
          { name: 'x_note_nonempty', expression: "x_note != ''", fields: ['x_note'] },
        ],
      });
      expect(writer.models.get('x_batch_parent')?.def.onchange).toEqual({ x_name: "'first'", x_note: "'second'" });
      expect(writer.models.get('x_batch_parent')?.def.constraints).toHaveLength(2);
      expect(handle.registry.models).toBe(liveModels);
    }, { summary: 'Two staged models' });

    expect(await revisionCount()).toBe(revisionsBefore + 1);
    expect(plan).toHaveBeenCalledTimes(1);
    expect(apply).toHaveBeenCalledTimes(1);
    expect(swap).toHaveBeenCalledTimes(1);
    expect(handle.registry.get('x_batch_parent').def.recName).toBe('x_name');
    expect(handle.registry.get('x_batch_parent').fields.get('x_child_ids')).toMatchObject({
      type: 'one2many', comodel: 'x_batch_child', inverseName: 'x_parent_id',
    });
    expect(handle.registry.get('x_batch_child').fields.get('x_parent_id')).toMatchObject({
      type: 'many2one', comodel: 'x_batch_parent',
    });
    expect(handle.registry.models.get('x_batch_parent')?.def.onchange).toEqual({ x_name: "'first'", x_note: "'second'" });
    expect(handle.registry.models.get('x_batch_parent')?.def.constraints).toHaveLength(2);
  }, 60_000);

  it('runs stored compute backfills after all batch DDL is applied', async () => {
    await metadata.createModel({ name: 'x_batch_compute', fields: { x_base: { type: 'integer', required: true } } });
    const env = handle.env({ uid: 1 });
    await env.model('x_batch_compute').create({ x_base: 4 });
    await env.model('x_batch_compute').create({ x_base: 9 });

    await metadata.batch(async (writer) => {
      await writer.addField('x_batch_compute', 'x_doubled', {
        type: 'integer', computeExpr: 'x_base * 2', store: true,
      });
      await writer.addField('x_batch_compute', 'x_after_ddl', { type: 'char' });
    });

    const rows = await handle.env({ uid: 1 }).model('x_batch_compute').searchRead([], ['x_base', 'x_doubled', 'x_after_ddl'], { order: 'id asc' });
    expect(rows.map(({ x_base, x_doubled }) => [x_base, x_doubled])).toEqual([[4, 8], [9, 18]]);
    expect(handle.registry.get('x_batch_compute').fields.has('x_after_ddl')).toBe(true);
  }, 60_000);

  it('rolls back metadata and afterInsert side rows together when a later staged operation fails', async () => {
    await handle.driver.query({
      text: `CREATE TABLE batch_side_effect (model_name TEXT NOT NULL)`, params: [],
    });
    const before = handle.registry.models;
    const revisionsBefore = await revisionCount();

    await expect(metadata.batch(async (writer) => {
      await writer.createModel({ name: 'x_batch_rollback' }, async (tx) => {
        const rows = await tx.query<{ name: string }>({ text: `SELECT name FROM nx_model WHERE name = $1`, params: ['x_batch_rollback'] });
        expect(rows).toHaveLength(1);
        await tx.query({ text: `INSERT INTO batch_side_effect (model_name) VALUES ($1)`, params: ['x_batch_rollback'] });
      });
      await writer.addField('x_missing_batch_model', 'x_bad', { type: 'char' });
    })).rejects.toThrow(/Unknown model 'x_missing_batch_model'/);

    expect(handle.registry.models).toBe(before);
    expect(handle.registry.models.has('x_batch_rollback')).toBe(false);
    expect(await handle.driver.query({ text: `SELECT 1 FROM nx_model WHERE name = $1`, params: ['x_batch_rollback'] })).toHaveLength(0);
    expect(await handle.driver.query({ text: `SELECT 1 FROM batch_side_effect`, params: [] })).toHaveLength(0);
    expect(await revisionCount()).toBe(revisionsBefore);
  }, 60_000);

  it('keeps afterInsert rows when the batch commits and rejects writer use after the callback', async () => {
    await handle.driver.query({ text: `CREATE TABLE batch_side_effect (model_name TEXT NOT NULL)`, params: [] });
    let savedWriter: MetadataWriter | undefined;

    await metadata.batch(async (writer) => {
      savedWriter = writer;
      await writer.createModel({ name: 'x_batch_with_side_effect' }, async (tx) => {
        await tx.query({
          text: `INSERT INTO batch_side_effect (model_name) VALUES ($1)`, params: ['x_batch_with_side_effect'],
        });
      });
    });

    expect(await handle.driver.query({ text: `SELECT 1 FROM batch_side_effect WHERE model_name = $1`, params: ['x_batch_with_side_effect'] })).toHaveLength(1);
    await expect(savedWriter!.setModelRecName('x_batch_with_side_effect', null)).rejects.toThrow(/no longer open/);
  }, 60_000);

  it('rejects later operations after a caught failure and rolls the whole batch back', async () => {
    const before = handle.registry.models;
    const revisionsBefore = await revisionCount();

    await expect(metadata.batch(async (writer) => {
      await writer.createModel({ name: 'x_batch_before_failure' });
      await writer.addField('x_missing_batch_model', 'x_bad', { type: 'char' }).catch(() => undefined);
      await expect(writer.createModel({ name: 'x_batch_after_failure' })).rejects.toThrow(/Unknown model 'x_missing_batch_model'/);
    })).rejects.toThrow(/Unknown model 'x_missing_batch_model'/);

    expect(handle.registry.models).toBe(before);
    for (const name of ['x_batch_before_failure', 'x_batch_after_failure']) {
      expect(await handle.driver.query({ text: `SELECT 1 FROM nx_model WHERE name = $1`, params: [name] })).toHaveLength(0);
    }
    expect(await revisionCount()).toBe(revisionsBefore);
  }, 60_000);

  it('waits for operations the callback did not await before committing', async () => {
    await metadata.batch(async (writer) => {
      void writer.createModel({ name: 'x_batch_unawaited' });
      void writer.addField('x_batch_unawaited', 'x_note', { type: 'char' });
    });

    expect(handle.registry.get('x_batch_unawaited').fields.has('x_note')).toBe(true);
    expect(await handle.driver.query({ text: `SELECT 1 FROM nx_model WHERE name = $1`, params: ['x_batch_unawaited'] })).toHaveLength(1);
  }, 60_000);

  it('swaps the registry inside the lock callback, so a failure after the commit leaves the registry current', async () => {
    const lockLost = new Error('Lost the schema lock connection');
    const flaky = new Proxy(handle.driver, {
      get(target, property) {
        if (property === 'withSchemaLock') {
          // like PgDriver.withSchemaLock: the callback (and its commit) completes, then the lock check throws
          return async (fn: () => Promise<unknown>) => { await fn(); throw lockLost; };
        }
        const value = Reflect.get(target, property) as unknown;
        return typeof value === 'function' ? (value as (...args: unknown[]) => unknown).bind(target) : value;
      },
    }) as SqlDriver;
    const store = new MetadataStore(flaky, handle.registry, 'metadata-batch');

    await expect(store.batch(async (writer) => {
      await writer.createModel({ name: 'x_batch_lock_lost', fields: { x_name: { type: 'char' } } });
    })).rejects.toBe(lockLost);

    expect(handle.registry.models.has('x_batch_lock_lost')).toBe(true);
    expect(await handle.driver.query({ text: `SELECT 1 FROM nx_model WHERE name = $1`, params: ['x_batch_lock_lost'] })).toHaveLength(1);
  }, 60_000);
});
