import 'reflect-metadata';
import type { INestApplication } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { ServerActionService, type Env } from '@nexa/engine';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { AppModule } from '../src/app.module';
import { AuthService } from '../src/engine/auth.service';
import { EngineService } from '../src/engine/engine.service';

const TENANT = 'purchaseflow';
const ADMIN_PASS = 'purchase-flow-admin-pass-123';
let app: INestApplication;
let base: URL;
let su: Env;
let companyId: number;
let thbId: number;
let adminToken: string;

async function post(path: string, body?: unknown, token?: string) {
  const response = await fetch(new URL(`/api/${path}`, base), {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  return { status: response.status, body: text ? (JSON.parse(text) as Record<string, unknown>) : {} };
}

beforeAll(async () => {
  vi.stubEnv('NODE_ENV', 'production');
  vi.stubEnv('NEXA_DATA_DIR', ':memory:');
  vi.stubEnv('NEXA_TENANTS', TENANT);
  vi.stubEnv('NEXA_MODULES', 'base');
  app = await NestFactory.create(AppModule, { logger: false, abortOnError: false });
  await app.listen(0, '127.0.0.1');
  base = new URL(await app.getUrl());

  const engine = app.get(EngineService);
  const auth = app.get(AuthService);
  su = (await engine.tenant(TENANT)).env({ uid: 1 });
  [companyId] = (await su.model('res.company').search([], { limit: 1 })).ids;
  [thbId] = (await su.model('res.currency').search([['name', '=', 'THB']], { limit: 1 })).ids;
  if (thbId) await su.model('res.company').browse(companyId).write({ currency_id: thbId });
  await auth.provisionPassword(TENANT, 'admin', ADMIN_PASS);

  const login = await post('auth/login', { tenant: TENANT, login: 'admin', password: ADMIN_PASS });
  expect(login.status).toBe(200);
  adminToken = login.body.accessToken as string;

  const applyRes = await post('packs/th_purchasing/apply', { params: { company: companyId } }, adminToken);
  if (applyRes.status !== 200) throw new Error(`apply failed ${applyRes.status}: ${JSON.stringify(applyRes.body)}`);
  expect(applyRes.status).toBe(200);
}, 120_000);

afterAll(async () => {
  await app?.close();
  vi.unstubAllEnvs();
});

describe('th_purchasing V06-T3 E2E purchase flow', () => {
  it('runs RFQ -> PO -> receipt -> bill with 3-way match enforcement', async () => {
    const [vendorId] = (await su.model('res.partner').create({ name: 'Lanna Supply Co.', email: 'vendor@lanna.test' })).ids;
    const [buyerId] = (await su.model('res.users').create({
      name: 'Buyer One',
      login: 'buyer@lanna.test',
      company_id: companyId,
      company_ids: [companyId],
    })).ids;

    const [poId] = (await su.model('x_purchase_order').create({
      x_name: 'PO-2026-001',
      x_partner_id: vendorId,
      x_user_id: buyerId,
      x_currency_id: thbId,
      x_company_id: companyId,
      x_line_ids: [{
        op: 'create',
        values: {
          x_name: 'Packaging Boxes',
          x_product_sku: 'BOX-100',
          x_qty: 10,
          x_price_unit: 500,
          x_tax_rate: 7,
          x_company_id: companyId,
        },
      }],
    })).ids;

    // 1. RFQ -> Sent -> Confirmed PO
    const [draftPo] = await su.model('x_purchase_order').browse(poId).read(['x_state', 'x_amount_untaxed', 'x_amount_tax', 'x_amount_total']);
    expect(draftPo?.x_state).toBe('draft');
    expect(draftPo?.x_amount_untaxed).toBeCloseTo(5000, 2);
    expect(draftPo?.x_amount_tax).toBeCloseTo(350, 2);
    expect(draftPo?.x_amount_total).toBeCloseTo(5350, 2);

    const actions = new ServerActionService(su);
    await actions.run('th_purchasing.po_send', { model: 'x_purchase_order', ids: [poId] });
    const [sentPo] = await su.model('x_purchase_order').browse(poId).read(['x_state']);
    expect(sentPo?.x_state).toBe('sent');

    await actions.run('th_purchasing.po_confirm', { model: 'x_purchase_order', ids: [poId] });
    const [confirmedPo] = await su.model('x_purchase_order').browse(poId).read(['x_state']);
    expect(confirmedPo?.x_state).toBe('purchase');

    // 2. Create Receipt (draft) & verify bill cannot post before receipt is validated
    await actions.run('th_purchasing.create_receipt', { model: 'x_purchase_order', ids: [poId] });
    const [poWithRec] = await su.model('x_purchase_order').browse(poId).read(['x_receipt_id']);
    const receiptId = Array.isArray(poWithRec?.x_receipt_id) ? poWithRec.x_receipt_id[0] as number : poWithRec?.x_receipt_id as number;
    expect(receiptId).toBeGreaterThan(0);

    await actions.run('th_purchasing.create_bill', { model: 'x_purchase_order', ids: [poId] });
    const [poWithBill] = await su.model('x_purchase_order').browse(poId).read(['x_bill_id']);
    const billId = Array.isArray(poWithBill?.x_bill_id) ? poWithBill.x_bill_id[0] as number : poWithBill?.x_bill_id as number;
    expect(billId).toBeGreaterThan(0);

    await expect(actions.run('th_purchasing.bill_post', { model: 'x_purchase_bill', ids: [billId] })).rejects.toThrow(/validated/i);

    // 3. Validate Receipt
    await actions.run('th_purchasing.receipt_validate', { model: 'x_purchase_receipt', ids: [receiptId] });
    const [doneRec] = await su.model('x_purchase_receipt').browse(receiptId).read(['x_state']);
    expect(doneRec?.x_state).toBe('done');

    // 4. 3-way match discrepancy check (over-billed qty)
    const [billLineId] = (await su.model('x_purchase_bill_line').search([['x_bill_id', '=', billId]])).ids;
    expect(billLineId).toBeGreaterThan(0);
    await su.model('x_purchase_bill_line').browse(billLineId!).write({ x_qty: 12 });

    await actions.run('th_purchasing.bill_check_match', { model: 'x_purchase_bill', ids: [billId] });
    const [mismatchBill] = await su.model('x_purchase_bill').browse(billId).read(['x_match_status', 'x_match_note']);
    expect(mismatchBill?.x_match_status).toBe('mismatch');
    expect(String(mismatchBill?.x_match_note ?? '')).toMatch(/qty/i);

    await expect(actions.run('th_purchasing.bill_post', { model: 'x_purchase_bill', ids: [billId] })).rejects.toThrow(/3-way match/i);

    // 5. Fix qty to match receipt/PO and post bill
    await su.model('x_purchase_bill_line').browse(billLineId!).write({ x_qty: 10 });
    await actions.run('th_purchasing.bill_post', { model: 'x_purchase_bill', ids: [billId] });
    const [postedBill] = await su.model('x_purchase_bill').browse(billId).read(['x_state', 'x_match_status', 'x_amount_total']);
    expect(postedBill?.x_state).toBe('posted');
    expect(postedBill?.x_match_status).toBe('matched');
    expect(postedBill?.x_amount_total).toBeCloseTo(5350, 2);
  }, 60_000);
});
