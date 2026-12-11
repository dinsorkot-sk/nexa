import 'reflect-metadata';
import type { INestApplication } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { ConfigParameterService, ServerActionService, type Env } from '@nexa/engine';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { AppModule } from '../src/app.module';
import { AuthService } from '../src/engine/auth.service';
import { EngineService } from '../src/engine/engine.service';
import { PacksService } from '../src/engine/packs.service';
import { ReportPdfService } from '../src/engine/report-pdf.service';

const TENANT = 'salesflow';
const GUARD_TENANT = 'salesguard';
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
  vi.stubEnv('NEXA_TENANTS', `${TENANT},${GUARD_TENANT}`);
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

  for (const dep of ['th_accounting', 'th_product', 'th_inventory']) {
    const depRes = await post(`packs/${dep}/apply`, { params: { company: companyId } }, adminToken);
    if (depRes.status !== 200) throw new Error(`apply ${dep} failed ${depRes.status}: ${JSON.stringify(depRes.body)}`);
    expect(depRes.status).toBe(200);
  }

  const applyRes = await post('packs/th_sales/apply', { params: { company: companyId } }, adminToken);
  if (applyRes.status !== 200) throw new Error(`apply failed ${applyRes.status}: ${JSON.stringify(applyRes.body)}`);
  expect(applyRes.status).toBe(200);
}, 360_000);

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
    const [salesGroupId] = (await su.model('res.groups').search([['code', '=', 'th_sales.user']], { limit: 1 })).ids;
    expect(salesGroupId).toBeGreaterThan(0);
    const [salesUserId] = (await su.model('res.users').create({
      name: 'Sales Rep',
      login: 'salesrep@siam.test',
      company_id: companyId,
      company_ids: [companyId],
      group_ids: [{ op: 'set', ids: [salesGroupId!] }],
    })).ids;
    const salesEnv = (await app.get(EngineService).tenant(TENANT)).env({ uid: salesUserId, companyIds: [companyId] });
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

    // 2. PDF quote via shipped ir.actions.report
    stage = '2:pdf';
    const [reportId] = (await su.model('ir.actions.report').search([
      ['model_name', '=', 'x_sale_order'],
      ['name', '=', 'Quotation / Sales Order'],
    ], { limit: 1 })).ids;
    expect(reportId).toBeGreaterThan(0);
    const pdfRes = await post('model/ir.actions.report/call/render_html', {
      ids: [reportId],
      args: [[orderId]],
    }, adminToken);
    expect(pdfRes.status).toBe(200);

    // 3. Portal link validation + sign/accept (negative & positive)
    stage = '3:portal';
    const badFieldLink = await post('portal/links', {
      model: 'x_sale_order',
      recordId: orderId,
      fields: ['x_name'],
      writableFields: ['x_state'],
    }, adminToken);
    expect(badFieldLink.status).toBe(422);

    const badActionLink = await post('portal/links', {
      model: 'x_sale_order',
      recordId: orderId,
      fields: ['x_name'],
      actionKey: 'th_sales.invoice_post',
    }, adminToken);
    expect(badActionLink.status).toBe(422);

    const linkRes = await post('portal/links', {
      model: 'x_sale_order',
      recordId: orderId,
      fields: ['x_name', 'x_state', 'x_signed_by', 'x_signed_at'],
      writableFields: ['x_signed_by', 'x_signature'],
      actionKey: 'th_sales.portal_accept',
    }, adminToken);
    expect(linkRes.status).toBe(201);
    const portalToken = linkRes.body.token as string;

    const readRes = await post('portal/read', undefined, portalToken);
    expect(readRes.status).toBe(200);
    expect((readRes.body.values as Record<string, unknown>).x_state).toBe('draft');

    // Empty body / missing signature must fail
    const emptyActRes = await post('portal/act', {}, portalToken);
    expect(emptyActRes.status).toBeGreaterThanOrEqual(400);

    const actRes = await post('portal/act', {
      values: { x_signed_by: 'Somchai K.', x_signature: 'signed-ok' },
    }, portalToken);
    if (actRes.status !== 200) throw new Error(`actRes ${actRes.status}: ${JSON.stringify(actRes.body)}`);
    expect(actRes.status).toBe(200);
    expect((actRes.body.values as Record<string, unknown>).x_state).toBe('sale');
    expect((actRes.body.values as Record<string, unknown>).x_signed_by).toBe('Somchai K.');
    expect((actRes.body.values as Record<string, unknown>).x_signed_at).toBeTruthy();

    // Accepting twice must fail
    const secondActRes = await post('portal/act', {
      values: { x_signed_by: 'Somchai K.', x_signature: 'signed-ok' },
    }, portalToken);
    expect(secondActRes.status).toBeGreaterThanOrEqual(400);

    // 4. Create & validate delivery (as non-admin sales user)
    stage = '4:delivery';
    // Confirm auto-creates the delivery + picking (automation_order_confirm_delivery); no manual create.
    const [soWithDeliv] = await salesEnv.model('x_sale_order').browse(orderId).read(['x_delivery_id']);
    const deliveryId = Array.isArray(soWithDeliv?.x_delivery_id) ? soWithDeliv.x_delivery_id[0] as number : soWithDeliv?.x_delivery_id as number;
    expect(deliveryId).toBeGreaterThan(0);

    await expect(salesEnv.model('x_sale_delivery').browse(deliveryId).write({ x_state: 'done' })).rejects.toThrow(/transition/i);
    await new ServerActionService(salesEnv).run('th_sales.delivery_validate', { model: 'x_sale_delivery', ids: [deliveryId] });
    const [doneDeliv] = await salesEnv.model('x_sale_delivery').browse(deliveryId).read(['x_state']);
    expect(doneDeliv?.x_state).toBe('done');

    // 5. Create & post invoice (as non-admin sales user) + lifecycle locks
    stage = '5:invoice';
    await new ServerActionService(salesEnv).run('th_sales.create_invoice', { model: 'x_sale_order', ids: [orderId] });
    const [soWithInv] = await salesEnv.model('x_sale_order').browse(orderId).read(['x_invoice_id']);
    const invoiceId = Array.isArray(soWithInv?.x_invoice_id) ? soWithInv.x_invoice_id[0] as number : soWithInv?.x_invoice_id as number;
    expect(invoiceId).toBeGreaterThan(0);

    // Editing qty on a draft invoice line must recompute line & header totals
    const [draftInvLineId] = (await salesEnv.model('x_sale_invoice_line').search([['x_invoice_id', '=', invoiceId]])).ids;
    expect(draftInvLineId).toBeGreaterThan(0);
    await salesEnv.model('x_sale_invoice_line').browse(draftInvLineId!).write({ x_qty: 3 });
    const [updatedLine] = await salesEnv.model('x_sale_invoice_line').browse(draftInvLineId!).read(['x_subtotal', 'x_tax_amount', 'x_total']);
    expect(updatedLine?.x_subtotal).toBeCloseTo(3000, 2);
    expect(updatedLine?.x_tax_amount).toBeCloseTo(210, 2);
    expect(updatedLine?.x_total).toBeCloseTo(3210, 2);
    const [updatedInv] = await salesEnv.model('x_sale_invoice').browse(invoiceId).read(['x_amount_total']);
    expect(updatedInv?.x_amount_total).toBeCloseTo(3210, 2);

    await expect(salesEnv.model('x_sale_invoice').browse(invoiceId).write({ x_state: 'posted' })).rejects.toThrow(/transition/i);
    await new ServerActionService(salesEnv).run('th_sales.invoice_post', { model: 'x_sale_invoice', ids: [invoiceId] });
    const [postedInv] = await salesEnv.model('x_sale_invoice').browse(invoiceId).read(['x_state', 'x_amount_total']);
    expect(postedInv?.x_state).toBe('posted');
    expect(postedInv?.x_amount_total).toBeCloseTo(3210, 2);

    // Posted invoice and its lines must be frozen
    await expect(salesEnv.model('x_sale_invoice').browse(invoiceId).write({ x_name: 'TAMPERED' })).rejects.toThrow(/lock|read-only|frozen/i);
    const [invLineId] = (await salesEnv.model('x_sale_invoice_line').search([['x_invoice_id', '=', invoiceId]])).ids;
    await expect(salesEnv.model('x_sale_invoice_line').browse(invLineId!).write({ x_qty: 99 })).rejects.toThrow(/lock|frozen|read-only/i);
    } catch (err: unknown) {
      const e = err as Record<string, unknown>;
      throw new Error(`Failed at ${stage}: ${e?.message ?? String(err)} | detail=${e?.detail ?? ''} | constraint=${e?.constraint ?? ''}`);
    }
  }, 240_000);

  it('rejects th_sales until th_product, th_accounting, th_inventory are applied, and rejects an install older than freshFrom 1.5.0 (1.3.0)', async () => {
    const engine = app.get(EngineService);
    const packs = app.get(PacksService);
    const guardHandle = await engine.tenant(GUARD_TENANT);
    const guardEnv = guardHandle.env({ uid: 1 });
    const [guardCompanyId] = (await guardEnv.model('res.company').search([], { limit: 1 })).ids;
    if (thbId) await guardEnv.model('res.company').browse(guardCompanyId!).write({ currency_id: thbId });

    const salesPack = await packs.load('th_sales');
    await expect(
      packs.apply(guardHandle, async () => guardHandle.env({ uid: 1 }), salesPack, { company: guardCompanyId! }),
    ).rejects.toThrow(/requires th_product >= 1\.1\.0, th_accounting >= 1\.1\.0, th_inventory >= 2\.1\.0; apply th_product, th_accounting, th_inventory first/i);

    const productPack = await packs.load('th_product');
    await packs.apply(guardHandle, async () => guardHandle.env({ uid: 1 }), productPack, { company: guardCompanyId! });

    await expect(
      packs.apply(guardHandle, async () => guardHandle.env({ uid: 1 }), salesPack, { company: guardCompanyId! }),
    ).rejects.toThrow(/requires th_accounting >= 1\.1\.0, th_inventory >= 2\.1\.0; apply th_accounting, th_inventory first/i);

    const accountingPack = await packs.load('th_accounting');
    await packs.apply(guardHandle, async () => guardHandle.env({ uid: 1 }), accountingPack, { company: guardCompanyId! });
    await expect(
      packs.apply(guardHandle, async () => guardHandle.env({ uid: 1 }), salesPack, { company: guardCompanyId! }),
    ).rejects.toThrow(/requires th_inventory >= 2\.1\.0; apply th_inventory first/i);

    const inventoryPack = await packs.load('th_inventory');
    await packs.apply(guardHandle, async () => guardHandle.env({ uid: 1 }), inventoryPack, { company: guardCompanyId! });

    await new ConfigParameterService(guardEnv).set('pack.th_sales.version', '1.3.0');
    await expect(
      packs.apply(guardHandle, async () => guardHandle.env({ uid: 1 }), salesPack, { company: guardCompanyId! }),
    ).rejects.toThrow(/cannot be applied over an older install \(1\.3\.0\)/i);
  }, 240_000);
});
