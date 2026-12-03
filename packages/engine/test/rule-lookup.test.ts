import { afterAll, beforeAll, expect, it } from 'vitest';
import {
  AccessError, PgliteTenantManager, ensureSecurityTables, evaluateEnvExpression, securityModels,
  writeModuleSecurity, type Env,
} from '../src/index.js';
import { configModels } from '../src/base/config-models.js';
import { TransitionService } from '../src/policy/transition.js';

const model = 'test.vat_rule';
const invoice = 'test.vat_doc';
const customRule = 'x_vat_rule';
const group = 'test.rule_reader';
const manager = new PgliteTenantManager({ models: async () => [
  ...securityModels, ...configModels,
  { name: model, origin: 'module', fields: {
    company_id: { type: 'many2one', comodel: 'res.company' },
    reference_company_id: { type: 'many2one', comodel: 'res.company' },
    branch: { type: 'char' },
    private_branch: { type: 'char', groups: ['test.rule_admin'] },
    category: { type: 'char' },
    date_from: { type: 'date' },
    date_to: { type: 'date' },
    rate: { type: 'integer' },
    visible: { type: 'boolean', default: true },
    secret: { type: 'integer', groups: ['test.rule_admin'] },
  } },
  { name: customRule, origin: 'custom', fields: {
    x_company_id: { type: 'many2one', comodel: 'res.company' },
    x_branch: { type: 'char' },
    x_category: { type: 'char' },
    x_date_from: { type: 'date' },
    x_date_to: { type: 'date' },
  } },
  { name: invoice, origin: 'module', fields: {
    state: { type: 'selection', selection: [['draft', 'Draft'], ['posted', 'Posted']], default: 'draft' },
    x_company_id: { type: 'many2one', comodel: 'res.company' },
    x_branch: { type: 'char' },
    x_category: { type: 'char' },
    x_date: { type: 'date' },
    x_rate: { type: 'integer' },
  } },
] });

let root: Env;
let reader: Env;
let denied: Env;
let a: number;
let b: number;

function call(company: number, branch: string, category: string, day: string, field = 'rate') {
  return `rule_lookup('${model}', ${company}, '${branch}', '${category}', '${day}', '${field}')`;
}

const lookup = (env: Env, ...args: Parameters<typeof call>) => evaluateEnvExpression(env, call(...args), {}, { readOnly: true });

beforeAll(async () => {
  const handle = await manager.open('rule-lookup');
  await ensureSecurityTables(handle.driver);
  root = handle.env({ uid: 1 });
  [a, b] = [...(await root.model('res.company').create([{ name: 'A' }, { name: 'B' }])).ids] as [number, number];
  const [role] = (await root.model('res.groups').create({ name: 'Rule Reader', code: group })).ids;
  const user = async (login: string, groupIds: number[]) => {
    const [uid] = (await root.model('res.users').create({
      name: login, login, company_id: a, company_ids: [a], group_ids: groupIds,
    })).ids;
    return handle.env({ uid: uid! });
  };
  reader = await user('reader', [role!]);
  denied = await user('denied', []);
  const perms = { read: true, write: false, create: false, unlink: false };
  await writeModuleSecurity(handle.driver, 'test', [{ model, group, perms }, { model: customRule, group, perms }], [
    { name: 'Visible rules only', model, groups: [], domain: [['visible', '=', true]], perms },
  ]);

  const defaultRule = { company_id: a, branch: '00001', category: 'standard', date_from: '2026-01-01', date_to: '2027-01-01', rate: 7 };
  await root.model(model).create([
    defaultRule,
    { ...defaultRule, date_from: '2027-01-01', date_to: '2028-01-01', rate: 10 },
    { ...defaultRule, company_id: b, rate: 8 },
    { ...defaultRule, company_id: b, reference_company_id: a, category: 'foreign' },
    { ...defaultRule, branch: '00003', private_branch: '00999' },
    { ...defaultRule, company_id: null, rate: 9 },
    { ...defaultRule, branch: '00002', rate: 6 },
    { ...defaultRule, category: 'zero', rate: 0 },
    { ...defaultRule, category: 'hidden', visible: false },
    { ...defaultRule, category: 'overlap' },
    { ...defaultRule, category: 'overlap', date_from: '2026-06-01' },
  ]);

  await root.model(customRule).create({
    x_company_id: a, x_branch: '00001', x_category: 'standard', x_date_from: '2026-01-01', x_date_to: '2027-01-01',
  });
  await root.model('ir.lifecycle').create({
    model: invoice, state_field: 'state', initial_state: 'draft', engine_fields: ['x_rate'],
  });
  await root.model('ir.transition').create({
    model: invoice, key: 'post', from: ['draft'], to: 'posted',
    effects: [{ type: 'set', values: { x_rate:
      `rule_lookup('${model}', x_company_id, x_branch, x_category, x_date, 'rate', ['branch', 'category', 'date_from', 'date_to'])`,
    } }],
  });
});

