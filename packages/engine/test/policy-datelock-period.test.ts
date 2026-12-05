import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  AccessError, AutomationRuleService, ButtonService, ModuleCatalog, PgliteTenantManager, ServerActionService,
  baseModule, type Env, type ModuleManifest, type TenantHandle,
} from '../src/index.js';

const doc = 'test_period.doc';
const line = 'test_period.line';
const period = 'test_period.period';
const timed = 'test_period.timed';
const master = 'test_period.master';
const delegated = 'test_period.delegated';
const intermediate = 'test_period.intermediate';
const header = 'test_period.header';
const selectorLink = 'test_period.selector_link';
const deepLine = 'test_period.deep_line';
const conditionalLine = 'test_period.conditional_line';
const message = 'งวดภาษีนี้ปิดแล้ว';
const selector = {
  model: period, company: 'company_id', branch: 'branch',
  branchField: 'branch', fromField: 'start', toField: 'end', closedField: 'closed',
};
const all = { read: true, write: true, create: true, unlink: true };
const fixture: ModuleManifest = {
  name: 'test_period', version: '1.0.0', depends: ['base'],
  models: [
    { name: period, origin: 'module', fields: {
      company_id: { type: 'many2one', comodel: 'res.company', required: true, ondelete: 'cascade' },
      branch: { type: 'char', required: true }, start: { type: 'date', required: true },
      end: { type: 'date', required: true }, closed: { type: 'boolean', default: false, required: true },
    } },
    { name: doc, origin: 'module', fields: {
      company_id: { type: 'many2one', comodel: 'res.company', required: true },
      branch: { type: 'char', required: true }, day: { type: 'date', required: true },
      state: { type: 'selection', selection: [['draft', 'Draft'], ['posted', 'Posted']], default: 'draft' },
      title: { type: 'char' },
      nullable_id: { type: 'many2one', comodel: master, ondelete: 'set null' },
      tags: { type: 'many2many', comodel: master, relationTable: 'test_period_doc_tags', column1: 'doc_id', column2: 'tag_id' },
      lines: { type: 'one2many', comodel: line, inverseName: 'invoice_id' },
      company_master_id: { type: 'many2one', comodel: master, companyDependent: true },
      company_note: { type: 'char', companyDependent: true, default: 'Default note' },
      cascading_id: { type: 'many2one', comodel: intermediate, ondelete: 'cascade' },
    } },
    { name: timed, origin: 'module', fields: {
      company_id: { type: 'many2one', comodel: 'res.company', required: true },
      branch: { type: 'char', required: true }, instant: { type: 'datetime', required: true },
    } },
    { name: master, origin: 'module', fields: {
      name: { type: 'char' },
      documents: { type: 'many2many', comodel: doc, relationTable: 'test_period_doc_tags', column1: 'tag_id', column2: 'doc_id' },
    } },
    { name: delegated, origin: 'module', delegates: { [master]: 'master_id' }, fields: {
      master_id: { type: 'many2one', comodel: master, required: true, ondelete: 'restrict' },
      company_id: { type: 'many2one', comodel: 'res.company', required: true },
      branch: { type: 'char', required: true }, day: { type: 'date', required: true },
      company_note: { type: 'char', companyDependent: true },
    } },
    { name: intermediate, origin: 'module', fields: {
      master_id: { type: 'many2one', comodel: master, ondelete: 'cascade' },
    } },
    { name: line, origin: 'module', fields: {
      invoice_id: { type: 'many2one', comodel: doc, required: true }, amount: { type: 'integer' },
      company_note: { type: 'char', companyDependent: true },
    } },
    { name: header, origin: 'module', fields: {
      company_id: { type: 'many2one', comodel: 'res.company', required: true },
      branch: { type: 'char', required: true }, day: { type: 'date', required: true },
      parent_id: { type: 'many2one', comodel: header }, parent_path: { type: 'char' }, title: { type: 'char' },
      stored_day: { type: 'date', computeExpr: 'day', store: true },
      virtual_day: { type: 'date', computeExpr: 'day' },
    } },
    { name: selectorLink, origin: 'module', fields: {
      header_id: { type: 'many2one', comodel: header, ondelete: 'set null' },
    } },
    { name: deepLine, origin: 'module', fields: {
      selector_id: { type: 'many2one', comodel: selectorLink, required: true },
    } },
    { name: conditionalLine, origin: 'module', fields: {
      company_id: { type: 'many2one', comodel: 'res.company', required: true },
      branch: { type: 'char', required: true }, day: { type: 'date', required: true },
      invoice_id: { type: 'many2one', comodel: header, ondelete: 'set null' },
      selector_id: { type: 'many2one', comodel: selectorLink, ondelete: 'set null' },
      active_lock: { type: 'boolean', default: false }, amount: { type: 'integer' },
      company_note: { type: 'char', companyDependent: true },
    } },
  ],
  access: [doc, line, timed, master, delegated].map((model) => ({ model, group: 'base.group_user', perms: all })),
  rules: [{
    name: 'test_period_visible_doc', model: doc, groups: ['base.group_user'],
    perms: { read: true, write: false, create: false, unlink: false }, domain: [['title', '!=', 'Restricted']],
  }],
};

