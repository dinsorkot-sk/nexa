import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  AccessError, MetadataStore, ModuleCatalog, PgliteTenantManager, ServerActionService, ValidationError, baseModule,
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