afterAll(() => manager.closeAll());

it('selects exactly by company, textual branch, category and half-open dates', async () => {
  expect(await lookup(reader, a, '00001', 'standard', '2026-01-01')).toBe(7);
  expect(await lookup(reader, a, '00001', 'standard', '2027-01-01')).toBe(10);
  expect(await lookup(reader, a, '00002', 'standard', '2026-12-31')).toBe(6);
  expect(await lookup(reader, a, '00001', 'zero', '2026-12-31')).toBe(0);
  expect(await lookup(root, b, '00001', 'standard', '2026-12-31')).toBe(8);
  await expect(lookup(reader, a, '1', 'standard', '2026-01-01')).rejects.toThrow(/exactly one/);
  await expect(lookup(reader, a, '00001', 'standard', '2028-01-01')).rejects.toThrow(/exactly one/);
  await expect(lookup(reader, a, '00001', 'standard', '2026-02-30')).rejects.toThrow(/valid calendar date/);
});

it('fails closed on overlaps and enforces ACL, record rules, company and field access', async () => {
  await expect(lookup(reader, a, '00001', 'overlap', '2026-06-01')).rejects.toThrow(/exactly one/);
  await expect(lookup(denied, a, '00001', 'standard', '2026-01-01')).rejects.toBeInstanceOf(AccessError);
  await expect(lookup(reader, a, '00001', 'hidden', '2026-01-01')).rejects.toThrow(/exactly one/);
  await expect(lookup(reader, b, '00001', 'standard', '2026-01-01')).rejects.toBeInstanceOf(AccessError);
  await expect(lookup(reader, a, '00001', 'standard', '2026-01-01', 'secret')).rejects.toBeInstanceOf(AccessError);
});

it('refuses restricted selector fields even when returning only the rule ID', async () => {
  const source = `rule_lookup('${model}', ${a}, '00999', 'standard', '2026-01-01', 'id', ['private_branch', 'category', 'date_from', 'date_to'])`;
  expect(await evaluateEnvExpression(root, source)).toEqual(expect.any(Number));
  await expect(evaluateEnvExpression(reader, source)).rejects.toThrow(AccessError);
});

it('uses the canonical owner even when another company field points to the caller company', async () => {
  expect(await lookup(root, b, '00001', 'foreign', '2026-01-01', 'id')).toEqual(expect.any(Number));
  await expect(lookup(reader, a, '00001', 'foreign', '2026-01-01', 'id')).rejects.toThrow(/exactly one/);
  const referenceOverride = `rule_lookup('${model}', ${a}, '00001', 'foreign', '2026-01-01', 'id', ['reference_company_id', 'branch', 'category', 'date_from', 'date_to'])`;
  await expect(evaluateEnvExpression(reader, referenceOverride)).rejects.toThrow(/Invalid rule_lookup arguments/);
  const referenceAsBranch = `rule_lookup('${model}', ${a}, ${a}, 'foreign', '2026-01-01', 'id', ['reference_company_id', 'category', 'date_from', 'date_to'])`;
  await expect(evaluateEnvExpression(reader, referenceAsBranch)).rejects.toThrow(/exactly one/);
});

it('uses the custom company field with custom branch, category and date selectors', async () => {
  const source = `rule_lookup('${customRule}', ${a}, '00001', 'standard', '2026-01-01', 'id', ['x_branch', 'x_category', 'x_date_from', 'x_date_to'])`;
  expect(await evaluateEnvExpression(reader, source)).toEqual(expect.any(Number));
});

it('runs in a read-only transition expression and fails the post if no unique rule exists', async () => {
  const [first, missing] = (await root.model(invoice).create([
    { x_company_id: a, x_branch: '00001', x_category: 'standard', x_date: '2027-01-01' },
    { x_company_id: a, x_branch: '00001', x_category: 'standard', x_date: '2028-01-01' },
  ])).ids;
  const transition = new TransitionService(root);
  await transition.run(invoice, [first!], 'post');
  await expect(transition.run(invoice, [missing!], 'post')).rejects.toThrow(/exactly one/);
  expect(await root.model(invoice).browse([first!, missing!]).read(['state', 'x_rate'])).toEqual([
    { id: first, state: 'posted', x_rate: 10 },
    { id: missing, state: 'draft', x_rate: null },
  ]);
});

it('uses the NX-Expr helper call budget, memoizing identical lookups within one expression', async () => {
  const calls = Array.from({ length: 17 }, (_, i) => call(a, '00001', 'standard', `2026-01-${String(i + 1).padStart(2, '0')}`));
  await expect(evaluateEnvExpression(reader, `[${calls.join(',')}]`)).rejects.toThrow(/helper call quota exceeded/);
  expect(await evaluateEnvExpression(reader, `[${Array<string>(17).fill(calls[0]!).join(',')}]`)).toEqual(Array<number>(17).fill(7));
});
