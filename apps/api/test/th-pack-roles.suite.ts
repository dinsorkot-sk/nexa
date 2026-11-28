/**
 * Thai accounting starter pack: role smoke test (T1b). After `packs/th_accounting/apply` the four roles
 * (sales user, sales manager, accountant, accounting manager) see and do only what the matrix allows:
 * ACLs per role, record rules by company / owner / sales team, the restricted `x_residual` field and the
 * `groups` of the invoice `post` transition. Fixtures are written with the superuser env (harness only);
 * every assertion goes through HTTP as the role under test.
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

export function thPackRolesSuite(pgUrl?: string): void {
  const TENANT = pgUrl ? `throles_${Date.now().toString(36)}` : 'throles';
  const LOGINS = ['admin', 'alice', 'bob', 'mgr1', 'mgr2', 'acct', 'accmgr'] as const;
  type Login = (typeof LOGINS)[number];
  let app: INestApplication;
  let base: URL;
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
  const searchRead = async (model: string, who: Login, fields = ['id'], domain: unknown[] = []) =>
    (await ok(`model/${model}/search_read`, { domain, fields, order: 'id' }, who)).records as Json[];
  const visible = async (model: string, who: Login) => (await searchRead(model, who)).map((r) => r.id as number);
  const denied = (res: Res) => { expect(res.status, JSON.stringify(res.body)).toBe(403); };
  const refused = (res: Res) => { expect(res.status, JSON.stringify(res.body)).toBeGreaterThanOrEqual(400); expect(res.status).toBeLessThan(500); };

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
    const thb = await find('res.currency', [['name', '=', 'THB'], ['active', 'in', [true, false]]]);
    await su.model('res.currency').browse([thb]).write({ active: true });
    ids.thb = thb;
    ids.companyA = (await su.model('res.company').create({ name: 'Thai Co., Ltd.', currency_id: thb })).ids[0]!;
    ids.companyB = (await su.model('res.company').create({ name: 'Other Thai Co., Ltd.', currency_id: thb })).ids[0]!;
    const admin = await find('res.users', [['login', '=', 'admin']]);
    await su.model('res.users').browse([admin]).write({ company_id: ids.companyA, company_ids: [mainCompany!, ids.companyA, ids.companyB] });
    const auth = app.get(AuthService);
    const passwords = Object.fromEntries(LOGINS.map((l) => [l, `${l}-roles-password-unique`]));
    // admin first: the pack creates the groups the other users join
    await auth.provisionPassword(TENANT, 'admin', passwords.admin!);
    const login = async (l: Login) => {
      const res = await fetch(new URL('/api/auth/login', base), {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ tenant: TENANT, login: l, password: passwords[l] }),
      });
      tokens[l] = ((await res.json()) as Json).accessToken as string;
    };
    await login('admin');
    const applied = await post('packs/th_accounting/apply', { params: { company: ids.companyA } }, 'admin');
    expect(applied.status, JSON.stringify(applied.body)).toBe(200);

    const groupId = (code: string) => find('res.groups', [['code', '=', code]]);
    const roles: Record<Login, string[]> = {
      admin: [], alice: ['th_acc.sales_user'], bob: ['th_acc.sales_user'], mgr1: ['th_acc.sales_manager'], mgr2: ['th_acc.sales_manager'],
      acct: ['th_acc.accountant'], accmgr: ['th_acc.acc_manager'],
    };
    for (const l of LOGINS) {
      if (l === 'admin') continue;
      const groupIds = await Promise.all(roles[l].map(groupId));
      ids[l] = (await su.model('res.users').create({
        name: l, login: l, company_id: ids.companyA, company_ids: [ids.companyA], group_ids: groupIds,
      })).ids[0]!;
      await auth.provisionPassword(TENANT, l, passwords[l]!);
      await login(l);
    }
    // two sales teams, a manager each; bob also has documents without a team
    const team = async (name: string, manager: number, member: number) => (await su.model('x_sales_team').create({
      x_name: name, x_company_id: ids.companyA, x_manager_id: manager, x_member_ids: [member],
    })).ids[0]!;
    ids.team1 = await team('Team 1', ids.mgr1!, ids.alice!);
    ids.team2 = await team('Team 2', ids.mgr2!, ids.bob!);

    ids.receivable = await find('x_ledger_account', [['x_code', '=', '1100'], ['x_company_id', '=', ids.companyA]]);
    ids.revenue = await find('x_ledger_account', [['x_code', '=', '4000'], ['x_company_id', '=', ids.companyA]]);
    ids.vat = await find('account.tax', [['name', '=', 'VAT 7%']]);
    await su.model('res.company').browse([ids.companyA]).write({ x_vat: '0105500000002', x_branch: '00000' });
    ids.buyer = (await su.model('res.partner').create({ name: 'Buyer Co.', x_vat: '0105500000001', x_branch: '00001', x_receivable_id: ids.receivable })).ids[0]!;

    const header = (company: number) => ({ x_company_id: company, x_currency_id: thb, x_company_currency_id: thb, x_partner_id: ids.buyer, x_date: '2026-03-10' });
    const order = async (key: string, company: number, user: number, teamId: number | false) => {
      ids[key] = (await su.model('x_sale_order').create({ ...header(company), x_user_id: user, x_team_id: teamId })).ids[0]!;
    };
    const invoice = async (key: string, company: number, user: number, teamId: number | false) => {
      ids[key] = (await su.model('x_invoice').create({
        ...header(company), x_user_id: user, x_team_id: teamId, x_receivable_id: ids.receivable,
        x_item_ids: [{ op: 'create', values: { x_name: 'Service', x_account_id: ids.revenue, x_amount: -1000, x_tax_id: ids.vat } }],
      })).ids[0]!;
    };
    await order('orderAlice', ids.companyA, ids.alice!, ids.team1!);
    await order('orderBob', ids.companyA, ids.bob!, ids.team2!);
    await order('orderBobNoTeam', ids.companyA, ids.bob!, false);
    await order('orderOtherCompany', ids.companyB, ids.alice!, ids.team1!);
    await invoice('invAlice', ids.companyA, ids.alice!, ids.team1!);
    await invoice('invBob', ids.companyA, ids.bob!, ids.team2!);
    await invoice('invBobNoTeam', ids.companyA, ids.bob!, false);
    await invoice('invOtherCompany', ids.companyB, ids.alice!, ids.team1!);
  }, 240_000);

  afterAll(async () => {
    await app?.close();
    vi.unstubAllEnvs();
  });

  describe(`Thai pack roles (${pgUrl ? 'PostgreSQL' : 'PGlite'})`, { timeout: 60_000 }, () => {
    it('applies again without creating anything and defines the four role groups', async () => {
      const again = await ok('packs/th_accounting/apply', { params: { company: ids.companyA } }, 'admin');
      expect(again).toMatchObject({ created: { models: 0, fields: 0, records: 0 } });
      const codes = (await searchRead('res.groups', 'admin', ['code'], [['code', 'in', ['th_acc.sales_user', 'th_acc.sales_manager', 'th_acc.accountant', 'th_acc.acc_manager']]])).map((g) => g.code).sort();
      expect(codes).toEqual(['th_acc.acc_manager', 'th_acc.accountant', 'th_acc.sales_manager', 'th_acc.sales_user']);
    });

    it('lets only the accounting roles post an invoice: sales gets 403, the accountant 200, and then the ledger fills', async () => {
      for (const who of ['alice', 'mgr1'] as const) {
        denied(await post('model/x_invoice/button', { ids: [ids.invAlice], action: 'th_acc.invoice_post' }, who));
      }
      // settings administrators run the system, not the books: posting needs an accounting role
      denied(await post('model/x_invoice/button', { ids: [ids.invAlice], action: 'th_acc.invoice_post' }, 'admin'));
      expect((await searchRead('x_invoice', 'acct', ['x_state'], [['id', '=', ids.invAlice]]))[0]).toMatchObject({ x_state: 'draft' });
      const posted = await post('model/x_invoice/button', { ids: [ids.invAlice], action: 'th_acc.invoice_post' }, 'acct');
      expect(posted.status, JSON.stringify(posted.body)).toBe(200);
      expect((await searchRead('x_invoice', 'acct', ['x_state', 'x_name'], [['id', '=', ids.invAlice]]))[0]).toMatchObject({ x_state: 'posted', x_name: expect.stringMatching(/^INV\//) });
      expect((await searchRead('x_ledger_line', 'acct')).length).toBeGreaterThan(0);
      expect((await searchRead('x_ledger_line', 'accmgr')).length).toBeGreaterThan(0);
    });

    it('(a) refuses sales roles every accounting model: reading x_ledger_line is an AccessError, not an empty list', async () => {
      for (const who of ['alice', 'mgr1'] as const) {
        for (const model of ['x_ledger_line', 'x_ledger_move', 'x_ledger_link', 'x_ledger_full', 'x_ledger_account', 'x_invoice_item', 'x_payment', 'x_payment_item']) {
          denied(await post(`model/${model}/search_read`, { domain: [], fields: ['id'] }, who));
        }
        denied(await post('model/x_invoice/search_read', { domain: [], fields: ['id', 'x_item_ids'] }, who));
      }
    });

    it('(b) sales sees only their own documents, a manager their team, nobody the other company', async () => {
      const o = ids; // order and invoice fixtures per owner/team/company
      expect(await visible('x_sale_order', 'alice')).toEqual([o.orderAlice]);
      expect(await visible('x_sale_order', 'bob')).toEqual([o.orderBob, o.orderBobNoTeam]);
      expect(await visible('x_sale_order', 'mgr1')).toEqual([o.orderAlice]);
      expect(await visible('x_sale_order', 'mgr2')).toEqual([o.orderBob]);
      expect(await visible('x_invoice', 'alice')).toEqual([o.invAlice]);
      expect(await visible('x_invoice', 'bob')).toEqual([o.invBob, o.invBobNoTeam]);
      expect(await visible('x_invoice', 'mgr1')).toEqual([o.invAlice]);
      expect(await visible('x_invoice', 'mgr2')).toEqual([o.invBob]);
      // a document without a team is invisible to every manager (only its owner and the accountants see it)
      expect(await visible('x_invoice', 'mgr1')).not.toContain(o.invBobNoTeam);
      expect(await visible('x_invoice', 'mgr2')).not.toContain(o.invBobNoTeam);
      for (const who of ['acct', 'accmgr'] as const) {
        expect(await visible('x_invoice', who)).toEqual([o.invAlice, o.invBob, o.invBobNoTeam]);
        expect(await visible('x_sale_order', who)).toEqual([o.orderAlice, o.orderBob, o.orderBobNoTeam]);
      }
      // reading a foreign document by id is refused too
      refused(await post('model/x_invoice/read', { ids: [o.invBob], fields: ['x_name'] }, 'alice'));
      refused(await post('model/x_sale_order/write', { ids: [o.orderBob], values: { x_date: '2026-04-01' } }, 'alice'));
    });

    it('(c) hides x_residual from sales but lets them read the payment state', async () => {
      for (const who of ['alice', 'mgr1'] as const) {
        denied(await post('model/x_invoice/read', { ids: [ids.invAlice], fields: ['x_name', 'x_residual'] }, who));
        const state = await post('model/x_invoice/read', { ids: [ids.invAlice], fields: ['x_name', 'x_amount_total', 'x_payment_state'] }, who);
        expect(state.status, JSON.stringify(state.body)).toBe(200);
        expect((state.body.records as Json[])[0]).toMatchObject({ x_payment_state: 'not_paid', x_amount_total: 1070 });
        // finding: an unspecified read asks for every default field, including x_item_ids, so it is refused as a whole
        // (no ACL on x_invoice_item): sales screens must name their fields (plan layer L3)
        const plain = await post('model/x_invoice/read', { ids: [ids.invAlice] }, who);
        denied(plain);
        expect(JSON.stringify(plain.body)).toMatch(/x_invoice_item/);
      }
      for (const who of ['acct', 'accmgr'] as const) {
        const res = await post('model/x_invoice/read', { ids: [ids.invAlice], fields: ['x_residual'] }, who);
        expect(res.status, JSON.stringify(res.body)).toBe(200);
      }
    });

    it('(e) refuses the other company even to roles that see every document of their own', async () => {
      const o = ids;
      for (const who of ['alice', 'mgr1', 'acct', 'accmgr'] as const) {
        expect(await visible('x_invoice', who)).not.toContain(o.invOtherCompany);
        expect(await visible('x_sale_order', who)).not.toContain(o.orderOtherCompany);
        refused(await post('model/x_invoice/read', { ids: [o.invOtherCompany], fields: ['x_name'] }, who));
        refused(await post('model/x_sale_order/read', { ids: [o.orderOtherCompany], fields: ['x_date'] }, who));
      }
      // creating a document in a company the user does not belong to is refused
      refused(await post('model/x_sale_order/create', {
        values: { x_company_id: ids.companyB, x_currency_id: ids.thb, x_company_currency_id: ids.thb, x_date: '2026-03-10' },
      }, 'alice'));
    });
  });
}
