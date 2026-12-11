import 'reflect-metadata';
import type { Env } from '@nexa/engine';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type ArchiveFixture, bootArchiveTenant, idOf, seedVariants, variantCounts } from './archive-fixture';

/**
 * #52 th_product template cascade: archiving or unarchiving a template carries its variants, a variant cannot be
 * unarchived under an archived template, and the cascade has a cap that fits the script row quota (1000 rows per run).
 * Large variant sets are seeded with one INSERT (seedVariants), the counts are the smallest that cross the cap.
 */
const TENANT = `th_archive_cascade_${process.pid}`;
const CAP = 400; // variants per save, th_product.action_template_archive_sync

let fx: ArchiveFixture;
let companyA: number;
let companyB: number;
let seq = 0;
let managerEnv: Env;
let salesUserEnv: Env;
let userAEnv: Env;

// a fresh environment per call: a shared one keeps records it read before an automation changed them
const su = () => fx.handle.env({ uid: 1, companyIds: [companyA, companyB] });
const driver = () => fx.handle.driver;

async function makeTemplate(extraVariants: number, company = companyA, name = 'Cascade') {
  seq += 1;
  const [template] = (await su().model('x_product_template').create({ x_name: `${name} #${seq}`, x_type: 'product', x_company_id: company })).ids;
  const [variant] = (await su().model('x_product').create({ x_name: `${name} #${seq} V`, x_template_id: template, x_company_id: company })).ids;
  if (extraVariants > 0) await seedVariants(driver(), variant!, extraVariants, true);
  return { template: template!, variant: variant! };
}
const setActive = (env: Env, template: number | number[], active: boolean) =>
  env.model('x_product_template').browse(template).write({ x_active: active });
const counts = (template: number) => variantCounts(su(), template);

beforeAll(async () => {
  fx = await bootArchiveTenant(TENANT, ['th_accounting', 'th_product', 'th_inventory', 'th_sales'], ['Cascade company B']);
  [companyA, companyB] = fx.companies as [number, number];
  const manager = await fx.makeUser('manager', ['th_sales.manager']);
  const salesUser = await fx.makeUser('sales', ['th_sales.user']);
  const userA = await fx.makeUser('company-a', ['th_sales.manager'], [companyA]);
  managerEnv = fx.envOf(manager, [companyA]);
  salesUserEnv = fx.envOf(salesUser, [companyA]);
  userAEnv = fx.envOf(userA, [companyA]);
}, 600_000);

afterAll(async () => {
  await fx?.close();
});

