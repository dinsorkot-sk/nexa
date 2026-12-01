import { AccessError, ValidationError, type AccessRule, type Env, type ModelDef, type Recordset } from '../contracts/index.js';
import type { EnvImpl } from '../orm/env.js';
import { ServerActionService } from './actions.js';
import { tenantDriver } from './common.js';
import { WEBHOOK_CODE } from './webhook-outbox.js';

const EVENT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_TARGETS = 100;

async function checkEndpoints(rows: Recordset): Promise<void> {
  const registry = (rows.env as EnvImpl).registry;
  const action = new ServerActionService(rows.env);
  for (const endpoint of await rows.read(['code', 'model', 'action', 'user_id'])) {
    if (typeof endpoint.code !== 'string' || !WEBHOOK_CODE.test(endpoint.code)) throw new ValidationError('Invalid webhook endpoint code');
    if (typeof endpoint.user_id !== 'number' || endpoint.user_id < 2) throw new ValidationError('Webhook endpoint needs an integration user');
    if (typeof endpoint.model !== 'string' || !registry.models.get(endpoint.model)?.table || typeof endpoint.action !== 'string') {
      throw new ValidationError('Webhook endpoint needs a model and an action');
    }
    if ((await action.resolve(endpoint.action))?.model !== endpoint.model) {
      throw new ValidationError('Webhook action must apply to the configured model');
    }
  }
}

export const webhookModels: ModelDef[] = [
  {
    name: 'ir.webhook.endpoint', module: 'base', origin: 'module', description: 'Incoming Webhook',
    fields: {
      code: { type: 'char', required: true, unique: true },
      model: { type: 'char', required: true },
      action: { type: 'char', required: true },
      user_id: { type: 'many2one', comodel: 'res.users', required: true, ondelete: 'cascade' },
      active: { type: 'boolean', default: false },
    },
    constraints: [{ name: 'validate_webhook_endpoint', check: checkEndpoints }],
  },
  {
    name: 'ir.webhook.receipt', module: 'base', origin: 'module', description: 'Webhook Receipt',
    fields: {
      endpoint: { type: 'char', required: true },
      event_id: { type: 'char', required: true },
      receipt_key: { type: 'char', required: true, unique: true },
    },
  },
];

export const webhookAccess: AccessRule[] = [
  { model: 'ir.webhook.endpoint', group: 'base.group_system', perms: { read: true, create: true, write: true, unlink: true } },
  { model: 'ir.webhook.receipt', group: 'base.group_system', perms: { read: true, create: false, write: false, unlink: false } },
];

/**
 * Execute an opted-in endpoint as the authenticated integration identity. The receipt and action
 * share one transaction, so a retry after failure can execute and a successful replay cannot.
 */
export async function receiveWebhook(env: Env, code: string, eventId: string, ids: number[]): Promise<{ duplicate: boolean }> {
  if (!WEBHOOK_CODE.test(code) || !EVENT_ID.test(eventId) || !Array.isArray(ids) || !ids.length || ids.length > MAX_TARGETS
    || Array.from(ids).some((id) => !Number.isInteger(id) || id < 1 || id > 2_147_483_647) || new Set(ids).size !== ids.length) {
    throw new ValidationError('Webhook requires an endpoint code, event UUID and 1 to 100 unique record ids');
  }
  if (env.su || env.uid < 2) throw new AccessError('Webhook requires an authenticated integration user');
  return env.transaction(async (tx) => {
    const [endpoint] = await tenantDriver(tx).query<{ model: string; action: string }>({
      text: 'SELECT model, action FROM ir_webhook_endpoint WHERE code = $1 AND user_id = $2 AND active FOR SHARE',
      params: [code, tx.uid],
    });
    if (!endpoint) throw new AccessError('Webhook endpoint is unavailable');
    const action = new ServerActionService(tx);
    if ((await action.resolve(endpoint.action))?.model !== endpoint.model) throw new AccessError('Webhook endpoint is unavailable');
    const receipt = eventId.toLowerCase();
    const inserted = await tenantDriver(tx).query<{ id: number }>({
      text: `INSERT INTO ir_webhook_receipt(endpoint, event_id, receipt_key, create_uid, write_uid, create_date, write_date)
        VALUES ($1, $2, $3, $4, $4, now(), now()) ON CONFLICT (receipt_key) DO NOTHING RETURNING id`,
      params: [code, receipt, `${code}:${receipt}`, tx.uid],
    });
    if (!inserted.length) return { duplicate: true };
    await action.run(endpoint.action, { model: endpoint.model, ids });
    return { duplicate: false };
  });
}
