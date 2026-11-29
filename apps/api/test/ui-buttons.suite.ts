/**
 * `POST /api/ui/buttons/:model` (T8, G3): the buttons of a model with their guards and, per record, whether the
 * caller can press each one now. Runs on the Thai starter pack (it has real guards and group-restricted
 * transitions). The answer comes from a rolled-back run of the real button, so it must agree with a real press
 * and leave no trace.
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

export function uiButtonsSuite(pgUrl?: string): void {
  const TENANT = pgUrl ? `uibtn_${Date.now().toString(36)}` : 'uibtn';
  type Login = 'admin' | 'acct' | 'alice' | 'mgr';
  let app: INestApplication;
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
    const su = (await app.get(EngineService).tenant(TENANT)).env({ uid: 1 });
    const find = async (model: string, domain: unknown[]) => (await su.model(model).search(domain as never, { limit: 1, order: 'id' })).ids[0]!;
    const [mainCompany] = (await su.model('res.company').search([], { limit: 1, order: 'id' })).ids;
    ids.thb = await find('res.currency', [['name', '=', 'THB'], ['active', 'in', [true, false]]]);
    await su.model('res.currency').browse([ids.thb]).write({ active: true });
    ids.company = (await su.model('res.company').create({ name: 'Thai Co., Ltd.', currency_id: ids.thb })).ids[0]!;
    const adminId = await find('res.users', [['login', '=', 'admin']]);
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
  });
}
