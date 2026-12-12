import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ModuleCatalog, PgliteTenantManager, baseModule, type ModuleManifest } from '../src/index.js';

// Issue #22: read_group must return a plain date group key as 'YYYY-MM-DD', like read()/search_read().
// Date buckets (day:month ...) and datetime keys stay instants, see timestamps.test.ts.
const ORIGINAL_TZ = process.env.TZ;

const mod: ModuleManifest = {
  name: 'rgd22', version: '1.0.0', depends: ['base'],
  models: [{
    name: 'rgd22.item', origin: 'module',
    fields: { name: { type: 'char' }, cat: { type: 'char' }, day: { type: 'date' }, at: { type: 'datetime' }, qty: { type: 'integer' } },
  }],
};

describe('read_group plain date key (#22)', () => {
  let manager: PgliteTenantManager;
  beforeAll(async () => {
    // a west-of-UTC host zone: a local-time slice of the Date would land on the previous day
    process.env.TZ = 'America/New_York';
    manager = new PgliteTenantManager({ catalog: new ModuleCatalog([baseModule, mod]) });
    await manager.create('t', ['rgd22']);
    const env = (await manager.open('t')).env({ uid: 1 });
    await env.model('rgd22.item').create({ name: 'a', cat: 'x', day: '2026-03-01', at: '2026-03-01T10:00:00Z', qty: 1 });
    await env.model('rgd22.item').create({ name: 'b', cat: 'x', day: '2026-03-01', at: '2026-03-01T11:00:00Z', qty: 2 });
    await env.model('rgd22.item').create({ name: 'c', cat: 'y', day: '2026-03-02', at: '2026-03-02T10:00:00Z', qty: 4 });
    await env.model('rgd22.item').create({ name: 'd', cat: 'y', qty: 8 });
  }, 120_000);
  afterAll(async () => {
    await manager?.closeAll();
    if (ORIGINAL_TZ === undefined) delete process.env.TZ; else process.env.TZ = ORIGINAL_TZ;
  });

  const env = async () => (await manager.open('t')).env({ uid: 1 });

  it('returns a plain date key as YYYY-MM-DD and keeps the empty group as null', async () => {
    const rows = await (await env()).model('rgd22.item').readGroup([], ['day'], []);
    expect(rows.map((r) => [r.day, r.__count])).toEqual([['2026-03-01', 2], ['2026-03-02', 1], [null, 1]]);
  });

  it('returns the day string in a multi-key group and aggregates stay numbers', async () => {
    const rows = await (await env()).model('rgd22.item').readGroup([], ['cat', 'day'], [{ field: 'qty', op: 'sum' }]);
    expect(rows).toEqual([
      { cat: 'x', day: '2026-03-01', __count: 2, qty_sum: 3 },
      { cat: 'y', day: '2026-03-02', __count: 1, qty_sum: 4 },
      { cat: 'y', day: null, __count: 1, qty_sum: 8 },
    ]);
  });

  it('keeps a plain datetime key as an instant', async () => {
    const rows = await (await env()).model('rgd22.item').readGroup([['at', '!=', false]], ['at'], []);
    expect(rows.map((r) => (r.at as Date).toISOString())).toEqual(['2026-03-01T10:00:00.000Z', '2026-03-01T11:00:00.000Z', '2026-03-02T10:00:00.000Z']);
  });

  it('keeps date buckets as instants (existing contract of timestamps.test.ts)', async () => {
    const rows = await (await env()).model('rgd22.item').readGroup([['day', '!=', false]], ['day:month'], []);
    expect(rows).toHaveLength(1);
    expect((rows[0]!['day:month'] as Date).toISOString()).toBe('2026-03-01T00:00:00.000Z');
    expect(rows[0]!.__count).toBe(3);
  });
});
