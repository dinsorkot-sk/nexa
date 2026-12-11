import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  MetadataStore, ModuleCatalog, PgliteTenantManager, ValidationError, baseModule,
  type Env, type ResolvedModel, type TenantHandle,
} from '../src/index.js';
import { activeFieldOf } from '../src/orm/active-field.js';

let manager: PgliteTenantManager;
let h: TenantHandle;
let root: Env;
let store: MetadataStore;

const ids = async (model: string, domain: unknown[] = [], env: Env = root): Promise<number[]> =>
  [...(await env.model(model).search(domain as never, { order: 'id asc' })).ids];
const column = async (table: string, id: number): Promise<unknown> =>
  (await h.driver.query<{ v: unknown }>({ text: `SELECT x_flag AS v FROM "${table}" WHERE id = $1`, params: [id] }))[0]!.v;
const fake = (def: Record<string, unknown>, fields: Record<string, Record<string, unknown>>): ResolvedModel => ({
  name: 'x_fake', table: 'x_fake',
  fields: new Map(Object.entries(fields).map(([name, f]) => [name, { name, model: 'x_fake', ...f }])),
  def: { name: 'x_fake', origin: 'custom', fields: {}, ...def },
}) as unknown as ResolvedModel;

beforeAll(async () => {
  manager = new PgliteTenantManager({ catalog: new ModuleCatalog([baseModule]) });
  h = await manager.create('archivefield', ['base']);
  root = h.env({ uid: 1 });
  store = MetadataStore.for(h);
}, 120_000);

afterAll(async () => {
  await manager?.close?.();
});

describe('archive field resolver', () => {
  it('prefers the model flag, keeps the legacy active column, and ignores anything that is not a plain stored boolean', () => {
    const flag = { type: 'boolean' };
    expect(activeFieldOf(fake({ activeField: 'x_flag' }, { x_flag: flag, active: flag }))).toBe('x_flag');
    expect(activeFieldOf(fake({}, { active: flag, x_flag: flag }))).toBe('active');
    // no opt-in: a custom boolean is never an archive flag by itself
    expect(activeFieldOf(fake({}, { x_flag: flag }))).toBeNull();
    // an invalid flag falls back to the legacy column, or to nothing
    expect(activeFieldOf(fake({ activeField: 'x_flag' }, { x_flag: { type: 'char' }, active: flag }))).toBe('active');
    expect(activeFieldOf(fake({ activeField: 'x_flag' }, { x_flag: { type: 'char' } }))).toBeNull();
    expect(activeFieldOf(fake({ activeField: 'x_missing' }, { x_flag: flag }))).toBeNull();
    expect(activeFieldOf(fake({ activeField: 'x_flag' }, { x_flag: { type: 'boolean', computeExpr: 'true' } }))).toBeNull();
    expect(activeFieldOf(fake({ activeField: 'x_flag' }, { x_flag: { type: 'boolean', companyDependent: true } }))).toBeNull();
    expect(activeFieldOf(fake({ activeField: 'x_flag' }, { x_flag: { type: 'boolean', compute: () => ({}), store: false } }))).toBeNull();
    // the legacy column is only used when it is a boolean
    expect(activeFieldOf(fake({}, { active: { type: 'char' } }))).toBeNull();
  });

  it('resolves the live registry models', () => {
    const models = (root as unknown as { registry: { get(name: string): ResolvedModel } }).registry;
    expect(activeFieldOf(models.get('res.partner'))).toBe('active');
    expect(activeFieldOf(models.get('res.users'))).toBe('active');
  });
});

