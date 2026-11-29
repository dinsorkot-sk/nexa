/**
 * Thai accounting starter pack: cancelling a posted tax invoice (T6, assumption A5: cancel = a full credit note,
 * the original keeps its number). Only the accounting manager may cancel: `th_acc.invoice_cancel` creates a draft
 * cancellation note (the flag `x_is_cancel` is writable by that group only), `th_acc.invoice_post_cancel` posts it
 * through the `cancel_post` transition (also restricted to that group). Fixtures use the superuser env (harness
 * only); every assertion goes through HTTP as the role under test.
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

export function thPackCancelSuite(pgUrl?: string): void {
  const TENANT = pgUrl ? `thcancel_${Date.now().toString(36)}` : 'thcancel';
  type Login = 'admin' | 'acct' | 'accmgr' | 'alice' | 'mgr';
  type SuEnv = ReturnType<Awaited<ReturnType<EngineService['tenant']>>['env']>;
  let app: INestApplication;
  let base: URL;
  let su: SuEnv;
  const tokens = {} as Record<Login, string>;
  const ids: Record<string, number> = {};

  async function post(path: string, body: unknown, who: Login): Promise<Res> {
    const response = await fetch(new URL(`/api/${path}`, base), {
      method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${tokens[who]}` }, body: JSON.stringify(body),
    });
    const text = await response.text();
    return { status: response.status, body: (text ? JSON.parse(text) : {}) as Json };
  }
  const ok = async (path: string, body: unknown, who: Login) => {
    const res = await post(path, body, who);
    if (res.status !== 200) throw new Error(`${path} as ${who}: HTTP ${res.status} ${JSON.stringify(res.body).slice(0, 500)}`);
    return res.body;
  };
  const rows = async (model: string, domain: unknown[], fields: string[], who: Login = 'accmgr') =>
    (await ok(`model/${model}/search_read`, { domain, fields, order: 'id' }, who)).records as Json[];
  const read = async (id: number, fields: string[], who: Login = 'accmgr') => ((await ok('model/x_invoice/read', { ids: [id], fields }, who)).records as Json[])[0]!;
  const idOf = (v: unknown) => (Array.isArray(v) ? v[0] : v && typeof v === 'object' ? (v as { id: unknown }).id : v);
  const press = (model: string, id: number, action: string, who: Login) => post(`model/${model}/button`, { ids: [id], action }, who);
  const denied = (res: Res) => { expect(res.status, JSON.stringify(res.body)).toBe(403); };
  const refused = (res: Res) => { expect(res.status, JSON.stringify(res.body)).toBeGreaterThanOrEqual(400); expect(res.status).toBeLessThan(500); };

  const header = () => ({ x_company_id: ids.company, x_currency_id: ids.thb, x_company_currency_id: ids.thb, x_partner_id: ids.buyer, x_receivable_id: ids.receivable, x_date: '2026-03-10', x_user_id: ids.alice });
  /** A posted tax invoice with an untaxed base of `amount`. */
  async function invoice(amount = 1000): Promise<number> {
    const id = (await su.model('x_invoice').create({
      ...header(), x_item_ids: [{ op: 'create', values: { x_name: 'Service', x_account_id: ids.revenue, x_amount: -amount, x_tax_id: ids.vat } }],
    })).ids[0]!;
    expect((await press('x_invoice', id, 'th_acc.invoice_post', 'acct')).status).toBe(200);
    return id;
  }
  const cancelNotes = async (origin: number) => (await rows('x_invoice', [['x_origin_id', '=', origin], ['x_is_cancel', '=', true]], ['id', 'x_state', 'x_reason', 'x_type'])).map((r) => r);
  /** The accounting manager creates the cancellation draft. */
  async function draftCancel(origin: number): Promise<number> {
    const res = await press('x_invoice', origin, 'th_acc.invoice_cancel', 'accmgr');
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const notes = await cancelNotes(origin);
    return notes[notes.length - 1]!.id as number;
  }
  const postCancel = (note: number, who: Login = 'accmgr') => press('x_invoice', note, 'th_acc.invoice_post_cancel', who);
  /** A posted payment of `amount` reconciled against the open receivable line of `invoice`. */
  async function payAndReconcile(origin: number, amount: number) {
    const payment = ((await ok('model/x_payment/create', { values: {
      x_company_id: ids.company, x_currency_id: ids.thb, x_company_currency_id: ids.thb, x_partner_id: ids.buyer, x_date: '2026-03-15',
      x_amount: amount, x_wht_amount: 0, x_bank_account_id: ids.bank, x_receivable_id: ids.receivable,
    } }, 'acct')).ids as number[])[0]!;
    expect((await press('x_payment', payment, 'th_acc.payment_post', 'acct')).status).toBe(200);
    const receivable = (extra: unknown[]) => rows('x_ledger_line', [['x_account_id', '=', ids.receivable], ...extra], ['id'], 'acct');
    const invoiceLine = (await receivable([['x_invoice_id', '=', origin]]))[0]!.id as number;
    const open = (await rows('x_ledger_line', [['x_account_id', '=', ids.receivable], ['x_invoice_id', '=', false], ['x_residual', '!=', 0]], ['id'], 'acct')).map((l) => l.id as number);
    const rec = await post('model/x_ledger_line/button', { ids: [invoiceLine, ...open], action: 'th_acc.reconcile' }, 'acct');
    expect(rec.status, JSON.stringify(rec.body)).toBe(200);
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
    const login = async (l: Login) => {
      const password = `${l}-cancel-password-unique`;
      await auth.provisionPassword(TENANT, l, password);
      const res = await fetch(new URL('/api/auth/login', base), {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ tenant: TENANT, login: l, password }),
      });
      tokens[l] = ((await res.json()) as Json).accessToken as string;
    };
    await login('admin');
    const applied = await post('packs/th_accounting/apply', { params: { company: ids.company } }, 'admin');
    expect(applied.status, JSON.stringify(applied.body)).toBe(200);
    const roles: Record<string, string> = { acct: 'th_acc.accountant', accmgr: 'th_acc.acc_manager', alice: 'th_acc.sales_user', mgr: 'th_acc.sales_manager' };
    for (const [l, code] of Object.entries(roles)) {
      ids[l] = (await su.model('res.users').create({
        name: l, login: l, company_id: ids.company, company_ids: [ids.company], group_ids: [await find('res.groups', [['code', '=', code]])],
      })).ids[0]!;
      await login(l as Login);
    }
    ids.receivable = await find('x_ledger_account', [['x_code', '=', '1100'], ['x_company_id', '=', ids.company]]);
    ids.revenue = await find('x_ledger_account', [['x_code', '=', '4000'], ['x_company_id', '=', ids.company]]);
    ids.bank = await find('x_ledger_account', [['x_code', '=', '1000'], ['x_company_id', '=', ids.company]]);
    ids.vat = await find('account.tax', [['name', '=', 'VAT 7%']]);
    await su.model('res.company').browse([ids.company]).write({ x_vat: '0105500000002', x_branch: '00000' });
    ids.buyer = (await su.model('res.partner').create({ name: 'Buyer Co.', x_vat: '0105500000001', x_branch: '00001', x_receivable_id: ids.receivable })).ids[0]!;
  }, 240_000);

  afterAll(async () => {
    await app?.close();
    vi.unstubAllEnvs();
  });

  describe(`Thai pack invoice cancellation (${pgUrl ? 'PostgreSQL' : 'PGlite'})`, { timeout: 90_000 }, () => {
    it('lets the accounting manager cancel a posted invoice: a full credit note, numbered, ledger back to zero', async () => {
      const original = await invoice(1000);
      const before = await read(original, ['x_name', 'x_amount_total', 'x_payment_state']);
      const note = await draftCancel(original);
      expect(await read(note, ['x_type', 'x_is_cancel', 'x_state', 'x_reason', 'x_amount_untaxed'])).toMatchObject({
        x_type: 'refund', x_is_cancel: true, x_state: 'draft', x_reason: 'ยกเลิกใบกำกับภาษี', x_amount_untaxed: -1000,
      });
      // the ordinary post button refuses a cancellation note; only the cancel post works
      refused(await press('x_invoice', note, 'th_acc.invoice_post', 'accmgr'));
      const posted = await postCancel(note);
      expect(posted.status, JSON.stringify(posted.body)).toBe(200);
      expect(await read(note, ['x_name', 'x_state', 'x_amount_total'])).toMatchObject({ x_state: 'posted', x_name: expect.stringMatching(/^CN\//), x_amount_total: -1070 });
      // the original keeps its number and its amounts; its credit cap is used up
      expect(await read(original, ['x_name', 'x_amount_total', 'x_refunded', 'x_refundable'])).toMatchObject({ x_name: before.x_name, x_amount_total: 1070, x_refunded: -1000, x_refundable: 0 });
      // ledger: every account nets to zero over the invoice and its cancellation
      const lines = await rows('x_ledger_line', [['x_invoice_id', 'in', [original, note]]], ['x_account_id', 'x_debit', 'x_credit']);
      const net = new Map<unknown, number>();
      for (const l of lines) net.set(idOf(l.x_account_id), (net.get(idOf(l.x_account_id)) ?? 0) + (l.x_debit as number) - (l.x_credit as number));
      expect(lines.length).toBeGreaterThanOrEqual(6);
      for (const [account, amount] of net) expect(Math.abs(amount), `account ${String(account)}`).toBeLessThan(0.005);
      // reconciling the two receivable lines clears the open balance of the original
      const receivable = (await rows('x_ledger_line', [['x_account_id', '=', ids.receivable], ['x_invoice_id', 'in', [original, note]]], ['id', 'x_residual'])).map((l) => l.id as number);
      expect(receivable).toHaveLength(2);
      const rec = await post('model/x_ledger_line/button', { ids: receivable, action: 'th_acc.reconcile' }, 'accmgr');
      expect(rec.status, JSON.stringify(rec.body)).toBe(200);
      expect(await read(original, ['x_residual', 'x_payment_state', 'x_cancelled'])).toMatchObject({ x_residual: 0, x_payment_state: 'cancelled', x_cancelled: true });
      for (const l of await rows('x_ledger_line', [['x_account_id', '=', ids.receivable], ['x_invoice_id', 'in', [original, note]]], ['x_residual'])) expect(l.x_residual).toBe(0);
    });

    it('refuses everybody else: accountant, sales, sales manager and settings admin get 403 and no draft appears', async () => {
      const original = await invoice(1000);
      for (const who of ['acct', 'alice', 'mgr', 'admin'] as const) {
        denied(await press('x_invoice', original, 'th_acc.invoice_cancel', who));
      }
      expect(await cancelNotes(original)).toHaveLength(0);
      // nobody but the accounting manager can post a cancellation either
      const note = await draftCancel(original);
      for (const who of ['acct', 'alice', 'mgr', 'admin'] as const) {
        refused(await postCancel(note, who));
      }
      denied(await postCancel(note, 'acct'));
      denied(await postCancel(note, 'admin'));
      expect(await read(note, ['x_state'])).toMatchObject({ x_state: 'draft' });
      // the flag cannot be forged by writing or creating it
      denied(await post('model/x_invoice/write', { ids: [note], values: { x_is_cancel: false } }, 'acct'));
      const forged = await post('model/x_invoice/create', { values: { ...header(), x_type: 'refund', x_origin_id: original, x_reason: 'x', x_is_cancel: true } }, 'acct');
      denied(forged);
    });

    it('makes a plain full credit note a cancellation: the accountant cannot reach the full amount with ordinary posts', async () => {
      const original = await invoice(1000);
      const full = (await su.model('x_invoice').create({
        ...header(), x_type: 'refund', x_origin_id: original, x_reason: 'Price correction',
        x_item_ids: [{ op: 'create', values: { x_name: 'Correction', x_account_id: ids.revenue, x_amount: 1000, x_tax_id: ids.vat } }],
      })).ids[0]!;
      const res = await press('x_invoice', full, 'th_acc.invoice_post', 'accmgr');
      expect(res.status, JSON.stringify(res.body)).toBe(422);
      expect(JSON.stringify(res.body)).toMatch(/ยกเลิกใบกำกับภาษี/);
    });

    it('refuses to cancel once a payment is reconciled and tells the manager to undo the reconciliation first', async () => {
      const paid = await invoice(1000);
      await payAndReconcile(paid, 500);
      // the button already refuses a paid invoice
      refused(await press('x_invoice', paid, 'th_acc.invoice_cancel', 'accmgr'));
      expect(await cancelNotes(paid)).toHaveLength(0);
      // a cancellation drafted before the payment is refused when posted, in Thai
      const other = await invoice(1000);
      const note = await draftCancel(other);
      await payAndReconcile(other, 300);
      const res = await postCancel(note);
      expect(res.status, JSON.stringify(res.body)).toBe(422);
      expect(JSON.stringify(res.body)).toMatch(/ให้ยกเลิกการกระทบยอดก่อน/);
      expect(await read(note, ['x_state'])).toMatchObject({ x_state: 'draft' });
    });

    it('cancels only once: a cancelled invoice cannot be cancelled again and a second note cannot post', async () => {
      const original = await invoice(1000);
      const first = await draftCancel(original);
      const second = await draftCancel(original);
      expect((await postCancel(first)).status).toBe(200);
      refused(await press('x_invoice', original, 'th_acc.invoice_cancel', 'accmgr'));
      const res = await postCancel(second);
      expect(res.status, JSON.stringify(res.body)).toBe(422);
      expect(JSON.stringify(res.body)).toMatch(/ยอดใบลดหนี้รวมต้องไม่เกินใบกำกับภาษีเดิม/);
      expect(await read(original, ['x_refunded'])).toMatchObject({ x_refunded: -1000 });
    });

    it('refuses to cancel an invoice that was credited in part, explaining the ceiling', async () => {
      const original = await invoice(1000);
      const partial = (await su.model('x_invoice').create({
        ...header(), x_type: 'refund', x_origin_id: original, x_reason: 'Price correction',
        x_item_ids: [{ op: 'create', values: { x_name: 'Correction', x_account_id: ids.revenue, x_amount: 300, x_tax_id: ids.vat } }],
      })).ids[0]!;
      // drafted before the partial credit posts, so the button guard does not stop it
      const note = await draftCancel(original);
      expect((await press('x_invoice', partial, 'th_acc.invoice_post', 'acct')).status).toBe(200);
      refused(await press('x_invoice', original, 'th_acc.invoice_cancel', 'accmgr')); // button: credited in part
      const res = await postCancel(note);
      expect(res.status, JSON.stringify(res.body)).toBe(422);
      expect(JSON.stringify(res.body)).toMatch(/ยอดใบลดหนี้รวมต้องไม่เกินใบกำกับภาษีเดิม \(คงเหลือลดได้/);
      expect(await read(original, ['x_refunded', 'x_refundable'])).toMatchObject({ x_refunded: -300, x_refundable: 699.99 });
    });

    it('cancels only tax invoices that are posted: not a draft, a credit note or a debit note', async () => {
      const draftInvoice = (await su.model('x_invoice').create({
        ...header(), x_item_ids: [{ op: 'create', values: { x_name: 'Service', x_account_id: ids.revenue, x_amount: -500, x_tax_id: ids.vat } }],
      })).ids[0]!;
      refused(await press('x_invoice', draftInvoice, 'th_acc.invoice_cancel', 'accmgr'));
      const original = await invoice(1000);
      const credit = (await su.model('x_invoice').create({
        ...header(), x_type: 'refund', x_origin_id: original, x_reason: 'Price correction',
        x_item_ids: [{ op: 'create', values: { x_name: 'Correction', x_account_id: ids.revenue, x_amount: 100, x_tax_id: ids.vat } }],
      })).ids[0]!;
      expect((await press('x_invoice', credit, 'th_acc.invoice_post', 'acct')).status).toBe(200);
      refused(await press('x_invoice', credit, 'th_acc.invoice_cancel', 'accmgr'));
      expect(await cancelNotes(credit)).toHaveLength(0);
    });

    it('marks a cancelled invoice as cancelled and takes its credit-note and cancel buttons away', async () => {
      const original = await invoice(1000);
      expect(await read(original, ['x_cancelled', 'x_payment_state'])).toMatchObject({ x_cancelled: false, x_payment_state: 'not_paid' });
      const draft = await draftCancel(original);
      // a draft does not cancel anything yet
      expect(await read(original, ['x_cancelled'])).toMatchObject({ x_cancelled: false });
      expect((await postCancel(draft)).status).toBe(200);
      for (const who of ['acct', 'accmgr'] as const) {
        expect(await read(original, ['x_cancelled', 'x_payment_state'], who)).toMatchObject({ x_cancelled: true, x_payment_state: 'cancelled' });
      }
      // sales read the state too (stored, so no ledger access is needed)
      expect(await read(original, ['x_payment_state'], 'alice')).toMatchObject({ x_payment_state: 'cancelled' });
      refused(await press('x_invoice', original, 'th_acc.credit_note', 'accmgr'));
      refused(await press('x_invoice', original, 'th_acc.invoice_cancel', 'accmgr'));
    });

    it('lets only the accounting manager edit a draft cancellation note; ordinary drafts stay open to accountants', async () => {
      const original = await invoice(1000);
      const note = await draftCancel(original);
      const [item] = (await rows('x_invoice_item', [['x_invoice_id', '=', note], ['x_is_base', '=', true]], ['id'], 'acct')).map((r) => r.id as number);
      const items = async () => (await rows('x_invoice_item', [['x_invoice_id', '=', note]], ['id'], 'accmgr')).length;
      const before = await items();
      // an accountant can read the draft but not change its date, receivable, accounts or lines, nor split or drop a line
      for (const res of [
        await post('model/x_invoice/write', { ids: [note], values: { x_date: '2026-01-01' } }, 'acct'),
        await post('model/x_invoice/write', { ids: [note], values: { x_receivable_id: ids.bank } }, 'acct'),
        await post('model/x_invoice_item/write', { ids: [item!], values: { x_account_id: ids.bank } }, 'acct'),
        await post('model/x_invoice_item/write', { ids: [item!], values: { x_tax_id: false } }, 'acct'),
        await post('model/x_invoice_item/create', { values: { x_invoice_id: note, x_name: 'Split', x_account_id: ids.revenue, x_amount: 1 } }, 'acct'),
        await post('model/x_invoice_item/unlink', { ids: [item!] }, 'acct'),
        await post('model/x_invoice/unlink', { ids: [note] }, 'acct'),
      ]) {
        expect(res.status, JSON.stringify(res.body)).toBe(403);
      }
      expect(await items()).toBe(before);
      expect(await read(note, ['x_date', 'x_state'], 'acct')).toMatchObject({ x_state: 'draft' });
      // sales, even the owner of the document, cannot edit it either
      denied(await post('model/x_invoice/write', { ids: [note], values: { x_reason: 'x' } }, 'alice'));
      // an ordinary credit note draft is still editable by an accountant (T4 path unchanged)
      const ordinary = (await su.model('x_invoice').create({
        ...header(), x_type: 'refund', x_origin_id: original, x_reason: 'Price correction',
        x_item_ids: [{ op: 'create', values: { x_name: 'Correction', x_account_id: ids.revenue, x_amount: 100, x_tax_id: ids.vat } }],
      })).ids[0]!;
      await ok('model/x_invoice/write', { ids: [ordinary], values: { x_reason: 'Edited by an accountant' } }, 'acct');
    });

    it('refuses a cancellation note whose VAT, total, date or receivable was changed in the draft', async () => {
      const original = await invoice(1000);
      const note = await draftCancel(original);
      const [item] = (await rows('x_invoice_item', [['x_invoice_id', '=', note], ['x_is_base', '=', true]], ['id'])).map((r) => r.id as number);
      const refusedWith = async (pattern: RegExp) => {
        const res = await postCancel(note);
        expect(res.status, JSON.stringify(res.body)).toBe(422);
        expect(JSON.stringify(res.body)).toMatch(pattern);
        expect(await read(note, ['x_state'])).toMatchObject({ x_state: 'draft' });
      };
      // VAT code removed: the untaxed amount stays, the VAT does not
      await ok('model/x_invoice_item/write', { ids: [item!], values: { x_tax_id: false } }, 'accmgr');
      await refusedWith(/ภาษีและยอดรวมของใบยกเลิกต้องเท่ากับใบกำกับภาษีเดิม/);
      await ok('model/x_invoice_item/write', { ids: [item!], values: { x_tax_id: ids.vat } }, 'accmgr');
      // dated before the original
      await ok('model/x_invoice/write', { ids: [note], values: { x_date: '2026-03-09' } }, 'accmgr');
      await refusedWith(/วันที่ของใบยกเลิกต้องไม่ก่อนวันที่ของใบกำกับภาษีเดิม/);
      // dated the same day as the original is fine for the check; another receivable is not
      await ok('model/x_invoice/write', { ids: [note], values: { x_date: '2026-03-10', x_receivable_id: ids.bank } }, 'accmgr');
      await refusedWith(/บัญชีลูกหนี้ของใบยกเลิกต้องตรงกับใบกำกับภาษีเดิม/);
      await ok('model/x_invoice/write', { ids: [note], values: { x_receivable_id: ids.receivable } }, 'accmgr');
      expect((await postCancel(note)).status).toBe(200);
      expect(await read(original, ['x_cancelled', 'x_refunded'])).toMatchObject({ x_cancelled: true, x_refunded: -1000 });
    });

    it('trusts the accounting manager with the revenue account of the lines (documented): the totals still have to match', async () => {
      const original = await invoice(1000);
      const note = await draftCancel(original);
      const [item] = (await rows('x_invoice_item', [['x_invoice_id', '=', note], ['x_is_base', '=', true]], ['id'])).map((r) => r.id as number);
      const other = (await su.model('x_ledger_account').create({ x_code: '4100', x_name: 'Other revenue', x_company_id: ids.company })).ids[0]!;
      await ok('model/x_invoice_item/write', { ids: [item!], values: { x_account_id: other } }, 'accmgr');
      expect((await postCancel(note)).status).toBe(200);
    });
  });
}
