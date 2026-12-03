/**
 * Starter-pack menus (T9): `th_accounting` gives the tenant employee menus (Sales, Accounting) that each role sees
 * only in part, applying again creates nothing twice, Studio stays Settings-only, and a tenant that applied an
 * older version is refused instead of being half upgraded.
 */
import 'reflect-metadata';
import type { INestApplication } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { ConfigParameterService } from '@nexa/engine';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { AppModule } from '../src/app.module';
import { AuthService } from '../src/engine/auth.service';
import { EngineService } from '../src/engine/engine.service';

type Json = Record<string, unknown>;
interface Res { status: number; body: Json }
interface Menu { xmlId: string; name: string; action?: string; slug: string; children: Menu[] }

export function packMenusSuite(pgUrl?: string): void {
  const TENANT = pgUrl ? `pmenus_${Date.now().toString(36)}` : 'pmenus';
  type Login = 'admin' | 'acct' | 'accmgr' | 'alice' | 'mgr';
  type SuEnv = ReturnType<Awaited<ReturnType<EngineService['tenant']>>['env']>;
  let app: INestApplication;
  let base: URL;
  let su: SuEnv;
  const tokens = {} as Record<Login, string>;
  const ids: Record<string, number> = {};

  async function call(method: 'GET' | 'POST', path: string, body: unknown, token: string): Promise<Res> {
    const response = await fetch(new URL(`/api/${path}`, base), {
      method, headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await response.text();
    return { status: response.status, body: (text ? JSON.parse(text) : {}) as Json };
  }
  const apply = (who: Login = 'admin') => call('POST', 'packs/th_accounting/apply', { params: { company: ids.company } }, tokens[who]);
  const menuTree = async (who: Login) => {
    const res = await call('GET', 'ui/menus', undefined, tokens[who]);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    return res.body.menus as Menu[];
  };
  const flat = (menus: Menu[]): Menu[] => menus.flatMap((m) => [m, ...flat(m.children)]);
  const names = async (who: Login) => flat(await menuTree(who)).map((m) => m.name);
  const SALES = ['ขาย', 'ลูกค้า', 'ใบสั่งขาย', 'ใบแจ้งหนี้'];
  const ACCOUNTING = ['บัญชี', 'การรับชำระ', 'กระทบยอด', 'สมุดรายวัน', 'ผังบัญชี'];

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
      const password = `${l}-menus-password-unique`;
      await auth.provisionPassword(TENANT, l, password);
      const res = await fetch(new URL('/api/auth/login', base), {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ tenant: TENANT, login: l, password }),
      });
      tokens[l] = ((await res.json()) as { accessToken: string }).accessToken;
    };
    await login('admin');
    // before the pack there is no Sales or Accounting menu for anybody
    expect(await names('admin')).not.toContain('ใบสั่งขาย');
    const applied = await apply();
    expect(applied.status, JSON.stringify(applied.body)).toBe(200);
    ids.firstApply = (applied.body.created as { menus: number }).menus;
    const roles: Record<string, string> = { acct: 'th_acc.accountant', accmgr: 'th_acc.acc_manager', alice: 'th_acc.sales_user', mgr: 'th_acc.sales_manager' };
    for (const [l, code] of Object.entries(roles)) {
      await su.model('res.users').create({
        name: l, login: l, company_id: ids.company, company_ids: [ids.company], group_ids: [await find('res.groups', [['code', '=', code]])],
      });
      await login(l as Login);
    }
  }, 240_000);

  afterAll(async () => {
    await app?.close();
    vi.unstubAllEnvs();
  });

  describe(`pack menus (${pgUrl ? 'PostgreSQL' : 'PGlite'})`, { timeout: 120_000 }, () => {
    it('creates the employee menus once, each opening the action of its model', async () => {
      expect(ids.firstApply).toBe(10);
      const tree = await menuTree('acct');
      const sales = tree.find((m) => m.name === 'ขาย')!;
      expect(sales.children.map((c) => c.name)).toEqual(['ลูกค้า', 'ใบสั่งขาย', 'ใบแจ้งหนี้']);
      expect(sales.children.map((c) => c.action)).toEqual(['pack_th_accounting.action_customers', 'pack_th_accounting.action_orders', 'pack_th_accounting.action_invoices']);
      // readable URL segments: /app/sales/invoices, /app/accounting/cancel-drafts
      expect([sales.slug, ...sales.children.map((c) => c.slug)]).toEqual(['sales', 'customers', 'orders', 'invoices']);
      expect(flat(tree).find((m) => m.action === 'pack_th_accounting.action_cancel_drafts')?.slug ?? 'hidden from acct').toBe('hidden from acct');
      const action = await call('GET', 'ui/action/pack_th_accounting.action_orders', undefined, tokens.acct);
      expect(action.status, JSON.stringify(action.body)).toBe(200);
      expect(action.body).toMatchObject({ model: 'x_sale_order' });
    });

    it('shows sales and the sales manager customers, orders and invoices only', async () => {
      for (const who of ['alice', 'mgr'] as const) {
        const seen = await names(who);
        for (const n of SALES) expect(seen, `${who} sees ${n}`).toContain(n);
        for (const n of ACCOUNTING) expect(seen, `${who} must not see ${n}`).not.toContain(n);
      }
    });

    it('shows the accountant and the accounting manager everything', async () => {
      for (const who of ['acct', 'accmgr'] as const) {
        const seen = await names(who);
        for (const n of [...SALES, ...ACCOUNTING]) expect(seen, `${who} sees ${n}`).toContain(n);
      }
      // the draft cancellation notes are for the accounting manager alone
      expect(await names('accmgr')).toContain('ใบยกเลิกรอลงบัญชี');
      expect(await names('acct')).not.toContain('ใบยกเลิกรอลงบัญชี');
      for (const who of ['alice', 'mgr', 'admin'] as const) expect(await names(who)).not.toContain('ใบยกเลิกรอลงบัญชี');
    });

    it('does not give a settings administrator without a role the employee menus', async () => {
      const seen = await names('admin');
      for (const n of [...SALES, ...ACCOUNTING]) expect(seen).not.toContain(n);
    });

    it('applies again without creating or rewriting anything, menus included', async () => {
      const before = flat(await menuTree('accmgr')).map((m) => m.xmlId).sort();
      const again = await apply();
      expect(again.status, JSON.stringify(again.body)).toBe(200);
      expect(again.body).toMatchObject({ created: { models: 0, fields: 0, records: 0, menus: 0 } });
      expect(flat(await menuTree('accmgr')).map((m) => m.xmlId).sort()).toEqual(before);
      const third = await apply();
      expect(third.body).toMatchObject({ created: { menus: 0 } });
    });

    it('keeps Studio, and so new menus, to Settings administrators', async () => {
      for (const who of ['alice', 'mgr', 'acct', 'accmgr'] as const) {
        const res = await call('POST', 'studio/model', { name: 'x_sneaky', description: 'Sneaky' }, tokens[who]);
        expect(res.status, `${who}: ${JSON.stringify(res.body)}`).toBe(403);
      }
      expect((await call('POST', 'packs/th_accounting/apply', { params: { company: ids.company } }, tokens.alice)).status).toBe(403);
      expect((await names('acct')).filter((n) => n === 'Sneaky')).toHaveLength(0);
    });

    it('refuses incompatible upgrades and downgrades, and accepts the recorded current version', async () => {
      const key = 'pack.th_accounting.version';
      const param = async (value: string | null) => {
        const model = su.model('ir.config_parameter');
        const existing = await model.search([['key', '=', key]]);
        if (value === null) await existing.unlink();
        else if (existing.ids.length) await existing.write({ value });
        else await model.create({ key, value });
      };
      const stored = async () => (await su.model('ir.config_parameter').search([['key', '=', key]])).ids.length;
      const value = () => new ConfigParameterService(su).get(key);
      expect(await stored()).toBe(1);
      // an older recorded version
      await param('1.0.0');
      const old = await apply();
      expect(old.status, JSON.stringify(old.body)).toBe(422);
      expect(JSON.stringify(old.body)).toMatch(/สร้าง tenant ใหม่/);
      expect(JSON.stringify(old.body)).toMatch(/create a new tenant/);
      // pack records without any recorded version (installed before versions were kept)
      await param(null);
      const legacy = await apply();
      expect(legacy.status, JSON.stringify(legacy.body)).toBe(422);
      expect(JSON.stringify(legacy.body)).toMatch(/สร้าง tenant ใหม่/);
      // 1.1.0 predates the lock model, cancellation and payment-state changes: refused like the older ones
      await param('1.1.0');
      const mid = await apply();
      expect(mid.status, JSON.stringify(mid.body)).toBe(422);
      expect(JSON.stringify(mid.body)).toMatch(/create a new tenant/);
      // 1.2.0 has English labels, selection texts and float precision that an apply cannot change in place: refused too
      await param('1.2.0');
      const labels = await apply();
      expect(labels.status, JSON.stringify(labels.body)).toBe(422);
      expect(JSON.stringify(labels.body)).toMatch(/create a new tenant/);
      // the current version is accepted and the record stays at it
      await param('1.3.0');
      expect((await apply()).status).toBe(200);
      expect(await value()).toBe('1.3.0');
      // A newer version can own different definitions. An older pack must leave its changes intact.
      await param('1.4.0');
      const db = (await app.get(EngineService).tenant(TENANT)).driver;
      await db.query({ text: 'UPDATE nx_menu SET name = $1 WHERE xml_id = $2', params: ['Newer orders menu', 'pack_th_accounting.menu_orders'] });
      const before = await menuTree('accmgr');
      expect(flat(before).map((menu) => menu.name)).toContain('Newer orders menu');
      const downgrade = await apply();
      expect(downgrade.status, JSON.stringify(downgrade.body)).toBe(422);
      expect(downgrade.body).toMatchObject({ error: { message: expect.stringContaining('cannot downgrade installed version 1.4.0') } });
      expect(await value()).toBe('1.4.0');
      expect(await menuTree('accmgr')).toEqual(before);
    });
  });
}
