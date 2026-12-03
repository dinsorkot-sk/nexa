import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  AccessError, PgliteTenantManager, ServerActionService, UserError,
  ensureSecurityTables, securityModels, writeModuleSecurity,
  type Env, type ModelDef, type TenantHandle,
} from '../src/index.js';
import { configAccess, configModels, configRules } from '../src/base/config-models.js';

const all = { read: true, write: true, create: true, unlink: true };
const models: ModelDef[] = [
  ...securityModels,
  ...configModels,
  { name: 'actedge.item', origin: 'module', fields: {
    name: { type: 'char' }, owner_id: { type: 'many2one', comodel: 'res.users' }, value: { type: 'integer', default: 0 },
  } },
];

let manager: PgliteTenantManager;
let tenant: TenantHandle;
let admin: Env;
let alice: Env;
let aliceUid = 0;
let bobId = 0;

beforeAll(async () => {
  manager = new PgliteTenantManager({ models: async () => models });
  tenant = await manager.open('actions-bridge-edge');
  await ensureSecurityTables(tenant.driver);
  admin = tenant.env({ uid: 1 });
  const [company] = (await admin.model('res.company').create({ name: 'Actions' })).ids;
  const [group] = (await admin.model('res.groups').create({ name: 'Users', code: 'base.group_user' })).ids;
  [aliceUid] = (await admin.model('res.users').create({ name: 'Alice', login: 'edge-alice', company_id: company, group_ids: [group] })).ids;
  [bobId] = (await admin.model('res.users').create({ name: 'Bob', login: 'edge-bob', company_id: company, group_ids: [group] })).ids;
  await writeModuleSecurity(tenant.driver, 'base', [
    ...configAccess,
    { model: 'actedge.item', group: 'base.group_user', perms: all },
  ], [
    ...configRules,
    { name: 'actedge_owner', model: 'actedge.item', groups: [], perms: all, domain: "[['owner_id', '=', user.id]]" },
  ]);
  alice = tenant.env({ uid: aliceUid });
}, 60_000);

afterAll(() => manager.closeAll());

async function createItem(name: string, ownerId = aliceUid): Promise<number> {
  return (await admin.model('actedge.item').create({ name, owner_id: ownerId })).ids[0]!;
}

describe('server action bridge edge behavior', () => {
  it('unlinks records through the caller and preserves record-rule denial', async () => {
    const actions = new ServerActionService(admin);
    await actions.define({ key: 'edge.unlink', model: 'actedge.item', type: 'script', code: 'env.model("actedge.item").unlink(records.ids)' });
    const own = await createItem('owned', 2);
    const foreign = await createItem('foreign', bobId);

    await expect(new ServerActionService(alice).run('edge.unlink', { model: 'actedge.item', ids: [own] })).resolves.toBe(true);
    expect(await admin.model('actedge.item').searchCount([['id', '=', own]])).toBe(0);
    await expect(new ServerActionService(alice).run('edge.unlink', { model: 'actedge.item', ids: [foreign] })).rejects.toBeInstanceOf(AccessError);
    expect(await admin.model('actedge.item').searchCount([['id', '=', foreign]])).toBe(1);
  });

  it('redacts host failures from action results and logs the original through the default handler', async () => {
    const actions = new ServerActionService(admin);
    await actions.define({ key: 'edge.host_failure', model: 'actedge.item', type: 'script',
      code: "env.model('actedge.item').search([['value', '=', 'private-db-detail']])" });
    const item = await createItem('host-error', 2);
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const error = await new ServerActionService(alice).run('edge.host_failure', { model: 'actedge.item', ids: [item] }).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(UserError);
      expect((error as Error).message).toBe("Server action 'edge.host_failure' failed");
      expect((error as Error).message).not.toContain('private-db-detail');
      expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('edge.host_failure'), expect.anything());
    } finally {
      errorSpy.mockRestore();
    }
  });

  it('enforces row quota before a bridge call and midway through sequential bridge writes', async () => {
    const actions = new ServerActionService(admin);
    await actions.define({ key: 'edge.consume_quota', model: 'actedge.item', type: 'update_record', values: { value: 'value + 1' } });
    await actions.define({ key: 'edge.after_quota', type: 'script', code: "env.model('actedge.item').create({ name: 'unreachable', owner_id: " + aliceUid + ' })' });
    await actions.define({ key: 'edge.quota_before_bridge', model: 'actedge.item', type: 'multi', children: ['edge.consume_quota', 'edge.after_quota'] });
    await actions.define({ key: 'edge.write_quota', type: 'script', code: `
      env.model('actedge.item').create({ name: 'first', owner_id: ${aliceUid} });
      env.model('actedge.item').create({ name: 'second', owner_id: ${aliceUid} });
    ` });
    const first = await createItem('quota-a');
    const limited = new ServerActionService(alice, { maxRows: 1 });
    await expect(limited.run('edge.quota_before_bridge', { model: 'actedge.item', ids: [first!] })).rejects.toThrow(/row quota/);
    await expect(limited.run('edge.write_quota')).rejects.toThrow(/row quota/);
    expect((await admin.model('actedge.item').browse(first!).read(['value']))[0]!.value).toBe(0);
    expect(await admin.model('actedge.item').searchCount([['name', 'in', ['first', 'second']]])).toBe(0);
  });

  it('blocks referenced action deletion, then removes definitions after references are removed', async () => {
    const Action = admin.model('ir.actions.server');
    const [child] = (await Action.create({ key: 'edge.child', type: 'script', code: '1' })).ids;
    const [parent] = (await Action.create({ key: 'edge.parent', type: 'multi', child_keys: 'edge.child' })).ids;
    await expect(Action.browse(child!).unlink()).rejects.toThrow(/still used by server action edge.parent/);
    expect(await new ServerActionService(admin).resolve('edge.child')).not.toBeNull();

    await Action.browse(parent!).unlink();
    await Action.browse(child!).unlink();
    expect(await new ServerActionService(admin).resolve('edge.child')).toBeNull();
    await expect(new ServerActionService(admin).run('edge.child')).rejects.toThrow(/Unknown server action/);
  });

  it('does not expose script-raised Engine errors as host failures', async () => {
    const actions = new ServerActionService(admin);
    await actions.define({ key: 'edge.guard_denial', type: 'script', code: "raise('intentional guard denial')" });
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      await expect(actions.run('edge.guard_denial')).rejects.toThrow('intentional guard denial');
      expect(errorSpy).not.toHaveBeenCalled();
    } finally {
      errorSpy.mockRestore();
    }
  });
});
