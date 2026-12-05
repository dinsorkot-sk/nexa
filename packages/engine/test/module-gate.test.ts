/**
 * Review fixes of the module extension gate (T3): helpers and callable methods run only where their
 * owning module is installed (M1, also for extend-only modules whose `requires` models exist
 * everywhere), catalog registration is atomic (L1), and a module helper always has an owner (L2).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  EngineError, ModuleCatalog, ModuleService, PgliteTenantManager, ServerActionService, ValidationError, evaluateEnvExpression,
  expressionHelperOwner, isCallableMethod, registerModuleExpressionHelper, type ModuleManifest, type TenantHandle,
} from '../src/index.js';
import { callableMethodOwner } from '../src/modules/extensions.js';

const hello = () => 'hello';
let hookResult: unknown;

const mgbase: ModuleManifest = {
  name: 'mgbase', version: '1.0.0', depends: [],
  models: [{ name: 'mg.thing', origin: 'module', fields: { name: { type: 'char' } } }],
  access: [{ model: 'mg.thing', group: null, perms: { read: true, write: true, create: true, unlink: true } }],
};
// extends only: its helper's `requires` model (and the method's model) exist wherever mgbase is installed
const mgext: ModuleManifest = {
  name: 'mgext', version: '1.0.0', depends: ['mgbase'],
  models: [{ name: 'mg.thing', extends: ['mg.thing'], origin: 'module', fields: { flag: { type: 'boolean' } }, methods: { mark: async () => 'marked' } }],
  expressionHelpers: { mgext_hello: { pure: true, sync: hello, requires: ['mg.thing'] } },
  callableMethods: [{ model: 'mg.thing', method: 'mark' }],
  hooks: {
    // during its own install the module counts as installed
    postInit: async (env) => { hookResult = await evaluateEnvExpression(env, 'mgext_hello()'); },
  },
};

let manager: PgliteTenantManager;
let baseOnly: TenantHandle;
let withExt: TenantHandle;

beforeAll(async () => {
  manager = new PgliteTenantManager({ catalog: new ModuleCatalog([mgbase, mgext]) });
  baseOnly = await manager.create('mg-base', ['mgbase']);
  withExt = await manager.create('mg-ext', ['mgext']);
}, 120_000);

afterAll(() => manager.closeAll());

describe('installed-module gate (M1)', () => {
  it('exposes the installed catalog modules on the registry', () => {
    expect([...baseOnly.registry.modules!].sort()).toEqual(['mgbase']);
    expect([...withExt.registry.modules!].sort()).toEqual(['mgbase', 'mgext']);
  });

  it('refuses an extend-only module helper where the module is not installed, although its required model exists', async () => {
    expect(baseOnly.registry.models.has('mg.thing')).toBe(true);
    await expect(evaluateEnvExpression(baseOnly.env({ uid: 1 }), 'mgext_hello()')).rejects.toThrow(ValidationError);
    await expect(evaluateEnvExpression(baseOnly.env({ uid: 1 }), 'mgext_hello()'))
      .rejects.toThrow("Expression helper 'mgext_hello' requires module 'mgext', which is not installed");
    expect(await evaluateEnvExpression(withExt.env({ uid: 1 }), 'mgext_hello()')).toBe('hello');
  });

  it('runs the helper inside the install transaction of its own module', () => {
    expect(hookResult).toBe('hello');
  });

  it('refuses a module callable method on another module\'s model where its owner is not installed', async () => {
    expect(callableMethodOwner('mg.thing', 'mark')).toBe('mgext');
    await expect(new ServerActionService(baseOnly.env({ uid: 1 }))
      .define({ key: 'mg.mark', model: 'mg.thing', type: 'call_method', method: 'mark' }))
      .rejects.toThrow("Method 'mg.thing.mark' requires module 'mgext', which is not installed");
    await new ServerActionService(withExt.env({ uid: 1 })).define({ key: 'mg.mark', model: 'mg.thing', type: 'call_method', method: 'mark' });
  });

  it('stops offering the helper after the module is uninstalled', async () => {
    const tenant = await manager.create('mg-uninstall', ['mgext']);
    expect(await evaluateEnvExpression(tenant.env({ uid: 1 }), 'mgext_hello()')).toBe('hello');
    await ModuleService.for(tenant).uninstall(['mgext'], { allowDestructive: true });
    expect(tenant.registry.modules!.has('mgext')).toBe(false);
    await expect(evaluateEnvExpression(tenant.env({ uid: 1 }), 'mgext_hello()')).rejects.toThrow(/requires module 'mgext'/);
  });
});

describe('atomic catalog registration (L1)', () => {
  const mod = (name: string, over: Partial<ModuleManifest>): ModuleManifest => ({
    name, version: '1.0.0', depends: [], models: [{ name: `${name}.m`, origin: 'module', fields: {} }], ...over,
  });

  it('registers nothing when a later helper is invalid', () => {
    expect(() => new ModuleCatalog([mod('mgl_a', {
      expressionHelpers: { mgl_ok: { sync: () => 1 }, mgl_bad: { pure: true, resolve: async () => 1 } },
    })])).toThrow(EngineError);
    expect(expressionHelperOwner('mgl_ok')).toBeUndefined();
    expect(expressionHelperOwner('mgl_bad')).toBeUndefined();
  });

  it('registers nothing when a helper redefines another module helper or a reserved name', () => {
    expect(() => new ModuleCatalog([mod('mgl_b', { expressionHelpers: { mgl_first: { sync: () => 1 }, mgext_hello: { pure: true, sync: () => 'x' } } })]))
      .toThrow(/already registered by module 'mgext'/);
    expect(expressionHelperOwner('mgl_first')).toBeUndefined();
    expect(() => new ModuleCatalog([mod('mgl_c', { expressionHelpers: { mgl_second: { sync: () => 1 }, record: { sync: () => 1 } } })]))
      .toThrow(/invalid expression helper name 'record'/);
    expect(expressionHelperOwner('mgl_second')).toBeUndefined();
  });

  it('registers no helper when a callable method is taken by another module', () => {
    expect(() => new ModuleCatalog([mod('mgl_d', {
      expressionHelpers: { mgl_third: { sync: () => 1 } }, callableMethods: [{ model: 'mg.thing', method: 'mark' }],
    })])).toThrow(/already registered by module 'mgext'/);
    expect(expressionHelperOwner('mgl_third')).toBeUndefined();
    expect(callableMethodOwner('mg.thing', 'mark')).toBe('mgext');
  });
});

describe('owner of directly registered module helpers (L2)', () => {
  it('requires a valid owning module', () => {
    expect(() => registerModuleExpressionHelper('', 'mgl_no_owner', { sync: () => 1 })).toThrow(/Invalid owning module/);
    expect(() => registerModuleExpressionHelper('Bad-Owner', 'mgl_no_owner', { sync: () => 1 })).toThrow(/Invalid owning module/);
    expect(expressionHelperOwner('mgl_no_owner')).toBeUndefined();
  });

  it('gates a helper registered without requires by its owner alone', async () => {
    registerModuleExpressionHelper('mgnotinstalled', 'mgl_owned', { sync: () => 7 });
    expect(expressionHelperOwner('mgl_owned')).toBe('mgnotinstalled');
    await expect(evaluateEnvExpression(withExt.env({ uid: 1 }), 'mgl_owned()')).rejects.toThrow(/requires module 'mgnotinstalled'/);
    expect(isCallableMethod('mg.thing', 'nope')).toBe(false);
  });
});