describe('opt-in archive flag on a custom model', () => {
  it('backfills NULL to true when the flag is turned on, and keeps true and false as they are', async () => {
    await store.createModel({ name: 'x_bf', fields: { x_name: { type: 'char' }, x_flag: { type: 'boolean' } } });
    const rs = root.model('x_bf');
    const [on] = (await rs.create({ x_name: 'on', x_flag: true })).ids;
    const [off] = (await rs.create({ x_name: 'off', x_flag: false })).ids;
    const [unset] = (await rs.create({ x_name: 'unset' })).ids;
    expect(await column('x_bf', unset!)).toBeNull();
    // the flag is not on yet: every row is found
    expect(await ids('x_bf')).toEqual([on, off, unset]);

    await store.setModelActiveField('x_bf', 'x_flag');

    expect(await column('x_bf', on!)).toBe(true);
    expect(await column('x_bf', off!)).toBe(false);
    expect(await column('x_bf', unset!)).toBe(true);
    expect(await ids('x_bf')).toEqual([on, unset]);
    expect((await store.list()).find((m) => m.name === 'x_bf')!.activeField).toBe('x_flag');

    await store.setModelActiveField('x_bf', null);
    expect(await ids('x_bf')).toEqual([on, off, unset]);
    expect((await store.list()).find((m) => m.name === 'x_bf')!.activeField).toBeUndefined();
  });

  it('can be set when the model is created, and backfills in the same batch that adds the field', async () => {
    await store.createModel({ name: 'x_born', activeField: 'x_flag', fields: { x_name: { type: 'char' }, x_flag: { type: 'boolean' } } });
    expect((await store.list()).find((m) => m.name === 'x_born')!.activeField).toBe('x_flag');
    const [a] = (await root.model('x_born').create({ x_name: 'a', x_flag: true })).ids;
    const [b] = (await root.model('x_born').create({ x_name: 'b', x_flag: false })).ids;
    expect(await ids('x_born')).toEqual([a]);
    expect(await ids('x_born', [], root.withContext({ activeTest: false }))).toEqual([a, b]);

    await store.batch(async (writer) => {
      await writer.createModel({ name: 'x_batched', fields: { x_name: { type: 'char' } } });
      await writer.addField('x_batched', 'x_flag', { type: 'boolean' });
      await writer.setModelActiveField('x_batched', 'x_flag');
    });
    expect((await store.list()).find((m) => m.name === 'x_batched')!.activeField).toBe('x_flag');
    const [c] = (await root.model('x_batched').create({ x_name: 'c' })).ids;
    // a new record that does not set the flag is NULL, so it is hidden until it is made active
    expect(await ids('x_batched')).toEqual([]);
    await root.model('x_batched').browse([c!]).write({ x_flag: true });
    expect(await ids('x_batched')).toEqual([c]);
  });

  it('refuses a flag that is missing, not a boolean, computed, or on a module model', async () => {
    await store.createModel({
      name: 'x_badflag',
      fields: { x_name: { type: 'char' }, x_flag: { type: 'boolean' }, x_calc: { type: 'boolean', computeExpr: 'true' } },
    });
    await expect(store.setModelActiveField('x_badflag', 'x_missing')).rejects.toBeInstanceOf(ValidationError);
    await expect(store.setModelActiveField('x_badflag', 'x_name')).rejects.toBeInstanceOf(ValidationError);
    await expect(store.setModelActiveField('x_badflag', 'x_calc')).rejects.toBeInstanceOf(ValidationError);
    await expect(store.setModelActiveField('x_badflag', 'x_flag; drop table x_badflag')).rejects.toBeInstanceOf(ValidationError);
    await expect(store.setModelActiveField('res.partner', 'x_flag')).rejects.toBeInstanceOf(ValidationError);
    await expect(store.createModel({ name: 'x_badflag2', activeField: 'x_name', fields: { x_name: { type: 'char' } } }))
      .rejects.toBeInstanceOf(ValidationError);
    expect(await ids('x_badflag')).toEqual([]);
  });

  it('forgets the flag when its field is removed', async () => {
    await store.createModel({ name: 'x_gone', activeField: 'x_flag', fields: { x_name: { type: 'char' }, x_flag: { type: 'boolean' } } });
    await store.removeField('x_gone', 'x_flag', { allowDestructive: true });
    expect((await store.list()).find((m) => m.name === 'x_gone')!.activeField).toBeUndefined();
    const [row] = await h.driver.query<{ active_field: string | null }>({ text: `SELECT active_field FROM nx_model WHERE name = 'x_gone'`, params: [] });
    expect(row!.active_field).toBeNull();
  });
});

