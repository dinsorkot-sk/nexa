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
import type { CompiledSql, SqlDriver } from '@nexa/engine';

type Json = Record<string, unknown>;
interface Res { status: number; body: Json }

function installOrderLockBarrier(driver: SqlDriver) {
  const originalQuery = driver.query.bind(driver);
  let arrivals = 0;
  let releaseWinner!: () => void;
  let releaseLoser!: () => void;
  const winnerGate = new Promise<void>((resolve) => { releaseWinner = resolve; });
  const loserGate = new Promise<void>((resolve) => { releaseLoser = resolve; });
  const waiters = new Map<number, { resolve: () => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> }>();
  const waitForArrivals = (target: number, timeoutMs = 10_000): Promise<void> => {
    if (arrivals >= target) return Promise.resolve();
    return new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        waiters.delete(target);
        reject(new Error(`Timed out waiting for ${target} order-lock arrival(s); saw ${arrivals}`));
      }, timeoutMs);
      waiters.set(target, { resolve: () => { clearTimeout(timer); resolve(); }, reject, timer });
    });
  };
  driver.query = async <T = Record<string, unknown>>(sql: CompiledSql): Promise<T[]> => {
    if (arrivals < 2 && /SELECT t\.id FROM "x_sale_order" t[\s\S]*FOR UPDATE OF t/.test(sql.text)) {
      const arrival = ++arrivals;
      const waiter = waiters.get(arrival);
      if (waiter) { waiters.delete(arrival); waiter.resolve(); }
      await (arrival === 1 ? winnerGate : loserGate);
    }
    return originalQuery<T>(sql);
  };
  return {
    get arrivals() { return arrivals; },
    waitForArrivals,
    releaseWinner,
    releaseLoser,
    releaseBoth() { releaseWinner(); releaseLoser(); },
    restore() { for (const waiter of waiters.values()) { clearTimeout(waiter.timer); waiter.reject(new Error('Order-lock barrier restored')); } waiters.clear(); driver.query = originalQuery; },
  };
}

async function cleanupRaceSetup(barrier: ReturnType<typeof installOrderLockBarrier>, started: Promise<unknown>[], drainMs = 1_000): Promise<void> {
  barrier.releaseBoth();
  barrier.restore();
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    Promise.all(started.map((request) => request.then(() => undefined, () => undefined))),
    new Promise<void>((resolve) => { timer = setTimeout(resolve, drainMs); }),
  ]);
  if (timer) clearTimeout(timer);
}

