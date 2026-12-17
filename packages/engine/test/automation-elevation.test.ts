import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  AccessError, AutomationRuleService, PgliteTenantManager, ServerActionService, ValidationError, resolveModels,
  ensureSecurityTables, securityModels, writeModuleSecurity, type Env, type ModelDef, type TenantHandle,
} from '../src/index.js';
import { configModels } from '../src/base/config-models.js';
import { TransitionService, transitionModels } from '../src/policy/transition.js';
import { validateCustomField } from '../src/metadata/store.js';

const all = { read: true, write: true, create: true, unlink: true };
const models: ModelDef[] = [
  ...securityModels,
  ...configModels,
  ...transitionModels.filter((m) => !configModels.some((c) => c.name === m.name)),
  // lifecycle doc: alice has ACL on it but not the el.manager group, so posting needs elevation
  { name: 'el.doc', origin: 'module', fields: {
    name: { type: 'char' }, note: { type: 'char' },
    state: { type: 'selection', selection: [['draft', 'Draft'], ['done', 'Done']], default: 'draft' },
    link_id: { type: 'many2one', comodel: 'el.order', lockAfterCreate: true },
    sys_id: { type: 'many2one', comodel: 'el.order', writeGroups: ['base.group_system'] },
    amount: { type: 'float', lockAfterCreate: true },
    due_at: { type: 'datetime', lockAfterCreate: true },
    due_on: { type: 'date', lockAfterCreate: true },
  } },
  // shared master (SHARED_MASTER in security/records.ts): a lifecycle on company_type, so a transition can be attempted
  { name: 'res.partner', origin: 'module', fields: {
    name: { type: 'char' },
    company_type: { type: 'selection', selection: [['person', 'Individual'], ['company', 'Company']], default: 'person' },
  } },
  { name: 'el.rate', origin: 'module', referenceData: true, fields: {
    name: { type: 'char' }, state: { type: 'selection', selection: [['draft', 'Draft'], ['done', 'Done']], default: 'draft' },
  } },
  { name: 'el.order', origin: 'module', fields: {
    name: { type: 'char' }, note: { type: 'char' }, owner_id: { type: 'many2one', comodel: 'res.users' },
    company_id: { type: 'many2one', comodel: 'res.company' },
  } },
  { name: 'el.ledger', origin: 'module', fields: {
    name: { type: 'char' }, note: { type: 'char' }, amount: { type: 'integer', default: 0 },
    order_id: { type: 'many2one', comodel: 'el.order' }, company_id: { type: 'many2one', comodel: 'res.company' },
  } },
  { name: 'el.secret', origin: 'module', fields: { name: { type: 'char' } } },
  // ADR 0007: a lifecycle-locked model whose delete a pack rule answers first
  { name: 'el.lock', origin: 'module', fields: {
    name: { type: 'char' }, state: { type: 'selection', selection: [['draft', 'Draft'], ['done', 'Done']], default: 'draft' },
  } },
];

let mgr: PgliteTenantManager;
let tenant: TenantHandle;
let root: Env;
let alice: Env;
let aliceUid: number;
let companyA: number;
let companyB: number;
let seq = 0;

async function order(note = 'plain'): Promise<number> {
  seq += 1;
  return (await root.model('el.order').create({ name: `E${seq}`, note, owner_id: aliceUid, company_id: companyA })).ids[0]!;
}
async function readOrder(id: number) {
  return (await tenant.env({ uid: 1 }).model('el.order').browse(id).read(['note']))[0]!;
}
async function ledgerRows(orderId: number) {
  return tenant.env({ uid: 1 }).model('el.ledger').searchRead([['order_id', '=', orderId]], ['name', 'amount', 'company_id']);
}

