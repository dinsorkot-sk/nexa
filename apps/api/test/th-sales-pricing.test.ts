import 'reflect-metadata';
import { ServerActionService, type TenantHandle } from '@nexa/engine';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { EngineService } from '../src/engine/engine.service';
import { PacksService } from '../src/engine/packs.service';

const tenant = `th_sales_pricing_${process.pid}`;
let engine: EngineService;
let handle: TenantHandle;
let companyA: number;
let companyB: number;
let partner: number;
let defaultUser: number;

const root = (companyIds?: number[]) => handle.env({ uid: 1, ...(companyIds ? { companyIds } : {}) });
const round2 = (n: number) => Math.round(n * 100) / 100;

async function orderWithLine(values: Record<string, unknown>, company = companyA, uid = 1) {
  const env = handle.env({ uid, companyIds: [companyA, companyB] });
  const order = await env.model('x_sale_order').create({
    x_partner_id: partner,
    x_user_id: defaultUser,
    x_company_id: company,
    x_line_ids: [{ op: 'create', values: { x_name: '', x_company_id: company, ...values } }],
  });
  const [line] = await env.model('x_sale_order_line').searchRead([['x_order_id', '=', order.ids[0]]], [
    'id', 'x_name', 'x_product_id', 'x_uom_id', 'x_tax_id', 'x_tax_rate', 'x_tax_price_include',
    'x_price_unit', 'x_discount', 'x_price_subtotal', 'x_price_tax', 'x_price_total',
  ]);
  return { env, order, line: line! };
}

async function product(env: ReturnType<typeof root>, args: {
  name: string; company: number; price: number; uom: number; tax?: number | null;
}) {
  return env.model('x_product').create({
    x_name: args.name, x_list_price: args.price, x_uom_id: args.uom, x_tax_id: args.tax ?? null,
    x_company_id: args.company,
  });
}

