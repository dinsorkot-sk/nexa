import { EngineError, type ModuleExpressionHelper, type Registry } from '../contracts/index.js';
import { HELPER_NAME_RE, isHelperName, reserveHelperName } from '../expr/names.js';

/**
 * Registries of module-owned extensions (NX-Expr helpers, `call_method` allowlist entries),
 * filled by ModuleCatalog and tagged with the owning module. This file imports no ORM or service
 * code, so the catalog can load first without an import cycle; orm/expr-helpers.ts and
 * services/actions.ts read these registries for the installed-module gate ({@link moduleAvailable}).
 */

const MODULE_NAME = /^[a-z][a-z0-9_]*$/;
/** Names reserveHelperName refuses although they match HELPER_NAME_RE (kept in step with expr/names.ts). */
const RESERVED_HELPER_NAMES = new Set(['record', 'prototype', 'constructor']);

function checkOwner(owner: string): void {
  if (typeof owner !== 'string' || !MODULE_NAME.test(owner)) throw new EngineError(`Invalid owning module '${String(owner)}'`);
}

/**
 * The installed-module gate shared by module helpers and callable methods: the owning module must be
 * installed in the registry's tenant (`registry.modules`), and every `requires` model must exist.
 * A registry that does not know its installed modules fails closed.
 */
export function moduleAvailable(registry: Registry, owner: string, requires: readonly string[]): boolean {
  return registry.modules?.has(owner) === true && requires.every((model) => registry.models.has(model));
}

/** A helper definition without the catalog-only `requires`. */
export type ModuleHelperDef = Omit<ModuleExpressionHelper, 'requires'>;

/** Exactly one of sync / resolve; pure only when sync; side effects only when async and impure. */
export function checkHelperDef(name: string, def: ModuleHelperDef): void {
  if (!def || (typeof def.sync === 'function') === (typeof def.resolve === 'function')) {
    throw new TypeError(`Expression helper '${name}' needs exactly one of sync or resolve`);
  }
  if (def.pure && def.resolve) throw new TypeError(`Async expression helper '${name}' cannot be pure`);
  if (def.sideEffects && (def.pure || !def.resolve)) throw new TypeError(`Expression helper '${name}' with side effects must be async and impure`);
}

interface ModuleHelperEntry { owner: string; requires: readonly string[]; def: ModuleHelperDef }

const moduleHelpers = new Map<string, ModuleHelperEntry>();

const sameEntry = (a: ModuleHelperEntry, b: ModuleHelperEntry): boolean =>
  a.owner === b.owner && a.def.sync === b.def.sync && a.def.resolve === b.def.resolve
  && !!a.def.pure === !!b.def.pure && !!a.def.sideEffects === !!b.def.sideEffects && a.requires.join(',') === b.requires.join(',');

function helperEntry(owner: string, def: ModuleHelperDef, requires: readonly string[]): ModuleHelperEntry {
  return { owner, requires: [...requires], def: { pure: def.pure, sync: def.sync, resolve: def.resolve, sideEffects: def.sideEffects } };
}

/**
 * Validate a module helper without registering it: owner, name, definition, `requires`, and that the
 * name is free (or already holds this identical helper). Returns true when it is already registered.
 * Throws EngineError; registerModuleExpressionHelper cannot fail after this passed.
 */
export function checkModuleExpressionHelper(owner: string, name: string, def: ModuleHelperDef, requires: readonly string[]): boolean {
  checkOwner(owner);
  if (typeof name !== 'string' || !HELPER_NAME_RE.test(name) || RESERVED_HELPER_NAMES.has(name)) {
    throw new EngineError(`Module '${owner}': invalid expression helper name '${String(name)}'`);
  }
  try {
    checkHelperDef(name, def);
  } catch (error) {
    throw new EngineError(`Module '${owner}': ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!Array.isArray(requires) || requires.some((r) => typeof r !== 'string' || !r)) {
    throw new EngineError(`Module '${owner}': expression helper '${name}' has invalid 'requires' models`);
  }
  const existing = moduleHelpers.get(name);
  if (existing) {
    if (sameEntry(existing, helperEntry(owner, def, requires))) return true;
    throw new EngineError(`Expression helper '${name}' is already registered by module '${existing.owner}'`);
  }
  if (isHelperName(name)) throw new EngineError(`Expression helper '${name}' of module '${owner}' is already defined by the engine`);
  return false;
}

/**
 * Register a helper owned by a module. The name is reserved process-wide (dependency extraction
 * runs without a tenant), but evaluateEnvExpression runs it only where {@link moduleAvailable}: the
 * owner is installed in the caller's tenant and every `requires` model exists; elsewhere a call fails
 * with a ValidationError naming the module. `owner` is required. Re-registering the identical helper
 * for the same owner is a no-op; a name taken by another module, a core helper or a built-in is rejected.
 */
export function registerModuleExpressionHelper(owner: string, name: string, def: ModuleHelperDef, requires: readonly string[] = []): void {
  if (checkModuleExpressionHelper(owner, name, def, requires)) return;
  reserveHelperName(name, { pure: !!def.pure });
  moduleHelpers.set(name, helperEntry(owner, def, requires));
}

/** Owning module of a registered helper (undefined for core, built-in or unknown helpers). */
export function expressionHelperOwner(name: string): string | undefined {
  return moduleHelpers.get(name)?.owner;
}

/** All module helpers: name -> owner, required models and definition. */
export function moduleExpressionHelpers(): ReadonlyMap<string, ModuleHelperEntry> {
  return moduleHelpers;
}

const CALLABLE_METHOD = /^[a-z][a-zA-Z0-9_]{0,79}$/;
const MODEL_NAME = /^[a-z][a-z0-9_]*(\.[a-z0-9_]+)*$/;

/** `model.method` -> owning module and the models that must exist for it to run. */
const callableOwners = new Map<string, { owner: string; requires: readonly string[] }>();

/** Reject an invalid entry or one owned by another module (without registering anything). */
export function checkModuleCallableMethod(owner: string, model: string, method: string): void {
  checkOwner(owner);
  if (typeof model !== 'string' || !MODEL_NAME.test(model)) throw new EngineError(`Module '${owner}': invalid callable method model '${String(model)}'`);
  if (typeof method !== 'string' || !CALLABLE_METHOD.test(method)) throw new EngineError(`Module '${owner}': invalid callable method name '${String(method)}'`);
  const existing = callableOwners.get(`${model}.${method}`);
  if (existing && existing.owner !== owner) {
    throw new EngineError(`Callable method '${model}.${method}' is already registered by module '${existing.owner}'`);
  }
}

/**
 * Register a callable method owned by a module. The same method claimed by another module is
 * rejected; re-registering for the same owner is a no-op. At define / run time a call fails with a
 * clear error unless {@link moduleAvailable}: the owner is installed and every `requires` model (the
 * target model plus any given) exists.
 */
export function registerModuleCallableMethod(owner: string, model: string, method: string, requires: readonly string[] = []): void {
  checkModuleCallableMethod(owner, model, method);
  callableOwners.set(`${model}.${method}`, { owner, requires: [...new Set([model, ...requires])] });
}

/** Owning module of a module-registered callable method (undefined otherwise). */
export function callableMethodOwner(model: string, method: string): string | undefined {
  return callableOwners.get(`${model}.${method}`)?.owner;
}

/** The owning module and required models of a module callable method, if any. */
export function moduleCallableMethod(model: string, method: string): { owner: string; requires: readonly string[] } | undefined {
  return callableOwners.get(`${model}.${method}`);
}