describe('filtering on the archive flag', () => {
  let a: number, b: number, c: number;

  beforeAll(async () => {
    await store.createModel({
      name: 'x_flt', activeField: 'x_flag',
      fields: { x_name: { type: 'char' }, x_group: { type: 'char' }, x_amount: { type: 'integer' }, x_flag: { type: 'boolean' } },
    });
    const rs = root.model('x_flt');
    [a] = (await rs.create({ x_name: 'Alpha', x_group: 'g1', x_amount: 1, x_flag: true })).ids as [number];
    [b] = (await rs.create({ x_name: 'Alpine', x_group: 'g1', x_amount: 10, x_flag: false })).ids as [number];
    [c] = (await rs.create({ x_name: 'Alpaca', x_group: 'g2', x_amount: 100, x_flag: true })).ids as [number];
  });

  it('hides archived records in search, searchCount, searchRead, nameSearch and readGroup', async () => {
    const rs = root.model('x_flt');
    expect(await ids('x_flt')).toEqual([a, c]);
    expect(await rs.searchCount([])).toBe(2);
    expect((await rs.searchRead([], ['x_name'], { order: 'id asc' })).map((r) => r.x_name)).toEqual(['Alpha', 'Alpaca']);
    expect((await rs.nameSearch('Alp')).map((r) => r.id).sort()).toEqual([a, c].sort());
    const groups = await rs.readGroup([], ['x_group'], [{ field: 'x_amount', op: 'sum' }], { order: 'x_group asc' });
    expect(groups.map((g) => [g.x_group, g.x_amount_sum])).toEqual([['g1', 1], ['g2', 100]]);
  });

  it('hides archived records in searchLocked', async () => {
    const locked = await root.transaction(async (tx) => [...(await tx.model('x_flt').searchLocked([], { limit: 10, order: 'id asc' })).ids]);
    expect(locked).toEqual([a, c]);
  });

  it('lets a leaf on the flag, or activeTest false, bring archived records back', async () => {
    const rs = root.model('x_flt');
    expect(await ids('x_flt', [['x_flag', '=', false]])).toEqual([b]);
    expect(await ids('x_flt', [['x_flag', 'in', [true, false]]])).toEqual([a, b, c]);
    expect(await ids('x_flt', [], root.withContext({ activeTest: false }))).toEqual([a, b, c]);
    const all = root.withContext({ activeTest: false }).model('x_flt');
    expect(await all.searchCount([])).toBe(3);
    expect((await all.nameSearch('Alp')).map((r) => r.id).sort()).toEqual([a, b, c].sort());
    expect((await all.readGroup([], ['x_group'], [{ field: 'x_amount', op: 'sum' }], { order: 'x_group asc' })).map((g) => g.x_amount_sum)).toEqual([11, 100]);
    // only a top-level leaf counts: an explicit true narrows as written
    expect(await ids('x_flt', [['x_flag', '=', true]])).toEqual([a, c]);
    expect(await rs.searchCount([['x_name', '=', 'Alpine']])).toBe(0);
  });

  it('reads and writes an archived record by id, and archiving and unarchiving moves it in and out of searches', async () => {
    const rs = root.model('x_flt');
    expect((await rs.browse([b]).read(['x_name']))[0]!.x_name).toBe('Alpine');
    await rs.browse([a]).write({ x_flag: false });
    expect(await ids('x_flt')).toEqual([c]);
    await rs.browse([a]).write({ x_flag: true });
    expect(await ids('x_flt')).toEqual([a, c]);
  });

  it('exposes the archive flag in fieldsGet only for an opted-in model', async () => {
    const opted = await root.model('x_flt').fieldsGet();
    expect(opted.x_flag!.archive).toBe(true);
    expect(opted.x_name).not.toHaveProperty('archive');
    expect(Object.entries(opted).filter(([, f]) => f.archive).map(([n]) => n)).toEqual(['x_flag']);
    // no opt-in, no flag: a plain custom boolean and a module `active` column both stay unmarked
    await store.createModel({ name: 'x_plainflag', fields: { x_flag: { type: 'boolean' } } });
    expect(await root.model('x_plainflag').fieldsGet()).not.toHaveProperty('x_flag.archive');
    expect(await root.model('res.partner').fieldsGet(['active'])).not.toHaveProperty('active.archive');
  });
});