beforeAll(async () => {
  mgr = new PgliteTenantManager({ models: async () => models });
  tenant = await mgr.open('automation-elevation');
  await ensureSecurityTables(tenant.driver);
  root = tenant.env({ uid: 1 });
  [companyA] = (await root.model('res.company').create({ name: 'Company A' })).ids as [number];
  [companyB] = (await root.model('res.company').create({ name: 'Company B' })).ids as [number];
  const [group] = (await root.model('res.groups').create({ name: 'Users', code: 'el.user' })).ids;
  [aliceUid] = (await root.model('res.users').create({ name: 'Alice', login: 'alice', company_id: companyA, group_ids: [group] })).ids;
  // alice may use orders only: no ACL on el.ledger or el.secret, so anything she reaches there is elevation
  await root.model('res.groups').create({ name: 'Managers', code: 'el.manager' });
  await writeModuleSecurity(tenant.driver, 'el', [
    { model: 'el.order', group: 'el.user', perms: all },
    { model: 'el.doc', group: 'el.user', perms: all },
    { model: 'el.lock', group: 'el.user', perms: all },
  ], [
    { name: 'el ledger companies', model: 'el.ledger', groups: [], perms: all, domain: [['company_id', 'in', { $ctx: 'company_ids' }]] },
    // records named HIDDEN are invisible to alice (PR #74 L1: a locked write must fail on the rule, not the lock)
    { name: 'el doc hides HIDDEN', model: 'el.doc', groups: [], perms: all, domain: [['name', '!=', 'HIDDEN']] },
  ]);
  alice = tenant.env({ uid: aliceUid });

  for (const model of ['el.doc', 'el.rate']) {
    await root.model('ir.lifecycle').create({ model, state_field: 'state', initial_state: 'draft' });
    await root.model('ir.transition').create({ model, key: 'post', from: ['draft'], to: 'done', groups: ['el.manager'] });
  }
  // an approval step: approve() records the acting uid, so only a real approver may run it
  await root.model('ir.transition').create({ model: 'el.doc', key: 'approve', from: ['draft'], to: 'done', groups: ['el.manager'], approval: { flow: 'f', step: 1 } });
  await root.model('ir.lifecycle').create({ model: 'res.partner', state_field: 'company_type', initial_state: 'person' });
  await root.model('ir.transition').create({ model: 'res.partner', key: 'post', from: ['person'], to: 'company', groups: ['el.manager'] });

  const actions = new ServerActionService(root);
  await actions.define({ key: 'el.mk_doc', model: 'el.order', type: 'create_record', targetModel: 'el.doc', values: { name: "'auto'" } });
  await actions.define({ key: 'el.touch_ledger', model: 'el.ledger', type: 'update_record', values: { note: "'touched'" } });
  // automation-only actions: alice reaches el.ledger only through them
  await actions.define({ key: 'el.ledger_entry', model: 'el.order', type: 'script', automationOnly: true, code: `
    const rows = env.model('el.order').search([['id', 'in', records.ids]], { fields: ['name'] });
    for (const row of rows) env.model('el.ledger').create({ name: 'entry ' + row.name, amount: 7, order_id: row.id, company_id: ${companyA} });
  ` });
  await actions.define({ key: 'el.secret_entry', model: 'el.order', type: 'script', automationOnly: true, code: `
    env.model('el.secret').create({ name: 'leak' });
  ` });
  await actions.define({ key: 'el.foreign_entry', model: 'el.order', type: 'script', automationOnly: true, code: `
    env.model('el.ledger').create({ name: 'foreign', amount: 1, company_id: ${companyB} });
  ` });
  await actions.define({ key: 'el.nested_write', model: 'el.ledger', type: 'script', code: `
    env.model('el.ledger').create({ name: 'nested', amount: 1, company_id: ${companyA} });
  ` });
}, 60_000);

afterAll(() => mgr.closeAll());

