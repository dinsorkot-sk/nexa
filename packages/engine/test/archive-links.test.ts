import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  AccessError, AutomationRuleService, MetadataStore, ModuleCatalog, PgliteTenantManager, ServerActionService, ValidationError, baseModule,
  type Env, type TenantHandle,
} from '../src/index.js';

let manager: PgliteTenantManager;
let h: TenantHandle;
let root: Env;
let alice: Env;
let store: MetadataStore;
let companyId = 0;

// two taxes: the model opts in to archiving through `x_flag`; the plain model has the same column but no opt-in
let activeTax = 0;
let otherTax = 0;
let archivedTax = 0;
let archivedTwo = 0;

const tax = async (name: string, flag: boolean): Promise<number> => (await root.model('x_lk_tax').create({ x_name: name, x_flag: flag })).ids[0]!;
// a call that must fail: when it resolves, fail with a short message instead of printing the result
const refused = (call: Promise<unknown>): Promise<unknown> => call.then(() => { throw new Error('expected the call to be refused'); });
const newDoc = async (values: Record<string, unknown> = {}, env: Env = alice): Promise<number> => (await env.model('x_lk_doc').create({ x_name: 'doc', ...values })).ids[0]!;
const docTax = async (id: number): Promise<unknown> => (await h.env({ uid: 1 }).model('x_lk_doc').browse([id]).read(['x_tax_id']))[0]!.x_tax_id;

beforeAll(async () => {
  manager = new PgliteTenantManager({ catalog: new ModuleCatalog([baseModule]) });
  h = await manager.create('archivelinks', ['base']);
  root = h.env({ uid: 1 });
  store = MetadataStore.for(h);
  const [group] = await h.driver.query<{ res_id: number }>({ text: `SELECT res_id FROM nx_model_data WHERE module = 'base' AND name = 'group_user'`, params: [] });
  const [company] = await h.driver.query<{ res_id: number }>({ text: `SELECT res_id FROM nx_model_data WHERE module = 'base' AND name = 'main_company'`, params: [] });
  companyId = Number(company!.res_id);
  const [uid] = (await root.model('res.users').create({
    name: 'Alice', login: 'alice', company_id: companyId, company_ids: [companyId], group_ids: [Number(group!.res_id)],
  })).ids;
  alice = h.env({ uid: uid! });

  await store.createModel({ name: 'x_lk_tax', activeField: 'x_flag', fields: { x_name: { type: 'char' }, x_flag: { type: 'boolean' } } });
  await store.createModel({ name: 'x_lk_plain', fields: { x_name: { type: 'char' }, x_flag: { type: 'boolean' } } });
  await store.createModel({
    name: 'x_lk_doc',
    fields: {
      x_name: { type: 'char' }, x_note: { type: 'char' },
      x_tax_id: { type: 'many2one', comodel: 'x_lk_tax' }, x_tax2_id: { type: 'many2one', comodel: 'x_lk_tax' },
      x_plain_id: { type: 'many2one', comodel: 'x_lk_plain' }, x_partner_id: { type: 'many2one', comodel: 'res.partner' },
    },
  });
  await store.createModel({
    name: 'x_lk_line',
    fields: { x_doc_id: { type: 'many2one', comodel: 'x_lk_doc' }, x_tax_id: { type: 'many2one', comodel: 'x_lk_tax' }, x_qty: { type: 'integer' } },
  });
  await store.createModel({ name: 'x_lk_tpl', fields: { x_name: { type: 'char' } } });
  await store.createModel({
    name: 'x_lk_var', activeField: 'x_flag',
    fields: { x_name: { type: 'char' }, x_flag: { type: 'boolean' }, x_tpl_id: { type: 'many2one', comodel: 'x_lk_tpl' } },
  });
  await store.addField('x_lk_tpl', 'x_variant_ids', { type: 'one2many', comodel: 'x_lk_var', inverseName: 'x_tpl_id' });
  await store.addField('x_lk_doc', 'x_var_id', { type: 'many2one', comodel: 'x_lk_var' });
  await store.addField('x_lk_doc', 'x_rel_tax_id', { type: 'many2one', comodel: 'x_lk_tax', computeExpr: 'x_tax_id' });
  await store.addField('x_lk_doc', 'x_line_ids', { type: 'one2many', comodel: 'x_lk_line', inverseName: 'x_doc_id' });
  for (const model of ['x_lk_tax', 'x_lk_plain', 'x_lk_doc', 'x_lk_line', 'x_lk_tpl', 'x_lk_var']) {
    await h.driver.query({
      text: `INSERT INTO nx_access (module, model, group_code, perm_read, perm_write, perm_create, perm_unlink) VALUES ('test', $1, NULL, true, true, true, true)`,
      params: [model],
    });
  }
  activeTax = await tax('Active VAT', true);
  otherTax = await tax('Other VAT', true);
  archivedTax = await tax('Old VAT', false);
  archivedTwo = await tax('Older VAT', false);
}, 120_000);

