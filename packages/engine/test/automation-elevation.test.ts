import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  AccessError, AutomationRuleService, PgliteTenantManager, ServerActionService, ValidationError,
  ensureSecurityTables, securityModels, writeModuleSecurity, type Env, type ModelDef, type TenantHandle,
} from '../src/index.js';
import { configModels } from '../src/base/config-models.js';
import { TransitionService, transitionModels } from '../src/policy/transition.js';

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
  ], [
    { name: 'el ledger companies', model: 'el.ledger', groups: [], perms: all, domain: [['company_id', 'in', { $ctx: 'company_ids' }]] },
  ]);
  alice = tenant.env({ uid: aliceUid });

  for (const model of ['el.doc', 'el.rate']) {
    await root.model('ir.lifecycle').create({ model, state_field: 'state', initial_state: 'draft' });
    await root.model('ir.transition').create({ model, key: 'post', from: ['draft'], to: 'done', groups: ['el.manager'] });
  }

  const actions = new ServerActionService(root);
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
