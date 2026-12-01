import { randomUUID } from 'node:crypto';
import { ValidationError, type Env, type SqlDriver } from '../contracts/index.js';
import { tenantDriver } from './common.js';

export const WEBHOOK_CODE = /^[a-z][a-z0-9_]{0,63}$/;
const MAX_ATTEMPTS = 5;
const LEASE_SECONDS = 60;

export interface WebhookEvent {
  eventId: string;
  model: string;
  action: string;
  ids: readonly number[];
}

export async function enqueueWebhook(env: Env, destination: string, event: Omit<WebhookEvent, 'eventId'>): Promise<void> {
  await tenantDriver(env).query({
    text: 'INSERT INTO nx_webhook_outbox(event_id, destination, payload) VALUES ($1, $2, $3::jsonb)',
    params: [randomUUID(), destination, JSON.stringify(event)],
  });
}

/** Operates on committed rows, from the separate scheduler worker, outside business transactions. */
export async function deliverWebhooks(
  driver: SqlDriver,
  senders: ReadonlyMap<string, (event: WebhookEvent) => Promise<void>>,
): Promise<void> {
  if ((driver as SqlDriver & { inTransaction?: boolean }).inTransaction) {
    throw new ValidationError('Webhook delivery requires a separate worker outside the current transaction');
  }
  const codes = [...senders.keys()];
  if (!codes.length) return;
  await driver.query({
    text: `UPDATE nx_webhook_outbox SET status='failed'
      WHERE status='pending' AND destination=ANY($1) AND attempts >= $2 AND available_at <= now()`,
    params: [codes, MAX_ATTEMPTS],
  });
  const batch = await driver.query<{ event_id: string; destination: string; payload: Omit<WebhookEvent, 'eventId'>; attempts: number }>({
    text: `WITH due AS (
        SELECT event_id FROM nx_webhook_outbox WHERE status='pending' AND available_at <= now()
          AND attempts < $1 AND destination=ANY($2) ORDER BY available_at, event_id LIMIT 4 FOR UPDATE SKIP LOCKED
      ) UPDATE nx_webhook_outbox q SET attempts=q.attempts + 1, available_at=now() + $3 * interval '1 second'
      FROM due WHERE q.event_id=due.event_id RETURNING q.event_id, q.destination, q.payload, q.attempts`,
    params: [MAX_ATTEMPTS, codes, LEASE_SECONDS],
  });
  await Promise.all(batch.map(async (entry) => {
    let status = 'delivered';
    try {
      await senders.get(entry.destination)!({ ...entry.payload, eventId: entry.event_id });
    } catch {
      status = entry.attempts >= MAX_ATTEMPTS ? 'failed' : 'pending';
    }
    await driver.query({
      text: `UPDATE nx_webhook_outbox SET status=$3, available_at=now() + $4 * interval '1 second'
        WHERE event_id=$1 AND attempts=$2 AND status='pending'`,
      params: [entry.event_id, entry.attempts, status, 30 * 2 ** (entry.attempts - 1)],
    });
  }));
}
