import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  EngineError, ModuleCatalog, PgliteTenantManager, ServerActionService, ValidationError, evaluateEnvExpression,
  isCallableMethod, registerExpressionHelper, type ModuleManifest, type TenantHandle,
} from '../src/index.js';
import { callableMethodOwner, expressionHelperOwner } from '../src/modules/extensions.js';
import { isReferenceModel } from '../src/security/records.js';
import type { EnvImpl } from '../src/orm/env.js';

const double = (x: unknown) => Number(x) * 2;
const countThings = async (env: { model(n: string): { searchCount(d: []): Promise<number> } }) => env.model('mxa.thing').searchCount([]);

const core: ModuleManifest = { name: 'mxcore', version: '1.0.0', depends: [] };
const mxa: ModuleManifest = {
  name: 'mxa', version: '1.0.0', depends: ['mxcore'],
  models: [{
    name: 'mxa.thing', origin: 'module', fields: { name: { type: 'char' } },
    methods: { ping: async () => 'pong' },
  }],
  access: [{ model: 'mxa.thing', group: null, perms: { read: true, write: true, create: true, unlink: true } }],
  expressionHelpers: {
    mxa_double: { pure: true, sync: double },
    mxa_count: { resolve: (env) => countThings(env) },
  },
  callableMethods: [{ model: 'mxa.thing', method: 'ping' }],
};

let manager: PgliteTenantManager;
let without: TenantHandle;
let withA: TenantHandle;

beforeAll(async () => {
  manager = new PgliteTenantManager({ catalog: new ModuleCatalog([core, mxa]) });
  without = await manager.create('mx-without', ['mxcore']);
  withA = await manager.create('mx-with', ['mxa']);
}, 120_000);

afterAll(() => manager.closeAll());

