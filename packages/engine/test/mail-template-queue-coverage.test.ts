import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AccessError, ModuleCatalog, PgliteTenantManager, ValidationError, baseModule, type Env, type ModuleManifest, type TenantHandle } from '../src/index.js';
import { MailTemplateService, mailModule } from '../src/mail/index.js';

const permissions = { read: true, write: true, create: true, unlink: true };
const queueTest: ModuleManifest = {
  name: 'mail_queue_coverage', version: '1.0.0', depends: ['mail'],
  models: [{
    name: 'q.ticket', origin: 'module', fields: {
      name: { type: 'char', required: true }, partner_id: { type: 'many2one', comodel: 'res.partner' },
    },
  }],
  access: [{ model: 'q.ticket', group: 'base.group_user', perms: permissions }],
};

let manager: PgliteTenantManager;
let tenant: TenantHandle;
let admin: Env;
let ordinary: Env;
let ordinaryUid: number;
let customerId: number;

beforeAll(async () => {
  manager = new PgliteTenantManager({ catalog: new ModuleCatalog([baseModule, mailModule, queueTest]) });
  tenant = await manager.create('mail-template-queue-coverage', ['mail_queue_coverage']);
  admin = tenant.env({ uid: 1 });
  const [company] = (await admin.model('res.company').search([['name', '=', 'My Company']])).ids;
  const [group] = (await admin.model('res.groups').search([['code', '=', 'base.group_user']])).ids;
  [ordinaryUid] = (await admin.model('res.users').create({
    name: 'Queue user', login: 'mail-queue-user', company_id: company, company_ids: [company], group_ids: [group],
  })).ids;
  ordinary = tenant.env({ uid: ordinaryUid! });
  customerId = (await admin.model('res.partner').create({ name: 'Queue customer', email: 'customer@example.test' })).ids[0]!;
}, 120_000);

afterAll(async () => manager?.closeAll());

async function ticket(emailPartner = customerId): Promise<number> {
  return (await admin.model('q.ticket').create({ name: 'Queue target', partner_id: emailPartner })).ids[0]!;
}

async function template(partnerTo = 'partner_id', emailTo = "'fallback@example.test'"): Promise<number> {
  return (await admin.model('mail.template').create({
    name: 'Queue template', model_name: 'q.ticket', subject: 'For {{ name }}',
    body_html: '<p>Queued {{ name }}</p>', email_to: emailTo, partner_to: partnerTo,
  })).ids[0]!;
}

async function counts(): Promise<{ messages: number; outgoing: number }> {
  const [messages] = await tenant.driver.query<{ count: number }>({
    text: "SELECT count(*)::int AS count FROM mail_message WHERE model = 'q.ticket'", params: [],
  });
  const [outgoing] = await tenant.driver.query<{ count: number }>({
    text: 'SELECT count(*)::int AS count FROM nx_mail_outgoing', params: [],
  });
  return { messages: messages!.count, outgoing: outgoing!.count };
}

describe('MailTemplateService.queue', () => {
  it('records and enqueues atomically, then returns the original message for an idempotent request', async () => {
    const recordId = await ticket();
    const templateId = await template();
    const requestId = '0a0a0a0a-1111-4222-8333-abcdefabcdef';
    const service = new MailTemplateService(admin);

    const messageId = await service.queue(templateId, recordId, requestId);
    const repeated = await service.queue(templateId, recordId, requestId.toUpperCase());
    expect(repeated).toBe(messageId);
    const [message] = await admin.model('mail.message').browse(messageId).read(['model', 'res_id', 'message_type', 'email_to']);
    expect(message).toMatchObject({ model: 'q.ticket', res_id: recordId, message_type: 'email', email_to: 'fallback@example.test' });
    const [jobs] = await tenant.driver.query<{ recipients: string[]; subject: string }>({
      text: 'SELECT array_agg(recipient ORDER BY recipient) AS recipients, min(subject) AS subject FROM nx_mail_outgoing WHERE message_id = $1',
      params: [messageId],
    });
    expect(jobs).toMatchObject({ recipients: ['customer@example.test', 'fallback@example.test'], subject: 'For Queue target' });
    expect(await counts()).toEqual({ messages: 1, outgoing: 2 });

    await expect(service.queue(templateId, await ticket(), requestId)).rejects.toThrow(/already belongs/);
    await expect(service.queue(await template(), recordId, requestId)).rejects.toThrow(/already belongs/);
    expect(await counts()).toEqual({ messages: 1, outgoing: 2 });

    // Force the outgoing insert to fail after the message insert; the outer transaction must undo both.
    await tenant.driver.query({
      text: "ALTER TABLE nx_mail_outgoing ADD CONSTRAINT queue_coverage_reject_address CHECK (recipient <> 'blocked@example.test')",
      params: [],
    });
    const failedRequestId = '33333333-3333-4333-8333-333333333333';
    try {
      const failingTemplate = await template('', "'blocked@example.test'");
      await expect(service.queue(failingTemplate, recordId, failedRequestId)).rejects.toThrow();
      expect(await counts()).toEqual({ messages: 1, outgoing: 2 });
      const [request] = await tenant.driver.query<{ count: number }>({
        text: 'SELECT count(*)::int AS count FROM nx_mail_template_request WHERE request_id = $1', params: [failedRequestId],
      });
      expect(request!.count).toBe(0);
    } finally {
      await tenant.driver.query({ text: 'ALTER TABLE nx_mail_outgoing DROP CONSTRAINT queue_coverage_reject_address', params: [] });
    }
  }, 60_000);

  it('rejects non-system callers, invalid identifiers, and partners without email without partial writes', async () => {
    const recordId = await ticket();
    const templateId = await template();
    const service = new MailTemplateService(admin);
    const before = await counts();

    await expect(new MailTemplateService(ordinary).queue(templateId, recordId, '11111111-1111-4111-8111-111111111111'))
      .rejects.toBeInstanceOf(AccessError);
    await expect(service.queue(templateId, recordId, 'not-a-uuid')).rejects.toBeInstanceOf(ValidationError);

    const noEmail = (await admin.model('res.partner').create({ name: 'No email recipient' })).ids[0]!;
    const badRecord = await ticket(noEmail!);
    const badTemplate = await template();
    await expect(service.queue(badTemplate, badRecord, '22222222-2222-4222-8222-222222222222'))
      .rejects.toThrow(/needs an email/);
    expect(await counts()).toEqual(before);
    const [request] = await tenant.driver.query<{ count: number }>({
      text: 'SELECT count(*)::int AS count FROM nx_mail_template_request WHERE request_id = $1',
      params: ['22222222-2222-4222-8222-222222222222'],
    });
    expect(request!.count).toBe(0);
  }, 60_000);
});
