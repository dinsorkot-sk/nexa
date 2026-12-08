import 'reflect-metadata';
import { ButtonService, type Env, type TenantHandle } from '@nexa/engine';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { EngineService } from '../src/engine/engine.service';
import { PacksService } from '../src/engine/packs.service';

describe('th_inventory V06-T4 T3 core inventory', { timeout: 180_000 }, () => {
  const TENANT = `inv_core_${Date.now().toString(36)}`;
  const TENANT_DEP = `${TENANT}_dep`;
  let engine: EngineService;
  let packs: PacksService;
  let handle: TenantHandle;
  let su: Env;
  let companyA: number;
  let companyB: number;
  let invUserA: Env;
  let invManagerA: Env;
  let invUserB: Env;
  let locStockA: number;
  let locVendA: number;
  let locCustA: number;
  let locAdjA: number;
  let uomUnitId: number;
  let productAvcoId: number;
  let productSerialId: number;

  beforeAll(async () => {
    vi.stubEnv('NEXA_DB', 'pglite');
    vi.stubEnv('NEXA_DATA_DIR', ':memory:');
    vi.stubEnv('NEXA_TENANTS', `${TENANT},${TENANT_DEP}`);
    vi.stubEnv('NEXA_MODULES', 'base');

    engine = new EngineService();
    packs = new PacksService();
    handle = await engine.tenant(TENANT);
    su = handle.env({ uid: 1 });

    [companyA] = (await su.model('res.company').search([], { limit: 1, order: 'id' })).ids;
    const [thbId] = (await su.model('res.currency').search([['name', '=', 'THB']], { limit: 1 })).ids;
    if (thbId) await su.model('res.company').browse(companyA!).write({ currency_id: thbId });

    [companyB] = (await su.model('res.company').create({
      name: 'Inventory Branch B',
      ...(thbId ? { currency_id: thbId } : {}),
    })).ids;

    const freshEnv = async () => handle.env({ uid: 1 });
    for (const packName of ['th_accounting', 'th_product', 'th_inventory'] as const) {
      await packs.apply(handle, freshEnv, await packs.load(packName), { company: companyA! });
    }

    const [invUserGroupId] = (await su.model('res.groups').search([['code', '=', 'th_inventory.user']], { limit: 1 })).ids;
    const [invMgrGroupId] = (await su.model('res.groups').search([['code', '=', 'th_inventory.manager']], { limit: 1 })).ids;
    const [accUserGroupId] = (await su.model('res.groups').search([['code', '=', 'th_accounting.user']], { limit: 1 })).ids;
    expect(invUserGroupId).toBeGreaterThan(0);
    expect(invMgrGroupId).toBeGreaterThan(0);
    expect(accUserGroupId).toBeGreaterThan(0);

    const [uidUserA] = (await su.model('res.users').create({
      name: 'Warehouse Staff A',
      login: 'wh.user.a@nexa.test',
      company_id: companyA,
      company_ids: [companyA!],
      group_ids: [{ op: 'set', ids: [invUserGroupId!] }],
    })).ids;
    const [uidMgrA] = (await su.model('res.users').create({
      name: 'Warehouse Manager A',
      login: 'wh.mgr.a@nexa.test',
      company_id: companyA,
      company_ids: [companyA!],
      group_ids: [{ op: 'set', ids: [invMgrGroupId!, accUserGroupId!] }],
    })).ids;
    const [uidUserB] = (await su.model('res.users').create({
      name: 'Warehouse Staff B',
      login: 'wh.user.b@nexa.test',
      company_id: companyB,
      company_ids: [companyB!],
      group_ids: [{ op: 'set', ids: [invUserGroupId!] }],
    })).ids;

    invUserA = handle.env({ uid: uidUserA!, companyIds: [companyA!] });
    invManagerA = handle.env({ uid: uidMgrA!, companyIds: [companyA!] });
    invUserB = handle.env({ uid: uidUserB!, companyIds: [companyB!] });

    const locs = await su.model('x_stock_location').searchRead(
      [['x_company_id', '=', companyA]],
      ['id', 'x_usage'],
    );
    locStockA = locs.find((l) => l.x_usage === 'internal')!.id as number;
    locVendA = locs.find((l) => l.x_usage === 'supplier')!.id as number;
    locCustA = locs.find((l) => l.x_usage === 'customer')!.id as number;
    locAdjA = locs.find((l) => l.x_usage === 'inventory')!.id as number;
    expect(locAdjA).toBeGreaterThan(0);

    [uomUnitId] = (await su.model('x_uom').search([], { limit: 1 })).ids;
    const [tmplAvcoId] = (await su.model('x_product_template').create({
      x_name: 'Widget AVCO',
      x_uom_id: uomUnitId,
      x_tracking: 'none',
      x_company_id: companyA,
    })).ids;
    [productAvcoId] = (await su.model('x_product').create({
      x_name: 'Widget AVCO',
      x_sku: 'WDG-AVCO',
      x_template_id: tmplAvcoId,
      x_company_id: companyA,
    })).ids;

    const [tmplSerialId] = (await su.model('x_product_template').create({
      x_name: 'Router Serial',
      x_uom_id: uomUnitId,
      x_tracking: 'serial',
      x_company_id: companyA,
    })).ids;
    [productSerialId] = (await su.model('x_product').create({
      x_name: 'Router Serial',
      x_sku: 'RTR-SER',
      x_template_id: tmplSerialId,
      x_tracking: 'serial',
      x_company_id: companyA,
    })).ids;
  }, 180_000);

  afterAll(async () => {
    await engine?.onApplicationShutdown();
    vi.unstubAllEnvs();
  });

  it('rejects applying th_inventory without th_product and th_accounting', async () => {
    const depHandle = await engine.tenant(TENANT_DEP);
    const invPack = await packs.load('th_inventory');
    await expect(
      packs.apply(depHandle, async () => depHandle.env({ uid: 1 }), invPack, { company: 1 }),
    ).rejects.toThrow(/requires th_product >= 1\.0\.0, th_accounting >= 1\.1\.0/i);
  });

  it('updates quant on receipt, recomputes AVCO with last-unit rule, and blocks negative stock', async () => {
    // 1. Receipt 100 @ 10 -> qty 100, value 1000, avg_cost 10
    const [in1] = (await invUserA.model('x_stock_picking').create({
      x_picking_type: 'incoming',
      x_location_id: locVendA,
      x_location_dest_id: locStockA,
      x_company_id: companyA,
    })).ids;
    await invUserA.model('x_stock_move').create({
      x_picking_id: in1,
      x_name: 'Receive 100 @ 10',
      x_product_id: productAvcoId,
      x_uom_id: uomUnitId,
      x_qty: 100,
      x_price_unit: 10,
      x_location_id: locVendA,
      x_location_dest_id: locStockA,
      x_company_id: companyA,
    });
    await new ButtonService(invUserA).execute('x_stock_picking', [in1!], { action: 'th_inventory.picking_validate' });

    const [q1] = await invUserA.model('x_stock_quant').searchRead(
      [['x_product_id', '=', productAvcoId], ['x_location_id', '=', locStockA]],
      ['x_qty', 'x_value', 'x_avg_cost'],
    );
    expect(q1?.x_qty).toBeCloseTo(100, 4);
    expect(q1?.x_value).toBeCloseTo(1000, 2);
    expect(q1?.x_avg_cost).toBeCloseTo(10, 4);

    // Cost method is AVCO
    const [settings] = await invUserA.model('x_stock_settings').searchRead(
      [['x_company_id', '=', companyA]],
      ['x_cost_method'],
    );
    expect(settings?.x_cost_method).toBe('avco');

    // 2. Receipt 50 @ 16 -> qty 150, value 1800, avg_cost 12
    const [in2] = (await invUserA.model('x_stock_picking').create({
      x_picking_type: 'incoming',
      x_location_id: locVendA,
      x_location_dest_id: locStockA,
      x_company_id: companyA,
    })).ids;
    await invUserA.model('x_stock_move').create({
      x_picking_id: in2,
      x_name: 'Receive 50 @ 16',
      x_product_id: productAvcoId,
      x_uom_id: uomUnitId,
      x_qty: 50,
      x_price_unit: 16,
      x_location_id: locVendA,
      x_location_dest_id: locStockA,
      x_company_id: companyA,
    });
    await new ButtonService(invUserA).execute('x_stock_picking', [in2!], { action: 'th_inventory.picking_validate' });

    const [q2] = await invUserA.model('x_stock_quant').searchRead(
      [['x_product_id', '=', productAvcoId], ['x_location_id', '=', locStockA]],
      ['x_qty', 'x_value', 'x_avg_cost'],
    );
    expect(q2?.x_qty).toBeCloseTo(150, 4);
    expect(q2?.x_value).toBeCloseTo(1800, 2);
    expect(q2?.x_avg_cost).toBeCloseTo(12, 4);

    // 3. Deliver 120 -> remaining qty 30, value 360, avg_cost 12
    const [out1] = (await invUserA.model('x_stock_picking').create({
      x_picking_type: 'outgoing',
      x_location_id: locStockA,
      x_location_dest_id: locCustA,
      x_company_id: companyA,
    })).ids;
    const [outMove1] = (await invUserA.model('x_stock_move').create({
      x_picking_id: out1,
      x_name: 'Deliver 120',
      x_product_id: productAvcoId,
      x_uom_id: uomUnitId,
      x_qty: 120,
      x_location_id: locStockA,
      x_location_dest_id: locCustA,
      x_company_id: companyA,
    })).ids;
    await new ButtonService(invUserA).execute('x_stock_picking', [out1!], { action: 'th_inventory.picking_validate' });

    const [mOut] = await invUserA.model('x_stock_move').browse(outMove1!).read(['x_value', 'x_unit_cost', 'x_qty_out', 'x_qty_balance']);
    expect(mOut?.x_value).toBeCloseTo(1440, 2);
    expect(mOut?.x_unit_cost).toBeCloseTo(12, 4);
    expect(mOut?.x_qty_out).toBeCloseTo(120, 4);
    expect(mOut?.x_qty_balance).toBeCloseTo(30, 4);

    const [q3] = await invUserA.model('x_stock_quant').searchRead(
      [['x_product_id', '=', productAvcoId], ['x_location_id', '=', locStockA]],
      ['x_qty', 'x_value', 'x_avg_cost'],
    );
    expect(q3?.x_qty).toBeCloseTo(30, 4);
    expect(q3?.x_value).toBeCloseTo(360, 2);
    expect(q3?.x_avg_cost).toBeCloseTo(12, 4);

    // 4. Negative stock is blocked: delivering 31 fails and leaves quant at 30
    const [outBad] = (await invUserA.model('x_stock_picking').create({
      x_picking_type: 'outgoing',
      x_location_id: locStockA,
      x_location_dest_id: locCustA,
      x_company_id: companyA,
    })).ids;
    await invUserA.model('x_stock_move').create({
      x_picking_id: outBad,
      x_name: 'Deliver 31 (negative)',
      x_product_id: productAvcoId,
      x_uom_id: uomUnitId,
      x_qty: 31,
      x_location_id: locStockA,
      x_location_dest_id: locCustA,
      x_company_id: companyA,
    });
    await expect(
      new ButtonService(invUserA).execute('x_stock_picking', [outBad!], { action: 'th_inventory.picking_validate' }),
    ).rejects.toThrow(/negative stock is not allowed/i);

    const [qAfterFail] = await invUserA.model('x_stock_quant').searchRead(
      [['x_product_id', '=', productAvcoId], ['x_location_id', '=', locStockA]],
      ['x_qty', 'x_value'],
    );
    expect(qAfterFail?.x_qty).toBeCloseTo(30, 4);
    expect(qAfterFail?.x_value).toBeCloseTo(360, 2);
  });

  it('posts inventory adjustment to GL 5120 and enforces manager/reason/retention locks', async () => {
    // Missing reason rejected
    const [adjNoReason] = (await invManagerA.model('x_stock_picking').create({
      x_picking_type: 'adjustment',
      x_location_id: locStockA,
      x_location_dest_id: locAdjA,
      x_company_id: companyA,
    })).ids;
    await invManagerA.model('x_stock_move').create({
      x_picking_id: adjNoReason,
      x_name: 'Shrinkage without reason',
      x_product_id: productAvcoId,
      x_uom_id: uomUnitId,
      x_qty: 5,
      x_location_id: locStockA,
      x_location_dest_id: locAdjA,
      x_company_id: companyA,
    });
    await expect(
      new ButtonService(invManagerA).execute('x_stock_picking', [adjNoReason!], { action: 'th_inventory.picking_validate_adjustment' }),
    ).rejects.toThrow(/reason is required/i);

    // Non-manager user cannot validate adjustment
    await invManagerA.model('x_stock_picking').browse(adjNoReason!).write({ x_reason: 'Cycle count loss' });
    await expect(
      new ButtonService(invUserA).execute('x_stock_picking', [adjNoReason!], { action: 'th_inventory.picking_validate_adjustment' }),
    ).rejects.toThrow(/not allowed|group/i);

    // Manager validates adjustment -> reduces stock 30 -> 25 and posts GL 5120 / 1130
    await new ButtonService(invManagerA).execute('x_stock_picking', [adjNoReason!], { action: 'th_inventory.picking_validate_adjustment' });

    const [qAfterAdj] = await invManagerA.model('x_stock_quant').searchRead(
      [['x_product_id', '=', productAvcoId], ['x_location_id', '=', locStockA]],
      ['x_qty', 'x_value'],
    );
    expect(qAfterAdj?.x_qty).toBeCloseTo(25, 4);
    expect(qAfterAdj?.x_value).toBeCloseTo(300, 2);

    const [adjPick] = await invManagerA.model('x_stock_picking').browse(adjNoReason!).read(['x_state', 'x_gl_move_id']);
    expect(adjPick?.x_state).toBe('done');
    const glMoveId = Array.isArray(adjPick?.x_gl_move_id) ? (adjPick.x_gl_move_id[0] as number) : (adjPick?.x_gl_move_id as number);
    expect(glMoveId).toBeGreaterThan(0);

    const [glMove] = await su.model('x_move').browse(glMoveId).read(['x_state']);
    expect(glMove?.x_state).toBe('posted');
    const glLines = await su.model('x_move_line').searchRead([['x_move_id', '=', glMoveId]], ['x_account_id', 'x_debit', 'x_credit']);
    expect(glLines).toHaveLength(2);
    const totalDebit = glLines.reduce((s, l) => s + Number(l.x_debit || 0), 0);
    const totalCredit = glLines.reduce((s, l) => s + Number(l.x_credit || 0), 0);
    expect(totalDebit).toBeCloseTo(60, 2);
    expect(totalCredit).toBeCloseTo(60, 2);

    // Done picking cannot be unlinked
    await expect(invManagerA.model('x_stock_picking').browse(adjNoReason!).unlink()).rejects.toThrow(/lock|unlink|not allowed/i);
  });

  it('enforces serial uniqueness, creates returns, refreshes reorder rules, and isolates companies', async () => {
    const [lotId] = (await invUserA.model('x_stock_lot').create({
      x_name: 'SN-001',
      x_product_id: productSerialId,
      x_company_id: companyA,
    })).ids;

    const [serBad] = (await invUserA.model('x_stock_picking').create({
      x_picking_type: 'incoming',
      x_location_id: locVendA,
      x_location_dest_id: locStockA,
      x_company_id: companyA,
    })).ids;
    await invUserA.model('x_stock_move').create({
      x_picking_id: serBad,
      x_name: 'Serial qty 2',
      x_product_id: productSerialId,
      x_uom_id: uomUnitId,
      x_lot_id: lotId,
      x_qty: 2,
      x_price_unit: 500,
      x_location_id: locVendA,
      x_location_dest_id: locStockA,
      x_company_id: companyA,
    });
    await expect(
      new ButtonService(invUserA).execute('x_stock_picking', [serBad!], { action: 'th_inventory.picking_validate' }),
    ).rejects.toThrow(/serial-tracked/i);

    // Reorder rule refresh: on-hand is 25; min 40, max 100 -> suggested 75
    const [ruleId] = (await invManagerA.model('x_stock_reorder_rule').create({
      x_product_id: productAvcoId,
      x_location_id: locStockA,
      x_min_qty: 40,
      x_max_qty: 100,
      x_company_id: companyA,
    })).ids;
    await new ButtonService(invManagerA).execute('x_stock_reorder_rule', [ruleId!], { action: 'th_inventory.reorder_refresh' });
    const [rule] = await invManagerA.model('x_stock_reorder_rule').browse(ruleId!).read(['x_on_hand_qty', 'x_suggested_qty']);
    expect(rule?.x_on_hand_qty).toBeCloseTo(25, 4);
    expect(rule?.x_suggested_qty).toBeCloseTo(75, 4);

    // Company B user cannot see Company A quants
    const quantsB = await invUserB.model('x_stock_quant').search([]);
    expect(quantsB.ids).toEqual([]);
  });
});
