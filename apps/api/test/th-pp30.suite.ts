import 'reflect-metadata';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { INestApplication } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { ConfigParameterService, type Env } from '@nexa/engine';
import { TENANT_HEADER, UID_HEADER } from '@nexa/shared';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { AppModule } from '../src/app.module';
import { EngineService } from '../src/engine/engine.service';
import { PacksService, parseStarterPack } from '../src/engine/packs.service';

// B3.2 (pack 1.5.0) monthly VAT period, sales/purchase registers and PP.30 preparation data.
// Assumptions pending accountant approval (รอนักบัญชียืนยัน): the document date is the tax point,
// VAT is rounded per line, PP.30 is prepared per branch, and the summary is preparation data,
// not the Revenue Department form.
export function thPp30Suite(pgUrl?: string): void {
  const tenant = 'thpp30';
  let app: INestApplication;
  let base: URL;
  let root: Env;
  let company: number;
  let admin: number;
  let accountant: number;
  let thb: number;
  let buyer: number;
  let revenue: number;
  let receivable: number;
  let bank: number;
  let tax: number;
  let zero: number;
  let legacyInvoice: number;
  let legacy: Record<string, unknown>;
  let legacyItems: Record<string, unknown>[];
  let march: number;

  type Res = { status: number; body: Record<string, unknown> };
  async function call(path: string, body: object, uid = admin): Promise<Res> {
    const response = await fetch(new URL(`/api/${path}`, base), {
      method: 'POST',
      headers: { 'content-type': 'application/json', [TENANT_HEADER]: tenant, [UID_HEADER]: String(uid) },
      body: JSON.stringify(body),
    });
    const text = await response.text();
    return { status: response.status, body: text ? JSON.parse(text) as Record<string, unknown> : {} };
  }
  const ok = async (path: string, body: object, uid = admin) => {
    const res = await call(path, body, uid);
    expect(res.status, `${path} ${JSON.stringify(res.body)}`).toBe(200);
    return res.body;
  };
  const refused = (res: Res, pattern: RegExp, status = 422) => {
    expect(res.status, JSON.stringify(res.body)).toBe(status);
    expect(JSON.stringify(res.body)).toMatch(pattern);
  };
  const find = async (name: string, domain: Parameters<ReturnType<Env['model']>['search']>[0]) => {
    const [id] = (await root.model(name).search(domain)).ids;
    if (!id) throw new Error(`Missing fixture in ${name} for ${JSON.stringify(domain)}`);
    return id;
  };
  const create = async (name: string, values: Record<string, unknown>) => (await root.model(name).create(values)).ids[0]!;
  // a fresh superuser environment per read: the API commits in other environments, and an Env keeps what it read
  const fresh = async () => (await app.get(EngineService).tenant(tenant)).env({ uid: 1 });
  const read = async (name: string, id: number, fields: string[]) => (await (await fresh()).model(name).browse(id).read(fields))[0]!;
  const invoice = (items: Record<string, unknown>[], extra: Record<string, unknown> = {}) => create('x_invoice', {
    x_company_id: company, x_currency_id: thb, x_company_currency_id: thb, x_partner_id: buyer,
    x_receivable_id: receivable, x_user_id: admin, x_date: '2026-03-10', ...extra,
    x_item_ids: items.map((values) => ({ op: 'create', values: { x_account_id: revenue, x_name: 'Service', ...values } })),
  });
  const postInvoice = (id: number, uid = accountant) => call('model/x_invoice/button', { ids: [id], action: 'th_acc.invoice_post' }, uid);
  const purchase = async (values: Record<string, unknown>, uid = accountant) => ((await ok('model/x_purchase_vat/create', { values: {
    x_branch: '00000', x_date: '2026-03-15', x_name: 'SUP-001', x_supplier_name: 'ผู้ขาย จำกัด',
    x_supplier_tax_id: '0105500000009', x_supplier_branch: '00000', x_category: 'standard', x_base: 1000, x_vat: 70, ...values,
  } }, uid)).ids as number[])[0]!;
  const confirm = (id: number, uid = accountant) => call('model/x_purchase_vat/button', { ids: [id], action: 'th_acc.purchase_vat_confirm' }, uid);
  const period = async (name: string, from: string, to: string, branch = '00000') =>
    ((await ok('model/x_tax_period/create', { values: { x_name: name, x_branch: branch, x_date_from: from, x_date_to: to } }, accountant)).ids as number[])[0]!;
  const periodButton = (id: number, action: string, uid = admin) => call('model/x_tax_period/button', { ids: [id], action }, uid);
  const SUMMARY = ['x_sale_standard_base', 'x_sale_standard_vat', 'x_sale_zero_base', 'x_sale_exempt_base', 'x_sale_out_of_scope_base',
    'x_purchase_standard_base', 'x_purchase_standard_vat', 'x_purchase_zero_base', 'x_purchase_exempt_base', 'x_purchase_out_of_scope_base',
    'x_vat_payable', 'x_vat_credit', 'x_unclassified_count', 'x_sale_count', 'x_purchase_count', 'x_summarized', 'x_closed'];
  const LOCKED = /งวดภาษีมูลค่าเพิ่มของบริษัทและสาขานี้ปิดแล้ว/;

  beforeAll(async () => {
    vi.stubEnv('NODE_ENV', 'test');
    vi.stubEnv('NEXA_DEV_AUTH', '1');
    vi.stubEnv('NEXA_DB', pgUrl ? 'postgres' : 'pglite');
    vi.stubEnv('NEXA_DATA_DIR', ':memory:');
    if (pgUrl) vi.stubEnv('NEXA_PG_URL', pgUrl);
    vi.stubEnv('NEXA_TENANTS', tenant);
    vi.stubEnv('NEXA_MODULES', 'base,uom,product,account_core');
    app = await NestFactory.create(AppModule, { logger: false, abortOnError: false });
    await app.listen(0, '127.0.0.1');
    base = new URL(await app.getUrl());
    const engine = app.get(EngineService);
    const handle = await engine.tenant(tenant);
    root = handle.env({ uid: 1 });
    thb = await find('res.currency', [['name', '=', 'THB'], ['active', 'in', [true, false]]]);
    await root.model('res.currency').browse(thb).write({ active: true });
    company = await create('res.company', { name: 'PP30 company', currency_id: thb });
    admin = await find('res.users', [['login', '=', 'admin']]);
    await root.model('res.users').browse(admin).write({ company_id: company, company_ids: [{ op: 'link', id: company }] });

    // Install the real 1.4.0 pack (snapshot before B3.2) and keep tax documents made with it.
    const source = await readFile(join(__dirname, 'fixtures', 'th-accounting-1.4.0.json'), 'utf8');
    const previous = parseStarterPack(source, 'th-accounting-1.4.0.json');
    expect(previous.version).toBe('1.4.0');
    await app.get(PacksService).apply(handle, () => engine.env(tenant, admin, [company]), previous, { company });
    const accountantGroup = await find('res.groups', [['code', '=', 'th_acc.accountant']]);
    const managerGroup = await find('res.groups', [['code', '=', 'th_acc.acc_manager']]);
    await root.model('res.users').browse(admin).write({ group_ids: [{ op: 'link', id: accountantGroup }, { op: 'link', id: managerGroup }] });
    accountant = await create('res.users', {
      name: 'PP30 accountant', login: 'pp30_acct', company_id: company, company_ids: [company], group_ids: [accountantGroup],
    });
    revenue = await find('x_ledger_account', [['x_company_id', '=', company], ['x_code', '=', '4000']]);
    receivable = await find('x_ledger_account', [['x_company_id', '=', company], ['x_code', '=', '1100']]);
    bank = await find('x_ledger_account', [['x_company_id', '=', company], ['x_code', '=', '1000']]);
    tax = await find('account.tax', [['name', '=', 'VAT 7%']]);
    zero = await find('account.tax', [['name', '=', 'VAT 0% (export)']]);
    await root.model('res.company').browse(company).write({ x_vat: '0105500000002', x_branch: '00000' });
    buyer = await create('res.partner', { name: 'Buyer', x_vat: '0105500000001', x_branch: '00000', x_receivable_id: receivable });
    legacyInvoice = await invoice([
      { x_amount: -100, x_tax_id: tax },
      { x_amount: -50, x_vat_category: 'zero' },
      { x_amount: -20, x_vat_category: 'exempt' },
    ], { x_date: '2026-03-05' });
    const first = await postInvoice(legacyInvoice, admin);
    expect(first.status, JSON.stringify(first.body)).toBe(200);
    legacy = await read('x_invoice', legacyInvoice, ['x_name', 'x_state', 'x_posted_branch', 'x_amount_untaxed', 'x_amount_tax', 'x_amount_total', 'x_tax_serial']);
    legacyItems = await root.model('x_invoice_item').searchRead([['x_invoice_id', '=', legacyInvoice]],
      ['x_amount', 'x_role', 'x_posted_vat_category', 'x_vat_base', 'x_vat_amount', 'x_vat_rate'], { order: 'id' });
    expect(legacy).toMatchObject({ x_state: 'posted', x_amount_untaxed: 170, x_amount_tax: 7, x_amount_total: 177 });

    // Upgrade in place to the current pack through the API.
    const upgrade = await call('packs/th_accounting/apply', { params: { company } });
    expect(upgrade.status, JSON.stringify(upgrade.body)).toBe(200);
    expect(upgrade.body).toMatchObject({ created: { models: 2 } });
  }, 300_000);

  afterAll(async () => { await app?.close(); vi.unstubAllEnvs(); });

  describe('B3.2 monthly VAT period and PP.30 preparation (pack 1.5.0)', { timeout: 60_000 }, () => {
    it('upgrades 1.4.0 to 1.5.0 without changing posted documents, and fills their VAT categories', async () => {
      expect(await new ConfigParameterService(root).get('pack.th_accounting.version')).toBe('1.5.0');
      expect(await read('x_invoice', legacyInvoice, Object.keys(legacy))).toEqual(legacy);
      expect(await (await fresh()).model('x_invoice_item').searchRead([['x_invoice_id', '=', legacyInvoice]], Object.keys(legacyItems[0]!), { order: 'id' }))
        .toEqual(legacyItems);
      expect(await read('x_invoice', legacyInvoice, ['x_vat_standard_base', 'x_vat_standard_tax', 'x_vat_zero_base', 'x_vat_exempt_base', 'x_vat_out_of_scope_base', 'x_vat_unclassified_count']))
        .toMatchObject({ x_vat_standard_base: 100, x_vat_standard_tax: 7, x_vat_zero_base: 50, x_vat_exempt_base: 20, x_vat_out_of_scope_base: 0, x_vat_unclassified_count: 0 });
      // applying the same version again changes nothing
      const again = await ok('packs/th_accounting/apply', { params: { company } });
      expect(again).toMatchObject({ created: { models: 0, fields: 0, records: 0, views: 0, menus: 0 } });
      // the head-office series continues after the 1.4.0 invoice
      const next = await invoice([{ x_amount: -10, x_tax_id: tax }], { x_date: '2026-03-06' });
      const nextPosted = await postInvoice(next);
      expect(nextPosted.status, JSON.stringify(nextPosted.body)).toBe(200);
      const serial = (value: unknown) => Number(String(value).match(/(\d+)$/)?.[1]);
      expect(serial((await read('x_invoice', next, ['x_tax_serial'])).x_tax_serial)).toBe(serial(legacy.x_tax_serial) + 1);
    });

    it('declares the period company as restrict, so a company with periods cannot be deleted', async () => {
      const handle = await app.get(EngineService).tenant(tenant);
      const owner = handle.registry.get('x_tax_period').fields.get('x_company_id')!;
      expect(owner).toMatchObject({ type: 'many2one', comodel: 'res.company', ondelete: 'restrict' });
      const other = await create('res.company', { name: 'Period owner', currency_id: thb });
      await create('x_tax_period', { x_name: '2026-01', x_company_id: other, x_branch: '00000', x_date_from: '2026-01-01', x_date_to: '2026-02-01' });
      await expect(root.model('res.company').browse(other).unlink()).rejects.toThrow();
      expect((await root.model('res.company').search([['id', '=', other]])).ids).toEqual([other]);
      // so ordinary partner and company edits do not start the bounded period wait (lock_timeout stays as it was)
      const env = await fresh();
      for (const [model, id] of [['res.partner', buyer], ['res.company', other]] as const) {
        const timeouts = await env.transaction(async (tx) => {
          const show = async () => ((await (tx as unknown as { db: { query: (q: { text: string; params: unknown[] }) => Promise<{ lock_timeout: string }[]> } }).db
            .query({ text: 'SHOW lock_timeout', params: [] }))[0]!.lock_timeout);
          const before = await show();
          await tx.model(model).browse(id).write({ name: `${model} renamed` });
          return [before, await show()];
        });
        expect(timeouts[1], model).toBe(timeouts[0]);
      }
    });

    it('records input VAT by hand, checks it against the dated VAT rule, and freezes it once confirmed', async () => {
      // more than one satang away from 7% is refused
      const wrong = await purchase({ x_base: 1000, x_vat: 70.02 });
      refused(await confirm(wrong), /ต่างจากมูลค่าคูณอัตราภาษีเกิน 0.01 บาท/);
      // one satang of rounding is accepted (assumption pending accountant approval)
      const rounded = await purchase({ x_name: 'SUP-002', x_base: 1000, x_vat: 70.01 });
      expect((await confirm(rounded)).status).toBe(200);
      expect(await read('x_purchase_vat', rounded, ['x_state', 'x_vat_rate', 'x_company_id'])).toMatchObject({ x_state: 'confirmed', x_vat_rate: 7 });
      const exempt = await purchase({ x_name: 'SUP-003', x_category: 'exempt', x_base: 300, x_vat: 5 });
      refused(await confirm(exempt), /ต้องเป็นศูนย์/);
      await ok('model/x_purchase_vat/write', { ids: [exempt], values: { x_vat: 0 } }, accountant);
      expect((await confirm(exempt)).status).toBe(200);
      const badTaxId = await purchase({ x_name: 'SUP-004', x_supplier_tax_id: '123' });
      refused(await confirm(badTaxId), /13 หลัก/);
      // a confirmed entry cannot be edited or deleted; its rule and rate are engine fields
      const edit = await call('model/x_purchase_vat/write', { ids: [rounded], values: { x_vat: 1 } }, accountant);
      expect(edit.status).toBeGreaterThanOrEqual(400);
      expect(edit.status).toBeLessThan(500);
      const drop = await call('model/x_purchase_vat/unlink', { ids: [rounded] }, accountant);
      expect(drop.status).toBeGreaterThanOrEqual(400);
      expect(drop.status).toBeLessThan(500);
      const forged = await call('model/x_purchase_vat/write', { ids: [wrong], values: { x_vat_rate: 7 } }, accountant);
      expect(forged.status).toBeGreaterThanOrEqual(400);
      expect(forged.status).toBeLessThan(500);
      await ok('model/x_purchase_vat/unlink', { ids: [wrong, badTaxId] }, accountant);
    });

    it('summarizes sales and purchases of one month per company and branch, split by VAT category', async () => {
      march = await period('2026-03', '2026-03-01', '2026-04-01');
      const mixed = await invoice([
        { x_amount: -1000, x_tax_id: tax },
        { x_amount: -200, x_tax_id: zero },
        { x_amount: -30, x_vat_category: 'out_of_scope' },
      ], { x_date: '2026-03-20' });
      expect((await postInvoice(mixed)).status).toBe(200);
      // a credit note in the same month reduces sales and output VAT
      const standardLine = await find('x_invoice_item', [['x_invoice_id', '=', mixed], ['x_vat_is_standard', '=', true]]);
      const note = await invoice([{ x_amount: 100, x_tax_id: tax, x_vat_origin_line_id: standardLine }],
        { x_date: '2026-03-25', x_type: 'refund', x_origin_id: mixed, x_reason: 'ส่วนลด' });
      const notePosted = await postInvoice(note);
      expect(notePosted.status, JSON.stringify(notePosted.body)).toBe(200);
      // outside the period: another month, a draft, and another branch's purchase are not counted
      await invoice([{ x_amount: -999, x_tax_id: tax }], { x_date: '2026-03-28' });
      const april = await invoice([{ x_amount: -500, x_tax_id: tax }], { x_date: '2026-04-02' });
      expect((await postInvoice(april)).status).toBe(200);
      await create('x_vat_rule', { x_company_id: company, x_branch: '01002', x_category: 'standard', x_date_from: '2026-01-01', x_date_to: '2027-01-01', x_tax_id: tax });
      const branchPurchase = await purchase({ x_name: 'SUP-B', x_branch: '01002', x_base: 10_000, x_vat: 700 });
      expect((await confirm(branchPurchase)).status).toBe(200);
      await purchase({ x_name: 'SUP-DRAFT', x_base: 5000, x_vat: 350 });

      expect((await periodButton(march, 'th_acc.tax_period_summarize', accountant)).status).toBe(200);
      // sales: 100 + 10 (1.4.0 and upgrade invoices) + 1000 - 100 (credit note) at 7%; purchases: 1000 at 7% (70.01) and 300 exempt
      expect(await read('x_tax_period', march, SUMMARY)).toMatchObject({
        x_sale_standard_base: 1010, x_sale_standard_vat: 70.7, x_sale_zero_base: 250, x_sale_exempt_base: 20, x_sale_out_of_scope_base: 30,
        x_purchase_standard_base: 1000, x_purchase_standard_vat: 70.01, x_purchase_zero_base: 0, x_purchase_exempt_base: 300, x_purchase_out_of_scope_base: 0,
        x_vat_payable: 0.69, x_vat_credit: 0, x_unclassified_count: 0, x_sale_count: 4, x_purchase_count: 2, x_summarized: true, x_closed: false,
      });
      // the branch is a separate period; there, input VAT exceeds output VAT and is a credit
      const branchMarch = await period('2026-03 สาขา 01002', '2026-03-01', '2026-04-01', '01002');
      expect((await periodButton(branchMarch, 'th_acc.tax_period_summarize', accountant)).status).toBe(200);
      expect(await read('x_tax_period', branchMarch, SUMMARY)).toMatchObject({
        x_sale_standard_vat: 0, x_purchase_standard_base: 10_000, x_purchase_standard_vat: 700, x_vat_payable: 0, x_vat_credit: 700, x_purchase_count: 1,
      });
      // the registers are grouped reads per month and category
      const sales = await ok('model/x_invoice/read_group', {
        domain: [['x_state', '=', 'posted'], ['x_posted_branch', '=', '00000'], ['x_date', '>=', '2026-03-01'], ['x_date', '<', '2026-05-01']],
        groupBy: ['x_date:month'], aggregates: [{ field: 'x_vat_standard_base', op: 'sum' }, { field: 'x_vat_standard_tax', op: 'sum' }],
      }, accountant);
      expect(JSON.stringify(sales)).toContain('1010');
      const purchases = await ok('model/x_purchase_vat/read_group', {
        domain: [['x_state', '=', 'confirmed']], groupBy: ['x_branch', 'x_category'], aggregates: [{ field: 'x_vat', op: 'sum' }],
      }, accountant);
      expect(JSON.stringify(purchases)).toContain('700');
    });

    it('refuses a period that is not one calendar month, a 4-digit branch, and a duplicate month', async () => {
      const odd = await period('ผิดรูปแบบ', '2026-05-02', '2026-06-01');
      refused(await periodButton(odd, 'th_acc.tax_period_summarize', accountant), /เริ่มวันที่ 1/);
      const shortBranch = await period('สาขาผิด', '2026-05-01', '2026-06-01', '0001');
      refused(await periodButton(shortBranch, 'th_acc.tax_period_summarize', accountant), /5 หลัก/);
      const duplicate = await call('model/x_tax_period/create', { values: { x_name: 'ซ้ำ', x_branch: '00000', x_date_from: '2026-03-01', x_date_to: '2026-04-01' } }, accountant);
      expect(duplicate.status, JSON.stringify(duplicate.body)).toBeGreaterThanOrEqual(400);
      expect(duplicate.status).toBeLessThan(500);
      await ok('model/x_tax_period/unlink', { ids: [odd, shortBranch] }, admin);
    });

    it('lets only the accounting manager close a month; then its tax documents are locked, other months and branches are not', async () => {
      const draftInMarch = await invoice([{ x_amount: -40, x_tax_id: tax }], { x_date: '2026-03-30' });
      const draftPurchase = await purchase({ x_name: 'SUP-LATE', x_base: 100, x_vat: 7 });
      refused(await periodButton(march, 'th_acc.tax_period_close', accountant), /./, 403);
      expect((await read('x_tax_period', march, ['x_closed'])).x_closed).toBe(false);
      const closed = await periodButton(march, 'th_acc.tax_period_close', admin);
      expect(closed.status, JSON.stringify(closed.body)).toBe(200);
      expect(await read('x_tax_period', march, ['x_closed', 'x_sale_standard_vat'])).toMatchObject({ x_closed: true, x_sale_standard_vat: 70.7 });

      refused(await postInvoice(draftInMarch), LOCKED);
      refused(await confirm(draftPurchase), LOCKED);
      expect((await read('x_invoice', draftInMarch, ['x_state'])).x_state).toBe('draft');
      // drafts in the closed month stay editable; a new draft may be created
      await ok('model/x_invoice/write', { ids: [draftInMarch], values: { x_reason: 'รอเดือนถัดไป' } }, accountant);
      await purchase({ x_name: 'SUP-NEW-DRAFT', x_base: 100, x_vat: 7 });
      // no summary or edit of a closed period by accountants or by the summary button
      refused(await periodButton(march, 'th_acc.tax_period_summarize', accountant), /current state/);
      refused(await periodButton(march, 'th_acc.tax_period_summarize', admin), /current state/);
      const write = await call('model/x_tax_period/write', { ids: [march], values: { x_sale_standard_vat: 0 } }, accountant);
      expect(write.status).toBeGreaterThanOrEqual(400);
      expect(write.status).toBeLessThan(500);
      expect((await read('x_tax_period', march, ['x_sale_standard_vat'])).x_sale_standard_vat).toBe(70.7);

      // another branch of the same month and the next month (no period row yet) stay open
      const otherBranch = await purchase({ x_name: 'SUP-B2', x_branch: '01002', x_base: 100, x_vat: 7 });
      expect((await confirm(otherBranch)).status).toBe(200);
      const nextMonth = await invoice([{ x_amount: -60, x_tax_id: tax }], { x_date: '2026-04-03' });
      expect((await postInvoice(nextMonth)).status).toBe(200);

      // follow-up work on March documents in April still runs: a credit note and a payment matched to a March invoice
      const marchInvoice = await find('x_invoice', [['x_date', '=', '2026-03-20'], ['x_type', '=', 'invoice']]);
      const marchLine = await find('x_invoice_item', [['x_invoice_id', '=', marchInvoice], ['x_vat_is_standard', '=', true]]);
      const credit = await invoice([{ x_amount: 50, x_tax_id: tax, x_vat_origin_line_id: marchLine }],
        { x_date: '2026-04-05', x_type: 'refund', x_origin_id: marchInvoice, x_reason: 'คืนสินค้า' });
      const creditPosted = await postInvoice(credit);
      expect(creditPosted.status, JSON.stringify(creditPosted.body)).toBe(200);
      expect((await read('x_invoice', marchInvoice, ['x_refunded'])).x_refunded).toBe(-150);
      const payment = ((await ok('model/x_payment/create', { values: {
        x_company_id: company, x_currency_id: thb, x_company_currency_id: thb, x_partner_id: buyer, x_date: '2026-04-10',
        x_amount: 177, x_wht_amount: 0, x_bank_account_id: bank, x_receivable_id: receivable,
      } }, accountant)).ids as number[])[0]!;
      const paid = await call('model/x_payment/button', { ids: [payment], action: 'th_acc.payment_post' }, accountant);
      expect(paid.status, JSON.stringify(paid.body)).toBe(200);
      type Domain = Parameters<ReturnType<Env['model']>['search']>[0];
      const ar = async (domain: Domain) => (await (await fresh()).model('x_ledger_line').searchRead([...domain, ['x_account_id', '=', receivable]], ['id']))[0]!.id as number;
      const invoiceLine = await ar([['x_invoice_id', '=', legacyInvoice]]);
      const paymentLine = await ar([['x_invoice_id', '=', false], ['x_move_id.x_date', '=', '2026-04-10']]);
      const matched = await call('model/x_ledger_line/button', { ids: [invoiceLine, paymentLine], action: 'th_acc.reconcile' }, accountant);
      expect(matched.status, JSON.stringify(matched.body)).toBe(200);
      expect((await read('x_invoice', legacyInvoice, ['x_payment_state'])).x_payment_state).toBe('paid');

      // reopening is for the accounting manager; then the late documents can be posted
      refused(await periodButton(march, 'th_acc.tax_period_reopen', accountant), /./, 403);
      expect((await periodButton(march, 'th_acc.tax_period_reopen', admin)).status).toBe(200);
      expect((await postInvoice(draftInMarch)).status).toBe(200);
      expect((await confirm(draftPurchase)).status).toBe(200);
    });

    it('gives the accountants a VAT menu with the registers and periods, and keeps the sales roles out', async () => {
      const handle = await app.get(EngineService).tenant(tenant);
      const rows = await handle.driver.query<{ xml_id: string }>({ text: "SELECT xml_id FROM nx_menu WHERE xml_id LIKE 'pack_th_accounting.menu_%' ORDER BY xml_id", params: [] });
      expect(rows.map((r) => r.xml_id)).toEqual(expect.arrayContaining([
        'pack_th_accounting.menu_vat', 'pack_th_accounting.menu_tax_periods', 'pack_th_accounting.menu_sales_vat_report',
        'pack_th_accounting.menu_purchase_vat_report', 'pack_th_accounting.menu_purchase_vat',
      ]));
      for (const [model, type] of [['x_tax_period', 'form'], ['x_purchase_vat', 'form'], ['x_purchase_vat', 'pivot'], ['x_invoice', 'pivot']] as const) {
        const got = await fetch(new URL(`/api/ui/view/${model}/${type}`, base), { headers: { [TENANT_HEADER]: tenant, [UID_HEADER]: String(accountant) } });
        const body = await got.json() as { arch?: { tag?: string } };
        expect(got.status, `${model} ${type} ${JSON.stringify(body)}`).toBe(200);
        expect(body.arch?.tag, `${model} ${type}`).toBe(type);
      }
      const sales = await create('res.users', {
        name: 'PP30 sales', login: 'pp30_sales', company_id: company, company_ids: [company],
        group_ids: [await find('res.groups', [['code', '=', 'th_acc.sales_user']])],
      });
      for (const model of ['x_tax_period', 'x_purchase_vat']) {
        expect((await call(`model/${model}/search_read`, { fields: ['id'] }, sales)).status, model).toBe(403);
      }
    });
  });
}
