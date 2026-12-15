import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  AccessError, PgliteTenantManager, ValidationError,
  ensureSecurityTables, securityModels, writeModuleSecurity,
  type Env, type ModelDef, type TenantHandle,
} from '../src/index.js';
import { configAccess, configModels, configRules } from '../src/base/config-models.js';
import { FieldLockError, buildIndex } from '../src/policy/index.js';

const all = { read: true, write: true, create: true, unlink: true };
const models: ModelDef[] = [
  ...securityModels,
  ...configModels,
  {
    name: 'fl.party', origin: 'module', fields: {
      name: { type: 'char', required: true },
      tax_code: { type: 'char' },
      note: { type: 'char' },
      computed_code: { type: 'char', computeExpr: "name + '_x'" },
    },
  },
  {
    name: 'fl.doc', origin: 'module', fields: {
      name: { type: 'char' },
      party_id: { type: 'many2one', comodel: 'fl.party', ondelete: 'restrict' },
      state: { type: 'selection', selection: [['draft', 'Draft'], ['posted', 'Posted']], default: 'draft' },
      kind: { type: 'selection', selection: [['standard', 'Standard'], ['internal', 'Internal']], default: 'standard' },
    },
  },
];

let mgr: PgliteTenantManager;
let tenant: TenantHandle;
let root: Env;
let admin: Env;
let alice: Env;
let manager: Env;

beforeAll(async () => {
  mgr = new PgliteTenantManager({ models: async () => models });
  tenant = await mgr.open('fltest');
  await ensureSecurityTables(tenant.driver);
  root = tenant.env({ uid: 1 });
  await writeModuleSecurity(tenant.driver, 'base', [
    ...configAccess,
    { model: 'fl.party', group: 'base.group_user', perms: all },
    { model: 'fl.party', group: 'fl.group_manager', perms: all },
    // Intentionally NO read/write ACL on fl.doc for base.group_user (alice),
    // to verify the lock still blocks alice without leaking fl.doc access.
    { model: 'fl.doc', group: 'fl.group_manager', perms: all },
    { model: 'fl.doc', group: 'base.group_system', perms: all },
  ], configRules);
  const [company] = (await root.model('res.company').create({ name: 'A' })).ids as [number];
  const [gSys] = (await root.model('res.groups').create({ name: 'System', code: 'base.group_system' })).ids as [number];
  const [gUser] = (await root.model('res.groups').create({ name: 'User', code: 'base.group_user' })).ids as [number];
  const [gMgr] = (await root.model('res.groups').create({ name: 'Manager', code: 'fl.group_manager' })).ids as [number];
  const mk = async (login: string, groupIds: number[]) => {
    const [uid] = (await root.model('res.users').create({
      name: login, login, company_id: company, company_ids: [{ op: 'set', ids: [company] }],
      group_ids: [{ op: 'set', ids: groupIds }],
    })).ids as [number];
    return tenant.env({ uid });
  };
  admin = await mk('fl_admin', [gSys, gUser]);
  alice = await mk('fl_alice', [gUser]);
  manager = await mk('fl_manager', [gUser, gMgr]);
});

afterAll(async () => { await mgr.closeAll(); });

describe('ir.field.lock validation', () => {
  it('requires base.group_system and rejects invalid models, fields, domains and groups', async () => {
    await expect(alice.model('ir.field.lock').create({
      model: 'fl.party', field: 'tax_code', related_model: 'fl.doc', related_field: 'party_id',
    })).rejects.toThrow(AccessError);

    await expect(admin.model('ir.field.lock').create({
      model: 'fl.nope', field: 'tax_code', related_model: 'fl.doc', related_field: 'party_id',
    })).rejects.toThrow(ValidationError);

    await expect(admin.model('ir.field.lock').create({
      model: 'ir.lifecycle', field: 'model', related_model: 'fl.doc', related_field: 'party_id',
    })).rejects.toThrow(/protected/);

    await expect(admin.model('ir.field.lock').create({
      model: 'fl.party', field: 'computed_code', related_model: 'fl.doc', related_field: 'party_id',
    })).rejects.toThrow(/plain stored/);

    await expect(admin.model('ir.field.lock').create({
      model: 'fl.party', field: 'tax_code', related_model: 'fl.nope', related_field: 'party_id',
    })).rejects.toThrow(/concrete model/);

    await expect(admin.model('ir.field.lock').create({
      model: 'fl.party', field: 'tax_code', related_model: 'fl.doc', related_field: 'state',
    })).rejects.toThrow(/stored many2one/);

    await expect(admin.model('ir.field.lock').create({
      model: 'fl.party', field: 'tax_code', related_model: 'fl.doc', related_field: 'party_id',
      domain: [['no_such_field', '=', 'x']],
    })).rejects.toThrow(/invalid domain/);

    await expect(admin.model('ir.field.lock').create({
      model: 'fl.party', field: 'tax_code', related_model: 'fl.doc', related_field: 'party_id',
      bypass_groups: ['fl.no_such_group'],
    })).rejects.toThrow(/does not exist/);
  });
});