describe('manifest expression helpers', () => {
  it('registers helpers and callable methods tagged with the owning module', () => {
    expect(expressionHelperOwner('mxa_double')).toBe('mxa');
    expect(expressionHelperOwner('mxa_count')).toBe('mxa');
    expect(isCallableMethod('mxa.thing', 'ping')).toBe(true);
    expect(callableMethodOwner('mxa.thing', 'ping')).toBe('mxa');
    // core helpers stay untagged
    expect(expressionHelperOwner('sequence_next')).toBeUndefined();
    expect(expressionHelperOwner('rule_lookup')).toBeUndefined();
  });

  it('runs a module helper where the module is installed', async () => {
    const env = withA.env({ uid: 1 });
    expect(await evaluateEnvExpression(env, 'mxa_double(21)')).toBe(42);
    await env.model('mxa.thing').create([{ name: 'a' }, { name: 'b' }]);
    expect(await evaluateEnvExpression(env, 'mxa_count()')).toBe(2);
  });

  it('fails with a clear error where the owning module is not installed', async () => {
    const env = without.env({ uid: 1 });
    await expect(evaluateEnvExpression(env, 'mxa_double(1)')).rejects.toThrow(ValidationError);
    await expect(evaluateEnvExpression(env, 'mxa_double(1)')).rejects.toThrow("Expression helper 'mxa_double' requires module 'mxa', which is not installed");
    await expect(evaluateEnvExpression(env, 'mxa_count()')).rejects.toThrow(/requires module 'mxa'/);
  });

  it('allows re-registering the same manifest (tests build many catalogs)', () => {
    expect(() => new ModuleCatalog([core, mxa])).not.toThrow();
  });

  it('rejects duplicate helper names', () => {
    const other = (name: string, helpers: ModuleManifest['expressionHelpers']): ModuleManifest => ({
      name, version: '1.0.0', depends: [], models: [{ name: `${name}.m`, origin: 'module', fields: {} }], expressionHelpers: helpers,
    });
    // same name from two modules of one catalog
    expect(() => new ModuleCatalog([other('mxb', { mxb_x: { sync: () => 1 } }), other('mxc', { mxb_x: { sync: () => 2 } })]))
      .toThrow(/declared by modules 'mxb' and 'mxc'/);
    // name already owned by another module (process-wide)
    expect(() => new ModuleCatalog([other('mxd', { mxa_double: { pure: true, sync: double } })]))
      .toThrow(/already registered by module 'mxa'/);
    // same owner, different implementation
    expect(() => new ModuleCatalog([core, { ...mxa, expressionHelpers: { mxa_double: { pure: true, sync: (x) => x } } }]))
      .toThrow(EngineError);
    // core / built-in names
    expect(() => new ModuleCatalog([other('mxe', { sequence_next: { resolve: () => 1 } })])).toThrow(/defined by the engine/);
    expect(() => new ModuleCatalog([other('mxf', { round: { sync: () => 1 } })])).toThrow(/defined by the engine/);
    // a module helper name cannot be taken over by an untagged registration
    expect(() => registerExpressionHelper('mxa_double', { pure: true, sync: double })).toThrow(/module 'mxa'/);
    // invalid names and defs
    expect(() => new ModuleCatalog([other('mxg', { 'Bad-Name': { sync: () => 1 } })])).toThrow(/invalid expression helper name/);
    expect(() => new ModuleCatalog([other('mxh', { mxh_x: { sync: () => 1, resolve: () => 1 } })])).toThrow(/exactly one/);
    // a module without models must say which models gate its helper
    expect(() => new ModuleCatalog([{ name: 'mxi', version: '1.0.0', depends: [], expressionHelpers: { mxi_x: { sync: () => 1 } } }]))
      .toThrow(/needs 'requires'/);
    // nothing of a rejected catalog is registered
    expect(expressionHelperOwner('mxh_x')).toBeUndefined();
  });

  it('rejects duplicate callable methods across modules', () => {
    const claim = (name: string): ModuleManifest => ({
      name, version: '1.0.0', depends: [], models: [{ name: `${name}.m`, origin: 'module', fields: {} }],
      callableMethods: [{ model: 'mxa.thing', method: 'ping' }],
    });
    expect(() => new ModuleCatalog([claim('mxj')])).toThrow(/already registered by module 'mxa'/);
    expect(() => new ModuleCatalog([claim('mxk'), { ...claim('mxl') }])).toThrow(/declared by modules/);
  });
});

describe('manifest callable methods', () => {
  it('runs where the module is installed and fails clearly where it is not', async () => {
    const env = withA.env({ uid: 1 });
    const actions = new ServerActionService(env);
    await actions.define({ key: 'mx.ping', model: 'mxa.thing', type: 'call_method', method: 'ping' });
    await expect(new ServerActionService(without.env({ uid: 1 }))
      .define({ key: 'mx.ping', model: 'mxa.thing', type: 'call_method', method: 'ping' }))
      .rejects.toThrow("Method 'mxa.thing.ping' requires module 'mxa', which is not installed");
  });
});

describe('referenceData flag', () => {
  const fakeEnv = (defs: Record<string, boolean | undefined>) => ({
    registry: { models: new Map(Object.entries(defs).map(([name, referenceData]) => [name, { def: { name, referenceData } }])) },
  }) as unknown as EnvImpl;

  it('marks flagged models as reference data, regardless of their name', () => {
    const env = fakeEnv({ 'mx.unit': true, 'uom.uom': undefined, 'mx.plain': false });
    expect(isReferenceModel(env, 'mx.unit')).toBe(true);
    expect(isReferenceModel(env, 'uom.uom')).toBe(false);
    expect(isReferenceModel(env, 'mx.plain')).toBe(false);
    expect(isReferenceModel(env, 'mx.missing')).toBe(false);
  });

  it('keeps the core reference models', () => {
    const env = fakeEnv({});
    for (const model of ['res.lang', 'res.currency', 'res.currency.rate', 'res.country', 'res.country.state', 'mail.message.subtype', 'decimal.precision']) {
      expect(isReferenceModel(env, model)).toBe(true);
    }
  });
});
