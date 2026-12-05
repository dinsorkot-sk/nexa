/**
 * Thai purchasing & AP withholding tax starter pack (apps/api/packs/th-purchasing.json)
 * HTTP integration test on in-memory PGlite.
 */
import 'reflect-metadata';
import type { INestApplication } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { AppModule } from '../src/app.module';
import { AuthService } from '../src/engine/auth.service';
import { EngineService } from '../src/engine/engine.service';

type Json = Record<string, unknown>;
interface Res { status: number; body: Json }

const TENANT = 'thpur';
const PASSWORDS = {
  admin: 'thpur-admin-password-unique',
  buyer: 'thpur-buyer-password-unique',
  manager: 'thpur-manager-password-unique',
  accountant: 'thpur-accountant-password-unique',
  acc_manager: 'thpur-acc-manager-password-unique',
};

describe('Thai purchasing & AP WHT starter pack over HTTP (PGlite)', { timeout: 480_000 }, () => {
  let app: INestApplication;
  let base: URL;
  const tokens: Record<string, string> = {};
  const ids: Record<string, number> = {};

  async function call(method: 'GET' | 'POST', path: string, body: unknown, token: string): Promise<Res> {
    const response = await fetch(new URL(`/api/${path}`, base), {
      method,
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await response.text();
    return { status: response.status, body: (text ? JSON.parse(text) : {}) as Json };
  }

  const post = (path: string, body: unknown, token = tokens.admin!) => call('POST', path, body, token);
  const ok = async (path: string, body: unknown, token = tokens.admin!) => {
    const res = await post(path, body, token);
    if (res.status !== 200) throw new Error(`${path}: HTTP ${res.status} ${JSON.stringify(res.body).slice(0, 600)}`);
    return res.body;
  };
  const rejected = (res: Res, expectedStatus: number, message?: RegExp) => {
    expect(res.status, JSON.stringify(res.body)).toBe(expectedStatus);
    if (message) expect(JSON.stringify(res.body)).toMatch(message);
  };
  const create = async (model: string, values: Json, token = tokens.admin!) =>
    ((await ok(`model/${model}/create`, { values }, token)).ids as number[])[0]!;
  const searchRead = async (model: string, domain: unknown[], fields: string[], token = tokens.accountant!) =>
    (await ok(`model/${model}/search_read`, { domain, fields, order: 'id' }, token)).records as Json[];
  const one = async (model: string, domain: unknown[], token = tokens.admin!) =>
    (await searchRead(model, domain, ['id'], token))[0]!.id as number;
  const read = async (model: string, id: number, fields: string[], token = tokens.accountant!) =>
    ((await ok(`model/${model}/read`, { ids: [id], fields }, token)).records as Json[])[0]!;
  const button = (model: string, recordIds: number[], action: string, token: string) =>
    post(`model/${model}/button`, { ids: recordIds, action }, token);

  beforeAll(async () => {
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('NEXA_DB', 'pglite');
    vi.stubEnv('NEXA_DATA_DIR', ':memory:');
    vi.stubEnv('NEXA_TENANTS', TENANT);
    vi.stubEnv('NEXA_MODULES', 'base,uom,product,account_core');

    app = await NestFactory.create(AppModule, { logger: false, abortOnError: false });
    await app.listen(0, '127.0.0.1');
    base = new URL(await app.getUrl());

    const su = (await app.get(EngineService).tenant(TENANT)).env({ uid: 1 });
    const [mainCompany] = (await su.model('res.company').search([], { limit: 1, order: 'id' })).ids;
    const [groupUser] = (await su.model('res.groups').search([['code', '=', 'base.group_user']])).ids;

    for (const login of ['buyer', 'manager', 'accountant', 'acc_manager']) {
      await su.model('res.users').create({
        name: login,
        login,
        company_id: mainCompany,
        company_ids: [mainCompany],
        group_ids: [groupUser],
      });
    }

    const auth = app.get(AuthService);
    for (const [login, password] of Object.entries(PASSWORDS)) {
      await auth.provisionPassword(TENANT, login, password);
      const res = await fetch(new URL('/api/auth/login', base), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ tenant: TENANT, login, password }),
      });
      tokens[login] = ((await res.json()) as Json).accessToken as string;
    }
  }, 60_000);

  afterAll(async () => {
    await app?.close();
    vi.unstubAllEnvs();
  });

  it('applies th_accounting and th_purchasing packs and wires company accounts', async () => {
    const thb = await one('res.currency', [['name', '=', 'THB'], ['active', 'in', [true, false]]]);
    await ok('model/res.currency/write', { ids: [thb], values: { active: true } });
    ids.thb = thb;
    ids.company = await create('res.company', { name: 'Thai Buyer Co., Ltd.', currency_id: thb });

    const admin = await one('res.users', [['login', '=', 'admin']]);
    const mine = ((await ok('model/res.users/read', { ids: [admin], fields: ['company_ids'] })).records as Json[])[0]!.company_ids as number[];
    await ok('model/res.users/write', { ids: [admin], values: { company_ids: [...mine, ids.company], company_id: ids.company } });

    await ok('packs/th_accounting/apply', { params: { company: ids.company } });
    await ok('model/res.company/write', { ids: [ids.company], values: { x_vat: '0105500000010', x_branch: '00000' } });
    const purApply = await ok('packs/th_purchasing/apply', { params: { company: ids.company } });
    expect(purApply).toMatchObject({ pack: 'th_purchasing', created: { models: 6 } });

    // Re-applying is idempotent
    const purReapply = await ok('packs/th_purchasing/apply', { params: { company: ids.company } });
    expect(purReapply).toMatchObject({ pack: 'th_purchasing', created: { models: 0, fields: 0, records: 0 } });

    const companyData = await read('res.company', ids.company, [
      'x_input_vat_account_id',
      'x_payable_account_id',
      'x_wht_payable_account_id',
      'x_expense_account_id',
    ], tokens.admin!);
    expect(companyData).toMatchObject({
      x_input_vat_account_id: expect.any(Number),
      x_payable_account_id: expect.any(Number),
      x_wht_payable_account_id: expect.any(Number),
      x_expense_account_id: expect.any(Number),
    });

    // Assign roles to test users
    const assignRole = async (login: string, groupCodes: string[]) => {
      const uid = await one('res.users', [['login', '=', login]]);
      const gids = (await searchRead('res.groups', [['code', 'in', groupCodes]], ['id'], tokens.admin!)).map((g) => g.id as number);
      await ok('model/res.users/write', {
        ids: [uid],
        values: { company_id: ids.company, company_ids: [ids.company], group_ids: gids.map((id) => ({ op: 'link', id })) },
      });
    };
    await assignRole('buyer', ['th_pur.buyer']);
    await assignRole('manager', ['th_pur.purchase_manager']);
    await assignRole('accountant', ['th_acc.accountant']);
    await assignRole('acc_manager', ['th_acc.acc_manager']);

    const account = (code: string) => one('x_ledger_account', [['x_code', '=', code], ['x_company_id', '=', ids.company]], tokens.accountant!);
    ids.bank = await account('1000');
    ids.inputVat = await account('1154');
    ids.payable = await account('2100');
    ids.whtPayable = await account('2157');
    ids.expense = await account('5000');
    ids.vat7 = await one('account.tax', [['name', '=', 'VAT 7%']]);
    ids.vendor = await create('res.partner', {
      name: 'Vendor Corp., Ltd.',
      x_vat: '0105500000099',
      x_branch: '00000',
      x_payable_id: ids.payable,
      x_payee_type: 'corporate',
    });
  }, 480_000);

  it('runs PO -> Manager approve -> Vendor Bill with input VAT -> Supplier Payment with WHT (50 bis + PND.53) -> reconcile -> paid', async () => {
    // 1. Buyer creates PO
    const po = await create('x_purchase_order', {
      x_company_id: ids.company,
      x_currency_id: ids.thb,
      x_company_currency_id: ids.thb,
      x_partner_id: ids.vendor,
      x_branch: '00000',
      x_date: '2026-03-10',
      x_line_ids: [
        { op: 'create', values: { x_name: 'Consulting Service', x_account_id: ids.expense, x_qty: 1, x_price_unit: 1000, x_tax_id: ids.vat7 } },
        { op: 'create', values: { x_name: 'Exempt Supplies', x_account_id: ids.expense, x_qty: 2, x_price_unit: 250 } },
      ],
    }, tokens.buyer!);
    ids.po = po;

    // Buyer cannot approve PO (403)
    rejected(await button('x_purchase_order', [po], 'th_pur.po_approve', tokens.buyer!), 403);

    // 2. Purchase Manager approves PO
    const approved = await button('x_purchase_order', [po], 'th_pur.po_approve', tokens.manager!);
    expect(approved.status, JSON.stringify(approved.body)).toBe(200);
    expect(await read('x_purchase_order', po, ['x_state', 'x_name', 'x_amount_untaxed', 'x_amount_tax', 'x_amount_total'], tokens.manager!))
      .toMatchObject({ x_state: 'approved', x_name: 'PO/2026/0001', x_amount_untaxed: 1500, x_amount_tax: 70, x_amount_total: 1570 });

    // 3. Accountant creates Vendor Bill from PO
    const billed = await button('x_purchase_order', [po], 'th_pur.po_bill', tokens.accountant!);
    expect(billed.status, JSON.stringify(billed.body)).toBe(200);
    expect(await read('x_purchase_order', po, ['x_state'], tokens.accountant!)).toMatchObject({ x_state: 'billed' });

    const billId = (await searchRead('x_vendor_bill', [['x_po_id', '=', po]], ['id']))[0]!.id as number;
    ids.bill = billId;

    // Buyer cannot post Vendor Bill (403)
    rejected(await button('x_vendor_bill', [billId], 'th_pur.bill_post', tokens.buyer!), 403);

    // Accountant sets supplier tax invoice number and posts Vendor Bill
    await ok('model/x_vendor_bill/write', { ids: [billId], values: { x_vendor_ref: 'TAX-INV-001' } }, tokens.accountant!);
    const postedBill = await button('x_vendor_bill', [billId], 'th_pur.bill_post', tokens.accountant!);
    expect(postedBill.status, JSON.stringify(postedBill.body)).toBe(200);

    expect(await read('x_vendor_bill', billId, ['x_state', 'x_name', 'x_vendor_ref', 'x_amount_untaxed', 'x_amount_tax', 'x_amount_total', 'x_payment_state']))
      .toMatchObject({
        x_state: 'posted',
        x_name: 'BILL/2026/0001',
        x_vendor_ref: 'TAX-INV-001',
        x_amount_untaxed: 1500,
        x_amount_tax: 70,
        x_amount_total: 1570,
        x_payment_state: 'not_paid',
      });

    // Verify ledger move & input VAT line
    const billLines = await searchRead('x_ledger_line', [['x_vendor_bill_id', '=', billId]], ['x_account_id', 'x_debit', 'x_credit']);
    const vatLine = billLines.find((l) => (Array.isArray(l.x_account_id) ? l.x_account_id[0] : l.x_account_id) === ids.inputVat);
    expect(vatLine).toMatchObject({ x_debit: 70, x_credit: 0 });

    // 4. Accountant pays Vendor Bill with WHT (3% on 1000 service = 30, PND.53, 50 bis cert)
    const payId = await create('x_supplier_payment', {
      x_company_id: ids.company,
      x_currency_id: ids.thb,
      x_company_currency_id: ids.thb,
      x_partner_id: ids.vendor,
      x_date: '2026-03-15',
      x_amount: 1570,
      x_wht_base: 1000,
      x_wht_rate: 3,
      x_wht_amount: 30,
      x_income_category: 'service',
      x_pnd_form: 'pnd53',
      x_bank_account_id: ids.bank,
      x_payable_id: ids.payable,
      x_wht_payable_account_id: ids.whtPayable,
    }, tokens.accountant!);

    const postedPay = await button('x_supplier_payment', [payId], 'th_pur.sup_payment_post_wht', tokens.accountant!);
    expect(postedPay.status, JSON.stringify(postedPay.body)).toBe(200);

    expect(await read('x_supplier_payment', payId, ['x_state', 'x_name', 'x_wht_cert_no', 'x_net_amount', 'x_pnd_form', 'x_income_category']))
      .toMatchObject({
        x_state: 'posted',
        x_name: 'SPAY/2026/0001',
        x_wht_cert_no: 'WHT/2026/0001',
        x_net_amount: 1540,
        x_pnd_form: 'pnd53',
        x_income_category: 'service',
      });

    // 5. Reconcile payable lines -> bill payment state becomes 'paid'
    const billPayableLine = (await searchRead('x_ledger_line', [
      ['x_vendor_bill_id', '=', billId],
      ['x_account_id', '=', ids.payable],
    ], ['id']))[0]!.id as number;
    const payPayableLineRow = (await searchRead('x_ledger_line', [
      ['x_vendor_bill_id', '=', false],
      ['x_partner_id', '=', ids.vendor],
      ['x_account_id', '=', ids.payable],
      ['x_debit', '=', 1570],
    ], ['id', 'x_move_id']))[0]!;
    const payPayableLine = payPayableLineRow.id as number;
    const payMoveId = Array.isArray(payPayableLineRow.x_move_id)
      ? (payPayableLineRow.x_move_id[0] as number)
      : (payPayableLineRow.x_move_id as number);
    expect(await read('x_ledger_move', payMoveId, ['x_ref'])).toMatchObject({
      x_ref: 'WHT/2026/0001',
    });

    const recon = await button('x_ledger_line', [billPayableLine, payPayableLine], 'th_acc.reconcile', tokens.accountant!);
    expect(recon.status, JSON.stringify(recon.body)).toBe(200);

    expect(await read('x_vendor_bill', billId, ['x_payment_state', 'x_residual']))
      .toMatchObject({ x_payment_state: 'paid', x_residual: 0 });
  });

  it('enforces duplicate supplier invoice check and period lock', async () => {
    // Duplicate supplier invoice rejected -> 422
    const dupRes = await post('model/x_vendor_bill/create', {
      values: {
        x_company_id: ids.company,
        x_currency_id: ids.thb,
        x_company_currency_id: ids.thb,
        x_partner_id: ids.vendor,
        x_date: '2026-03-18',
        x_vendor_ref: 'TAX-INV-001',
        x_payable_id: ids.payable,
        x_item_ids: [{ op: 'create', values: { x_name: 'Dup', x_account_id: ids.expense, x_amount: 100 } }],
      },
    }, tokens.accountant!);
    rejected(dupRes, 422);

    // Period lock respected on vendor bill & supplier payment
    const lockId = await one('x_period_lock', [['x_company_id', '=', ids.company]], tokens.acc_manager!);
    await ok('model/x_period_lock/write', { ids: [lockId], values: { x_lock_date: '2026-03-20' } }, tokens.acc_manager!);

    const lockedBill = await create('x_vendor_bill', {
      x_company_id: ids.company,
      x_currency_id: ids.thb,
      x_company_currency_id: ids.thb,
      x_partner_id: ids.vendor,
      x_date: '2026-03-19',
      x_vendor_ref: 'TAX-INV-LOCKED',
      x_payable_id: ids.payable,
      x_item_ids: [{ op: 'create', values: { x_name: 'Locked', x_account_id: ids.expense, x_amount: 100 } }],
    }, tokens.accountant!);
    rejected(await button('x_vendor_bill', [lockedBill], 'th_pur.bill_post', tokens.accountant!), 422, /งวดบัญชีถูกล็อก/);

    const lockedPay = await create('x_supplier_payment', {
      x_company_id: ids.company,
      x_currency_id: ids.thb,
      x_company_currency_id: ids.thb,
      x_partner_id: ids.vendor,
      x_date: '2026-03-19',
      x_amount: 100,
      x_bank_account_id: ids.bank,
      x_payable_id: ids.payable,
    }, tokens.accountant!);
    rejected(await button('x_supplier_payment', [lockedPay], 'th_pur.sup_payment_post', tokens.accountant!), 422, /งวดบัญชีถูกล็อก/);
  });
});
