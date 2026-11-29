/**
 * Thai accounting starter pack: credit-note cap (T4). The credit notes of one tax invoice, counted before tax
 * over every posted note, may not exceed the invoice (decision A4, checked when a note is posted). Credit notes are
 * stored negative, so the check compares absolute values; debit notes and drafts never count. Fixtures are written
 * with the superuser env (harness only); posting and reading go through HTTP as an accountant.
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

export function thPackRefundSuite(pgUrl?: string): void {
  const TENANT = pgUrl ? `threfund_${Date.now().toString(36)}` : 'threfund';
  type SuEnv = ReturnType<Awaited<ReturnType<EngineService['tenant']>>['env']>;
  let app: INestApplication;
  let base: URL;
  let su: SuEnv;
  let acct = '';
  let admin = '';
  const ids: Record<string, number> = {};
  const CAP_MESSAGE = /ยอดใบลดหนี้รวมต้องไม่เกินใบกำกับภาษีเดิม/;

  async function post(path: string, body: unknown, token = acct): Promise<Res> {
    const response = await fetch(new URL(`/api/${path}`, base), {
      method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` }, body: JSON.stringify(body),
    });
    const text = await response.text();
    return { status: response.status, body: (text ? JSON.parse(text) : {}) as Json };
  }
  const ok = async (path: string, body: unknown, token = acct) => {
    const res = await post(path, body, token);
    if (res.status !== 200) throw new Error(`${path}: HTTP ${res.status} ${JSON.stringify(res.body).slice(0, 500)}`);
    return res.body;
  };
  const postInvoice = (id: number) => post('model/x_invoice/button', { ids: [id], action: 'th_acc.invoice_post' });
  const mustPost = async (id: number) => {
    const res = await postInvoice(id);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
  };
  const rejectedCap = (res: Res) => {
    expect(res.status, JSON.stringify(res.body)).toBe(422);
    expect(JSON.stringify(res.body)).toMatch(CAP_MESSAGE);
  };
  const read = async (id: number, fields: string[]) => ((await ok('model/x_invoice/read', { ids: [id], fields })).records as Json[])[0]!;

  const header = () => ({ x_company_id: ids.company, x_currency_id: ids.thb, x_company_currency_id: ids.thb, x_partner_id: ids.buyer, x_receivable_id: ids.receivable, x_date: '2026-03-10', x_user_id: ids.acct });
  /** A posted tax invoice whose untaxed base is `base` (items are stored negative). */
  async function invoice(amount: number): Promise<number> {
    const id = (await su.model('x_invoice').create({
      ...header(), x_item_ids: [{ op: 'create', values: { x_name: 'Service', x_account_id: ids.revenue, x_amount: -amount, x_tax_id: ids.vat } }],
    })).ids[0]!;
    await mustPost(id);
    return id;
  }
  /** A draft credit (`refund`) or debit note of `amount` before tax against `origin`. */
  async function note(origin: number | false, amount: number, type: 'refund' | 'debit' = 'refund'): Promise<number> {
    const sign = type === 'refund' ? 1 : -1;
    return (await su.model('x_invoice').create({
      ...header(), x_type: type, x_origin_id: origin, x_reason: 'Price correction',
      x_item_ids: [{ op: 'create', values: { x_name: 'Correction', x_account_id: ids.revenue, x_amount: sign * amount, x_tax_id: ids.vat } }],
    })).ids[0]!;
  }

  beforeAll(async () => {
    vi.stubEnv('NODE_ENV', 'production');
    if (pgUrl) { vi.stubEnv('NEXA_DB', 'postgres'); vi.stubEnv('NEXA_PG_URL', pgUrl); } else { vi.stubEnv('NEXA_DB', 'pglite'); vi.stubEnv('NEXA_DATA_DIR', ':memory:'); }
    vi.stubEnv('NEXA_TENANTS', TENANT);
    vi.stubEnv('NEXA_MODULES', 'base,uom,product,account_core');
    app = await NestFactory.create(AppModule, { logger: false, abortOnError: false });
    await app.listen(0, '127.0.0.1');
    base = new URL(await app.getUrl());
    su = (await app.get(EngineService).tenant(TENANT)).env({ uid: 1 });
    const find = async (model: string, domain: unknown[]) => (await su.model(model).search(domain as never, { limit: 1, order: 'id' })).ids[0]!;
    const [mainCompany] = (await su.model('res.company').search([], { limit: 1, order: 'id' })).ids;
    ids.thb = await find('res.currency', [['name', '=', 'THB'], ['active', 'in', [true, false]]]);
    await su.model('res.currency').browse([ids.thb]).write({ active: true });
    ids.company = (await su.model('res.company').create({ name: 'Thai Co., Ltd.', currency_id: ids.thb })).ids[0]!;
    const adminId = await find('res.users', [['login', '=', 'admin']]);
    await su.model('res.users').browse([adminId]).write({ company_id: ids.company, company_ids: [mainCompany!, ids.company] });
    const auth = app.get(AuthService);
    const login = async (l: string, password: string) => {
      await auth.provisionPassword(TENANT, l, password);
      const res = await fetch(new URL('/api/auth/login', base), {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ tenant: TENANT, login: l, password }),
      });
      return ((await res.json()) as Json).accessToken as string;
    };
    admin = await login('admin', 'admin-refund-password-unique');
    const applied = await post('packs/th_accounting/apply', { params: { company: ids.company } }, admin);
    expect(applied.status, JSON.stringify(applied.body)).toBe(200);
    ids.acct = (await su.model('res.users').create({
      name: 'Accountant', login: 'acct', company_id: ids.company, company_ids: [ids.company],
      group_ids: [await find('res.groups', [['code', '=', 'th_acc.accountant']])],
    })).ids[0]!;
    acct = await login('acct', 'acct-refund-password-unique');
    ids.receivable = await find('x_ledger_account', [['x_code', '=', '1100'], ['x_company_id', '=', ids.company]]);
    ids.revenue = await find('x_ledger_account', [['x_code', '=', '4000'], ['x_company_id', '=', ids.company]]);
    ids.vat = await find('account.tax', [['name', '=', 'VAT 7%']]);
    await su.model('res.company').browse([ids.company]).write({ x_vat: '0105500000002', x_branch: '00000' });
    ids.buyer = (await su.model('res.partner').create({ name: 'Buyer Co.', x_vat: '0105500000001', x_branch: '00001', x_receivable_id: ids.receivable })).ids[0]!;
  }, 240_000);

  afterAll(async () => {
    await app?.close();
    vi.unstubAllEnvs();
  });

  describe(`Thai pack credit-note cap (${pgUrl ? 'PostgreSQL' : 'PGlite'})`, { timeout: 60_000 }, () => {
    it('lets credit notes below the cap post and keeps the refunded total on the original invoice', async () => {
      const original = await invoice(1000);
      expect(await read(original, ['x_amount_untaxed', 'x_refunded', 'x_refundable'])).toMatchObject({ x_amount_untaxed: 1000, x_refunded: 0, x_refundable: 1000 });
      const first = await note(original, 400);
      await mustPost(first);
      // credit notes are stored negative; the original shows the sum of its posted notes
      expect(await read(first, ['x_amount_untaxed', 'x_counted'])).toMatchObject({ x_amount_untaxed: -400, x_counted: true });
      expect(await read(original, ['x_refunded', 'x_refundable'])).toMatchObject({ x_refunded: -400, x_refundable: 600 });
      // several notes may add up to exactly the original
      const second = await note(original, 600);
      await mustPost(second);
      expect(await read(original, ['x_refunded', 'x_refundable'])).toMatchObject({ x_refunded: -1000, x_refundable: 0 });
    });

    it('refuses a credit note above the original with 422 and a Thai message, and leaves it a draft', async () => {
      const original = await invoice(1000);
      const tooMuch = await note(original, 1200);
      rejectedCap(await postInvoice(tooMuch));
      expect(await read(tooMuch, ['x_state', 'x_name'])).toMatchObject({ x_state: 'draft' });
      // a cent over is over, a cent of rounding is not
      const cents = await note(original, 1000.02);
      rejectedCap(await postInvoice(cents));
      const exact = await note(original, 1000.005);
      await mustPost(exact);
    });

    it('refuses notes that together go over the cap, also after the original is fully credited', async () => {
      const original = await invoice(1000);
      await mustPost(await note(original, 700));
      const over = await note(original, 400);
      rejectedCap(await postInvoice(over));
      expect(await read(original, ['x_refunded'])).toMatchObject({ x_refunded: -700 });
      const rest = await note(original, 300);
      await mustPost(rest);
      rejectedCap(await postInvoice(await note(original, 100)));
      expect(await read(original, ['x_refunded', 'x_refundable'])).toMatchObject({ x_refunded: -1000, x_refundable: 0 });
    });

    it('does not count drafts: they neither reduce the room nor change x_refunded', async () => {
      const original = await invoice(1000);
      const draft = await note(original, 800);
      const other = await note(original, 900);
      expect(await read(original, ['x_refunded', 'x_refundable'])).toMatchObject({ x_refunded: 0, x_refundable: 1000 });
      expect(await read(draft, ['x_counted'])).toMatchObject({ x_counted: false });
      await mustPost(other);
      expect(await read(original, ['x_refunded'])).toMatchObject({ x_refunded: -900 });
      // the draft is still a draft and is judged when it is posted: 900 + 800 is over
      rejectedCap(await postInvoice(draft));
    });

    it('does not count debit notes against the cap', async () => {
      const original = await invoice(1000);
      const debit = await note(original, 500, 'debit');
      await mustPost(debit);
      expect(await read(debit, ['x_counted'])).toMatchObject({ x_counted: false });
      expect(await read(original, ['x_refunded'])).toMatchObject({ x_refunded: 0 });
      await mustPost(await note(original, 1000));
      expect(await read(original, ['x_refunded'])).toMatchObject({ x_refunded: -1000 });
    });

    it('refuses a credit note without an original, or against a credit or debit note', async () => {
      const none = await note(false, 100);
      const res = await postInvoice(none);
      expect(res.status, JSON.stringify(res.body)).toBe(422);
      expect(JSON.stringify(res.body)).toMatch(/original invoice|อ้างอิงใบกำกับภาษีเดิม/);
      const original = await invoice(1000);
      const credit = await note(original, 100);
      await mustPost(credit);
      const debit = await note(original, 100, 'debit');
      await mustPost(debit);
      for (const target of [credit, debit]) {
        const res2 = await postInvoice(await note(target, 50));
        expect(res2.status, JSON.stringify(res2.body)).toBe(422);
        expect(JSON.stringify(res2.body)).toMatch(/อ้างอิงใบกำกับภาษีเดิม/);
      }
      expect(await read(original, ['x_refunded'])).toMatchObject({ x_refunded: -100 });
    });

    it('applies to the credit-note button too: full credit passes once, a second full credit is refused', async () => {
      const original = await invoice(1000);
      const button = () => post('model/x_invoice/button', { ids: [original], action: 'th_acc.credit_note' });
      expect((await button()).status).toBe(200);
      const first = ((await ok('model/x_invoice/search_read', { domain: [['x_origin_id', '=', original]], fields: ['id'], order: 'id' })).records as Json[])[0]!.id as number;
      await ok('model/x_invoice/write', { ids: [first], values: { x_reason: 'Cancelled' } });
      await mustPost(first);
      expect(await read(original, ['x_refunded'])).toMatchObject({ x_refunded: -1000 });
      expect((await button()).status).toBe(200);
      const second = ((await ok('model/x_invoice/search_read', { domain: [['x_origin_id', '=', original]], fields: ['id'], order: 'id' })).records as Json[])[1]!.id as number;
      await ok('model/x_invoice/write', { ids: [second], values: { x_reason: 'Again' } });
      rejectedCap(await postInvoice(second));
    });
  });
}
