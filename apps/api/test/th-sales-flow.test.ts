import 'reflect-metadata';
import type { INestApplication } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { ServerActionService, type Env } from '@nexa/engine';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { AppModule } from '../src/app.module';
import { AuthService } from '../src/engine/auth.service';
import { EngineService } from '../src/engine/engine.service';
import { ReportPdfService } from '../src/engine/report-pdf.service';

const TENANT = 'salesflow';
const ADMIN_PASS = 'sales-flow-admin-pass-123';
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
  vi.stubEnv('NEXA_MODULES', 'base,report');
  vi.stubEnv('NEXA_PORTAL_MODELS', 'x_sale_order');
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

  if (process.env.NEXA_TEST_REAL_PDF !== '1') {
    vi.spyOn(app.get(ReportPdfService), 'render').mockResolvedValue(
      new TextEncoder().encode('%PDF-1.7\n%mock\n%%EOF\n'),
    );
  }

  const login = await post('auth/login', { tenant: TENANT, login: 'admin', password: ADMIN_PASS });
  expect(login.status).toBe(200);
  adminToken = login.body.accessToken as string;

  const applyRes = await post('packs/th_sales/apply', { params: { company: companyId } }, adminToken);
  if (applyRes.status !== 200) throw new Error(`apply failed ${applyRes.status}: ${JSON.stringify(applyRes.body)}`);
  expect(applyRes.status).toBe(200);
}, 120_000);

afterAll(async () => {
  await app?.close();
  vi.unstubAllEnvs();
});

describe('th_sales V06-T2 E2E sales flow', () => {
  it('runs quotation -> PDF quote -> portal sign/accept -> SO -> delivery -> invoice', async () => {
    let stage = 'setup:partner';
    try {
    const [partnerId] = (await su.model('res.partner').create({ name: 'Siam Buyer Co.', email: 'buyer@siam.test' })).ids;
    stage = 'setup:uom_tax';
    const [uomId] = (await su.model('x_uom').create({ x_name: 'Unit', x_category: 'unit', x_factor: 1, x_company_id: companyId })).ids;
    const [taxId] = (await su.model('x_tax').create({ x_name: 'VAT 7%', x_amount: 7, x_price_include: false, x_company_id: companyId })).ids;
    stage = 'setup:product';
    const [prodId] = (await su.model('x_product').create({
      x_name: 'Thai Silk Scarf',
      x_sku: 'SILK-01',
      x_uom_id: uomId,
      x_tax_id: taxId,
      x_list_price: 1000,
      x_company_id: companyId,
    })).ids;
    stage = 'setup:user';
    const [salesUserId] = (await su.model('res.users').create({ name: 'Sales Rep', login: 'salesrep@siam.test', company_id: companyId, company_ids: [companyId] })).ids;
    stage = 'setup:order';

    const [orderId] = (await su.model('x_sale_order').create({
      x_name: 'QT-2026-001',
      x_partner_id: partnerId,
      x_user_id: salesUserId,
      x_currency_id: thbId,
      x_company_id: companyId,
      x_line_ids: [{
        op: 'create',
        values: {
          x_product_id: prodId,
          x_name: 'Thai Silk Scarf',
          x_qty: 2,
          x_uom_id: uomId,
          x_tax_id: taxId,
          x_price_unit: 1000,
          x_company_id: companyId,
        },
      }],
    })).ids;

    // 1. Check quotation totals
    stage = '1:quotation';
    const [sentOrder] = await su.model('x_sale_order').browse(orderId).read(['x_state', 'x_amount_total']);
    expect(sentOrder?.x_state).toBe('draft');
    expect(sentOrder?.x_amount_total).toBeCloseTo(2140, 2);

    // 2. PDF quote via ir.actions.report
    stage = '2:pdf';
    const [reportId] = (await su.model('ir.actions.report').create({
      name: 'Quotation PDF',
      model_name: 'x_sale_order',
      body_html: '<h1>Quotation {{ x_name }}</h1><p>Total: {{ x_amount_total }}</p>',
    })).ids;
    const pdfRes = await post('model/ir.actions.report/call/render_html', {
      ids: [reportId],
      args: [[orderId]],
    }, adminToken);
    expect(pdfRes.status).toBe(200);

    // 3. Portal link + sign/accept
    stage = '3:portal';
    const linkRes = await post('portal/links', {
      model: 'x_sale_order',
      recordId: orderId,
      fields: ['x_name', 'x_state', 'x_signed_by'],
      writableFields: ['x_signed_by', 'x_signature'],
      actionKey: 'th_sales.portal_accept',
    }, adminToken);
    expect(linkRes.status).toBe(201);
    const portalToken = linkRes.body.token as string;

    const readRes = await post('portal/read', undefined, portalToken);
    expect(readRes.status).toBe(200);
    expect((readRes.body.values as Record<string, unknown>).x_state).toBe('draft');

    const actRes = await post('portal/act', {
      values: { x_signed_by: 'Somchai K.', x_signature: 'signed-ok' },
    }, portalToken);
    expect(actRes.status).toBe(200);
    expect((actRes.body.values as Record<string, unknown>).x_state).toBe('sale');
    expect((actRes.body.values as Record<string, unknown>).x_signed_by).toBe('Somchai K.');

    // 4. Create & validate delivery
    stage = '4:delivery';
    await new ServerActionService(su).run('th_sales.create_delivery', { model: 'x_sale_order', ids: [orderId] });
    const [soWithDeliv] = await su.model('x_sale_order').browse(orderId).read(['x_delivery_id']);
    const deliveryId = Array.isArray(soWithDeliv?.x_delivery_id) ? soWithDeliv.x_delivery_id[0] as number : soWithDeliv?.x_delivery_id as number;
    expect(deliveryId).toBeGreaterThan(0);

    await new ServerActionService(su).run('th_sales.delivery_validate', { model: 'x_sale_delivery', ids: [deliveryId] });
    const [doneDeliv] = await su.model('x_sale_delivery').browse(deliveryId).read(['x_state']);
    expect(doneDeliv?.x_state).toBe('done');

    // 5. Create & post invoice
    stage = '5:invoice';
    await new ServerActionService(su).run('th_sales.create_invoice', { model: 'x_sale_order', ids: [orderId] });
    const [soWithInv] = await su.model('x_sale_order').browse(orderId).read(['x_invoice_id']);
    const invoiceId = Array.isArray(soWithInv?.x_invoice_id) ? soWithInv.x_invoice_id[0] as number : soWithInv?.x_invoice_id as number;
    expect(invoiceId).toBeGreaterThan(0);

    await new ServerActionService(su).run('th_sales.invoice_post', { model: 'x_sale_invoice', ids: [invoiceId] });
    const [postedInv] = await su.model('x_sale_invoice').browse(invoiceId).read(['x_state', 'x_amount_total']);
    expect(postedInv?.x_state).toBe('posted');
    expect(postedInv?.x_amount_total).toBeCloseTo(2140, 2);
    } catch (err: unknown) {
      const e = err as Record<string, unknown>;
      throw new Error(`Failed at ${stage}: ${e?.message ?? String(err)} | detail=${e?.detail ?? ''} | constraint=${e?.constraint ?? ''}`);
    }
  }, 60_000);
});