describe('module models without the opt-in', () => {
  it('keeps the active column rule for res.partner', async () => {
    const [on] = (await root.model('res.partner').create({ name: 'Archive Test On' })).ids;
    const [off] = (await root.model('res.partner').create({ name: 'Archive Test Off', active: false })).ids;
    const found = await ids('res.partner', [['name', 'ilike', 'Archive Test']]);
    expect(found).toEqual([on]);
    expect(await ids('res.partner', [['name', 'ilike', 'Archive Test'], ['active', '=', false]])).toEqual([off]);
    expect(await ids('res.partner', [['name', 'ilike', 'Archive Test']], root.withContext({ activeTest: false }))).toEqual([on, off]);
    expect((await root.model('res.partner').nameSearch('Archive Test')).map((r) => r.id)).toEqual([on]);
  });

  it('does not filter a custom model that has a boolean but no opt-in', async () => {
    await store.createModel({ name: 'x_noopt', fields: { x_name: { type: 'char' }, x_flag: { type: 'boolean' } } });
    const [a] = (await root.model('x_noopt').create({ x_name: 'a', x_flag: false })).ids;
    const [b] = (await root.model('x_noopt').create({ x_name: 'b', x_flag: true })).ids;
    expect(await ids('x_noopt')).toEqual([a, b]);
  });
});

describe('stored expressions over an archive flag', () => {
  const build = async (suffix: string, optIn: boolean): Promise<{ par: string; kid: string }> => {
    const par = `x_par_${suffix}`, kid = `x_kid_${suffix}`;
    await store.createModel({ name: par, fields: { x_name: { type: 'char' } } });
    await store.createModel({
      name: kid,
      ...(optIn ? { activeField: 'x_flag' } : {}),
      fields: { x_par_id: { type: 'many2one', comodel: par }, x_amount: { type: 'integer' }, x_flag: { type: 'boolean' } },
    });
    await store.addField(par, 'x_kid_ids', { type: 'one2many', comodel: kid, inverseName: 'x_par_id' });
    await store.addField(par, 'x_kid_count', { type: 'integer', store: true, computeExpr: 'x_kid_ids.count()' });
    await store.addField(par, 'x_kid_total', { type: 'integer', store: true, computeExpr: "x_kid_ids.sum('x_amount')" });
    return { par, kid };
  };
  const count = async (par: string, id: number): Promise<[unknown, unknown]> => {
    const [row] = await root.model(par).browse([id]).read(['x_kid_count', 'x_kid_total']);
    return [row!.x_kid_count, row!.x_kid_total];
  };

  it('counts only active children and recomputes when a child is archived and unarchived', async () => {
    const { par, kid } = await build('on', true);
    const [p] = (await root.model(par).create({ x_name: 'p' })).ids;
    const kids = (await root.model(kid).create([
      { x_par_id: p, x_amount: 1, x_flag: true },
      { x_par_id: p, x_amount: 10, x_flag: true },
      { x_par_id: p, x_amount: 100, x_flag: false },
    ])).ids;
    // a child created archived is not counted
    expect(await count(par, p!)).toEqual([2, 11]);
    await root.model(kid).browse([kids[0]!]).write({ x_flag: false });
    expect(await count(par, p!)).toEqual([1, 10]);
    await root.model(kid).browse([kids[2]!]).write({ x_flag: true });
    expect(await count(par, p!)).toEqual([2, 110]);
    await root.model(kid).browse([kids[0]!]).write({ x_flag: true });
    expect(await count(par, p!)).toEqual([3, 111]);
  });

  it('keeps counting every child when the child model has not opted in', async () => {
    const { par, kid } = await build('off', false);
    const [p] = (await root.model(par).create({ x_name: 'p' })).ids;
    const kids = (await root.model(kid).create([
      { x_par_id: p, x_amount: 1, x_flag: true },
      { x_par_id: p, x_amount: 10, x_flag: false },
    ])).ids;
    expect(await count(par, p!)).toEqual([2, 11]);
    await root.model(kid).browse([kids[0]!]).write({ x_flag: false });
    expect(await count(par, p!)).toEqual([2, 11]);
  });

  it('recomputes when the flag is turned on for the child model after the data exists', async () => {
    const { par, kid } = await build('later', false);
    const [p] = (await root.model(par).create({ x_name: 'p' })).ids;
    await root.model(kid).create([
      { x_par_id: p, x_amount: 1, x_flag: true },
      { x_par_id: p, x_amount: 10, x_flag: false },
    ]);
    expect(await count(par, p!)).toEqual([2, 11]);
    await store.setModelActiveField(kid, 'x_flag');
    // the stored value is refreshed by the next write of a dependency
    const [extra] = (await root.model(kid).create({ x_par_id: p, x_amount: 100, x_flag: true })).ids;
    expect(extra).toBeGreaterThan(0);
    expect(await count(par, p!)).toEqual([2, 101]);
  });
});

