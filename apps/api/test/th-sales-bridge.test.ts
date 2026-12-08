import 'reflect-metadata';
import { ButtonService, ConfigParameterService, ServerActionService, type Env, type TenantHandle } from '@nexa/engine';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { EngineService } from '../src/engine/engine.service';
import { PacksService } from '../src/engine/packs.service';

// V06-T4: confirmed SO -> outgoing picking -> validated delivery -> stock out at AVCO + COGS GL + qty flow-back.
describe('th_sales V06-T4 sales-to-stock bridge', { timeout: 240_000 }, () => {
  const TENANT = `sales_bridge_${Date.now().toString(36)}`;
  const TENANT_DEP = `${TENANT}_dep`;
  let engine: EngineService;
  let packs: PacksService;
  let handle: TenantHandle;
  let su: Env;
  let companyId: number;
  let depCompanyId: number;
  let salesUid: number;
  let salesEnv: Env;
  let invMgrEnv: Env;
  let partnerId: number;
  let currencyId: number | undefined;
  let uomUnitId: number;
  let productId: number;
  let locStock: number;
  let locVend: number;

  // many2one reads come back as [id, name] or as a bare id depending on the path
  const oneId = (v: unknown): number => Number(Array.isArray(v) ? v[0] : v);

  beforeAll(async () => {
    vi.stubEnv('NEXA_DB', 'pglite');
    vi.stubEnv('NEXA_DATA_DIR', ':memory:');
    vi.stubEnv('NEXA_TENANTS', `${TENANT},${TENANT_DEP}`);
    vi.stubEnv('NEXA_MODULES', 'base');

    engine = new EngineService();
    packs = new PacksService();
    handle = await engine.tenant(TENANT);
    su = handle.env({ uid: 1 });

    [companyId] = (await su.model('res.company').search([], { limit: 1, order: 'id' })).ids;
    const [thbId] = (await su.model('res.currency').search([['name', '=', 'THB']], { limit: 1 })).ids;
    if (thbId) {
      await su.model('res.company').browse(companyId!).write({ currency_id: thbId });
      currencyId = thbId;
    }

    const freshEnv = async () => handle.env({ uid: 1 });
    for (const name of ['th_accounting', 'th_product', 'th_inventory', 'th_sales'] as const) {
      await packs.apply(handle, freshEnv, await packs.load(name), { company: companyId! });
    }

    const [mgrGroupId] = (await su.model('res.groups').search([['code', '=', 'th_inventory.manager']], { limit: 1 })).ids;
    const [salesGroupId] = (await su.model('res.groups').search([['code', '=', 'th_sales.user']], { limit: 1 })).ids;
    expect(mgrGroupId).toBeGreaterThan(0);
    expect(salesGroupId).toBeGreaterThan(0);

    const [mgrId] = (await su.model('res.users').create({
      name: 'Warehouse Manager',
      login: 'bridge.wh.mgr@nexa.test',
      company_id: companyId,
      company_ids: [companyId!],
      group_ids: [{ op: 'set', ids: [mgrGroupId!] }],
    })).ids;
    [salesUid] = (await su.model('res.users').create({
      name: 'Sales Rep',
      login: 'bridge.sales@nexa.test',
      company_id: companyId,
      company_ids: [companyId!],
      group_ids: [{ op: 'set', ids: [salesGroupId!] }],
    })).ids;
    invMgrEnv = handle.env({ uid: mgrId!, companyIds: [companyId!] });
    salesEnv = handle.env({ uid: salesUid!, companyIds: [companyId!] });

    const locs = await su.model('x_stock_location').searchRead(
      [['x_company_id', '=', companyId]],
      ['id', 'x_usage'],
    );
    locStock = locs.find((l) => l.x_usage === 'internal')!.id as number;
    locVend = locs.find((l) => l.x_usage === 'supplier')!.id as number;

    [uomUnitId] = (await su.model('x_uom').search([], { limit: 1 })).ids;
    const [tmplId] = (await su.model('x_product_template').create({
      x_name: 'Bridge Widget',
      x_uom_id: uomUnitId,
      x_tracking: 'none',
      x_type: 'product',
      x_company_id: companyId,
    })).ids;
    [productId] = (await su.model('x_product').create({
      x_name: 'Bridge Widget',
      x_sku: 'BRG-WDG',
      x_template_id: tmplId,
      x_company_id: companyId,
    })).ids;

    [partnerId] = (await su.model('res.partner').create({ name: 'Bridge Buyer Co.' })).ids;

    // Stock in: 10 units @ 100 = 1000, AVCO 100
    const [rcpt] = (await invMgrEnv.model('x_stock_picking').create({
      x_picking_type: 'incoming',
      x_location_id: locVend,
      x_location_dest_id: locStock,
      x_company_id: companyId,
    })).ids;
    await invMgrEnv.model('x_stock_move').create({
      x_picking_id: rcpt,
      x_name: 'Receive 10 @ 100',
      x_product_id: productId,
      x_uom_id: uomUnitId,
      x_qty: 10,
      x_price_unit: 100,
      x_location_id: locVend,
      x_location_dest_id: locStock,
      x_company_id: companyId,
    });
    await new ButtonService(invMgrEnv).execute('x_stock_picking', [rcpt!], { action: 'th_inventory.picking_validate' });
  }, 360_000);

  afterAll(async () => {
    await engine?.onApplicationShutdown();
    vi.unstubAllEnvs();
  });

  async function quantOnStock() {
    // fresh env per read: the su env cached the pre-delivery quant
    const [q] = await handle.env({ uid: 1 }).model('x_stock_quant').searchRead(
      [['x_product_id', '=', productId], ['x_location_id', '=', locStock]],
      ['x_qty', 'x_value', 'x_avg_cost'],
    );
    return q;
  }

  async function confirmOrder(name: string, qty: number) {
    const [soId] = (await salesEnv.model('x_sale_order').create({
      x_name: name,
      x_partner_id: partnerId,
      x_user_id: salesUid,
      ...(currencyId ? { x_currency_id: currencyId } : {}),
      x_company_id: companyId,
      x_line_ids: [{
        op: 'create',
        values: {
          x_product_id: productId,
          x_name: 'Bridge Widget',
          x_qty: qty,
          x_uom_id: uomUnitId,
          x_price_unit: 250,
          x_company_id: companyId,
        },
      }],
    })).ids;
    await new ServerActionService(salesEnv).run('th_sales.confirm', { model: 'x_sale_order', ids: [soId!] });
    return soId!;
  }

  it('rejects th_sales when installed th_inventory is older than 2.0.0', async () => {
    const depHandle = await engine.tenant(TENANT_DEP);
    const depEnv = depHandle.env({ uid: 1 });
    [depCompanyId] = (await depEnv.model('res.company').search([], { limit: 1, order: 'id' })).ids;
    const freshDep = async () => depHandle.env({ uid: 1 });
    for (const name of ['th_accounting', 'th_product'] as const) {
      await packs.apply(depHandle, freshDep, await packs.load(name), { company: depCompanyId! });
    }
    await new ConfigParameterService(depEnv).set('pack.th_inventory.version', '1.9.0');
    await expect(
      packs.apply(depHandle, freshDep, await packs.load('th_sales'), { company: depCompanyId! }),
    ).rejects.toThrow(/requires th_inventory >= 2\.0\.0 \(installed 1\.9\.0\)/);
  });

  it('confirm creates an outgoing picking; validated delivery posts COGS 400 at AVCO', async () => {
    const so1 = await confirmOrder('QT-BR-001', 4);

    // Confirm auto-creates the delivery and its outgoing picking; nothing moves yet
    const [so1Row] = await salesEnv.model('x_sale_order').browse(so1).read(['x_state', 'x_delivery_id']);
    expect(so1Row?.x_state).toBe('sale');
    const d1 = oneId(so1Row?.x_delivery_id);
    expect(d1).toBeGreaterThan(0);

    const [d1Row] = await salesEnv.model('x_sale_delivery').browse(d1).read(['x_state', 'x_picking_id', 'x_gl_move_id']);
    expect(d1Row?.x_state).toBe('draft');
    const pick1 = oneId(d1Row?.x_picking_id);
    expect(pick1).toBeGreaterThan(0);
    const [p1Row] = await salesEnv.model('x_stock_picking').browse(pick1).read(['x_picking_type', 'x_state']);
    expect(p1Row?.x_picking_type).toBe('outgoing');
    expect(p1Row?.x_state).toBe('draft');
    const p1Moves = await salesEnv.model('x_stock_move').searchRead([['x_picking_id', '=', pick1]], ['x_qty', 'x_product_id']);
    expect(p1Moves).toHaveLength(1);
    expect(p1Moves[0]?.x_qty).toBeCloseTo(4, 4);
    expect((await quantOnStock())?.x_qty).toBeCloseTo(10, 4);

    // Validate delivery -> picking done, stock out at AVCO 100, COGS 400
    await new ServerActionService(salesEnv).run('th_sales.delivery_validate', { model: 'x_sale_delivery', ids: [d1] });
    const [d1Done] = await salesEnv.model('x_sale_delivery').browse(d1).read(['x_state', 'x_gl_move_id']);
    expect(d1Done?.x_state).toBe('done');
    const [p1Done] = await salesEnv.model('x_stock_picking').browse(pick1).read(['x_state']);
    expect(p1Done?.x_state).toBe('done');

    const q1 = await quantOnStock();
    expect(q1?.x_qty).toBeCloseTo(6, 4);
    expect(q1?.x_value).toBeCloseTo(600, 2);
    expect(q1?.x_avg_cost).toBeCloseTo(100, 4);

    const [m1] = await salesEnv.model('x_stock_move').searchRead([['x_picking_id', '=', pick1]], ['x_value', 'x_unit_cost']);
    expect(m1?.x_value).toBeCloseTo(400, 2);
    expect(m1?.x_unit_cost).toBeCloseTo(100, 4);

    const gl = oneId(d1Done?.x_gl_move_id);
    expect(gl).toBeGreaterThan(0);
    const accounts = await su.model('x_account').searchRead([['x_company_id', '=', companyId]], ['id', 'x_code']);
    const codeById = new Map(accounts.map((a) => [a.id as number, String(a.x_code)]));
    const glLines = await su.model('x_move_line').searchRead(
      [['x_move_id', '=', gl]],
      ['x_account_id', 'x_debit', 'x_credit'],
    );
    expect(glLines).toHaveLength(2);
    const byCode = Object.fromEntries(glLines.map((l) => [codeById.get(oneId(l.x_account_id)), l]));
    expect(byCode['5100']?.x_debit).toBeCloseTo(400, 2);
    expect(byCode['5100']?.x_credit).toBeCloseTo(0, 2);
    expect(byCode['1130']?.x_debit).toBeCloseTo(0, 2);
    expect(byCode['1130']?.x_credit).toBeCloseTo(400, 2);

    // Delivered qty flows back from the done delivery to the order line (D2, computed, no write)
    const [so1Line] = await salesEnv.model('x_sale_order_line').searchRead([['x_order_id', '=', so1]], ['x_qty_delivered']);
    expect(so1Line?.x_qty_delivered).toBeCloseTo(4, 4);

    // Invoice created after delivery is still the normal draft path
    await new ServerActionService(salesEnv).run('th_sales.create_invoice', { model: 'x_sale_order', ids: [so1] });
    const [so1Inv] = await salesEnv.model('x_sale_order').browse(so1).read(['x_invoice_id']);
    const inv1 = oneId(so1Inv?.x_invoice_id);
    expect(inv1).toBeGreaterThan(0);
    const [invLine] = await salesEnv.model('x_sale_invoice_line').searchRead([['x_invoice_id', '=', inv1]], ['x_qty', 'x_qty_delivered']);
    expect(invLine?.x_qty).toBeCloseTo(4, 4);
    expect(invLine?.x_qty_delivered).toBeCloseTo(4, 4);
  });

  it('negative stock blocks validation: delivery stays draft and no COGS is posted', async () => {
    // 6 left on hand; order 7
    const so2 = await confirmOrder('QT-BR-002', 7);
    const [so2Row] = await salesEnv.model('x_sale_order').browse(so2).read(['x_delivery_id']);
    const d2 = oneId(so2Row?.x_delivery_id);
    expect(d2).toBeGreaterThan(0);

    await expect(
      new ServerActionService(salesEnv).run('th_sales.delivery_validate', { model: 'x_sale_delivery', ids: [d2] }),
    ).rejects.toThrow(/Insufficient stock/i);

    const [d2Row] = await salesEnv.model('x_sale_delivery').browse(d2).read(['x_state', 'x_gl_move_id', 'x_picking_id']);
    expect(d2Row?.x_state).toBe('draft');
    expect(oneId(d2Row?.x_gl_move_id ?? 0)).toBe(0);
    const [p2Row] = await salesEnv.model('x_stock_picking').browse(oneId(d2Row?.x_picking_id)).read(['x_state']);
    expect(p2Row?.x_state).toBe('draft');

    // Nothing delivered yet: order line delivered qty stays 0
    const [so2Line] = await salesEnv.model('x_sale_order_line').searchRead([['x_order_id', '=', so2]], ['x_qty_delivered']);
    expect(so2Line?.x_qty_delivered).toBeCloseTo(0, 4);

    const q = await quantOnStock();
    expect(q?.x_qty).toBeCloseTo(6, 4);
    expect(q?.x_value).toBeCloseTo(600, 2);

    const cogsMoves = await su.model('x_move').search([['x_ref', '=', 'COGS QT-BR-002']]);
    expect(cogsMoves.ids).toHaveLength(0);
  });

  it('syncs a draft delivery line edit to its stock move, refuses over-delivery, then posts COGS 300 and flows delivered qty back', async () => {
    // 6 on hand; order 3
    const so3 = await confirmOrder('QT-BR-003', 3);
    const [so3Row] = await salesEnv.model('x_sale_order').browse(so3).read(['x_delivery_id']);
    const d3 = oneId(so3Row?.x_delivery_id);
    const [d3Line] = await salesEnv.model('x_sale_delivery_line').searchRead([['x_delivery_id', '=', d3]], ['id', 'x_move_id']);
    const line3 = oneId(d3Line?.id);
    const move3 = oneId(d3Line?.x_move_id);
    expect(move3).toBeGreaterThan(0);

    // Draft edit to 5: the stock move follows to 5, validation is refused (5 > ordered 3)
    await salesEnv.model('x_sale_delivery_line').browse(line3).write({ x_qty: 5 });
    const [mv5] = await salesEnv.model('x_stock_move').searchRead([['id', '=', move3]], ['x_qty']);
    expect(mv5?.x_qty).toBeCloseTo(5, 4);
    await expect(
      new ServerActionService(salesEnv).run('th_sales.delivery_validate', { model: 'x_sale_delivery', ids: [d3] }),
    ).rejects.toThrow(/exceeds the ordered quantity/i);
    const [d3Draft] = await salesEnv.model('x_sale_delivery').browse(d3).read(['x_state']);
    expect(d3Draft?.x_state).toBe('draft');

    // Back to 3: validates; COGS 300 at AVCO 100; delivered qty 3 on order line and invoice line
    await salesEnv.model('x_sale_delivery_line').browse(line3).write({ x_qty: 3 });
    await new ServerActionService(salesEnv).run('th_sales.delivery_validate', { model: 'x_sale_delivery', ids: [d3] });

    const [d3Done] = await salesEnv.model('x_sale_delivery').browse(d3).read(['x_state', 'x_gl_move_id']);
    expect(d3Done?.x_state).toBe('done');
    const gl3 = oneId(d3Done?.x_gl_move_id);
    expect(gl3).toBeGreaterThan(0);
    const glLines3 = await su.model('x_move_line').searchRead([['x_move_id', '=', gl3]], ['x_debit', 'x_credit']);
    const debit3 = glLines3.reduce((sum, l) => sum + Number(l.x_debit ?? 0), 0);
    const credit3 = glLines3.reduce((sum, l) => sum + Number(l.x_credit ?? 0), 0);
    expect(debit3).toBeCloseTo(300, 2);
    expect(credit3).toBeCloseTo(300, 2);

    const q3 = await quantOnStock();
    expect(q3?.x_qty).toBeCloseTo(3, 4);
    expect(q3?.x_value).toBeCloseTo(300, 2);

    const [so3Line] = await salesEnv.model('x_sale_order_line').searchRead([['x_order_id', '=', so3]], ['x_qty_delivered']);
    expect(so3Line?.x_qty_delivered).toBeCloseTo(3, 4);

    await new ServerActionService(salesEnv).run('th_sales.create_invoice', { model: 'x_sale_order', ids: [so3] });
    const [so3Inv] = await salesEnv.model('x_sale_order').browse(so3).read(['x_invoice_id']);
    const [inv3Line] = await salesEnv.model('x_sale_invoice_line').searchRead(
      [['x_invoice_id', '=', oneId(so3Inv?.x_invoice_id)]],
      ['x_qty', 'x_qty_delivered'],
    );
    expect(inv3Line?.x_qty).toBeCloseTo(3, 4);
    expect(inv3Line?.x_qty_delivered).toBeCloseTo(3, 4);
  });

  it('refuses to cancel a sales order whose delivery is already done', async () => {
    const [so1Id] = (await su.model('x_sale_order').search([['x_name', '=', 'QT-BR-001']], { limit: 1 })).ids;
    expect(so1Id).toBeGreaterThan(0);
    await expect(
      new ServerActionService(salesEnv).run('th_sales.cancel', { model: 'x_sale_order', ids: [so1Id!] }),
    ).rejects.toThrow(/delivery is already done/i);
    const [so1Row] = await salesEnv.model('x_sale_order').browse(so1Id!).read(['x_state']);
    expect(so1Row?.x_state).toBe('sale');

    // A draft order (no delivery yet) can still be cancelled
    const [draftSo] = (await salesEnv.model('x_sale_order').create({
      x_name: 'QT-BR-DRAFT',
      x_partner_id: partnerId,
      x_user_id: salesUid,
      ...(currencyId ? { x_currency_id: currencyId } : {}),
      x_company_id: companyId,
      x_line_ids: [{ op: 'create', values: { x_product_id: productId, x_name: 'Bridge Widget', x_qty: 1, x_uom_id: uomUnitId, x_price_unit: 250, x_company_id: companyId } }],
    })).ids;
    await new ServerActionService(salesEnv).run('th_sales.cancel', { model: 'x_sale_order', ids: [draftSo!] });
    const [draftRow] = await salesEnv.model('x_sale_order').browse(draftSo!).read(['x_state']);
    expect(draftRow?.x_state).toBe('cancel');
  });
});
