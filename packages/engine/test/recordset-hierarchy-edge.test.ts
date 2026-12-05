import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  MissingRecordError, ModuleCatalog, PgliteTenantManager, ValidationError, baseModule,
  type Env, type ModuleManifest, type TenantHandle,
} from '../src/index.js';

const permissions = { read: true, write: true, create: true, unlink: true };
const hierarchyModule: ModuleManifest = {
  name: 'hierarchy_coverage', version: '1.0.0', depends: ['base'],
  models: [{
    name: 'cov.node', origin: 'module', recName: 'name',
    fields: {
      name: { type: 'char', required: true },
      parent_id: { type: 'many2one', comodel: 'cov.node', ondelete: 'set null' },
      parent_path: { type: 'char', index: true },
    },
  }],
  access: [{ model: 'cov.node', group: 'base.group_user', perms: permissions }],
};

let manager: PgliteTenantManager;
let tenant: TenantHandle;
let env: Env;

beforeAll(async () => {
  manager = new PgliteTenantManager({ catalog: new ModuleCatalog([baseModule, hierarchyModule]) });
  tenant = await manager.create('recordset-hierarchy-edge', ['hierarchy_coverage']);
  env = tenant.env({ uid: 1 });
}, 120_000);

afterAll(async () => manager?.closeAll());

async function paths(ids: number[]): Promise<string[]> {
  const rows = await tenant.driver.query<{ id: number; parent_path: string }>({
    text: 'SELECT id, parent_path FROM cov_node WHERE id = ANY($1) ORDER BY id', params: [ids],
  });
  return rows.map((row) => row.parent_path);
}

describe('hierarchy parent path updates through Recordset', () => {
  it('rebuilds legacy null paths after a public parent change and rejects missing parents', async () => {
    const nodes = env.model('cov.node');
    const [rootId] = (await nodes.create({ name: 'Root' })).ids;
    const [oldParentId] = (await nodes.create({ name: 'Old parent', parent_id: rootId })).ids;
    const [newParentId] = (await nodes.create({ name: 'New parent' })).ids;
    const [childId] = (await nodes.create({ name: 'Child', parent_id: oldParentId })).ids;
    const [leafId] = (await nodes.create({ name: 'Leaf', parent_id: childId })).ids;

    await expect(nodes.browse(childId!).write({ parent_id: 999_999 })).rejects.toThrow(MissingRecordError);
    expect(await paths([rootId!, oldParentId!, newParentId!, childId!, leafId!])).toEqual([
      `${rootId}/`, `${rootId}/${oldParentId}/`, `${newParentId}/`, `${rootId}/${oldParentId}/${childId}/`,
      `${rootId}/${oldParentId}/${childId}/${leafId}/`,
    ]);

    // Simulate rows created before parent_path was introduced; the public write takes the fallback rebuild path.
    await tenant.driver.query({ text: 'UPDATE cov_node SET parent_path = NULL WHERE id = $1', params: [newParentId] });
    await nodes.browse(childId!).write({ parent_id: newParentId });

    expect(await paths([rootId!, oldParentId!, newParentId!, childId!, leafId!])).toEqual([
      `${rootId}/`, `${rootId}/${oldParentId}/`, `${newParentId}/`, `${newParentId}/${childId}/`,
      `${newParentId}/${childId}/${leafId}/`,
    ]);
    expect((await nodes.browse(leafId!).read(['name', 'parent_id']))[0]).toMatchObject({ name: 'Leaf', parent_id: childId });
  }, 60_000);

  it('updates only the moved subtree and leaves a no-op parent assignment stable', async () => {
    const nodes = env.model('cov.node');
    const [leftId] = (await nodes.create({ name: 'Left' })).ids;
    const [rightId] = (await nodes.create({ name: 'Right' })).ids;
    const [branchId] = (await nodes.create({ name: 'Branch', parent_id: leftId })).ids;
    const [leafId] = (await nodes.create({ name: 'Leaf', parent_id: branchId })).ids;
    const [unrelatedId] = (await nodes.create({ name: 'Unrelated', parent_id: rightId })).ids;
    const before = await paths([leftId!, rightId!, branchId!, leafId!, unrelatedId!]);

    await nodes.browse(branchId!).write({ parent_id: rightId });
    const moved = await paths([leftId!, rightId!, branchId!, leafId!, unrelatedId!]);
    expect(moved).toEqual([
      `${leftId}/`, `${rightId}/`, `${rightId}/${branchId}/`, `${rightId}/${branchId}/${leafId}/`, `${rightId}/${unrelatedId}/`,
    ]);
    expect(moved[4]).toBe(before[4]);

    await nodes.browse(branchId!).write({ parent_id: rightId });
    expect(await paths([leftId!, rightId!, branchId!, leafId!, unrelatedId!])).toEqual(moved);
    await expect(nodes.browse(rightId!).write({ parent_id: leafId })).rejects.toThrow(ValidationError);
  }, 60_000);
});