describe('automation elevation (run_as system)', () => {
  it('lets an elevated rule write an allowlisted model the user cannot access, and audits each run', async () => {
    const rules = new AutomationRuleService(root);
    await rules.define({ key: 'el.ledger_on_write', model: 'el.order', trigger: 'on_write', filter: [['note', '=', 'ledger']],
      action: 'el.ledger_entry', runAs: 'system', elevatedModels: ['el.ledger'] });
    try {
      const id = await order();
      // without the rule, alice has no right on el.ledger at all
      await expect(alice.model('el.ledger').create({ name: 'direct', amount: 1, order_id: id, company_id: companyA })).rejects.toThrow(AccessError);

      await alice.model('el.order').browse(id).write({ note: 'ledger' });
      expect(await ledgerRows(id)).toEqual([expect.objectContaining({ name: `entry E${seq}`, amount: 7 })]);

      const audit = await tenant.driver.query<{ uid: number; payload: { rule: string; elevatedModels: string[]; ids: number[] } }>({
        text: `SELECT uid, payload FROM nx_audit_log WHERE model='el.order' AND record_id=$1 AND event='automation_elevated'`, params: [id],
      });
      expect(audit).toEqual([{ uid: aliceUid, payload: expect.objectContaining({ rule: 'el.ledger_on_write', elevatedModels: ['el.ledger'], ids: [id] }) }]);
    } finally {
      await rules.define({ key: 'el.ledger_on_write', model: 'el.order', trigger: 'on_write', action: 'el.ledger_entry', enabled: false });
    }
  });

  it('denies an elevated rule any model outside its allowlist and rolls the triggering write back', async () => {
    const rules = new AutomationRuleService(root);
    await rules.define({ key: 'el.secret_on_write', model: 'el.order', trigger: 'on_write', filter: [['note', '=', 'secret']],
      action: 'el.secret_entry', runAs: 'system', elevatedModels: ['el.ledger'] });
    try {
      const id = await order();
      await expect(alice.model('el.order').browse(id).write({ note: 'secret' })).rejects.toThrow(/not allowed to create 'el.secret'/);
      expect((await readOrder(id)).note).toBe('plain');
      expect(await ledgerRows(id)).toEqual([]);
    } finally {
      await rules.define({ key: 'el.secret_on_write', model: 'el.order', trigger: 'on_write', action: 'el.secret_entry', enabled: false });
    }
  });

  it('refuses a direct call of an automation_only action; only a rule may run it', async () => {
    const id = await order();
    await expect(new ServerActionService(alice).run('el.ledger_entry', { model: 'el.order', ids: [id] }))
      .rejects.toThrow(/only from an automation rule/);
    await expect(new ServerActionService(root).run('el.ledger_entry', { model: 'el.order', ids: [id] })).rejects.toThrow(AccessError);
    expect(await ledgerRows(id)).toEqual([]);
  });

  it('keeps record rules and company isolation for an elevated rule', async () => {
    const rules = new AutomationRuleService(root);
    await rules.define({ key: 'el.company_on_write', model: 'el.order', trigger: 'on_write', filter: [['note', '=', 'company']],
      action: 'el.foreign_entry', runAs: 'system', elevatedModels: ['el.ledger'] });
    try {
      const id = await order();
      const err = await alice.model('el.order').browse(id).write({ note: 'company' }).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(AccessError);
      expect((err as Error).message).toMatch(/Record rules forbid create on some 'el.ledger' records/);
      expect((await readOrder(id)).note).toBe('plain');
      expect(await tenant.env({ uid: 1 }).model('el.ledger').searchCount([['company_id', '=', companyB]])).toBe(0);
    } finally {
      await rules.define({ key: 'el.company_on_write', model: 'el.order', trigger: 'on_write', action: 'el.foreign_entry', enabled: false });
    }
  });

  it('does not pass elevation down to a nested automation', async () => {
    const rules = new AutomationRuleService(root);
    await rules.define({ key: 'el.ledger_on_write', model: 'el.order', trigger: 'on_write', filter: [['note', '=', 'nested']],
      action: 'el.ledger_entry', runAs: 'system', elevatedModels: ['el.ledger'] });
    // a caller-run rule on the allowlisted model: it must not inherit the parent's elevation
    await rules.define({ key: 'el.nested_on_ledger', model: 'el.ledger', trigger: 'on_create', action: 'el.nested_write' });
    try {
      const id = await order();
      // the nested action cannot even read the new ledger row: the parent's allowlist did not reach it
      await expect(alice.model('el.order').browse(id).write({ note: 'nested' })).rejects.toThrow(/not allowed to read 'el.ledger'/);
      expect((await readOrder(id)).note).toBe('plain');
      expect(await ledgerRows(id)).toEqual([]);
    } finally {
      await rules.define({ key: 'el.ledger_on_write', model: 'el.order', trigger: 'on_write', action: 'el.ledger_entry', enabled: false });
      await rules.define({ key: 'el.nested_on_ledger', model: 'el.ledger', trigger: 'on_create', action: 'el.nested_write', enabled: false });
    }
  });

  it('calls an action on another model from call_action when the record ids are named (#66)', async () => {
    const ledgerId = (await root.model('el.ledger').create({ name: 'touch me', amount: 1, company_id: companyA })).ids[0]!;
    const id = await order();
    const actions = new ServerActionService(root);
    await actions.define({ key: 'el.bridge_touch', model: 'el.order', type: 'script', code: `call_action('el.touch_ledger', { ids: [${ledgerId}] });` });
    await actions.define({ key: 'el.bridge_noids', model: 'el.order', type: 'script', code: `call_action('el.touch_ledger');` });

    await actions.run('el.bridge_touch', { model: 'el.order', ids: [id] });
    const [ledger] = await tenant.env({ uid: 1 }).model('el.ledger').browse(ledgerId).read(['note']);
    expect(ledger?.note).toBe('touched');

    await expect(actions.run('el.bridge_noids', { model: 'el.order', ids: [id] })).rejects.toThrow(ValidationError);
    await expect(actions.run('el.bridge_noids', { model: 'el.order', ids: [id] })).rejects.toThrow(/explicitly/);
  });

  it('runs on_unlink rules before the lifecycle guard so a rule can refuse with its own message (ADR 0007)', async () => {
    const [done, other] = (await root.model('el.lock').create([{ name: 'L1', state: 'done' }, { name: 'L2', state: 'done' }])).ids as [number, number];
    await root.model('ir.lifecycle').create({
      model: 'el.lock', state_field: 'state', initial_state: 'draft', locks: [{ states: ['done'], writable: [], unlink: false }],
    });
    // without a rule the generic lifecycle refusal answers
    await expect(alice.model('el.lock').browse(done).unlink()).rejects.toThrow(/cannot be deleted in state 'done'/);
    await new ServerActionService(root).define({ key: 'el.coded_unlink', model: 'el.lock', type: 'script', code: `raise('[CODE-X] coded refusal')` });
    await new AutomationRuleService(root).define({
      key: 'el.coded_unlink', model: 'el.lock', trigger: 'on_unlink', filter: [['name', '=', 'L1']], action: 'el.coded_unlink',
    });
    await expect(alice.model('el.lock').browse(done).unlink()).rejects.toThrow(/\[CODE-X\]/);
    // rows the rule does not match still get the guard's refusal
    await expect(alice.model('el.lock').browse(other).unlink()).rejects.toThrow(/cannot be deleted in state 'done'/);
    expect(await root.model('el.lock').searchCount([['id', 'in', [done, other]]])).toBe(2);
  });

  it('validates elevation when the rule is defined', async () => {
    const rules = new AutomationRuleService(root);
    const base = { key: 'el.bad', model: 'el.order', trigger: 'on_write' as const, action: 'el.ledger_entry' };
    await expect(rules.define({ ...base, runAs: 'system', elevatedModels: ['res.users'] })).rejects.toThrow(/cannot be elevated/);
    await expect(rules.define({ ...base, runAs: 'system', elevatedModels: ['nope.model'] })).rejects.toThrow(/not installed/);
    await expect(rules.define({ ...base, runAs: 'system' })).rejects.toThrow(/needs elevated_models/);
    await expect(rules.define({ ...base, elevatedModels: ['el.ledger'] })).rejects.toThrow(/needs run_as 'system'/);
    await expect(new AutomationRuleService(alice).define({ ...base, runAs: 'system', elevatedModels: ['el.ledger'] })).rejects.toThrow(AccessError);
  });
});

