import { afterAll, beforeAll, expect, it } from 'vitest';
import { AccessError, PgliteTenantManager, SequenceService, ValidationError, ensureSecurityTables, securityModels, type Env } from '../src/index.js';
import { configModels } from '../src/base/config-models.js';
import { TransitionService } from '../src/policy/transition.js';

const model = 'test.seq_doc';
const code = 'test.branch.invoice';
const manager = new PgliteTenantManager({ models: async () => [
  ...securityModels, ...configModels,
  { name: model, origin: 'module', fields: {
    state: { type: 'selection', selection: [['draft', 'Draft'], ['posted', 'Posted']], default: 'draft' },
    company_id: { type: 'many2one', comodel: 'res.company' },
    number: { type: 'char' },
  } },
] });
let root: Env;
let user: Env;
let a: number;
let b: number;
let global: number;
let local: number;

beforeAll(async () => {
  const handle = await manager.open('sequence-strict');
  await ensureSecurityTables(handle.driver);
  root = handle.env({ uid: 1 });
  [a, b] = [...(await root.model('res.company').create([{ name: 'A' }, { name: 'B' }])).ids] as [number, number];
  const [uid] = (await root.model('res.users').create({
    name: 'A user', login: 'strict-a', company_id: a, company_ids: [a],
  })).ids;
  user = handle.env({ uid: uid! });
  const [globalId, localId] = (await root.model('ir.sequence').create([
    { name: 'Global', code, prefix: 'GLOBAL/', padding: 3, implementation: 'no_gap' },
    { name: 'A', code, company_id: a, prefix: 'A/', padding: 3, implementation: 'no_gap' },
  ])).ids;
  global = globalId!;
  local = localId!;
  await root.model('ir.lifecycle').create({
    model, state_field: 'state', initial_state: 'draft', engine_fields: ['number'],
  });
  for (const [key, strictCompany] of [['strict', true], ['legacy', false]] as const) {
    await root.model('ir.transition').create({
      model, key, from: ['draft'], to: 'posted',
      effects: [{ type: 'sequence', field: 'number', code: JSON.stringify(code), strictCompany }],
    });
  }
});

afterAll(() => manager.closeAll());

const move = (company: number | null) => root.model(model).create({ company_id: company });
const counter = async (id: number) => Number((await root.model('ir.sequence').browse(id).read(['number_next']))[0]?.number_next);

it('requires an exact company, leaves global untouched, and preserves legacy fallback', async () => {
  const doc = await move(b);
  const before = await counter(global);
  const transition = new TransitionService(root);
  await expect(transition.run(model, doc.ids, 'strict')).rejects.toThrow(/No company-specific sequence/);
  expect(await counter(global)).toBe(before);
  expect(await doc.read(['state', 'number'])).toEqual([{ id: doc.ids[0], state: 'draft', number: null }]);
  await expect(new SequenceService(root).next(code, { companyId: b, strictCompany: true })).rejects.toBeInstanceOf(ValidationError);
  const missingCompany = await move(null);
  await expect(transition.run(model, missingCompany.ids, 'strict')).rejects.toThrow(/positive company id/);
  await transition.run(model, doc.ids, 'legacy');
  expect(await doc.read(['number'])).toEqual([{ id: doc.ids[0], number: 'GLOBAL/001' }]);
  expect(await counter(global)).toBe(before + 1);
});

it('allocates no-gap numbers inside the posting transaction and rolls them back when a later record fails', async () => {
  const first = await move(a);
  const second = await move(b);
  const transition = new TransitionService(root);
  const before = await counter(local);
  await expect(transition.run(model, [...first.ids, ...second.ids], 'strict')).rejects.toThrow(/No company-specific sequence/);
  expect(await counter(local)).toBe(before);
  expect(await first.read(['state', 'number'])).toEqual([{ id: first.ids[0], state: 'draft', number: null }]);
  await transition.run(model, first.ids, 'strict');
  expect(await first.read(['state', 'number'])).toEqual([{ id: first.ids[0], state: 'posted', number: 'A/001' }]);
  expect(await counter(local)).toBe(before + 1);
});

it('rejects unauthorized companies and non-transactional sequences', async () => {
  await expect(new SequenceService(user).next(code, { companyId: b, strictCompany: true })).rejects.toBeInstanceOf(AccessError);
  await root.model('ir.sequence').create({
    name: 'B standard', code, company_id: b, prefix: 'B/', implementation: 'standard',
  });
  const doc = await move(b);
  await expect(new TransitionService(root).run(model, doc.ids, 'strict')).rejects.toThrow(/no_gap/);
});
