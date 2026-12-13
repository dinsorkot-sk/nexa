import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  AccessError, AutomationRuleService, ButtonService, EnvImpl, PgliteTenantManager, ServerActionService, ValidationError,
  ensureSecurityTables, securityModels, writeModuleSecurity, type Env, type ModelDef, type TenantHandle,
} from '../src/index.js';
import { configAccess, configModels, configRules } from '../src/base/config-models.js';
import { importServiceConfigRecords } from '../src/services/index.js';

const all = { read: true, write: true, create: true, unlink: true };
const models: ModelDef[] = [
  ...securityModels,
  ...configModels,
  { name: 'el.order', origin: 'module', fields: {
    name: { type: 'char' }, owner_id: { type: 'many2one', comodel: 'res.users' },
    company_id: { type: 'many2one', comodel: 'res.company' },
  } },
  // fixtures for the shared master data an elevation must never reach
  { name: 'res.partner', origin: 'module', fields: { name: { type: 'char' } } },
  { name: 'res.currency.rate', origin: 'module', fields: { name: { type: 'char' } } },
  { name: 'mail.activity.type', origin: 'module', fields: { name: { type: 'char', required: true } } },
];

let mgr: PgliteTenantManager;
let tenant: TenantHandle;
let root: Env;
let admin: Env;
let alice: Env;
let aliceUid: number;
let companyA: number;

async function order(name: string): Promise<number> {
  return (await root.model('el.order').create({ name, owner_id: aliceUid, company_id: companyA })).ids[0]!;
}

beforeAll(async () => {
  mgr = new PgliteTenantManager({ models: async () => models });
  tenant = await mgr.open('automation-elevation-guards');
  await ensureSecurityTables(tenant.driver);
  root = tenant.env({ uid: 1 });
  [companyA] = (await root.model('res.company').create({ name: 'Company A' })).ids as [number];
  const [user] = (await root.model('res.groups').create({ name: 'Users', code: 'base.group_user' })).ids;
  const [system] = (await root.model('res.groups').create({ name: 'Settings', code: 'base.group_system', implied_ids: [user] })).ids;
  const [adminUid] = (await root.model('res.users').create({
    name: 'Admin', login: 'adm', company_id: companyA, company_ids: [companyA], group_ids: [system],
  })).ids;
  [aliceUid] = (await root.model('res.users').create({
    name: 'Alice', login: 'alice', company_id: companyA, company_ids: [companyA], group_ids: [user],
  })).ids as [number];
  await writeModuleSecurity(tenant.driver, 'base', [...configAccess, { model: 'el.order', group: 'base.group_user', perms: all }], configRules);
  admin = tenant.env({ uid: adminUid! });
  alice = tenant.env({ uid: aliceUid });

  await new ServerActionService(root).define({ key: 'g.noop', model: 'el.order', type: 'script', code: `
    env.model('el.order').search([['id', 'in', records.ids]], { fields: ['name'] });
  ` });
  await new ServerActionService(root).define({ key: 'g.guard_only', model: 'el.order', type: 'script', automationOnly: true, code: `
    env.model('el.order').search([['id', 'in', records.ids]], { fields: ['name'] });
  ` });
}, 60_000);

afterAll(() => mgr.closeAll());

describe('automation elevation guards', () => {
  it('keeps automation_only when a service-defined action is imported as a record (M1)', async () => {
    expect(await importServiceConfigRecords(admin)).toBeGreaterThanOrEqual(1);
    const [record] = await admin.model('ir.actions.server').searchRead([['key', '=', 'g.guard_only']], ['automation_only']);
    expect(record).toEqual(expect.objectContaining({ automation_only: true }));

    // the redefined action still refuses a direct call from a user
    const id = await order('G1');
    await expect(new ServerActionService(alice).run('g.guard_only', { model: 'el.order', ids: [id] }))
      .rejects.toThrow(/Server action 'g.guard_only' runs only from an automation rule/);
    expect(await importServiceConfigRecords(admin)).toBe(0);
  });

  it('refuses a button that calls an automation_only action (button path)', async () => {
    await new ButtonService(root).define({ model: 'el.order', action: 'g.guard_only', guard: 'true' });
    const id = await order('B1');
    await expect(new ButtonService(alice).execute('el.order', [id], { action: 'g.guard_only' }))
      .rejects.toThrow(/Server action 'g.guard_only' runs only from an automation rule/);
  });

  it('refuses ir.*, reference and shared master data at define time, with a specific error', async () => {
    const rules = new AutomationRuleService(root);
    const base = { key: 'g.bad', model: 'el.order', trigger: 'on_write' as const, action: 'g.noop', runAs: 'system' as const };
    for (const model of ['ir.rule', 'res.lang', 'res.currency.rate', 'res.partner', 'mail.activity.type']) {
      await expect(rules.define({ ...base, elevatedModels: [model] }))
        .rejects.toThrow(new RegExp(`^Model '${model.replace(/\./g, '\\.')}' cannot be elevated: it is protected, reference or shared master data$`));
    }
    await expect(rules.define({ ...base, elevatedModels: ['res.partner'] })).rejects.toBeInstanceOf(ValidationError);
    expect(await tenant.driver.query({ text: `SELECT key FROM nx_automation WHERE key='g.bad'`, params: [] })).toEqual([]);
  });

  it('refuses a protected or shared model in an ir.automation record', async () => {
    await expect(admin.model('ir.automation').create({
      key: 'g.rec', model_name: 'el.order', trigger: 'on_write', action: 'g.noop', run_as: 'system', elevated_models: JSON.stringify(['ir.rule']),
    })).rejects.toThrow(/Model 'ir.rule' cannot be elevated: it is protected, reference or shared master data/);
    expect(await tenant.driver.query({ text: `SELECT key FROM nx_automation WHERE key='g.rec'`, params: [] })).toEqual([]);
  });

  it('refuses elevation at run time, even if an elevated env is built around a protected or shared model', async () => {
    const elevated = (alice as EnvImpl).withElevatedModels(new Set(['ir.rule', 'res.currency.rate', 'res.partner', 'mail.activity.type']));
    await expect(elevated.model('res.partner').create({ name: 'Ghost' })).rejects.toThrow(AccessError);
    await expect(elevated.model('res.partner').create({ name: 'Ghost' })).rejects.toThrow(/You are not allowed to create 'res.partner' records/);
    await expect(elevated.model('res.currency.rate').create({ name: 'USD' })).rejects.toThrow(/You are not allowed to create 'res.currency.rate' records/);
    await expect(elevated.model('mail.activity.type').create({ name: 'Ghost type' })).rejects.toThrow(/You are not allowed to create 'mail.activity.type' records/);
    await expect(elevated.model('ir.rule').create({ name: 'x' })).rejects.toThrow(/You are not allowed to create 'ir.rule' records/);
  });
});