describe('revisions carry the archive flag', () => {
  it('captures the flag in the live snapshot, and a rollback restores it and backfills NULL', async () => {
    await store.createModel({ name: 'x_rev', activeField: 'x_flag', fields: { x_name: { type: 'char' }, x_flag: { type: 'boolean' } } });
    const withFlag = await store.getActiveRevision();
    expect(withFlag.snapshot.models.find((m) => m.name === 'x_rev')!.active_field).toBe('x_flag');
    const [a] = (await root.model('x_rev').create({ x_name: 'a', x_flag: true })).ids;
    const [b] = (await root.model('x_rev').create({ x_name: 'b', x_flag: false })).ids;

    await store.setModelActiveField('x_rev', null);
    const cleared = await store.getActiveRevision();
    expect(cleared.snapshot.models.find((m) => m.name === 'x_rev')!.active_field).toBeNull();
    expect(await ids('x_rev')).toEqual([a, b]);
    // rows written while the flag was off may hold NULL
    const [c] = (await root.model('x_rev').create({ x_name: 'c' })).ids;
    expect(await column('x_rev', c!)).toBeNull();

    await store.rollbackToRevision(withFlag.id, { summary: 'back to the archive flag' });

    expect((await store.list()).find((m) => m.name === 'x_rev')!.activeField).toBe('x_flag');
    expect(await ids('x_rev')).toEqual([a, c]);
    expect(await column('x_rev', c!)).toBe(true);
    expect(await column('x_rev', b!)).toBe(false);
    const restored = await store.getActiveRevision();
    expect(restored.snapshot.models.find((m) => m.name === 'x_rev')!.active_field).toBe('x_flag');
  });

  it('reads a revision saved before the flag existed as no flag', async () => {
    await store.createModel({ name: 'x_oldrev', fields: { x_name: { type: 'char' }, x_flag: { type: 'boolean' } } });
    const before = await store.getActiveRevision();
    const legacy = structuredClone(before.snapshot);
    for (const m of legacy.models) delete (m as { active_field?: unknown }).active_field;
    await h.driver.query({ text: `UPDATE nx_metadata_revision SET snapshot = $2::jsonb WHERE id = $1`, params: [before.id, JSON.stringify(legacy)] });
    await store.setModelActiveField('x_oldrev', 'x_flag');
    await store.rollbackToRevision(before.id, { summary: 'legacy snapshot' });
    expect((await store.list()).find((m) => m.name === 'x_oldrev')!.activeField).toBeUndefined();
  });

  it('validates the flag of a draft model and of a published snapshot', async () => {
    const draft = await store.createDraft({ summary: 'archive flag draft' });
    await expect(store.draftCreateModel(draft.id, { name: 'x_draftbad', activeField: 'x_name', fields: { x_name: { type: 'char' } } }))
      .rejects.toBeInstanceOf(ValidationError);
    const ok = await store.draftCreateModel(draft.id, { name: 'x_draftok', activeField: 'x_flag', fields: { x_flag: { type: 'boolean' } } });
    expect(ok.snapshot.models.find((m) => m.name === 'x_draftok')!.active_field).toBe('x_flag');
    await expect(store.updateDraft(draft.id, (snap) => {
      snap.models.find((m) => m.name === 'x_draftok')!.active_field = 'x_missing';
    }).then(() => store.publishRevision(draft.id))).rejects.toBeInstanceOf(ValidationError);
    await store.discardDraft(draft.id);
  });
});