afterAll(async () => {
  await manager?.close?.();
});

describe('linking an archived record', () => {
  it('refuses a new link on create, with the name of the record, and accepts active or empty links', async () => {
    await expect(refused(newDoc({ x_tax_id: archivedTax }))).rejects.toThrow(new ValidationError("'Old VAT' is archived; choose an active record or unarchive it."));
    await expect(refused(newDoc({ x_tax_id: archivedTax }))).rejects.toBeInstanceOf(ValidationError);
    const ok = await newDoc({ x_tax_id: activeTax });
    expect(await docTax(ok)).toBe(activeTax);
    const empty = await newDoc({ x_tax_id: null });
    expect(await docTax(empty)).toBeNull();
    // the second field of the same comodel is checked too
    await expect(refused(newDoc({ x_tax_id: activeTax, x_tax2_id: archivedTwo }))).rejects.toThrow(/'Older VAT' is archived/);
  });

  it('accepts the same archived value on write, because the form sends every field', async () => {
    const id = await newDoc({ x_tax_id: activeTax });
    await root.model('x_lk_tax').browse([activeTax]).write({ x_flag: false });
    try {
      // archived after the link was made: saving other fields, with or without resending the link, keeps working
      await alice.model('x_lk_doc').browse([id]).write({ x_note: 'edited' });
      await alice.model('x_lk_doc').browse([id]).write({ x_note: 'edited again', x_tax_id: activeTax });
      expect(await docTax(id)).toBe(activeTax);
      expect((await root.model('x_lk_doc').browse([id]).read(['x_note']))[0]!.x_note).toBe('edited again');
      // the record is still readable with its archived link, and the archived record by id
      expect((await alice.model('x_lk_doc').browse([id]).read(['x_tax_id']))[0]!.x_tax_id).toBe(activeTax);
      expect((await alice.model('x_lk_tax').browse([activeTax]).read(['x_name']))[0]!.x_name).toBe('Active VAT');
      // a new archived value, or the archived value on another record, is still refused
      await expect(refused(alice.model('x_lk_doc').browse([id]).write({ x_tax_id: archivedTax }))).rejects.toThrow(/'Old VAT' is archived/);
    } finally {
      await root.model('x_lk_tax').browse([activeTax]).write({ x_flag: true });
    }
  });

  it('refuses a changed value that is archived, and accepts changing to an active record or clearing the link', async () => {
    const id = await newDoc({ x_tax_id: activeTax });
    await expect(refused(alice.model('x_lk_doc').browse([id]).write({ x_tax_id: archivedTax }))).rejects.toBeInstanceOf(ValidationError);
    expect(await docTax(id)).toBe(activeTax);
    await alice.model('x_lk_doc').browse([id]).write({ x_tax_id: otherTax });
    expect(await docTax(id)).toBe(otherTax);
    await alice.model('x_lk_doc').browse([id]).write({ x_tax_id: null });
    expect(await docTax(id)).toBeNull();
    // an archived link that was stored before the flag mattered can be swapped for another archived one only by an admin path
    await h.driver.query({ text: `UPDATE "x_lk_doc" SET x_tax_id = $2 WHERE id = $1`, params: [id, archivedTax] });
    await expect(refused(alice.model('x_lk_doc').browse([id]).write({ x_tax_id: archivedTwo }))).rejects.toThrow(/'Older VAT' is archived/);
    await alice.model('x_lk_doc').browse([id]).write({ x_tax_id: archivedTax, x_note: 'same value' });
  });

  it('checks every record of a multi-record write against its own stored value', async () => {
    const withLink = await newDoc({ x_tax_id: activeTax });
    const without = await newDoc({});
    await h.driver.query({ text: `UPDATE "x_lk_doc" SET x_tax_id = $2 WHERE id = $1`, params: [withLink, archivedTax] });
    await expect(refused(alice.model('x_lk_doc').browse([withLink, without]).write({ x_tax_id: archivedTax }))).rejects.toThrow(/'Old VAT' is archived/);
    expect(await docTax(without)).toBeNull();
    await alice.model('x_lk_doc').browse([withLink]).write({ x_tax_id: archivedTax });
  });

  it('is not switched off by activeTest false in the request context', async () => {
    await expect(refused(alice.withContext({ activeTest: false }).model('x_lk_doc').create({ x_name: 'ctx', x_tax_id: archivedTax })))
      .rejects.toBeInstanceOf(ValidationError);
  });

  it('checks one2many create and update commands for the many2one they set', async () => {
    const doc = await newDoc({});
    await expect(refused(alice.model('x_lk_doc').browse([doc]).write({ x_line_ids: [{ op: 'create', values: { x_tax_id: archivedTax, x_qty: 1 } }] })))
      .rejects.toThrow(/'Old VAT' is archived/);
    await expect(refused(newDoc({ x_line_ids: [{ op: 'create', values: { x_tax_id: archivedTax, x_qty: 1 } }] }))).rejects.toBeInstanceOf(ValidationError);
    expect(await root.model('x_lk_line').searchCount([['x_doc_id', '=', doc]])).toBe(0);

    await alice.model('x_lk_doc').browse([doc]).write({ x_line_ids: [{ op: 'create', values: { x_tax_id: activeTax, x_qty: 1 } }] });
    const [line] = (await root.model('x_lk_line').search([['x_doc_id', '=', doc]])).ids;
    await expect(refused(alice.model('x_lk_doc').browse([doc]).write({ x_line_ids: [{ op: 'update', id: line, values: { x_tax_id: archivedTax } }] })))
      .rejects.toThrow(/'Old VAT' is archived/);
    await alice.model('x_lk_doc').browse([doc]).write({ x_line_ids: [{ op: 'update', id: line, values: { x_qty: 5, x_tax_id: activeTax } }] });
    expect((await root.model('x_lk_line').browse([line!]).read(['x_qty']))[0]!.x_qty).toBe(5);
  });

  it('lets a superuser and a server script link archived records', async () => {
    const asRoot = await newDoc({ x_tax_id: archivedTax }, root);
    expect(await docTax(asRoot)).toBe(archivedTax);
    // the server-only context key is what a script runs with
    const scripted = await newDoc({ x_tax_id: archivedTax }, alice.withContext({ allowArchivedLinks: true }));
    expect(await docTax(scripted)).toBe(archivedTax);
    await alice.withContext({ allowArchivedLinks: true }).model('x_lk_doc').browse([scripted]).write({ x_tax_id: archivedTwo });
    expect(await docTax(scripted)).toBe(archivedTwo);
    // only the boolean true counts
    await expect(refused(newDoc({ x_tax_id: archivedTax }, alice.withContext({ allowArchivedLinks: 'yes' })))).rejects.toBeInstanceOf(ValidationError);
  });

  it('does not change models that have not opted in, nor module models with an active column', async () => {
    const [plain] = (await root.model('x_lk_plain').create({ x_name: 'Plain', x_flag: false })).ids;
    const [partner] = (await root.model('res.partner').create({ name: 'Archived Partner', active: false })).ids;
    const id = await newDoc({ x_plain_id: plain, x_partner_id: partner });
    const [row] = await root.model('x_lk_doc').browse([id]).read(['x_plain_id', 'x_partner_id']);
    expect([row!.x_plain_id, row!.x_partner_id]).toEqual([plain, partner]);
    await alice.model('x_lk_doc').browse([id]).write({ x_note: 'still fine' });
  });
});

