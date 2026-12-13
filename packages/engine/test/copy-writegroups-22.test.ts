// Issue #22, bug 1: copy() by a non-member must succeed when the model has writeGroups fields. The restricted field is
// not copied; the policy/default supplies it again (see packages/engine/src/orm/recordset.ts copyValues(), which drops
// fields whose writeGroups the caller does not hold).
//
// STATUS: these are REGRESSION GUARDS. Bug 1 of #22 could not be reproduced: on origin/main (c1c79b4) every shape below
// passes (the plain char shape is also pinned by security.test.ts "copy() by a non-member omits writeGroups-restricted
// fields"; here: many2one, many2many, company-dependent, one2many child, _inherits parent field, lockAfterCreate).
// The only shape that still fails for a non-member is a `default_<restricted field>` key in the context. That is the
// intended H1 rule (see recordset.ts, a context default for a writeGroups field is refused), not a bug.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  PgliteTenantManager, ensureSecurityTables, securityModels, writeModuleSecurity,
  type Env, type ModelDef, type TenantHandle,
} from '../src/index.js';

const all = { read: true, write: true, create: true, unlink: true };
const managerOnly = ['base.group_manager'];

const models: ModelDef[] = [
  ...securityModels,
  { name: 'cw22.tag', origin: 'module', fields: { name: { type: 'char' } } },
  { name: 'cw22.parent', origin: 'module', fields: { name: { type: 'char' }, secret_p: { type: 'char', writeGroups: managerOnly } } },
  {
    name: 'cw22.child', origin: 'module', delegates: { 'cw22.parent': 'parent_ref' },
    fields: { parent_ref: { type: 'many2one', comodel: 'cw22.parent', ondelete: 'restrict', required: true }, extra: { type: 'char' } },
  },
  {
    name: 'cw22.doc', origin: 'module',
    fields: {
      name: { type: 'char' },
      owner_id: { type: 'many2one', comodel: 'res.users' },
      plain: { type: 'char' },
      m2o_restricted: { type: 'many2one', comodel: 'cw22.tag', writeGroups: managerOnly },
      m2m_restricted: { type: 'many2many', comodel: 'cw22.tag', writeGroups: managerOnly },
      cd_restricted: { type: 'char', companyDependent: true, writeGroups: managerOnly },
      lock_restricted: { type: 'char', lockAfterCreate: true, writeGroups: managerOnly },
      line_ids: { type: 'one2many', comodel: 'cw22.line', inverseName: 'doc_id' },
    },
  },
  {
    name: 'cw22.line', origin: 'module',
    fields: { doc_id: { type: 'many2one', comodel: 'cw22.doc', ondelete: 'cascade', writeGroups: managerOnly }, txt: { type: 'char' }, line_restricted: { type: 'char', writeGroups: managerOnly } },
  },
];

let mgr: PgliteTenantManager;
let h: TenantHandle;
const id: Record<string, number> = {};

beforeAll(async () => {
  mgr = new PgliteTenantManager({ models: async () => models });
  h = await mgr.open('copy-writegroups-22');
  await ensureSecurityTables(h.driver);
  const root = h.env({ uid: 1 });
  [id.c1] = (await root.model('res.company').create({ name: 'C1' })).ids;
  [id.gUser] = (await root.model('res.groups').create({ name: 'User', code: 'base.group_user' })).ids;
  [id.gMgr] = (await root.model('res.groups').create({ name: 'Manager', code: 'base.group_manager', implied_ids: [id.gUser] })).ids;
  [id.alice] = (await root.model('res.users').create({ name: 'Alice', login: 'alice', company_id: id.c1, group_ids: [id.gUser] })).ids;
  [id.bob] = (await root.model('res.users').create({ name: 'Bob', login: 'bob', company_id: id.c1, group_ids: [id.gMgr] })).ids;
  await writeModuleSecurity(h.driver, 'copy-writegroups-22', [
    { model: 'cw22.doc', group: 'base.group_user', perms: all },
    { model: 'cw22.doc', group: 'base.group_manager', perms: all },
    { model: 'cw22.line', group: 'base.group_user', perms: all },
    { model: 'cw22.line', group: 'base.group_manager', perms: all },
    { model: 'cw22.tag', group: 'base.group_user', perms: all },
    { model: 'cw22.parent', group: 'base.group_user', perms: all },
    { model: 'cw22.child', group: 'base.group_user', perms: all },
    { model: 'res.company', group: null, perms: { read: true, write: false, create: false, unlink: false } },
  ], []);
}, 60_000);
afterAll(() => mgr.closeAll());

