import 'reflect-metadata';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { INestApplication } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { ConfigParameterService, type Env } from '@nexa/engine';
import { TENANT_HEADER, UID_HEADER } from '@nexa/shared';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { AppModule } from '../src/app.module';
import { EngineService } from '../src/engine/engine.service';
import { PacksService, parseStarterPack } from '../src/engine/packs.service';

// B3.1 assumptions pending accountant approval: document date is the tax point, VAT is
// rounded per line in THB, and zero-rated, exempt and out-of-scope are distinct.
export function thVatPostingSuite(pgUrl?: string): void {
  const tenant = 'thvat_posting';
  const model = 'x_invoice';
  let app: INestApplication;
  let base: URL;
  let root: Env;
  let manager: number;
  let company: number;
  let admin: number;
  let thb: number;
  let buyer: number;
  let revenue: number;
  let receivable: number;
  let tax: number;
  let old: number;
  let legacy: Record<string, unknown>;

  async function call(path: string, body: object, uid = admin) {
    const response = await fetch(new URL(`/api/${path}`, base), {
      method: 'POST',
      headers: { 'content-type': 'application/json', [TENANT_HEADER]: tenant, [UID_HEADER]: String(uid) },
      body: JSON.stringify(body),
    });
    return { status: response.status, body: await response.json() };
  }
  const find = async (name: string, domain: Parameters<ReturnType<Env['model']>['search']>[0]) => {
    const [id] = (await root.model(name).search(domain)).ids;
    if (!id) throw new Error(`Missing fixture in ${name} for ${JSON.stringify(domain)}`);
    return id;
  };
  const create = async (name: string, values: Record<string, unknown>) => {
    try {
      return (await root.model(name).create(values)).ids[0]!;
    } catch (error) {
      throw new Error(`Creating ${name} fixture: ${JSON.stringify(values)}`, { cause: error });
    }
  };
  const invoice = (items: Record<string, unknown>[], extra: Record<string, unknown> = {}) =>
    create(model, {
      x_company_id: company, x_currency_id: thb, x_company_currency_id: thb, x_partner_id: buyer,
      x_receivable_id: receivable, x_user_id: admin, x_date: '2026-03-10', ...extra,
      x_item_ids: items.map((values) => ({
        op: 'create', values: { x_account_id: revenue, x_name: 'Service', ...values },
      })),
    });
  const post = (id: number) => call(`model/${model}/button`, { ids: [id], action: 'th_acc.invoice_post' });
  const posted = async (id: number) => {
    const result = await post(id);
    expect(result.status, JSON.stringify(result.body)).toBe(200);
  };
  const read = async (id: number, fields?: string[]) => (await root.model(model).browse(id).read(fields))[0]!;
  const rule = (branch: string, category: string, from: string, until: string, taxId: number | null, owner = company) =>
    create('x_vat_rule', { x_company_id: owner, x_branch: branch, x_category: category, x_date_from: from, x_date_to: until, x_tax_id: taxId });
  const counter = async (id: number) => Number((await root.model('ir.sequence').browse(id).read(['number_next']))[0]!.number_next);
  const journalSequence = (owner: number) => find('ir.sequence', [['code', '=', 'th_acc.journal'], ['company_id', '=', owner]]);
  const journalName = async (id: number) => {
    const moves = await root.model('x_ledger_move').searchRead([['x_invoice_id', '=', id]], ['x_name']);
    expect(moves).toHaveLength(1);
    return moves[0]!.x_name;
  };
  const sequence = (code: string, prefix: string, owner?: number) => create('ir.sequence', {
    name: prefix, code, prefix, padding: 4, implementation: 'no_gap', company_id: owner ?? null,
  });

  beforeAll(async () => {
    vi.stubEnv('NODE_ENV', 'test');
    vi.stubEnv('NEXA_DEV_AUTH', '1');
    vi.stubEnv('NEXA_DB', pgUrl ? 'postgres' : 'pglite');
    vi.stubEnv('NEXA_DATA_DIR', ':memory:');
    if (pgUrl) vi.stubEnv('NEXA_PG_URL', pgUrl);
    vi.stubEnv('NEXA_TENANTS', tenant);
    vi.stubEnv('NEXA_MODULES', 'base,uom,product,account_core');
    app = await NestFactory.create(AppModule, { logger: false, abortOnError: false });
    await app.listen(0, '127.0.0.1');
    base = new URL(await app.getUrl());
    const engine = app.get(EngineService);
    const handle = await engine.tenant(tenant);
    root = handle.env({ uid: 1 });
    thb = await find('res.currency', [['name', '=', 'THB'], ['active', 'in', [true, false]]]);
    await root.model('res.currency').browse(thb).write({ active: true });
    company = await create('res.company', { name: 'VAT upgrade company', currency_id: thb });
    admin = await find('res.users', [['login', '=', 'admin']]);
    await root.model('res.users').browse(admin).write({ company_id: company, company_ids: [{ op: 'link', id: company }] });

    // Use the actual 1.3.0 pack from the revision before B3.1 so this tests schema and data upgrade.
    const source = await readFile(join(__dirname, 'fixtures', 'th-accounting-1.3.0.json'), 'utf8');
    const original = parseStarterPack(source, 'th-accounting-1.3.0.json');
    const companyActor = () => engine.env(tenant, admin, [company]);
    expect(original.version).toBe('1.3.0');
    await app.get(PacksService).apply(handle, companyActor, original, { company });
    const accountant = await find('res.groups', [['code', '=', 'th_acc.accountant']]);
    await root.model('res.users').browse(admin).write({ group_ids: [{ op: 'link', id: accountant }] });
    revenue = await find('x_ledger_account', [['x_company_id', '=', company], ['x_code', '=', '4000']]);
    receivable = await find('x_ledger_account', [['x_company_id', '=', company], ['x_code', '=', '1100']]);
    tax = await find('account.tax', [['name', '=', 'VAT 7%']]);
    await root.model('res.company').browse(company).write({ x_vat: '0105500000002', x_branch: '00000' });
    buyer = await create('res.partner', { name: 'Buyer', x_vat: '0105500000001', x_branch: '00001', x_receivable_id: receivable });
    manager = admin;
    const accountingManager = await find('res.groups', [['code', '=', 'th_acc.acc_manager']]);
    await root.model('res.users').browse(admin).write({ group_ids: [{ op: 'link', id: accountingManager }] });
    old = await invoice([{ x_amount: -40, x_tax_id: tax }, { x_amount: -60, x_tax_id: tax }]);
    await posted(old);
    const oldJournalSequence = await journalSequence(company);
    expect(await journalName(old)).toBe('JV/2026/0001');
    expect(await counter(oldJournalSequence)).toBe(2);
    const fields = ['x_name', 'x_state', 'x_amount_untaxed', 'x_amount_tax', 'x_amount_total'];
    legacy = await read(old, fields);
    const upgrade = await call('packs/th_accounting/apply', { params: { company } });
    expect(upgrade.status, JSON.stringify(upgrade.body)).toBe(200);
    expect(await new ConfigParameterService(root).get('pack.th_accounting.version')).toBe('1.4.0');
    expect(await read(old, fields)).toEqual(legacy);
    expect(await journalSequence(company)).toBe(oldJournalSequence);
    expect(await journalName(old)).toBe('JV/2026/0001');
    expect(await counter(oldJournalSequence)).toBe(2);
  }, 240_000);

  afterAll(async () => { await app?.close(); vi.unstubAllEnvs(); });

  const reverse = async (id: number, vat: number, total: number) => {
    const issued = await call(`model/${model}/button`, { ids: [id], action: 'th_acc.invoice_cancel' }, manager);
    expect(issued.status, JSON.stringify(issued.body)).toBe(200);
    const note = await find(model, [['x_origin_id', '=', id], ['x_is_cancel', '=', true]]);
    const result = await call(`model/${model}/button`, { ids: [note], action: 'th_acc.invoice_post_cancel' }, manager);
    expect(result.status, JSON.stringify(result.body)).toBe(200);
    expect(await read(note)).toMatchObject({ x_amount_tax: vat, x_amount_total: total });
  };

  describe('B3.1 Thai VAT posting and 1.3.0 upgrade', { timeout: 30_000 }, () => {
    it('keeps posted historical values and continues the existing head-office series', async () => {
      expect(legacy).toMatchObject({ x_name: 'INV/2026/0001', x_state: 'posted', x_amount_total: 107 });
      const id = await invoice([{ x_amount: -100, x_tax_id: tax }]);
      await posted(id);
      expect(await read(id)).toMatchObject({ x_name: 'INV/2026/0002', x_posted_branch: '00000', x_seller_tax_id: '0105500000002', x_amount_total: 107 });
      expect(await journalName(id)).toBe('JV/2026/0002');
      expect(await counter(await journalSequence(company))).toBe(3);
    });

    it('uses dated inclusive VAT, rounds per line, and preserves distinct zero categories', async () => {
      const inclusive = await create('account.tax', { name: 'Branch included', amount: 7, price_include: true });
      const zero = await find('account.tax', [['name', '=', 'VAT 0% (export)']]);
      const branch = '01002';
      await rule(branch, 'standard', '2026-01-01', '2026-03-10', tax);
      await rule(branch, 'standard', '2026-03-10', '2026-04-01', inclusive);
      await rule(branch, 'zero', '2026-03-10', '2026-04-01', zero);
      await rule(branch, 'exempt', '2026-03-10', '2026-04-01', null);
      await rule(branch, 'out_of_scope', '2026-03-10', '2026-04-01', null);
      const code = `th_acc.tax_invoice.${branch}`;
      const global = await sequence(code, 'GLOBAL/');
      const id = await invoice([
        { x_amount: -107, x_vat_category: 'standard' },
        { x_amount: -0.06, x_vat_category: 'standard' },
        { x_amount: -0.06, x_vat_category: 'standard' },
        { x_amount: -10, x_vat_category: 'zero' },
        { x_amount: -20, x_vat_category: 'exempt' },
        { x_amount: -30, x_vat_category: 'out_of_scope' },
      ], { x_vat_branch: branch });
      const missing = await post(id);
      expect(missing.status, JSON.stringify(missing.body)).toBe(422);
      expect(JSON.stringify(missing.body)).toContain('No company-specific sequence');
      expect(await counter(global)).toBe(1);
      await sequence(code, 'INV/01002/', company);
      const journalCode = `th_acc.journal.${branch}`;
      const globalJournal = await sequence(journalCode, 'GLOBAL/JV/');
      const missingJournal = await post(id);
      expect(missingJournal.status, JSON.stringify(missingJournal.body)).toBe(422);
      expect(JSON.stringify(missingJournal.body)).toContain(`No company-specific sequence '${journalCode}'`);
      expect(await counter(globalJournal)).toBe(1);
      await sequence(journalCode, `JV/C${company}/B${branch}/`, company);
      await posted(id);
      expect(await journalName(id)).toBe(`JV/C${company}/B${branch}/0001`);
      const fields = ['x_posted_vat_category', 'x_vat_rate', 'x_vat_inclusive', 'x_vat_input', 'x_vat_base', 'x_vat_amount'];
      const lines = () => root.model('x_invoice_item').searchRead([['x_invoice_id', '=', id], ['x_is_base', '=', true]], fields, { order: 'id' });
      const snapshot = await lines();
      expect(snapshot.map((line) => line.x_posted_vat_category)).toEqual(['standard', 'standard', 'standard', 'zero', 'exempt', 'out_of_scope']);
      expect(snapshot[0]).toMatchObject({ x_vat_rate: 7, x_vat_inclusive: true, x_vat_input: -107, x_vat_base: -100, x_vat_amount: -7 });
      expect(await read(id)).toMatchObject({ x_name: 'INV/01002/0001', x_amount_tax: 7, x_amount_total: 167.12 });
      await root.model('account.tax').browse(inclusive).write({ amount: 10 });
      expect(await lines()).toEqual(snapshot);
    });

    it('stops before numbering on gaps and overlaps and cannot use another company or the default tax', async () => {
      const other = await create('res.company', { name: 'Other VAT Company', currency_id: thb });
      await rule('00000', 'standard', '2030-01-01', '2030-02-01', tax, other);
      const seq = await find('ir.sequence', [['code', '=', 'th_acc.tax_invoice'], ['company_id', '=', company]]);
      const before = await counter(seq);
      const gap = await invoice([{ x_amount: -100, x_tax_id: tax }], { x_date: '2030-01-02' });
      const overlap = await invoice([{ x_amount: -100, x_tax_id: tax }]);
      const overlappingRule = await rule('00000', 'standard', '2026-03-10', '2026-03-11', tax);
      try {
        for (const id of [gap, overlap]) {
          const result = await post(id);
          expect(result.status, JSON.stringify(result.body)).toBe(422);
          expect(JSON.stringify(result.body)).toContain('exactly one matching rule');
          expect(await read(id, ['x_name', 'x_state', 'x_posted_branch'])).toMatchObject({ x_name: null, x_state: 'draft', x_posted_branch: null });
        }
      } finally {
        await root.model('x_vat_rule').browse(overlappingRule).unlink();
      }
      expect(await counter(seq)).toBe(before);
    });

    it('issues distinct default numbers for two fresh companies without setting a prefix', async () => {
      const numbers: unknown[] = [];
      const journals: unknown[] = [];
      for (const label of ['Default one', 'Default two']) {
        const target = await create('res.company', { name: label, currency_id: thb });
        await root.model('res.users').browse(admin).write({ company_ids: [{ op: 'link', id: target }], company_id: target });
        try {
          const applied = await call('packs/th_accounting/apply', { params: { company: target } });
          expect(applied.status, JSON.stringify(applied.body)).toBe(200);
          await root.model('res.company').browse(target).write({ x_vat: '0105500000002', x_branch: '00000' });
          const accounts = (code: string) => find('x_ledger_account', [['x_company_id', '=', target], ['x_code', '=', code]]);
          const journal = await journalSequence(target);
          expect(await counter(journal)).toBe(1);
          const id = await invoice([{ x_amount: -100, x_tax_id: tax, x_account_id: await accounts('4000') }],
            { x_company_id: target, x_receivable_id: await accounts('1100'), x_date: '2027-02-01' });
          await posted(id);
          const number = (await read(id)).x_name;
          expect(number).toBe(`INV/2027/0001/C${target}/B00000`);
          numbers.push(number);
          const journalNumber = await journalName(id);
          expect(journalNumber).toBe(`JV/2027/0001/C${target}/B00000`);
          journals.push(journalNumber);
          expect(await counter(journal)).toBe(2);
          const seq = await find('ir.sequence', [['code', '=', 'th_acc.tax_invoice'], ['company_id', '=', target]]);
          expect(await counter(seq)).toBe(2);
        } finally {
          await root.model('res.users').browse(admin).write({ company_id: company });
        }
      }
      expect(new Set(numbers).size).toBe(2);
      expect(new Set(journals).size).toBe(2);
    }, 240_000);

    it('requires THB and a five-digit branch and uses original VAT for credit and debit after 7 becomes 10', async () => {
      const usd = await find('res.currency', [['name', '=', 'USD'], ['active', 'in', [true, false]]]);
      await root.model('res.currency').browse(usd).write({ active: true });
      for (const [values, error] of [[{ x_currency_id: usd }, 'THB'], [{ x_vat_branch: '123' }, 'five digits']] as const) {
        const id = await invoice([{ x_amount: -100, x_tax_id: tax }], values);
        const result = await post(id);
        expect(result.status, JSON.stringify(result.body)).toBe(422);
        expect(JSON.stringify(result.body)).toContain(error);
      }
      const origin = await invoice([{ x_amount: -100, x_tax_id: tax }]);
      await posted(origin);
      const originalNumber = (await read(origin)).x_name;
      const cancellationOrigin = await invoice([{ x_amount: -50, x_tax_id: tax }]);
      await posted(cancellationOrigin);
      await root.model('account.tax').browse(tax).write({ amount: 10 });
      try {
        const current = await invoice([{ x_amount: -100, x_tax_id: tax }]);
        await posted(current);
        expect(await read(current)).toMatchObject({ x_amount_tax: 10 });
        for (const [type, amount, prefix, vat] of [['refund', 20, 'CN/', -1.4], ['debit', -20, 'DN/', 1.4]] as const) {
          const note = await invoice([{ x_amount: amount, x_tax_id: tax }], { x_type: type, x_origin_id: origin, x_reason: 'Price correction' });
          await posted(note);
          expect(await read(note)).toMatchObject({ x_name: expect.stringContaining(prefix), x_original_tax_number: originalNumber, x_amount_tax: vat });
        }
        await reverse(cancellationOrigin, -3.5, -53.5);
      } finally {
        await root.model('account.tax').browse(tax).write({ amount: 7 });
      }
    });
    it('limits credit-note base and VAT to the remaining amounts on the original line', async () => {
      const original = await invoice([
        { x_amount: -100.06, x_vat_category: 'standard' },
        { x_amount: -900, x_vat_category: 'exempt' },
      ]);
      await posted(original);
      const taxable = await find('x_invoice_item', [
        ['x_invoice_id', '=', original], ['x_is_base', '=', true], ['x_posted_vat_category', '=', 'standard'],
      ]);
      const note = (amount: number) => invoice([{ x_amount: amount, x_vat_origin_line_id: taxable }], {
        x_type: 'refund', x_origin_id: original, x_reason: 'Partial refund',
      });
      const rejected = async (id: number) => {
        const result = await post(id);
        expect(result.status, JSON.stringify(result.body)).toBe(422);
        expect(JSON.stringify(result.body)).toContain('ฐานภาษีหรือภาษีใบลดหนี้เกินยอดคงเหลือของบรรทัดต้นฉบับ');
        expect(await read(id, ['x_state', 'x_name'])).toMatchObject({ x_state: 'draft', x_name: null });
      };
      await rejected(await note(500));
      // Per-line rounding matters: 0.08 refunds one satang of VAT. The second note
      // would return 7.01 in total despite staying within the 100.06 baht base.
      const tiny = await note(0.08);
      await posted(tiny);
      expect(await read(tiny, ['x_amount_tax'])).toMatchObject({ x_amount_tax: -0.01 });
      await rejected(await note(99.98));
      const first = await note(60.07);
      await posted(first);
      expect(await read(first, ['x_amount_tax'])).toMatchObject({ x_amount_tax: -4.2 });
      await rejected(await note(41));
      const remainder = await note(39.91);
      await posted(remainder);
      expect(await read(remainder, ['x_amount_untaxed', 'x_amount_tax'])).toMatchObject({
        x_amount_untaxed: -39.91, x_amount_tax: -2.79,
      });
    });

    it('reverses a multi-line 1.3.0 invoice using its posted VAT, and refuses unverified partial corrections', async () => {
      const sourceLine = await find('x_invoice_item', [['x_invoice_id', '=', old], ['x_is_base', '=', true]]);
      await root.model('account.tax').browse(tax).write({ amount: 10 });
      try {
        for (const [type, amount] of [['refund', 20], ['debit', -20]] as const) {
          const note = await invoice([{ x_amount: amount, x_tax_id: tax, x_vat_origin_line_id: sourceLine }],
            { x_type: type, x_origin_id: old, x_reason: 'Legacy price change' });
          const result = await post(note);
          expect(result.status, JSON.stringify(result.body)).toBe(422);
          expect(JSON.stringify(result.body)).toContain('ไม่พบอัตราภาษีรายบรรทัดที่ยืนยันได้');
          expect(await read(note)).toMatchObject({ x_state: 'draft', x_name: null });
        }
        await reverse(old, -7, -107);
      } finally {
        await root.model('account.tax').browse(tax).write({ amount: 7 });
      }
    });
  });
}