describe('server scripts', () => {
  const run = async (key: string, code: string, env: Env = alice): Promise<unknown> => {
    await new ServerActionService(root).define({ key, type: 'script', code });
    return new ServerActionService(env).run(key);
  };

  it('copy archived links the user could not set, and read archived records with activeTest false', async () => {
    const doc = await newDoc({ x_tax_id: activeTax });
    await root.model('x_lk_tax').browse([activeTax]).write({ x_flag: false });
    try {
      const created = await run('archivelinks.copy', `
        const rows = env.model('x_lk_doc').search([['id', '=', ${doc}]], { fields: ['x_tax_id'] });
        env.model('x_lk_doc').create({ x_name: 'copied', x_tax_id: rows[0].x_tax_id });
      `) as number[];
      expect(await docTax(created[0]!)).toBe(activeTax);
      // the same link set by the user is refused
      await expect(refused(alice.model('x_lk_doc').create({ x_name: 'by user', x_tax_id: activeTax }))).rejects.toBeInstanceOf(ValidationError);

      expect(await run('archivelinks.hidden', `env.model('x_lk_tax').search([['id', '=', ${activeTax}]], { fields: ['x_name'] });`)).toEqual([]);
      expect(await run('archivelinks.shown', `env.model('x_lk_tax').search([['id', '=', ${activeTax}]], { fields: ['x_name'], activeTest: false });`))
        .toEqual([{ id: activeTax, x_name: 'Active VAT' }]);
      expect(await run('archivelinks.on', `env.model('x_lk_tax').search([['id', '=', ${activeTax}]], { fields: ['x_name'], activeTest: true });`)).toEqual([]);
    } finally {
      await root.model('x_lk_tax').browse([activeTax]).write({ x_flag: true });
    }
  });

  it('finds rows whose flag is NULL with activeTest false, without a domain trick', async () => {
    const id = await tax('Unset', true);
    await h.driver.query({ text: `UPDATE "x_lk_tax" SET x_flag = NULL WHERE id = $1`, params: [id] });
    expect(await run('archivelinks.null', `env.model('x_lk_tax').search([['id', '=', ${id}]], { activeTest: false });`)).toEqual([{ id }]);
    expect(await run('archivelinks.null2', `env.model('x_lk_tax').search([['id', '=', ${id}]]);`)).toEqual([]);
  });

  it('validates the activeTest search option', async () => {
    for (const [i, bad] of ['"false"', '0', 'null_', '[false]', '{}'].entries()) {
      const code = `env.model('x_lk_tax').search([], { activeTest: ${bad === 'null_' ? 'null' : bad} });`;
      await expect(refused(run(`archivelinks.bad${i}`, code))).rejects.toThrow(/activeTest must be true or false/);
    }
  });

  it('still honours access rights when it reads archived records', async () => {
    await h.driver.query({ text: `DELETE FROM nx_access WHERE module = 'test' AND model = 'x_lk_plain'`, params: [] });
    try {
      await expect(refused(run('archivelinks.acl', `env.model('x_lk_plain').search([], { activeTest: false });`))).rejects.toBeInstanceOf(AccessError);
    } finally {
      await h.driver.query({
        text: `INSERT INTO nx_access (module, model, group_code, perm_read, perm_write, perm_create, perm_unlink) VALUES ('test', 'x_lk_plain', NULL, true, true, true, true)`,
        params: [],
      });
    }
  });
});

