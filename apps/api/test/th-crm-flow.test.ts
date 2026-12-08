import 'reflect-metadata';
import { ServerActionService, type Env, type TenantHandle } from '@nexa/engine';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { EngineService } from '../src/engine/engine.service';
import { PacksService } from '../src/engine/packs.service';

describe('th_crm V06-T5 pipeline depth', { timeout: 120_000 }, () => {
  const TENANT = `crm_flow_${Date.now().toString(36)}`;
  let engine: EngineService;
  let packs: PacksService;
  let handle: TenantHandle;
  let su: Env;
  let companyA: number;
  let companyB: number;
  let crmGroupId: number;
  let baseGroupId: number;
  let crmUserA: Env;
  let crmUserB: Env;
  let nonCrmUserA: Env;
  let partnerId: number;
  let stageNewId: number;
  let stageLostId: number;

  beforeAll(async () => {
    vi.stubEnv('NEXA_DB', 'pglite');
    vi.stubEnv('NEXA_DATA_DIR', ':memory:');
    vi.stubEnv('NEXA_TENANTS', TENANT);
    vi.stubEnv('NEXA_MODULES', 'base');

    engine = new EngineService();
    packs = new PacksService();
    handle = await engine.tenant(TENANT);
    su = handle.env({ uid: 1 });

    [companyA] = (await su.model('res.company').search([], { limit: 1, order: 'id' })).ids;
    const [thbId] = (await su.model('res.currency').search([['name', '=', 'THB']], { limit: 1 })).ids;
    if (thbId) await su.model('res.company').browse(companyA!).write({ currency_id: thbId });

    [companyB] = (await su.model('res.company').create({
      name: 'Other Company Ltd.',
      ...(thbId ? { currency_id: thbId } : {}),
    })).ids;

    const freshEnv = async () => handle.env({ uid: 1 });
    for (const packName of ['th_sales', 'th_crm'] as const) {
      const pack = await packs.load(packName);
      await packs.apply(handle, freshEnv, pack, { company: companyA! });
    }

    [crmGroupId] = (await su.model('res.groups').search([['code', '=', 'th_crm.user']], { limit: 1 })).ids;
    expect(crmGroupId).toBeGreaterThan(0);
    [baseGroupId] = (await su.model('res.groups').search([['code', '=', 'base.group_user']], { limit: 1 })).ids;
    expect(baseGroupId).toBeGreaterThan(0);

    const [uidA] = (await su.model('res.users').create({
      name: 'CRM Rep A',
      login: 'crm.a@nexa.test',
      company_id: companyA,
      company_ids: [companyA!],
      group_ids: [{ op: 'set', ids: [crmGroupId!] }],
    })).ids;
    const [uidB] = (await su.model('res.users').create({
      name: 'CRM Rep B',
      login: 'crm.b@nexa.test',
      company_id: companyB,
      company_ids: [companyB!],
      group_ids: [{ op: 'set', ids: [crmGroupId!] }],
    })).ids;
    const [uidNoCrm] = (await su.model('res.users').create({
      name: 'Warehouse Clerk',
      login: 'nocrm@nexa.test',
      company_id: companyA,
      company_ids: [companyA!],
      group_ids: [{ op: 'set', ids: [baseGroupId!] }],
    })).ids;

    crmUserA = handle.env({ uid: uidA!, companyIds: [companyA!] });
    crmUserB = handle.env({ uid: uidB!, companyIds: [companyB!] });
    nonCrmUserA = handle.env({ uid: uidNoCrm!, companyIds: [companyA!] });

    [partnerId] = (await su.model('res.partner').create({ name: 'Bangkok Retail Co.', email: 'buyer@bkk.test' })).ids;
    [stageNewId] = (await su.model('x_crm_stage').search([['x_name', '=', 'New']], { limit: 1 })).ids;
    [stageLostId] = (await su.model('x_crm_stage').search([['x_name', '=', 'Lost']], { limit: 1 })).ids;
    expect(stageNewId).toBeGreaterThan(0);
    expect(stageLostId).toBeGreaterThan(0);
  }, 180_000);

  afterAll(async () => {
    await engine?.onApplicationShutdown();
    vi.unstubAllEnvs();
  });

  it('computes lead score and weighted revenue, enforces constraints, and converts lead to opportunity', async () => {
    const [leadId] = (await crmUserA.model('x_crm_lead').create({
      x_name: 'Inbound Website Inquiry',
      x_type: 'lead',
      x_stage_id: stageNewId,
      x_priority: '0',
      x_expected_revenue: 0,
      x_probability: 10,
      x_company_id: companyA,
    })).ids;

    const [initial] = await crmUserA.model('x_crm_lead').browse(leadId!).read(['x_score', 'x_weighted_revenue', 'x_type']);
    expect(initial?.x_score).toBe(0);
    expect(initial?.x_weighted_revenue).toBeCloseTo(0, 2);
    expect(initial?.x_type).toBe('lead');

    await crmUserA.model('x_crm_lead').browse(leadId!).write({
      x_partner_id: partnerId,
      x_email: 'buyer@bkk.test',
      x_expected_revenue: 100000,
      x_probability: 40,
      x_date_deadline: '2026-12-31',
      x_priority: '3',
    });

    const [scored] = await crmUserA.model('x_crm_lead').browse(leadId!).read(['x_score', 'x_weighted_revenue']);
    expect(scored?.x_score).toBe(100);
    expect(scored?.x_weighted_revenue).toBeCloseTo(40000, 2);

    await expect(crmUserA.model('x_crm_lead').browse(leadId!).write({ x_expected_revenue: -50 }))
      .rejects.toThrow(/revenue|positive/i);
    await expect(crmUserA.model('x_crm_lead').browse(leadId!).write({ x_probability: 120 }))
      .rejects.toThrow(/probability/i);

    await new ServerActionService(crmUserA).run('th_crm.convert_to_opportunity', {
      model: 'x_crm_lead',
      ids: [leadId!],
    });
    const [converted] = await crmUserA.model('x_crm_lead').browse(leadId!).read(['x_type']);
    expect(converted?.x_type).toBe('opportunity');
  });

  it('schedules activities, enforces lifecycle transitions/locks, and rejects cross-company links', async () => {
    const [oppId] = (await crmUserA.model('x_crm_lead').create({
      x_name: 'ERP Rollout Deal',
      x_partner_id: partnerId,
      x_stage_id: stageNewId,
      x_company_id: companyA,
    })).ids;

    const [actId] = (await crmUserA.model('x_crm_activity').create({
      x_lead_id: oppId,
      x_summary: 'Discovery call with CFO',
      x_activity_type: 'call',
      x_date_deadline: '2026-12-15',
      x_company_id: companyA,
    })).ids;

    await expect(crmUserA.model('x_crm_activity').browse(actId!).write({ x_state: 'done' }))
      .rejects.toThrow(/transition/i);

    const [uidAB] = (await su.model('res.users').create({
      name: 'CRM Multi-Company',
      login: 'crm.ab@nexa.test',
      company_id: companyA,
      company_ids: [companyA!, companyB!],
      group_ids: [{ op: 'set', ids: [crmGroupId!] }],
    })).ids;
    const crmUserAB = handle.env({ uid: uidAB!, companyIds: [companyA!, companyB!] });
    await expect(crmUserAB.model('x_crm_activity').create({
      x_lead_id: oppId,
      x_summary: 'Mismatched company activity',
      x_activity_type: 'todo',
      x_date_deadline: '2026-12-15',
      x_company_id: companyB,
    })).rejects.toThrow(/company/i);

    await new ServerActionService(crmUserA).run('th_crm.activity_mark_done', {
      model: 'x_crm_activity',
      ids: [actId!],
    });
    const [doneAct] = await crmUserA.model('x_crm_activity').browse(actId!).read(['x_state', 'x_done_date']);
    expect(doneAct?.x_state).toBe('done');
    expect(doneAct?.x_done_date).toBeTruthy();

    await expect(crmUserA.model('x_crm_activity').browse(actId!).write({ x_summary: 'Tampered' }))
      .rejects.toThrow(/lock|frozen|read-only/i);

    const [act2Id] = (await crmUserA.model('x_crm_activity').create({
      x_lead_id: oppId,
      x_summary: 'Follow-up demo',
      x_activity_type: 'meeting',
      x_date_deadline: '2026-12-20',
      x_company_id: companyA,
    })).ids;
    await new ServerActionService(crmUserA).run('th_crm.activity_cancel', {
      model: 'x_crm_activity',
      ids: [act2Id!],
    });
    const [cancelledAct] = await crmUserA.model('x_crm_activity').browse(act2Id!).read(['x_state']);
    expect(cancelledAct?.x_state).toBe('cancelled');
    await expect(crmUserA.model('x_crm_activity').browse(act2Id!).write({ x_summary: 'Reopen' }))
      .rejects.toThrow(/lock|frozen|read-only/i);
  });

  it('creates a draft x_sale_order quotation from an opportunity and rejects invalid states', async () => {
    const [noPartnerOppId] = (await crmUserA.model('x_crm_lead').create({
      x_name: 'Missing Customer Deal',
      x_stage_id: stageNewId,
      x_company_id: companyA,
    })).ids;
    await expect(new ServerActionService(crmUserA).run('th_crm.create_quotation', {
      model: 'x_crm_lead',
      ids: [noPartnerOppId!],
    })).rejects.toThrow(/customer/i);

    const [lostOppId] = (await crmUserA.model('x_crm_lead').create({
      x_name: 'Lost Deal',
      x_partner_id: partnerId,
      x_stage_id: stageLostId,
      x_company_id: companyA,
    })).ids;
    await expect(new ServerActionService(crmUserA).run('th_crm.create_quotation', {
      model: 'x_crm_lead',
      ids: [lostOppId!],
    })).rejects.toThrow(/lost/i);

    const [oppId] = (await crmUserA.model('x_crm_lead').create({
      x_name: 'Annual Support Contract',
      x_type: 'lead',
      x_partner_id: partnerId,
      x_stage_id: stageNewId,
      x_company_id: companyA,
    })).ids;

    await new ServerActionService(crmUserA).run('th_crm.create_quotation', {
      model: 'x_crm_lead',
      ids: [oppId!],
    });

    const [linkedOpp] = await crmUserA.model('x_crm_lead').browse(oppId!).read(['x_quotation_id', 'x_type']);
    const quotationId = Array.isArray(linkedOpp?.x_quotation_id)
      ? (linkedOpp.x_quotation_id[0] as number)
      : (linkedOpp?.x_quotation_id as number);
    expect(quotationId).toBeGreaterThan(0);
    expect(linkedOpp?.x_type).toBe('opportunity');

    const [quote] = await crmUserA.model('x_sale_order').browse(quotationId).read(['x_state', 'x_partner_id', 'x_note', 'x_company_id']);
    expect(quote?.x_state).toBe('draft');
    const qPartner = Array.isArray(quote?.x_partner_id) ? quote.x_partner_id[0] : quote?.x_partner_id;
    const qCompany = Array.isArray(quote?.x_company_id) ? quote.x_company_id[0] : quote?.x_company_id;
    expect(qPartner).toBe(partnerId);
    expect(qCompany).toBe(companyA);
    expect(quote?.x_note).toBe('Annual Support Contract');

    await expect(new ServerActionService(crmUserA).run('th_crm.create_quotation', {
      model: 'x_crm_lead',
      ids: [oppId!],
    })).rejects.toThrow(/already created/i);
  });

  it('denies users without th_crm.user group and isolates records across companies', async () => {
    const [oppAId] = (await crmUserA.model('x_crm_lead').create({
      x_name: 'Company A Confidential Deal',
      x_partner_id: partnerId,
      x_stage_id: stageNewId,
      x_company_id: companyA,
    })).ids;
    const [actAId] = (await crmUserA.model('x_crm_activity').create({
      x_lead_id: oppAId,
      x_summary: 'Company A Private Call',
      x_activity_type: 'call',
      x_date_deadline: '2026-12-18',
      x_company_id: companyA,
    })).ids;

    // User without th_crm.user group is denied
    await expect(nonCrmUserA.model('x_crm_lead').search([])).rejects.toThrow(/not allowed/i);
    await expect(nonCrmUserA.model('x_crm_lead').create({
      x_name: 'Unauthorized Lead',
      x_stage_id: stageNewId,
      x_company_id: companyA,
    })).rejects.toThrow(/not allowed/i);
    await expect(nonCrmUserA.model('x_crm_activity').search([])).rejects.toThrow(/not allowed/i);

    // User from another company cannot see or modify Company A records
    const visibleLeadsB = await crmUserB.model('x_crm_lead').search([['id', '=', oppAId!]]);
    expect(visibleLeadsB.ids).toEqual([]);
    const visibleActsB = await crmUserB.model('x_crm_activity').search([['id', '=', actAId!]]);
    expect(visibleActsB.ids).toEqual([]);
    await expect(crmUserB.model('x_crm_lead').browse(oppAId!).write({ x_name: 'Cross-company edit' }))
      .rejects.toThrow(/not allowed|access|rule|denied|permission|not found/i);
  });
});
