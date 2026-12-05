import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ModuleCatalog, SequenceService, baseModule, type TenantHandle } from '../../src/index.js';
import type { PgTenantManager } from '../../src/tenant/pg.js';
import { pgManager, pgUrl } from './helpers.js';

describe.skipIf(!pgUrl)('strict sequences on PostgreSQL', () => {
  let manager: PgTenantManager;
  let handle: TenantHandle;

  beforeAll(async () => {
    manager = pgManager({ catalog: new ModuleCatalog([baseModule]) });
    handle = await manager.create('sequence-strict', ['base']);
  });

  afterAll(async () => { await manager?.closeAll(); });

  it('serializes exact-company allocations on separate connections and returns a rolled-back number', async () => {
    const root = handle.env({ uid: 1 });
    const [company] = (await root.model('res.company').create({ name: 'Sequence company' })).ids;
    const code = 'test.strict';
    const [global] = (await root.model('ir.sequence').create([
      { name: 'Global', code, prefix: 'GLOBAL/', padding: 2, implementation: 'no_gap' },
      { name: 'Company', code, company_id: company, prefix: 'C/', padding: 2, implementation: 'no_gap' },
    ])).ids;
    const options = { companyId: company!, strictCompany: true, requireNoGap: true };
    const rollback = root.transaction(async (tx) => {
      await new SequenceService(tx).next(code, options);
      throw new Error('Posting aborted');
    });
    const next = () => new SequenceService(handle.env({ uid: 1 })).next(code, options);
    const [, committed] = await Promise.all([expect(rollback).rejects.toThrow('Posting aborted'), next()]);
    expect(committed).toBe('C/01');
    const values = await Promise.all([next(), next()]);
    expect(values.sort()).toEqual(['C/02', 'C/03']);
    const [counter] = await root.model('ir.sequence').browse(global!).read(['number_next']);
    expect(Number(counter?.number_next)).toBe(1);
  });
});
