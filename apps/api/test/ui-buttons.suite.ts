/**
 * `POST /api/ui/buttons/:model` (T8, G3): the buttons of a model with their guards and, per record, whether the
 * caller can press each one now. Runs on the Thai starter pack (it has real guards and group-restricted
 * transitions). The answer comes from a rolled-back run of the real button, so it must agree with a real press
 * and leave no trace.
 */
import 'reflect-metadata';
import type { INestApplication } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { ButtonService } from '@nexa/engine';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { AppModule } from '../src/app.module';
import { AuthService } from '../src/engine/auth.service';
import { EngineService } from '../src/engine/engine.service';
import { uiButtons } from '../src/engine/ui-buttons';

type Json = Record<string, unknown>;
interface Res { status: number; body: Json }

export function uiButtonsSuite(pgUrl?: string): void {
  const TENANT = pgUrl ? `uibtn_${Date.now().toString(36)}` : 'uibtn';
  type Login = 'admin' | 'acct' | 'alice' | 'mgr';
  type SuEnv = ReturnType<Awaited<ReturnType<EngineService['tenant']>>['env']>;
  let app: INestApplication;
  let suEnv: SuEnv;
  let base: URL;
  const tokens = {} as Record<Login, string>;
  const ids: Record<string, number> = {};

  async function call(method: 'GET' | 'POST', path: string, body: unknown, token?: string): Promise<Res> {
    const response = await fetch(new URL(`/api/${path}`, base), {
      method, headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await response.text();
    return { status: response.status, body: (text ? JSON.parse(text) : {}) as Json };
  }
  const post = (path: string, body: unknown, who: Login) => call('POST', path, body, tokens[who]);
  const ok = async (path: string, body: unknown, who: Login) => {
    const res = await post(path, body, who);
    if (res.status !== 200) throw new Error(`${path} as ${who}: HTTP ${res.status} ${JSON.stringify(res.body).slice(0, 400)}`);
    return res.body;
  };
  const buttons = async (model: string, who: Login, recordIds?: number[]) => {
    const res = await post(`ui/buttons/${model}`, recordIds === undefined ? {} : { ids: recordIds }, who);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const list = res.body.buttons as { action: string | null; guard: string | null; records?: Record<string, { enabled: boolean; reason?: string }> }[];
    return (action: string) => list.find((b) => b.action === action)!;
  };
  const stateOf = async (id: number) => ((await ok('model/x_sale_order/read', { ids: [id], fields: ['x_state'] }, 'admin')).records as Json[])[0]!.x_state;
  const invoicesOf = async (order: number) => ((await ok('model/x_invoice/search_read', { domain: [['x_order_id', '=', order]], fields: ['id'] }, 'admin')).records as Json[]).length;

  beforeAll(async () => {
    vi.stubEnv('NODE_ENV', 'production');
    if (pgUrl) { vi.stubEnv('NEXA_DB', 'postgres'); vi.stubEnv('NEXA_PG_URL', pgUrl); } else { vi.stubEnv('NEXA_DB', 'pglite'); vi.stubEnv('NEXA_DATA_DIR', ':memory:'); }
    vi.stubEnv('NEXA_TENANTS', TENANT);
    vi.stubEnv('NEXA_MODULES', 'base,uom,product,account_core');
    app = await NestFactory.create(AppModule, { logger: false, abortOnError: false });
    await app.listen(0, '127.0.0.1');
    base = new URL(await app.getUrl());
    suEnv = (await app.get(EngineService).tenant(TENANT)).env({ uid: 1 });
    const su = suEnv;
    const find = async (model: string, domain: unknown[]) => (await su.model(model).search(domain as never, { limit: 1, order: 'id' })).ids[0]!;
    const [mainCompany] = (await su.model('res.company').search([], { limit: 1, order: 'id' })).ids;
    ids.thb = await find('res.currency', [['name', '=', 'THB'], ['active', 'in', [true, false]]]);
    await su.model('res.currency').browse([ids.thb]).write({ active: true });
    ids.company = (await su.model('res.company').create({ name: 'Thai Co., Ltd.', currency_id: ids.thb })).ids[0]!;
    const adminId = await find('res.users', [['login', '=', 'admin']]);
    ids.admin = adminId;
    await su.model('res.users').browse([adminId]).write({ company_id: ids.company, company_ids: [mainCompany!, ids.company] });
    const auth = app.get(AuthService);
    const login = async (l: Login) => {
      const password = `${l}-buttons-password-unique`;
      await auth.provisionPassword(TENANT, l, password);
      const res = await call('POST', 'auth/login', { tenant: TENANT, login: l, password });
      tokens[l] = (res.body as { accessToken: string }).accessToken;
    };
    await login('admin');
    const applied = await post('packs/th_accounting/apply', { params: { company: ids.company } }, 'admin');
    expect(applied.status, JSON.stringify(applied.body)).toBe(200);
    const roles: Record<string, string> = { acct: 'th_acc.accountant', alice: 'th_acc.sales_user', mgr: 'th_acc.sales_manager' };
    for (const [l, code] of Object.entries(roles)) {
      ids[l] = (await su.model('res.users').create({
        name: l, login: l, company_id: ids.company, company_ids: [ids.company], group_ids: [await find('res.groups', [['code', '=', code]])],
      })).ids[0]!;
      await login(l as Login);
    }
    ids.team = (await su.model('x_sales_team').create({ x_name: 'Team', x_company_id: ids.company, x_manager_id: ids.mgr, x_member_ids: [ids.alice] })).ids[0]!;
    ids.receivable = await find('x_ledger_account', [['x_code', '=', '1100'], ['x_company_id', '=', ids.company]]);
    ids.revenue = await find('x_ledger_account', [['x_code', '=', '4000'], ['x_company_id', '=', ids.company]]);
    ids.vat = await find('account.tax', [['name', '=', 'VAT 7%']]);
    await su.model('res.company').browse([ids.company]).write({ x_vat: '0105500000002', x_branch: '00000' });
    ids.buyer = (await su.model('res.partner').create({ name: 'Buyer Co.', x_vat: '0105500000001', x_branch: '00001', x_receivable_id: ids.receivable })).ids[0]!;
    const order = async (user: number, team: number | false) => (await su.model('x_sale_order').create({
      x_company_id: ids.company, x_currency_id: ids.thb, x_company_currency_id: ids.thb, x_partner_id: ids.buyer, x_date: '2026-03-10',
      x_user_id: user, x_team_id: team,
      x_line_ids: [{ op: 'create', values: { x_name: 'Service', x_account_id: ids.revenue, x_qty: 1, x_price_unit: 100, x_tax_id: ids.vat } }],
    })).ids[0]!;
    ids.order = await order(ids.alice!, ids.team!);
    ids.hidden = await order(ids.mgr!, false);
  }, 240_000);

  afterAll(async () => {
    await app?.close();
    vi.unstubAllEnvs();
  });

  describe(`ui/buttons (${pgUrl ? 'PostgreSQL' : 'PGlite'})`, { timeout: 60_000 }, () => {
    it('needs a login, read access to the model and a known model', async () => {
      expect((await call('POST', 'ui/buttons/x_sale_order', {})).status).toBe(401);
      expect((await call('POST', 'ui/buttons/x_sale_order', {}, 'not-a-token')).status).toBe(401);
      // sales has no rights on the ledger: refused, not an empty list
      expect((await post('ui/buttons/x_ledger_line', {}, 'alice')).status).toBe(403);
      const unknown = await post('ui/buttons/x_nope', {}, 'admin');
      expect(unknown.status, JSON.stringify(unknown.body)).toBeGreaterThanOrEqual(400);
      expect(unknown.status).toBeLessThan(500);
    });

    it('lists the buttons of a model with their guards and no records when no ids are given', async () => {
      const list = await buttons('x_sale_order', 'alice');
      expect(list('th_acc.order_confirm').guard).toBe("x_state == 'draft' && x_line_ids.count() > 0");
      expect(list('th_acc.order_invoice').guard).toBe("x_state == 'sale'");
      expect(list('th_acc.order_confirm').records).toBeUndefined();
      const empty = await buttons('x_sale_order', 'alice', []);
      expect(empty('th_acc.order_confirm').records).toBeUndefined();
    });

    it('says per record whether the caller can press now: guard, missing right, or fine', async () => {
      const alice = await buttons('x_sale_order', 'alice', [ids.order!]);
      expect(alice('th_acc.order_confirm').records![ids.order!]).toMatchObject({ enabled: true });
      expect(alice('th_acc.order_invoice').records![ids.order!]).toMatchObject({ enabled: false, reason: 'guard' });
      // an accountant is no salesperson: the confirm transition is refused for the group (and the order is visible to them)
      const acct = await buttons('x_sale_order', 'acct', [ids.order!]);
      expect(acct('th_acc.order_confirm').records![ids.order!]).toMatchObject({ enabled: false, reason: 'access' });
      // probing leaves nothing behind
      expect(await stateOf(ids.order!)).toBe('draft');
    });

    it('agrees with a real press, and leaves no order state or invoice behind', async () => {
      expect((await post('model/x_sale_order/button', { ids: [ids.order], action: 'th_acc.order_confirm' }, 'alice')).status).toBe(200);
      expect(await stateOf(ids.order!)).toBe('sale');
      const mgr = await buttons('x_sale_order', 'mgr', [ids.order!]);
      const acct = await buttons('x_sale_order', 'acct', [ids.order!]);
      expect(mgr('th_acc.order_invoice').records![ids.order!]).toMatchObject({ enabled: false, reason: 'access' });
      expect(acct('th_acc.order_invoice').records![ids.order!]).toMatchObject({ enabled: true });
      expect(mgr('th_acc.order_confirm').records![ids.order!]).toMatchObject({ enabled: false, reason: 'guard' });
      // the accountant's probe ran the whole invoice action and rolled it back
      expect(await stateOf(ids.order!)).toBe('sale');
      expect(await invoicesOf(ids.order!)).toBe(0);
      // real presses give the same answers
      expect((await post('model/x_sale_order/button', { ids: [ids.order], action: 'th_acc.order_invoice' }, 'mgr')).status).toBe(403);
      expect(await invoicesOf(ids.order!)).toBe(0);
      expect((await post('model/x_sale_order/button', { ids: [ids.order], action: 'th_acc.order_invoice' }, 'acct')).status).toBe(200);
      expect(await stateOf(ids.order!)).toBe('invoiced');
      expect(await invoicesOf(ids.order!)).toBe(1);
      // and now nobody can invoice it again
      const again = await buttons('x_sale_order', 'acct', [ids.order!]);
      expect(again('th_acc.order_invoice').records![ids.order!]).toMatchObject({ enabled: false, reason: 'guard' });
    });

    it('refuses records the caller cannot read, missing ids and oversized or malformed id lists', async () => {
      // an order of somebody else's, and one that does not exist: the same refusal, nothing about them is told
      const foreign = await post('ui/buttons/x_sale_order', { ids: [ids.hidden] }, 'alice');
      const missing = await post('ui/buttons/x_sale_order', { ids: [999_999] }, 'alice');
      expect(foreign.status, JSON.stringify(foreign.body)).toBe(403);
      expect(missing.status, JSON.stringify(missing.body)).toBe(403);
      expect(JSON.stringify(foreign.body)).toBe(JSON.stringify(missing.body));
      // one unreadable id spoils the whole call (no partial answer about readable ones)
      expect((await post('ui/buttons/x_sale_order', { ids: [ids.order, ids.hidden] }, 'alice')).status).toBe(403);
      expect((await post('ui/buttons/x_sale_order', { ids: Array.from({ length: 21 }, (_, i) => i + 1) }, 'admin')).status).toBe(400);
      expect((await post('ui/buttons/x_sale_order', { ids: [1.5] }, 'admin')).status).toBe(400);
      expect((await post('ui/buttons/x_sale_order', { ids: 'all' }, 'admin')).status).toBe(400);
      expect((await post('ui/buttons/x_sale_order', { other: true }, 'admin')).status).toBe(400);
    });
    describe('load and safety', () => {
      const teams = async () => (await suEnv.model('x_sales_team').search([['x_name', '=', 'probe']])).ids.length;

      it('rolls a probe back completely when the button fails half way', async () => {
        const env = suEnv;
        await env.model('ir.actions.server').create({ key: 'test.probe_make', model_name: 'x_sale_order', type: 'create_record', target_model: 'x_sales_team', values_json: JSON.stringify({ x_name: "'probe'", x_company_id: 'record.x_company_id' }) });
        await env.model('ir.actions.server').create({ key: 'test.probe_bad', model_name: 'x_sale_order', type: 'update_record', values_json: JSON.stringify({ x_state: "'nope'" }) });
        await env.model('ir.actions.server').create({ key: 'test.probe_fail', model_name: 'x_sale_order', type: 'multi', child_keys: 'test.probe_make,test.probe_bad' });
        await env.model('ir.button').create({ model_name: 'x_sale_order', action: 'test.probe_fail' });
        const res = await buttons('x_sale_order', 'admin', [ids.hidden!]);
        const state = res('test.probe_fail').records![ids.hidden!]!;
        expect(state.enabled).toBe(false);
        expect(['blocked', 'access']).toContain(state.reason);
        // the team the first step created is gone, whatever the second step did
        expect(await teams()).toBe(0);
        // a real press fails and leaves nothing as well
        expect((await post('model/x_sale_order/button', { ids: [ids.hidden], action: 'test.probe_fail' }, 'admin')).status).toBeGreaterThanOrEqual(400);
        expect(await teams()).toBe(0);
      });

      it('does not run a button whose guard fails: the guard answers first', async () => {
        const env = suEnv;
        // the same failing action behind a guard that never holds: if it ran, the reason would be blocked, not guard
        await env.model('ir.actions.server').create({ key: 'test.probe_guarded', model_name: 'x_sale_order', type: 'multi', child_keys: 'test.probe_make,test.probe_bad' });
        await env.model('ir.button').create({ model_name: 'x_sale_order', action: 'test.probe_guarded', guard: "x_state == 'never'" });
        const res = await buttons('x_sale_order', 'admin', [ids.hidden!]);
        expect(res('test.probe_guarded').records![ids.hidden!]).toMatchObject({ enabled: false, reason: 'guard' });
        expect(await teams()).toBe(0);
      });

      it('answers for a method button without running anything it should not', async () => {
        const env = suEnv;
        const before = (await env.model('x_sale_order').search([])).ids.length;
        await env.model('ir.button').create({ model_name: 'x_sale_order', method: 'unlink' });
        const res = await post('ui/buttons/x_sale_order', { ids: [ids.hidden] }, 'admin');
        expect(res.status, JSON.stringify(res.body)).toBe(200);
        const method = (res.body.buttons as { method: string | null; action: string | null; records?: Record<string, { enabled: boolean }> }[]).find((b) => b.method === 'unlink')!;
        expect(method.action).toBeNull();
        expect(method.records![ids.hidden!]!.enabled).toBe(false);
        expect((await env.model('x_sale_order').search([])).ids.length).toBe(before);
      });

      it('turns an unexpected failure of one probe into an error entry, not a 500, and keeps going', async () => {
        const spy = vi.spyOn(ButtonService.prototype, 'execute').mockRejectedValueOnce(new Error('boom: connection to 10.1.2.3 lost'));
        try {
          const env = await app.get(EngineService).env(TENANT, ids.admin!);
          const result = await uiButtons(env, 'x_sale_order', [ids.hidden!]);
          const states = result.buttons.map((b) => b.records![ids.hidden!]!);
          expect(states[0]).toMatchObject({ enabled: false, reason: 'error' });
          expect(JSON.stringify(states[0])).not.toMatch(/boom|10\.1\.2\.3/);
          // the other buttons were still probed
          expect(states.slice(1).every((s) => typeof s.enabled === 'boolean')).toBe(true);
        } finally {
          spy.mockRestore();
        }
      });

      it('refuses to probe more than the allowed records x buttons, with a clear 400, and probes nothing', async () => {
        const env = suEnv;
        // x_invoice has four buttons; two more make six: 20 records x 6 = 120 > 100
        await env.model('ir.button').create({ model_name: 'x_invoice', action: 'th_acc.invoice_vat' });
        await env.model('ir.button').create({ model_name: 'x_invoice', action: 'th_acc.invoice_receivable' });
        const invoices: number[] = [];
        for (let i = 0; i < 20; i++) {
          invoices.push((await env.model('x_invoice').create({
            x_company_id: ids.company, x_currency_id: ids.thb, x_company_currency_id: ids.thb, x_partner_id: ids.buyer, x_receivable_id: ids.receivable, x_date: '2026-03-10', x_user_id: ids.acct,
          })).ids[0]!);
        }
        const res = await post('ui/buttons/x_invoice', { ids: invoices }, 'admin');
        expect(res.status, JSON.stringify(res.body)).toBe(400);
        expect(JSON.stringify(res.body)).toMatch(/เกินที่อนุญาต/);
        expect(JSON.stringify(res.body)).toMatch(/exceeds the limit of 100/);
        // nothing was run: no draft got an item from the VAT or receivable actions
        expect((await env.model('x_invoice_item').search([['x_invoice_id', 'in', invoices]])).ids).toHaveLength(0);
        // a smaller request is answered
        const ok10 = await post('ui/buttons/x_invoice', { ids: invoices.slice(0, 10) }, 'admin');
        expect(ok10.status, JSON.stringify(ok10.body)).toBe(200);
        expect((await env.model('x_invoice_item').search([['x_invoice_id', 'in', invoices]])).ids).toHaveLength(0);
      });

      it('gives up after the time budget instead of running on, and keeps nothing', async () => {
        const env = await app.get(EngineService).env(TENANT, ids.admin!);
        await expect(uiButtons(env, 'x_sale_order', [ids.hidden!], { timeoutMs: 0 })).rejects.toMatchObject({ status: 408 });
        expect(await teams()).toBe(0);
      });
    });
  });
}
