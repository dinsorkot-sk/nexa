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
  // POs use the company currency (GL is posted in it without conversion)
  const [compRow] = await su.model('res.company').browse(companyId).read(['currency_id']);
  const compCur = compRow?.currency_id;
  thbId = Number(Array.isArray(compCur) ? compCur[0] : compCur);
  await auth.provisionPassword(TENANT, 'admin', ADMIN_PASS);

  const login = await post('auth/login', { tenant: TENANT, login: 'admin', password: ADMIN_PASS });
  expect(login.status).toBe(200);
  adminToken = login.body.accessToken as string;

  // th_purchasing requires th_inventory >= 2.1.0 and th_accounting >= 1.1.0 (plus th_product)
  for (const pack of ['th_accounting', 'th_product', 'th_inventory', 'th_purchasing']) {
    const applyRes = await post(`packs/${pack}/apply`, { params: { company: companyId } }, adminToken);
    if (applyRes.status !== 200) throw new Error(`apply ${pack} failed ${applyRes.status}: ${JSON.stringify(applyRes.body)}`);
    expect(applyRes.status).toBe(200);
  }
}, 360_000);

afterAll(async () => {
  await app?.close();
  vi.unstubAllEnvs();
});

describe('th_purchasing V06-T3 E2E purchase flow', () => {
  it('runs RFQ -> PO -> receipt -> bill with 3-way match enforcement', async () => {
    const [vendorId] = (await su.model('res.partner').create({ name: 'Lanna Supply Co.', email: 'vendor@lanna.test' })).ids;
    const [purchGroupId] = (await su.model('res.groups').search([['code', '=', 'th_purchasing.user']], { limit: 1 })).ids;
    const [buyerId] = (await su.model('res.users').create({
      name: 'Buyer One',
      login: 'buyer@lanna.test',
      company_id: companyId,
      company_ids: [companyId],
      group_ids: purchGroupId ? [{ op: 'set', ids: [purchGroupId] }] : undefined,
    })).ids;
    const buyerEnv = (await app.get(EngineService).tenant(TENANT)).env({ uid: buyerId, companyIds: [companyId] });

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

    const actions = new ServerActionService(buyerEnv);
    await actions.run('th_purchasing.po_send', { model: 'x_purchase_order', ids: [poId] });
    const [sentPo] = await buyerEnv.model('x_purchase_order').browse(poId).read(['x_state']);
    expect(sentPo?.x_state).toBe('sent');

    await actions.run('th_purchasing.po_confirm', { model: 'x_purchase_order', ids: [poId] });
    const [confirmedPo] = await buyerEnv.model('x_purchase_order').browse(poId).read(['x_state']);
    expect(confirmedPo?.x_state).toBe('purchase');

    // 2. Receipt (draft) is created automatically on PO confirm; verify bill cannot post before receipt is validated
    const [poWithRec] = await buyerEnv.model('x_purchase_order').browse(poId).read(['x_receipt_id']);
    const receiptId = Array.isArray(poWithRec?.x_receipt_id) ? poWithRec.x_receipt_id[0] as number : poWithRec?.x_receipt_id as number;
    expect(receiptId).toBeGreaterThan(0);

    // Direct x_state write on receipt must be rejected
    await expect(buyerEnv.model('x_purchase_receipt').browse(receiptId).write({ x_state: 'done' })).rejects.toThrow(/transition/i);

    await actions.run('th_purchasing.create_bill', { model: 'x_purchase_order', ids: [poId] });
    const [poWithBill] = await buyerEnv.model('x_purchase_order').browse(poId).read(['x_bill_id']);
    const billId = Array.isArray(poWithBill?.x_bill_id) ? poWithBill.x_bill_id[0] as number : poWithBill?.x_bill_id as number;
    expect(billId).toBeGreaterThan(0);

    // Direct x_state write on bill must be rejected
    await expect(buyerEnv.model('x_purchase_bill').browse(billId).write({ x_state: 'posted' })).rejects.toThrow(/transition/i);

    await expect(actions.run('th_purchasing.bill_post', { model: 'x_purchase_bill', ids: [billId] })).rejects.toThrow(/validated/i);

    // 3. Over-receipt must be rejected, then validate with ordered qty
    const [recLineId] = (await buyerEnv.model('x_purchase_receipt_line').search([['x_receipt_id', '=', receiptId]])).ids;
    await buyerEnv.model('x_purchase_receipt_line').browse(recLineId!).write({ x_qty_received: 15 });
    await expect(actions.run('th_purchasing.receipt_validate', { model: 'x_purchase_receipt', ids: [receiptId] })).rejects.toThrow(/over-receipt/i);
    await buyerEnv.model('x_purchase_receipt_line').browse(recLineId!).write({ x_qty_received: 10 });

    await actions.run('th_purchasing.receipt_validate', { model: 'x_purchase_receipt', ids: [receiptId] });
    const [doneRec] = await buyerEnv.model('x_purchase_receipt').browse(receiptId).read(['x_state']);
    expect(doneRec?.x_state).toBe('done');
    await expect(buyerEnv.model('x_purchase_receipt_line').browse(recLineId!).write({ x_qty_received: 99 })).rejects.toThrow(/lock|frozen|read-only/i);

    // 4. 3-way match discrepancy checks: qty, price, and VAT rate
    const [billLineId] = (await buyerEnv.model('x_purchase_bill_line').search([['x_bill_id', '=', billId]])).ids;
    expect(billLineId).toBeGreaterThan(0);

    // 4a. Over-billed qty
    await buyerEnv.model('x_purchase_bill_line').browse(billLineId!).write({ x_qty: 12 });
    await actions.run('th_purchasing.bill_check_match', { model: 'x_purchase_bill', ids: [billId] });
    const [qtyMismatch] = await buyerEnv.model('x_purchase_bill').browse(billId).read(['x_match_status', 'x_match_note']);
    expect(qtyMismatch?.x_match_status).toBe('mismatch');
    expect(String(qtyMismatch?.x_match_note ?? '')).toMatch(/qty/i);
    await expect(actions.run('th_purchasing.bill_post', { model: 'x_purchase_bill', ids: [billId] })).rejects.toThrow(/3-way match/i);

    // 4b. Price mismatch
    await buyerEnv.model('x_purchase_bill_line').browse(billLineId!).write({ x_qty: 10, x_price_unit: 550 });
    await actions.run('th_purchasing.bill_check_match', { model: 'x_purchase_bill', ids: [billId] });
    const [priceMismatch] = await buyerEnv.model('x_purchase_bill').browse(billId).read(['x_match_status', 'x_match_note']);
    expect(priceMismatch?.x_match_status).toBe('mismatch');
    expect(String(priceMismatch?.x_match_note ?? '')).toMatch(/price/i);
    await expect(actions.run('th_purchasing.bill_post', { model: 'x_purchase_bill', ids: [billId] })).rejects.toThrow(/3-way match/i);

    // 4c. VAT rate mismatch
    await buyerEnv.model('x_purchase_bill_line').browse(billLineId!).write({ x_price_unit: 500, x_tax_rate: 10 });
    await actions.run('th_purchasing.bill_check_match', { model: 'x_purchase_bill', ids: [billId] });
    const [vatMismatch] = await buyerEnv.model('x_purchase_bill').browse(billId).read(['x_match_status', 'x_match_note']);
    expect(vatMismatch?.x_match_status).toBe('mismatch');
    expect(String(vatMismatch?.x_match_note ?? '')).toMatch(/vat/i);
    await expect(actions.run('th_purchasing.bill_post', { model: 'x_purchase_bill', ids: [billId] })).rejects.toThrow(/3-way match/i);

    // 5. Fix VAT rate to match PO/receipt, post bill, and verify posted freeze
    await buyerEnv.model('x_purchase_bill_line').browse(billLineId!).write({ x_tax_rate: 7 });
    await actions.run('th_purchasing.bill_post', { model: 'x_purchase_bill', ids: [billId] });
    const [postedBill] = await buyerEnv.model('x_purchase_bill').browse(billId).read(['x_state', 'x_match_status', 'x_amount_total']);
    expect(postedBill?.x_state).toBe('posted');
    expect(postedBill?.x_match_status).toBe('matched');
    expect(postedBill?.x_amount_total).toBeCloseTo(5350, 2);

    await expect(buyerEnv.model('x_purchase_bill').browse(billId).write({ x_name: 'TAMPERED' })).rejects.toThrow(/lock|frozen|read-only/i);
    await expect(buyerEnv.model('x_purchase_bill_line').browse(billLineId!).write({ x_qty: 99 })).rejects.toThrow(/lock|frozen|read-only/i);
    await expect(buyerEnv.model('x_purchase_bill_line').browse(billLineId!).unlink()).rejects.toThrow(/lock|frozen|read-only/i);
  }, 60_000);
});
