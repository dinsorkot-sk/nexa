import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  AccessError, ButtonService, deliverWebhooks, ensureUiTables, getView, PgliteTenantManager, receiveWebhook, ServerActionService, ensureSecurityTables, securityModels, writeModuleSecurity, writeModuleUi,
  type Env, type ModelDef, type TenantHandle,
} from '../src/index.js';
import { configAccess, configModels, configRules } from '../src/base/config-models.js';
import { baseModule } from '../src/base/manifest.js';
import { importServiceConfigRecords } from '../src/services/index.js';

const all = { read: true, write: true, create: true, unlink: true };
const models: ModelDef[] = [
  ...securityModels,
  ...configModels,
  { name: 'cfga.order', origin: 'module', fields: {
    name: { type: 'char' },
    state: { type: 'selection', selection: [['draft', 'Draft'], ['done', 'Done']], default: 'draft' },
    note: { type: 'char' },
  }, methods: {
    ping: async (records) => { await records.write({ note: 'pong' }); return true; },
  } },
];

let mgr: PgliteTenantManager;
let tenant: TenantHandle;
let root: Env;
let admin: Env;
let alice: Env;

async function runtimeAction(key: string) {
  return tenant.driver.query<{ key: string; type: string; definition: Record<string, unknown> }>({
    text: `SELECT key, type, definition FROM nx_server_action WHERE key=$1`, params: [key],
  });
}
async function runtimeButtons(model: string) {
  return tenant.driver.query<{ kind: string; ref: string; guard: string | null }>({
    text: `SELECT kind, ref, guard FROM nx_button WHERE model=$1 ORDER BY id`, params: [model],
  });
}

beforeAll(async () => {
  mgr = new PgliteTenantManager({ models: async () => models });
  tenant = await mgr.open('config-actions');
  await ensureSecurityTables(tenant.driver);
  root = tenant.env({ uid: 1 });
  const [company] = (await root.model('res.company').create({ name: 'A' })).ids as number[];
  const [user] = (await root.model('res.groups').create({ name: 'Users', code: 'base.group_user' })).ids;
  const [system] = (await root.model('res.groups').create({ name: 'Settings', code: 'base.group_system', implied_ids: [user] })).ids;
  const [adminUid] = (await root.model('res.users').create({
    name: 'Admin', login: 'adm', company_id: company, company_ids: [company], group_ids: [system],
  })).ids;
  const [aliceUid] = (await root.model('res.users').create({
    name: 'Alice', login: 'alice', company_id: company, company_ids: [company], group_ids: [user],
  })).ids;
  await writeModuleSecurity(tenant.driver, 'base', [
    ...configAccess,
    // ir.button.group_ids links require read on res.groups (many2many link visibility), independent of the importer's code lookup
    { model: 'res.groups', group: 'base.group_system', perms: { read: true, write: false, create: false, unlink: false } },
    { model: 'cfga.order', group: 'base.group_user', perms: all },
  ], configRules);
  admin = tenant.env({ uid: adminUid! });
  alice = tenant.env({ uid: aliceUid! });
}, 60_000);

afterAll(() => mgr.closeAll());

describe('base manifest', () => {
  it('ships server actions and buttons as system-only models with Technical menus', () => {
    const names = baseModule.models!.map((m) => m.name);
    expect(names).toEqual(expect.arrayContaining(['ir.actions.server', 'ir.button']));
    for (const model of ['ir.actions.server', 'ir.button']) {
      expect(configAccess.filter((a) => a.model === model).map((a) => a.group)).toEqual(['base.group_system']);
    }
    const menus = baseModule.menus!.filter((m) => ['menu_server_actions', 'menu_buttons'].includes(m.xmlId));
    expect(menus.map((m) => m.parent)).toEqual(['menu_technical', 'menu_technical']);
  });
});