export function thPackRolesSuite(pgUrl?: string): void {
  const TENANT = pgUrl ? `throles_${Date.now().toString(36)}` : 'throles';
  const LOGINS = ['admin', 'alice', 'bob', 'mgr1', 'mgr2', 'acct', 'accmgr'] as const;
  type Login = (typeof LOGINS)[number];
  type SuEnv = ReturnType<Awaited<ReturnType<EngineService['tenant']>>['env']>;
  let app: INestApplication;
  let su: SuEnv;
  let base: URL;
  const tokens = {} as Record<Login, string>;
  const ids: Record<string, number> = {};

  async function post(path: string, body: unknown, who: Login): Promise<Res> {
    return postWithToken(path, body, tokens[who]);
  }
  async function postWithToken(path: string, body: unknown, token: string, signal?: AbortSignal): Promise<Res> {
    const response = await fetch(new URL(`/api/${path}`, base), {
      method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` }, body: JSON.stringify(body), signal,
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
  const idOf = (v: unknown) => (Array.isArray(v) ? v[0] : v && typeof v === 'object' ? (v as { id: unknown }).id : v);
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
    su = (await app.get(EngineService).tenant(TENANT)).env({ uid: 1 });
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
    // a manager's own documents without a team
    await order('orderMgrNoTeam', ids.companyA, ids.mgr1!, false);
    await invoice('invMgrNoTeam', ids.companyA, ids.mgr1!, false);
  }, 240_000);

  afterAll(async () => {
    await app?.close();
    vi.unstubAllEnvs();
  });

  describe(`Thai pack roles (${pgUrl ? 'PostgreSQL' : 'PGlite'})`, { timeout: 60_000 }, () => {
    it('cleans the order-lock barrier when the first or second arrival times out', async () => {
      const queryCalls: string[] = [];
      const driver: SqlDriver = {
        query: async <T = Record<string, unknown>>(sql: CompiledSql) => { queryCalls.push(sql.text); return [] as T[]; },
        transaction: async () => { throw new Error('unused in barrier simulation'); },
        close: async () => undefined,
      };
      const lockSql: CompiledSql = { text: 'SELECT t.id FROM "x_sale_order" t WHERE t.id=$1 ORDER BY t.id FOR UPDATE OF t', params: [1] };
      const delayedLock = (delayMs: number) => new Promise<void>((resolve, reject) => {
        setTimeout(() => { void driver.query(lockSql).then(() => resolve(), reject); }, delayMs);
      });

      // Late first arrival: timeout occurs before any query enters the hook. Cleanup restores
      // driver.query and opens both gates; the late query must call the original driver.
      const firstGate = installOrderLockBarrier(driver);
      const lateFirst = delayedLock(20);
      const observedFirst = lateFirst.then(() => undefined, () => undefined);
      await expect(firstGate.waitForArrivals(1, 1)).rejects.toThrow('Timed out waiting for 1');
      await cleanupRaceSetup(firstGate, [observedFirst], 100);
      await lateFirst;
      expect(firstGate.arrivals).toBe(0);
      expect(queryCalls).toEqual([lockSql.text]);

      // Late second arrival: first query is held at the winner gate, the second misses its
      // deadline, then cleanup opens both gates and lets both requests finish through SQL.
      queryCalls.length = 0;
      const secondGate = installOrderLockBarrier(driver);
      const firstLock = driver.query(lockSql).then(() => undefined);
      const observedLock = firstLock.then(() => undefined, () => undefined);
      await secondGate.waitForArrivals(1, 20);
      const lateSecond = delayedLock(20);
      const observedSecond = lateSecond.then(() => undefined, () => undefined);
      await expect(secondGate.waitForArrivals(2, 1)).rejects.toThrow('Timed out waiting for 2');
      await cleanupRaceSetup(secondGate, [observedLock, observedSecond], 100);
      await Promise.all([firstLock, lateSecond]);
      expect(secondGate.arrivals).toBe(1);
      expect(queryCalls).toEqual([lockSql.text, lockSql.text]);
    });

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
      expect(await visible('x_sale_order', 'mgr1')).toEqual([o.orderAlice, o.orderMgrNoTeam]);
      expect(await visible('x_sale_order', 'mgr2')).toEqual([o.orderBob]);
      expect(await visible('x_invoice', 'alice')).toEqual([o.invAlice]);
      expect(await visible('x_invoice', 'bob')).toEqual([o.invBob, o.invBobNoTeam]);
      expect(await visible('x_invoice', 'mgr1')).toEqual([o.invAlice, o.invMgrNoTeam]);
      expect(await visible('x_invoice', 'mgr2')).toEqual([o.invBob]);
      // a document without a team is invisible to every manager (only its owner and the accountants see it)
      expect(await visible('x_invoice', 'mgr1')).not.toContain(o.invBobNoTeam);
      expect(await visible('x_invoice', 'mgr2')).not.toContain(o.invBobNoTeam);
      // a manager's own document without a team is theirs alone (the owner rule comes with the sales user group they inherit)
      expect(await visible('x_invoice', 'mgr1')).toContain(o.invMgrNoTeam);
      for (const who of ['alice', 'bob', 'mgr2'] as const) {
        expect(await visible('x_invoice', who)).not.toContain(o.invMgrNoTeam);
        expect(await visible('x_sale_order', who)).not.toContain(o.orderMgrNoTeam);
      }
      for (const who of ['acct', 'accmgr'] as const) {
        expect(await visible('x_invoice', who)).toEqual([o.invAlice, o.invBob, o.invBobNoTeam, o.invMgrNoTeam]);
        expect(await visible('x_sale_order', who)).toEqual([o.orderAlice, o.orderBob, o.orderBobNoTeam, o.orderMgrNoTeam]);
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
      const [foreignInvoice] = await su.model('x_invoice').browse(o.invOtherCompany!).read(['x_item_ids']);
      const [foreignId] = foreignInvoice.x_item_ids as number[];
      const item = su.model('x_invoice_item').browse(foreignId!);
      const [before] = await item.read(['x_amount'], { withRowVersion: true });
      denied(await post('model/x_invoice_item/read', { ids: [foreignId], fields: ['x_amount'], with_row_version: true }, 'accmgr'));
      for (const version of [before._row_version, '0']) {
        denied(await post('model/x_invoice/write', { ids: [o.invAlice], values: {
          x_item_ids: [{ op: 'delete', id: foreignId, check_version: version }],
        } }, 'accmgr'));
      }
      expect(await item.read(['x_amount'], { withRowVersion: true })).toEqual([before]);
      // creating a document in a company the user does not belong to is refused
      refused(await post('model/x_sale_order/create', {
        values: { x_company_id: ids.companyB, x_currency_id: ids.thb, x_company_currency_id: ids.thb, x_date: '2026-03-10' },
      }, 'alice'));
    });

    it('(M2) keeps the journal posting to the accounting roles: a settings admin gets 403, an accountant passes the group check', async () => {
      // no pack button posts a bare journal entry, so give the harness one (superuser fixture)
      await su.model('ir.actions.server').create({ key: 'test.move_post', model_name: 'x_ledger_move', type: 'transition', transition: 'post' });
      await su.model('ir.button').create({ model_name: 'x_ledger_move', action: 'test.move_post' });
      const move = (await su.model('x_ledger_move').create({ x_company_id: ids.companyA, x_currency_id: ids.thb, x_company_currency_id: ids.thb, x_date: '2026-03-10' })).ids[0]!;
      denied(await post('model/x_ledger_move/button', { ids: [move], action: 'test.move_post' }, 'admin'));
      for (const who of ['alice', 'mgr1'] as const) refused(await post('model/x_ledger_move/button', { ids: [move], action: 'test.move_post' }, who));
      const accountant = await post('model/x_ledger_move/button', { ids: [move], action: 'test.move_post' }, 'acct');
      expect(accountant.status, JSON.stringify(accountant.body)).not.toBe(403);
      expect(JSON.stringify(accountant.body)).toMatch(/Unbalanced entry/);
    });

    it('(L3) lets sales read the team names of their company', async () => {
      for (const who of ['alice', 'mgr1'] as const) {
        const teams = await searchRead('x_sales_team', who, ['x_name']);
        expect(teams.map((t) => t.x_name)).toEqual(['Team 1', 'Team 2']);
      }
    });

    it('(L1) fixes the salesperson of a document: sales cannot reassign or forge x_user_id, the team stays writable', async () => {
      const lines = [{ op: 'create', values: { x_name: 'Service', x_account_id: ids.revenue, x_qty: 1, x_price_unit: 100, x_tax_id: ids.vat } }];
      const header = { x_company_id: ids.companyA, x_currency_id: ids.thb, x_company_currency_id: ids.thb, x_partner_id: ids.buyer, x_date: '2026-03-12', x_line_ids: lines };
      const created = await ok('model/x_sale_order/create', { values: header }, 'alice');
      ids.flow = (created.ids as number[])[0]!;
      const owner = async (id: number) => idOf((await searchRead('x_sale_order', 'acct', ['x_user_id'], [['id', '=', id]]))[0]!.x_user_id);
      expect(await owner(ids.flow)).toBe(ids.alice);
      denied(await post('model/x_sale_order/write', { ids: [ids.flow], values: { x_user_id: ids.bob } }, 'alice'));
      denied(await post('model/x_sale_order/create', { values: { ...header, x_user_id: ids.bob } }, 'alice'));
      denied(await post('model/x_invoice/write', { ids: [ids.invAlice], values: { x_user_id: ids.bob } }, 'alice'));
      // known limit: the team is not restricted (a salesperson picks it), so sales can file their own order under any team, even one they are not in
      const wrongTeam = await post('model/x_sale_order/write', { ids: [ids.flow], values: { x_team_id: ids.team2 } }, 'alice');
      expect(wrongTeam.status, JSON.stringify(wrongTeam.body)).toBe(200);
      const team = await post('model/x_sale_order/write', { ids: [ids.flow], values: { x_team_id: ids.team1 } }, 'alice');
      expect(team.status, JSON.stringify(team.body)).toBe(200);
      // managers and accountants may reassign
      await ok('model/x_sale_order/write', { ids: [ids.flow], values: { x_user_id: ids.alice } }, 'mgr1');
    });

    it('lets sales confirm their order, forbids the sales manager to invoice it and lets the accountant do it', async () => {
      expect((await searchRead('x_sale_order', 'alice', ['x_state'], [['id', '=', ids.flow]]))[0]).toMatchObject({ x_state: 'draft' });
      const confirmed = await post('model/x_sale_order/button', { ids: [ids.flow], action: 'th_acc.order_confirm' }, 'alice');
      expect(confirmed.status, JSON.stringify(confirmed.body)).toBe(200);
      expect((await searchRead('x_sale_order', 'alice', ['x_state'], [['id', '=', ids.flow]]))[0]).toMatchObject({ x_state: 'sale' });
      // the sales manager (team 1) sees the order but may not turn it into an invoice: the order stays confirmed, no invoice appears
      expect(await visible('x_sale_order', 'mgr1')).toContain(ids.flow);
      denied(await post('model/x_sale_order/button', { ids: [ids.flow], action: 'th_acc.order_invoice' }, 'mgr1'));
      denied(await post('model/x_sale_order/button', { ids: [ids.flow], action: 'th_acc.order_invoice' }, 'alice'));
      expect((await searchRead('x_sale_order', 'acct', ['x_state'], [['id', '=', ids.flow]]))[0]).toMatchObject({ x_state: 'sale' });
      expect(await searchRead('x_invoice', 'acct', ['id'], [['x_order_id', '=', ids.flow]])).toHaveLength(0);
      // the accountant invoices it; the invoice keeps the salesperson and the team
      const invoiced = await post('model/x_sale_order/button', { ids: [ids.flow], action: 'th_acc.order_invoice' }, 'acct');
      expect(invoiced.status, JSON.stringify(invoiced.body)).toBe(200);
      expect((await searchRead('x_sale_order', 'acct', ['x_state'], [['id', '=', ids.flow]]))[0]).toMatchObject({ x_state: 'invoiced' });
      const [made] = await searchRead('x_invoice', 'acct', ['x_user_id', 'x_team_id', 'x_state'], [['x_order_id', '=', ids.flow]]);
      expect(made).toMatchObject({ x_state: 'draft' });
      expect(idOf(made!.x_user_id)).toBe(ids.alice);
      expect(idOf(made!.x_team_id)).toBe(ids.team1);
      expect(await visible('x_invoice', 'alice')).toContain(made!.id);
    });

    it('moves the stored payment state through a partial and a full reconciliation, visible to sales', async () => {
      ids.bank = (await su.model('x_ledger_account').search([['x_code', '=', '1000'], ['x_company_id', '=', ids.companyA]], { limit: 1 })).ids[0]!;
      const state = async (who: Login) => (await searchRead('x_invoice', who, ['x_payment_state'], [['id', '=', ids.invAlice]]))[0]!.x_payment_state;
      expect(await state('alice')).toBe('not_paid');
      const receivable = (extra: unknown[]) => searchRead('x_ledger_line', 'acct', ['id', 'x_residual'], [['x_account_id', '=', ids.receivable], ...extra]);
      const invoiceLine = (await receivable([['x_invoice_id', '=', ids.invAlice]]))[0]!.id as number;
      const pay = async (amount: number) => {
        const payment = (await ok('model/x_payment/create', { values: {
          x_company_id: ids.companyA, x_currency_id: ids.thb, x_company_currency_id: ids.thb, x_partner_id: ids.buyer, x_date: '2026-03-15',
          x_amount: amount, x_wht_amount: 0, x_bank_account_id: ids.bank, x_receivable_id: ids.receivable,
        } }, 'acct')).ids as number[];
        const posted = await post('model/x_payment/button', { ids: payment, action: 'th_acc.payment_post' }, 'acct');
        expect(posted.status, JSON.stringify(posted.body)).toBe(200);
        const open = (await receivable([['x_invoice_id', '=', false], ['x_residual', '!=', 0]])).map((l) => l.id as number);
        const rec = await post('model/x_ledger_line/button', { ids: [invoiceLine, ...open], action: 'th_acc.reconcile' }, 'acct');
        expect(rec.status, JSON.stringify(rec.body)).toBe(200);
      };
      await pay(500);
      for (const who of ['alice', 'mgr1', 'acct'] as const) expect(await state(who)).toBe('partial');
      await pay(570);
      for (const who of ['alice', 'mgr1', 'acct'] as const) expect(await state(who)).toBe('paid');
      // sales still cannot read the amount that is outstanding
      denied(await post('model/x_invoice/read', { ids: [ids.invAlice], fields: ['x_residual'] }, 'alice'));
    });

    it('(T3) locks an order after confirmation: the state moves only by transition and nobody edits a confirmed order', async () => {
      const lines = [{ op: 'create', values: { x_name: 'Service', x_account_id: ids.revenue, x_qty: 2, x_price_unit: 100, x_tax_id: ids.vat } }];
      const header = { x_company_id: ids.companyA, x_currency_id: ids.thb, x_company_currency_id: ids.thb, x_partner_id: ids.buyer, x_date: '2026-03-20', x_team_id: ids.team1, x_line_ids: lines };
      const make = async () => ((await ok('model/x_sale_order/create', { values: header }, 'alice')).ids as number[])[0]!;
      const stateOf = async (id: number) => (await searchRead('x_sale_order', 'acct', ['x_state'], [['id', '=', id]]))[0]!.x_state;
      const lineIds = async (id: number) => (await searchRead('x_sale_order_line', 'acct', ['id'], [['x_order_id', '=', id]])).map((l) => l.id as number);
      const draft = await make();
      const draft2 = await make();

      // the state is not a field to edit, in a draft or at creation
      refused(await post('model/x_sale_order/write', { ids: [draft], values: { x_state: 'sale' } }, 'alice'));
      const forged = await post('model/x_sale_order/create', { values: { ...header, x_state: 'sale' } }, 'alice');
      if (forged.status === 200) expect(await stateOf((forged.body.ids as number[])[0]!)).toBe('draft'); else refused(forged);
      expect(await stateOf(draft)).toBe('draft');
      // confirming needs a sales role and at least one line
      denied(await post('model/x_sale_order/button', { ids: [draft], action: 'th_acc.order_confirm' }, 'acct'));
      const empty = ((await ok('model/x_sale_order/create', { values: { ...header, x_line_ids: [] } }, 'alice')).ids as number[])[0]!;
      refused(await post('model/x_sale_order/button', { ids: [empty], action: 'th_acc.order_confirm' }, 'alice'));
      expect(await stateOf(empty)).toBe('draft');
      // a draft is editable by its owner but not by an accountant (read only)
      await ok('model/x_sale_order/write', { ids: [draft], values: { x_date: '2026-03-21' } }, 'alice');
      refused(await post('model/x_sale_order/write', { ids: [draft2], values: { x_date: '2026-03-21' } }, 'acct'));
      refused(await post('model/x_sale_order/write', { ids: [draft2], values: { x_date: '2026-03-21' } }, 'accmgr'));
      // the invoice button needs a confirmed order
      refused(await post('model/x_sale_order/button', { ids: [draft], action: 'th_acc.order_invoice' }, 'acct'));

      expect((await post('model/x_sale_order/button', { ids: [draft], action: 'th_acc.order_confirm' }, 'alice')).status).toBe(200);
      expect(await stateOf(draft)).toBe('sale');
      const [line] = await lineIds(draft);
      for (const who of ['alice', 'mgr1', 'acct', 'accmgr', 'admin'] as const) {
        refused(await post('model/x_sale_order/write', { ids: [draft], values: { x_date: '2026-04-01' } }, who));
        refused(await post('model/x_sale_order/write', { ids: [draft], values: { x_state: 'draft' } }, who));
      }
      refused(await post('model/x_sale_order/write', { ids: [draft], values: { x_line_ids: [{ op: 'create', values: lines[0]!.values }] } }, 'alice'));
      refused(await post('model/x_sale_order_line/write', { ids: [line], values: { x_qty: 9 } }, 'alice'));
      refused(await post('model/x_sale_order_line/unlink', { ids: [line] }, 'alice'));
      refused(await post('model/x_sale_order/unlink', { ids: [draft] }, 'admin'));
      refused(await post('model/x_sale_order/button', { ids: [draft], action: 'th_acc.order_confirm' }, 'alice'));
      expect(await lineIds(draft)).toEqual([line]);
      // reading stays open to the accounting roles
      expect(await visible('x_sale_order', 'accmgr')).toContain(draft);

      // the accountant moves it to invoiced through the order_invoice button only
      expect((await post('model/x_sale_order/button', { ids: [draft], action: 'th_acc.order_invoice' }, 'accmgr')).status).toBe(200);
      expect(await stateOf(draft)).toBe('invoiced');
      refused(await post('model/x_sale_order/button', { ids: [draft], action: 'th_acc.order_invoice' }, 'acct'));
      expect(await searchRead('x_invoice', 'acct', ['id'], [['x_order_id', '=', draft]])).toHaveLength(1);
      refused(await post('model/x_sale_order/write', { ids: [draft], values: { x_date: '2026-04-02' } }, 'acct'));
    });

    it('rolls back an order and earlier nested lines when the second line is invalid', async () => {
      const beforeOrders = await su.model('x_sale_order').searchCount([]);
      const beforeLines = await su.model('x_sale_order_line').searchCount([]);
      const response = await post('model/x_sale_order/create', { values: {
        x_company_id: ids.companyA, x_currency_id: ids.thb, x_company_currency_id: ids.thb,
        x_partner_id: ids.buyer, x_date: '2026-03-29', x_team_id: ids.team1,
        x_line_ids: [
          { op: 'create', values: { x_name: 'rollback-first', x_account_id: ids.revenue, x_qty: 1, x_price_unit: 100, x_tax_id: ids.vat } },
          { op: 'create', values: { x_name: 'rollback-second-invalid', x_account_id: 2147483647, x_qty: 1, x_price_unit: 200, x_tax_id: ids.vat } },
        ],
      } }, 'alice');
      refused(response);
      expect(await su.model('x_sale_order').searchCount([])).toBe(beforeOrders);
      expect(await su.model('x_sale_order_line').searchCount([])).toBe(beforeLines);
      expect(await su.model('x_sale_order_line').searchCount([['x_name', 'in', ['rollback-first', 'rollback-second-invalid']]])).toBe(0);
    });

    if (pgUrl) it('orders overlapping invoice locks deterministically and recovers the aborted winner without replay', async () => {
      const lines = ['race-first', 'race-second'].map((x_name, index) => ({
        op: 'create', values: { x_name, x_account_id: ids.revenue, x_qty: 1, x_price_unit: (index + 1) * 100, x_tax_id: ids.vat },
      }));
      const created = await ok('model/x_sale_order/create', { values: {
        x_company_id: ids.companyA, x_currency_id: ids.thb, x_company_currency_id: ids.thb,
        x_partner_id: ids.buyer, x_date: '2026-03-30', x_team_id: ids.team1, x_line_ids: lines,
      } }, 'alice');
      const orderId = (created.ids as number[])[0]!;
      expect((await post('model/x_sale_order/button', { ids: [orderId], action: 'th_acc.order_confirm' }, 'alice')).status).toBe(200);
      denied(await post('model/x_sale_order/button', { ids: [orderId], action: 'th_acc.order_invoice' }, 'alice'));
      denied(await post('model/x_sale_order/button', { ids: [orderId], action: 'th_acc.order_invoice' }, 'mgr1'));
      expect(await searchRead('x_sale_order', 'acct', ['id'], [['id', '=', ids.orderOtherCompany]])).toHaveLength(0);

      const secondLogin = await fetch(new URL('/api/auth/login', base), {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ tenant: TENANT, login: 'acct', password: 'acct-roles-password-unique' }),
      });
      expect(secondLogin.status).toBe(200);
      const secondSession = ((await secondLogin.json()) as Json).accessToken as string;
      expect(secondSession).toBeTruthy();
      expect(secondSession).not.toBe(tokens.acct);

      const tenant = await app.get(EngineService).tenant(TENANT);
      const snapshot = async (targetOrderId: number) => {
        const state = await searchRead('x_sale_order', 'acct', ['x_state'], [['id', '=', targetOrderId]]);
        const invoices = await searchRead('x_invoice', 'acct', ['id', 'x_order_id', 'x_state', 'x_type', 'x_company_id'], [
          ['x_order_id', '=', targetOrderId], ['x_type', '=', 'invoice'], ['x_company_id', '=', ids.companyA],
        ]);
        const items = invoices.length === 1
          ? await searchRead('x_invoice_item', 'acct', ['id', 'x_invoice_id', 'x_name', 'x_amount'], [['x_invoice_id', '=', invoices[0]!.id]])
          : [];
        return { orderState: state[0]?.x_state, invoices, items };
      };
      const counts = async () => ({
        headers: await su.model('x_invoice').searchCount([]),
        lines: await su.model('x_invoice_item').searchCount([]),
      });
      const beginRace = async (targetOrderId: number, winnerToken: string, loserToken: string, abortWinner: boolean) => {
        const driver = tenant.driver;
        const barrier = installOrderLockBarrier(driver);
        const controller = abortWinner ? new AbortController() : undefined;
        const request = { ids: [targetOrderId], action: 'th_acc.order_invoice' };
        const started: Promise<unknown>[] = [];
        const start = (token: string, signal?: AbortSignal) => {
          const requestPromise = postWithToken('model/x_sale_order/button', request, token, signal);
          started.push(requestPromise.then(() => undefined, () => undefined));
          return requestPromise;
        };
        let winner: Promise<Res> | undefined;
        let loser: Promise<Res> | undefined;
        try {
          winner = start(winnerToken, controller?.signal);
          await barrier.waitForArrivals(1);
          loser = start(loserToken);
          await barrier.waitForArrivals(2);
          return { winner: winner!, loser: loser!, controller, releaseWinner: barrier.releaseWinner, releaseLoser: barrier.releaseLoser, restore: barrier.restore };
        } catch (error) {
          await cleanupRaceSetup(barrier, started);
          throw error;
        }
      };

      // First case: hold both HTTP sessions immediately before the same ORM order lock, then
      // release the known winner before the loser. This proves overlap and makes 200/422 stable.
      const normalBefore = await counts();
      const normalRace = await beginRace(orderId, tokens.acct, secondSession, false);
      let normalLoserResponse: Res | undefined;
      try {
        normalRace.releaseWinner();
        const winnerResponse = await normalRace.winner;
        expect(winnerResponse.status).toBe(200);
        const committedNormal = await snapshot(orderId);
        expect(committedNormal.orderState).toBe('invoiced');
        expect(committedNormal.invoices).toHaveLength(1);
        expect(committedNormal.items).toHaveLength(2);
        expect(committedNormal.items.map((item) => Number(item.x_amount)).sort((a, b) => a - b)).toEqual([-200, -100]);
        normalRace.releaseLoser();
        normalLoserResponse = await normalRace.loser;
        expect(normalLoserResponse.status).toBe(422);
        expect(committedNormal.items.map((item) => item.x_name).sort()).toEqual(['race-first', 'race-second']);
        const afterNormal = await counts();
        expect(afterNormal).toEqual({ headers: normalBefore.headers + 1, lines: normalBefore.lines + 2 });
        console.info('[S06a concurrent invoice normal]', JSON.stringify({ winnerStatus: winnerResponse.status, loserStatus: normalLoserResponse.status, before: normalBefore, after: afterNormal, invoiceCount: committedNormal.invoices.length, itemCount: committedNormal.items.length, lockArrivals: 2 }));
      } finally { normalRace.releaseWinner(); normalRace.releaseLoser(); normalRace.restore(); }

      const retry = await post('model/x_sale_order/button', { ids: [orderId], action: 'th_acc.order_invoice' }, 'acct');
      expect(retry.status).toBe(422);
      const retryBody = retry.body;
      expect(normalLoserResponse!.body).toEqual(retryBody);

      // Second case: the session whose response is aborted owns the first lock and commits. Keep
      // the other request held until a fresh HTTP read proves that commit, then release it to 422.
      const secondOrder = ((await ok('model/x_sale_order/create', { values: {
        x_company_id: ids.companyA, x_currency_id: ids.thb, x_company_currency_id: ids.thb,
        x_partner_id: ids.buyer, x_date: '2026-03-31', x_team_id: ids.team1,
        x_line_ids: lines,
      } }, 'alice')).ids as number[])[0]!;
      expect((await post('model/x_sale_order/button', { ids: [secondOrder], action: 'th_acc.order_confirm' }, 'alice')).status).toBe(200);
      const abortBefore = await counts();
      const abortRace = await beginRace(secondOrder, secondSession, tokens.acct, true);
      let abortOutcome: PromiseSettledResult<Res> | undefined;
      let loserOutcome: Res | undefined;
      try {
        abortRace.controller!.abort();
        abortRace.releaseWinner();
        abortOutcome = await Promise.allSettled([abortRace.winner]).then(([settled]) => settled);
        expect(abortOutcome).toMatchObject({ status: 'rejected', reason: { name: 'AbortError' } });
        await expect.poll(async () => {
          const state = await snapshot(secondOrder);
          return state.orderState === 'invoiced' && state.invoices.length === 1 && state.items.length === 2;
        }, { timeout: 10_000, interval: 25 }).toBe(true);
        const recovered = await snapshot(secondOrder);
        expect(recovered.orderState).toBe('invoiced');
        expect(recovered.invoices).toHaveLength(1);
        expect(recovered.items.map((item) => item.x_name).sort()).toEqual(['race-first', 'race-second']);
        expect(recovered.items.map((item) => Number(item.x_amount)).sort((a, b) => a - b)).toEqual([-200, -100]);
        abortRace.releaseLoser();
        loserOutcome = await abortRace.loser;
        expect(loserOutcome.status).toBe(422);
      } finally { abortRace.releaseWinner(); abortRace.releaseLoser(); abortRace.restore(); }

      const recovered = await snapshot(secondOrder);
      const afterAbort = await counts();
      const outcome = {
        lostResponse: abortOutcome?.status === 'rejected' ? abortOutcome.reason.name : abortOutcome?.status,
        loserStatus: loserOutcome?.status, orderState: recovered.orderState, invoiceCount: recovered.invoices.length,
        invoiceStates: recovered.invoices.map((invoice) => invoice.x_state), invoiceOrders: recovered.invoices.map((invoice) => idOf(invoice.x_order_id)),
        itemCount: recovered.items.length, itemNames: recovered.items.map((item) => item.x_name).sort(),
        itemAmounts: recovered.items.map((item) => Number(item.x_amount)).sort((a, b) => a - b),
        countsBefore: abortBefore, countsAfter: afterAbort, lockArrivalsPerCase: 2,
      };
      console.info('[S06a concurrent invoice recovery]', JSON.stringify(outcome));
      expect(outcome, JSON.stringify(outcome)).toMatchObject({ orderState: 'invoiced', invoiceCount: 1, invoiceStates: ['draft'], invoiceOrders: [secondOrder] });
      expect(outcome, JSON.stringify(outcome)).toMatchObject({ itemCount: 2, itemNames: ['race-first', 'race-second'], itemAmounts: [-200, -100], loserStatus: 422, lostResponse: 'AbortError' });
      expect(afterAbort).toEqual({ headers: abortBefore.headers + 1, lines: abortBefore.lines + 2 });
    });
  });
}