const asRoot = (): Env => h.env({ uid: 1, companyIds: [id.c1] });
const asAlice = (): Env => h.env({ uid: id.alice, companyIds: [id.c1] });
const asBob = (): Env => h.env({ uid: id.bob, companyIds: [id.c1] });

describe('copy() by a non-member with writeGroups fields (issue #22, regression guards)', () => {
  it('allows plain create and copy to set a one2many inverse restricted to managers', async () => {
    const alice = asAlice();
    const [doc] = (await alice.model('cw22.doc').create({
      name: 'inverse-create',
      line_ids: [{ op: 'create', values: { txt: 'plain-child' } }] as never,
    } as never)).ids;
    expect(doc).toBeGreaterThan(0);

    const copied = await alice.model('cw22.doc').browse(doc!).copy();
    expect(copied.ids).toHaveLength(1);
  });
  it('copies the plain fields and omits many2one, many2many, company-dependent and lockAfterCreate writeGroups fields', async () => {
    const root = asRoot();
    const [tag] = (await root.model('cw22.tag').create({ name: 'T' })).ids;
    const [src] = (await root.model('cw22.doc').create({
      name: 'src', owner_id: id.alice, plain: 'p', m2o_restricted: tag, m2m_restricted: [tag], cd_restricted: 'cd', lock_restricted: 'lk',
    } as never)).ids;
    const copied = await asAlice().model('cw22.doc').browse(src!).copy();
    const [row] = await root.model('cw22.doc').browse(copied.ids[0]!).read(['name', 'plain', 'm2o_restricted', 'm2m_restricted', 'cd_restricted', 'lock_restricted']);
    expect(row).toMatchObject({ name: 'src', plain: 'p', m2o_restricted: null, m2m_restricted: [], cd_restricted: null, lock_restricted: null });
  });

  it('omits a writeGroups field of a one2many child that the caller may not write', async () => {
    const root = asRoot();
    const [src] = (await root.model('cw22.doc').create({
      name: 'with-lines', owner_id: id.alice, line_ids: [{ op: 'create', values: { txt: 'kept', line_restricted: 'dropped' } }] as never,
    } as never)).ids;
    const copied = await asAlice().model('cw22.doc').browse(src!).copy();
    const [copy] = await root.model('cw22.doc').browse(copied.ids[0]!).read(['line_ids']);
    const [line] = await root.model('cw22.line').browse(copy!.line_ids as number[]).read(['txt', 'line_restricted']);
    expect(line).toMatchObject({ txt: 'kept', line_restricted: null });
  });

  it('does not copy a writeGroups field of an _inherits parent that the caller may not write', async () => {
    const root = asRoot();
    const [parent] = (await root.model('cw22.parent').create({ name: 'P', secret_p: 'mgr-only' } as never)).ids;
    const [child] = (await root.model('cw22.child').create({ parent_ref: parent, extra: 'e' } as never)).ids;
    const copied = await asAlice().model('cw22.child').browse(child!).copy();
    const [row] = await root.model('cw22.child').browse(copied.ids[0]!).read(['extra', 'parent_ref']);
    expect(row).toMatchObject({ extra: 'e' });
    const [newParent] = await root.model('cw22.parent').browse([row!.parent_ref as number]).read(['secret_p']);
    expect(newParent!.secret_p).toBeNull();
  });

  it('a manager copies the same writeGroups fields', async () => {
    const root = asRoot();
    const [tag] = (await root.model('cw22.tag').create({ name: 'T2' })).ids;
    const [src] = (await root.model('cw22.doc').create({ name: 'mgr', owner_id: id.bob, m2o_restricted: tag, m2m_restricted: [tag] } as never)).ids;
    const copied = await asBob().model('cw22.doc').browse(src!).copy();
    const [row] = await root.model('cw22.doc').browse(copied.ids[0]!).read(['m2o_restricted', 'm2m_restricted']);
    expect(row).toMatchObject({ m2o_restricted: tag, m2m_restricted: [tag] });
  });

  it('still rejects an explicit override of a writeGroups field by a non-member', async () => {
    const [src] = (await asRoot().model('cw22.doc').create({ name: 'override', owner_id: id.alice } as never)).ids;
    await expect(asAlice().model('cw22.doc').browse(src!).copy({ m2o_restricted: null })).rejects.toThrow(/read-only for you/);
  });
});
