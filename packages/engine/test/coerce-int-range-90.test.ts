import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ModuleCatalog, PgliteTenantManager, ValidationError, baseModule, type Env, type ModuleManifest } from '../src/index.js';

// Issue #90: integer and many2one are INTEGER (int4) columns. A value outside the range used to reach Postgres and come back
// as a raw "out of range for type integer" error (HTTP 500); coerce() now refuses it with the usual ValidationError.
const mod: ModuleManifest = {
  name: 'ci90', version: '1.0.0', depends: ['base'],
  models: [
    { name: 'ci90.tag', origin: 'module', fields: { name: { type: 'char' } } },
    {
      name: 'ci90.item', origin: 'module',
      fields: { name: { type: 'char' }, qty: { type: 'integer' }, ratio: { type: 'float' }, tag_id: { type: 'many2one', comodel: 'ci90.tag' }, tag_ids: { type: 'many2many', comodel: 'ci90.tag' } },
    },
  ],
};

describe('integer and many2one range in coerce() (#90)', () => {
  let manager: PgliteTenantManager;
  let env: Env;
  let tag: number;
  let item: number;
  beforeAll(async () => {
    manager = new PgliteTenantManager({ catalog: new ModuleCatalog([baseModule, mod]) });
    await manager.create('t', ['ci90']);
    env = (await manager.open('t')).env({ uid: 1 });
    [tag] = (await env.model('ci90.tag').create({ name: 'T' })).ids as [number];
    [item] = (await env.model('ci90.item').create({ name: 'base' })).ids as [number];
  }, 120_000);
  afterAll(() => manager?.closeAll());

  const intErr = (field: string) => new ValidationError(`Field '${field}' expects an integer`);

  it.each([[1e20], [3e9], [2_147_483_648], [-2_147_483_649], [-1e20]])('refuses integer %s on create and on write', async (bad) => {
    await expect(env.model('ci90.item').create({ name: 'x', qty: bad })).rejects.toThrow(intErr('qty'));
    await expect(env.model('ci90.item').browse(item).write({ qty: bad })).rejects.toThrow(intErr('qty'));
  });

  it('keeps refusing a fractional or non finite integer', async () => {
    for (const bad of [1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      await expect(env.model('ci90.item').create({ name: 'x', qty: bad })).rejects.toThrow(intErr('qty'));
    }
  });

  it.each([[2_147_483_647], [-2_147_483_648], [0]])('accepts the in-range integer %s on create and on write', async (ok) => {
    const [id] = (await env.model('ci90.item').create({ name: 'edge', qty: ok })).ids;
    expect((await env.model('ci90.item').browse(id!).read(['qty']))[0]!.qty).toBe(ok);
    await env.model('ci90.item').browse(item).write({ qty: 7 });
    await env.model('ci90.item').browse(item).write({ qty: ok });
    expect((await env.model('ci90.item').browse(item).read(['qty']))[0]!.qty).toBe(ok);
  });

  it.each([[1e20], [3e9], [2_147_483_648], [0], [-1]])('refuses many2one id %s on create and on write', async (bad) => {
    await expect(env.model('ci90.item').create({ name: 'x', tag_id: bad })).rejects.toThrow(intErr('tag_id'));
    await expect(env.model('ci90.item').browse(item).write({ tag_id: bad })).rejects.toThrow(intErr('tag_id'));
  });

  it('accepts a real many2one id and an empty one', async () => {
    const [id] = (await env.model('ci90.item').create({ name: 'linked', tag_id: tag })).ids;
    expect((await env.model('ci90.item').browse(id!).read(['tag_id']))[0]!.tag_id).toBe(tag);
    await env.model('ci90.item').browse(id!).write({ tag_id: false });
    expect((await env.model('ci90.item').browse(id!).read(['tag_id']))[0]!.tag_id).toBeNull();
  });

  it('does not change other types: a float keeps its wide range', async () => {
    const [id] = (await env.model('ci90.item').create({ name: 'big', ratio: 1e20 })).ids;
    expect((await env.model('ci90.item').browse(id!).read(['ratio']))[0]!.ratio).toBe(1e20);
  });

  it.each([[3e9], [2_147_483_648], [0], [-1], [1.5]])('refuses browse(%s) as an invalid id', (bad) => {
    expect(() => env.model('ci90.item').browse(bad)).toThrow(/Invalid id/);
  });

  it('looks up the largest int4 id and reports it missing, not out of range', async () => {
    await expect(env.model('ci90.item').browse(2_147_483_647).read(['name'])).rejects.toThrow(/Records not found/);
  });

  it.each([[[3e9]], [[2_147_483_648]], [[0]], [[-1]], [[{ op: 'link', id: 3e9 }]], [[{ op: 'set', ids: [3e9] }]]])('refuses the many2many value %j before the database', async (bad) => {
    await expect(env.model('ci90.item').create({ name: 'x', tag_ids: bad as never })).rejects.toThrow(ValidationError);
  });

  it('still links real ids as a plain list and as commands', async () => {
    const [id] = (await env.model('ci90.item').create({ name: 'm2m', tag_ids: [tag] })).ids;
    expect((await env.model('ci90.item').browse(id!).read(['tag_ids']))[0]!.tag_ids).toEqual([tag]);
    await env.model('ci90.item').browse(id!).write({ tag_ids: [{ op: 'clear' }] });
    await env.model('ci90.item').browse(id!).write({ tag_ids: [{ op: 'link', id: tag }] });
    expect((await env.model('ci90.item').browse(id!).read(['tag_ids']))[0]!.tag_ids).toEqual([tag]);
  });
});