describe('what archived records still do for other readers and writers', () => {
  let tpl = 0;
  let live = 0;
  let old = 0;
  beforeAll(async () => {
    tpl = (await root.model('x_lk_tpl').create({ x_name: 'Template' })).ids[0]!;
    live = (await root.model('x_lk_var').create({ x_name: 'Live', x_flag: true, x_tpl_id: tpl })).ids[0]!;
    old = (await root.model('x_lk_var').create({ x_name: 'Old', x_flag: false, x_tpl_id: tpl })).ids[0]!;
  });
  const variants = async (env: Env): Promise<unknown> => (await env.model('x_lk_tpl').browse([tpl]).read(['x_variant_ids']))[0]!.x_variant_ids;

  it('hides archived children from a normal user x2many read, while a superuser still sees them', async () => {
    expect(await variants(h.env({ uid: alice.uid }))).toEqual([live]);
    expect(await variants(h.env({ uid: 1 }))).toEqual([live, old]);
  });

  it('cannot edit or delete an archived child through the parent commands, but can by id', async () => {
    await expect(refused(alice.model('x_lk_tpl').browse([tpl]).write({ x_variant_ids: [{ op: 'update', id: old, values: { x_name: 'Nope' } }] })))
      .rejects.toThrow(/is not a line of/);
    await expect(refused(alice.model('x_lk_tpl').browse([tpl]).write({ x_variant_ids: [{ op: 'delete', id: old }] }))).rejects.toThrow(/is not a line of/);
    expect((await h.env({ uid: 1 }).model('x_lk_var').browse([old]).read(['x_name']))[0]!.x_name).toBe('Old');
    // a live child goes through the same commands
    await alice.model('x_lk_tpl').browse([tpl]).write({ x_variant_ids: [{ op: 'update', id: live, values: { x_name: 'Live 2' } }] });
    // direct write by id works for the archived record
    await alice.withContext({ activeTest: false }).model('x_lk_var').browse([old]).write({ x_name: 'Old 2' });
    expect((await h.env({ uid: 1 }).model('x_lk_var').browse([old]).read(['x_name']))[0]!.x_name).toBe('Old 2');
  });

  it('keeps archived rows out of a script claim', async () => {
    const ids = await new ServerActionService(root).define({ key: 'archivelinks.claim', type: 'script', code: `
      env.model('x_lk_var').claim([['x_tpl_id', '=', ${tpl}]], { limit: 10 });
    ` }).then(() => new ServerActionService(alice).run('archivelinks.claim')) as number[];
    expect(ids).toEqual([live]);
  });
});

