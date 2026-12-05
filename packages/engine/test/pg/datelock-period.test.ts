import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { AccessError, ConcurrencyError, ModuleCatalog, baseModule, type ModuleManifest, type TenantHandle } from '../../src/index.js';
import { DateLockError } from '../../src/policy/index.js';
import { TransitionService } from '../../src/policy/transition.js';
import type { PgTenantManager } from '../../src/tenant/pg.js';
import { gate, pgManager, pgUrl, settledWithin } from './helpers.js';

const period = 'pg_period.period';
const doc = 'pg_period.doc';
const line = 'pg_period.line';
const master = 'pg_period.master';
const calendarGroup = 'pg_period.calendar_group';
const restrictedCalendar = 'pg_period.restricted_calendar';
const sharedReference = 'pg_period.shared_reference';
const message = 'งวดภาษีนี้ปิดแล้ว';
const selector = { model: period, company: 'company_id', branch: 'branch', branchField: 'branch',
  fromField: 'start', toField: 'end', closedField: 'closed' };
const strictBranches = "branch in ['00120', '00121']";
const manifest: ModuleManifest = {
  name: 'pg_period', version: '1.0.0', depends: ['base'],
  models: [
    { name: period, origin: 'module', fields: {
      company_id: { type: 'many2one', comodel: 'res.company', required: true, ondelete: 'cascade' },
      branch: { type: 'char', required: true }, start: { type: 'date', required: true },
      end: { type: 'date', required: true }, closed: { type: 'boolean', default: false, required: true },
      stage: { type: 'selection', selection: [['open', 'Open'], ['closed', 'Closed']], default: 'open' },
      close_number: { type: 'char' },
      calendar_id: { type: 'many2one', comodel: master, ondelete: 'cascade' },
      restricted_calendar_id: { type: 'many2one', comodel: restrictedCalendar, ondelete: 'restrict' },
    } },
    { name: doc, origin: 'module', fields: {
      company_id: { type: 'many2one', comodel: 'res.company', required: true },
      branch: { type: 'char', required: true }, day: { type: 'date', required: true },
      state: { type: 'selection', selection: [['draft', 'Draft'], ['posted', 'Posted']], default: 'draft' },
      title: { type: 'char' },
      tags: { type: 'many2many', comodel: master, relationTable: 'pg_period_doc_tags', column1: 'doc_id', column2: 'tag_id' },
      company_master_id: { type: 'many2one', comodel: master, companyDependent: true },
      shared_reference_id: { type: 'many2one', comodel: sharedReference, companyDependent: true },
      optional_period_id: { type: 'many2one', comodel: period, ondelete: 'set null' },
      cascade_period_id: { type: 'many2one', comodel: period, ondelete: 'cascade' },
    } },
    { name: master, origin: 'module', fields: {
      name: { type: 'char' },
      stage: { type: 'selection', selection: [['open', 'Open'], ['closed', 'Closed']], default: 'open' },
      periods: { type: 'one2many', comodel: period, inverseName: 'calendar_id' },
      documents: { type: 'many2many', comodel: doc, relationTable: 'pg_period_doc_tags', column1: 'tag_id', column2: 'doc_id' },
    } },
    { name: calendarGroup, origin: 'module', fields: {
      calendars: { type: 'many2many', comodel: master },
    } },
    { name: restrictedCalendar, origin: 'module', fields: {
      name: { type: 'char' },
      stage: { type: 'selection', selection: [['open', 'Open'], ['closed', 'Closed']], default: 'open' },
      periods: { type: 'one2many', comodel: period, inverseName: 'restricted_calendar_id' },
    } },
    { name: sharedReference, origin: 'module', fields: { name: { type: 'char' } } },
    { name: line, origin: 'module', fields: {
      invoice_id: { type: 'many2one', comodel: doc, required: true },
      company_note: { type: 'char', companyDependent: true },
      optional_period_id: { type: 'many2one', comodel: period, ondelete: 'set null' },
      cascade_period_id: { type: 'many2one', comodel: period, ondelete: 'cascade' },
    } },
  ],
};

