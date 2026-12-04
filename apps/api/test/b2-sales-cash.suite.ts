import 'reflect-metadata';
import type { INestApplication } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { AppModule } from '../src/app.module';
import { AuthService } from '../src/engine/auth.service';
import { EngineService } from '../src/engine/engine.service';

type Json = Record<string, unknown>;
type Res = { status: number; body: Json };

export function b2SalesCashSuite(pgUrl?: string): void {
  const tenant = pgUrl ? `b2sales_${Date.now().toString(36)}` : 'b2sales';
  const pw = { admin: 'b2-admin-password-unique', clerkA: 'b2-clerk-a-password-unique', clerkB: 'b2-clerk-b-password-unique' };
  let app: INestApplication;
  let base: URL;
  const token: Record<string, string> = {};
  const ids: Record<string, number> = {};

  const call = async (path: string, body: unknown, as = token.admin!, headers: Record<string, string> = {}): Promise<Res> => {
    const r = await fetch(new URL(`/api/${path}`, base), { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${as}`, ...headers }, body: JSON.stringify(body) });
    const text = await r.text();
    return { status: r.status, body: (text ? JSON.parse(text) : {}) as Json };
  };
  const ok = async (path: string, body: unknown, as = token.admin!) => {
    const r = await call(path, body, as);
    if (r.status !== 200) throw new Error(`${path}: HTTP ${r.status} ${JSON.stringify(r.body).slice(0, 500)}`);
    return r.body;
  };
  const create = async (model: string, values: Json, as = token.admin!) => ((await ok(`model/${model}/create`, { values }, as)).ids as number[])[0]!;
  const read = async (model: string, id: number, fields: string[], as = token.clerkA!) => ((await ok(`model/${model}/read`, { ids: [id], fields }, as)).records as Json[])[0]!;
  const search = async (model: string, domain: unknown[], fields: string[], as = token.admin!) => (await ok(`model/${model}/search_read`, { domain, fields, order: 'id' }, as)).records as Json[];
  const button = (model: string, recIds: number[], action: string, as = token.clerkA!, key?: string) => call(`model/${model}/button`, { ids: recIds, action, ...(key ? { idempotency_key: key } : {}) }, as);
  const assert200 = (r: Res) => { expect(r.status, JSON.stringify(r.body)).toBe(200); };
  const systemEnv = async () => (await app.get(EngineService).tenant(tenant)).env({ uid: 1 });
  const sequenceNext = async (code: string, company: number): Promise<number> => {
    const su = await systemEnv();
    const sequenceIds = (await su.model('ir.sequence').search([['code', '=', code], ['company_id', '=', company]] as never)).ids;
    expect(sequenceIds, `missing ${code} sequence for company ${company}`).not.toHaveLength(0);
    const [row] = await su.model('ir.sequence').browse(sequenceIds[0]!).read(['number_next']);
    return Number(row!.number_next);
  };
  const allMoveIds = async (): Promise<number[]> => [...(await (await systemEnv()).model('x_ledger_move').search([], { order: 'id' })).ids];

  beforeAll(async () => {
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('NEXA_DB', pgUrl ? 'postgres' : 'pglite');
    if (pgUrl) vi.stubEnv('NEXA_PG_URL', pgUrl); else vi.stubEnv('NEXA_DATA_DIR', ':memory:');
    vi.stubEnv('NEXA_TENANTS', tenant);
    vi.stubEnv('NEXA_MODULES', 'base,uom,product,account_core');
    app = await NestFactory.create(AppModule, { logger: false, abortOnError: false });
    await app.listen(0, '127.0.0.1');
    base = new URL(await app.getUrl());
    const engine = app.get(EngineService);
    expect(engine.config.db).toBe(pgUrl ? 'postgres' : 'pglite');
    const su = (await engine.tenant(tenant)).env({ uid: 1 });
    const find = async (model: string, domain: unknown[]) => (await su.model(model).search(domain as never, { limit: 1, order: 'id' })).ids[0]!;
    const [mainCo] = (await su.model('res.company').search([], { limit: 1, order: 'id' })).ids;
    ids.thb = await find('res.currency', [['name', '=', 'THB'], ['active', 'in', [true, false]]]);
    await su.model('res.currency').browse([ids.thb]).write({ active: true });
    ids.companyA = (await su.model('res.company').create({ name: 'B2 Company A', currency_id: ids.thb })).ids[0]!;
    ids.companyB = (await su.model('res.company').create({ name: 'B2 Company B', currency_id: ids.thb })).ids[0]!;
    const adminId = await find('res.users', [['login', '=', 'admin']]);
    await su.model('res.users').browse([adminId]).write({ company_id: ids.companyA, company_ids: [mainCo!, ids.companyA, ids.companyB] });
    const auth = app.get(AuthService);
    for (const [login, password] of Object.entries(pw)) {
      if (login !== 'admin') {
        const company = login === 'clerkA' ? ids.companyA : ids.companyB;
        await su.model('res.users').create({ name: `B2 ${login}`, login, company_id: company, company_ids: [company], group_ids: [await find('res.groups', [['code', '=', 'base.group_user']])] });
      }
      await auth.provisionPassword(tenant, login, password);
      const r = await fetch(new URL('/api/auth/login', base), { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ tenant, login, password }) });
      token[login] = ((await r.json()) as Json).accessToken as string;
    }
    await call('packs/th_accounting/apply', { params: { company: ids.companyA } });
    ids.sales = await find('res.groups', [['code', '=', 'th_acc.sales_user']]);
    ids.acct = await find('res.groups', [['code', '=', 'th_acc.accountant']]);
    const clerkA = await find('res.users', [['login', '=', 'clerkA']]);
    const clerkB = await find('res.users', [['login', '=', 'clerkB']]);
    await su.model('res.users').browse([clerkA, clerkB]).write({ group_ids: [{ op: 'link', id: ids.sales }, { op: 'link', id: ids.acct }] });
    ids.admin = adminId;
    await su.model('res.users').browse([adminId]).write({ group_ids: [{ op: 'link', id: ids.sales }, { op: 'link', id: ids.acct }] });
    const accountFields = ['x_code', 'x_name', 'x_company_id', 'x_active', 'x_deprecated', 'x_reconcile', 'x_partner_required'];
    for (const [co, key] of [[ids.companyA, 'A'], [ids.companyB, 'B']] as const) {
      const company = (await su.model('res.company').browse([co]).read(['x_vat', 'x_branch']))[0];
      if (!company?.x_vat) await su.model('res.company').browse([co]).write({ x_vat: `010550000000${key === 'A' ? '1' : '2'}`, x_branch: '00000' });
      for (const [code, label] of [['1100', 'recv'], ['4000', 'rev'], ['1000', 'bank'], ['2201', 'vatAcct']] as const) {
        if (key === 'A') ids[`${label}A`] = await find('x_ledger_account', [['x_code', '=', code], ['x_company_id', '=', co]]);
        else {
          const sourceId = await find('x_ledger_account', [['x_code', '=', code], ['x_company_id', '=', ids.companyA]]);
          const source = (await su.model('x_ledger_account').browse([sourceId]).read(accountFields))[0]!;
          const values = Object.fromEntries(accountFields.filter((f) => f !== 'x_company_id').map((f) => [f, source[f]]));
          ids[`${label}B`] = (await su.model('x_ledger_account').create({ ...values, x_company_id: co })).ids[0]!;
        }
      }
      ids[`buyer${key}`] = (await su.model('res.partner').create({ name: `Buyer ${key}`, x_vat: `010550000000${key === 'A' ? '3' : '4'}`, x_branch: '00000', x_receivable_id: ids[`recv${key}`] })).ids[0]!;
      ids[`vat${key}`] = await find('account.tax', [['name', '=', 'VAT 7%']]);
    }
    await su.model('res.company').browse([ids.companyB]).write({ x_revenue_account_id: ids.revB, x_vat_tax_id: ids.vatB, x_output_vat_account_id: ids.vatAcctB });
    const rulesA = await su.model('x_vat_rule').search([['x_company_id', '=', ids.companyA]]);
    const datesAndTax = ['x_branch', 'x_category', 'x_date_from', 'x_date_to', 'x_tax_id'];
    const rulesForB = (await rulesA.read(datesAndTax)).map((row) => ({
      ...Object.fromEntries(datesAndTax.map((field) => [field, row[field]])),
      x_company_id: ids.companyB,
    }));
    await su.model('x_vat_rule').create(rulesForB);
    const lockB = (await su.model('x_period_lock').create({ x_company_id: ids.companyB })).ids[0]!;
    await su.model('res.company').browse([ids.companyB]).write({ x_lock_id: lockB });
    for (const [code, prefix, name] of [['th_acc.journal', 'JV/B/%(year)s/', 'Journal entries B'], ['th_acc.tax_invoice', 'INV/B/%(year)s/', 'Tax invoices B']]) {
      await su.model('ir.sequence').create({ name, code, prefix, padding: 4, implementation: 'no_gap', company_id: ids.companyB });
    }
    ids.clerkA = clerkA;
    ids.clerkB = clerkB;
  }, 180_000);

  afterAll(async () => { await app?.close(); vi.unstubAllEnvs(); });

  const header = (suffix: 'A' | 'B') => ({ x_company_id: ids[`company${suffix}`], x_currency_id: ids.thb, x_company_currency_id: ids.thb, x_partner_id: ids[`buyer${suffix}`], x_date: '2026-04-01' });
  async function newOrder(suffix: 'A' | 'B', amount = 1000, as = token.clerkA!): Promise<number> {
    const order = await create('x_sale_order', { ...header(suffix), x_line_ids: [{ op: 'create', values: { x_name: 'Goods', x_account_id: ids[`rev${suffix}`], x_qty: 1, x_price_unit: amount, x_tax_id: ids[`vat${suffix}`] } }] }, as);
    assert200(await button('x_sale_order', [order], 'th_acc.order_confirm', as));
    assert200(await button('x_sale_order', [order], 'th_acc.order_invoice', as));
    return order;
  }
  async function invoiceFor(order: number): Promise<number> { return (await search('x_invoice', [['x_order_id', '=', order]], ['id']))[0]!.id as number; }
  async function ledgerBalanced(invoice: number, as = token.admin!): Promise<void> {
    const moveId = (await search('x_ledger_move', [['x_invoice_id', '=', invoice]], ['id'], as))[0]!.id as number;
    await moveBalanced(moveId, as);
  }
  async function moveBalanced(moveId: number, as = token.admin!): Promise<void> {
    const lines = await search('x_ledger_line', [['x_move_id', '=', moveId]], ['x_debit', 'x_credit'], as);
    const debit = lines.reduce((s, x) => s + Number(x.x_debit ?? 0), 0);
    const credit = lines.reduce((s, x) => s + Number(x.x_credit ?? 0), 0);
    expect(debit).toBeGreaterThan(0);
    expect(Math.round((debit - credit) * 100)).toBe(0);
  }

  describe(`B2.1 sales-to-cash over HTTP (${pgUrl ? 'PostgreSQL' : 'PGlite'})`, { timeout: 180_000 }, () => {
    it('probes and posts a second-company invoice as a user whose primary company is A', async () => {
      const order = await newOrder('B', 2000, token.clerkB!);
      const invoice = Number((await search('x_invoice', [['x_order_id', '=', order]], ['id'], token.clerkB!))[0]!.id);
      const idsToPost = [invoice];
      const action = 'th_acc.invoice_post';
      for (const response of [
        await call('ui/buttons/x_invoice', { ids: idsToPost }),
        await button('x_invoice', idsToPost, action, token.admin!),
      ]) {
        expect(response.status).toBe(403);
        expect(response.body).toMatchObject({ error: { type: 'access' } });
      }

      const context = { companyIds: [ids.companyB] };
      const before = await sequenceNext('th_acc.tax_invoice', ids.companyB);
      const probed = await ok('ui/buttons/x_invoice', { ids: idsToPost, context });
      expect(probed.buttons).toEqual(expect.arrayContaining([
        expect.objectContaining({ action, records: { [invoice]: { enabled: true } } }),
      ]));
      expect(await read('x_invoice', invoice, ['x_state'], token.clerkB!)).toMatchObject({ x_state: 'draft' });
      expect(await sequenceNext('th_acc.tax_invoice', ids.companyB)).toBe(before);
      assert200(await call('model/x_invoice/button', { ids: idsToPost, action, context }));
      expect(await read('x_invoice', invoice, ['x_state', 'x_name'], token.clerkB!)).toMatchObject({
        x_state: 'posted', x_name: `INV/B/2026/${String(before).padStart(4, '0')}`,
      });
      await ledgerBalanced(invoice, token.clerkB!);
    });
    it('posts concurrently and replays an idempotency key without duplicate numbers or ledger rows', async () => {
      const order = await newOrder('A', 1000);
      const invoice = await invoiceFor(order);
      const beforeInvoiceSeq = await sequenceNext('th_acc.tax_invoice', ids.companyA);
      const beforeJournalSeq = await sequenceNext('th_acc.journal', ids.companyA);
      const movesBefore = await allMoveIds();
      const key = `b2-post-${tenant}`;
      const [first, concurrent] = await Promise.all([
        button('x_invoice', [invoice], 'th_acc.invoice_post', token.clerkA!, key),
        button('x_invoice', [invoice], 'th_acc.invoice_post', token.clerkA!, key),
      ]);
      assert200(first!); assert200(concurrent!);
      assert200(await button('x_invoice', [invoice], 'th_acc.invoice_post', token.clerkA!, key));
      const posted = await read('x_invoice', invoice, ['x_name', 'x_state']);
      expect(posted).toMatchObject({ x_state: 'posted' });
      expect(posted.x_name).toBe(`INV/2026/${String(beforeInvoiceSeq).padStart(4, '0')}/C${ids.companyA}/B00000`);
      expect(await sequenceNext('th_acc.tax_invoice', ids.companyA)).toBe(beforeInvoiceSeq + 1);
      expect(await sequenceNext('th_acc.journal', ids.companyA)).toBe(beforeJournalSeq + 1);
      const invoiceMoves = await search('x_ledger_move', [['x_invoice_id', '=', invoice]], ['id', 'x_name']);
      expect(invoiceMoves).toHaveLength(1);
      expect(invoiceMoves[0]!.x_name).toBe(`JV/2026/${String(beforeJournalSeq).padStart(4, '0')}/C${ids.companyA}/B00000`);
      const movesAfter = await allMoveIds();
      expect(movesAfter.filter((id) => !movesBefore.includes(id))).toEqual([Number(invoiceMoves[0]!.id)]);
      expect((await search('x_invoice', [['x_order_id', '=', order]], ['id']))).toHaveLength(1);
      await ledgerBalanced(invoice);

    });

    it('records partial then full payment and reconciles/unreconciles over HTTP with balanced moves', async () => {
      const order = await newOrder('A', 1000);
      const invoice = await invoiceFor(order);
      assert200(await button('x_invoice', [invoice], 'th_acc.invoice_post'));
      const amount = Number((await read('x_invoice', invoice, ['x_amount_total'])).x_amount_total);
      const pay = async (amt: number) => create('x_payment', { ...header('A'), x_amount: amt, x_wht_amount: 0, x_bank_account_id: ids.bankA, x_receivable_id: ids.recvA }, token.clerkA!);
      const receive = async (payment: number) => {
        const beforeMoves = await allMoveIds();
        assert200(await button('x_payment', [payment], 'th_acc.payment_post'));
        const afterMoves = await allMoveIds();
        const newMoves = afterMoves.filter((id) => !beforeMoves.includes(id));
        expect(newMoves).toHaveLength(1);
        const paymentMove = newMoves[0]!;
        await moveBalanced(paymentMove);
        const arLines = await search('x_ledger_line', [['x_account_id', '=', ids.recvA], ['x_partner_id', '=', ids.buyerA]], ['id', 'x_invoice_id', 'x_residual_currency']);
        const invoiceLine = arLines.find((line) => Number(Array.isArray(line.x_invoice_id) ? line.x_invoice_id[0] : line.x_invoice_id) === invoice);
        const paymentLines = await search('x_ledger_line', [['x_move_id', '=', paymentMove], ['x_account_id', '=', ids.recvA]], ['id', 'x_residual_currency']);
        const paymentLine = paymentLines[0];
        expect(invoiceLine, JSON.stringify(arLines)).toBeDefined();
        expect(paymentLine, JSON.stringify(paymentLines)).toBeDefined();
        if (!invoiceLine || !paymentLine) throw new Error('Expected invoice and payment receivable lines');
        assert200(await button('x_ledger_line', [Number(invoiceLine.id), Number(paymentLine.id)], 'th_acc.reconcile'));
        return { invoiceLine: Number(invoiceLine.id), paymentLine: Number(paymentLine.id), paymentMove };
      };
      const firstAmount = Math.round(amount / 2 * 100) / 100;
      const secondAmount = amount - firstAmount;
      const firstPayment = await pay(firstAmount);
      const firstPair = await receive(firstPayment);
      expect(await read('x_invoice', invoice, ['x_payment_state'])).toMatchObject({ x_payment_state: 'partial' });
      expect(Number((await read('x_invoice', invoice, ['x_residual'])).x_residual)).toBe(secondAmount);
      const secondPayment = await pay(secondAmount);
      const secondPair = await receive(secondPayment);
      expect(await read('x_invoice', invoice, ['x_payment_state'])).toMatchObject({ x_payment_state: 'paid' });
      expect(Number((await read('x_invoice', invoice, ['x_residual'])).x_residual)).toBe(0);
      await ledgerBalanced(invoice);
      for (const pair of [firstPair, secondPair]) assert200(await button('x_ledger_line', [pair.invoiceLine, pair.paymentLine], 'th_acc.unreconcile'));
      expect(await read('x_invoice', invoice, ['x_payment_state'])).toMatchObject({ x_payment_state: 'not_paid' });
      expect(Number((await read('x_invoice', invoice, ['x_residual'])).x_residual)).toBe(amount);
      await moveBalanced(firstPair.paymentMove);
      await moveBalanced(secondPair.paymentMove);
    });

    it('isolates company documents, balances, numbering and visibility for a single-company user', async () => {
      const su = (await app.get(EngineService).tenant(tenant)).env({ uid: 1 });
      const orderA = await newOrder('A', 1000, token.clerkA!);
      const orderB = await newOrder('B', 2000, token.clerkB!);
      const invoiceIds = (await su.model('x_invoice').search([['x_order_id', 'in', [orderA, orderB]]] as never)).ids;
      expect(invoiceIds, `Invoices for orders ${orderA}/${orderB} were not both created`).toHaveLength(2);
      const invoiceCompanies = await su.model('x_invoice').browse([...invoiceIds]).read(['id', 'x_order_id', 'x_company_id']);
      const invoiceA = Number(invoiceCompanies.find((row) => Number(row.x_order_id) === orderA)!.id);
      const invoiceB = Number(invoiceCompanies.find((row) => Number(row.x_order_id) === orderB)!.id);
      assert200(await button('x_invoice', [invoiceA], 'th_acc.invoice_post'));
      assert200(await button('x_invoice', [invoiceB], 'th_acc.invoice_post', token.clerkB!));
      const invA = await read('x_invoice', invoiceA, ['x_company_id', 'x_name', 'x_amount_total']);
      const invB = await read('x_invoice', invoiceB, ['x_company_id', 'x_name', 'x_amount_total'], token.clerkB!);
      expect(invA.x_company_id).toBe(ids.companyA); expect(invB.x_company_id).toBe(ids.companyB);
      expect(invA.x_amount_total).not.toBe(invB.x_amount_total);
      expect(invA.x_name).toMatch(/^INV\/2026\//);
      expect(invB.x_name).toMatch(/^INV\/B\/2026\//);
      await ledgerBalanced(invoiceA); await ledgerBalanced(invoiceB, token.clerkB!);
      const narrow = await call('model/x_invoice/search_read', { domain: [], fields: ['id', 'x_company_id'], context: { companyIds: [ids.companyA] } }, token.clerkA!);
      expect(narrow.status).toBe(200);
      const visible = narrow.body.records as Json[];
      expect(visible.length).toBeGreaterThan(0);
      expect(visible.some((r) => Number(r.id) === invoiceA)).toBe(true);
      expect(visible.some((r) => Number(r.id) === invoiceB)).toBe(false);
      const clerkId = ids.clerkA;
      await su.model('res.users').browse([clerkId]).write({ company_id: ids.companyA, company_ids: [ids.companyA] });
      const hidden = await call('model/x_invoice/read', { ids: [invoiceB], fields: ['id', 'x_name'] }, token.clerkA!);
      expect(hidden.status).toBe(403);
      expect((hidden.body.error as Json).type).toBe('access');
      const payB = await create('x_payment', { ...header('B'), x_amount: 10, x_wht_amount: 0, x_bank_account_id: ids.bankB, x_receivable_id: ids.recvB }, token.clerkB!);
      expect((await read('x_payment', payB, ['x_company_id', 'x_amount'], token.clerkB!)).x_company_id).toBe(ids.companyB);
    });
  });
}