describe('ir.field.lock enforcement', () => {
  it('allows create and pre-condition edits, blocks after condition matches, and allows no-op, other fields, bypass_groups and su', async () => {
    const [lockId] = (await admin.model('ir.field.lock').create({
      model: 'fl.party',
      field: 'tax_code',
      related_model: 'fl.doc',
      related_field: 'party_id',
      domain: [['state', '=', 'posted'], ['kind', '=', 'standard']],
      bypass_groups: ['fl.group_manager'],
      message: 'Tax code is locked once a posted standard document exists',
    })).ids as [number];

    try {
      // Create with tax_code is allowed
      const [partyId] = (await alice.model('fl.party').create({ name: 'Acme', tax_code: '111' })).ids as [number];

      // Draft or non-matching related records do not trigger the lock
      const [docId] = (await manager.model('fl.doc').create({
        name: 'DOC-1', party_id: partyId, state: 'draft', kind: 'standard',
      })).ids as [number];
      await manager.model('fl.doc').create({
        name: 'DOC-INT', party_id: partyId, state: 'posted', kind: 'internal',
      });
      await alice.model('fl.party').browse(partyId).write({ tax_code: '222' });

      // Once a matching related record exists, alice (without fl.doc ACL) cannot change tax_code
      await manager.model('fl.doc').browse(docId).write({ state: 'posted' });
      await expect(alice.model('fl.party').browse(partyId).write({ tax_code: '333' }))
        .rejects.toThrow(FieldLockError);
      await expect(alice.model('fl.party').browse(partyId).write({ tax_code: '333' }))
        .rejects.toThrow(/Tax code is locked/);

      // Unrelated fields and no-op writes repeating the same tax_code still succeed
      await alice.model('fl.party').browse(partyId).write({ note: 'Updated note', tax_code: '222' });
      const [afterNoop] = await alice.model('fl.party').browse(partyId).read(['note', 'tax_code']);
      expect(afterNoop).toMatchObject({ note: 'Updated note', tax_code: '222' });

      // bypass_groups and su can still update the locked field
      await manager.model('fl.party').browse(partyId).write({ tax_code: '444' });
      await root.model('fl.party').browse(partyId).write({ tax_code: '555' });
      const [afterBypass] = await root.model('fl.party').browse(partyId).read(['tax_code']);
      expect(afterBypass?.tax_code).toBe('555');

      // Deactivating the lock restores write access for alice
      await admin.model('ir.field.lock').browse(lockId).write({ active: false });
      await alice.model('fl.party').browse(partyId).write({ tax_code: '666' });
    } finally {
      await admin.model('ir.field.lock').browse(lockId).unlink();
    }
  });

  it('marks the model broken (fail closed) in lenient mode if a field lock row becomes unusable', () => {
    const warnings: string[] = [];
    const index = buildIndex(
      tenant.registry,
      [],
      (m) => warnings.push(m),
      [],
      [{
        id: 99,
        model: 'fl.party',
        field: 'ghost_field',
        related_model: 'fl.doc',
        related_field: 'party_id',
        domain: [],
        bypass_groups: [],
      }],
    );
    expect(warnings).toHaveLength(1);
    expect(index.get('fl.party')?.broken).toMatch(/ghost_field/);
  });
});
