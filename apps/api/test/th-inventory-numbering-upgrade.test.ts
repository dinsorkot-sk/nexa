import 'reflect-metadata';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { ButtonService, type Env, type TenantHandle } from '@nexa/engine';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { EngineService } from '../src/engine/engine.service';
import { PacksService, parseStarterPack } from '../src/engine/packs.service';

/**
 * #67 L3 upgrade: a tenant on th_inventory 2.1.0 keeps `x_stock_picking.x_name` with the default
 * `sequence_next('th_inventory.wh_in')` (an existing field definition is never changed on upgrade). After upgrading,
 * confirm/validate replace that provisional WH/IN name with the per-type number, and a rolled-back transition does not
 * consume a no_gap number.
 */
describe('th_inventory per-type numbering after upgrade from 2.1.0 (#67)', { timeout: 300_000 }, () => {
  const TENANT = `inv_num_upg_${Date.now().toString(36)}`;
  let engine: EngineService;
  let packs: PacksService;
  let handle: TenantHandle;
  let su: Env;
  let company: number;
  let locStock: number;
  let locVend: number;
  let locCust: number;
  let uom: number;
  let product: number;
  const fresh = async () => handle.env({ uid: 1, ...(company ? { companyIds: [company] } : {}) });

  beforeAll(async () => {
    vi.stubEnv('NEXA_DB', 'pglite');
    vi.stubEnv('NEXA_DATA_DIR', ':memory:');
    vi.stubEnv('NEXA_TENANTS', TENANT);
    vi.stubEnv('NEXA_MODULES', 'base');
    engine = new EngineService();
    packs = new PacksService();
    handle = await engine.tenant(TENANT);
    su = handle.env({ uid: 1 });
    [company] = (await su.model('res.company').search([], { limit: 1, order: 'id' })).ids;
    for (const name of ['th_accounting', 'th_product'] as const) {
      await packs.apply(handle, fresh, await packs.load(name), { company: company! });
    }
    const old = parseStarterPack(await readFile(join(__dirname, 'fixtures/packs/th-inventory-2.1.0.json'), 'utf8'), 'th-inventory-2.1.0.json');
    expect(old.version).toBe('2.1.0');
    await packs.apply(handle, fresh, old, { company: company! });

    const locs = await su.model('x_stock_location').searchRead([['x_company_id', '=', company]], ['id', 'x_usage']);
    locStock = locs.find((l) => l.x_usage === 'internal')!.id as number;
    locVend = locs.find((l) => l.x_usage === 'supplier')!.id as number;
    locCust = locs.find((l) => l.x_usage === 'customer')!.id as number;
    [uom] = (await su.model('x_uom').search([], { limit: 1 })).ids;
    const [tmpl] = (await su.model('x_product_template').create({ x_name: 'Upgrade Item', x_uom_id: uom, x_tracking: 'none', x_company_id: company })).ids;
    [product] = (await su.model('x_product').create({ x_name: 'Upgrade Item', x_sku: 'UPG-1', x_template_id: tmpl, x_company_id: company })).ids;
  }, 360_000);

  afterAll(async () => {
    await engine?.onApplicationShutdown();
    vi.unstubAllEnvs();
  });

  const picking = async (env: Env, type: string, from: number, to: number, qty: number) => {
    const [id] = (await env.model('x_stock_picking').create({ x_picking_type: type, x_location_id: from, x_location_dest_id: to, x_company_id: company })).ids;
    await env.model('x_stock_move').create({
      x_picking_id: id, x_name: `${type} ${qty}`, x_product_id: product, x_uom_id: uom, x_qty: qty, x_price_unit: 10,
      x_location_id: from, x_location_dest_id: to, x_company_id: company,
    });
    return id!;
  };
  const nameOf = async (id: number) => String((await (await fresh()).model('x_stock_picking').browse(id).read(['x_name']))[0]?.x_name);

  it('numbers transfers per type on the upgraded tenant and rolls back the number with the transition', async () => {
    // a draft outgoing transfer created before the upgrade carries the provisional WH/IN default
    const draftOut = await picking(await fresh(), 'outgoing', locStock, locCust, 2);
    expect(await nameOf(draftOut)).toMatch(/^WH\/IN\//);

    await packs.apply(handle, fresh, await packs.load('th_inventory'), { company: company! });

    const receipt = await picking(await fresh(), 'incoming', locVend, locStock, 10);
    const receiptName = await nameOf(receipt);
    await new ButtonService(await fresh()).execute('x_stock_picking', [receipt], { action: 'th_inventory.picking_validate' });
    expect(await nameOf(receipt)).toBe(receiptName); // receipts keep their WH/IN number

    await new ButtonService(await fresh()).execute('x_stock_picking', [draftOut], { action: 'th_inventory.picking_confirm' });
    const outName = await nameOf(draftOut);
    expect(outName).toMatch(/^WH\/OUT\//);
    await new ButtonService(await fresh()).execute('x_stock_picking', [draftOut], { action: 'th_inventory.picking_validate' });
    expect(await nameOf(draftOut)).toBe(outName); // validate keeps the number given at confirm

    const internal = await picking(await fresh(), 'internal', locStock, locStock, 1);
    await new ButtonService(await fresh()).execute('x_stock_picking', [internal], { action: 'th_inventory.picking_confirm' });
    expect(await nameOf(internal)).toMatch(/^WH\/INT\//);

    // a transition rolled back by a later failure does not consume the no_gap number
    const rolled = await picking(await fresh(), 'outgoing', locStock, locCust, 1);
    await expect((await fresh()).transaction(async (tx) => {
      await new ButtonService(tx).execute('x_stock_picking', [rolled], { action: 'th_inventory.picking_confirm' });
      throw new Error('later step failed');
    })).rejects.toThrow('later step failed');
    expect(await nameOf(rolled)).toMatch(/^WH\/IN\//);
    await new ButtonService(await fresh()).execute('x_stock_picking', [rolled], { action: 'th_inventory.picking_confirm' });
    const seq = (n: string) => Number(n.split('/').pop());
    expect(seq(await nameOf(rolled))).toBe(seq(outName) + 1);
  });
});
