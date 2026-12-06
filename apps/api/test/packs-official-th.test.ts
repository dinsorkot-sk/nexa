import 'reflect-metadata';
import type { TenantHandle } from '@nexa/engine';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { EngineService } from '../src/engine/engine.service';
import { PacksService } from '../src/engine/packs.service';

const OFFICIAL_TH_PACKS = [
  'th_accounting',
  'th_sales',
  'th_crm',
  'th_purchasing',
  'th_inventory',
] as const;

describe('Official Thai starter packs', { timeout: 120_000 }, () => {
  const TENANT = `official_th_${Date.now().toString(36)}`;
  let engine: EngineService;
  let packs: PacksService;
  let handle: TenantHandle;
  let mainCompanyId: number;

  beforeAll(async () => {
    vi.stubEnv('NEXA_DB', 'pglite');
    vi.stubEnv('NEXA_DATA_DIR', ':memory:');
    vi.stubEnv('NEXA_TENANTS', TENANT);
    vi.stubEnv('NEXA_MODULES', 'base');

    engine = new EngineService();
    packs = new PacksService();
    handle = await engine.tenant(TENANT);
    const env = handle.env({ uid: 1 });
    const companies = await env.model('res.company').search([], { limit: 1, order: 'id' });
    expect(companies.ids.length).toBeGreaterThan(0);
    mainCompanyId = companies.ids[0]!;
  }, 120_000);

  afterAll(async () => {
    await engine?.onApplicationShutdown();
    vi.unstubAllEnvs();
  });

  it('PacksService.list() finds all 5 official Thai packs', async () => {
    const listed = await packs.list();
    const names = listed.map((p) => p.name);
    for (const expected of OFFICIAL_TH_PACKS) {
      expect(names).toContain(expected);
    }
  });

  it('applies all 5 official Thai packs cleanly to a fresh tenant', async () => {
    const freshEnv = async () => handle.env({ uid: 1 });

    for (const name of OFFICIAL_TH_PACKS) {
      const pack = await packs.load(name);
      const result = await packs.apply(handle, freshEnv, pack, { company: mainCompanyId });
      expect(result.pack).toBe(name);
      expect(result.created.models).toBeGreaterThan(0);
      expect(result.created.fields).toBeGreaterThan(0);
      expect(result.created.records).toBeGreaterThan(0);
      expect(result.created.menus).toBeGreaterThan(0);
      expect(result.created.views).toBeGreaterThan(0);
    }
  }, 240_000);

  it('re-applies an official Thai pack idempotently', async () => {
    const freshEnv = async () => handle.env({ uid: 1 });
    const pack = await packs.load('th_accounting');
    const result = await packs.apply(handle, freshEnv, pack, { company: mainCompanyId });

    expect(result.pack).toBe('th_accounting');
    expect(result.created).toEqual({
      models: 0,
      fields: 0,
      records: 0,
      menus: 0,
      views: 0,
    });
    expect(result.unchanged).toBeGreaterThan(0);
  });

  it('applies th_inventory on a fresh tenant as a non-superuser Settings admin', async () => {
    const t2 = `inv_admin_${Date.now().toString(36)}`;
    vi.stubEnv('NEXA_TENANTS', `${TENANT},${t2}`);
    const e2 = new EngineService();
    try {
      const h2 = await e2.tenant(t2);
      const su = h2.env({ uid: 1 });
      const [cid] = (await su.model('res.company').search([], { limit: 1 })).ids;
      const [gid] = (await su.model('res.groups').search([['code', '=', 'base.group_system']])).ids;
      const [uid] = (await su.model('res.users').create({
        name: 'Admin',
        login: 'admin2@test.co',
        company_id: cid,
        company_ids: [cid!],
        group_ids: gid !== undefined ? [gid] : [],
      })).ids;
      const adminEnv = async () => e2.env(t2, uid!, [cid!]);
      const pack = await packs.load('th_inventory');
      const res = await packs.apply(h2, adminEnv, pack, { company: cid! });
      expect(res.pack).toBe('th_inventory');
    } finally {
      await e2.onApplicationShutdown();
    }
  }, 120_000);

  it('supports accounting core: COA, journals, double-entry posting, lock dates, and fiscal years', async () => {
    const env = handle.env({ uid: 1 });
    const [company] = await env.model('res.company').browse([mainCompanyId]).read(['currency_id']);
    const currencyId = company!.currency_id as number;

    const accounts = await env.model('x_account').searchRead([['x_company_id', '=', mainCompanyId]], ['x_code', 'x_type']);
    expect(accounts.length).toBeGreaterThanOrEqual(14);
    expect(accounts.map((a) => a.x_code)).toEqual(expect.arrayContaining(['1100', '1110', '1120', '2100', '3100', '4100', '5100', '5200']));

    const journals = await env.model('x_journal').searchRead([['x_company_id', '=', mainCompanyId]], ['x_code', 'x_type']);
    expect(journals.map((j) => j.x_code)).toEqual(expect.arrayContaining(['SAL', 'PUR', 'BNK', 'CSH', 'MISC']));

    const miscJournal = journals.find((j) => j.x_code === 'MISC')!;
    const cashAcc = accounts.find((a) => a.x_code === '1100')!;
    const expAcc = accounts.find((a) => a.x_code === '5200')!;

    // Unbalanced journal entry must be rejected
    const badMove = await env.model('x_move').create({
      x_move_type: 'entry',
      x_company_id: mainCompanyId,
      x_currency_id: currencyId,
      x_company_currency_id: currencyId,
      x_journal_id: miscJournal.id,
      x_date: '2026-07-05',
      x_line_ids: [
        { op: 'create', values: { x_name: 'Office supplies', x_account_id: expAcc.id, x_debit: 500, x_credit: 0, x_currency_id: currencyId, x_company_currency_id: currencyId, x_company_id: mainCompanyId, x_amount_currency: 500 } },
        { op: 'create', values: { x_name: 'Petty cash', x_account_id: cashAcc.id, x_debit: 0, x_credit: 400, x_currency_id: currencyId, x_company_currency_id: currencyId, x_company_id: mainCompanyId, x_amount_currency: -400 } },
      ],
    });
    await expect(env.model('x_move').browse(badMove.ids).call('x_state')).rejects.toThrow();
    const { ButtonService } = await import('@nexa/engine');
    await expect(new ButtonService(env).execute('x_move', badMove.ids, { action: 'th_accounting.move_post' }))
      .rejects.toThrow(/Unbalanced entry/);

    // Lock dates: hard lock 2026-06-30 blocks posting 2026-06-15, allows 2026-07-05
    await env.model('res.company').browse([mainCompanyId]).write({ x_fiscalyear_lock_date: '2026-06-30' });
    const lockedMove = await env.model('x_move').create({
      x_move_type: 'entry',
      x_company_id: mainCompanyId,
      x_currency_id: currencyId,
      x_company_currency_id: currencyId,
      x_journal_id: miscJournal.id,
      x_date: '2026-06-15',
      x_line_ids: [
        { op: 'create', values: { x_name: 'Old expense', x_account_id: expAcc.id, x_debit: 100, x_credit: 0, x_currency_id: currencyId, x_company_currency_id: currencyId, x_company_id: mainCompanyId, x_amount_currency: 100 } },
        { op: 'create', values: { x_name: 'Old cash', x_account_id: cashAcc.id, x_debit: 0, x_credit: 100, x_currency_id: currencyId, x_company_currency_id: currencyId, x_company_id: mainCompanyId, x_amount_currency: -100 } },
      ],
    });
    await expect(new ButtonService(env).execute('x_move', lockedMove.ids, { action: 'th_accounting.move_post' }))
      .rejects.toThrow(/lock/i);

    const okMove = await env.model('x_move').create({
      x_move_type: 'entry',
      x_company_id: mainCompanyId,
      x_currency_id: currencyId,
      x_company_currency_id: currencyId,
      x_journal_id: miscJournal.id,
      x_date: '2026-07-05',
      x_line_ids: [
        { op: 'create', values: { x_name: 'Office supplies', x_account_id: expAcc.id, x_debit: 500, x_credit: 0, x_currency_id: currencyId, x_company_currency_id: currencyId, x_company_id: mainCompanyId, x_amount_currency: 500 } },
        { op: 'create', values: { x_name: 'Petty cash', x_account_id: cashAcc.id, x_debit: 0, x_credit: 500, x_currency_id: currencyId, x_company_currency_id: currencyId, x_company_id: mainCompanyId, x_amount_currency: -500 } },
      ],
    });
    await new ButtonService(env).execute('x_move', okMove.ids, { action: 'th_accounting.move_post' });
    const [posted] = await okMove.read(['x_name', 'x_state']);
    expect(posted?.x_state).toBe('posted');
    expect(posted?.x_name).toMatch(/^JE\//);

    // Fiscal year lifecycle: open -> closed -> open
    const fy = await env.model('x_fiscal_year').create({
      x_name: 'FY 2026', x_date_from: '2026-01-01', x_date_to: '2026-12-31', x_company_id: mainCompanyId,
    });
    await new ButtonService(env).execute('x_fiscal_year', fy.ids, { action: 'th_accounting.fiscal_year_close' });
    expect((await fy.read(['x_state']))[0]?.x_state).toBe('closed');
    await new ButtonService(env).execute('x_fiscal_year', fy.ids, { action: 'th_accounting.fiscal_year_reopen' });
    expect((await fy.read(['x_state']))[0]?.x_state).toBe('open');
  });
});