describe('what the guard tells a caller who cannot read the archived record', () => {
  // a new env per call: the access rights and record rules of a user are cached on its env
  const fresh = (): Env => h.env({ uid: alice.uid });
  const nameFree = (id: number): ValidationError => new ValidationError(`'x_lk_tax #${id}' is archived; choose an active record or unarchive it.`);

  it('names the record only when the caller can read it', async () => {
    await expect(refused(newDoc({ x_tax_id: archivedTax }, fresh()))).rejects.toThrow(new ValidationError("'Old VAT' is archived; choose an active record or unarchive it."));
    await h.driver.query({ text: `DELETE FROM nx_access WHERE module = 'test' AND model = 'x_lk_tax'`, params: [] });
    try {
      // no read right on the comodel: the message is the name-free fallback, not the stored name
      await expect(refused(newDoc({ x_tax_id: archivedTax }, fresh()))).rejects.toThrow(nameFree(archivedTax));
      await expect(refused(newDoc({ x_tax_id: archivedTwo }, fresh()))).rejects.toThrow(nameFree(archivedTwo));
      await expect(refused(fresh().model('x_lk_doc').browse([await newDoc({})]).write({ x_tax_id: archivedTax }))).rejects.toThrow(nameFree(archivedTax));
      // the caller is still told the state of the id, so the superuser path (which reads the name) is unchanged
      expect((await root.model('x_lk_tax').browse([archivedTax]).read(['x_name']))[0]!.x_name).toBe('Old VAT');
    } finally {
      await h.driver.query({
        text: `INSERT INTO nx_access (module, model, group_code, perm_read, perm_write, perm_create, perm_unlink) VALUES ('test', 'x_lk_tax', NULL, true, true, true, true)`,
        params: [],
      });
    }
    await expect(refused(newDoc({ x_tax_id: archivedTax }, fresh()))).rejects.toThrow(/'Old VAT' is archived/);
  });

  it('does not show the name of a record a record rule hides from the caller', async () => {
    const [rule] = (await root.model('ir.rule').create({
      name: 'archivelinks hide old vat', model_name: 'x_lk_tax', domain_force: JSON.stringify([['x_name', '!=', 'Old VAT']]),
    })).ids;
    try {
      await expect(refused(newDoc({ x_tax_id: archivedTax }, fresh()))).rejects.toThrow(nameFree(archivedTax));
      // a record the rule lets through keeps its name
      await expect(refused(newDoc({ x_tax_id: archivedTwo }, fresh()))).rejects.toThrow(/'Older VAT' is archived/);
    } finally {
      await root.model('ir.rule').browse([rule!]).unlink();
    }
    await expect(refused(newDoc({ x_tax_id: archivedTax }, fresh()))).rejects.toThrow(/'Old VAT' is archived/);
  });
});