/** Alice's env with elevation on exactly these models (what an elevated rule run gets). */
function elevated(models: string[]): Env {
  return (alice as unknown as { withElevatedModels(m: ReadonlySet<string>): Env }).withElevatedModels(new Set(models));
}
const idOf = (v: unknown): unknown => (Array.isArray(v) ? v[0] : v);
const stateOf = async (model: string, id: number) =>
  (await tenant.env({ uid: 1 }).model(model).browse(id).read(['state']))[0]!.state;
const linkOf = async (id: number) => idOf((await tenant.env({ uid: 1 }).model('el.doc').browse(id).read(['link_id']))[0]!.link_id);
const sysOf = async (id: number) => idOf((await tenant.env({ uid: 1 }).model('el.doc').browse(id).read(['sys_id']))[0]!.sys_id);

describe('elevated transitions and server-side field locks', () => {
  it('an elevated env passes the transition group gate only for an allowlisted model', async () => {
    const d = (await alice.model('el.doc').create({ name: 'T1' })).ids[0]!;
    await expect(new TransitionService(alice).run('el.doc', [d], 'post')).rejects.toThrow(/not allowed for your groups/);
    expect(await stateOf('el.doc', d)).toBe('draft');

    await new TransitionService(elevated(['el.doc'])).run('el.doc', [d], 'post');
    expect(await stateOf('el.doc', d)).toBe('done');
  });

  it('refuses an elevated transition on a model outside the allowlist', async () => {
    const d = (await alice.model('el.doc').create({ name: 'T2' })).ids[0]!;
    await expect(new TransitionService(elevated(['el.order'])).run('el.doc', [d], 'post')).rejects.toThrow(/not allowed for your groups/);
    expect(await stateOf('el.doc', d)).toBe('draft');
  });

  it('never skips the group gate for a reference model, even when listed', async () => {
    // protected models (res.users, mail.*, ir.*) cannot carry a lifecycle at all (policy/lifecycle.ts), so only reference data is reachable here
    const rate = (await root.model('el.rate').create({ name: 'R' })).ids[0]!;
    await expect(new TransitionService(elevated(['el.rate'])).run('el.rate', [rate], 'post')).rejects.toThrow(/not allowed for your groups/);
    expect(await stateOf('el.rate', rate)).toBe('draft');
  });

  it('lockAfterCreate: a link is set on create, a normal write may not repoint it, a same-value write is allowed', async () => {
    const a = await order();
    const b = await order();
    const d = (await alice.model('el.doc').create({ name: 'L1', link_id: a })).ids[0]!;
    await expect(alice.model('el.doc').browse(d).write({ link_id: b })).rejects.toThrow(/locked after creation/);
    expect(await linkOf(d)).toBe(a);
    await alice.model('el.doc').browse(d).write({ link_id: a, note: 'still fine' });
    expect(await linkOf(d)).toBe(a);
  });

  it('lockAfterCreate: an elevated run on the model may repoint the link', async () => {
    const a = await order();
    const b = await order();
    const d = (await alice.model('el.doc').create({ name: 'L2', link_id: a })).ids[0]!;
    await elevated(['el.doc']).model('el.doc').browse(d).write({ link_id: b });
    expect(await linkOf(d)).toBe(b);
  });

  it('writeGroups: a normal user cannot set a system-only link on create or write', async () => {
    const a = await order();
    await expect(alice.model('el.doc').create({ name: 'W1', sys_id: a })).rejects.toThrow(/read-only for you/);
    const d = (await alice.model('el.doc').create({ name: 'W2' })).ids[0]!;
    await expect(alice.model('el.doc').browse(d).write({ sys_id: a })).rejects.toThrow(/read-only for you/);
    expect(await sysOf(d)).toBeNull();
  });

  it('writeGroups: an elevated run on the model sets the system-only link on create and write', async () => {
    const a = await order();
    const env = elevated(['el.doc']);
    const d = (await env.model('el.doc').create({ name: 'W3', sys_id: a })).ids[0]!;
    expect(await sysOf(d)).toBe(a);
    const b = await order();
    await env.model('el.doc').browse(d).write({ sys_id: b });
    expect(await sysOf(d)).toBe(b);
  });
});