describe('ir.actions.server records', () => {
  it('runs opt-in webhooks under the designated user and dispatches only committed outbox events', async () => {
    await admin.model('ir.actions.server').create({
      key: 'cfga.notify', model_name: 'cfga.order', type: 'webhook', webhook_destination: 'test_system',
    });
    await admin.model('ir.webhook.endpoint').create({
      code: 'notify', model: 'cfga.order', action: 'cfga.notify', user_id: alice.uid, active: true,
    });
    const [orderId] = (await alice.model('cfga.order').create({ name: 'Webhook order' })).ids;
    const event = randomUUID();
    await expect(receiveWebhook(admin, 'notify', event, [orderId!])).rejects.toBeInstanceOf(AccessError);
    const another = await mgr.open('another-webhook-tenant');
    await expect(receiveWebhook(another.env({ uid: alice.uid }), 'notify', event, [orderId!])).rejects.toBeInstanceOf(AccessError);
    await expect(receiveWebhook(alice, 'notify', event, [2_000_000_000])).rejects.toThrow();
    expect(await receiveWebhook(alice, 'notify', event, [orderId!])).toEqual({ duplicate: false });
    expect(await receiveWebhook(alice, 'notify', event.toUpperCase(), [orderId!])).toEqual({ duplicate: true });
    await expect(alice.transaction(async () => {
      await receiveWebhook(alice, 'notify', randomUUID(), [orderId!]);
      throw new Error('rolled back');
    })).rejects.toThrow('rolled back');
    const attempts: string[] = [];
    await deliverWebhooks(tenant.driver, new Map([['other_destination', async () => { throw new Error('wrong destination'); }]]));
    const send = async () => {
      await deliverWebhooks(tenant.driver, new Map([['test_system', async (outgoing) => {
        expect(outgoing).toMatchObject({ model: 'cfga.order', action: 'cfga.notify', ids: [orderId] });
        attempts.push(outgoing.eventId);
        if (attempts.length === 1) throw new Error('temporary failure');
      }]]));
    };
    await send();
    await send();
    expect(attempts).toHaveLength(1);
    await tenant.driver.query({ text: "UPDATE nx_webhook_outbox SET available_at=now() WHERE status='pending'", params: [] });
    await Promise.all([send(), send()]);
    expect(attempts).toEqual([attempts[0], attempts[0]]);
    expect(await tenant.driver.query({ text: 'SELECT status, attempts FROM nx_webhook_outbox', params: [] }))
      .toEqual([{ status: 'delivered', attempts: 2 }]);
  }, 30_000);

  it('validates through ServerActionService.define and syncs the runtime definition', async () => {
    const Action = admin.model('ir.actions.server');
    await Action.create({
      key: 'cfga.mark_done', name: 'Mark done', model_name: 'cfga.order', type: 'update_record',
      values_json: JSON.stringify({ state: "'done'", note: "name + ' ok'" }),
    });
    const [row] = await runtimeAction('cfga.mark_done');
    expect(row).toMatchObject({ type: 'update_record', definition: { values: { state: "'done'", note: "name + ' ok'" } } });

    await expect(Action.create({ key: 'cfga.bad1', model_name: 'cfga.order', type: 'update_record', values_json: '[1]' }))
      .rejects.toThrow(/JSON object|NX-Expr/);
    await expect(Action.create({ key: 'cfga.bad2', model_name: 'cfga.order', type: 'update_record', values_json: '{"nope":"1"}' }))
      .rejects.toThrow(/unknown field/);
    await expect(Action.create({ key: 'cfga.bad3', model_name: 'cfga.order', type: 'post_message', message: '1 +' }))
      .rejects.toThrow(/message/);
    await expect(Action.create({ key: 'cfga.bad4', model_name: 'no.model', type: 'script', code: 'return 1' }))
      .rejects.toThrow(/Unknown model/);
    expect(await runtimeAction('cfga.bad2')).toEqual([]);

    // edits re-sync; the key is immutable
    const [id] = (await Action.search([['key', '=', 'cfga.mark_done']])).ids;
    await Action.browse(id!).write({ values_json: JSON.stringify({ state: "'done'" }) });
    expect((await runtimeAction('cfga.mark_done'))[0]!.definition).toMatchObject({ values: { state: "'done'" } });
    await expect(Action.browse(id!).write({ key: 'cfga.other' })).rejects.toThrow(/cannot be changed/);
  });

  it('is system-only: normal users cannot read, create, alter or delete actions', async () => {
    await expect(alice.model('ir.actions.server').create({ key: 'cfga.evil', type: 'script', code: 'return 1' })).rejects.toThrow();
    await expect(alice.model('ir.actions.server').search([])).rejects.toThrow();
    await expect(alice.model('ir.button').create({ model_name: 'cfga.order', method: 'unlink' })).rejects.toThrow();
    const [id] = (await admin.model('ir.actions.server').search([['key', '=', 'cfga.mark_done']])).ids;
    await expect(alice.model('ir.actions.server').browse(id!).write({ code: 'x' })).rejects.toThrow();
    await expect(alice.model('ir.actions.server').browse(id!).unlink()).rejects.toThrow();
    expect(await runtimeAction('cfga.evil')).toEqual([]);
  });

  it('runs automations and guarded buttons defined as records as the triggering user', async () => {
    await admin.model('ir.actions.server').create({
      key: 'cfga.note', model_name: 'cfga.order', type: 'update_record', values_json: JSON.stringify({ note: "'auto'" }),
    });
    await admin.model('ir.automation').create({ key: 'cfga.on_create', model_name: 'cfga.order', trigger: 'on_create', action: 'cfga.note' });
    await admin.model('ir.button').create({ name: 'Done', model_name: 'cfga.order', action: 'cfga.mark_done', guard: "state == 'draft'" });
    expect(await runtimeButtons('cfga.order')).toEqual([{ kind: 'action', ref: 'cfga.mark_done', guard: "state == 'draft'" }]);

    const [orderId] = (await alice.model('cfga.order').create({ name: 'O1' })).ids;
    expect((await alice.model('cfga.order').browse(orderId!).read(['note']))[0]!.note).toBe('auto');
    await new ButtonService(alice).execute('cfga.order', [orderId!], { action: 'cfga.mark_done' });
    expect((await alice.model('cfga.order').browse(orderId!).read(['state']))[0]!.state).toBe('done');
    await expect(new ButtonService(alice).execute('cfga.order', [orderId!], { action: 'cfga.mark_done' })).rejects.toThrow(/not allowed/);
  });

  it('keeps button identity immutable, edits guards and rejects duplicates', async () => {
    const Button = admin.model('ir.button');
    const [id] = (await Button.search([['model_name', '=', 'cfga.order']])).ids;
    await expect(Button.browse(id!).write({ action: 'cfga.note' })).rejects.toThrow(/cannot be changed/);
    await expect(Button.browse(id!).write({ method: 'unlink' })).rejects.toThrow(/cannot be changed/);
    await Button.browse(id!).write({ guard: false });
    expect((await runtimeButtons('cfga.order'))[0]!.guard).toBeNull();
    await expect(Button.create({ model_name: 'cfga.order', action: 'cfga.mark_done' })).rejects.toThrow(/already exists/);
    await expect(Button.create({ model_name: 'cfga.order', action: 'cfga.mark_done', method: 'unlink' })).rejects.toThrow(/exactly one/);
    await expect(Button.create({ model_name: 'cfga.order', action: 'cfga.missing' })).rejects.toThrow(/Unknown server action/);
  });

  it('refuses to remove or archive referenced actions; unlink removes runtime rows', async () => {
    const Action = admin.model('ir.actions.server');
    const [noteId] = (await Action.search([['key', '=', 'cfga.note']])).ids;
    const [doneId] = (await Action.search([['key', '=', 'cfga.mark_done']])).ids;
    await expect(Action.browse(noteId!).unlink()).rejects.toThrow(/still used by automation rule/);
    await expect(Action.browse(noteId!).write({ active: false })).rejects.toThrow(/still used/);
    await expect(Action.browse(doneId!).unlink()).rejects.toThrow(/still used by button/);
    await Action.create({ key: 'cfga.multi', type: 'multi', model_name: 'cfga.order', child_keys: 'cfga.note' });
    await (await admin.model('ir.automation').search([['key', '=', 'cfga.on_create']])).unlink();
    await expect(Action.browse(noteId!).unlink()).rejects.toThrow(/still used by server action cfga.multi/);
    await (await Action.search([['key', '=', 'cfga.multi']])).unlink();
    await Action.browse(noteId!).unlink();
    expect(await runtimeAction('cfga.note')).toEqual([]);

    await (await admin.model('ir.button').search([['model_name', '=', 'cfga.order']])).unlink();
    expect(await runtimeButtons('cfga.order')).toEqual([]);
    await Action.browse(doneId!).write({ active: false });
    expect(await runtimeAction('cfga.mark_done')).toEqual([]);
    await Action.browse(doneId!).write({ active: true });
    expect(await runtimeAction('cfga.mark_done')).toHaveLength(1);
  });

  it('imports service-defined actions and buttons as records', async () => {
    await new ServerActionService(root).define({ key: 'cfga.svc', model: 'cfga.order', type: 'post_message', message: "'hi'" });
    await new ServerActionService(root).define({ key: 'cfga.svc_multi', type: 'multi', children: ['cfga.svc'] });
    await new ButtonService(root).define({ model: 'cfga.order', action: 'cfga.svc', guard: 'true' });
    await new ButtonService(root).define({ model: 'cfga.order', method: 'copy' });
    await expect(importServiceConfigRecords(alice)).rejects.toThrow();
    expect(await importServiceConfigRecords(admin)).toBe(4);
    expect(await importServiceConfigRecords(admin)).toBe(0);
    const actions = await admin.model('ir.actions.server').searchRead([['key', 'in', ['cfga.svc', 'cfga.svc_multi']]], ['key', 'type', 'message', 'child_keys']);
    expect(actions).toEqual([
      expect.objectContaining({ key: 'cfga.svc', type: 'post_message', message: "'hi'" }),
      expect.objectContaining({ key: 'cfga.svc_multi', type: 'multi', child_keys: 'cfga.svc' }),
    ]);
    const buttons = await admin.model('ir.button').searchRead([['model_name', '=', 'cfga.order']], ['action', 'method', 'guard']);
    expect(buttons).toEqual([
      expect.objectContaining({ action: 'cfga.svc', guard: 'true' }),
      expect.objectContaining({ method: 'copy' }),
    ]);
  });

  it('preserves policy action keys when importing service definitions into editable records', async () => {
    const service = new ServerActionService(root);
    await service.define({ key: 'cfga.create_post', model: 'cfga.order', type: 'create_record', values: { name: "'copy'" }, thenTransition: 'post' });
    await service.define({ key: 'cfga.transition', model: 'cfga.order', type: 'transition', transition: 'post' });
    await service.define({ key: 'cfga.match', model: 'cfga.order', type: 'match', matchRule: 'settle' });
    await service.define({ key: 'cfga.unmatch', model: 'cfga.order', type: 'unmatch', matchRule: 'settle' });
    expect(await importServiceConfigRecords(admin)).toBe(4);
    for (const [key, field, value] of [
      ['cfga.create_post', 'then_transition', 'post'], ['cfga.transition', 'transition', 'post'],
      ['cfga.match', 'match_rule', 'settle'], ['cfga.unmatch', 'match_rule', 'settle'],
    ]) {
      const [record] = await admin.model('ir.actions.server').searchRead([['key', '=', key!]], [field!]);
      expect(record?.[field!]).toBe(value);
    }
    expect((await runtimeAction('cfga.create_post'))[0]!.definition.thenTransition).toBe('post');
    expect((await runtimeAction('cfga.transition'))[0]!.definition.transition).toBe('post');
    expect((await runtimeAction('cfga.match'))[0]!.definition.matchRule).toBe('settle');
  });

  it('supports generic lock_records on ir.button and nx_button', async () => {
    const order = await alice.model('cfga.order').create({ name: 'Lock Test', state: 'draft' });
    await admin.model('ir.actions.server').create({
      key: 'cfga.lock_done', type: 'update_record', model_name: 'cfga.order',
      values_json: JSON.stringify({ state: "'done'" }),
    });
    await admin.model('ir.button').create({
      name: 'Lock and Done', model_name: 'cfga.order', action: 'cfga.lock_done',
      guard: "state == 'draft'", lock_records: true,
    });
    const rows = await tenant.driver.query<{ ref: string; lock_records: boolean }>({
      text: `SELECT ref, lock_records FROM nx_button WHERE model=$1 AND ref=$2`,
      params: ['cfga.order', 'cfga.lock_done'],
    });
    expect(rows).toEqual([{ ref: 'cfga.lock_done', lock_records: true }]);
    await new ButtonService(alice).execute('cfga.order', order.ids, { action: 'cfga.lock_done' });
    expect(await order.read(['state'])).toEqual([{ id: order.ids[0], state: 'done' }]);
    await expect(new ButtonService(alice).execute('cfga.order', order.ids, { action: 'cfga.lock_done' }))
      .rejects.toThrow(/not allowed/);
  });

  it('enforces ir.button group_ids on execution, replay/view checks, and view serialization', async () => {
    const [systemGroupId] = (await root.model('res.groups').search([['code', '=', 'base.group_system']])).ids as number[];
    const order = await alice.model('cfga.order').create({ name: 'Group Test', state: 'draft' });
    await admin.model('ir.actions.server').create([
      { key: 'cfga.restricted_btn', type: 'update_record', model_name: 'cfga.order', values_json: JSON.stringify({ note: "'restricted'" }) },
      { key: 'cfga.open_btn', type: 'update_record', model_name: 'cfga.order', values_json: JSON.stringify({ note: "'open'" }) },
    ]);
    const [restrictedBtnId] = (await admin.model('ir.button').create({
      name: 'Restricted', model_name: 'cfga.order', action: 'cfga.restricted_btn', group_ids: [systemGroupId!],
    })).ids as number[];
    await admin.model('ir.button').create({
      name: 'Open', model_name: 'cfga.order', action: 'cfga.open_btn',
    });
    await admin.model('ir.button').create({
      name: 'Restricted Ping', model_name: 'cfga.order', method: 'ping', group_ids: [systemGroupId!],
    });

    const nxRows = await tenant.driver.query<{ kind: string; ref: string; groups: string[] }>({
      text: `SELECT kind, ref, groups FROM nx_button WHERE model=$1 AND ref IN ('cfga.restricted_btn', 'cfga.open_btn', 'ping') ORDER BY ref`,
      params: ['cfga.order'],
    });
    expect(nxRows).toEqual([
      { kind: 'action', ref: 'cfga.open_btn', groups: [] },
      { kind: 'action', ref: 'cfga.restricted_btn', groups: ['base.group_system'] },
      { kind: 'object', ref: 'ping', groups: ['base.group_system'] },
    ]);

    // Server-side execution, checkViewAccess, and checkReplayAccess reject users lacking the button's groups
    await expect(new ButtonService(alice).execute('cfga.order', order.ids, { action: 'cfga.restricted_btn' }))
      .rejects.toBeInstanceOf(AccessError);
    await expect(new ButtonService(alice).checkViewAccess('cfga.order', { action: 'cfga.restricted_btn' }))
      .rejects.toBeInstanceOf(AccessError);
    await expect(new ButtonService(alice).checkReplayAccess('cfga.order', order.ids, { action: 'cfga.restricted_btn' }))
      .rejects.toBeInstanceOf(AccessError);
    await expect(new ButtonService(alice).execute('cfga.order', order.ids, { method: 'ping' }))
      .rejects.toBeInstanceOf(AccessError);
    await expect(new ButtonService(alice).checkViewAccess('cfga.order', { method: 'ping' }))
      .rejects.toBeInstanceOf(AccessError);

    // View serialization hides buttons whose ir.button group_ids exclude the caller
    await ensureUiTables(tenant.driver);
    await writeModuleUi(tenant.driver, 'cfga', new Map([['cfga.order', tenant.registry.get('cfga.order')]]), [
      {
        xmlId: 'cfga.order_form',
        model: 'cfga.order',
        type: 'form',
        arch: {
          tag: 'form',
          children: [
            { tag: 'header', children: [
              { tag: 'button', attrs: { type: 'action', name: 'cfga.restricted_btn', string: 'Restricted' } },
              { tag: 'button', attrs: { type: 'action', name: 'cfga.open_btn', string: 'Open' } },
              { tag: 'button', attrs: { type: 'object', name: 'ping', string: 'Ping' } },
            ] },
            { tag: 'sheet', children: [{ tag: 'field', attrs: { name: 'name' } }] },
          ],
        },
      },
    ], [], []);

    const aliceHeader = (await getView(alice, 'cfga.order', 'form')).arch.children?.[0]?.children ?? [];
    expect(aliceHeader.map((n) => n.attrs?.name)).toEqual(['cfga.open_btn']);

    const adminHeader = (await getView(admin, 'cfga.order', 'form')).arch.children?.[0]?.children ?? [];
    expect(adminHeader.map((n) => n.attrs?.name)).toEqual(['cfga.restricted_btn', 'cfga.open_btn', 'ping']);

    const rootHeader = (await getView(root, 'cfga.order', 'form')).arch.children?.[0]?.children ?? [];
    expect(rootHeader.map((n) => n.attrs?.name)).toEqual(['cfga.restricted_btn', 'cfga.open_btn', 'ping']);

    // Admin and superuser can execute the restricted buttons
    await new ButtonService(admin).execute('cfga.order', order.ids, { action: 'cfga.restricted_btn' });
    expect(await admin.model('cfga.order').browse(order.ids).read(['note'])).toEqual([{ id: order.ids[0], note: 'restricted' }]);
    await new ButtonService(root).execute('cfga.order', order.ids, { method: 'ping' });
    expect(await root.model('cfga.order').browse(order.ids).read(['note'])).toEqual([{ id: order.ids[0], note: 'pong' }]);

    // Clearing group_ids on ir.button updates nx_button and allows alice to run and see it
    await admin.model('ir.button').browse(restrictedBtnId!).write({ group_ids: [] });
    const aliceHeaderAfter = (await getView(alice, 'cfga.order', 'form')).arch.children?.[0]?.children ?? [];
    expect(aliceHeaderAfter.map((n) => n.attrs?.name)).toEqual(['cfga.restricted_btn', 'cfga.open_btn']);
    await new ButtonService(alice).execute('cfga.order', order.ids, { action: 'cfga.restricted_btn' });

    // importServiceConfigRecords preserves groups from nx_button into ir.button.group_ids
    await admin.model('ir.actions.server').create({
      key: 'cfga.svc_grouped', type: 'update_record', model_name: 'cfga.order', values_json: JSON.stringify({ note: "'svc'" }),
    });
    await new ButtonService(root).define({ model: 'cfga.order', action: 'cfga.svc_grouped', groups: ['base.group_system'] });
    expect(await importServiceConfigRecords(admin)).toBeGreaterThanOrEqual(1);
    const [imported] = await admin.model('ir.button').searchRead([['model_name', '=', 'cfga.order'], ['action', '=', 'cfga.svc_grouped']], ['group_ids']);
    expect(imported?.group_ids).toEqual([systemGroupId]);

    // An unresolvable group code must not import an empty/narrowed set (which would reopen the button)
    await admin.model('ir.actions.server').create({
      key: 'cfga.svc_ghost', type: 'update_record', model_name: 'cfga.order', values_json: JSON.stringify({ note: "'ghost'" }),
    });
    await new ButtonService(root).define({ model: 'cfga.order', action: 'cfga.svc_ghost', groups: ['base.group_system', 'cfga.no_such_group'] });
    await expect(importServiceConfigRecords(admin)).rejects.toThrow(/unknown groups: cfga\.no_such_group/);
    expect((await admin.model('ir.button').search([['action', '=', 'cfga.svc_ghost']])).ids).toEqual([]);
    const [ghost] = await tenant.driver.query<{ groups: string[] }>({
      text: `SELECT groups FROM nx_button WHERE model=$1 AND ref=$2`, params: ['cfga.order', 'cfga.svc_ghost'],
    });
    expect(ghost?.groups).toEqual(['base.group_system', 'cfga.no_such_group']);
    await expect(new ButtonService(alice).execute('cfga.order', order.ids, { action: 'cfga.svc_ghost' }))
      .rejects.toBeInstanceOf(AccessError);
  });

  it('refuses deleting a group that restricts an ir.button, so the button never reopens (#140)', async () => {
    const [onlyGroup] = (await root.model('res.groups').create({ name: 'Approvers', code: 'cfga.group_approver' })).ids as number[];
    await admin.model('ir.actions.server').create({
      key: 'cfga.approve_btn', type: 'update_record', model_name: 'cfga.order', values_json: JSON.stringify({ note: "'approved'" }),
    });
    const [btnId] = (await admin.model('ir.button').create({
      name: 'Approve', model_name: 'cfga.order', action: 'cfga.approve_btn', group_ids: [onlyGroup!],
    })).ids as number[];
    const order = await alice.model('cfga.order').create({ name: 'Group Delete', state: 'draft' });

    await expect(root.model('res.groups').browse(onlyGroup!).unlink()).rejects.toThrow(/still used to restrict buttons/);
    const [kept] = await root.model('ir.button').browse(btnId!).read(['group_ids']);
    expect(kept?.group_ids).toEqual([onlyGroup]);

    // a later unrelated edit keeps the button restricted
    await admin.model('ir.button').browse(btnId!).write({ guard: "state == 'draft'" });
    const [nx] = await tenant.driver.query<{ groups: string[] }>({
      text: `SELECT groups FROM nx_button WHERE model=$1 AND ref=$2`, params: ['cfga.order', 'cfga.approve_btn'],
    });
    expect(nx?.groups).toEqual(['cfga.group_approver']);
    await expect(new ButtonService(alice).execute('cfga.order', order.ids, { action: 'cfga.approve_btn' }))
      .rejects.toBeInstanceOf(AccessError);

    // once unlinked from every button, the group can be deleted
    await admin.model('ir.button').browse(btnId!).unlink();
    await root.model('res.groups').browse(onlyGroup!).unlink();
    expect((await root.model('res.groups').search([['id', '=', onlyGroup!]])).ids).toEqual([]);
  });
});
