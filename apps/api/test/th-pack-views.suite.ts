/**
 * Thai starter pack views (P3): every role gets the view meant for it on the main models, served without a 403,
 * listing nothing the role may not read (so reading exactly the view's fields never errors), with buttons that exist
 * and filters that run. Sales also get a revenue-account default on order lines they cannot see.
 */
import { readFileSync } from 'node:fs';
import type { ButtonRequest } from '@nexa/shared';
import { join } from 'node:path';
import 'reflect-metadata';
import type { INestApplication } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { AppModule } from '../src/app.module';
import { AuthService } from '../src/engine/auth.service';
import { ConfigParameterService } from '@nexa/engine';
import { EngineService } from '../src/engine/engine.service';
import { PacksService, parseStarterPack } from '../src/engine/packs.service';

type Json = Record<string, unknown>;
interface Res { status: number; body: Json }
interface ViewNode { tag: string; attrs?: Json; children?: ViewNode[] }
interface Served { xmlId: string | null; model: string; type: string; arch: ViewNode; fields: Record<string, unknown> }

export function thPackViewsSuite(pgUrl?: string): void {
  const TENANT = pgUrl ? `thviews_${Date.now().toString(36)}` : 'thviews';
  type Login = 'admin' | 'acct' | 'accmgr' | 'alice' | 'mgr';
  type SuEnv = ReturnType<Awaited<ReturnType<EngineService['tenant']>>['env']>;
  let app: INestApplication;
  let base: URL;
  let su: SuEnv;
  const tokens = {} as Record<Login, string>;
  const ids: Record<string, number> = {};

  async function call(method: 'GET' | 'POST', path: string, body: unknown, who: Login): Promise<Res> {
    const response = await fetch(new URL(`/api/${path}`, base), {
      method, headers: { 'content-type': 'application/json', authorization: `Bearer ${tokens[who]}` },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await response.text();
    return { status: response.status, body: (text ? JSON.parse(text) : {}) as Json };
  }
  const ok = async (method: 'GET' | 'POST', path: string, body: unknown, who: Login) => {
    const res = await call(method, path, body, who);
    if (res.status !== 200) throw new Error(`${path} as ${who}: HTTP ${res.status} ${JSON.stringify(res.body).slice(0, 400)}`);
    return res.body;
  };
  const served = async (model: string, type: string, who: Login) => (await ok('GET', `ui/view/${model}/${type}`, undefined, who)) as unknown as Served;
  const fieldNames = (node: ViewNode): string[] => [...(node.tag === 'field' && typeof node.attrs?.name === 'string' ? [node.attrs.name] : []), ...(node.children ?? []).flatMap(fieldNames)];
  const nodes = (node: ViewNode, tag: string): ViewNode[] => [...(node.tag === tag ? [node] : []), ...(node.children ?? []).flatMap((c) => nodes(c, tag))];
  const press = (model: string, id: number, action: string, who: Login) => call('POST', `model/${model}/button`, { ids: [id], action }, who);

  const SALES_ROLES = ['alice', 'mgr'] as const;
  const ACCOUNTING_ROLES = ['acct', 'accmgr'] as const;
  const FORBIDDEN_FOR_SALES = ['x_item_ids', 'x_line_ids', 'x_residual', 'x_receivable_id', 'x_refunded', 'x_refundable', 'x_refund_ids', 'x_cancelled', 'x_is_cancel', 'x_origin_id', 'x_reason'];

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
      const password = `${l}-pviews-password-unique`;
      await auth.provisionPassword(TENANT, l, password);
      const r = await fetch(new URL('/api/auth/login', base), { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ tenant: TENANT, login: l, password }) });
      tokens[l] = ((await r.json()) as { accessToken: string }).accessToken;
    };
    await login('admin');
    const applied = await call('POST', 'packs/th_accounting/apply', { params: { company: ids.company } }, 'admin');
    expect(applied.status, JSON.stringify(applied.body)).toBe(200);
    ids.firstViews = (applied.body.created as { views: number }).views;
    const roles: Record<string, string> = { acct: 'th_acc.accountant', accmgr: 'th_acc.acc_manager', alice: 'th_acc.sales_user', mgr: 'th_acc.sales_manager' };
    for (const [l, code] of Object.entries(roles)) {
      ids[l] = (await su.model('res.users').create({
        name: l, login: l, company_id: ids.company, company_ids: [ids.company], group_ids: [await find('res.groups', [['code', '=', code]])],
      })).ids[0]!;
      await login(l as Login);
    }
    ids.team = (await su.model('x_sales_team').create({ x_name: 'Team', x_company_id: ids.company, x_manager_id: ids.mgr, x_member_ids: [ids.alice] })).ids[0]!;
    ids.receivable = await find('x_ledger_account', [['x_code', '=', '1100'], ['x_company_id', '=', ids.company]]);
    ids.revenue = await find('x_ledger_account', [['x_code', '=', '4000'], ['x_company_id', '=', ids.company]]);
    ids.bank = await find('x_ledger_account', [['x_code', '=', '1000'], ['x_company_id', '=', ids.company]]);
    ids.vat = await find('account.tax', [['name', '=', 'VAT 7%']]);
    await su.model('res.company').browse([ids.company]).write({ x_vat: '0105500000002', x_branch: '00000' });
    ids.buyer = (await su.model('res.partner').create({ name: 'Buyer Co.', x_vat: '0105500000001', x_branch: '00001', x_receivable_id: ids.receivable })).ids[0]!;
    const header = { x_company_id: ids.company, x_currency_id: ids.thb, x_company_currency_id: ids.thb, x_partner_id: ids.buyer, x_date: '2026-03-10', x_user_id: ids.alice, x_team_id: ids.team };
    ids.order = (await su.model('x_sale_order').create({ ...header, x_line_ids: [{ op: 'create', values: { x_name: 'Service', x_account_id: ids.revenue, x_qty: 2, x_price_unit: 100, x_tax_id: ids.vat } }] })).ids[0]!;
    ids.invoice = (await su.model('x_invoice').create({
      ...header, x_receivable_id: ids.receivable,
      x_item_ids: [{ op: 'create', values: { x_name: 'Service', x_account_id: ids.revenue, x_amount: -1000, x_tax_id: ids.vat } }],
    })).ids[0]!;
    // posted, so there are ledger lines to list
    expect((await press('x_invoice', ids.invoice, 'th_acc.invoice_post', 'acct')).status).toBe(200);
    ids.payment = ((await ok('POST', 'model/x_payment/create', { values: {
      x_company_id: ids.company, x_currency_id: ids.thb, x_company_currency_id: ids.thb, x_partner_id: ids.buyer, x_date: '2026-03-15',
      x_amount: 100, x_wht_amount: 0, x_bank_account_id: ids.bank, x_receivable_id: ids.receivable,
    } }, 'acct')).ids as number[])[0]!;
  }, 240_000);

  afterAll(async () => {
    await app?.close();
    vi.unstubAllEnvs();
  });

  describe(`Thai pack views (${pgUrl ? 'PostgreSQL' : 'PGlite'})`, { timeout: 120_000 }, () => {
    it('serves Gantt and Map bindings and rolls back an invalid inheriting view', async () => {
      const engine = app.get(EngineService);
      const handle = await engine.tenant(TENANT);
      const packs = app.get(PacksService);
      const apply = (name: string, steps: unknown[]) => packs.apply(handle, async () => su, parseStarterPack(JSON.stringify({
        name, version: '1.0.0', title: 'Advanced views', description: 'Test views',
        modules: [], params: {}, steps,
      }), name), {});
      const model = 'x_sale_order';
      await apply('advanced_specs', [
        { view: { id: 'timeline', model, type: 'gantt', arch: {
          tag: 'gantt', attrs: { date_start: 'x_date', date_stop: 'x_date' },
        } } },
        { view: { id: 'timeline_label', model, type: 'gantt', inherit: {
          from: 'timeline', patches: [{ target: 'gantt', position: 'attributes', attrs: { string: 'Sales timeline' } }],
        } } },
        { view: { id: 'locations', model, type: 'map', arch: { tag: 'map', attrs: { res_partner: 'x_partner_id' } } } },
      ]);
      expect(await served(model, 'gantt', 'alice')).toMatchObject({
        arch: { attrs: { string: 'Sales timeline' } }, fields: { x_date: { type: 'date' } },
      });
      expect(await served(model, 'map', 'alice')).toMatchObject({
        arch: { attrs: { res_partner: 'x_partner_id' } }, fields: { x_partner_id: { comodel: 'res.partner' } },
      });
      await expect(apply('invalid_advanced', [{ view: {
        id: 'broken', model, type: 'gantt', inherit: { from: 'pack_advanced_specs.view_timeline_label', patches: [
          { target: 'gantt', position: 'attributes', attrs: { date_stop: null } },
        ] },
      } }])).rejects.toThrow(/date_start and date_stop/);
      await expect(apply('invalid_location', [{ view: {
        id: 'broken', model, type: 'map', arch: { tag: 'map', attrs: { res_partner: 'x_date' } },
      } }])).rejects.toThrow(/res_partner/);
      expect(await served(model, 'gantt', 'alice')).toMatchObject({ arch: { attrs: { date_stop: 'x_date' } } });
    });

    it('creates its views once and applies again without rewriting them', async () => {
      expect(ids.firstViews).toBe(23);
      const again = await call('POST', 'packs/th_accounting/apply', { params: { company: ids.company } }, 'admin');
      expect(again.status, JSON.stringify(again.body)).toBe(200);
      expect(again.body).toMatchObject({ created: { views: 0, menus: 0 } });
    });

    it('serves each role the view meant for it on the main models, without a 403', async () => {
      const expected: [string, string, Login[], string][] = [
        ['x_invoice', 'form', [...SALES_ROLES], 'pack_th_accounting.view_invoice_form_sales'],
        ['x_invoice', 'list', [...SALES_ROLES], 'pack_th_accounting.view_invoice_list_sales'],
        ['x_invoice', 'search', [...SALES_ROLES], 'pack_th_accounting.view_invoice_search_sales'],
        ['x_invoice', 'form', [...ACCOUNTING_ROLES], 'pack_th_accounting.view_invoice_form_accounting'],
        ['x_invoice', 'list', [...ACCOUNTING_ROLES], 'pack_th_accounting.view_invoice_list_accounting'],
        ['x_invoice', 'search', [...ACCOUNTING_ROLES], 'pack_th_accounting.view_invoice_search_accounting'],
        ['res.partner', 'form', [...SALES_ROLES], 'pack_th_accounting.view_partner_form_sales'],
        ['res.partner', 'form', [...ACCOUNTING_ROLES], 'pack_th_accounting.view_partner_form_accounting'],
        ['x_sale_order', 'form', [...SALES_ROLES, ...ACCOUNTING_ROLES], 'pack_th_accounting.view_order_form'],
        ['x_sale_order', 'list', [...SALES_ROLES, ...ACCOUNTING_ROLES], 'pack_th_accounting.view_order_list'],
        ['x_payment', 'form', [...ACCOUNTING_ROLES], 'pack_th_accounting.view_payment_form'],
        ['x_ledger_line', 'list', [...ACCOUNTING_ROLES], 'pack_th_accounting.view_ledger_line_list'],
      ];
      for (const [model, type, roles, xmlId] of expected) {
        for (const who of roles) expect((await served(model, type, who)).xmlId, `${who} ${model}/${type}`).toBe(xmlId);
      }
      // sales have no rights on payments, ledger lines and invoice items: refused, not an empty page
      for (const model of ['x_payment', 'x_ledger_line', 'x_invoice_item']) {
        for (const who of SALES_ROLES) expect((await call('GET', `ui/view/${model}/list`, undefined, who)).status, `${who} ${model}`).toBe(403);
      }
    });

    it('keeps accounting fields out of every sales view and shows them in the accounting one', async () => {
      for (const who of SALES_ROLES) {
        for (const type of ['list', 'form', 'search']) {
          const v = await served('x_invoice', type, who);
          const listed = fieldNames(v.arch);
          for (const bad of FORBIDDEN_FOR_SALES) expect(listed, `${who} ${type} lists ${bad}`).not.toContain(bad);
          expect(Object.keys(v.fields).sort()).toEqual([...new Set(listed)].sort());
        }
        const partner = await served('res.partner', 'form', who);
        expect(fieldNames(partner.arch)).not.toContain('x_receivable_id');
        for (const type of ['list', 'form']) {
          expect(nodes((await served('x_invoice', type, who)).arch, 'field').find((n) => n.attrs?.name === 'x_payment_state')?.attrs?.widget, `${who} ${type}`).toBe('nx_payment_state');
        }
        const line = await served('x_sale_order_line', 'list', who);
        expect(fieldNames(line.arch)).not.toContain('x_account_id');
      }
      for (const who of ACCOUNTING_ROLES) {
        const form = await served('x_invoice', 'form', who);
        for (const need of ['x_item_ids', 'x_residual', 'x_receivable_id', 'x_refundable']) expect(fieldNames(form.arch)).toContain(need);
        expect(nodes(form.arch, 'field').find((n) => n.attrs?.name === 'x_refundable')?.attrs?.widget).toBe('nx_refundable');
        for (const type of ['list', 'form']) {
          expect(nodes((await served('x_invoice', type, who)).arch, 'field').find((n) => n.attrs?.name === 'x_payment_state')?.attrs?.widget, `${who} ${type}`).toBe('nx_payment_state');
        }
        expect(fieldNames((await served('res.partner', 'form', who)).arch)).toContain('x_receivable_id');
      }
    });

    it('lets every role read exactly the fields of the views it is served, and run the filters, without an error', async () => {
      const targets: [string, Login[], number[]][] = [
        ['x_invoice', [...SALES_ROLES.filter((r) => r === 'alice'), ...ACCOUNTING_ROLES], [ids.invoice!]],
        ['x_sale_order', ['alice', ...ACCOUNTING_ROLES], [ids.order!]],
        ['res.partner', [...SALES_ROLES, ...ACCOUNTING_ROLES], [ids.buyer!]],
        ['x_sale_order_line', ['alice', ...ACCOUNTING_ROLES], []],
        ['x_invoice_item', [...ACCOUNTING_ROLES], []],
        ['x_payment', [...ACCOUNTING_ROLES], [ids.payment!]],
        ['x_ledger_line', [...ACCOUNTING_ROLES], []],
      ];
      for (const [model, roles, recordIds] of targets) {
        for (const who of roles) {
          for (const type of ['list', 'form', 'search']) {
            const res = await call('GET', `ui/view/${model}/${type}`, undefined, who);
            expect(res.status, `${who} ${model}/${type}: ${JSON.stringify(res.body)}`).toBe(200);
            const v = res.body as unknown as Served;
            const wanted = [...new Set(fieldNames(v.arch))];
            if (type !== 'search' && wanted.length) {
              const rows = await ok('POST', `model/${model}/search_read`, { domain: [], fields: ['id', ...wanted], limit: 5 }, who);
              expect(Array.isArray(rows.records), `${who} ${model}/${type}`).toBe(true);
              if (recordIds.length) {
                const read = await call('POST', `model/${model}/read`, { ids: recordIds, fields: wanted }, who);
                expect(read.status, `${who} read ${model}/${type}: ${JSON.stringify(read.body)}`).toBe(200);
              }
            }
            for (const f of nodes(v.arch, 'filter')) {
              const count = await call('POST', `model/${model}/search_count`, { domain: f.attrs?.domain }, who);
              expect(count.status, `${who} filter ${String(f.attrs?.name)} of ${model}: ${JSON.stringify(count.body)}`).toBe(200);
            }
          }
        }
      }
      // the lists show something: the sales invoice list returns the posted invoice of the salesperson
      const list = await served('x_invoice', 'list', 'alice');
      const rows = (await ok('POST', 'model/x_invoice/search_read', { domain: [], fields: ['id', ...fieldNames(list.arch)] }, 'alice')).records as Json[];
      expect(rows.map((r) => r.id)).toEqual([ids.invoice]);
      expect(rows[0]).toMatchObject({ x_payment_state: 'not_paid' });
    });

    it('names only buttons that exist on the model and keeps the guards of the confirm texts honest', async () => {
      for (const [model, who] of [['x_invoice', 'acct'], ['x_sale_order', 'alice'], ['x_payment', 'acct']] as const) {
        const forms = [await served(model, 'form', who)];
        const defined = ((await ok('POST', `ui/buttons/${model}`, {}, who)).buttons as { action: string | null }[]).map((b) => b.action);
        for (const form of forms) {
          const named = nodes(form.arch, 'button');
          expect(named.length, `${model} form has buttons`).toBeGreaterThan(0);
          for (const b of named) {
            expect(defined, `${model}: button ${String(b.attrs?.name)}`).toContain(b.attrs?.name);
            expect(typeof b.attrs?.string).toBe('string');
            expect(typeof b.attrs?.confirm).toBe('string');
          }
        }
      }
      const invoiceButtons = nodes((await served('x_invoice', 'form', 'accmgr')).arch, 'button');
      expect(invoiceButtons.find((b) => b.attrs?.name === 'th_acc.invoice_cancel')?.attrs?.flow).toBe('cancel_invoice');
      // only the accounting manager's view carries the two cancellation buttons: an accountant would see buttons that answer 403
      const names = (nodesOf: ViewNode[]) => nodesOf.map((b) => b.attrs?.name);
      expect(names(invoiceButtons)).toEqual(expect.arrayContaining(['th_acc.invoice_post', 'th_acc.credit_note', 'th_acc.invoice_cancel', 'th_acc.invoice_post_cancel']));
      const accountantButtons = nodes((await served('x_invoice', 'form', 'acct')).arch, 'button');
      expect(names(accountantButtons)).toEqual(['th_acc.invoice_post', 'th_acc.credit_note']);
      expect(invoiceButtons.find((b) => b.attrs?.name === 'th_acc.invoice_post_cancel')?.attrs?.confirm).toEqual(expect.any(String));
      // the buttons an accountant is shown are the ones the server says they may press
      const accountantState = ((await ok('POST', 'ui/buttons/x_invoice', { ids: [ids.invoice!] }, 'acct')).buttons as { action: string; records: Record<string, { reason?: string }> }[]);
      for (const b of accountantButtons) {
        const state = accountantState.find((s) => s.action === b.attrs?.name)!.records[String(ids.invoice)]!;
        expect(state.reason, String(b.attrs?.name)).not.toBe('access');
      }
      expect(accountantState.find((s) => s.action === 'th_acc.invoice_cancel')!.records[String(ids.invoice)]!.reason).toBe('access');
      // sales get no button on an invoice (they can press none), and none on payments or the ledger
      expect(nodes((await served('x_invoice', 'form', 'alice')).arch, 'button')).toHaveLength(0);
    });

    it('lets a salesperson create an order with a line without choosing the revenue account they cannot see', async () => {
      const created = await call('POST', 'model/x_sale_order/create', { values: {
        x_company_id: ids.company, x_currency_id: ids.thb, x_company_currency_id: ids.thb, x_partner_id: ids.buyer, x_date: '2026-03-12',
        x_line_ids: [{ op: 'create', values: { x_name: 'Consulting', x_qty: 1, x_price_unit: 500 } }],
      } }, 'alice');
      expect(created.status, JSON.stringify(created.body)).toBe(200);
      const id = (created.body.ids as number[])[0]!;
      const line = ((await ok('POST', 'model/x_sale_order_line/search_read', { domain: [['x_order_id', '=', id]], fields: ['x_name', 'x_subtotal'] }, 'alice')).records as Json[])[0]!;
      expect(line).toMatchObject({ x_name: 'Consulting', x_subtotal: 500 });
      // the account was filled by the company default
      const account = ((await ok('POST', 'model/x_sale_order_line/read', { ids: [line.id], fields: ['x_account_id'] }, 'acct')).records as Json[])[0]!.x_account_id;
      expect(Array.isArray(account) ? account[0] : (account as { id?: number })?.id ?? account).toBe(ids.revenue);
    });

    it('opens the reconciliation page through its action and lists the draft cancellation notes for the manager', async () => {
      // the page is chosen by the action context, over the reconcilable ledger lines (accounting only)
      const action = await ok('GET', 'ui/action/pack_th_accounting.action_reconcile', undefined, 'acct');
      expect(action).toMatchObject({ model: 'x_ledger_line', viewTypes: ['list'], context: { nx_page: 'reconcile' }, domain: [['x_reconcilable', '=', true]] });
      const lines = (await ok('POST', 'model/x_ledger_line/search_read', { domain: action.domain, fields: ['id', 'x_residual'] }, 'acct')).records as Json[];
      expect(lines.length).toBeGreaterThan(0);
      for (const who of SALES_ROLES) {
        expect((await call('GET', 'ui/action/pack_th_accounting.action_reconcile', undefined, who)).status, who).toBe(403);
      }
      // the cancellation helper: only the accounting manager's menu, and its domain finds exactly the draft cancellation notes
      const cancelAction = await ok('GET', 'ui/action/pack_th_accounting.action_cancel_drafts', undefined, 'accmgr');
      expect(cancelAction).toMatchObject({ model: 'x_invoice', context: { nx_flows: ['cancel_invoice'] }, domain: [['x_is_cancel', '=', true], ['x_state', '=', 'draft']] });
      const before = ((await ok('POST', 'model/x_invoice/search_read', { domain: cancelAction.domain, fields: ['id'] }, 'accmgr')).records as Json[]).length;
      expect(before).toBe(0);
      expect((await press('x_invoice', ids.invoice!, 'th_acc.invoice_cancel', 'accmgr')).status).toBe(200);
      const drafts = (await ok('POST', 'model/x_invoice/search_read', { domain: cancelAction.domain, fields: ['id', 'x_origin_id', 'x_reason'] }, 'accmgr')).records as Json[];
      expect(drafts).toHaveLength(1);
      expect(drafts[0]).toMatchObject({ x_reason: 'ยกเลิกใบกำกับภาษี' });
    });

    it('refuses to confirm an order whose line uses another account than the revenue account of the company', async () => {
      const make = async (line: Json) => {
        const res = await call('POST', 'model/x_sale_order/create', { values: {
          x_company_id: ids.company, x_currency_id: ids.thb, x_company_currency_id: ids.thb, x_partner_id: ids.buyer, x_date: '2026-03-12',
          x_line_ids: [{ op: 'create', values: { x_name: 'Consulting', x_qty: 1, x_price_unit: 500, ...line } }],
        } }, 'alice');
        expect(res.status, JSON.stringify(res.body)).toBe(200);
        return (res.body.ids as number[])[0]!;
      };
      const stateOf = async (id: number) => ((await ok('POST', 'model/x_sale_order/read', { ids: [id], fields: ['x_state'] }, 'acct')).records as Json[])[0]!.x_state;
      // the API lets a salesperson name any account on a line (the engine does not check read access of a many2one it is given) ...
      const forged = await make({ x_account_id: ids.bank });
      // ... but the order cannot be confirmed with it, and so never reaches an invoice
      const refused = await press('x_sale_order', forged, 'th_acc.order_confirm', 'alice');
      expect(refused.status, JSON.stringify(refused.body)).toBe(422);
      expect(JSON.stringify(refused.body)).toMatch(/บัญชีรายได้ของทุกบรรทัดต้องเป็นบัญชีรายได้ที่บริษัทกำหนด/);
      expect(await stateOf(forged)).toBe('draft');
      // setting the revenue account back (the one id a clerk could learn from the accounting side) lets it through
      const [line] = ((await ok('POST', 'model/x_sale_order_line/search_read', { domain: [['x_order_id', '=', forged]], fields: ['id'] }, 'alice')).records as Json[]);
      await ok('POST', 'model/x_sale_order_line/write', { ids: [line!.id], values: { x_account_id: ids.revenue } }, 'alice');
      expect((await press('x_sale_order', forged, 'th_acc.order_confirm', 'alice')).status).toBe(200);
      expect(await stateOf(forged)).toBe('sale');
      // the happy path stays free of choices: no account named, the company default (4000) is used and the order confirms
      const plain = await make({});
      expect((await press('x_sale_order', plain, 'th_acc.order_confirm', 'alice')).status).toBe(200);
      expect(await stateOf(plain)).toBe('sale');
    });

    it('fails closed when the company has no revenue account set, and re-applying the pack sets it again', async () => {
      const order = ((await ok('POST', 'model/x_sale_order/create', { values: {
        x_company_id: ids.company, x_currency_id: ids.thb, x_company_currency_id: ids.thb, x_partner_id: ids.buyer, x_date: '2026-03-13',
        x_line_ids: [{ op: 'create', values: { x_name: 'Consulting', x_qty: 1, x_price_unit: 100 } }],
      } }, 'alice')).ids as number[])[0]!;
      await ok('POST', 'model/res.company/write', { ids: [ids.company], values: { x_revenue_account_id: false } }, 'admin');
      const refused = await press('x_sale_order', order, 'th_acc.order_confirm', 'alice');
      expect(refused.status, JSON.stringify(refused.body)).toBe(422);
      expect(JSON.stringify(refused.body)).toMatch(/บริษัทยังไม่ได้ตั้งบัญชีรายได้/);
      expect((await call('POST', 'packs/th_accounting/apply', { params: { company: ids.company } }, 'admin')).status).toBe(200);
      expect((await press('x_sale_order', order, 'th_acc.order_confirm', 'alice')).status).toBe(200);
    });

    it('looks values up by name per role: name_search finds customers, ledger accounts and teams where the role may read them', async () => {
      // res.partner has a `name` field, so name_search works for sales and accountants
      for (const who of [...SALES_ROLES, ...ACCOUNTING_ROLES]) {
        const found = (await ok('POST', 'model/res.partner/name_search', { name: 'Buyer', limit: 5 }, who)).records as Json[] | undefined;
        const rows = found ?? ((await ok('POST', 'model/res.partner/name_search', { name: 'Buyer', limit: 5 }, who)).result as Json[]);
        expect(rows.map((r) => r.display_name), who).toContain('Buyer Co.');
      }
      // Studio and pack models name their records by x_name (the pack sets recName, and x_name is the engine default): accounting finds 'Rev'
      const byName = (await call('POST', 'model/x_ledger_account/name_search', { name: 'Rev', limit: 5 }, 'acct'));
      expect(byName.status, JSON.stringify(byName.body)).toBe(200);
      expect(((byName.body.records ?? byName.body.result) as Json[]).map((r) => r.display_name)).toEqual(['Revenue from sales and services']);
      // search_read on the name field gives the same account (it is theirs to read, the same calls are refused for sales)
      const accounts = (await ok('POST', 'model/x_ledger_account/search_read', { domain: [['x_name', 'ilike', 'Rev']], fields: ['id', 'x_name'], limit: 5 }, 'acct')).records as Json[];
      expect(accounts.map((a) => a.x_name)).toEqual(['Revenue from sales and services']);
      for (const who of SALES_ROLES) {
        expect((await call('POST', 'model/x_ledger_account/search_read', { domain: [['x_name', 'ilike', 'Rev']], fields: ['id', 'x_name'] }, who)).status, who).toBe(403);
        expect((await call('POST', 'model/x_ledger_account/name_search', { name: 'Rev' }, who)).status, who).toBe(403);
      }
      // sales teams: sales may read their names
      const teams = (await ok('POST', 'model/x_sales_team/search_read', { domain: [['x_name', 'ilike', 'Tea']], fields: ['id', 'x_name'] }, 'alice')).records as Json[];
      expect(teams.map((t) => t.x_name)).toEqual(['Team']);
      const teamByName = (await call('POST', 'model/x_sales_team/name_search', { name: 'Tea', limit: 5 }, 'alice'));
      expect(teamByName.status, JSON.stringify(teamByName.body)).toBe(200);
      expect(((teamByName.body.records ?? teamByName.body.result) as Json[]).map((t) => t.display_name)).toEqual(['Team']);
      // the many2one label of a read is the name too, not the id
      const [team] = (await ok('POST', 'model/x_sales_team/read', { ids: [teams[0]!.id], fields: ['display_name'] }, 'alice')).records as Json[];
      expect(team!.display_name).toBe('Team');
    });

    it('sets recName on the pack models that carry x_name, once, and applying again changes nothing', async () => {
      const listed = (await ok('GET', 'studio/models', undefined, 'admin')).models as { name: string; recName?: string }[];
      const named = listed.filter((m) => m.recName === 'x_name').map((m) => m.name).sort();
      expect(named).toEqual(['x_invoice', 'x_invoice_item', 'x_ledger_account', 'x_ledger_move', 'x_sale_order_line', 'x_sales_team']);
      const again = await call('POST', 'packs/th_accounting/apply', { params: { company: ids.company } }, 'admin');
      expect(again.status, JSON.stringify(again.body)).toBe(200);
    });

    it('names every field and selection text of the pack in Thai, and serves them to the roles', async () => {
      const thai = /[฀-๿]/;
      const pack = JSON.parse(readFileSync(join(__dirname, '..', 'packs', 'th-accounting.json'), 'utf8')) as { steps: { field?: { model: string; name: string; label?: string; selection?: [string, string][] } }[] };
      const fields = pack.steps.flatMap((s) => (s.field ? [s.field] : []));
      expect(fields.length).toBeGreaterThan(100);
      expect(fields.filter((f) => !f.label || !thai.test(f.label)).map((f) => `${f.model}.${f.name}`)).toEqual([]);
      expect(fields.flatMap((f) => (f.selection ?? []).filter(([, text]) => !thai.test(text)).map(([key]) => `${f.model}.${f.name}=${key}`))).toEqual([]);
      // what a screen reads: field labels and selection texts through fields_get and the served view
      for (const who of ['alice', 'acct'] as const) {
        const got = (await ok('POST', 'model/x_invoice/fields_get', {}, who)).fields as Record<string, { string: string; selection?: [string, string][] }>;
        expect(got.x_partner_id!.string, who).toBe('ลูกค้า');
        expect(got.x_state!.selection!.map(([, text]) => text), who).toEqual(['ร่าง', 'ลงบัญชีแล้ว']);
        const view = await served('x_invoice', 'list', who);
        for (const [name, info] of Object.entries(view.fields as Record<string, { string: string }>)) expect(thai.test(info.string), `${who} ${name}: ${info.string}`).toBe(true);
      }
    });

    it('lists customers without the partners of users and companies, and never more than the role could read before', async () => {
      for (const who of [...SALES_ROLES, ...ACCOUNTING_ROLES]) {
        const action = await ok('GET', 'ui/action/pack_th_accounting.action_customers', undefined, who);
        expect(action.model, who).toBe('res.partner');
        const domain = action.domain as unknown[];
        expect(domain.length, who).toBeGreaterThan(0);
        const all = (await ok('POST', 'model/res.partner/search_read', { fields: ['id', 'name'], limit: 200 }, who)).records as Json[];
        const customers = (await ok('POST', 'model/res.partner/search_read', { domain, fields: ['id', 'name'], limit: 200 }, who)).records as Json[];
        const names = customers.map((r) => r.name);
        // the unfiltered list holds the partners of the users and of the companies; the customer list does not
        expect(all.map((r) => r.name), who).toEqual(expect.arrayContaining(['alice', 'acct', 'Thai Co., Ltd.']));
        for (const hidden of ['alice', 'mgr', 'acct', 'accmgr', 'admin', 'Thai Co., Ltd.']) expect(names, `${who} sees ${hidden}`).not.toContain(hidden);
        expect(names, who).toContain('Buyer Co.');
        // a filter only narrows: every customer was already readable
        const readable = new Set(all.map((r) => r.id));
        expect(customers.every((r) => readable.has(r.id)), who).toBe(true);
      }
    });

    it('gives every amount of the pack two decimals, stored rounded and reported to the screen', async () => {
      const pack = JSON.parse(readFileSync(join(__dirname, '..', 'packs', 'th-accounting.json'), 'utf8')) as { steps: { field?: { model: string; name: string; type: string; digits?: number[] } }[] };
      const floats = pack.steps.flatMap((s) => (s.field?.type === 'float' ? [s.field] : []));
      expect(floats.length).toBeGreaterThan(15);
      // a quantity is not an amount; every other float is
      expect(floats.filter((f) => f.name !== 'x_qty' && JSON.stringify(f.digits) !== '[16,2]').map((f) => `${f.model}.${f.name}`)).toEqual([]);
      expect(floats.filter((f) => f.name === 'x_qty').every((f) => f.digits === undefined)).toBe(true);
      // fields_get tells a screen the scale
      for (const who of ['alice', 'acct'] as const) {
        const got = (await ok('POST', 'model/x_invoice/fields_get', { fields: ['x_amount_total', 'x_amount_tax'] }, who)).fields as Record<string, { digits?: number[] }>;
        expect(got.x_amount_total!.digits, who).toEqual([16, 2]);
      }
      // stored rounded to two decimals
      const order = (await su.model('x_sale_order').create({
        x_company_id: ids.company, x_currency_id: ids.thb, x_company_currency_id: ids.thb, x_partner_id: ids.buyer, x_date: '2026-03-11', x_user_id: ids.alice, x_team_id: ids.team,
        x_line_ids: [{ op: 'create', values: { x_name: 'Odd price', x_account_id: ids.revenue, x_qty: 3, x_price_unit: 10.456, x_tax_id: ids.vat } }],
      })).ids[0]!;
      const [row] = (await ok('POST', 'model/x_sale_order/read', { ids: [order], fields: ['x_amount_total'] }, 'alice')).records as Json[];
      expect(Number.isInteger(Math.round((row!.x_amount_total as number) * 100))).toBe(true);
      expect(String(row!.x_amount_total).split('.')[1]?.length ?? 0).toBeLessThanOrEqual(2);
      const [line] = await su.model('x_sale_order_line').searchRead([['x_order_id', '=', order]], ['x_price_unit']);
      expect(line!.x_price_unit).toBe(10.46);
    });

    it('keeps withholding tax out of every screen of v1: no button, no view, no menu; the action stays in the pack', async () => {
      const pack = JSON.parse(readFileSync(join(__dirname, '..', 'packs', 'th-accounting.json'), 'utf8')) as { title: string; steps: Record<string, unknown>[] };
      const screens = pack.steps.filter((s) => s.view || s.menu);
      expect(screens.length).toBeGreaterThan(20);
      expect(JSON.stringify(screens).toLowerCase()).not.toContain('wht');
      expect(pack.title).not.toContain('WHT');
      // ui/buttons offers the posting button only; the withholding one has no ir.button row, so nobody can press it either
      for (const who of ['acct', 'accmgr'] as const) {
        const offered = (await ok('POST', 'ui/buttons/x_payment', {}, who)).buttons as { action: string | null }[];
        expect(offered.map((b) => b.action), who).toEqual(['th_acc.payment_post']);
        const pressed = await press('x_payment', ids.payment, 'th_acc.payment_post_wht', who);
        expect(pressed.status, who).toBe(403);
      }
      // the server action is still in the pack, ready to be switched on with an ir.button row
      const kept = await su.model('ir.actions.server').search([['key', '=', 'th_acc.payment_post_wht']]);
      expect(kept.ids).toHaveLength(1);
    });

    it('refuses to apply 1.3.0 over a 1.2.0 tenant that already holds data, and leaves every record, label and menu as they were', async () => {
      const key = 'pack.th_accounting.version';
      const model = su.model('ir.config_parameter');
      const [row] = (await model.search([['key', '=', key]])).ids;
      const recorded = ((await model.browse(row!).read(['value']))[0]!.value as string);
      const snapshot = async () => JSON.stringify({
        data: await Promise.all(['res.partner', 'x_sale_order', 'x_sale_order_line', 'x_invoice', 'x_invoice_item', 'x_ledger_move', 'x_ledger_line', 'x_payment', 'x_sales_team', 'x_ledger_account']
          .map(async (m) => [m, await su.model(m).searchRead([], [], { order: 'id' })])),
        labels: (await ok('POST', 'model/x_invoice/fields_get', {}, 'acct')).fields,
        menus: await ok('GET', 'ui/menus', undefined, 'acct'),
        views: await served('x_invoice', 'list', 'acct'),
        version: await new ConfigParameterService(su).get(key),
      });
      await model.browse(row!).write({ value: '1.2.0' });
      const before = (await snapshot()).replace('"version":"1.2.0"', '"version":"V"');
      expect(before).toContain('"version":"V"');
      const refused = await call('POST', 'packs/th_accounting/apply', { params: { company: ids.company } }, 'admin');
      expect(refused.status, JSON.stringify(refused.body)).toBe(422);
      expect(JSON.stringify(refused.body)).toMatch(/create a new tenant/);
      const after = (await snapshot()).replace('"version":"1.2.0"', '"version":"V"');
      expect(after).toBe(before);
      expect(before.length).toBeGreaterThan(5000);
      // put the recorded version back for the tests that follow
      await model.browse(row!).write({ value: recorded });
      expect((await call('POST', 'packs/th_accounting/apply', { params: { company: ids.company } }, 'admin')).status).toBe(200);
    });

    it('lets a role create its documents with only what its form shows: company, currency and receivable come from stored defaults', async () => {
      const line = { op: 'create', values: { x_name: 'Service', x_qty: 1, x_price_unit: 100, x_tax_id: ids.vat } };
      const order = (await ok('POST', 'model/x_sale_order/create', { values: { x_partner_id: ids.buyer, x_date: '2026-04-01', x_line_ids: [line] } }, 'alice')).ids as number[];
      const [row] = (await ok('POST', 'model/x_sale_order/read', { ids: order, fields: ['x_state', 'x_user_id', 'x_amount_total'] }, 'alice')).records as Json[];
      expect(row).toMatchObject({ x_state: 'draft', x_user_id: ids.alice });
      expect(await su.model('x_sale_order').browse(order).read(['x_company_id', 'x_currency_id', 'x_company_currency_id'])).toMatchObject([{ x_company_id: ids.company, x_currency_id: ids.thb, x_company_currency_id: ids.thb }]);
      const invoice = (await ok('POST', 'model/x_invoice/create', { values: { x_partner_id: ids.buyer, x_date: '2026-04-02', x_item_ids: [{ op: 'create', values: { x_name: 'Service', x_account_id: ids.revenue, x_amount: -100, x_tax_id: ids.vat } }] } }, 'acct')).ids as number[];
      expect(await su.model('x_invoice').browse(invoice).read(['x_company_id', 'x_currency_id', 'x_receivable_id'])).toMatchObject([{ x_company_id: ids.company, x_currency_id: ids.thb, x_receivable_id: ids.receivable }]);
      const payment = (await ok('POST', 'model/x_payment/create', { values: { x_partner_id: ids.buyer, x_date: '2026-04-03', x_amount: 50, x_bank_account_id: ids.bank } }, 'acct')).ids as number[];
      expect(await su.model('x_payment').browse(payment).read(['x_company_id', 'x_currency_id', 'x_receivable_id'])).toMatchObject([{ x_company_id: ids.company, x_currency_id: ids.thb, x_receivable_id: ids.receivable }]);
      // an explicit value still wins, and applying again does not duplicate the defaults
      const before = await su.model('ir.default').searchCount([['model_name', 'in', ['x_sale_order', 'x_invoice', 'x_payment']]]);
      expect(before).toBe(11);
      expect((await call('POST', 'packs/th_accounting/apply', { params: { company: ids.company } }, 'admin')).status).toBe(200);
      expect(await su.model('ir.default').searchCount([['model_name', 'in', ['x_sale_order', 'x_invoice', 'x_payment']]])).toBe(11);
    });

    it('marks the state of every form read-only in the view, so a screen never offers to type it (it changes by buttons only)', async () => {
      const cases: [string, Login[]][] = [['x_sale_order', ['alice', 'acct']], ['x_invoice', ['alice', 'acct', 'accmgr']], ['x_payment', ['acct']]];
      for (const [model, roles] of cases) {
        for (const who of roles) {
          const view = await served(model, 'form', who);
          const states = nodes(view.arch, 'field').filter((n) => n.attrs?.name === 'x_state');
          expect(states.length, `${who} ${model}`).toBe(1);
          expect(states[0]!.attrs?.readonly, `${who} ${model}`).toBe('1');
        }
      }
    });

    it('reverses only the confirmed pair through the reconciliation API', async () => {
      const ledger = 'x_ledger_line';
      const button = (request: ButtonRequest, who: Login = 'acct') => call('POST', `model/${ledger}/button`, request, who);
      const reverse = (pair: number[]) => ({ ids: pair, action: 'th_acc.unreconcile' });
      const match = async (a: number, b: number) => {
        const result = await button({ ids: [a, b], action: 'th_acc.reconcile' });
        expect(result.status, JSON.stringify(result.body)).toBe(200);
        const [link] = (result.body.result as { links: number[] }).links;
        expect(link).toBeGreaterThan(0);
        return link!;
      };
      const ledgerRow = async (field: string, record: number | string) => {
        const body = await ok('POST', `model/${ledger}/search_read`, {
          domain: [[field, '=', record], ['x_account_id', '=', ids.receivable]], fields: ['id'],
        }, 'acct');
        return (body.records as { id: number }[])[0]!.id;
      };
      const header = { x_company_id: ids.company, x_currency_id: ids.thb, x_company_currency_id: ids.thb, x_partner_id: ids.buyer, x_date: '2026-03-19' };
      const invoice = (await su.model('x_invoice').create({
        ...header, x_user_id: ids.alice, x_team_id: ids.team, x_receivable_id: ids.receivable,
        x_item_ids: [{ op: 'create', values: { x_name: 'Pair proof', x_account_id: ids.revenue, x_amount: -1000, x_tax_id: ids.vat } }],
      })).ids[0]!;
      expect((await press('x_invoice', invoice, 'th_acc.invoice_post', 'acct')).status).toBe(200);
      const positive = await ledgerRow('x_invoice_id', invoice);
      const payment = async (date: string) => {
        const result = await ok('POST', 'model/x_payment/create', { values: {
          ...header, x_date: date, x_amount: 100, x_wht_amount: 0, x_bank_account_id: ids.bank, x_receivable_id: ids.receivable,
        } }, 'acct');
        const [id] = result.ids as number[];
        expect((await press('x_payment', id!, 'th_acc.payment_post', 'acct')).status).toBe(200);
        return ledgerRow('x_move_id.x_date', date);
      };
      const negative = await payment('2026-03-20');
      const other = await payment('2026-03-21');
      const chosen = [negative, positive];
      const ledgerSnapshot = async () => {
        const [lines, links] = await Promise.all([
          ok('POST', `model/${ledger}/read`, { ids: [...chosen, other], fields: ['x_residual', 'x_residual_currency', 'x_full_id'] }, 'acct'),
          ok('POST', 'model/x_ledger_link/search_read', { domain: [['x_positive_id', '=', positive]], fields: ['x_positive_id', 'x_negative_id', 'x_amount'], order: 'id asc' }, 'acct'),
        ]);
        return { lines: lines.records, links: links.records };
      };
      const original = await ledgerSnapshot();
      const action = await ok('GET', 'ui/action/pack_th_accounting.action_reconcile', undefined, 'acct');
      expect(action.model).toBe(ledger);
      const confirmed = (expectedLinkId: number) => ({ ...reverse(chosen), expected_link_id: expectedLinkId });
      const first = await match(positive, negative);
      const request = confirmed(first);
      expect((await button(request, 'alice')).status).toBe(403);
      expect((await button({ ...request, ids: [negative, negative] })).status).toBe(400);
      expect((await button({ ...request, action: 'th_acc.reconcile' })).status).toBe(422);
      expect((await button({ ...request, ids: [other, positive] })).status).toBe(409);
      expect(await button(request)).toMatchObject({ status: 200, body: { result: { links: [first] } } });
      expect(await ledgerSnapshot()).toEqual(original);

      const racing = async (change: (oldLink: number) => Promise<void>) => {
        const oldLink = await match(positive, negative);
        await change(oldLink);
        const saved = await ledgerSnapshot();
        expect(await button(confirmed(oldLink))).toMatchObject({ status: 409, body: { error: { type: 'conflict' } } });
        expect(await ledgerSnapshot()).toEqual(saved);
      };
      await racing(async () => { await match(positive, other); });
      const legacy = await button(reverse([negative]));
      expect(legacy.status).toBe(200);
      expect((legacy.body.result as { links: number[] }).links).toHaveLength(2);
      expect((await ledgerSnapshot()).links).toEqual([]);

      await racing(async (oldLink) => {
        expect((await button(reverse([negative]))).status).toBe(200);
        expect(await match(positive, negative)).not.toBe(oldLink);
      });
      expect((await button(reverse([negative]))).status).toBe(200);

      await racing(async () => { expect((await button(reverse([negative]))).status).toBe(200); });
      expect((await ledgerSnapshot()).links).toEqual([]);
    });

    it('refuses a write made from a stale copy (check_write_date): 409, nothing overwritten; without it the write is as before', async () => {
      const header = { x_company_id: ids.company, x_currency_id: ids.thb, x_company_currency_id: ids.thb, x_partner_id: ids.buyer, x_date: '2026-06-01', x_user_id: ids.alice, x_team_id: ids.team };
      const order = (await su.model('x_sale_order').create(header)).ids[0]!;
      const stamp = async (who: Login) => ((await ok('POST', 'model/x_sale_order/read', { ids: [order], fields: ['write_date'] }, who)).records as Json[])[0]!.write_date as string;
      const date = async () => ((await ok('POST', 'model/x_sale_order/read', { ids: [order], fields: ['x_date'] }, 'alice')).records as Json[])[0]!.x_date;
      const write = (who: Login, values: Json, extra: Json = {}) => call('POST', 'model/x_sale_order/write', { ids: [order], values, ...extra }, who);

      // two users open the same copy
      const seenByAlice = await stamp('alice');
      const seenByMgr = await stamp('mgr');
      expect(seenByAlice).toBe(seenByMgr);
      const first = await write('mgr', { x_date: '2026-06-02' }, { check_write_date: { [order]: seenByMgr } });
      expect(first.status, JSON.stringify(first.body)).toBe(200);
      // the second one saves from the copy read before: refused, the first change stays
      const late = await write('alice', { x_date: '2026-06-03' }, { check_write_date: { [order]: seenByAlice } });
      expect(late.status, JSON.stringify(late.body)).toBe(409);
      expect((late.body.error as Json).type).toBe('conflict');
      expect(JSON.stringify(late.body)).toMatch(/modified by another user/);
      expect(JSON.stringify(late.body)).not.toMatch(/SELECT|write_date|ir_|stack/i);
      expect(String(await date())).toMatch(/^2026-06-02/);
      // after reading again the same user may save
      const fresh = await stamp('alice');
      expect(fresh).not.toBe(seenByAlice);
      expect((await write('alice', { x_date: '2026-06-03' }, { check_write_date: { [order]: fresh } })).status).toBe(200);
      expect(String(await date())).toMatch(/^2026-06-03/);
      // without the value nothing changes: the write goes through whatever happened before
      expect((await write('alice', { x_date: '2026-06-04' })).status).toBe(200);
      expect(String(await date())).toMatch(/^2026-06-04/);
      // an id that is not part of the write is not checked; a malformed value or key is a 400 and writes nothing
      const other = { check_write_date: { [order + 100000]: seenByAlice } };
      expect((await write('alice', { x_date: '2026-06-05' }, other)).status).toBe(200);
      for (const valid of ['2000-02-29T23:59:59Z', '2024-02-29 00:00:00.1+0700', '2024-02-29T00:00:00.123456-15:59']) {
        const response = await write('alice', { x_date: '2026-06-09' }, { check_write_date: { [order]: valid } });
        expect(response.status, valid).toBe(409); // valid timestamp from an older instant
      }
      for (const invalid of ['2026-13-01', '2026-00-01', '2026-04-31', '1900-02-29', '2024-01-00', '0000-01-01']) {
        expect((await write('alice', { x_date: '2026-06-09' }, { check_write_date: { [order]: invalid + 'T00:00:00Z' } })).status, invalid).toBe(400);
      }
      for (const invalid of ['24:00:00Z', '12:60:00Z', '12:00:60Z', '00:00:00+16:00', '00:00:00-0760']) {
        expect((await write('alice', { x_date: '2026-06-09' }, { check_write_date: { [order]: '2026-06-01T' + invalid } })).status, invalid).toBe(400);
      }
      for (const bad of [{ [order]: '2026-06-01' }, { [order]: 'yesterday' }, { [order]: 5 }, { abc: seenByAlice }, [seenByAlice], 'x']) {
        const refused = await write('alice', { x_date: '2026-06-09' }, { check_write_date: bad });
        expect(refused.status, JSON.stringify(bad)).toBe(400);
      }
      expect(String(await date())).toMatch(/^2026-06-05/);
      // a one2many edit is held to the same copy
      const line = (await su.model('x_sale_order_line').create({ x_order_id: order, x_name: 'L', x_qty: 1, x_price_unit: 10, x_account_id: ids.revenue })).ids[0]!;
      const copy = await stamp('alice');
      expect((await write('mgr', { x_date: '2026-06-06' })).status).toBe(200);
      const staleLines = await write('alice', { x_line_ids: [{ op: 'update', id: line, values: { x_qty: 7 } }] }, { check_write_date: { [order]: copy } });
      expect(staleLines.status, JSON.stringify(staleLines.body)).toBe(409);
      expect((await su.model('x_sale_order_line').browse(line).read(['x_qty']))[0]!.x_qty).toBe(1);
    });

    it('protects changed one2many lines against stale update and delete and rolls back the whole form', async () => {
      const order = (await su.model('x_sale_order').create({
        x_company_id: ids.company, x_currency_id: ids.thb, x_company_currency_id: ids.thb, x_partner_id: ids.buyer,
        x_date: '2026-06-01', x_user_id: ids.alice, x_team_id: ids.team,
        x_line_ids: ['first', 'sibling'].map(x_name => ({ op: 'create', values: { x_name, x_account_id: ids.revenue, x_qty: 1, x_price_unit: 10 } })),
      })).ids[0]!;
      const readHeader = async () => ((await ok('POST', 'model/x_sale_order/read', {
        ids: [order], fields: ['x_date', 'x_line_ids', 'write_date'],
      }, 'alice')).records as Json[])[0]!;
      const header = await readHeader();
      const lineIds = header.x_line_ids as number[];
      const readLines = async () => ((await ok('POST', 'model/x_sale_order_line/read', {
        ids: lineIds, fields: ['x_qty'], with_row_version: true,
      }, 'alice')).records as Json[]);
      const [first, sibling] = await readLines();
      expect(first._row_version).toMatch(/^\d+$/);
      const formWrite = (op: 'update' | 'delete', version: unknown) => call('POST', 'model/x_sale_order/write', {
        ids: [order], check_write_date: { [order]: header.write_date },
        values: { x_date: '2026-06-02', x_line_ids: [
          { op: 'update', id: sibling.id, values: { x_qty: 9 }, check_version: sibling._row_version },
          { op, id: first.id, ...(op === 'update' ? { values: { x_qty: 7 } } : {}), check_version: version },
        ] },
      }, 'alice');
      const unchanged = async () => {
        expect(await readHeader()).toEqual(header);
        expect(await readLines()).toMatchObject([{ id: first.id, x_qty: 5 }, sibling]);
      };

      if (pgUrl) {
        // Hold the manager's direct edit uncommitted. Observe the waiting HTTP transaction in
        // pg_locks before releasing the manager, so scheduler timing cannot simulate overlap.
        const tenant = await app.get(EngineService).tenant(TENANT);
        let pending!: Promise<Res>;
        await tenant.env({ uid: ids.mgr, companyIds: [ids.company] }).transaction(async tx => {
          await tx.model('x_sale_order_line').browse(first.id as number).write({ x_qty: 5 });
          pending = formWrite('update', first._row_version);
          await expect.poll(async () => (await tenant.driver.query<{ waiting: boolean }>({
            text: `SELECT EXISTS (SELECT FROM pg_locks l WHERE NOT l.granted
                    AND pg_backend_pid() = ANY(pg_blocking_pids(l.pid))) AS waiting`, params: [],
          }))[0].waiting, { timeout: 10_000 }).toBe(true);
        });
        expect((await pending).status).toBe(409);
        await unchanged();
      } else {
        await ok('POST', 'model/x_sale_order_line/write', { ids: [first.id], values: { x_qty: 5 } }, 'mgr');
      }
      for (const op of ['update', 'delete'] as const) {
        const refused = await formWrite(op, first._row_version);
        expect(refused.status, JSON.stringify(refused.body)).toBe(409);
        expect((refused.body.error as Json).message).toContain(`x_sale_order_line(${first.id}) was modified`);
        await unchanged();
      }
      // A fresh version permits the same delete and commits the header and sibling together.
      const [fresh] = await readLines();
      expect(fresh._row_version).not.toEqual(first._row_version);
      expect((await formWrite('delete', fresh._row_version)).status).toBe(200);
      expect((await readHeader()).x_line_ids).toEqual([sibling.id]);
    });

    it('applies the same check to a model made in Studio', async () => {
      expect((await call('POST', 'studio/model', { name: 'x_cw_demo', description: 'Concurrency demo' }, 'admin')).status).toBe(200);
      expect((await call('POST', 'studio/field', { model: 'x_cw_demo', name: 'x_title', type: 'char' }, 'admin')).status).toBe(200);
      const id = ((await ok('POST', 'model/x_cw_demo/create', { values: { x_title: 'one' } }, 'admin')).ids as number[])[0]!;
      const stamp = async () => ((await ok('POST', 'model/x_cw_demo/read', { ids: [id], fields: ['write_date'] }, 'admin')).records as Json[])[0]!.write_date as string;
      const mine = await stamp();
      expect((await call('POST', 'model/x_cw_demo/write', { ids: [id], values: { x_title: 'two' }, check_write_date: { [id]: mine } }, 'admin')).status).toBe(200);
      const stale = await call('POST', 'model/x_cw_demo/write', { ids: [id], values: { x_title: 'three' }, check_write_date: { [id]: mine } }, 'admin');
      expect(stale.status, JSON.stringify(stale.body)).toBe(409);
      expect(((await ok('POST', 'model/x_cw_demo/read', { ids: [id], fields: ['x_title'] }, 'admin')).records as Json[])[0]!.x_title).toBe('two');
      expect((await call('POST', 'model/x_cw_demo/write', { ids: [id], values: { x_title: 'four' } }, 'admin')).status).toBe(200);
    });

    it('lets an administrator choose the record name of a Studio model through the API, and refuses a bad one', async () => {
      expect((await call('POST', 'studio/model', { name: 'x_rn_demo', description: 'Record name demo' }, 'admin')).status).toBe(200);
      for (const f of ['x_title', 'x_qty']) {
        const r = await call('POST', 'studio/field', { model: 'x_rn_demo', name: f, type: f === 'x_qty' ? 'integer' : 'char' }, 'admin');
        expect(r.status, JSON.stringify(r.body)).toBe(200);
      }
      expect((await call('POST', 'studio/rec-name', { model: 'x_rn_demo', field: 'x_title' }, 'admin')).status).toBe(200);
      const listed = (await ok('GET', 'studio/models', undefined, 'admin')).models as { name: string; recName?: string }[];
      expect(listed.find((m) => m.name === 'x_rn_demo')!.recName).toBe('x_title');
      // a field that is missing, not text, not x_-prefixed, a module model, and a non-administrator are all refused
      for (const field of ['x_missing', 'x_qty']) {
        expect((await call('POST', 'studio/rec-name', { model: 'x_rn_demo', field }, 'admin')).status, field).toBe(422);
      }
      expect((await call('POST', 'studio/rec-name', { model: 'x_rn_demo', field: 'name' }, 'admin')).status).toBeGreaterThanOrEqual(400);
      expect((await call('POST', 'studio/rec-name', { model: 'res.partner', field: 'x_title' }, 'admin')).status).toBeGreaterThanOrEqual(400);
      expect((await call('POST', 'studio/rec-name', { model: 'x_rn_demo', field: 'x_title' }, 'alice')).status).toBe(403);
      expect((await call('POST', 'studio/rec-name', { model: 'x_rn_demo', field: null }, 'admin')).status).toBe(200);
    });
  });
}