// Regression tests for the PR #74 review (H1, M1, M2, L1-L3, L4); the first three ports the reviewer's PoC.
describe('PR #74 review regressions', () => {
  it('H1: request-context defaults cannot set a system-only link on a record an elevated rule creates', async () => {
    const rules = new AutomationRuleService(root);
    await rules.define({ key: 'el.mk_on_write', model: 'el.order', trigger: 'on_write', filter: [['note', '=', 'go']],
      action: 'el.mk_doc', runAs: 'system', elevatedModels: ['el.doc'] });
    try {
      const victim = await order();
      const ord = await order();
      const count = () => tenant.env({ uid: 1 }).model('el.doc').searchCount([['name', '=', 'auto']]);
      // the rule itself works: with no context defaults it creates the record, and nothing is set on sys_id
      await alice.model('el.order').browse(ord).write({ note: 'go' });
      expect(await count()).toBe(1);
      const [auto] = await tenant.env({ uid: 1 }).model('el.doc').searchRead([['name', '=', 'auto']], ['sys_id']);
      expect(idOf(auto!.sys_id)).toBeFalsy();

      // a direct create with the same context default is refused for alice ...
      await expect(alice.withContext({ default_sys_id: victim }).model('el.doc').create({ name: 'direct' })).rejects.toThrow(/read-only for you/);
      // ... and the same default may not reach the record the elevated rule creates
      await expect(alice.withContext({ default_sys_id: victim }).model('el.order').browse(ord).write({ note: 'go' }))
        .rejects.toThrow(/read-only for you/);
      expect(await count()).toBe(1);
    } finally {
      await rules.define({ key: 'el.mk_on_write', model: 'el.order', trigger: 'on_write', action: 'el.mk_doc', enabled: false });
    }
  });

  it('M2: lockAfterCreate is refused at definition time on many2many, one2many, json and company-dependent fields', () => {
    const at = (name: string, f: Parameters<typeof validateCustomField>[2]) => () => validateCustomField('el.doc', name, f);
    // custom field names carry the x_ prefix, so each case fails on the lock rule and not on the name
    expect(at('x_tags', { type: 'many2many', comodel: 'el.order', lockAfterCreate: true })).toThrow(/needs a stored/);
    expect(at('x_lines', { type: 'one2many', comodel: 'el.order', inverseName: 'doc_id', lockAfterCreate: true })).toThrow(/needs a stored/);
    expect(at('x_data', { type: 'json', lockAfterCreate: true })).toThrow(/needs a stored/);
    expect(at('x_code', { type: 'char', companyDependent: true, lockAfterCreate: true })).toThrow(/needs a stored/);
    expect(at('x_code', { type: 'char', lockAfterCreate: true })).not.toThrow();
    expect(at('x_link', { type: 'many2one', comodel: 'el.order', lockAfterCreate: true })).not.toThrow();
  });

  it('M1: an elevated run cannot complete an approval step, and no approval event is recorded', async () => {
    const d = (await alice.model('el.doc').create({ name: 'AP' })).ids[0]!;
    await expect(new TransitionService(alice).run('el.doc', [d], 'approve')).rejects.toThrow(/not allowed for your groups/);
    await expect(new TransitionService(elevated(['el.doc'])).run('el.doc', [d], 'approve')).rejects.toThrow(/not allowed for your groups/);
    expect(await stateOf('el.doc', d)).toBe('draft');
    expect(await root.model('ir.approval.event').searchCount([['record_id', '=', d]])).toBe(0);
  });

  it('L4: an elevated env still passes the group gate on res.partner (a shared master), so a transition is refused', async () => {
    const p = (await root.model('res.partner').create({ name: 'P' })).ids[0]!;
    await expect(new TransitionService(elevated(['res.partner'])).run('res.partner', [p], 'post')).rejects.toThrow(/not allowed for your groups/);
    const [row] = await tenant.env({ uid: 1 }).model('res.partner').browse(p).read(['company_type']);
    expect(row!.company_type).toBe('person');
  });

  it('L1: a locked write on a record the user cannot see fails on the record rule, never reveals the lock', async () => {
    const a = await order();
    const b = await order();
    const h = (await root.model('el.doc').create({ name: 'HIDDEN', link_id: a })).ids[0]!;
    const wrong = await alice.model('el.doc').browse(h).write({ link_id: b }).then(() => null, (e: Error) => e);
    const right = await alice.model('el.doc').browse(h).write({ link_id: a }).then(() => null, (e: Error) => e);
    expect(wrong).toBeInstanceOf(Error);
    expect(wrong!.message).not.toMatch(/locked/);
    expect(right?.message).toBe(wrong!.message);
    expect(await linkOf(h)).toBe(a);
  });

  it('L2/L3: a locked key that repeats the stored value is dropped; the other fields still write; numeric text compares as a number', async () => {
    const d = (await alice.model('el.doc').create({ name: 'N1', amount: 10 })).ids[0]!;
    // '10.00' is the same number as 10: the key is dropped (never written) and the note still is
    await alice.model('el.doc').browse(d).write({ amount: '10.00' as unknown as number, note: 'kept' });
    const [row] = await tenant.env({ uid: 1 }).model('el.doc').browse(d).read(['amount', 'note']);
    expect(row).toEqual(expect.objectContaining({ amount: 10, note: 'kept' }));
    // a repeated value with nothing else to write is a no-op, not an error
    await alice.model('el.doc').browse(d).write({ amount: 10 });
    await expect(alice.model('el.doc').browse(d).write({ amount: 11 })).rejects.toThrow(/locked after creation/);
  });
});

