/**
 * Thai accounting starter pack: accounting lock date (T7, decision A7: enforced in the backend, no screen, the
 * accounting manager may only move the date forward). The date lives in `x_period_lock`; the invoice, cancellation
 * and payment posts refuse a document dated on or before it with a Thai message, and the engine's own hard date
 * lock on journal entries stands behind them. Fixtures use the superuser env (harness only).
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

export function thPackLockSuite(pgUrl?: string): void {
  const TENANT = pgUrl ? `thlock_${Date.now().toString(36)}` : 'thlock';
  type Login = 'admin' | 'acct' | 'accmgr' | 'alice' | 'mgr' | 'acctc';
  type SuEnv = ReturnType<Awaited<ReturnType<EngineService['tenant']>>['env']>;
  let app: INestApplication;
  let base: URL;
  let su: SuEnv;
  const tokens = {} as Record<Login, string>;
  const ids: Record<string, number> = {};
  const LOCKED = /งวดบัญชีถูกล็อกแล้ว/;

  async function post(path: string, body: unknown, who: Login): Promise<Res> {
    const response = await fetch(new URL(`/api/${path}`, base), {
      method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${tokens[who]}` }, body: JSON.stringify(body),
    });
    const text = await response.text();
    return { status: response.status, body: (text ? JSON.parse(text) : {}) as Json };
  }
  const ok = async (path: string, body: unknown, who: Login) => {
    const res = await post(path, body, who);
    if (res.status !== 200) throw new Error(`${path} as ${who}: HTTP ${res.status} ${JSON.stringify(res.body).slice(0, 400)}`);
    return res.body;
  };
  const setLock = (date: string, who: Login) => post('model/x_period_lock/write', { ids: [ids.lock], values: { x_lock_date: date } }, who);
  const lockDate = async (who: Login = 'accmgr') => {
    const row = ((await ok('model/x_period_lock/read', { ids: [ids.lock], fields: ['x_lock_date'] }, who)).records as Json[])[0]!;
    return typeof row.x_lock_date === 'string' ? row.x_lock_date.slice(0, 10) : row.x_lock_date;
  };
  const draftInvoice = async (date: string) => (await su.model('x_invoice').create({
    x_company_id: ids.company, x_currency_id: ids.thb, x_company_currency_id: ids.thb, x_partner_id: ids.buyer, x_receivable_id: ids.receivable,
    x_date: date, x_user_id: ids.alice,
    x_item_ids: [{ op: 'create', values: { x_name: 'Service', x_account_id: ids.revenue, x_amount: -1000, x_tax_id: ids.vat } }],
  })).ids[0]!;
  const postInvoice = (id: number, who: Login = 'acct') => post('model/x_invoice/button', { ids: [id], action: 'th_acc.invoice_post' }, who);
  const draftPayment = async (date: string) => ((await ok('model/x_payment/create', { values: {
    x_company_id: ids.company, x_currency_id: ids.thb, x_company_currency_id: ids.thb, x_partner_id: ids.buyer, x_date: date,
    x_amount: 100, x_wht_amount: 0, x_bank_account_id: ids.bank, x_receivable_id: ids.receivable,
  } }, 'acct')).ids as number[])[0]!;
  const refusedLocked = (res: Res) => {
    expect(res.status, JSON.stringify(res.body)).toBe(422);
    expect(JSON.stringify(res.body)).toMatch(LOCKED);
  };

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
      const password = `${l}-lock-password-unique`;
      await auth.provisionPassword(TENANT, l, password);
      const res = await fetch(new URL('/api/auth/login', base), {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ tenant: TENANT, login: l, password }),
      });
      tokens[l] = ((await res.json()) as { accessToken: string }).accessToken;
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
    ids.lock = await find('x_period_lock', [['x_company_id', '=', ids.company]]);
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

  describe(`Thai pack accounting lock date (${pgUrl ? 'PostgreSQL' : 'PGlite'})`, { timeout: 90_000 }, () => {
    it('starts with no lock: any dated document posts', async () => {
      expect(await lockDate()).toBeNull();
      ids.postedOriginal = await draftInvoice('2026-01-15');
      expect((await postInvoice(ids.postedOriginal)).status).toBe(200);
    });

    it('lets only the accounting manager raise the lock date, never lower it', async () => {
      expect((await setLock('2026-02-28', 'accmgr')).status).toBe(200);
      expect(await lockDate()).toBe('2026-02-28');
      expect(await lockDate('acct')).toBe('2026-02-28');
      // everybody else is refused: no write right, no read right, or not in the field's group (a settings admin)
      for (const who of ['acct', 'alice', 'mgr', 'admin'] as const) {
        const res = await setLock('2026-03-31', who);
        expect(res.status, `${who}: ${JSON.stringify(res.body)}`).toBe(403);
      }
      expect(await lockDate()).toBe('2026-02-28');
      // lower or empty is refused even for the manager, same or later is fine
      const lower = await setLock('2026-01-31', 'accmgr');
      expect(lower.status, JSON.stringify(lower.body)).toBeGreaterThanOrEqual(400);
      expect(lower.status).toBeLessThan(500);
      expect(JSON.stringify(lower.body)).toMatch(/can only increase/);
      const cleared = await post('model/x_period_lock/write', { ids: [ids.lock], values: { x_lock_date: false } }, 'accmgr');
      expect(cleared.status, JSON.stringify(cleared.body)).toBeGreaterThanOrEqual(400);
      expect(await lockDate()).toBe('2026-02-28');
      expect((await setLock('2026-02-28', 'accmgr')).status).toBe(200);
      // the lock row itself cannot be created, deleted or pointed at another company by the manager
      expect((await post('model/x_period_lock/unlink', { ids: [ids.lock] }, 'accmgr')).status).toBe(403);
      expect((await post('model/x_period_lock/create', { values: { x_company_id: ids.company } }, 'accmgr')).status).toBe(403);
    });

    it('refuses to post an invoice dated on or before the lock, with a Thai message, and posts the day after', async () => {
      for (const date of ['2026-02-01', '2026-02-28']) {
        const draft = await draftInvoice(date);
        refusedLocked(await postInvoice(draft));
        refusedLocked(await postInvoice(draft, 'accmgr'));
        // nothing was kept
        expect((await su.model('x_ledger_move').search([['x_invoice_id', '=', draft]])).ids).toHaveLength(0);
      }
      const open = await draftInvoice('2026-03-01');
      expect((await postInvoice(open)).status).toBe(200);
    });

    it('refuses a payment dated inside the locked period', async () => {
      const locked = await draftPayment('2026-02-20');
      refusedLocked(await post('model/x_payment/button', { ids: [locked], action: 'th_acc.payment_post' }, 'acct'));
      const open = await draftPayment('2026-03-05');
      expect((await post('model/x_payment/button', { ids: [open], action: 'th_acc.payment_post' }, 'acct')).status).toBe(200);
    });

    it('lets the manager move the lock forward, which closes more of the past', async () => {
      const draft = await draftInvoice('2026-03-10');
      expect((await setLock('2026-03-31', 'accmgr')).status).toBe(200);
      refusedLocked(await postInvoice(draft));
      const later = await draftInvoice('2026-04-01');
      expect((await postInvoice(later)).status).toBe(200);
    });

    it('stands behind the Thai check with the engine hard lock on journal entries', async () => {
      // a draft entry dated inside the lock cannot be posted by any route, whoever tries (a harness-made button)
      await su.model('ir.actions.server').create({ key: 'test.lock_move_post', model_name: 'x_ledger_move', type: 'transition', transition: 'post' });
      await su.model('ir.button').create({ model_name: 'x_ledger_move', action: 'test.lock_move_post' });
      const move = (await su.model('x_ledger_move').create({ x_company_id: ids.company, x_currency_id: ids.thb, x_company_currency_id: ids.thb, x_date: '2026-03-15' })).ids[0]!;
      const res = await post('model/x_ledger_move/button', { ids: [move], action: 'test.lock_move_post' }, 'accmgr');
      expect(res.status, JSON.stringify(res.body)).toBeGreaterThanOrEqual(400);
      expect(res.status).toBeLessThan(500);
    });

    it('holds the lock row against the settings administrator: no delete, no write, no second row', async () => {
      // the administrator reads and creates (the apply step does) but cannot delete or change a row
      for (const [what, res] of [
        ['unlink', await post('model/x_period_lock/unlink', { ids: [ids.lock] }, 'admin')],
        ['write company', await post('model/x_period_lock/write', { ids: [ids.lock], values: { x_company_id: ids.company } }, 'admin')],
        ['write date', await post('model/x_period_lock/write', { ids: [ids.lock], values: { x_lock_date: '2030-01-01' } }, 'admin')],
      ] as const) expect(res.status, `${what}: ${JSON.stringify(res.body)}`).toBe(403);
      const second = await post('model/x_period_lock/create', { values: { x_company_id: ids.company } }, 'admin');
      expect(second.status, JSON.stringify(second.body)).toBeGreaterThanOrEqual(400);
      expect(second.status).toBeLessThan(500);
      expect((await su.model('x_period_lock').search([['x_company_id', '=', ids.company]])).ids).toHaveLength(1);
      expect(await lockDate()).toBe('2026-03-31');
    });

    it('fails closed when the company pointer is repointed or cleared, and re-applying the pack puts it back', async () => {
      const companyB = (await su.model('res.company').create({ name: 'Other Co.', currency_id: ids.thb })).ids[0]!;
      const rowB = (await su.model('x_period_lock').create({ x_company_id: companyB })).ids[0]!;
      const draft = await draftInvoice('2026-04-10');
      // pointing the company at another company's row (no date) would lift the lock; the post refuses instead
      await ok('model/res.company/write', { ids: [ids.company], values: { x_lock_id: rowB } }, 'admin');
      for (const who of ['acct', 'accmgr'] as const) {
        const res = await postInvoice(draft, who);
        expect(res.status, JSON.stringify(res.body)).toBeGreaterThanOrEqual(400);
        expect(res.status).toBeLessThan(500);
        expect(JSON.stringify(res.body)).toMatch(/ไม่พบแถววันล็อกบัญชีของบริษัทนี้|x_period_lock/);
      }
      const payment = await draftPayment('2026-04-10');
      const paid = await post('model/x_payment/button', { ids: [payment], action: 'th_acc.payment_post' }, 'acct');
      expect(paid.status, JSON.stringify(paid.body)).toBeGreaterThanOrEqual(400);
      expect(paid.status).toBeLessThan(500);
      expect(JSON.stringify(paid.body)).toMatch(/ไม่พบแถววันล็อกบัญชีของบริษัทนี้|x_period_lock/);
      // cleared: the same
      await ok('model/res.company/write', { ids: [ids.company], values: { x_lock_id: false } }, 'admin');
      const cleared = await postInvoice(draft);
      expect(cleared.status, JSON.stringify(cleared.body)).toBe(422);
      expect(JSON.stringify(cleared.body)).toMatch(/ไม่พบแถววันล็อกบัญชีของบริษัทนี้/);
      // re-applying restores the pointer to the company's own row, with its date intact
      expect((await post('packs/th_accounting/apply', { params: { company: ids.company } }, 'admin')).status).toBe(200);
      expect(await lockDate()).toBe('2026-03-31');
      expect((await postInvoice(draft)).status).toBe(200);
    });

    it('refuses a company that has no lock row (not set up by the pack), in Thai', async () => {
      const companyC = (await su.model('res.company').create({ name: 'Unset Co.', currency_id: ids.thb })).ids[0]!;
      const password = 'acctc-lock-password-unique';
      const userC = (await su.model('res.users').create({
        name: 'acctc', login: 'acctc', company_id: companyC, company_ids: [companyC],
        group_ids: [(await su.model('res.groups').search([['code', '=', 'th_acc.accountant']])).ids[0]!],
      })).ids[0]!;
      expect(userC).toBeGreaterThan(0);
      await app.get(AuthService).provisionPassword(TENANT, 'acctc', password);
      const login = await fetch(new URL('/api/auth/login', base), { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ tenant: TENANT, login: 'acctc', password }) });
      tokens.acctc = ((await login.json()) as { accessToken: string }).accessToken;
      const draft = (await su.model('x_invoice').create({
        x_company_id: companyC, x_currency_id: ids.thb, x_company_currency_id: ids.thb, x_partner_id: ids.buyer, x_receivable_id: ids.receivable,
        x_date: '2026-06-01', x_user_id: userC,
        x_item_ids: [{ op: 'create', values: { x_name: 'Service', x_account_id: ids.revenue, x_amount: -100, x_tax_id: ids.vat } }],
      })).ids[0]!;
      const res = await postInvoice(draft, 'acctc');
      expect(res.status, JSON.stringify(res.body)).toBe(422);
      expect(JSON.stringify(res.body)).toMatch(/ไม่พบแถววันล็อกบัญชีของบริษัทนี้/);
    });

    it('closes the credit note, the debit note, the cancellation and the payment with withholding too', async () => {
      // the lock is 2026-03-31 and the invoice of 2026-01-15 was posted before it existed
      const original = ids.postedOriginal!;
      const note = async (type: 'refund' | 'debit', date: string) => (await su.model('x_invoice').create({
        x_company_id: ids.company, x_currency_id: ids.thb, x_company_currency_id: ids.thb, x_partner_id: ids.buyer, x_receivable_id: ids.receivable,
        x_date: date, x_user_id: ids.alice, x_type: type, x_origin_id: original, x_reason: 'Price correction',
        x_item_ids: [{ op: 'create', values: { x_name: 'Correction', x_account_id: ids.revenue, x_amount: type === 'refund' ? 100 : -100, x_tax_id: ids.vat } }],
      })).ids[0]!;
      refusedLocked(await postInvoice(await note('refund', '2026-03-20')));
      refusedLocked(await postInvoice(await note('debit', '2026-03-20')));
      // a cancellation dated inside the lock
      const cancel = await post('model/x_invoice/button', { ids: [original], action: 'th_acc.invoice_cancel' }, 'accmgr');
      expect(cancel.status, JSON.stringify(cancel.body)).toBe(200);
      const [draftCancel] = (await su.model('x_invoice').search([['x_origin_id', '=', original], ['x_is_cancel', '=', true]], { order: 'id desc', limit: 1 })).ids;
      await ok('model/x_invoice/write', { ids: [draftCancel], values: { x_date: '2026-03-20' } }, 'accmgr');
      refusedLocked(await post('model/x_invoice/button', { ids: [draftCancel], action: 'th_acc.invoice_post_cancel' }, 'accmgr'));
      // a payment with withholding
      const wht = async (date: string) => ((await ok('model/x_payment/create', { values: {
        x_company_id: ids.company, x_currency_id: ids.thb, x_company_currency_id: ids.thb, x_partner_id: ids.buyer, x_date: date,
        x_amount: 1000, x_wht_amount: 30, x_bank_account_id: ids.bank, x_receivable_id: ids.receivable,
      } }, 'acct')).ids as number[])[0]!;
      // the withholding button is not part of v1: switch it on to prove its lock check still holds
      await ok('model/ir.button/create', { values: { model_name: 'x_payment', action: 'th_acc.payment_post_wht', guard: "x_state == 'draft' && x_wht_amount > 0" } }, 'admin');
      refusedLocked(await post('model/x_payment/button', { ids: [await wht('2026-03-05')], action: 'th_acc.payment_post_wht' }, 'acct'));
      const open = await post('model/x_payment/button', { ids: [await wht('2026-05-05')], action: 'th_acc.payment_post_wht' }, 'acct');
      expect(open.status, JSON.stringify(open.body)).toBe(200);
    });

    it('cannot be moved to another company by the manager: the company rule judges the new value too', async () => {
      // a manager could otherwise point the row away and let somebody who can create rows start a new, dateless one
      const companyB = (await su.model('res.company').create({ name: 'Moved-to Co.', currency_id: ids.thb })).ids[0]!;
      const draft = await draftInvoice('2026-03-20');
      refusedLocked(await postInvoice(draft));
      const moved = await post('model/x_period_lock/write', { ids: [ids.lock], values: { x_company_id: companyB } }, 'accmgr');
      expect(moved.status, JSON.stringify(moved.body)).toBe(403);
      expect(JSON.stringify(moved.body)).toMatch(/Record rules forbid write/);
      // not even with the company among the manager's companies: only the active company counts, and the row of another company is not theirs to see
      await su.model('res.users').browse([ids.accmgr!]).write({ company_ids: [ids.company, companyB] });
      expect((await post('model/x_period_lock/write', { ids: [ids.lock], values: { x_company_id: companyB } }, 'accmgr')).status).toBe(403);
      // nothing changed: the lock holds, the manager cannot create a row, and the administrator cannot write one
      expect((await post('model/x_period_lock/create', { values: { x_company_id: companyB } }, 'accmgr')).status).toBe(403);
      expect((await post('model/x_period_lock/write', { ids: [ids.lock], values: { x_company_id: companyB } }, 'admin')).status).toBe(403);
      expect(await lockDate()).toBe('2026-03-31');
      refusedLocked(await postInvoice(draft));
    });
  });
}