describe('fields that are not columns', () => {
  it('leaves a non-stored related many2one to its own refusal instead of the archived-link guard', async () => {
    await expect(refused(newDoc({ x_rel_tax_id: archivedTax }))).rejects.toThrow(/is computed and cannot be written/);
  });
});

describe('archived-link lookups of a batch create', () => {
  let live = 0;
  beforeAll(async () => {
    live = (await root.model('x_lk_var').create({ x_name: 'Batch live', x_flag: true })).ids[0]!;
  });
  /** the "which of these ids are archived" lookups sent to the database while `call` runs, as the table they read */
  const archivedLookups = async (call: () => Promise<unknown>): Promise<string[]> => {
    const spy = vi.spyOn(h.driver, 'query');
    try {
      await call();
      return spy.mock.calls.map(([sql]) => (sql as { text: string }).text)
        .filter((text) => text.includes('IS NOT TRUE')).map((text) => /FROM "(\w+)"/.exec(text)![1]!).sort();
    } finally {
      spy.mockRestore();
    }
  };
  const rows = (count: number, extra: (i: number) => Record<string, unknown> = () => ({})): Record<string, unknown>[] => Array.from({ length: count }, (_, i) => ({
    x_name: `batch ${i}`, x_tax_id: i % 2 ? activeTax : otherTax, x_tax2_id: activeTax, x_var_id: live, ...extra(i),
  }));

  it('asks once per comodel for 50 rows, however many link fields and rows there are', async () => {
    const lookups = await archivedLookups(() => alice.model('x_lk_doc').create(rows(50)));
    expect(lookups).toEqual(['x_lk_tax', 'x_lk_var']);
    expect(await root.model('x_lk_doc').searchCount([['x_name', '=like', 'batch %']])).toBeGreaterThanOrEqual(50);
  });

  it('refuses the first archived row of a batch with the same message, and creates nothing', async () => {
    const before = await root.model('x_lk_doc').searchCount([]);
    const lookups = await archivedLookups(() => refused(alice.model('x_lk_doc').create(rows(50, (i) => (i === 30 ? { x_tax_id: archivedTax } : i === 40 ? { x_tax_id: archivedTwo } : {}))))
      .catch((err: unknown) => { expect(err).toEqual(new ValidationError("'Old VAT' is archived; choose an active record or unarchive it.")); }));
    expect(lookups).toEqual(['x_lk_tax', 'x_lk_var']);
    expect(await root.model('x_lk_doc').searchCount([])).toBe(before);
  });

  it('still checks a link that comes from a default, and the links of a superuser batch are not looked up', async () => {
    await expect(refused(alice.withContext({ default_x_tax_id: archivedTax }).model('x_lk_doc').create([{ x_name: 'with default' }])))
      .rejects.toThrow(/'Old VAT' is archived/);
    expect(await archivedLookups(() => root.model('x_lk_doc').create(rows(5)))).toEqual([]);
    expect(await archivedLookups(() => alice.withContext({ allowArchivedLinks: true }).model('x_lk_doc').create(rows(5)))).toEqual([]);
  });
});

