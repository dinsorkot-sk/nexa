import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  ButtonService, PgliteTenantManager, ServerActionService, UserError, ValidationError,
  registerCallableMethod, isCallableMethod, type ModelDef, type TenantHandle,
} from '../src/index.js';

const models: ModelDef[] = [{
  name: 'actcov.item', origin: 'module', fields: {
    name: { type: 'char' }, value: { type: 'integer', default: 0 },
  },
  methods: {
    addValue: async (records, amount: number) => {
      const row = (await records.read(['value']))[0]!;
      await records.write({ value: Number(row.value) + amount });
      return Number(row.value) + amount;
    },
  },
}];

let manager: PgliteTenantManager;
let tenant: TenantHandle;
const root = () => tenant.env({ uid: 1 });

beforeAll(async () => {
  manager = new PgliteTenantManager({ models: async () => models });
  tenant = await manager.open('actions-coverage');
  registerCallableMethod('actcov.item', 'addValue');
}, 60_000);

afterAll(() => manager.closeAll());

async function createItem(name: string, value = 0): Promise<number> {
  return (await root().model('actcov.item').create({ name, value })).ids[0]!;
}

describe('server action public edge paths', () => {
  it('validates definitions, resolves stored actions, and dispatches update/create/multi', async () => {
    const actions = new ServerActionService(root());
    await expect(actions.define({ key: '', type: 'script', code: '1' })).rejects.toThrow(ValidationError);
    await expect(actions.define({ key: 'actcov.unknown', model: 'missing.model', type: 'script', code: '1' })).rejects.toThrow(/Unknown model/);
    await expect(actions.define({ key: 'actcov.bad', type: 'multi', children: [] })).rejects.toThrow(/1 to 50/);
    await expect(actions.define({ key: 'actcov.self', type: 'multi', children: ['actcov.self'] })).rejects.toThrow(/cannot contain itself/);
    await expect(actions.define({ key: 'actcov.bad_expr', model: 'actcov.item', type: 'update_record', values: { value: '1 +' } })).rejects.toThrow(ValidationError);
    await expect(actions.define({ key: 'actcov.bad_script', type: 'script', code: '  ' })).rejects.toThrow(ValidationError);

    await actions.define({ key: 'actcov.set', model: 'actcov.item', type: 'update_record', values: { value: 'value + 2' } });
    await actions.define({ key: 'actcov.make', model: 'actcov.item', type: 'create_record', values: { name: "'child'", value: 'value' } });
    await actions.define({ key: 'actcov.chain', model: 'actcov.item', type: 'multi', children: ['actcov.set', 'actcov.make'] });
    const [id] = await Promise.all([createItem('parent', 3)]);
    expect(isCallableMethod('actcov.item', 'addValue')).toBe(true);
    expect(await actions.resolve('actcov.set')).toMatchObject({ key: 'actcov.set', type: 'update_record', values: { value: 'value + 2' } });
    expect(await actions.resolve('actcov.missing')).toBeNull();
    expect(await actions.run('actcov.chain', { model: 'actcov.item', ids: [id] })).toEqual([expect.any(Number)]);
    expect((await root().model('actcov.item').browse(id).read(['value']))[0]!.value).toBe(5);
    await expect(actions.run('actcov.set', { model: 'other.model', ids: [id] })).rejects.toThrow(/applies to .* not/);
    await expect(actions.run('actcov.missing')).rejects.toThrow(/Unknown server action/);
    await expect(actions.run('actcov.set', { model: 'actcov.item', ids: [0] })).rejects.toThrow(/positive integers/);
  });

  it('runs script bridge calls, preserves Engine errors, enforces quotas, and rolls back failed scripts', async () => {
    const actions = new ServerActionService(root());
    await actions.define({ key: 'actcov.bridge', model: 'actcov.item', type: 'script', code: `
      env.model('actcov.item').write(records.ids, { value: 7 });
      const rows = env.model('actcov.item').search([], { fields: ['id', 'value'], order: 'id desc', limit: 1 });
      log('read ' + rows.length);
      rows[0].value;
    ` });
    const scripted = await createItem('scripted', 2);
    expect(await actions.run('actcov.bridge', { model: 'actcov.item', ids: [scripted] })).toBe(7);
    expect((await root().model('actcov.item').browse(scripted).read(['value']))[0]!.value).toBe(7);

    await actions.define({ key: 'actcov.raise', type: 'script', code: "raise('expected')" });
    await expect(actions.run('actcov.raise')).rejects.toBeInstanceOf(UserError);
    await actions.define({ key: 'actcov.fail', model: 'actcov.item', type: 'script', code: `
      env.model('actcov.item').write(records.ids, { value: 99 });
      raise('abort');
    ` });
    await expect(actions.run('actcov.fail', { model: 'actcov.item', ids: [scripted] })).rejects.toThrow('abort');
    expect((await root().model('actcov.item').browse(scripted).read(['value']))[0]!.value).toBe(7);

    const second = await createItem('second');
    await expect(new ServerActionService(root(), { maxRows: 1 }).run('actcov.bridge', { model: 'actcov.item', ids: [scripted, second] })).rejects.toThrow(/row quota/);
    await expect(new ServerActionService(root(), { maxRows: 0 }).run('actcov.bridge')).rejects.toThrow(/positive integer/);
  });

  it('calls an allowlisted model method and applies button validation and guards', async () => {
    const actions = new ServerActionService(root());
    await actions.define({ key: 'actcov.call', model: 'actcov.item', type: 'call_method', method: 'addValue', args: ['3'] });
    const item = await createItem('call', 4);
    expect(await actions.run('actcov.call', { model: 'actcov.item', ids: [item] })).toBe(7);
    await expect(actions.define({ key: 'actcov.denied', model: 'actcov.item', type: 'call_method', method: 'unlink' })).rejects.toThrow(/not callable/);

    const buttons = new ButtonService(root());
    await expect(buttons.define({ model: 'actcov.item', action: 'actcov.absent' })).rejects.toThrow(/Unknown server action/);
    await expect(buttons.execute('actcov.item', [item], {})).rejects.toThrow(/exactly one/);
    await expect(buttons.execute('actcov.item', [], { method: 'addValue' })).rejects.toThrow(/at least one/);
    await buttons.define({ model: 'actcov.item', action: 'actcov.call', guard: 'value < 10' });
    expect(await buttons.execute('actcov.item', [item], { action: 'actcov.call' })).toBe(10);
    await expect(buttons.execute('actcov.item', [item], { action: 'actcov.call' })).rejects.toThrow(/not allowed/);
  });
});