// Regression tests for the #74 re-review (N-L2): a locked datetime is compared by instant, a date by day.
describe('lockAfterCreate on dates and datetimes (#75)', () => {
  const doc = (id: number) => tenant.env({ uid: 1 }).model('el.doc').browse(id).read(['due_at', 'due_on', 'note']).then((r) => r[0]!);
  const iso = (v: unknown) => new Date(String(v)).toISOString();

  it('N-L2: the same instant in another format is a same-value write; the other fields still write', async () => {
    const d = (await alice.model('el.doc').create({ name: 'D1', due_at: '2026-03-01T10:00:00+07:00', due_on: '2026-03-01' })).ids[0]!;
    expect(iso((await doc(d)).due_at)).toBe('2026-03-01T03:00:00.000Z');
    let n = 0;
    for (const same of ['2026-03-01T03:00:00Z', '2026-03-01T03:00:00.000Z', '2026-03-01 03:00:00', '2026-03-01T10:00:00+0700',
      '2026-03-01T10:00:00.000000+07:00', new Date('2026-03-01T03:00:00Z')]) {
      await alice.model('el.doc').browse(d).write({ due_at: same as string, due_on: '2026-03-01T22:00:00Z', note: `n${++n}` });
    }
    const row = await doc(d);
    expect(iso(row.due_at)).toBe('2026-03-01T03:00:00.000Z');
    expect(row.note).toBe('n6');
    // nothing else to write: a no-op, not an error
    await alice.model('el.doc').browse(d).write({ due_at: '2026-03-01T03:00:00+00:00' });
  });

  it('N-L2: another instant is refused in every format, and a zone-less value is read as UTC, not as the writer\'s offset', async () => {
    const d = (await alice.model('el.doc').create({ name: 'D2', due_at: '2026-03-01T10:00:00+07:00', due_on: '2026-03-01' })).ids[0]!;
    for (const other of ['2026-03-01T03:00:01Z', '2026-03-01T10:00:00Z', '2026-03-01T10:00:00', '2026-03-01 03:00:00.001', '2026-03-02', 'tomorrow']) {
      await expect(alice.model('el.doc').browse(d).write({ due_at: other, note: 'x' })).rejects.toThrow(/locked after creation/);
    }
    await expect(alice.model('el.doc').browse(d).write({ due_on: '2026-03-02' })).rejects.toThrow(/locked after creation/);
    await expect(alice.model('el.doc').browse(d).write({ due_on: '2026-03-01T22:00:00Z', due_at: null as unknown as string })).rejects.toThrow(/locked after creation/);
    const row = await doc(d);
    expect(iso(row.due_at)).toBe('2026-03-01T03:00:00.000Z');
    expect(row.note).toBeFalsy();
  });
});