describe('accounting period date locks', () => {
  let manager: PgliteTenantManager;
  let root: Env;
  let tenant: TenantHandle;
  let otherCompanyRoot: Env;
  let user: Env;
  let company: number;
  let other: number;
  let jan: number;
  let janDoc: number;
  let janLine: number;
  const create = async (model: string, values: Record<string, unknown>) => (await root.model(model).create(values)).ids[0]!;
  const newPeriod = (owner: number, branch: string, start: string, end: string, closed = false) =>
    create(period, { company_id: owner, branch, start, end, closed });
  const values = (day: string, branch = '00000', owner = company) => ({ company_id: owner, branch, day, title: 'Visible' });

  beforeAll(async () => {
    manager = new PgliteTenantManager({ catalog: new ModuleCatalog([baseModule, fixture]) });
    tenant = await manager.create('periodlock', ['test_period']);
    root = tenant.env({ uid: 1 });
    company = await create('res.company', { name: 'First company' });
    other = await create('res.company', { name: 'Second company' });
    otherCompanyRoot = tenant.env({ uid: 1, companyIds: [other] });
    const [group] = (await root.model('res.groups').search([['code', '=', 'base.group_user']])).ids;
    const uid = await create('res.users', {
      name: 'Accountant', login: 'period_accountant', company_id: company,
      company_ids: [company], group_ids: [group],
    });
    user = tenant.env({ uid });
    jan = await newPeriod(company, '00000', '2026-01-01', '2026-02-01');
    await newPeriod(company, '00000', '2026-02-01', '2026-03-01');
    await newPeriod(company, '00001', '2026-01-01', '2026-02-01');
    await newPeriod(other, '00000', '2026-01-01', '2026-02-01');
    await create('ir.lifecycle', {
      model: doc, state_field: 'state', initial_state: 'draft',
      locks: [{ states: ['posted'], writable: [], unlink: false }],
    });
    await create('ir.transition', { model: doc, key: 'post', from: ['draft'], to: 'posted' });
    await create('ir.actions.server', { key: 'period_post', model_name: doc, type: 'transition', transition: 'post' });
    await create('ir.button', { model_name: doc, action: 'period_post' });
    await create('ir.date.lock', { model: doc, date: 'day', period: selector, message });
    await create('ir.date.lock', {
      model: line, date: 'invoice_id.day', message,
      period: { ...selector, company: 'invoice_id.company_id', branch: 'invoice_id.branch' },
    });
    janDoc = await create(doc, values('2026-01-01'));
    janLine = await create(line, { invoice_id: janDoc, amount: 100 });
    await root.model(period).browse(jan).write({ closed: true });
  });
  afterAll(async () => { await manager?.closeAll(); });

  it('locks create, both sides of writes and unlink, even without access to the period row', async () => {
    await expect(user.model(period).browse(jan).read(['closed'])).rejects.toBeInstanceOf(AccessError);
    const january = user.model(doc).browse(janDoc);
    await expect(user.model(doc).create(values('2026-01-01'))).rejects.toThrow(message);
    await expect(january.write({ day: '2026-02-01' })).rejects.toThrow(message);
    await expect(january.unlink()).rejects.toThrow(message);
    const february = await user.model(doc).create(values('2026-02-01'));
    await expect(february.write({ day: '2026-01-31' })).rejects.toThrow(message);
    await expect(february.write({ title: 'Still open' })).resolves.toBeUndefined();
    await expect(user.model(doc).create(values('2026-01-31', '00001'))).resolves.toBeDefined();
    await expect(root.model(doc).create(values('2026-01-31', '00000', other))).resolves.toBeDefined();
    await expect(user.model(doc).create(values('2026-01-31', '00000', other))).rejects.toBeInstanceOf(AccessError);
  });

  it('checks the document date through many2one and rejects reparenting into or out of a closed period', async () => {
    const openDoc = await create(doc, values('2026-02-01'));
    const closedLine = user.model(line).browse(janLine);
    await expect(user.model(line).create({ invoice_id: janDoc })).rejects.toThrow(message);
    await expect(closedLine.write({ amount: 50 })).rejects.toThrow(message);
    await expect(closedLine.write({ invoice_id: openDoc })).rejects.toThrow(message);
    await expect(closedLine.unlink()).rejects.toThrow(message);
    const openLine = await user.model(line).create({ invoice_id: openDoc });
    await expect(openLine.write({ invoice_id: janDoc })).rejects.toThrow(message);
    const hidden = await create(doc, { ...values('2026-02-01'), title: 'Restricted' });
    await expect(user.model(line).create({ invoice_id: hidden })).rejects.toBeInstanceOf(AccessError);
    await expect(openLine.unlink()).resolves.toBeUndefined();
  });

  it('checks both periods of line values before a parent date move or a direct reparent', async () => {
    const branch = '08100';
    await newPeriod(company, branch, '2026-01-01', '2026-02-01');
    await newPeriod(company, branch, '2026-02-01', '2026-03-01');
    const january = await newPeriod(other, branch, '2026-01-01', '2026-02-01');
    const february = await newPeriod(other, branch, '2026-02-01', '2026-03-01');
    const parent = await root.model(doc).create(values('2026-01-15', branch));
    const destination = await create(doc, values('2026-02-15', branch));
    const ownLine = await otherCompanyRoot.model(line).create({ invoice_id: parent.ids[0], company_note: 'Saved in B' });
    await root.model(period).browse(january).write({ closed: true });
    await expect(parent.write({ day: '2026-02-15' })).rejects.toThrow(message);
    await expect(ownLine.write({ invoice_id: destination })).rejects.toThrow(message);
    expect((await parent.read(['day']))[0]!.day).toEqual(new Date('2026-01-15'));
    expect((await ownLine.read(['invoice_id', 'company_note']))[0]).toMatchObject({
      invoice_id: parent.ids[0], company_note: 'Saved in B',
    });

    await root.model(period).browse(january).write({ closed: false });
    await root.model(period).browse(february).write({ closed: true });
    await expect(parent.write({ day: '2026-02-15' })).rejects.toThrow(message);
    await root.model(period).browse(february).write({ closed: false });
    await parent.write({ day: '2026-02-15' });
    expect((await parent.read(['day']))[0]!.day).toEqual(new Date('2026-02-15'));
    expect((await ownLine.read(['company_note']))[0]!.company_note).toBe('Saved in B');
    await parent.write({ day: '2026-02-16', lines: [{ op: 'delete', id: ownLine.ids[0] }] });
    expect((await parent.read(['lines']))[0]!.lines).toEqual([]);
  });

  it('checks nested date, branch and company selectors of lines without company values', async () => {
    const branch = '08200';
    const closedBranch = '08201';
    const month = await newPeriod(company, branch, '2026-01-01', '2026-02-01');
    await newPeriod(company, branch, '2026-02-01', '2026-03-01');
    await newPeriod(company, closedBranch, '2026-01-01', '2026-02-01', true);
    await newPeriod(other, branch, '2026-01-01', '2026-02-01', true);
    await create('ir.date.lock', {
      model: deepLine, date: 'selector_id.header_id.day', message,
      period: { ...selector, company: 'selector_id.header_id.company_id', branch: 'selector_id.header_id.branch' },
    });
    const source = await root.model(header).create({ company_id: company, branch, day: '2026-01-15' });
    const openSource = await create(header, { company_id: company, branch, day: '2026-02-15' });
    const bridge = await root.model(selectorLink).create({ header_id: source.ids[0] });
    await create(deepLine, { selector_id: bridge.ids[0] });
    await root.model(period).browse(month).write({ closed: true });
    await expect(source.write({ day: '2026-02-15' })).rejects.toThrow(message);
    await expect(bridge.write({ header_id: openSource })).rejects.toThrow(message);
    await expect(source.unlink()).rejects.toThrow(message); // FK would null the unguarded intermediate selector.
    expect((await bridge.read(['header_id']))[0]!.header_id).toBe(source.ids[0]);

    await root.model(period).browse(month).write({ closed: false });
    await expect(source.write({ branch: closedBranch })).rejects.toThrow(message);
    await expect(source.write({ company_id: other })).rejects.toThrow(message);
    await expect(source.unlink()).rejects.toThrow('A valid company, branch and date are required');
    await source.write({ day: '2026-02-15' });
    expect((await source.read(['day']))[0]!.day).toEqual(new Date('2026-02-15'));
  });

  it('blocks changing the invoice name to evade a closed line period', async () => {
    const branch = '08210';
    const month = await newPeriod(company, branch, '2026-01-01', '2026-02-01');
    const parent = await root.model(header).create({ ...values('2026-01-15', branch), title: 'Posted' });
    const lock = await root.model('ir.date.lock').create({
      model: conditionalLine, date: 'day', period: selector, message,
      when: "record.invoice_id.title == 'Posted'",
    });
    const row = await root.model(conditionalLine).create({
      company_id: company, branch, day: '2026-01-15', invoice_id: parent.ids[0], amount: 100,
    });
    await root.model(period).browse(month).write({ closed: true });
    await expect(parent.write({ title: 'Draft' })).rejects.toThrow(message);
    await expect(row.write({ amount: 200 })).rejects.toThrow(message);
    expect((await parent.read(['title']))[0]!.title).toBe('Posted');
    expect((await row.read(['amount']))[0]!.amount).toBe(100);
    await root.model(period).browse(month).write({ closed: false });
    await parent.write({ title: 'Draft' });
    await root.model(period).browse(month).write({ closed: true });
    await expect(parent.write({ title: 'Posted' })).rejects.toThrow(message);
    await row.write({ amount: 200 });
    expect((await row.read(['amount']))[0]!.amount).toBe(200);
    await lock.unlink();
  });

  it('checks both states of a local period condition and permits writes when both are false', async () => {
    const branch = '08211';
    const month = await newPeriod(company, branch, '2026-01-01', '2026-02-01');
    const input = { company_id: company, branch, day: '2026-01-15', amount: 100 };
    const lock = await root.model('ir.date.lock').create({
      model: conditionalLine, date: 'day', period: selector, message,
      when: 'active_lock == true and abs(amount) > 0',
    });
    const active = await root.model(conditionalLine).create({ ...input, active_lock: true });
    const inactive = await root.model(conditionalLine).create(input);
    await root.model(period).browse(month).write({ closed: true });
    const createOutcome = await root.model(conditionalLine).create([
      { ...input, amount: 101 },
      { ...input, amount: 102, active_lock: 'yes' },
    ])
      .then(() => 'created', (error: Error) => error.message);
    expect(createOutcome).toBe(message);
    expect((await root.model(conditionalLine).search([['branch', '=', branch], ['amount', 'in', [101, 102]]])).ids).toEqual([]);
    await expect(active.write({ active_lock: false, amount: 200 })).rejects.toThrow(message);
    await expect(inactive.write({ active_lock: true, amount: 200 })).rejects.toThrow(message);
    await expect(inactive.write({ active_lock: 'yes' })).rejects.toThrow(message);
    await inactive.write({ amount: 200 });
    expect((await active.read(['active_lock', 'amount']))[0]).toMatchObject({ active_lock: true, amount: 100 });
    expect((await inactive.read(['active_lock', 'amount']))[0]).toMatchObject({ active_lock: false, amount: 200 });
    await lock.unlink();
  });

  it('rolls back a create when an on-create automation activates the condition in a closed period', async () => {
    const branch = '08213';
    const month = await newPeriod(company, branch, '2026-01-01', '2026-02-01', true);
    const lineModel = root.model(conditionalLine);
    const input = { company_id: company, branch, day: '2026-01-15', active_lock: false };
    const lock = await root.model('ir.date.lock').create({
      model: conditionalLine, date: 'day', period: selector, message, when: 'active_lock == true',
    });
    await new ServerActionService(root).define({
      key: 'period.activate_line', model: conditionalLine, type: 'update_record', values: { active_lock: 'true' },
    });
    await new AutomationRuleService(root).define({
      key: 'period.activate_line_on_create', model: conditionalLine, trigger: 'on_create',
      filter: [['branch', '=', branch]], action: 'period.activate_line',
    });
    try {
      const result = await lineModel.create(input).then(() => 'created', (error: Error) => error.message);
      expect(result).toContain(message);
      expect((await lineModel.search([['branch', '=', branch]])).ids).toEqual([]);

      await root.model(period).browse(month).write({ closed: false });
      const row = await lineModel.create(input);
      expect((await row.read(['active_lock']))[0]!.active_lock).toBe(true);
    } finally {
      await lock.unlink();
    }
  });

  it('checks both states across two many2one hops and includes stored value companies', async () => {
    const branch = '08212';
    await newPeriod(company, branch, '2026-01-01', '2026-02-01');
    const month = await newPeriod(other, branch, '2026-01-01', '2026-02-01');
    const posted = await root.model(header).create({ ...values('2026-01-15', branch), title: 'Posted' });
    const draft = await create(header, { ...values('2026-01-15', branch), title: 'Draft' });
    const bridge = await root.model(selectorLink).create({ header_id: posted.ids[0] });
    const lock = await root.model('ir.date.lock').create({
      model: conditionalLine, date: 'day', period: selector, message,
      when: "selector_id.header_id.title == 'Posted'",
    });
    const row = await otherCompanyRoot.model(conditionalLine).create({
      company_id: company, branch, day: '2026-01-15', selector_id: bridge.ids[0], company_note: 'Stored in B',
    });
    await root.model(period).browse(month).write({ closed: true });
    await expect(posted.write({ title: 'Draft' })).rejects.toThrow(message);
    await expect(bridge.write({ header_id: draft })).rejects.toThrow(message);
    await expect(posted.unlink()).rejects.toThrow(message); // The intermediate FK would be cleared.
    await expect(row.write({ company_note: 'Changed' })).rejects.toThrow(message);
    await root.model(period).browse(month).write({ closed: false });
    await bridge.write({ header_id: draft });
    await root.model(period).browse(month).write({ closed: true });
    await expect(bridge.write({ header_id: posted.ids[0] })).rejects.toThrow(message);
    await expect(root.model(header).browse(draft).write({ title: 'Posted' })).rejects.toThrow(message);
    await lock.unlink();
  });

  it('also applies to transition writes made by a button', async () => {
    const buttons = new ButtonService(user);
    await expect(buttons.execute(doc, [janDoc], { action: 'period_post' })).rejects.toThrow(message);
    expect((await root.model(doc).browse(janDoc).read(['state']))[0]!.state).toBe('draft');
    const openDoc = await create(doc, values('2026-02-01'));
    await buttons.execute(doc, [openDoc], { action: 'period_post' });
    expect((await root.model(doc).browse(openDoc).read(['state']))[0]!.state).toBe('posted');
    const feb = await root.model(period).search([['company_id', '=', company], ['branch', '=', '00000'], ['start', '=', '2026-02-01']]);
    await feb.write({ closed: true });
    await expect(user.model(doc).browse(openDoc).write({ title: 'Wrong' })).rejects.toThrow(message);
  });

  it('refuses missing or overlapping rows and validates the selector definition', async () => {
    const createDocument = () => user.model(doc).create(values('2026-01-01', '00002'));
    await expect(createDocument()).rejects.toThrow('Exactly one matching accounting period');
    await newPeriod(company, '00002', '2026-01-01', '2026-02-01');
    await newPeriod(company, '00002', '2026-01-01', '2026-03-01');
    await expect(createDocument()).rejects.toThrow('Exactly one matching accounting period');
    await expect(create('ir.date.lock', {
      model: doc, date: 'day', period: { ...selector, branchField: 'company_id' },
    })).rejects.toThrow('period fields must be distinct');
  });

  it('allows only a missing row with explicit opt-in, respecting conditions and company scope', async () => {
    const branch = '08321';
    const scoped = { company_id: company, branch, day: '2026-06-15' };
    const definition = { model: conditionalLine, date: 'day', message, when: 'active_lock == true' };
    await expect(root.model('ir.date.lock').create({
      ...definition, period: { ...selector, missing: true },
    })).rejects.toThrow('period missing must be "allow" or "reject"');
    const rules = root.model('ir.date.lock');
    const allow = await rules.create({ ...definition, period: { ...selector, missing: 'allow' } });
    const records = root.model(conditionalLine);
    // A closed row for the same branch and month at another company does not apply.
    await newPeriod(other, branch, '2026-06-01', '2026-07-01', true);
    const record = await records.create({ ...scoped, active_lock: true });
    await record.write({ amount: 25 });
    await (await records.create({ ...scoped, active_lock: true })).unlink();
    // A successful optional check must never satisfy another rule requiring a matching row.
    const strict = await rules.create({ ...definition, period: { ...selector, missing: 'reject' } });
    await expect(record.write({ amount: 50 })).rejects.toThrow('Exactly one matching accounting period is required');
    await strict.unlink();
    const closed = await newPeriod(company, branch, '2026-06-01', '2026-07-01', true);
    const excluded = await records.create(scoped);
    await excluded.write({ amount: 10 });
    await expect(excluded.write({ active_lock: true })).rejects.toThrow(message);
    await expect(record.write({ active_lock: false })).rejects.toThrow(message);
    await expect(record.unlink()).rejects.toThrow(message);
    const duplicate = await newPeriod(company, branch, '2026-06-13', '2026-07-01');
    await expect(records.create({ ...scoped, active_lock: true })).rejects.toThrow('Exactly one matching accounting period is required');
    await root.model(period).browse([closed, duplicate]).unlink();
    await allow.unlink();
  });

  it('refuses ORM-managed and computed period selectors directly and through many2one', async () => {
    const path = 'header_id';
    const nested = { ...selector, company: `${path}.company_id`, branch: `${path}.branch` };
    for (const date of ['write_date', 'create_date', 'write_uid', 'create_uid', 'id', '__last_update']) {
      const managed = new RegExp(`ORM-managed field '\\S+\\.${date}'`);
      await expect(create('ir.date.lock', { model: header, date, period: selector })).rejects.toThrow(managed);
      await expect(create('ir.date.lock', { model: selectorLink, date: `${path}.${date}`, period: nested })).rejects.toThrow(managed);
    }
    await expect(create('ir.date.lock', {
      model: header, date: 'day', period: { ...selector, branch: 'parent_path' },
    })).rejects.toThrow(/ORM-managed field .*\.parent_path/);
    await expect(create('ir.date.lock', {
      model: selectorLink, date: `${path}.day`, period: { ...nested, branch: `${path}.parent_path` },
    })).rejects.toThrow(/ORM-managed field .*\.parent_path/);
    await expect(create('ir.date.lock', {
      model: selectorLink, date: 'write_uid.day', period: nested,
    })).rejects.toThrow(/ORM-managed field .*\.write_uid/);
    for (const date of ['stored_day', 'virtual_day']) {
      await expect(create('ir.date.lock', { model: header, date, period: selector })).rejects.toThrow(/plain stored fields/);
      await expect(create('ir.date.lock', { model: selectorLink, date: `${path}.${date}`, period: nested })).rejects.toThrow(/plain stored fields/);
    }
  });

  it('refuses changing a period selector to an ORM-managed field and keeps the saved policy', async () => {
    const nested = { ...selector, company: 'header_id.company_id', branch: 'header_id.branch' };
    const lock = await root.model('ir.date.lock').create({
      model: selectorLink, date: 'header_id.day', period: nested,
    });
    await expect(lock.write({ date: 'header_id.write_date' })).rejects.toThrow(/ORM-managed field .*\.write_date/);
    await expect(lock.write({ period: { ...nested, branch: 'header_id.parent_path' } })).rejects.toThrow(/ORM-managed field .*\.parent_path/);
    expect((await lock.read(['date', 'period']))[0]).toMatchObject({ date: 'header_id.day', period: nested });
    await lock.unlink();
  });

  it('fails closed when persisted period metadata loads an ORM-managed selector', async () => {
    const branch = '08300';
    await newPeriod(company, branch, '2026-01-01', '2026-02-01');
    const source = await create(header, { company_id: company, branch, day: '2026-01-15' });
    const link = await root.model(selectorLink).create({ header_id: source });
    const nested = { ...selector, company: 'header_id.company_id', branch: 'header_id.branch' };
    const lock = await root.model('ir.date.lock').create({ model: selectorLink, date: 'header_id.day', period: nested });
    for (const [date, periodSpec, error] of [
      ['header_id.write_date', nested, /Date lock policy .* is unusable .*ORM-managed field .*\.write_date/],
      ['header_id.day', { ...nested, branch: 'header_id.parent_path' }, /Date lock policy .* is unusable .*ORM-managed field .*\.parent_path/],
    ] as const) {
      // Simulate metadata persisted before validation tightened, then rebuild the policy index.
      await tenant.driver.query({
        text: 'UPDATE ir_date_lock SET "date" = $1, period = $2::jsonb WHERE id = $3',
        params: [date, JSON.stringify(periodSpec), lock.ids[0]],
      });
      await tenant.registry.reload();
      await expect(link.write({ header_id: source })).rejects.toThrow(error);
    }
    await lock.write({ date: 'header_id.day', period: nested });
    await link.write({ header_id: source });
    await lock.unlink();
  });

  it('still allows legacy hard and soft lock dates on ORM-managed timestamps', async () => {
    for (const values of [
      { date: 'write_date', hard: "'2026-01-01'" },
      { date: 'create_date', soft: "'2026-01-01'" },
    ]) {
      const lock = await root.model('ir.date.lock').create({ model: header, when: 'write_date != null', ...values });
      await lock.unlink();
    }
  });

  it('rejects period conditions that rely on managed fields, computed fields or ambient state', async () => {
    const rule = { model: conditionalLine, date: 'day', period: selector };
    const invalid = [
      ['write_date != null', /ORM-managed field .*\.write_date/],
      ['record.invoice_id.parent_path != null', /ORM-managed field .*\.parent_path/],
      ['invoice_id.write_uid.name == null', /ORM-managed field .*\.write_uid/],
      ['selector_id.header_id.stored_day != null', /plain stored fields/],
      ['invoice_id.virtual_day != null', /plain stored fields/],
      ['company_note != null', /plain stored fields/],
      ["today == '2026-01-15'", /cannot read 'today'/],
      ["context.lang == 'en_US'", /cannot read 'context'/],
      ["rule_lookup('test_period.period', company_id, branch, 'vat', day) != null", /cannot call 'rule_lookup'/],
      ['record != null', /must name explicit record fields/],
    ] as const;
    for (const [when, error] of invalid) {
      await expect(create('ir.date.lock', { ...rule, when })).rejects.toThrow(error);
    }
    const lock = await root.model('ir.date.lock').create({ ...rule, when: 'false' });
    try {
      await expect(lock.write({ when: invalid[1][0] })).rejects.toThrow(invalid[1][1]);
      expect((await lock.read(['when']))[0]!.when).toBe('false');
      await tenant.driver.query({
        text: 'UPDATE ir_date_lock SET "when" = $1 WHERE id = $2', params: [invalid[1][0], lock.ids[0]],
      });
      await tenant.registry.reload();
      await expect(root.model(conditionalLine).create({
        company_id: company, branch: '08210', day: '2026-01-15',
      })).rejects.toThrow(/Date lock policy .* is unusable .*ORM-managed field .*\.parent_path/);
    } finally {
      await lock.unlink();
    }
  });

  it('can follow the company relation for a branch value while using its id as the owner', async () => {
    await newPeriod(company, 'company-default', '2026-01-01', '2026-02-01');
    await newPeriod(company, 'First company', '2026-01-01', '2026-02-01', true);
    await create('ir.date.lock', {
      model: doc, date: 'day', message, when: "branch == 'company-default'",
      period: { ...selector, branch: 'company_id.name' },
    });
    await expect(user.model(doc).create(values('2026-01-01', 'company-default'))).rejects.toThrow(message);
  });

  it('checks a datetime by its UTC day on create and write', async () => {
    await newPeriod(company, '01000', '2026-01-01', '2026-02-01', true);
    await newPeriod(company, '01000', '2026-02-01', '2026-03-01');
    await create('ir.date.lock', { model: timed, date: 'instant', period: selector, message });
    const values = { company_id: company, branch: '01000' };
    const utcJanuary = '2026-02-01T00:30:00+07:00';
    const utcFebruary = '2026-01-31T18:30:00-07:00';
    await expect(user.model(timed).create({ ...values, instant: utcJanuary })).rejects.toThrow(message);
    const open = await user.model(timed).create({ ...values, instant: utcFebruary });
    await expect(open.write({ instant: utcJanuary })).rejects.toThrow(message);
    expect((await open.read(['instant']))[0]!.instant).toEqual(new Date('2026-02-01T01:30:00.000Z'));
  });

  it('blocks SET NULL and cascading deletes for closed periods and allows the same changes for open periods', async () => {
    const branch = '02000';
    const month = await newPeriod(company, branch, '2026-01-01', '2026-02-01');
    await newPeriod(company, branch, '2026-02-01', '2026-03-01');
    const nullable = await create(master, { name: 'Referenced by closed document' });
    const deleteRoot = await create(master, { name: 'Cascade root' });
    const bridge = await create(intermediate, { master_id: deleteRoot });
    const closed = await create(doc, { ...values('2026-01-25', branch), nullable_id: nullable, cascading_id: bridge });
    await root.model(period).browse(month).write({ closed: true });
    await expect(user.model(master).browse(nullable).unlink()).rejects.toThrow(message);
    await expect(root.model(intermediate).browse(bridge).unlink()).rejects.toThrow(message);
    await expect(user.model(master).browse(deleteRoot).unlink()).rejects.toThrow(message);
    expect((await root.model(doc).browse(closed).read(['nullable_id', 'cascading_id']))[0])
      .toMatchObject({ nullable_id: nullable, cascading_id: bridge });
    expect(await root.model(master).browse([nullable, deleteRoot]).read(['id'])).toHaveLength(2);

    const removable = await create(master, { name: 'References in open periods' });
    const openBridge = await create(intermediate, { master_id: removable });
    const cleared = await create(doc, { ...values('2026-02-01', branch), nullable_id: removable });
    const deleted = await create(doc, { ...values('2026-02-01', branch), cascading_id: openBridge });
    await user.model(master).browse(removable).unlink();
    expect((await root.model(doc).browse(cleared).read(['nullable_id']))[0]!.nullable_id).toBeNull();
    expect((await root.model(doc).search([['id', '=', deleted]])).ids).toEqual([]);
  });

  it('checks the company of the stored value before its foreign key clears it', async () => {
    const branch = '03000';
    await newPeriod(company, branch, '2026-01-01', '2026-02-01');
    const valueCompanyMonth = await newPeriod(other, branch, '2026-01-01', '2026-02-01');
    const reference = await create(master, { name: 'Stored for the second company' });
    const owner = await create(doc, values('2026-01-15', branch));
    const document = otherCompanyRoot.model(doc).browse(owner);
    await document.write({ company_master_id: reference });
    await root.model(period).browse(valueCompanyMonth).write({ closed: true });

    await expect(user.model(master).browse(reference).unlink()).rejects.toBeInstanceOf(AccessError);
    await expect(root.model(master).browse(reference).unlink()).rejects.toThrow(message);
    expect((await document.read(['company_master_id']))[0]!.company_master_id).toBe(reference);
    expect(await root.model(master).browse(reference).read(['id'])).toHaveLength(1);

    await root.model(period).browse(valueCompanyMonth).write({ closed: false });
    await root.model(master).browse(reference).unlink();
    expect((await document.read(['company_master_id']))[0]!.company_master_id).toBeNull();
    expect((await root.model(master).search([['id', '=', reference]])).ids).toEqual([]);
  });

  it('protects the document when deleting a many2many target would remove its link', async () => {
    const branch = '04000';
    const month = await newPeriod(company, branch, '2026-01-01', '2026-02-01');
    const linked = await create(master, { name: 'Linked tag' });
    const retained = await create(master, { name: 'Retained tag' });
    const owner = await create(doc, { ...values('2026-01-15', branch), tags: [linked, retained] });
    const document = user.model(doc).browse(owner);
    await root.model(period).browse(month).write({ closed: true });
    await expect(user.model(master).browse(linked).unlink()).rejects.toThrow(message);
    expect((await document.read(['tags']))[0]!.tags).toEqual([linked, retained]);

    await root.model(period).browse(month).write({ closed: false });
    await user.model(master).browse(linked).unlink();
    expect((await document.read(['tags']))[0]!.tags).toEqual([retained]);
    expect((await root.model(master).search([['id', '=', linked]])).ids).toEqual([]);
  });

  it('checks documents whose company-dependent values would disappear when a company is deleted', async () => {
    const branch = '05000';
    await newPeriod(company, branch, '2026-01-01', '2026-02-01');
    const toDelete = await create('res.company', { name: 'Company storing a document value' });
    const month = await newPeriod(toDelete, branch, '2026-01-01', '2026-02-01');
    const owner = await create(doc, values('2026-01-15', branch));
    const document = tenant.env({ uid: 1, companyIds: [toDelete] }).model(doc).browse(owner);
    await document.write({ company_note: 'Company-specific note' });
    await root.model(period).browse(month).write({ closed: true });
    await expect(root.model('res.company').browse(toDelete).unlink()).rejects.toThrow(message);
    expect((await document.read(['company_note']))[0]!.company_note).toBe('Company-specific note');
    expect(await root.model('res.company').browse(toDelete).read(['id'])).toHaveLength(1);

    await root.model(period).browse(month).write({ closed: false });
    await root.model('res.company').browse(toDelete).unlink();
    expect((await root.model('res.company').search([['id', '=', toDelete]])).ids).toEqual([]);
    expect((await root.model(period).search([['id', '=', month]])).ids).toEqual([]);
    expect(await root.model(doc).browse(owner).read(['id'])).toHaveLength(1);
  });

  it('guards direct company-value creates, writes and clears using the storage company', async () => {
    const branch = '06000';
    await newPeriod(company, branch, '2026-01-01', '2026-02-01');
    const month = await newPeriod(other, branch, '2026-01-01', '2026-02-01');
    const documents = otherCompanyRoot.model(doc);
    const draft = { ...values('2026-01-15', branch), company_note: 'Original' };
    const posted = await documents.create(draft);
    await root.model(period).browse(month).write({ closed: true });
    await expect(documents.create(draft)).rejects.toThrow(message);
    await expect(posted.write({ company_note: 'Changed' })).rejects.toThrow(message);
    await expect(posted.write({ company_note: null })).rejects.toThrow(message);
    expect((await posted.read(['company_note']))[0]!.company_note).toBe('Original');
    await root.model(period).browse(month).write({ closed: false });
    await posted.write({ company_note: null });
    expect((await posted.read(['company_note']))[0]!.company_note).toBeNull();
  });

  it('keeps existing company values in open periods when moving the owner date alone', async () => {
    const branch = '07100';
    for (const owner of [company, other]) {
      await newPeriod(owner, branch, '2026-01-01', '2026-02-01');
      await newPeriod(owner, branch, '2026-02-01', '2026-03-01');
    }
    const docInB = await otherCompanyRoot.model(doc).create({ ...values('2026-01-15', branch), company_note: 'January' });
    const owner = root.model(doc).browse([...docInB.ids]);
    const months = await root.model(period).search([['company_id', '=', other], ['branch', '=', branch]], { order: 'start asc' });
    const [january, february] = months.ids;
    await root.model(period).browse(january!).write({ closed: true });
    await expect(owner.write({ day: '2026-02-15' })).rejects.toThrow(message);
    await root.model(period).browse(january!).write({ closed: false });
    await root.model(period).browse(february!).write({ closed: true });
    await expect(owner.write({ day: '2026-02-15' })).rejects.toThrow(message);
    expect((await owner.read(['day']))[0]!.day).toEqual(new Date('2026-01-15'));
    await root.model(period).browse(february!).write({ closed: false });
    await owner.write({ day: '2026-02-15' });
    expect((await docInB.read(['day', 'company_note']))[0]).toMatchObject({ day: new Date('2026-02-15'), company_note: 'January' });
  });

  it('checks existing company values when changing the document owner company', async () => {
    const branch = '07200';
    const newOwner = await create('res.company', { name: 'Destination owner' });
    await newPeriod(company, branch, '2026-01-01', '2026-02-01');
    await newPeriod(newOwner, branch, '2026-01-01', '2026-02-01');
    const month = await newPeriod(other, branch, '2026-01-01', '2026-02-01');
    const docInB = await otherCompanyRoot.model(doc).create({ ...values('2026-01-15', branch), company_note: 'Stored in B' });
    const owner = root.model(doc).browse([...docInB.ids]);
    await root.model(period).browse(month).write({ closed: true });
    await expect(owner.write({ company_id: newOwner })).rejects.toThrow(message);
    expect((await owner.read(['company_id']))[0]!.company_id).toBe(company);

    await root.model(period).browse(month).write({ closed: false });
    await owner.write({ company_id: newOwner });
    expect((await docInB.read(['company_id', 'company_note']))[0]).toMatchObject({ company_id: newOwner, company_note: 'Stored in B' });
  });

  it('rejects moving and writing a company value together when its previous period is closed', async () => {
    const branch = '07300';
    for (const owner of [company, other]) await newPeriod(owner, branch, '2026-02-01', '2026-03-01');
    await newPeriod(company, branch, '2026-01-01', '2026-02-01');
    const oldMonth = await newPeriod(other, branch, '2026-01-01', '2026-02-01');
    const invoice = await otherCompanyRoot.model(doc).create({ ...values('2026-01-15', branch), company_note: '42' });
    const withoutValue = await otherCompanyRoot.model(doc).create(values('2026-01-15', branch));
    await root.model(period).browse(oldMonth).write({ closed: true });
    const update = { day: '2026-02-15', company_note: '43' };
    await expect(invoice.write(update)).rejects.toThrow(message);
    await expect(withoutValue.write(update)).rejects.toThrow(message);
    expect((await invoice.read(['day', 'company_note']))[0]).toMatchObject({ day: new Date('2026-01-15'), company_note: '42' });
    await root.model(period).browse(oldMonth).write({ closed: false });
    await invoice.write(update);
    expect((await invoice.read(['day', 'company_note']))[0]).toMatchObject({ ...update, day: new Date(update.day) });
  });

  it('rejects owner unlink while its stored company value is in a closed period', async () => {
    const branch = '07400';
    await newPeriod(company, branch, '2026-01-01', '2026-02-01');
    const month = await newPeriod(other, branch, '2026-01-01', '2026-02-01');
    const cascadeRoot = await create(master, { name: 'Company value owner cascade root' });
    const bridge = await create(intermediate, { master_id: cascadeRoot });
    const invoice = await otherCompanyRoot.model(doc).create({
      ...values('2026-01-15', branch), company_note: 'Keep the stored value', cascading_id: bridge,
    });
    const owner = root.model(doc).browse([...invoice.ids]);
    await root.model(period).browse(month).write({ closed: true });
    await expect(owner.unlink()).rejects.toThrow(message);
    await expect(root.model(master).browse(cascadeRoot).unlink()).rejects.toThrow(message);
    expect((await invoice.read(['company_note']))[0]!.company_note).toBe('Keep the stored value');
    await root.model(period).browse(month).write({ closed: false });
    await owner.unlink();
    expect((await root.model(doc).search([['id', 'in', [...invoice.ids]]])).ids).toEqual([]);
  });

  it('checks explicitly copied company values as a create and does not copy side-table values by default', async () => {
    const branch = '07500';
    await newPeriod(company, branch, '2026-01-01', '2026-02-01');
    const month = await newPeriod(other, branch, '2026-01-01', '2026-02-01');
    const invoice = await otherCompanyRoot.model(doc).create({ ...values('2026-01-15', branch), company_note: 'Source value' });
    await root.model(period).browse(month).write({ closed: true });
    await expect(invoice.copy({ company_note: 'Explicit value' })).rejects.toThrow(message);
    expect((await (await invoice.copy()).read(['company_note']))[0]!.company_note).toBe('Default note');
    await root.model(period).browse(month).write({ closed: false });
    expect((await (await invoice.copy({ company_note: 'Explicit value' })).read(['company_note']))[0]!.company_note).toBe('Explicit value');
    expect((await invoice.read(['company_note']))[0]!.company_note).toBe('Source value');
  });

  it('applies only the configured create or write operation to the company value upsert', async () => {
    for (const op of ['create', 'write'] as const) {
      const branch = op === 'create' ? '06100' : '06200';
      await newPeriod(company, branch, '2026-01-01', '2026-02-01');
      const month = await newPeriod(other, branch, '2026-01-01', '2026-02-01');
      await create('ir.date.lock', { model: delegated, date: 'day', period: selector, when: `branch == '${branch}'`, ops: [op], message });
      const draft = { name: 'Delegated', company_id: company, branch, day: '2026-01-15', company_note: 'Stored' };
      const docs = otherCompanyRoot.model(delegated);
      const existing = await docs.create(draft);
      await root.model(period).browse(month).write({ closed: true });
      if (op === 'create') {
        await expect(docs.create(draft)).rejects.toThrow(message);
        await existing.write({ company_note: 'Write allowed' });
      } else {
        await docs.create(draft);
        await expect(existing.write({ company_note: 'Write refused' })).rejects.toThrow(message);
      }
    }
  });

  it('checks the actual company selected after a delegated write changes the primary company', async () => {
    const branch = '06300';
    await newPeriod(company, branch, '2026-01-01', '2026-02-01');
    const month = await newPeriod(other, branch, '2026-01-01', '2026-02-01', true);
    await create('ir.date.lock', { model: delegated, date: 'day', period: selector, when: `branch == '${branch}'`, message });
    const groups = (await root.model('res.groups').search([['code', 'in', ['base.group_system', 'base.group_erp_manager', 'base.group_user']]])).ids;
    const uid = await create('res.users', {
      name: 'Company changer', login: 'period_company_changer', company_id: company, company_ids: [company, other], group_ids: [...groups],
    });
    const invoice = await create(delegated, { name: 'Before automation', company_id: company, branch, day: '2026-01-15' });
    const rule = await create('ir.rule', { name: 'Inactive cache refresh fixture', model_name: doc, active: false });
    await new ServerActionService(root).define({ key: 'period.switch_company', model: master, type: 'script', code: `
      env.model('res.users').write([${uid}], { company_id: ${other} });
      env.model('ir.rule').write([${rule}], { name: 'Period security reloaded' });
    ` });
    await new AutomationRuleService(root).define({ key: 'period.switch_company_on_write', model: master,
      trigger: 'on_write', filter: [['name', '=', 'Change company']], action: 'period.switch_company' });

    const change = { name: 'Change company', company_note: 'Stored after automation' };
    await expect(tenant.env({ uid }).model(delegated).browse(invoice).write(change)).rejects.toThrow(message);
    expect((await root.model('res.users').browse(uid).read(['company_id']))[0]!.company_id).toBe(company);
    expect((await root.model(delegated).browse(invoice).read(['name']))[0]!.name).toBe('Before automation');

    await root.model(period).browse(month).write({ closed: false });
    await tenant.env({ uid }).model(delegated).browse(invoice).write(change);
    expect((await root.model('res.users').browse(uid).read(['company_id']))[0]!.company_id).toBe(other);
    expect((await otherCompanyRoot.model(delegated).browse(invoice).read(['company_note']))[0]!.company_note).toBe(change.company_note);
    expect((await tenant.env({ uid: 1, companyIds: [company] }).model(delegated).browse(invoice).read(['company_note']))[0]!.company_note).toBeNull();
  });

  it('protects closed documents when linking, unlinking, clearing or replacing from the tag side', async () => {
    const month = await newPeriod(company, '07000', '2026-01-01', '2026-02-01');
    const first = await create(doc, values('2026-01-15', '07000'));
    const second = await create(doc, values('2026-01-16', '07000'));
    const tag = await user.model(master).create({ name: 'Tag', documents: [first] });
    await root.model(period).browse(month).write({ closed: true });
    for (const command of [
      { op: 'unlink', id: first }, { op: 'link', id: second }, { op: 'clear' }, { op: 'set', ids: [second] },
    ]) {
      await expect(tag.write({ documents: [command] })).rejects.toThrow(message);
      expect((await tag.read(['documents']))[0]!.documents).toEqual([first]);
    }
    await expect(user.model(master).create({ name: 'New tag', documents: [second] })).rejects.toThrow(message);
    await root.model(period).browse(month).write({ closed: false });
    await tag.write({ documents: [second] });
    expect((await user.model(doc).browse(first).read(['tags']))[0]!.tags).toEqual([]);
    expect((await user.model(doc).browse(second).read(['tags']))[0]!.tags).toEqual(tag.ids);
  });
});
