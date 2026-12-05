import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  AccessError, PgliteTenantManager, ValidationError,
  ensureSecurityTables, securityModels, writeModuleSecurity,
  type Env, type ModelDef,
} from '../src/index.js';
import { configModels } from '../src/base/config-models.js';

const models: ModelDef[] = [
  ...securityModels,
  ...configModels,
  {
    name: 'test.category',
    origin: 'module',
    fields: {
      name: { type: 'char', required: true },
    },
  },
  {
    name: 'test.product',
    origin: 'module',
    fields: {
      name: { type: 'char', required: true },
      category_id: { type: 'many2one', comodel: 'test.category' },
      list_price: { type: 'float', default: 0 },
      secret_cost: { type: 'float', groups: ['accounting'] },
    },
  },
  {
    name: 'test.tag',
    origin: 'module',
    fields: {
      name: { type: 'char', required: true },
    },
  },
  {
    name: 'test.order',
    origin: 'module',
    fields: {
      name: { type: 'char' },
      partner_note: { type: 'char' },
      line_ids: { type: 'one2many', comodel: 'test.order.line', inverseName: 'order_id' },
      tag_ids: { type: 'many2many', comodel: 'test.tag' },
      amount_total: { type: 'float' },
      line_summary: { type: 'json' },
      tag_summary: { type: 'json' },
      line_count: { type: 'integer' },
    },
    onchange: {
      line_ids: "[['amount_total', line_ids.sum('subtotal')], ['line_summary', line_ids.mapped('product_id').mapped('category_id').mapped('name')], ['line_count', line_ids.count()]]",
      tag_ids: "[['tag_summary', tag_ids.mapped('name')]]",
      partner_note: "[['amount_total', line_ids.sum('subtotal')]]",
    },
  },
  {
    name: 'test.order.line',
    origin: 'module',
    fields: {
      order_id: { type: 'many2one', comodel: 'test.order', required: true, ondelete: 'cascade' },
      product_id: { type: 'many2one', comodel: 'test.product' },
      name: { type: 'char' },
      qty: { type: 'float', default: 1 },
      price_unit: { type: 'float', default: 0 },
      subtotal: { type: 'float', store: true, computeExpr: '(qty or 0) * (price_unit or 0)' },
    },
    onchange: {
      product_id: "[['name', product_id.name], ['price_unit', product_id.list_price or 0]]",
    },
  },
  {
    name: 'test.bare.check',
    origin: 'module',
    fields: {
      product_id: { type: 'many2one', comodel: 'test.product' },
      note: { type: 'char' },
    },
    onchange: {
      product_id: "[['note', product_id == 1 ? product_id.name : 'other']]",
    },
  },
];

const mgr = new PgliteTenantManager({
  models: async () => models,
});

let env: Env;
let su: Env;
let catOffice: number;
let catService: number;
let prodChair: number;
let prodDesk: number;
let prodHidden: number;
let tagVip: number;
let tagUrgent: number;

beforeAll(async () => {
  const h = await mgr.open('onchange_nested');
  await ensureSecurityTables(h.driver);
  su = h.env({ uid: 1, su: true });
  const [companyId] = (await su.model('res.company').create({ name: 'Co' })).ids;
  const [userGroup] = (await su.model('res.groups').create({ name: 'Users', code: 'base.group_user' })).ids;
  await writeModuleSecurity(
    h.driver,
    'onchange_nested_test',
    [
      { model: 'test.category', group: null, perms: { read: true, create: true, write: true, unlink: true } },
      { model: 'test.product', group: null, perms: { read: true, create: true, write: true, unlink: true } },
      { model: 'test.tag', group: null, perms: { read: true, create: true, write: true, unlink: true } },
      { model: 'test.order', group: null, perms: { read: true, create: true, write: true, unlink: true } },
      { model: 'test.order.line', group: null, perms: { read: true, create: true, write: true, unlink: true } },
      { model: 'test.bare.check', group: null, perms: { read: true, create: true, write: true, unlink: true } },
    ],
    [
      {
        name: 'product_no_hidden',
        model: 'test.product',
        groups: [],
        domain: [['name', '!=', 'Hidden']],
        perms: { read: true, create: true, write: true, unlink: true },
      },
    ],
  );
  const [aliceId] = (await su.model('res.users').create({
    name: 'Alice',
    login: 'alice',
    company_id: companyId,
    company_ids: [companyId!],
    group_ids: [userGroup!],
  })).ids;
  env = h.env({ uid: aliceId! });

  catOffice = (await su.model('test.category').create({ name: 'Office' })).ids[0]!;
  catService = (await su.model('test.category').create({ name: 'Service' })).ids[0]!;
  prodChair = (await su.model('test.product').create({ name: 'Chair', category_id: catOffice, list_price: 100, secret_cost: 40 })).ids[0]!;
  prodDesk = (await su.model('test.product').create({ name: 'Desk', category_id: catService, list_price: 450, secret_cost: 200 })).ids[0]!;
  prodHidden = (await su.model('test.product').create({ name: 'Hidden', category_id: catOffice, list_price: 999 })).ids[0]!;
  tagVip = (await su.model('test.tag').create({ name: 'VIP' })).ids[0]!;
  tagUrgent = (await su.model('test.tag').create({ name: 'Urgent' })).ids[0]!;
});