describe('scripts, actions, automations and copy around the archived-link guard', () => {
  const define = (def: Record<string, unknown>): Promise<unknown> => new ServerActionService(root).define(def as never);
  const runAs = (env: Env, key: string, scope?: { model: string; ids: number[] }): Promise<unknown> => new ServerActionService(env).run(key, scope);

  it('keeps the script bypass in a script that another script calls', async () => {
    await define({ key: 'archivelinks.inner', type: 'script', code: `env.model('x_lk_doc').create({ x_name: 'inner', x_tax_id: ${archivedTax} });` });
    await define({ key: 'archivelinks.outer', type: 'script', code: `call_action('archivelinks.inner');` });
    const [id] = await runAs(alice, 'archivelinks.outer') as number[];
    // the called script created the record, so a failing call would have thrown; the result of call_action is its own value
    expect(await root.model('x_lk_doc').searchCount([['x_name', '=', 'inner'], ['x_tax_id', '=', archivedTax]])).toBeGreaterThanOrEqual(1);
    expect(id === undefined || typeof id === 'number').toBe(true);
  });

  it('keeps a non-script action called from a script guarded for the caller', async () => {
    const doc = await newDoc({ x_tax_id: activeTax });
    await define({ key: 'archivelinks.relink', model: 'x_lk_doc', type: 'update_record', values: { x_tax_id: String(archivedTax) } });
    await define({ key: 'archivelinks.callrelink', type: 'script', code: `call_action('archivelinks.relink', { ids: [${doc}] });` });
    await expect(refused(runAs(alice, 'archivelinks.callrelink'))).rejects.toThrow(/'Old VAT' is archived/);
    expect(await docTax(doc)).toBe(activeTax);
    // run directly by a superuser or from the same script's own write, the link is allowed: only the caller's rights decide
    await runAs(root, 'archivelinks.relink', { model: 'x_lk_doc', ids: [doc] });
    expect(await docTax(doc)).toBe(archivedTax);
  });

  it('lets an automation fired by a script write inherit the bypass, and guards one fired by a user write', async () => {
    const doc = await newDoc({ x_tax_id: activeTax });
    await define({ key: 'archivelinks.autorelink', model: 'x_lk_doc', type: 'update_record', values: { x_tax_id: String(archivedTax) } });
    await new AutomationRuleService(root).define({ key: 'archivelinks.auto', model: 'x_lk_doc', trigger: 'on_write', action: 'archivelinks.autorelink' });
    try {
      // a user write fires the rule as the user: the relink is refused and the user's write is rolled back with it
      await expect(refused(alice.model('x_lk_doc').browse([doc]).write({ x_note: 'by user' }))).rejects.toThrow(/'Old VAT' is archived/);
      expect(await docTax(doc)).toBe(activeTax);
      // a script write carries allowArchivedLinks into the rule run: pinned as the accepted behaviour, scripts are pack-authored
      await define({ key: 'archivelinks.touch', type: 'script', code: `env.model('x_lk_doc').write([${doc}], { x_note: 'by script' });` });
      await runAs(alice, 'archivelinks.touch');
      expect(await docTax(doc)).toBe(archivedTax);
    } finally {
      await h.driver.query({ text: `DELETE FROM nx_automation WHERE key = 'archivelinks.auto'`, params: [] });
    }
  });

  it('refuses copy() of a record with an archived link for a normal user, and lets a superuser, a fresh link or a clear through', async () => {
    const doc = await newDoc({ x_tax_id: activeTax });
    await h.driver.query({ text: `UPDATE "x_lk_doc" SET x_tax_id = $2 WHERE id = $1`, params: [doc, archivedTax] });
    await expect(refused(alice.model('x_lk_doc').browse([doc]).copy())).rejects.toThrow(/'Old VAT' is archived/);
    const copies = await root.model('x_lk_doc').searchCount([['x_name', '=', 'doc'], ['x_tax_id', '=', archivedTax]]);
    const asRoot = (await root.model('x_lk_doc').browse([doc]).copy()).ids[0]!;
    expect(await docTax(asRoot)).toBe(archivedTax);
    // overriding the archived link in the copy is a new, active link
    const fixed = (await alice.model('x_lk_doc').browse([doc]).copy({ x_tax_id: activeTax })).ids[0]!;
    expect(await docTax(fixed)).toBe(activeTax);
    const cleared = (await alice.model('x_lk_doc').browse([doc]).copy({ x_tax_id: null })).ids[0]!;
    expect(await docTax(cleared)).toBeNull();
    expect(await root.model('x_lk_doc').searchCount([['x_name', '=', 'doc'], ['x_tax_id', '=', archivedTax]])).toBe(copies + 1);
  });

  // a value that cannot be a row id is not looked up: it fails in coerce() as for a many2one that is not opted in, never in the database
  it.each([[1.5], [Number.NaN], [Number.POSITIVE_INFINITY]])('reports %s on an opted-in many2one as it does on a plain one, on create and on write', async (bad) => {
    const doc = await newDoc();
    const plain = new ValidationError("Field 'x_plain_id' expects an integer");
    const opted = new ValidationError("Field 'x_tax_id' expects an integer");
    await expect(refused(alice.model('x_lk_doc').create({ x_name: 'doc', x_plain_id: bad }))).rejects.toThrow(plain);
    await expect(refused(alice.model('x_lk_doc').create({ x_name: 'doc', x_tax_id: bad }))).rejects.toThrow(opted);
    await expect(refused(alice.model('x_lk_doc').browse([doc]).write({ x_plain_id: bad }))).rejects.toThrow(plain);
    await expect(refused(alice.model('x_lk_doc').browse([doc]).write({ x_tax_id: bad }))).rejects.toThrow(opted);
    // inside a batch create too: the prefetch and the per-row check use the same filter
    await expect(refused(alice.model('x_lk_doc').create([{ x_name: 'a', x_tax_id: activeTax }, { x_name: 'b', x_tax_id: bad }]))).rejects.toThrow(opted);
  });

  // coerce() accepts 1e20 as an integer, so the plain many2one hands it to the database too; the opted-in one must fail the same way
  it.each([[-1], [0], [999_999], [1e20]])('treats %s on an opted-in many2one like a plain one', async (odd) => {
    const outcome = async (call: Promise<unknown>): Promise<string> => {
      try { await call; return 'ok'; } catch (err) { return err instanceof Error ? `${err.constructor.name}: ${err.message}` : String(err); }
    };
    const doc = await newDoc();
    const same = (plain: string) => plain.replaceAll('x_plain_id', 'x_tax_id').replaceAll('x_lk_plain', 'x_lk_tax');
    const created = await outcome(alice.model('x_lk_doc').create({ x_name: 'doc', x_tax_id: odd }));
    expect(created).toBe(same(await outcome(alice.model('x_lk_doc').create({ x_name: 'doc', x_plain_id: odd }))));
    const written = await outcome(alice.model('x_lk_doc').browse([doc]).write({ x_tax_id: odd }));
    expect(written).toBe(same(await outcome(alice.model('x_lk_doc').browse([doc]).write({ x_plain_id: odd }))));
    // the archived-link lookup adds no database error of its own: a number that is no row id never reaches it
    for (const result of [created, written]) expect(result).not.toMatch(/invalid input syntax/);
  });
});
