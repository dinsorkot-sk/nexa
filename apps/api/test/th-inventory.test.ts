import 'reflect-metadata';
import type { INestApplication } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { AppModule } from '../src/app.module';
import { AuthService } from '../src/engine/auth.service';
import { EngineService } from '../src/engine/engine.service';

type Json = Record<string, unknown>;
interface Res {
  status: number;
  body: Json;
}

describe('Thai inventory starter pack over HTTP (PGlite)', { timeout: 60_000 }, () => {
  const TENANT = 'thinv';
  const PASSWORDS = {
    admin: 'thinv-admin-password-unique',
    manager: 'thinv-manager-password-unique',
    operator: 'thinv-operator-password-unique',
    outsider: 'thinv-outsider-password-unique',
  };

  let app: INestApplication;
  let base: URL;
  const tokens: Record<string, string> = {};
  const ids: Record<string, number> = {};

  async function call(method: 'GET' | 'POST', path: string, body: unknown, token: string): Promise<Res> {
    const response = await fetch(new URL(`/api/${path}`, base), {
      method,
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${token}`,
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await response.text();
    return { status: response.status, body: (text ? JSON.parse(text) : {}) as Json };
  }

  const post = (path: string, body: unknown, token = tokens.admin!) => call('POST', path, body, token);
  const ok = async (path: string, body: unknown, token = tokens.admin!) => {
    const res = await post(path, body, token);
    if (res.status !== 200) throw new Error(`${path}: HTTP ${res.status} ${JSON.stringify(res.body).slice(0, 600)}`);
    return res.body;
  };
  const create = async (model: string, values: Json, token = tokens.admin!) =>
    ((await ok(`model/${model}/create`, { values }, token)).ids as number[])[0]!;
  const searchRead = async (model: string, domain: unknown[], fields: string[], token = tokens.operator!) =>
    (await ok(`model/${model}/search_read`, { domain, fields, order: 'id' }, token)).records as Json[];
  const one = async (model: string, domain: unknown[], token = tokens.admin!) =>
    (await searchRead(model, domain, ['id'], token))[0]!.id as number;
  const read = async (model: string, id: number, fields: string[], token = tokens.operator!) =>
    ((await ok(`model/${model}/read`, { ids: [id], fields }, token)).records as Json[])[0]!;
  const button = (model: string, recordIds: number[], action: string, token = tokens.operator!) =>
    post(`model/${model}/button`, { ids: recordIds, action }, token);

  beforeAll(async () => {
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('NEXA_DB', 'pglite');
    vi.stubEnv('NEXA_DATA_DIR', ':memory:');
    vi.stubEnv('NEXA_TENANTS', TENANT);
    vi.stubEnv('NEXA_MODULES', 'base,uom,product');
    app = await NestFactory.create(AppModule, { logger: false, abortOnError: false });
    await app.listen(0, '127.0.0.1');
    base = new URL(await app.getUrl());

    const su = (await app.get(EngineService).tenant(TENANT)).env({ uid: 1 });
    const [mainCompany] = (await su.model('res.company').search([], { limit: 1, order: 'id' })).ids;
    const [groupUser] = (await su.model('res.groups').search([['code', '=', 'base.group_user']])).ids;
    ids.company = mainCompany!;

    await su.model('res.users').create({ name: 'WH Manager', login: 'manager', company_id: mainCompany, company_ids: [mainCompany], group_ids: [groupUser] });
    await su.model('res.users').create({ name: 'WH Operator', login: 'operator', company_id: mainCompany, company_ids: [mainCompany], group_ids: [groupUser] });
    await su.model('res.users').create({ name: 'Plain User', login: 'outsider', company_id: mainCompany, company_ids: [mainCompany], group_ids: [groupUser] });

    const auth = app.get(AuthService);
    for (const [login, password] of Object.entries(PASSWORDS)) {
      await auth.provisionPassword(TENANT, login, password);
      const res = await fetch(new URL('/api/auth/login', base), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ tenant: TENANT, login, password }),
      });
      tokens[login] = ((await res.json()) as Json).accessToken as string;
    }
  }, 60_000);

  afterAll(async () => {
    await app?.close();
    vi.unstubAllEnvs();
  });

  it('applies th_inventory pack idempotently and assigns roles', async () => {
    const listed = await call('GET', 'packs', undefined, tokens.admin!);
    expect(listed.status).toBe(200);
    expect((listed.body.packs as Json[]).find((p) => p.name === 'th_inventory')).toMatchObject({
      name: 'th_inventory',
      params: { company: { model: 'res.company' } },
    });

    // Non-admin cannot apply pack
    expect((await post('packs/th_inventory/apply', { params: { company: ids.company } }, tokens.outsider!)).status).toBe(403);

    const first = await ok('packs/th_inventory/apply', { params: { company: ids.company } });
    expect(first).toMatchObject({ pack: 'th_inventory', created: { models: 5 } });

    const second = await ok('packs/th_inventory/apply', { params: { company: ids.company } });
    expect(second).toMatchObject({ created: { models: 0, fields: 0, records: 0 } });

    const mgrRole = await one('res.groups', [['code', '=', 'th_inv.warehouse_manager']]);
    const usrRole = await one('res.groups', [['code', '=', 'th_inv.warehouse_user']]);
    const mgrUid = await one('res.users', [['login', '=', 'manager']]);
    const opUid = await one('res.users', [['login', '=', 'operator']]);
    await ok('model/res.users/write', { ids: [mgrUid], values: { group_ids: [{ op: 'link', id: mgrRole }] } });
    await ok('model/res.users/write', { ids: [opUid], values: { group_ids: [{ op: 'link', id: usrRole }] } });
  });

  it('enforces role permissions and runs full receipt -> delivery -> insufficient stock rollback -> immutability flow', async () => {
    // Unauthorized user (plain base.group_user) gets 403 on inventory models
    expect((await post('model/x_warehouse/search_read', { domain: [], fields: ['x_name'] }, tokens.outsider!)).status).toBe(403);
    expect((await post('model/x_stock_picking/search_read', { domain: [], fields: ['x_name'] }, tokens.outsider!)).status).toBe(403);
    expect((await post('model/x_stock_quant/search_read', { domain: [], fields: ['x_quantity'] }, tokens.outsider!)).status).toBe(403);

    // Warehouse user cannot create warehouses or locations (manager only)
    expect(
      (await post('model/x_warehouse/create', { values: { x_name: 'Nope', x_code: 'NO', x_company_id: ids.company } }, tokens.operator!)).status,
    ).toBe(403);

    // Warehouse manager creates warehouse & locations
    ids.wh = await create('x_warehouse', { x_name: 'Bangkok Main', x_code: 'BKK01', x_company_id: ids.company, x_branch: '00000' }, tokens.manager!);
    ids.locSupplier = await create('x_stock_location', { x_name: 'Vendors', x_company_id: ids.company, x_usage: 'supplier' }, tokens.manager!);
    ids.locStock = await create('x_stock_location', { x_name: 'BKK01/Stock', x_company_id: ids.company, x_warehouse_id: ids.wh, x_usage: 'internal' }, tokens.manager!);
    ids.locCustomer = await create('x_stock_location', { x_name: 'Customers', x_company_id: ids.company, x_usage: 'customer' }, tokens.manager!);

    // Create UoM & product (reusing uom.uom and product.product)
    const uomCatId = await create('uom.category', { name: 'Units' }, tokens.admin!);
    const unitId = await create('uom.uom', { name: 'Unit', category_id: uomCatId, factor: 1, rounding: 0.01 }, tokens.admin!);
    const companyRec = await read('res.company', ids.company, ['currency_id'], tokens.admin!);
    const tmplId = await create('product.template', {
      name: 'Thai Jasmine Rice 5kg',
      uom_id: unitId,
      currency_id: companyRec.currency_id,
      list_price: 250,
    }, tokens.admin!);
    ids.product = await create('product.product', {
      name: 'Thai Jasmine Rice 5kg',
      product_tmpl_id: tmplId,
      default_code: 'RICE-5KG',
    }, tokens.admin!);

    const today = '2026-03-15';
    const year = '2026';

    // 1. Receive 10 units -> quant becomes 10
    const receipt = await create('x_stock_picking', {
      x_company_id: ids.company,
      x_warehouse_id: ids.wh,
      x_picking_type: 'receipt',
      x_date: today,
      x_move_ids: [
        {
          op: 'create',
          values: {
            x_company_id: ids.company,
            x_product_id: ids.product,
            x_uom_id: unitId,
            x_src_id: ids.locSupplier,
            x_dest_id: ids.locStock,
            x_qty: 10,
          },
        },
      ],
    }, tokens.operator!);

    const confirmReceipt = await button('x_stock_picking', [receipt], 'th_inv.picking_confirm');
    expect(confirmReceipt.status, JSON.stringify(confirmReceipt.body)).toBe(200);
    const validateReceipt = await button('x_stock_picking', [receipt], 'th_inv.picking_validate');
    expect(validateReceipt.status, JSON.stringify(validateReceipt.body)).toBe(200);

    const receiptRec = await read('x_stock_picking', receipt, ['x_name', 'x_state']);
    expect(receiptRec).toMatchObject({ x_name: `WH/IN/${year}/0001`, x_state: 'done' });

    const quantsAfterReceipt = await searchRead(
      'x_stock_quant',
      [['x_product_id', '=', ids.product], ['x_location_id', '=', ids.locStock]],
      ['x_quantity', 'x_company_id'],
    );
    expect(quantsAfterReceipt).toHaveLength(1);
    expect(quantsAfterReceipt[0]).toMatchObject({ x_quantity: 10, x_company_id: ids.company });

    // 2. Deliver 4 units -> quant becomes 6
    const delivery = await create('x_stock_picking', {
      x_company_id: ids.company,
      x_warehouse_id: ids.wh,
      x_picking_type: 'delivery',
      x_date: today,
      x_move_ids: [
        {
          op: 'create',
          values: {
            x_company_id: ids.company,
            x_product_id: ids.product,
            x_uom_id: unitId,
            x_src_id: ids.locStock,
            x_dest_id: ids.locCustomer,
            x_qty: 4,
          },
        },
      ],
    }, tokens.operator!);

    expect((await button('x_stock_picking', [delivery], 'th_inv.picking_confirm')).status).toBe(200);
    expect((await button('x_stock_picking', [delivery], 'th_inv.picking_validate')).status).toBe(200);

    const deliveryRec = await read('x_stock_picking', delivery, ['x_name', 'x_state']);
    expect(deliveryRec).toMatchObject({ x_name: `WH/${year}/0001`, x_state: 'done' });

    const quantsAfterDelivery = await searchRead(
      'x_stock_quant',
      [['x_product_id', '=', ids.product], ['x_location_id', '=', ids.locStock]],
      ['x_quantity'],
    );
    expect(quantsAfterDelivery[0]).toMatchObject({ x_quantity: 6 });

    // 3. Attempt to deliver 10 more units (exceeding on-hand 6) -> refused (422) and rolled back
    const overDelivery = await create('x_stock_picking', {
      x_company_id: ids.company,
      x_warehouse_id: ids.wh,
      x_picking_type: 'delivery',
      x_date: today,
      x_move_ids: [
        {
          op: 'create',
          values: {
            x_company_id: ids.company,
            x_product_id: ids.product,
            x_uom_id: unitId,
            x_src_id: ids.locStock,
            x_dest_id: ids.locCustomer,
            x_qty: 10,
          },
        },
      ],
    }, tokens.operator!);

    expect((await button('x_stock_picking', [overDelivery], 'th_inv.picking_confirm')).status).toBe(200);
    const failedValidate = await button('x_stock_picking', [overDelivery], 'th_inv.picking_validate');
    expect(failedValidate.status).toBe(422);
    expect(JSON.stringify(failedValidate.body)).toMatch(/Insufficient stock|Negative stock/i);

    // Rolled back: state remains confirmed, quant remains 6
    expect(await read('x_stock_picking', overDelivery, ['x_state'])).toMatchObject({ x_state: 'confirmed' });
    const quantsAfterFail = await searchRead(
      'x_stock_quant',
      [['x_product_id', '=', ids.product], ['x_location_id', '=', ids.locStock]],
      ['x_quantity'],
    );
    expect(quantsAfterFail[0]).toMatchObject({ x_quantity: 6 });

    // 4. Done picking and its done move are immutable
    const editDonePicking = await post('model/x_stock_picking/write', { ids: [delivery], values: { x_origin: 'TAMPER' } }, tokens.operator!);
    expect(editDonePicking.status).toBeGreaterThanOrEqual(400);
    expect(editDonePicking.status).toBeLessThan(500);

    const unlinkDonePicking = await post('model/x_stock_picking/unlink', { ids: [delivery] }, tokens.manager!);
    expect(unlinkDonePicking.status).toBeGreaterThanOrEqual(400);
    expect(unlinkDonePicking.status).toBeLessThan(500);

    const doneMoves = await searchRead('x_stock_move', [['x_picking_id', '=', delivery]], ['id', 'x_state']);
    expect(doneMoves[0]).toMatchObject({ x_state: 'done' });
    const editDoneMove = await post('model/x_stock_move/write', { ids: [doneMoves[0]!.id], values: { x_qty: 99 } }, tokens.manager!);
    expect(editDoneMove.status).toBeGreaterThanOrEqual(400);
    expect(editDoneMove.status).toBeLessThan(500);

    // Direct write/create on x_stock_quant is refused
    const quantId = (await one('x_stock_quant', [['x_product_id', '=', ids.product], ['x_location_id', '=', ids.locStock]], tokens.operator!));
    expect((await post('model/x_stock_quant/write', { ids: [quantId], values: { x_quantity: 999 } }, tokens.admin!)).status).toBeGreaterThanOrEqual(400);
    expect((await post('model/x_stock_quant/write', { ids: [quantId], values: { x_quantity: 999 } }, tokens.manager!)).status).toBeGreaterThanOrEqual(400);
  });
});