describe.skipIf(!pgUrl)('real PostgreSQL: period lock vs posting', () => {
  let manager: PgTenantManager;
  let tenant: TenantHandle;
  let company: number;
  const env = () => tenant.env({ uid: 1 });
  const create = async (model: string, values: Record<string, unknown>) => (await env().model(model).create(values)).ids[0]!;
  const january = { start: '2026-01-01', end: '2026-02-01' };
  const fixture = async (branch: string) => {
    const keys = { company_id: company, branch };
    const id = await create(period, { ...keys, ...january });
    const invoice = await create(doc, { ...keys, day: '2026-01-29', title: 'Original' });
    return { id, invoice };
  };

  beforeAll(async () => {
    manager = pgManager({ catalog: new ModuleCatalog([baseModule, manifest]) });
    tenant = await manager.create('periodlock', ['pg_period']);
    company = await create('res.company', { name: 'Period test company' });
    await create('ir.lifecycle', { model: doc, state_field: 'state', initial_state: 'draft' });
    await create('ir.transition', { model: doc, key: 'post', from: ['draft'], to: 'posted' });
    await create('ir.lifecycle', { model: period, state_field: 'stage', initial_state: 'open', engine_fields: ['close_number'] });
    await create('ir.transition', { model: period, key: 'close', from: ['open'], to: 'closed',
      effects: [{ type: 'set', values: { closed: 'true' } }] });
    await create('ir.lifecycle', { model: master, state_field: 'stage', initial_state: 'open',
      locks: [{ states: ['closed'], writable: [] }] });
    await create('ir.transition', { model: master, key: 'close_children', from: ['open'], to: 'closed',
      effects: [{ type: 'child_set', field: 'periods', values: { closed: 'true' } }] });
    await create('ir.lifecycle', { model: restrictedCalendar, state_field: 'stage', initial_state: 'open' });
    await create('ir.transition', { model: restrictedCalendar, key: 'close_children', from: ['open'], to: 'closed',
      effects: [{ type: 'child_set', field: 'periods', values: { closed: 'true' } }] });
    await create('ir.date.lock', {
      model: doc, date: 'day', message, when: `!(${strictBranches})`, period: { ...selector, missing: 'allow' },
    });
    await create('ir.date.lock', {
      model: doc, date: 'day', message, when: strictBranches, period: selector,
    });
    await create('ir.date.lock', {
      model: line, date: 'invoice_id.day', message,
      period: { model: period, company: 'invoice_id.company_id', branch: 'invoice_id.branch', branchField: 'branch',
        fromField: 'start', toField: 'end', closedField: 'closed', missing: 'allow' },
    });
  });
  afterAll(async () => { await manager?.closeAll(); });

  it('serializes a parent date move with closure of a line value-company period', async () => {
    const branch = '00009';
    const { invoice } = await fixture(branch);
    const valueCompany = await create('res.company', { name: 'Company storing a line value' });
    const month = await create(period, { company_id: valueCompany, branch, start: '2026-01-01', end: '2026-02-01' });
    for (const owner of [company, valueCompany]) {
      await create(period, { company_id: owner, branch, start: '2026-02-01', end: '2026-03-01' });
    }
    const own = tenant.env({ uid: 1, companyIds: [valueCompany] });
    const first = await own.model(line).create({ invoice_id: invoice, company_note: 'First protected value' });
    await own.model(line).create({ invoice_id: invoice, company_note: 'Second protected value' });
    const entered = gate();
    const release = gate();
    const closer = env();
    const closing = closer.transaction(async () => {
      await closer.model(period).browse(month).write({ closed: true });
      entered.open();
      await release.wait;
    });
    await entered.wait;
    const parent = env().model(doc).browse(invoice);
    const moving = parent.write({ day: '2026-02-15' });
    try {
      expect(await settledWithin(moving, 400)).toBe('pending');
    } finally {
      release.open();
      await closing;
    }
    expect(await settledWithin(moving, 5_000)).toMatchObject({ ok: false, error: { message } });
    expect((await parent.read(['day']))[0]!.day).toEqual(new Date('2026-01-29'));
    await env().model(period).browse(month).write({ closed: false });
    await parent.write({ day: '2026-02-15' });
    expect((await parent.read(['day']))[0]!.day).toEqual(new Date('2026-02-15'));
    expect((await first.read(['company_note']))[0]!.company_note).toBe('First protected value');
  });

  it('serializes a parent condition change with closure of a line value-company period', async () => {
    const branch = '00010';
    const { invoice } = await fixture(branch);
    const valueCompany = await create('res.company', { name: 'Company storing a conditional line value' });
    const month = await create(period, { company_id: valueCompany, branch, start: '2026-01-01', end: '2026-02-01' });
    const lock = await env().model('ir.date.lock').create({
      model: line, date: 'invoice_id.day', message,
      period: { model: period, company: 'invoice_id.company_id', branch: 'invoice_id.branch', branchField: 'branch',
        fromField: 'start', toField: 'end', closedField: 'closed' },
      when: "invoice_id.title == 'Original'",
    });
    const own = tenant.env({ uid: 1, companyIds: [valueCompany] });
    await own.model(line).create({ invoice_id: invoice, company_note: 'Protected value' });
    const entered = gate();
    const release = gate();
    const closer = env();
    const closing = closer.transaction(async () => {
      await closer.model(period).browse(month).write({ closed: true });
      entered.open();
      await release.wait;
    });
    await entered.wait;
    const parent = env().model(doc).browse(invoice);
    const renaming = parent.write({ title: 'Changed' });
    try {
      expect(await settledWithin(renaming, 400)).toBe('pending');
    } finally {
      release.open();
      await closing;
    }
    expect(await settledWithin(renaming, 5_000)).toMatchObject({ ok: false, error: { message } });
    expect((await parent.read(['title']))[0]!.title).toBe('Original');
    await env().model(period).browse(month).write({ closed: false });
    await parent.write({ title: 'Changed' });
    await lock.unlink();
  });

  it('checks a many2many link before the database cascades its deletion', async () => {
    const { id, invoice } = await fixture('00005');
    const linked = await create(master, { name: 'Linked tag' });
    const document = env().model(doc).browse(invoice);
    await document.write({ tags: [linked] });
    await env().model(period).browse(id).write({ closed: true });
    await expect(env().model(master).browse(linked).unlink()).rejects.toThrow(message);
    expect((await env().model(doc).browse(invoice).read(['tags']))[0]!.tags).toEqual([linked]);

    await env().model(period).browse(id).write({ closed: false });
    await env().model(master).browse(linked).unlink();
    expect((await env().model(doc).browse(invoice).read(['tags']))[0]!.tags).toEqual([]);
  });

  it('checks the reverse many2many write before removing a link', async () => {
    const { id, invoice } = await fixture('00007');
    const tag = await env().model(master).create({ name: 'Reverse link', documents: [invoice] });
    await env().model(period).browse(id).write({ closed: true });
    await expect(tag.write({ documents: [] })).rejects.toThrow(message);
    expect((await env().model(master).browse([...tag.ids]).read(['documents']))[0]!.documents).toEqual([invoice]);
    await env().model(period).browse(id).write({ closed: false });
    await tag.write({ documents: [] });
    expect((await env().model(doc).browse(invoice).read(['tags']))[0]!.tags).toEqual([]);
  });

  it('checks the affected company period before deleting the company and its stored values', async () => {
    const branch = '00006';
    const { invoice } = await fixture(branch);
    const toDelete = await create('res.company', { name: 'Company storing a value' });
    const month = await create(period, { company_id: toDelete, branch, start: '2026-01-01', end: '2026-02-01' });
    const reference = await create(master, { name: 'Per-company reference' });
    const document = tenant.env({ uid: 1, companyIds: [toDelete] }).model(doc).browse(invoice);
    await document.write({ company_master_id: reference });
    await env().model(period).browse(month).write({ closed: true });
    await expect(document.write({ company_master_id: null })).rejects.toThrow(message);
    await expect(env().model('res.company').browse(toDelete).unlink()).rejects.toThrow(message);
    expect((await document.read(['company_master_id']))[0]!.company_master_id).toBe(reference);

    await env().model(period).browse(month).write({ closed: false });
    await env().model('res.company').browse(toDelete).unlink();
    expect((await env().model('res.company').search([['id', '=', toDelete]])).ids).toEqual([]);
    expect((await env().model(doc).browse(invoice).read(['id']))[0]!.id).toBe(invoice);
  });

  it('checks the old value-company period before shifting the date or deleting the owner', async () => {
    const branch = '00008';
    const { invoice } = await fixture(branch);
    const valueCompany = await create('res.company', { name: 'Storage company' });
    const month = await create(period, { company_id: valueCompany, branch, start: '2026-01-01', end: '2026-02-01' });
    for (const owner of [company, valueCompany]) {
      await create(period, { company_id: owner, branch, start: '2026-02-01', end: '2026-03-01' });
    }
    const reference = await create(master, { name: 'Original reference' });
    const stored = tenant.env({ uid: 1, companyIds: [valueCompany] }).model(doc).browse(invoice);
    await stored.write({ company_master_id: reference });
    await env().model(period).browse(month).write({ closed: true });
    await expect(stored.write({ day: '2026-02-10', company_master_id: null })).rejects.toThrow(message);
    await expect(env().model(doc).browse(invoice).unlink()).rejects.toThrow(message);
    expect((await stored.read(['day', 'company_master_id']))[0]).toMatchObject({ day: new Date('2026-01-29'), company_master_id: reference });
    await env().model(period).browse(month).write({ closed: false });
    await stored.write({ day: '2026-02-10', company_master_id: null });
    await env().model(doc).browse(invoice).unlink();
    expect((await env().model(doc).search([['id', '=', invoice]])).ids).toEqual([]);
  });

  it.each([
    { model: master, field: 'company_master_id', branch: '00004', bounded: true },
    { model: sharedReference, field: 'shared_reference_id', branch: '00149', bounded: false },
  ])('protects a company-dependent foreign key during a period close ($model)', async ({ model, field, branch, bounded }) => {
    const { id, invoice } = await fixture(branch);
    const reference = await create(model, { name: 'Per-company reference' });
    const document = tenant.env({ uid: 1, companyIds: [company] }).model(doc).browse(invoice);
    await document.write({ [field]: reference });

    const entered = gate();
    const release = gate();
    const closer = env();
    const closing = closer.transaction(async () => {
      await closer.model(period).browse(id).write({ closed: true });
      entered.open();
      await release.wait;
    });
    await entered.wait;
    const remove = () => env().model(model).browse(reference).unlink();
    const removing = remove();
    try {
      if (bounded) expect(await settledWithin(removing, 800)).toMatchObject({ ok: false, error: expect.any(ConcurrencyError) });
      else expect(await settledWithin(removing, 400)).toBe('pending');
    } finally {
      release.open();
      await closing;
    }
    if (bounded) await expect(remove()).rejects.toThrow(message);
    else await expect(removing).rejects.toThrow(message);
    expect((await document.read([field]))[0]![field]).toBe(reference);

    await env().model(period).browse(id).write({ closed: false });
    await remove();
    const refreshed = tenant.env({ uid: 1, companyIds: [company] }).model(doc).browse(invoice);
    expect((await refreshed.read([field]))[0]![field]).toBeNull();
  });

  it('waits for an in-flight close, then rejects a transition or direct edit', async () => {
    const { id, invoice } = await fixture('00000');
    const pendingEdit = await create(doc, { company_id: company, branch: '00000', day: '2026-01-30', title: 'Original' });
    const entered = gate();
    const release = gate();
    const closer = env();
    const closing = closer.transaction(async () => {
      await closer.model(period).browse(id).write({ closed: true });
      entered.open();
      await release.wait;
    });
    await entered.wait;
    const posting = new TransitionService(env()).run(doc, [invoice], 'post');
    const editing = env().model(doc).browse(pendingEdit).write({ title: 'Wrong' });
    try {
      expect(await Promise.all([settledWithin(posting, 400), settledWithin(editing, 400)])).toEqual(['pending', 'pending']);
    } finally {
      release.open();
      await closing;
    }
    const outcomes = await Promise.all([settledWithin(posting, 5_000), settledWithin(editing, 5_000)]);
    for (const outcome of outcomes) {
      expect(outcome).toMatchObject({ ok: false, error: expect.any(DateLockError) });
      expect(outcome).toMatchObject({ error: { message } });
    }
    expect((await env().model(doc).browse(invoice).read(['state', 'title']))[0]).toMatchObject({ state: 'draft', title: 'Original' });
    expect((await env().model(doc).browse(pendingEdit).read(['title']))[0]!.title).toBe('Original');
  });

  it('retries closure after a successful post commits', async () => {
    const { id, invoice } = await fixture('00001');
    const entered = gate();
    const release = gate();
    const poster = env();
    const posting = poster.transaction(async () => {
      await new TransitionService(poster).run(doc, [invoice], 'post');
      entered.open();
      await release.wait;
    });
    await entered.wait;
    const close = () => env().model(period).browse(id).write({ closed: true });
    try {
      expect(await settledWithin(close(), 800)).toMatchObject({ ok: false, error: expect.any(ConcurrencyError) });
    } finally {
      release.open();
      await posting;
    }
    await close();
    expect((await env().model(doc).browse(invoice).read(['state']))[0]!.state).toBe('posted');
    expect((await env().model(period).browse(id).read(['closed']))[0]!.closed).toBe(true);
  });

  it('waits for the first closed period to commit and refuses the concurrent post', async () => {
    const keys = { company_id: company, branch: '00111' };
    const invoice = await create(doc, { ...keys, day: '2026-01-29' });
    const entered = gate();
    const release = gate();
    const closer = env();
    const inserting = closer.transaction(async () => {
      await closer.model(period).create({ ...keys, ...january, closed: true });
      entered.open();
      await release.wait;
    });
    await Promise.race([entered.wait, inserting]);
    const posting = new TransitionService(env()).run(doc, [invoice], 'post');
    try {
      expect(await settledWithin(posting, 400)).toBe('pending');
    } finally {
      release.open();
      await inserting;
    }
    expect(await settledWithin(posting, 5_000)).toMatchObject({ ok: false, error: { message } });
    expect((await env().model(doc).browse(invoice).read(['state']))[0]!.state).toBe('draft');
  });

  it('retries creation of the first closed period after a post commits', async () => {
    const keys = { company_id: company, branch: '00112' };
    const invoice = await create(doc, { ...keys, day: '2026-01-29' });
    const entered = gate();
    const release = gate();
    const poster = env();
    const posting = poster.transaction(async () => {
      await new TransitionService(poster).run(doc, [invoice], 'post');
      entered.open();
      await release.wait;
    });
    await Promise.race([entered.wait, posting]);
    const insert = () => create(period, { ...keys, ...january, closed: true });
    try {
      expect(await settledWithin(insert(), 800)).toMatchObject({ ok: false, error: expect.any(ConcurrencyError) });
    } finally {
      release.open();
      await posting;
    }
    const closed = await insert();
    expect((await env().model(doc).browse(invoice).read(['state']))[0]!.state).toBe('posted');
    expect((await env().model(period).browse(closed).read(['closed']))[0]!.closed).toBe(true);
    await expect(create(doc, { ...keys, day: '2026-01-30' })).rejects.toThrow(message);
  });

  it('refuses a missing row if the transaction cannot read a fresh snapshot after waiting', async () => {
    const snapshot = env();
    await expect(snapshot.transaction(async () => {
      await tenant.driver.query({ text: 'SET TRANSACTION ISOLATION LEVEL REPEATABLE READ', params: [] });
      await snapshot.model(doc).create({ company_id: company, branch: '00113', day: '2026-01-29' });
    })).rejects.toThrow('Accounting period locks require read committed isolation');
  });

  it.each([
    { operation: 'insert', leader: 'closer', branch: '00120' },
    { operation: 'move', leader: 'closer', branch: '00121' },
    { operation: 'insert', leader: 'poster', branch: '00122' },
    { operation: 'move', leader: 'poster', branch: '00123' },
  ])('serializes an overlapping closed period ($operation, $leader first)', async ({ operation, leader, branch }) => {
    const { invoice } = await fixture(branch);
    const outside = await fixture(`9${branch.slice(1)}`);
    const sourceBranch = `8${branch.slice(1)}`;
    const source = operation === 'move'
      ? await create(period, { company_id: company, branch: sourceBranch, start: '2026-02-01', end: '2026-03-01', closed: true })
      : undefined;
    const sourceInvoice = operation === 'move' && leader === 'poster'
      ? await create(doc, { company_id: company, branch: sourceBranch, day: '2026-01-29' })
      : undefined;
    const close = async (actor: ReturnType<typeof env>) => {
      const values = { company_id: company, branch, ...january, closed: true };
      if (source === undefined) await actor.model(period).create(values);
      else await actor.model(period).browse(source).write(values);
    };
    const post = (actor: ReturnType<typeof env>, id = invoice) => new TransitionService(actor).run(doc, [id], 'post');
    const entered = gate();
    const release = gate();
    const firstActor = env();
    const first = firstActor.transaction(async () => {
      await (leader === 'closer' ? close(firstActor) : post(firstActor));
      entered.open();
      await release.wait;
      if (sourceInvoice !== undefined) await post(firstActor, sourceInvoice);
    });
    await Promise.race([entered.wait, first]);
    const second = leader === 'closer' ? post(env()) : close(env());
    try {
      if (leader === 'closer') {
        expect(await settledWithin(second, 400)).toBe('pending');
        expect(await settledWithin(post(env(), outside.invoice), 5_000)).toMatchObject({ ok: true });
      } else {
        expect(await settledWithin(second, 800)).toMatchObject({ ok: false, error: expect.any(ConcurrencyError) });
      }
    } finally {
      release.open();
      expect(await settledWithin(first, 5_000)).toMatchObject({ ok: true });
    }
    const outcome = await settledWithin(second, 5_000);
    if (leader === 'closer') {
      expect(outcome).toMatchObject({ ok: false, error: { message: 'Exactly one matching accounting period is required' } });
    } else await close(env());
    expect((await env().model(doc).browse(invoice).read(['state']))[0]!.state).toBe(leader === 'closer' ? 'draft' : 'posted');
  });

  it.each(['transition', 'optimistic'] as const)('does not deadlock a multi-post when closing via %s', async (method) => {
    const branch = method === 'transition' ? '00124' : '00125';
    const { id, invoice } = await fixture(branch);
    const next = await create(doc, { company_id: company, branch, day: '2026-02-15' });
    const [stamp] = await env().model(period).browse(id).read(['write_date']);
    const snapshot = (stamp!.write_date as Date).toISOString();
    const entered = gate();
    const release = gate();
    const poster = env();
    const posting = poster.transaction(async () => {
      const service = new TransitionService(poster);
      await service.run(doc, [invoice], 'post');
      entered.open();
      await release.wait;
      await service.run(doc, [next], 'post');
    });
    await Promise.race([entered.wait, posting]);
    const closer = env();
    const close = () => method === 'transition'
      ? new TransitionService(closer).run(period, [id], 'close')
      : closer.model(period).browse(id).write({ closed: true }, { checkWriteDate: { [id]: snapshot } });
    try {
      expect(await settledWithin(close(), 800)).toMatchObject({ ok: false, error: expect.any(ConcurrencyError) });
    } finally {
      release.open();
    }
    expect(await settledWithin(posting, 5_000)).toMatchObject({ ok: true });
    await close();
    expect((await env().model(doc).browse([invoice, next]).read(['state'])).map(row => row.state)).toEqual(['posted', 'posted']);
    expect((await closer.model(period).browse(id).read(['closed']))[0]!.closed).toBe(true);
  });

  it.each([
    { first: 'post', branch: '00136', operation: 'close' },
    { first: 'lock', branch: '00137', operation: 'close' },
    { first: 'post', branch: '00138', operation: 'move' },
    { first: 'lock', branch: '00139', operation: 'move' },
  ])('bounds an exclusive $operation against a multi-post ($first first)', async ({ first, branch, operation }) => {
    const { id, invoice } = await fixture(branch);
    const next = await create(doc, { company_id: company, branch, day: '2026-01-30' });
    const draft = await create(doc, { company_id: company, branch, day: '2026-01-31' });
    const source = operation === 'move'
      ? await create(period, { company_id: company, branch: `8${branch.slice(1)}`, ...january, closed: true })
      : id;
    const poster = env();
    const closer = env();
    const postedFirst = gate();
    const lockedSecond = gate();
    const runClose = gate();
    const mutate = () => operation === 'move'
      ? closer.model(period).browse(source).write({ branch })
      : new TransitionService(closer).run(period, [source], 'close');
    const startPosting = () => poster.transaction(async () => {
      const transition = new TransitionService(poster);
      await transition.run(doc, [invoice], 'post');
      postedFirst.open();
      await lockedSecond.wait;
      await transition.run(doc, [next], 'post');
    });
    const startClosing = () => closer.transaction(async () => {
      await closer.model(doc).browse(next).lock();
      lockedSecond.open();
      await runClose.wait;
      await mutate();
    });
    const lead = first === 'post' ? startPosting() : startClosing();
    const entered = first === 'post' ? postedFirst : lockedSecond;
    await Promise.race([entered.wait, lead]);
    const follower = first === 'post' ? startClosing() : startPosting();
    const closing = first === 'post' ? follower : lead;
    const posting = first === 'post' ? lead : follower;
    const outcome = settledWithin(closing, 800);
    try {
      await Promise.race([postedFirst.wait, posting]);
      await Promise.race([lockedSecond.wait, closing]);
    } finally {
      runClose.open();
    }
    // The conflicting advisory call is never enqueued, so PostgreSQL cannot
    // return a deadlock error for it. A failed close rolls back the outer row lock.
    const result = await outcome;
    expect(result).toMatchObject({ ok: false, error: expect.any(ConcurrencyError) });
    if (result === 'pending' || result.ok) throw new Error('Expected a bounded exclusive lock conflict');
    expect((result.error as Error).cause).toBeUndefined();
    expect(await settledWithin(posting, 5_000)).toMatchObject({ ok: true });
    expect((await env().model(doc).browse([invoice, next]).read(['state'])).map(row => row.state)).toEqual(['posted', 'posted']);
    await mutate();
    expect((await env().model(period).browse(source).read(['branch', 'closed']))[0]).toMatchObject({ branch, closed: true });
    await expect(new TransitionService(env()).run(doc, [draft], 'post')).rejects
      .toThrow(operation === 'move' ? 'Exactly one matching accounting period is required' : message);
    expect((await env().model(doc).browse(draft).read(['state']))[0]!.state).toBe('draft');
  });

  it.each([
    { operation: 'cascade', first: 'poster', branch: '00141' },
    { operation: 'cascade', first: 'calendar', branch: '00142' },
    { operation: 'child_set', first: 'poster', branch: '00143' },
    { operation: 'child_set', first: 'calendar', branch: '00144' },
    { operation: 'one2many', first: 'poster', branch: '00145' },
    { operation: 'many2many', first: 'poster', branch: '00146' },
    { operation: 'child_set_restrict', first: 'poster', branch: '00147' },
    { operation: 'one2many_restrict', first: 'poster', branch: '00148' },
    { operation: 'hook_restrict', first: 'poster', branch: '00150' },
  ])('bounds the first parent row lock for $operation ($first first)', async ({ operation, first, branch }) => {
    const { id, invoice } = await fixture(branch);
    const values = { company_id: company, branch, day: '2026-01-30' };
    const next = await create(doc, values);
    const draft = await create(doc, values);
    const restricted = operation.endsWith('_restrict');
    const calendarModel = restricted ? restrictedCalendar : master;
    const calendar = await create(calendarModel, restricted ? {} : { name: 'Calendar' });
    await env().model(period).browse(id).write({ [restricted ? 'restricted_calendar_id' : 'calendar_id']: calendar });
    const group = operation === 'many2many' ? await create(calendarGroup, { calendars: [calendar] }) : undefined;
    const parentModel = group === undefined ? calendarModel : calendarGroup;
    const parentId = group ?? calendar;
    if (operation === 'hook_restrict') {
      const action = 'pg.period.hook';
      await create('ir.actions.server', { key: action, name: 'Close from a parent write', model_name: calendarModel, type: 'script',
        code: `env.model(${JSON.stringify(period)}).write([${id}], { closed: true })` });
      await create('ir.automation', { key: action, model_name: calendarModel, trigger: 'on_change_fields',
        trigger_field_names: 'name', filter_domain: JSON.stringify([['id', '=', calendar]]), action });
    }
    const poster = env();
    const closer = env();
    const parent = closer.model(parentModel).browse(parentId);
    const [version] = await parent.read(['write_date']);
    const opts = { checkWriteDate: { [parentId]: version!.write_date as Date } };
    const change = { periods: [{ op: 'update', id, values: { closed: true } }] };
    const mutate = async () => {
      if (operation === 'cascade') await parent.unlink();
      else if (operation.startsWith('child_set')) await new TransitionService(closer).run(calendarModel, [calendar], 'close_children');
      else if (operation === 'hook_restrict') await parent.write({ name: 'Close from hook' }, opts);
      else if (group === undefined) await parent.write(change, opts);
      else await parent.write({ calendars: [{ op: 'update', id: calendar, values: change }] }, opts);
    };
    const posterReady = gate();
    const calendarReady = gate();
    const contend = gate();
    const startPosting = () => poster.transaction(async () => {
      await poster.model(parentModel).browse(parentId).lock();
      const svc = new TransitionService(poster);
      await svc.run(doc, [invoice], 'post');
      posterReady.open();
      await calendarReady.wait;
      await svc.run(doc, [next], 'post');
    });
    const startMutating = () => closer.transaction(async () => {
      await closer.model(doc).browse(next).lock();
      calendarReady.open();
      await contend.wait;
      await mutate();
    });
    const lead = first === 'poster' ? startPosting() : startMutating();
    const leadingGate = first === 'poster' ? posterReady : calendarReady;
    await Promise.race([leadingGate.wait, lead]);
    const follower = first === 'poster' ? startMutating() : startPosting();
    const posting = first === 'poster' ? lead : follower;
    const mutating = first === 'poster' ? follower : lead;
    const outcome = settledWithin(mutating, 800);
    try {
      await Promise.race([posterReady.wait, posting]);
      await Promise.race([calendarReady.wait, mutating]);
    } finally {
      contend.open();
    }
    const result = await outcome;
    expect(result).toMatchObject({ ok: false, error: { cause: { code: '55P03', message: expect.stringContaining('lock timeout') } } });
    if (result === 'pending' || result.ok) throw new Error('Expected a timeout on the first parent row');
    expect(result.error).toBeInstanceOf(ConcurrencyError);
    expect(await settledWithin(posting, 5_000)).toMatchObject({ ok: true });
    expect((await env().model(doc).browse([invoice, next]).read(['state'])).map(row => row.state)).toEqual(['posted', 'posted']);
    expect((await env().model(period).browse(id).read(['closed']))[0]?.closed).toBe(false);
    if (operation === 'cascade') {
      await closer.transaction(async () => {
        await mutate();
        await closer.model(period).create({ company_id: company, branch, ...january, closed: true });
      });
      expect((await env().model(period).search([['id', '=', id]])).ids).toEqual([]);
    } else {
      await mutate();
      expect((await env().model(period).browse(id).read(['closed']))[0]?.closed).toBe(true);
    }
    await expect(new TransitionService(env()).run(doc, [draft], 'post')).rejects.toThrow(message);
    expect((await env().model(doc).browse(draft).read(['state']))[0]?.state).toBe('draft');
  });

  it('retains the timeout while the outer transaction holds an exclusive key and reverts it on rollback', async () => {
    const { id, invoice } = await fixture('00140');
    const actor = env();
    const readTimeout = async () => (await tenant.driver.query<{ value: string }>({
      text: "SELECT current_setting('lock_timeout') AS value", params: [],
    }))[0]!.value;
    const close = () => new TransitionService(actor).run(period, [id], 'close');
    const rollback = new Error('Roll back the test savepoint');
    await actor.transaction(async () => {
      await tenant.driver.query({ text: "SET LOCAL lock_timeout = '250ms'", params: [] });
      await new TransitionService(actor).run(doc, [invoice], 'post');
      expect(await readTimeout()).toBe('250ms');
      await expect(actor.transaction(async () => {
        await close();
        expect(await readTimeout()).toBe('50ms');
        throw rollback;
      })).rejects.toBe(rollback);
      expect(await readTimeout()).toBe('250ms');
      await close();
      expect(await readTimeout()).toBe('50ms');
    });
  });

  it('rolls back a period transition when its sequence update would wait for a poster', async () => {
    const { id, invoice } = await fixture('00135');
    const code = 'pg.period.close';
    const sequence = await create('ir.sequence', { name: 'Period close', code, implementation: 'no_gap', padding: 2 });
    await create('ir.transition', { model: period, key: 'close_numbered', from: ['open'], to: 'closed',
      effects: [{ type: 'sequence', field: 'close_number', code: JSON.stringify(code) }, { type: 'set', values: { closed: 'true' } }] });
    const entered = gate();
    const release = gate();
    const poster = env();
    const posting = poster.transaction(async () => {
      await poster.model('ir.sequence').browse(sequence).lock();
      entered.open();
      await release.wait;
      await new TransitionService(poster).run(doc, [invoice], 'post');
    });
    await Promise.race([entered.wait, posting]);
    const closer = env();
    const calendar = closer.model(period).browse(id);
    const close = () => new TransitionService(closer).run(period, [id], 'close_numbered');
    try {
      const outcome = await settledWithin(close(), 5_000);
      expect(outcome).toMatchObject({ ok: false, error: { cause: { code: '55P03', message: expect.stringContaining('lock timeout') } } });
      if (outcome === 'pending' || outcome.ok) throw new Error('Expected a sequence lock conflict');
      expect(outcome.error).toBeInstanceOf(ConcurrencyError);
      expect((await calendar.read(['stage', 'closed', 'close_number']))[0]).toMatchObject({ stage: 'open', closed: false, close_number: null });
    } finally {
      release.open();
      await posting;
    }
    expect((await env().model(doc).browse(invoice).read(['state']))[0]!.state).toBe('posted');
    await close();
    expect((await calendar.read(['stage', 'closed', 'close_number']))[0]).toMatchObject({ stage: 'closed', closed: true, close_number: '01' });
  });

  it('coordinates deletion of a period through a cascading foreign key', async () => {
    const branch = '00126';
    const { id, invoice } = await fixture(branch);
    const calendar = await create(master, { name: 'Calendar owner' });
    await env().model(period).browse(id).write({ calendar_id: calendar });
    const entered = gate();
    const release = gate();
    const poster = env();
    const posting = poster.transaction(async () => {
      await new TransitionService(poster).run(doc, [invoice], 'post');
      entered.open();
      await release.wait;
    });
    await Promise.race([entered.wait, posting]);
    try {
      await expect(env().model(master).browse(calendar).unlink()).rejects.toThrow('Concurrent period lock conflict');
    } finally {
      release.open();
      await posting;
    }
    await env().model(master).browse(calendar).unlink();
    expect((await env().model(period).search([['id', '=', id]])).ids).toEqual([]);
  });

  it.each([
    { owner: doc, field: 'optional_period_id', branch: '00127' },
    { owner: doc, field: 'cascade_period_id', branch: '00128' },
    { owner: line, field: 'optional_period_id', branch: '00131' },
    { owner: line, field: 'cascade_period_id', branch: '00132' },
  ])('returns a retryable conflict when the poster has the row before unlink ($owner $field)', async ({ owner, field, branch }) => {
    const { id, invoice } = await fixture(branch);
    const reference = owner === doc ? invoice : await create(line, { invoice_id: invoice });
    await env().model(owner).browse(reference).write({ [field]: id });
    const entered = gate();
    const release = gate();
    const poster = env();
    const posting = poster.transaction(async () => {
      // Reproduce the transition's row-first order, pausing before it checks the period.
      await poster.model(doc).browse(invoice).lock();
      entered.open();
      await release.wait;
      await new TransitionService(poster).run(doc, [invoice], 'post');
    });
    await Promise.race([entered.wait, posting]);
    const calendar = env().model(period).browse(id);
    const deleting = calendar.unlink();
    try {
      expect(await settledWithin(deleting, 800)).toMatchObject({
        ok: false, error: { cause: { code: '55P03' } },
      });
      await expect(deleting).rejects.toBeInstanceOf(ConcurrencyError);
    } finally {
      release.open();
      await Promise.allSettled([posting, deleting]);
    }
    await posting;
    const invoiceRecord = env().model(doc).browse(invoice);
    expect((await invoiceRecord.read(['state']))[0]).toMatchObject({ state: 'posted' });
    expect((await env().model(owner).browse(reference).read([field]))[0]).toMatchObject({ [field]: id });
    await calendar.write({ closed: true });
    await expect(calendar.unlink()).rejects.toThrow(message);
    await calendar.write({ closed: false });
    await calendar.unlink();
    const remaining = await env().model(owner).search([['id', '=', reference]]);
    if (field === 'optional_period_id') {
      expect((await remaining.read([field]))[0]).toMatchObject({ [field]: null });
    } else expect(remaining.ids).toEqual([]);
    if (owner === line) expect((await invoiceRecord.read(['state']))[0]).toMatchObject({ state: 'posted' });
  });

  it.each([
    { owner: doc, field: 'optional_period_id', branch: '00129', failure: DateLockError },
    { owner: doc, field: 'cascade_period_id', branch: '00130', failure: AccessError },
    { owner: line, field: 'optional_period_id', branch: '00133', failure: DateLockError },
    { owner: line, field: 'cascade_period_id', branch: '00134', failure: DateLockError },
  ])('refuses the post when unlink has already changed the reference ($owner $field)', async ({ owner, field, branch, failure }) => {
    const { id, invoice } = await fixture(branch);
    const reference = owner === doc ? invoice : await create(line, { invoice_id: invoice });
    await env().model(owner).browse(reference).write({ [field]: id });
    const entered = gate();
    const release = gate();
    const closer = env();
    const deleting = closer.transaction(async () => {
      await closer.model(period).browse(id).unlink();
      await closer.model(period).create({ company_id: company, branch, ...january, closed: true });
      entered.open();
      await release.wait;
    });
    await Promise.race([entered.wait, deleting]);
    const posting = new TransitionService(env()).run(doc, [invoice], 'post');
    try {
      expect(await settledWithin(posting, 400)).toBe('pending');
    } finally {
      release.open();
      await deleting;
    }
    expect(await settledWithin(posting, 5_000)).toMatchObject({ ok: false, error: expect.any(failure) });
    const remaining = await env().model(owner).search([['id', '=', reference]]);
    if (field === 'optional_period_id') {
      expect((await remaining.read([field]))[0]).toMatchObject({ [field]: null });
    } else expect(remaining.ids).toEqual([]);
    if (failure === DateLockError) expect((await env().model(doc).browse(invoice).read(['state']))[0]).toMatchObject({ state: 'draft' });
  });

  it('keeps ordinary lock and searchLocked free of period probes or advisory locks', async () => {
    const id = await create(master, { name: 'Ordinary locking' });
    const query = vi.spyOn(tenant.driver, 'query');
    const actor = env();
    try {
      await actor.transaction(async () => {
        expect(await actor.model(master).browse(id).lock()).toEqual([id]);
        expect((await actor.model(master).searchLocked([['id', '=', id]], { limit: 1 })).ids).toEqual([id]);
      });
      expect(query.mock.calls.some(([sql]) => /ir_date_lock|advisory_xact_lock/.test(sql.text))).toBe(false);
    } finally {
      query.mockRestore();
    }
  });

  it('locks both parents in id order when two transactions reparent lines in opposite directions', async () => {
    const { invoice: low } = await fixture('00002');
    const { invoice: high } = await fixture('00003');
    const left = await create(line, { invoice_id: low });
    const right = await create(line, { invoice_id: high });
    const entered = gate();
    const release = gate();
    const first = env();
    const forward = first.transaction(async () => {
      await first.model(doc).browse(low).lock();
      entered.open();
      await release.wait;
      // Reverse must still be waiting on low, without holding high.
      await first.model(doc).browse(high).lock({ nowait: true });
      await first.model(line).browse(left).write({ invoice_id: high });
    });
    await entered.wait;
    const reverse = env().model(line).browse(right).write({ invoice_id: low });
    try {
      expect(await settledWithin(reverse, 400)).toBe('pending');
    } finally {
      release.open();
      await forward;
    }
    await reverse;
    expect((await env().model(line).browse(left).read(['invoice_id']))[0]!.invoice_id).toBe(high);
    expect((await env().model(line).browse(right).read(['invoice_id']))[0]!.invoice_id).toBe(low);
  });
});
