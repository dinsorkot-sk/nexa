import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ModuleCatalog, baseModule, type ModuleManifest, type TenantHandle } from '../../src/index.js';
import { DateLockError } from '../../src/policy/index.js';
import { TransitionService } from '../../src/policy/transition.js';
import type { PgTenantManager } from '../../src/tenant/pg.js';
import { gate, pgManager, pgUrl, settledWithin } from './helpers.js';

const period = 'pg_period.period';
const doc = 'pg_period.doc';
const line = 'pg_period.line';
const master = 'pg_period.master';
const message = 'งวดภาษีนี้ปิดแล้ว';
const manifest: ModuleManifest = {
  name: 'pg_period', version: '1.0.0', depends: ['base'],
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
      tags: { type: 'many2many', comodel: master, relationTable: 'pg_period_doc_tags', column1: 'doc_id', column2: 'tag_id' },
      company_master_id: { type: 'many2one', comodel: master, companyDependent: true },
    } },
    { name: master, origin: 'module', fields: {
      name: { type: 'char' },
      documents: { type: 'many2many', comodel: doc, relationTable: 'pg_period_doc_tags', column1: 'tag_id', column2: 'doc_id' },
    } },
    { name: line, origin: 'module', fields: {
      invoice_id: { type: 'many2one', comodel: doc, required: true },
      company_note: { type: 'char', companyDependent: true },
    } },
  ],
};

describe.skipIf(!pgUrl)('real PostgreSQL: period lock vs posting', () => {
  let manager: PgTenantManager;
  let tenant: TenantHandle;
  let company: number;
  const env = () => tenant.env({ uid: 1 });
  const create = async (model: string, values: Record<string, unknown>) => (await env().model(model).create(values)).ids[0]!;
  const fixture = async (branch: string) => {
    const keys = { company_id: company, branch };
    const id = await create(period, { ...keys, start: '2026-01-01', end: '2026-02-01' });
    const invoice = await create(doc, { ...keys, day: '2026-01-29', title: 'Original' });
    return { id, invoice };
  };

  beforeAll(async () => {
    manager = pgManager({ catalog: new ModuleCatalog([baseModule, manifest]) });
    tenant = await manager.create('periodlock', ['pg_period']);
    company = await create('res.company', { name: 'Period test company' });
    await create('ir.lifecycle', { model: doc, state_field: 'state', initial_state: 'draft' });
    await create('ir.transition', { model: doc, key: 'post', from: ['draft'], to: 'posted' });
    await create('ir.date.lock', {
      model: doc, date: 'day', message,
      period: { model: period, company: 'company_id', branch: 'branch', branchField: 'branch', fromField: 'start', toField: 'end', closedField: 'closed' },
    });
    await create('ir.date.lock', {
      model: line, date: 'invoice_id.day', message,
      period: { model: period, company: 'invoice_id.company_id', branch: 'invoice_id.branch', branchField: 'branch',
        fromField: 'start', toField: 'end', closedField: 'closed' },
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

  it('waits for a period close before clearing a company-dependent foreign key', async () => {
    const { id, invoice } = await fixture('00004');
    const reference = await create(master, { name: 'Per-company reference' });
    const document = tenant.env({ uid: 1, companyIds: [company] }).model(doc).browse(invoice);
    await document.write({ company_master_id: reference });

    const entered = gate();
    const release = gate();
    const closer = env();
    const closing = closer.transaction(async () => {
      await closer.model(period).browse(id).write({ closed: true });
      entered.open();
      await release.wait;
    });
    await entered.wait;
    const deletion = env().model(master).browse(reference).unlink();
    try {
      expect(await settledWithin(deletion, 400)).toBe('pending');
    } finally {
      release.open();
      await closing;
    }
    expect(await settledWithin(deletion, 5_000)).toMatchObject({ ok: false, error: { message } });
    expect((await document.read(['company_master_id']))[0]!.company_master_id).toBe(reference);

    await env().model(period).browse(id).write({ closed: false });
    await env().model(master).browse(reference).unlink();
    const refreshed = tenant.env({ uid: 1, companyIds: [company] }).model(doc).browse(invoice);
    expect((await refreshed.read(['company_master_id']))[0]!.company_master_id).toBeNull();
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

  it('waits for a successful post to commit before the same period can close', async () => {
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
    const closing = env().model(period).browse(id).write({ closed: true });
    try {
      expect(await settledWithin(closing, 400)).toBe('pending');
    } finally {
      release.open();
      await posting;
    }
    await closing;
    expect((await env().model(doc).browse(invoice).read(['state']))[0]!.state).toBe('posted');
    expect((await env().model(period).browse(id).read(['closed']))[0]!.closed).toBe(true);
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
