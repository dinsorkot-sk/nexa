/**
 * A small, business-neutral starter pack used by the generic pack-menus and ui/buttons suites: three Studio models
 * (orders with lines, bills), three role groups, access rights and record rules, a lifecycle with two
 * group-restricted transitions, guarded buttons and group-restricted menus. Served through a spy on
 * PacksService.load, so nothing is shipped in apps/api/packs.
 *
 * Roles: `rd.seller` (own orders), `rd.lead` (implies seller; every order), `rd.billing` (reads every order,
 * creates bills and moves confirmed orders to done).
 */
import { parseStarterPack, type StarterPack } from '../../src/engine/packs.service';

export const ROLE_PACK = 'role_demo';
const all = { perm_read: true, perm_write: true, perm_create: true, perm_unlink: true };
const group = (code: string) => ({ $search: { model: 'res.groups', domain: [['code', '=', code]] } });
const groups = (...refs: string[]) => [{ op: 'set', ids: refs.map((r) => ({ $ref: r })) }];
const access = (id: string, model: string, ref: string | null, perms: Partial<typeof all>, system = false) => ({
  record: {
    id, model: 'ir.model.access', values: {
      name: id, model_name: model, group_id: system ? group('base.group_system') : { $ref: ref },
      perm_read: false, perm_write: false, perm_create: false, perm_unlink: false, ...perms,
    },
  },
});
const rule = (id: string, model: string, ref: string, domain: unknown[]) => ({
  record: { id, model: 'ir.rule', values: { name: id, model_name: model, group_ids: groups(ref), domain_force: { $jsonText: domain } } },
});

export function rolePack(version = '1.2.0'): StarterPack {
  return parseStarterPack(JSON.stringify({
    name: ROLE_PACK, version, freshFrom: '1.1.0', title: 'Role demo', description: 'Generic roles, menus and buttons', modules: ['base'], params: {},
    steps: [
      { model: { name: 'x_rd_order', description: 'Orders' } },
      { model: { name: 'x_rd_line', description: 'Order lines' } },
      { model: { name: 'x_rd_bill', description: 'Bills' } },
      { field: { model: 'x_rd_order', name: 'x_name', type: 'char' } },
      { field: { model: 'x_rd_order', name: 'x_state', type: 'selection', selection: [['draft', 'Draft'], ['sale', 'Confirmed'], ['done', 'Done']], default: 'draft', required: true } },
      { field: { model: 'x_rd_order', name: 'x_user_id', type: 'many2one', comodel: 'res.users' } },
      { field: { model: 'x_rd_order', name: 'x_note', type: 'char' } },
      { field: { model: 'x_rd_line', name: 'x_order_id', type: 'many2one', comodel: 'x_rd_order', ondelete: 'cascade' } },
      { field: { model: 'x_rd_line', name: 'x_amount', type: 'float' } },
      { field: { model: 'x_rd_order', name: 'x_line_ids', type: 'one2many', comodel: 'x_rd_line', inverseName: 'x_order_id' } },
      { field: { model: 'x_rd_bill', name: 'x_order_id', type: 'many2one', comodel: 'x_rd_order' } },
      { field: { model: 'x_rd_bill', name: 'x_note', type: 'char' } },
      { record: { id: 'group_seller', model: 'res.groups', values: { name: 'Seller', code: 'rd.seller', implied_ids: [{ op: 'set', ids: [group('base.group_user')] }] } } },
      { record: { id: 'group_lead', model: 'res.groups', values: { name: 'Lead', code: 'rd.lead', implied_ids: groups('group_seller') } } },
      { record: { id: 'group_billing', model: 'res.groups', values: { name: 'Billing', code: 'rd.billing', implied_ids: [{ op: 'set', ids: [group('base.group_user')] }] } } },
      access('access_order_seller', 'x_rd_order', 'group_seller', { perm_read: true, perm_write: true, perm_create: true }),
      access('access_order_billing', 'x_rd_order', 'group_billing', { perm_read: true, perm_write: true }),
      access('access_order_system', 'x_rd_order', null, all, true),
      access('access_line_seller', 'x_rd_line', 'group_seller', all),
      access('access_line_billing', 'x_rd_line', 'group_billing', { perm_read: true }),
      access('access_line_system', 'x_rd_line', null, all, true),
      access('access_bill_billing', 'x_rd_bill', 'group_billing', { perm_read: true, perm_write: true, perm_create: true }),
      access('access_bill_system', 'x_rd_bill', null, all, true),
      rule('rule_order_own', 'x_rd_order', 'group_seller', [['x_user_id', '=', { $ctx: 'uid' }]]),
      rule('rule_order_lead', 'x_rd_order', 'group_lead', []),
      rule('rule_order_billing', 'x_rd_order', 'group_billing', []),
      rule('rule_line_own', 'x_rd_line', 'group_seller', [['x_order_id.x_user_id', '=', { $ctx: 'uid' }]]),
      rule('rule_line_lead', 'x_rd_line', 'group_lead', []),
      rule('rule_line_billing', 'x_rd_line', 'group_billing', []),
      { record: { id: 'lifecycle_order', model: 'ir.lifecycle', values: { model: 'x_rd_order', state_field: 'x_state', initial_state: 'draft', locks: [] } } },
      { record: { id: 'transition_confirm', model: 'ir.transition', values: {
        model: 'x_rd_order', key: 'confirm', from: ['draft'], to: 'sale', groups: ['rd.seller', 'base.group_system'],
        checks: [{ expr: 'x_line_ids.count() > 0', message: 'Add at least one line before confirming' }],
      } } },
      { record: { id: 'transition_done', model: 'ir.transition', values: { model: 'x_rd_order', key: 'done', from: ['sale'], to: 'done', groups: ['rd.billing'] } } },
      { record: { id: 'action_confirm', model: 'ir.actions.server', values: { key: 'rd.order_confirm', model_name: 'x_rd_order', type: 'transition', transition: 'confirm' } } },
      { record: { id: 'action_bill_create', model: 'ir.actions.server', values: {
        key: 'rd.bill_create', model_name: 'x_rd_order', type: 'create_record', target_model: 'x_rd_bill', values_json: { $jsonText: { x_order_id: 'record.id' } },
      } } },
      { record: { id: 'action_done', model: 'ir.actions.server', values: { key: 'rd.order_done', model_name: 'x_rd_order', type: 'transition', transition: 'done' } } },
      { record: { id: 'action_bill', model: 'ir.actions.server', values: { key: 'rd.order_bill', model_name: 'x_rd_order', type: 'multi', child_keys: 'rd.bill_create,rd.order_done' } } },
      { record: { id: 'button_confirm', model: 'ir.button', values: { model_name: 'x_rd_order', action: 'rd.order_confirm', guard: "x_state == 'draft' && x_line_ids.count() > 0" } } },
      { record: { id: 'button_bill', model: 'ir.button', values: { model_name: 'x_rd_order', action: 'rd.order_bill', guard: "x_state == 'sale'" } } },
      { menu: { id: 'work', name: 'Work', sequence: 10, groups: ['rd.seller', 'rd.billing'] } },
      { menu: { id: 'orders', name: 'Orders', parent: 'work', model: 'x_rd_order', sequence: 10, groups: ['rd.seller', 'rd.billing'] } },
      { menu: { id: 'books', name: 'Books', sequence: 20, groups: ['rd.billing'] } },
      { menu: { id: 'bills', name: 'Bills', parent: 'books', model: 'x_rd_bill', sequence: 10, groups: ['rd.billing'] } },
    ],
  }), `${ROLE_PACK.replace(/_/g, '-')}.json`);
}
