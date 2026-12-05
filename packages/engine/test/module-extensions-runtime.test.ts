import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  AccessError, ModuleCatalog, PgliteTenantManager, ServerActionService, ValidationError, evaluateEnvExpression,
  type Env, type ModuleManifest, type TenantHandle,
} from '../src/index.js';
import { baseModule } from '../src/base/manifest.js';

type Counting = { model(n: string): { searchCount(d: []): Promise<number>; create(v: object): Promise<unknown> } };
const countThings = (env: Counting) => env.model('mxq.thing').searchCount([]);

const mxq: ModuleManifest = {
  name: 'mxq', version: '1.0.0', depends: ['base'],
  models: [
    { name: 'mxq.thing', origin: 'module', fields: { name: { type: 'char' } }, methods: { ping: async () => 'pong' } },
    { name: 'mxq.secret', origin: 'module', fields: { name: { type: 'char' } } },
  ],
  access: [
    { model: 'mxq.thing', group: null, perms: { read: true, write: true, create: true, unlink: true } },
    { model: 'mxq.secret', group: 'base.group_system', perms: { read: true, write: true, create: true, unlink: true } },
  ],
  expressionHelpers: {
    mxq_count: { resolve: (env) => countThings(env as unknown as Counting) },
    mxq_secret_count: { resolve: async (env) => env.model('mxq.secret').searchCount([]) },
    mxq_bump: { resolve: async (env) => { await env.model('mxq.thing').create({ name: 'bumped' }); return 1; }, sideEffects: true },
  },
  callableMethods: [{ model: 'mxq.thing', method: 'ping' }],
};

let manager: PgliteTenantManager;
let withQ: TenantHandle;
let without: TenantHandle;
let plainUid: number;

beforeAll(async () => {
  manager = new PgliteTenantManager({ catalog: new ModuleCatalog([baseModule, mxq]) });
  without = await manager.create('mxq-without', ['base']);
  withQ = await manager.create('mxq-with', ['mxq']);
  const root = withQ.env({ uid: 1 });
  const [company] = (await root.model('res.company').create({ name: 'C' })).ids;
  [plainUid] = (await root.model('res.users').create({ name: 'Plain', login: 'plain', company_id: company, group_ids: [] })).ids as [number];
  await root.model('mxq.thing').create({ name: 'seed' });
  await root.model('mxq.secret').create({ name: 's1' });
}, 120_000);

afterAll(() => manager.closeAll());

describe('call_method at run time', () => {
  it('fails when the owning module is not installed in the tenant, even for a stored action', async () => {
    const su = withQ.env({ uid: 1 });
    await new ServerActionService(su).define({ key: 'mxq.ping', model: 'mxq.thing', type: 'call_method', method: 'ping' });
    expect(await new ServerActionService(su).run('mxq.ping', { model: 'mxq.thing', ids: [] })).toBe('pong');

    // carry the stored definition into a tenant where the module is absent (a module uninstalled after the action was defined)
    const rows = await withQ.driver.query<{ key: string; name: string | null; model: string; type: string; definition: unknown }>({
      text: 'SELECT key,name,model,type,definition FROM nx_server_action WHERE key=$1', params: ['mxq.ping'],
    });
    expect(rows).toHaveLength(1);
    await without.driver.query({
      text: `CREATE TABLE IF NOT EXISTS nx_server_action(key text PRIMARY KEY, name text, model text, type text NOT NULL, definition jsonb NOT NULL DEFAULT '{}'::jsonb)`, params: [],
    });
    const r = rows[0]!;
    await without.driver.query({
      text: 'INSERT INTO nx_server_action(key,name,model,type,definition) VALUES($1,$2,$3,$4,$5::jsonb) ON CONFLICT(key) DO NOTHING',
      params: [r.key, r.name, r.model, r.type, JSON.stringify(r.definition)],
    });
    await expect(new ServerActionService(without.env({ uid: 1 })).run('mxq.ping', { model: 'mxq.thing', ids: [] }))
      .rejects.toThrow(/Unknown model 'mxq\.thing'|requires module 'mxq', which is not installed/);
  });
});

describe('module helpers for non-superusers and read-only evaluation', () => {
  const plain = (): Env => withQ.env({ uid: plainUid });

  it('runs under the caller rights: allowed model works, restricted model is refused', async () => {
    expect(await evaluateEnvExpression(plain(), 'mxq_count()')).toBe(1);
    await expect(evaluateEnvExpression(plain(), 'mxq_secret_count()')).rejects.toThrow(AccessError);
    expect(await evaluateEnvExpression(withQ.env({ uid: 1 }), 'mxq_secret_count()')).toBe(1);
  });

  it('keeps the installed-module gate for a non-superuser and for read-only evaluation', async () => {
    const root = without.env({ uid: 1 });
    const [company] = (await root.model('res.company').create({ name: 'C2' })).ids;
    const uid = (await root.model('res.users').create({ name: 'P2', login: 'p2', company_id: company, group_ids: [] })).ids[0] as number;
    await expect(evaluateEnvExpression(without.env({ uid }), 'mxq_count()')).rejects.toThrow(ValidationError);
    await expect(evaluateEnvExpression(without.env({ uid }), 'mxq_count()', {}, { readOnly: true })).rejects.toThrow(/requires module 'mxq'/);
  });

  it('refuses a side-effect helper in read-only evaluation and runs it otherwise', async () => {
    const env = withQ.env({ uid: 1 });
    const before = await countThings(env as unknown as Counting);
    await expect(evaluateEnvExpression(env, 'mxq_bump()', {}, { readOnly: true })).rejects.toThrow(/changes data and cannot be used here/);
    expect(await countThings(env as unknown as Counting)).toBe(before);
    expect(await evaluateEnvExpression(env, 'mxq_bump()')).toBe(1);
    expect(await countThings(env as unknown as Counting)).toBe(before + 1);
  });

  it('read-only evaluation still runs a side-effect-free module helper', async () => {
    expect(await evaluateEnvExpression(plain(), 'mxq_count()', {}, { readOnly: true })).toBeGreaterThanOrEqual(1);
  });
});