describe('Thailand sales pack pricing', { timeout: 60_000 }, () => {
  let unitA: number;
  let dozenA: number;
  let kgA: number;
  let vat7A: number;
  let vat7B: number;

  beforeAll(async () => {
    vi.stubEnv('NODE_ENV', 'test');
    vi.stubEnv('NEXA_DB', 'pglite');
    vi.stubEnv('NEXA_DATA_DIR', ':memory:');
    vi.stubEnv('NEXA_TENANTS', tenant);
    vi.stubEnv('NEXA_MODULES', 'base');
    engine = new EngineService();
    handle = await engine.tenant(tenant);
    const base = root();
    [companyA] = (await base.model('res.company').search([], { limit: 1, order: 'id' })).ids;
    [companyB] = (await base.model('res.company').create({ name: 'Pricing company B' })).ids;
    const packs = new PacksService();
    const productPack = await packs.load('th_product');
    const accountingPack = await packs.load('th_accounting');
    const inventoryPack = await packs.load('th_inventory');
    const pack = await packs.load('th_sales');
    const fresh = async () => root([companyA!, companyB!]);
    for (const company of [companyA!, companyB!]) {
      await packs.apply(handle, fresh, accountingPack, { company });
      await packs.apply(handle, fresh, productPack, { company });
      await packs.apply(handle, fresh, inventoryPack, { company });
    }
    await packs.apply(handle, fresh, pack, { company: companyA! });
    await packs.apply(handle, fresh, pack, { company: companyB! });
    [partner] = (await base.model('res.partner').create({ name: 'Pricing buyer' })).ids;
    [defaultUser] = (await base.model('res.users').search([], { limit: 1 })).ids;
    const uoms = await base.model('x_uom').searchRead([['x_company_id', '=', companyA]], ['id', 'x_name']);
    unitA = uoms.find((u) => u.x_name === 'Units')!.id as number;
    dozenA = uoms.find((u) => u.x_name === 'Dozen')!.id as number;
    kgA = uoms.find((u) => u.x_name === 'kg')!.id as number;
    [vat7A] = (await base.model('x_tax').search([['x_company_id', '=', companyA], ['x_amount', '=', 7]])).ids;
    [vat7B] = (await base.model('x_tax').search([['x_company_id', '=', companyB], ['x_amount', '=', 7]])).ids;
  }, 360_000);

  afterAll(async () => {
    await engine?.onApplicationShutdown();
    vi.unstubAllEnvs();
  });

  it('applies VIP rule/minimum quantity, pricelist default discount, and keeps an explicit manual price', async () => {
    const env = root();
    const [productId] = (await product(env, { name: 'VIP Widget', company: companyA, price: 100, uom: unitA, tax: vat7A })).ids;
    const [vip] = (await env.model('x_pricelist').create({
      x_name: 'VIP rules', x_discount_percent: 10, x_company_id: companyA,
    })).ids;
    await env.model('x_pricelist_item').create({
      x_pricelist_id: vip, x_product_id: productId, x_min_qty: 3,
      x_compute_price: 'fixed', x_fixed_price: 90, x_company_id: companyA,
    });
    const discountedOrder = await env.model('x_sale_order').create({
      x_partner_id: partner, x_user_id: defaultUser, x_company_id: companyA, x_pricelist_id: vip,
      x_line_ids: [{ op: 'create', values: { x_name: '', x_product_id: productId, x_uom_id: unitA, x_qty: 2, x_company_id: companyA } }],
    });
    const [defaultLine] = await env.model('x_sale_order_line').searchRead([['x_order_id', '=', discountedOrder.ids[0]]], ['x_price_unit', 'x_discount']);
    expect(defaultLine).toMatchObject({ x_price_unit: 100, x_discount: 10 });

    const [fixedOrderId] = (await env.model('x_sale_order').create({
      x_partner_id: partner, x_user_id: defaultUser, x_company_id: companyA, x_pricelist_id: vip,
      x_line_ids: [{ op: 'create', values: { x_name: '', x_product_id: productId, x_uom_id: unitA, x_qty: 3, x_company_id: companyA } }],
    })).ids;
    const [fixedLine] = await env.model('x_sale_order_line').searchRead([['x_order_id', '=', fixedOrderId]], ['x_price_unit', 'x_discount', 'x_name', 'x_tax_rate', 'x_tax_id', 'x_uom_id']);
    expect(fixedLine).toMatchObject({ x_price_unit: 90, x_discount: 0, x_name: 'VIP Widget', x_tax_rate: 7, x_tax_id: vat7A, x_uom_id: unitA });

    const [percentList] = (await env.model('x_pricelist').create({
      x_name: 'Percentage rules', x_discount_percent: 5, x_company_id: companyA,
    })).ids;
    await env.model('x_pricelist_item').create({
      x_pricelist_id: percentList, x_product_id: productId, x_min_qty: 1,
      x_compute_price: 'percentage', x_percent_discount: 20, x_company_id: companyA,
    });
    const [percentOrderId] = (await env.model('x_sale_order').create({
      x_partner_id: partner, x_user_id: defaultUser, x_company_id: companyA, x_pricelist_id: percentList,
      x_line_ids: [{ op: 'create', values: { x_name: '', x_product_id: productId, x_uom_id: unitA, x_qty: 1, x_company_id: companyA } }],
    })).ids;
    const [percentLine] = await env.model('x_sale_order_line').searchRead([['x_order_id', '=', percentOrderId]], ['x_price_unit', 'x_discount']);
    expect(percentLine).toMatchObject({ x_price_unit: 100, x_discount: 20 });

    const [manualOrderId] = (await env.model('x_sale_order').create({
      x_partner_id: partner, x_user_id: defaultUser, x_company_id: companyA, x_pricelist_id: vip,
      x_line_ids: [{ op: 'create', values: { x_name: '', x_product_id: productId, x_uom_id: unitA, x_qty: 3, x_price_unit: 77, x_price_manual: true, x_company_id: companyA } }],
    })).ids;
    const [manual] = await env.model('x_sale_order_line').searchRead([['x_order_id', '=', manualOrderId]], ['x_price_unit']);
    expect(manual?.x_price_unit).toBe(77);

    const [untaxedProduct] = (await product(env, { name: 'No VAT Product', company: companyA, price: 25, uom: unitA })).ids;
    const noTax = await orderWithLine({ x_product_id: untaxedProduct, x_uom_id: unitA, x_qty: 1 });
    expect(noTax.line).toMatchObject({ x_tax_id: null, x_tax_rate: 0, x_price_tax: 0, x_price_total: 25 });
  });

  it('converts the unit price between compatible UoMs and rejects category mismatches', async () => {
    const env = root();
    const [productId] = (await product(env, { name: 'Dozen Widget', company: companyA, price: 5, uom: unitA, tax: vat7A })).ids;
    const { line } = await orderWithLine({ x_product_id: productId, x_uom_id: dozenA, x_qty: 1 });
    expect(line.x_price_unit).toBe(60);
    expect(line.x_name).toBe('Dozen Widget');
    await expect(orderWithLine({ x_product_id: productId, x_uom_id: kgA, x_qty: 1 })).rejects.toThrow(/same unit category/);
  });

  it('extracts included VAT, adds excluded VAT, rounds each line, and applies discount before tax', async () => {
    const env = root();
    const [includedTax] = (await env.model('x_tax').create({
      x_name: 'VAT 7 Included', x_type_tax_use: 'sale', x_amount: 7, x_price_include: true, x_company_id: companyA,
    })).ids;
    const [includedProduct] = (await product(env, { name: 'Gross 107', company: companyA, price: 107, uom: unitA, tax: includedTax })).ids;
    const included = await orderWithLine({ x_product_id: includedProduct, x_uom_id: unitA, x_qty: 1 });
    expect(included.line).toMatchObject({ x_price_unit: 107, x_price_subtotal: 100, x_price_tax: 7, x_price_total: 107, x_tax_price_include: true });

    const [exclusiveProduct] = (await product(env, { name: 'Net 100', company: companyA, price: 100, uom: unitA, tax: vat7A })).ids;
    const excl = await orderWithLine({ x_product_id: exclusiveProduct, x_uom_id: unitA, x_qty: 1 });
    expect(excl.line).toMatchObject({ x_price_subtotal: 100, x_price_tax: 7, x_price_total: 107, x_tax_price_include: false });
    await excl.env.model('x_sale_order_line').browse(excl.line.id as number).write({ x_discount: 10 });
    const [discounted] = await excl.env.model('x_sale_order_line').browse(excl.line.id as number).read(['x_price_subtotal', 'x_price_tax', 'x_price_total']);
    expect(discounted).toMatchObject({ x_price_subtotal: 90, x_price_tax: 6.3, x_price_total: 96.3 });

    const [small] = (await product(env, { name: 'Rounding', company: companyA, price: 0.05, uom: unitA, tax: vat7A })).ids;
    const rounded = await orderWithLine({ x_product_id: small, x_uom_id: unitA, x_qty: 1 });
    expect(rounded.line).toMatchObject({ x_price_subtotal: 0.05, x_price_tax: 0, x_price_total: 0.05 });
    expect(round2(rounded.line.x_price_total as number)).toBe(0.05);
  });

  it('snapshots the selected VAT on a line without a product', async () => {
    const env = root();
    const [vat] = (await env.model('x_tax').create({
      x_name: 'VAT 7 service', x_type_tax_use: 'sale', x_amount: 7, x_company_id: companyA,
    })).ids;
    const { line } = await orderWithLine({ x_name: 'Consulting', x_tax_id: vat, x_qty: 1, x_price_unit: 100 });
    expect(line).toMatchObject({ x_product_id: null, x_tax_id: vat, x_tax_rate: 7, x_price_unit: 100, x_price_tax: 7, x_price_total: 107 });
  });

  it('keeps a tax the user picked instead of the product tax', async () => {
    const env = root();
    const [vat] = (await env.model('x_tax').create({
      x_name: 'VAT 7 user', x_type_tax_use: 'sale', x_amount: 7, x_company_id: companyA,
    })).ids;
    const [zero] = (await env.model('x_tax').create({
      x_name: 'VAT 0 user', x_type_tax_use: 'sale', x_amount: 0, x_company_id: companyA,
    })).ids;
    const [productId] = (await product(env, { name: 'Tax Choice', company: companyA, price: 100, uom: unitA, tax: vat })).ids;
    const { env: sales, line } = await orderWithLine({ x_product_id: productId, x_uom_id: unitA, x_qty: 1 });
    expect(line).toMatchObject({ x_tax_id: vat, x_tax_rate: 7 });
    const lines = sales.model('x_sale_order_line').browse(line.id as number);
    await lines.write({ x_tax_id: zero });
    expect((await lines.read(['x_tax_id', 'x_tax_rate', 'x_price_tax']))[0]).toMatchObject({ x_tax_id: zero, x_tax_rate: 0, x_price_tax: 0 });
    await lines.write({ x_qty: 2 });
    expect((await lines.read(['x_tax_id', 'x_tax_rate']))[0]).toMatchObject({ x_tax_id: zero, x_tax_rate: 0 });
  });

  it('keeps a hand-typed price or discount when quantity, UoM or tax change', async () => {
    const env = root();
    const [productId] = (await product(env, { name: 'Hand Price', company: companyA, price: 100, uom: unitA, tax: vat7A })).ids;
    const typed = await orderWithLine({ x_product_id: productId, x_uom_id: unitA, x_qty: 1, x_price_unit: 80 });
    expect(typed.line.x_price_unit).toBe(80);

    const { env: sales, line } = await orderWithLine({ x_product_id: productId, x_uom_id: unitA, x_qty: 1 });
    expect(line.x_price_unit).toBe(100);
    const lines = sales.model('x_sale_order_line').browse(line.id as number);
    await lines.write({ x_discount: 15 });
    await lines.write({ x_qty: 4 });
    expect((await lines.read(['x_price_unit', 'x_discount']))[0]).toMatchObject({ x_price_unit: 100, x_discount: 15 });
  });

  it('prices a discount-only line and resets a manual price when the product changes', async () => {
    const env = root();
    const [first] = (await product(env, { name: 'First Product', company: companyA, price: 100, uom: unitA, tax: vat7A })).ids;
    const [second] = (await product(env, { name: 'Second Product', company: companyA, price: 40, uom: unitA, tax: vat7A })).ids;
    const discountOnly = await orderWithLine({ x_product_id: first, x_uom_id: unitA, x_qty: 1, x_discount: 5 });
    expect(discountOnly.line).toMatchObject({ x_price_unit: 100, x_discount: 5 });

    const { env: sales, line } = await orderWithLine({ x_product_id: first, x_uom_id: unitA, x_qty: 1, x_price_unit: 80 });
    expect(line).toMatchObject({ x_price_unit: 80, x_name: 'First Product' });
    const lines = sales.model('x_sale_order_line').browse(line.id as number);
    await lines.write({ x_product_id: second });
    expect((await lines.read(['x_price_unit', 'x_name']))[0]).toMatchObject({ x_price_unit: 40, x_name: 'Second Product' });
  });

  it('compares the pricelist minimum quantity in the product base unit', async () => {
    const env = root();
    const [productId] = (await product(env, { name: 'Bulk Unit', company: companyA, price: 10, uom: unitA, tax: vat7A })).ids;
    const [list] = (await env.model('x_pricelist').create({ x_name: 'Bulk', x_company_id: companyA })).ids;
    await env.model('x_pricelist_item').create({
      x_pricelist_id: list, x_product_id: productId, x_min_qty: 3,
      x_compute_price: 'fixed', x_fixed_price: 8, x_company_id: companyA,
    });
    const [orderId] = (await env.model('x_sale_order').create({
      x_partner_id: partner, x_user_id: defaultUser, x_company_id: companyA, x_pricelist_id: list,
      x_line_ids: [{ op: 'create', values: { x_name: '', x_product_id: productId, x_uom_id: dozenA, x_qty: 1, x_company_id: companyA } }],
    })).ids;
    const [line] = await env.model('x_sale_order_line').searchRead([['x_order_id', '=', orderId]], ['x_price_unit']);
    expect(line?.x_price_unit).toBe(96);
  });

  it('snapshots tax rates on the line and freezes confirmed order lines', async () => {
    const env = root();
    const [productId] = (await product(env, { name: 'Snapshot Widget', company: companyA, price: 100, uom: unitA, tax: vat7A })).ids;
    const created = await orderWithLine({ x_product_id: productId, x_uom_id: unitA, x_qty: 1 });
    const lineId = created.line.id as number;
    await new ServerActionService(created.env).run('th_sales.confirm', { model: 'x_sale_order', ids: [created.order.ids[0]!] });
    const before = await created.env.model('x_sale_order_line').browse(lineId).read(['x_tax_rate', 'x_price_tax', 'x_price_total']);
    await env.model('x_tax').browse(vat7A!).write({ x_amount: 10 });
    const after = await created.env.model('x_sale_order_line').browse(lineId).read(['x_tax_rate', 'x_price_tax', 'x_price_total']);
    expect(after).toEqual(before);
    expect(after[0]).toMatchObject({ x_tax_rate: 7, x_price_tax: 7, x_price_total: 107 });
    await expect(created.env.model('x_sale_order_line').browse(lineId).write({ x_tax_rate: 10 })).rejects.toThrow(/frozen/i);
  });

  it('rejects cross-company product, tax, and pricelist links for a non-admin with both companies enabled', async () => {
    const admin = root([companyA, companyB]);
    const [salesGroup] = (await admin.model('res.groups').search([['code', '=', 'th_sales.user']])).ids;
    const [user] = (await admin.model('res.users').create({
      name: 'Non-admin seller', login: `seller_${Date.now()}@example.test`, company_id: companyA,
      company_ids: [companyA, companyB], group_ids: salesGroup ? [salesGroup] : [],
    })).ids;
    const [productB] = (await product(admin, { name: 'Other Company Product', company: companyB, price: 100, uom: unitA, tax: vat7B })).ids;
    const [listB] = (await admin.model('x_pricelist').create({
      x_name: 'Company B list', x_company_id: companyB,
    })).ids;
    const [taxB] = (await admin.model('x_tax').create({
      x_name: 'Company B tax', x_type_tax_use: 'sale', x_amount: 5, x_company_id: companyB,
    })).ids;
    const sales = handle.env({ uid: user!, companyIds: [companyA, companyB] });
    await expect(sales.model('x_sale_order').create({
      x_partner_id: partner, x_user_id: user, x_company_id: companyA, x_pricelist_id: listB,
      x_line_ids: [{ op: 'create', values: { x_name: '', x_company_id: companyA } }],
    })).rejects.toThrow(/Pricelist must belong/);
    await expect(sales.model('x_sale_order').create({
      x_partner_id: partner, x_user_id: user, x_company_id: companyA,
      x_line_ids: [{ op: 'create', values: { x_name: '', x_product_id: productB, x_company_id: companyA } }],
    })).rejects.toThrow(/Product must belong/);
    await expect(sales.model('x_sale_order').create({
      x_partner_id: partner, x_user_id: user, x_company_id: companyA,
      x_line_ids: [{ op: 'create', values: { x_name: '', x_tax_id: taxB, x_company_id: companyA } }],
    })).rejects.toThrow(/Tax must belong/);
  });

  it('reprices automatic lines and totals when the order pricelist changes or is cleared', async () => {
    const env = root();
    const [productId] = (await product(env, { name: 'Reprice Widget', company: companyA, price: 100, uom: unitA })).ids;
    const [listA] = (await env.model('x_pricelist').create({ x_name: 'Reprice A', x_discount_percent: 10, x_company_id: companyA })).ids;
    const [listB] = (await env.model('x_pricelist').create({ x_name: 'Reprice B', x_company_id: companyA })).ids;
    await env.model('x_pricelist_item').create({
      x_pricelist_id: listB, x_product_id: productId, x_min_qty: 1,
      x_compute_price: 'fixed', x_fixed_price: 80, x_company_id: companyA,
    });
    const [orderId] = (await env.model('x_sale_order').create({
      x_partner_id: partner, x_user_id: defaultUser, x_company_id: companyA, x_pricelist_id: listA,
      x_line_ids: [{ op: 'create', values: { x_name: '', x_product_id: productId, x_uom_id: unitA, x_qty: 2, x_company_id: companyA } }],
    })).ids;
    const orders = env.model('x_sale_order').browse(orderId!);
    const state = async () => {
      const [line] = await env.model('x_sale_order_line').searchRead([['x_order_id', '=', orderId]], ['x_price_unit', 'x_discount', 'x_price_subtotal']);
      const [order] = await orders.read(['x_amount_untaxed']);
      return { line, untaxed: order!.x_amount_untaxed };
    };
    expect(await state()).toMatchObject({ line: { x_price_unit: 100, x_discount: 10, x_price_subtotal: 180 }, untaxed: 180 });

    await orders.write({ x_pricelist_id: listB });
    expect(await state()).toMatchObject({ line: { x_price_unit: 80, x_discount: 0, x_price_subtotal: 160 }, untaxed: 160 });

    await orders.write({ x_pricelist_id: null });
    expect(await state()).toMatchObject({ line: { x_price_unit: 100, x_discount: 0, x_price_subtotal: 200 }, untaxed: 200 });

    await orders.write({ x_pricelist_id: listA });
    expect(await state()).toMatchObject({ line: { x_price_unit: 100, x_discount: 10, x_price_subtotal: 180 }, untaxed: 180 });
  });

  it('keeps a manual price and a manual discount through pricelist changes, independently', async () => {
    const env = root();
    const [productId] = (await product(env, { name: 'Manual Survivor', company: companyA, price: 100, uom: unitA })).ids;
    const [listA] = (await env.model('x_pricelist').create({ x_name: 'Survivor A', x_discount_percent: 10, x_company_id: companyA })).ids;
    const [listB] = (await env.model('x_pricelist').create({ x_name: 'Survivor B', x_company_id: companyA })).ids;
    await env.model('x_pricelist_item').create({
      x_pricelist_id: listB, x_product_id: productId, x_min_qty: 1,
      x_compute_price: 'fixed', x_fixed_price: 80, x_company_id: companyA,
    });
    const line = (values: Record<string, unknown>) => ({
      op: 'create', values: { x_name: '', x_product_id: productId, x_uom_id: unitA, x_qty: 1, x_company_id: companyA, ...values },
    });
    const [orderId] = (await env.model('x_sale_order').create({
      x_partner_id: partner, x_user_id: defaultUser, x_company_id: companyA, x_pricelist_id: listA,
      x_line_ids: [
        line({ x_name: 'auto' }),
        line({ x_name: 'manual price', x_price_unit: 70, x_price_manual: true }),
        line({ x_name: 'manual discount', x_discount: 25, x_discount_manual: true }),
        line({ x_name: 'both manual', x_price_unit: 60, x_price_manual: true, x_discount: 5, x_discount_manual: true }),
      ],
    })).ids;
    const orders = env.model('x_sale_order').browse(orderId!);
    const byName = async () => {
      const rows = await env.model('x_sale_order_line').searchRead([['x_order_id', '=', orderId]], ['x_name', 'x_price_unit', 'x_discount']);
      return Object.fromEntries(rows.map((r) => [r.x_name as string, { price: r.x_price_unit, discount: r.x_discount }]));
    };
    expect(await byName()).toEqual({
      auto: { price: 100, discount: 10 },
      'manual price': { price: 70, discount: 10 },
      'manual discount': { price: 100, discount: 25 },
      'both manual': { price: 60, discount: 5 },
    });

    await orders.write({ x_pricelist_id: listB });
    expect(await byName()).toEqual({
      auto: { price: 80, discount: 0 },
      'manual price': { price: 70, discount: 0 },
      'manual discount': { price: 80, discount: 25 },
      'both manual': { price: 60, discount: 5 },
    });

    await orders.write({ x_pricelist_id: null });
    expect(await byName()).toEqual({
      auto: { price: 100, discount: 0 },
      'manual price': { price: 70, discount: 0 },
      'manual discount': { price: 100, discount: 25 },
      'both manual': { price: 60, discount: 5 },
    });
  });

  it('validates the pricelist company on an order without lines', async () => {
    const env = root([companyA, companyB]);
    const [listA] = (await env.model('x_pricelist').create({ x_name: 'Empty order A', x_company_id: companyA })).ids;
    const [listB] = (await env.model('x_pricelist').create({ x_name: 'Empty order B', x_company_id: companyB })).ids;
    // A plain message keeps a failed expectation from serializing the whole recordset.
    const rejection = async (promise: Promise<unknown>) => promise.then(() => 'accepted', (err: unknown) => (err as Error).message);
    const base = { x_partner_id: partner, x_user_id: defaultUser, x_company_id: companyA };

    expect(await rejection(env.model('x_sale_order').create({ ...base, x_pricelist_id: listB }))).toMatch(/Pricelist must belong/);

    const [ok] = (await env.model('x_sale_order').create({ ...base, x_pricelist_id: listA })).ids;
    const [noList] = (await env.model('x_sale_order').create(base)).ids;
    expect(await rejection(env.model('x_sale_order').browse(ok!).write({ x_pricelist_id: listB }))).toMatch(/Pricelist must belong/);
    expect(await rejection(env.model('x_sale_order').browse(noList!).write({ x_pricelist_id: listB }))).toMatch(/Pricelist must belong/);
    expect(await rejection(env.model('x_sale_order').browse(ok!).write({ x_company_id: companyB }))).toMatch(/Pricelist must belong/);

    // a rejected write leaves the order as it was, and a same-company or empty pricelist is still accepted
    expect((await env.model('x_sale_order').browse(ok!).read(['x_pricelist_id', 'x_company_id']))[0]).toMatchObject({ x_pricelist_id: listA, x_company_id: companyA });
    await env.model('x_sale_order').browse(noList!).write({ x_pricelist_id: listA });
    await env.model('x_sale_order').browse(noList!).write({ x_pricelist_id: null });
  });
});