afterAll(async () => {
  await mgr.closeAll();
});

describe('nested relational onchange (GAP-REL-2)', () => {
  it('evaluates many2one paths on unsaved drafts and handles unset values', async () => {
    expect(await env.model('test.order.line').onchange({ product_id: prodChair }, 'product_id')).toEqual({
      name: 'Chair',
      price_unit: 100,
    });
    expect(await env.model('test.order.line').onchange({ product_id: false }, 'product_id')).toEqual({
      name: null,
      price_unit: 0,
    });
  });

  it('rejects using a many2one both bare and traversed in onchange', async () => {
    await expect(
      env.model('test.bare.check').onchange({ product_id: prodChair }, 'product_id'),
    ).rejects.toThrow(ValidationError);
  });

  it('evaluates one2many create commands with nested relations and line computeExpr before save', async () => {
    const patch = await env.model('test.order').onchange({
      line_ids: [
        { op: 'create', values: { product_id: prodChair, qty: 2, price_unit: 100 } },
        { op: 'create', values: { product_id: prodDesk, qty: 1, price_unit: 450 } },
      ],
    }, 'line_ids');

    expect(patch).toEqual({
      amount_total: 650,
      line_summary: ['Office', 'Service'],
      line_count: 2,
    });
  });

  it('evaluates one2many plain draft object payloads without op', async () => {
    const patch = await env.model('test.order').onchange({
      line_ids: [
        { product_id: prodChair, qty: 3, price_unit: 50, subtotal: 150 },
        { product_id: prodDesk, qty: 2, price_unit: 200 },
      ],
    }, 'line_ids');

    expect(patch).toEqual({
      amount_total: 550,
      line_summary: ['Office', 'Service'],
      line_count: 2,
    });
  });

  it('evaluates one2many update/delete/clear/set commands on an existing saved order', async () => {
    const orderId = (await env.model('test.order').create({
      name: 'SO-1',
      line_ids: [
        { op: 'create', values: { product_id: prodChair, qty: 2, price_unit: 100 } },
        { op: 'create', values: { product_id: prodDesk, qty: 1, price_unit: 450 } },
      ],
    })).ids[0]!;
    const [line1, line2] = (await env.model('test.order').browse(orderId).read(['line_ids']))[0]!.line_ids as number[];
    const order = env.model('test.order').browse(orderId);

    // Omitting line_ids reads the existing DB lines
    expect(await order.onchange({ partner_note: 'hello' }, 'partner_note')).toEqual({
      amount_total: 650,
    });

    // update + create on top of existing lines
    expect(await order.onchange({
      line_ids: [
        { op: 'update', id: line1!, values: { qty: 5 } },
        { op: 'create', values: { product_id: prodChair, qty: 1, price_unit: 100 } },
      ],
    }, 'line_ids')).toEqual({
      amount_total: 1050,
      line_summary: ['Office', 'Service', 'Office'],
      line_count: 3,
    });

    // delete removes a line
    expect(await order.onchange({
      line_ids: [{ op: 'delete', id: line2! }],
    }, 'line_ids')).toEqual({
      amount_total: 200,
      line_summary: ['Office'],
      line_count: 1,
    });

    // clear empties lines
    expect(await order.onchange({
      line_ids: [{ op: 'clear' }],
    }, 'line_ids')).toEqual({
      amount_total: 0,
      line_summary: [],
      line_count: 0,
    });

    // set replaces lines
    expect(await order.onchange({
      line_ids: [{ op: 'set', ids: [line2!] }],
    }, 'line_ids')).toEqual({
      amount_total: 450,
      line_summary: ['Service'],
      line_count: 1,
    });
  });

  it('evaluates many2many command and id-list payloads in onchange', async () => {
    expect(await env.model('test.order').onchange({
      tag_ids: [{ op: 'set', ids: [tagVip, tagUrgent] }],
    }, 'tag_ids')).toEqual({
      tag_summary: ['VIP', 'Urgent'],
    });

    expect(await env.model('test.order').onchange({
      tag_ids: [{ op: 'create', values: { name: 'DraftTag' } }, { op: 'link', id: tagVip }],
    }, 'tag_ids')).toEqual({
      tag_summary: ['DraftTag', 'VIP'],
    });

    expect(await env.model('test.order').onchange({
      tag_ids: [tagUrgent],
    }, 'tag_ids')).toEqual({
      tag_summary: ['Urgent'],
    });
  });

  it('fails closed on unreadable related records, hidden fields, and invalid commands', async () => {
    await expect(
      env.model('test.order.line').onchange({ product_id: prodHidden }, 'product_id'),
    ).rejects.toThrow(AccessError);

    await expect(
      env.model('test.order').onchange({
        line_ids: [{ op: 'create', values: { product_id: prodHidden, qty: 1, price_unit: 10 } }],
      }, 'line_ids'),
    ).rejects.toThrow(AccessError);

    await expect(
      env.model('test.order').onchange({
        line_ids: [{ op: 'bogus', id: 1 }],
      }, 'line_ids'),
    ).rejects.toThrow(ValidationError);
  });
});