describe('template archive cascade (#52)', { timeout: 120_000 }, () => {
  it('8a. archiving a template archives its variants, unarchiving restores all of them, also those archived one by one', async () => {
    const { template, variant } = await makeTemplate(2);
    expect(await counts(template)).toEqual({ total: 3, active: 3 });
    // one variant archived on its own first
    await su().model('x_product').browse(variant).write({ x_active: false });
    expect(await counts(template)).toEqual({ total: 3, active: 2 });

    await setActive(su(), template, false);
    expect(await counts(template)).toEqual({ total: 3, active: 0 });
    await setActive(su(), template, true);
    // the cascade makes every variant follow the template, including the one archived on its own
    expect(await counts(template)).toEqual({ total: 3, active: 3 });
  });

  it('8b. a variant cannot be unarchived while its template is archived, for an administrator and a sales manager, and can afterwards', async () => {
    const { template, variant } = await makeTemplate(0);
    await setActive(su(), template, false);
    const refused = /Cannot unarchive product .* while its template .* is archived\. Unarchive the template first\. \/ ไม่สามารถยกเลิกการเก็บถาวรสินค้า .* ได้ขณะที่แม่แบบสินค้า .* ถูกเก็บถาวรอยู่ กรุณายกเลิกการเก็บถาวรแม่แบบก่อน/;
    await expect(su().model('x_product').browse(variant).write({ x_active: true })).rejects.toThrow(refused);
    await expect(managerEnv.model('x_product').browse(variant).write({ x_active: true })).rejects.toThrow(refused);
    expect(await counts(template)).toEqual({ total: 1, active: 0 });

    await setActive(managerEnv, template, true);
    expect(await counts(template)).toEqual({ total: 1, active: 1 });
    // an individual archive and unarchive of a variant of an active template works
    await managerEnv.model('x_product').browse(variant).write({ x_active: false });
    await managerEnv.model('x_product').browse(variant).write({ x_active: true });
    expect(await counts(template)).toEqual({ total: 1, active: 1 });
  });

  it('8c. two templates saved in one write both cascade, and a template that stays as it is keeps its variants', async () => {
    const one = await makeTemplate(1);
    const two = await makeTemplate(2);
    const other = await makeTemplate(1);
    await setActive(su(), [one.template, two.template], false);
    expect(await counts(one.template)).toEqual({ total: 2, active: 0 });
    expect(await counts(two.template)).toEqual({ total: 3, active: 0 });
    expect(await counts(other.template)).toEqual({ total: 2, active: 2 });
    await setActive(su(), [one.template, two.template], true);
    expect(await counts(one.template)).toEqual({ total: 2, active: 2 });
    expect(await counts(two.template)).toEqual({ total: 3, active: 3 });
  });

  it('8d. a sales user cannot archive a template (access rights), a sales manager can and the variants follow', async () => {
    const { template } = await makeTemplate(1);
    await expect(setActive(salesUserEnv, template, false)).rejects.toThrow(/access|permission|not allowed|denied/i);
    expect(await counts(template)).toEqual({ total: 2, active: 2 });
    expect((await su().model('x_product_template').browse(template).read(['x_active']))[0]!.x_active).toBe(true);
    await setActive(managerEnv, template, false);
    expect(await counts(template)).toEqual({ total: 2, active: 0 });
    await setActive(managerEnv, template, true);
    expect(await counts(template)).toEqual({ total: 2, active: 2 });
  });

  it(`8e. ${CAP} variants cascade in both directions, ${CAP + 1} get a bilingual error that names the cap and change nothing`, async () => {
    // exactly at the cap: archive and unarchive both fit the 1000 rows of a script run
    const near = await makeTemplate(CAP - 1);
    expect(await counts(near.template)).toEqual({ total: CAP, active: CAP });
    await setActive(su(), near.template, false);
    expect(await counts(near.template)).toEqual({ total: CAP, active: 0 });
    await expect(su().model('x_product').browse(near.variant).write({ x_active: true })).rejects.toThrow(/Cannot unarchive product/);
    await setActive(su(), near.template, true);
    expect(await counts(near.template)).toEqual({ total: CAP, active: CAP });

    // one more: refused before anything is written, in both directions
    const over = await makeTemplate(CAP);
    expect((await counts(over.template)).total).toBe(CAP + 1);
    const tooMany = new RegExp(`Too many variants to archive or unarchive with the template: the limit is ${CAP} variants per save\\. Archive or unarchive the variants one by one instead\\. / มีสินค้าย่อยมากเกินไปที่จะเก็บถาวรหรือเลิกเก็บถาวรพร้อมแม่แบบสินค้า: จำกัดไม่เกิน ${CAP} รายการต่อการบันทึก กรุณาจัดการสินค้าย่อยทีละรายการแทน`);
    await expect(setActive(su(), over.template, false)).rejects.toThrow(tooMany);
    expect(await counts(over.template)).toEqual({ total: CAP + 1, active: CAP + 1 });
    expect((await su().model('x_product_template').browse(over.template).read(['x_active']))[0]!.x_active).toBe(true);

    // an archived template with CAP + 1 archived variants (made by SQL, the cascade refuses to) cannot be unarchived by the cascade either
    const archivedOver = await makeTemplate(0);
    await setActive(su(), archivedOver.template, false);
    await seedVariants(driver(), archivedOver.variant, CAP, false);
    expect(await counts(archivedOver.template)).toEqual({ total: CAP + 1, active: 0 });
    await expect(setActive(su(), archivedOver.template, true)).rejects.toThrow(tooMany);
    expect(await counts(archivedOver.template)).toEqual({ total: CAP + 1, active: 0 });
    expect((await su().withContext({ activeTest: false }).model('x_product_template').browse(archivedOver.template).read(['x_active']))[0]!.x_active).toBe(false);
  });

  it('9. the automations exist once for two companies, and a user of company A cascades only company A rows', async () => {
    for (const key of ['th_product.template_archive_sync', 'th_product.variant_unarchive_guard']) {
      expect((await su().model('ir.automation').search([['key', '=', key]])).ids).toHaveLength(1);
    }
    for (const key of ['th_product.action_template_archive_sync', 'th_product.action_variant_unarchive_guard']) {
      expect((await su().model('ir.actions.server').search([['key', '=', key]])).ids).toHaveLength(1);
    }

    const a = await makeTemplate(2, companyA, 'Company A');
    const b = await makeTemplate(2, companyB, 'Company B');
    await setActive(userAEnv, a.template, false);
    expect(await counts(a.template)).toEqual({ total: 3, active: 0 });
    expect(await counts(b.template)).toEqual({ total: 3, active: 3 });
    expect((await su().model('x_product_template').browse(b.template).read(['x_active']))[0]!.x_active).toBe(true);
    // and the other way round: unarchiving A does not touch the archived rows of B
    await setActive(su(), b.template, false);
    await setActive(userAEnv, a.template, true);
    expect(await counts(a.template)).toEqual({ total: 3, active: 3 });
    expect(await counts(b.template)).toEqual({ total: 3, active: 0 });
    // a user of company A cannot see or archive the template of company B
    await expect(setActive(userAEnv, b.template, true)).rejects.toThrow();
    expect(await counts(b.template)).toEqual({ total: 3, active: 0 });
  });

  it('11. the variants of a template shown on its form leave out archived variants', async () => {
    const { template, variant } = await makeTemplate(2);
    const idsOf = async (env: Env) => ((await env.model('x_product_template').browse(template).read(['x_variant_ids']))[0]!.x_variant_ids as unknown[]).map(idOf).sort((x, y) => x - y);
    const all = (await su().model('x_product').search([['x_template_id', '=', template]], { order: 'id' })).ids;
    expect(all).toHaveLength(3);
    expect(await idsOf(managerEnv)).toEqual(all);
    await su().model('x_product').browse(variant).write({ x_active: false });
    // a user's read of the field leaves out the archived variant (the form shows what a search would show)
    expect(await idsOf(managerEnv)).toEqual(all.filter((id) => id !== variant));
    // ... unless the reader asks for archived records; an administrator reads the raw links
    const archivedToo = ((await managerEnv.withContext({ activeTest: false }).model('x_product_template').browse(template).read(['x_variant_ids']))[0]!.x_variant_ids as unknown[]).map(idOf).sort((x, y) => x - y);
    expect(archivedToo).toEqual(all);
    expect(await idsOf(su())).toEqual(all);
    // the form view carries the field
    const [formView] = await driver().query<{ arch: unknown }>({
      text: "SELECT arch FROM nx_view WHERE model = 'x_product_template' AND type = 'form'", params: [],
    });
    expect(JSON.stringify(formView!.arch)).toContain('x_variant_ids');
  });
});
