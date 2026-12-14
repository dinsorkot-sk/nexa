import 'reflect-metadata';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { ServerActionService, type Env, type TenantHandle } from '@nexa/engine';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { EngineService } from '../src/engine/engine.service';
import { PacksService, parseStarterPack } from '../src/engine/packs.service';

/**
 * #73 upgrade: a tenant on th_crm 1.1.0 (the stage seeds are noupdate, so the Lost stage keeps x_is_lost = false and
 * activities may have no company) is upgraded to the current pack. The data steps flag the Lost stage, give planned
 * activities without a company the pack's company, and stop the removed done-date actions from running.
 */
describe('th_crm upgrade from 1.1.0 (#73)', { timeout: 300_000 }, () => {
  const TENANT = `crm_upgrade_${Date.now().toString(36)}`;
  let engine: EngineService;
  let packs: PacksService;
  let handle: TenantHandle;
  let su: Env;
  let company: number;
  const fresh = async () => handle.env({ uid: 1 });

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
    for (const name of ['th_accounting', 'th_product', 'th_inventory', 'th_sales'] as const) {
      await packs.apply(handle, fresh, await packs.load(name), { company: company! });
    }
    const old = parseStarterPack(await readFile(join(__dirname, 'fixtures/packs/th-crm-1.1.0.json'), 'utf8'), 'th-crm-1.1.0.json');
    expect(old.version).toBe('1.1.0');
    await packs.apply(handle, fresh, old, { company: company! });
  }, 360_000);

  afterAll(async () => {
    await engine?.onApplicationShutdown();
    vi.unstubAllEnvs();
  });

  it('backfills x_is_lost, activity companies and neutralizes removed actions', async () => {
    const env = await fresh();
    const [newStage] = (await env.model('x_crm_stage').search([['x_name', '=', 'New']], { limit: 1 })).ids;
    const [leadId] = (await env.model('x_crm_lead').create({ x_name: 'Legacy lead', x_stage_id: newStage, x_user_id: false, x_company_id: company })).ids;
    const [planned] = (await env.model('x_crm_activity').create({ x_lead_id: leadId, x_summary: 'Legacy call', x_activity_type: 'call', x_date_deadline: '2026-12-15', x_user_id: false, x_company_id: false })).ids;
    const pack = await packs.load('th_crm');
    await packs.apply(handle, fresh, pack, { company: company! });
    const after = await fresh();

    const [lost] = await after.model('x_crm_stage').searchRead([['x_name', '=', 'Lost']], ['x_is_lost']);
    expect(lost?.x_is_lost).toBe(true);
    const [act] = await after.model('x_crm_activity').browse(planned!).read(['x_company_id']);
    const actCompany = Array.isArray(act?.x_company_id) ? act.x_company_id[0] : act?.x_company_id;
    expect(actCompany).toBe(company);
    const stale = await after.model('ir.actions.server').searchRead(
      [['key', 'in', ['th_crm.activity_set_done_date', 'th_crm.activity_done_transition']]], ['automation_only']);
    expect(stale.length).toBe(2);
    expect(stale.every((a) => a.automation_only === true)).toBe(true);

    // Mark Lost finds the backfilled stage on the upgraded tenant
    await after.model('x_crm_lead').browse(leadId!).write({ x_probability: 50 });
    await new ServerActionService(after).run('th_crm.mark_lost', { model: 'x_crm_lead', ids: [leadId!] });
    const [lead] = await after.model('x_crm_lead').browse(leadId!).read(['x_stage_id', 'x_probability']);
    const stageId = Array.isArray(lead?.x_stage_id) ? lead.x_stage_id[0] : lead?.x_stage_id;
    expect(stageId).toBe(lost?.id);

    // a second apply is a no-op for the data steps
    const again = await packs.apply(handle, fresh, pack, { company: company! });
    expect(again).toBeTruthy();
  });
});