// Regression tests for the #74 re-review (N-L1): code-defined fields obey the same lock rule as custom fields.
describe('lockAfterCreate on code-defined fields (#75)', () => {
  const target: ModelDef = { name: 'lk.target', origin: 'module', fields: { name: { type: 'char' } } };
  const build = (fields: ModelDef['fields']) => () => resolveModels([target, { name: 'lk.doc', origin: 'module', fields }]);

  it('N-L1: a lock on a many2many, one2many, json, computed or related code-defined field is refused when the registry is built', () => {
    expect(build({ tag_ids: { type: 'many2many', comodel: 'lk.target', lockAfterCreate: true } })).toThrow(/lockAfterCreate on 'lk.doc.tag_ids' needs a stored/);
    expect(build({ line_ids: { type: 'one2many', comodel: 'lk.target', inverseName: 'doc_id', lockAfterCreate: true } })).toThrow(/'lk.doc.line_ids' needs a stored/);
    expect(build({ data: { type: 'json', lockAfterCreate: true } })).toThrow(/'lk.doc.data' needs a stored/);
    expect(build({ calc: { type: 'char', computeExpr: "'a'", lockAfterCreate: true } })).toThrow(/'lk.doc.calc' needs a stored/);
    expect(build({ link_id: { type: 'many2one', comodel: 'lk.target' }, shown: { type: 'char', related: 'link_id.name', lockAfterCreate: true } }))
      .toThrow(/'lk.doc.shown' needs a stored/);
    expect(build({ flag: { type: 'char', lockAfterCreate: 'yes' as unknown as boolean } })).toThrow(/Invalid lockAfterCreate on 'lk.doc.flag'/);
  });

  it('N-L1: lockAfterCreate: false is accepted on any type, and a supported field still registers with the flag', () => {
    expect(build({ tag_ids: { type: 'many2many', comodel: 'lk.target', lockAfterCreate: false } })).not.toThrow();
    const models = build({
      code: { type: 'char', lockAfterCreate: true }, link_id: { type: 'many2one', comodel: 'lk.target', lockAfterCreate: true },
      due: { type: 'datetime', lockAfterCreate: true },
    })();
    expect([...models.get('lk.doc')!.fields.values()].filter((f) => f.lockAfterCreate).map((f) => f.name).sort()).toEqual(['code', 'due', 'link_id']);
  });
});
