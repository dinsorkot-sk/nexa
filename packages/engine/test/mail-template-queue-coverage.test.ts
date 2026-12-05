import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AccessError, ModuleCatalog, PgliteTenantManager, ValidationError, baseModule, type Env, type ModuleManifest, type TenantHandle } from '../src/index.js';
import { MailTemplateService, mailModule } from '../src/mail/index.js';

const permissions = { read: true, write: true, create: true, unlink: true };
const readOnly = { read: true, write: false, create: false, unlink: false };
const queueTest: ModuleManifest = {
  name: 'mail_queue_coverage', version: '1.0.0', depends: ['mail'],
  models: [
    {
      name: 'q.ticket', origin: 'module', fields: {
        name: { type: 'char', required: true },
        partner_id: { type: 'many2one', comodel: 'res.partner' },
        owner_id: { type: 'many2one', comodel: 'res.users' },
      },
    },
    {
      name: 'q.readonly', origin: 'module', fields: {
        name: { type: 'char', required: true },
        partner_id: { type: 'many2one', comodel: 'res.partner' },
      },
    },
    {
      name: 'q.private', origin: 'module', fields: {
        name: { type: 'char', required: true },
      },
    },
  ],
  access: [
    { model: 'q.ticket', group: 'base.group_user', perms: permissions },
    { model: 'q.ticket', group: 'base.group_portal', perms: readOnly },
    { model: 'q.readonly', group: 'base.group_user', perms: readOnly },
    { model: 'q.private', group: 'base.group_system', perms: permissions },
  ],
  rules: [
    {
      name: 'q_ticket_own', model: 'q.ticket', groups: ['base.group_user'], perms: permissions,
      domain: ['|', ['owner_id', '=', { $ctx: 'uid' } as never], ['owner_id', '=', false]],
    },
    { name: 'q_ticket_admin', model: 'q.ticket', groups: ['base.group_system'], perms: permissions, domain: [] },
  ],
};

let manager: PgliteTenantManager;
let tenant: TenantHandle;
let admin: Env;
let ordinary: Env;
let ticketOnly: Env;
let ordinaryUid: number;
let otherUid: number;
let customerId: number;

beforeAll(async () => {
  manager = new PgliteTenantManager({ catalog: new ModuleCatalog([baseModule, mailModule, queueTest]) });
  tenant = await manager.create('mail-template-queue-coverage', ['mail_queue_coverage']);
  admin = tenant.env({ uid: 1 });
  const [company] = (await admin.model('res.company').search([['name', '=', 'My Company']])).ids;
  const [group] = (await admin.model('res.groups').search([['code', '=', 'base.group_user']])).ids;
  const [ticketOnlyGroup] = (await admin.model('res.groups').search([['code', '=', 'base.group_portal']])).ids;
  [ordinaryUid] = (await admin.model('res.users').create({
    name: 'Queue user', login: 'mail-queue-user', company_id: company, company_ids: [company], group_ids: [group],
  })).ids;
  [otherUid] = (await admin.model('res.users').create({
    name: 'Other queue user', login: 'mail-other-user', company_id: company, company_ids: [company], group_ids: [group],
  })).ids;
  ordinary = tenant.env({ uid: ordinaryUid! });
  const [ticketOnlyUid] = (await admin.model('res.users').create({
    name: 'Ticket only user', login: 'mail-ticket-only', company_id: company, company_ids: [company], group_ids: [ticketOnlyGroup],
  })).ids;
  ticketOnly = tenant.env({ uid: ticketOnlyUid! });
  customerId = (await admin.model('res.partner').create({ name: 'Queue customer', email: 'customer@example.test' })).ids[0]!;
}, 120_000);

afterAll(async () => manager?.closeAll());

async function ticket(emailPartner = customerId, ownerId?: number): Promise<number> {
  return (await admin.model('q.ticket').create({
    name: 'Queue target', partner_id: emailPartner, ...(ownerId !== undefined ? { owner_id: ownerId } : {}),
  })).ids[0]!;
}

async function template(partnerTo = 'partner_id', emailTo = "'fallback@example.test'", modelName = 'q.ticket'): Promise<number> {
  return (await admin.model('mail.template').create({
    name: 'Queue template', model_name: modelName, subject: 'For {{ name }}',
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

  it('allows users with model/record and template read access, and enforces ACLs, record rules, and validation without partial writes', async () => {
    const ownRecordId = await ticket(customerId, ordinaryUid);
    const otherRecordId = await ticket(customerId, otherUid);
    const templateId = await template();
    const readonlyRecordId = (await admin.model('q.readonly').create({ name: 'RO target', partner_id: customerId })).ids[0]!;
    const readonlyTemplateId = await template('partner_id', "'ro@example.test'", 'q.readonly');
    const privateRecordId = (await admin.model('q.private').create({ name: 'Secret target' })).ids[0]!;
    const privateTemplateId = await template('', "'secret@example.test'", 'q.private');

    // Ordinary user with read access on model/record and mail.template can queue (even on read-only models)
    const ordinaryMessageId = await new MailTemplateService(ordinary).queue(
      templateId, ownRecordId, '11111111-1111-4111-8111-111111111111',
    );
    expect(ordinaryMessageId).toEqual(expect.any(Number));
    const readonlyMessageId = await new MailTemplateService(ordinary).queue(
      readonlyTemplateId, readonlyRecordId, '11111111-1111-4111-8111-222222222222',
    );
    expect(readonlyMessageId).toEqual(expect.any(Number));

    const before = await counts();

    // Record rule blocks queueing another user's record
    await expect(new MailTemplateService(ordinary).queue(templateId, otherRecordId, '11111111-1111-4111-8111-333333333333'))
      .rejects.toBeInstanceOf(AccessError);
    // Missing model read ACL blocks queueing
    await expect(new MailTemplateService(ordinary).queue(privateTemplateId, privateRecordId, '11111111-1111-4111-8111-444444444444'))
      .rejects.toBeInstanceOf(AccessError);
    // Missing mail.template read ACL blocks queueing
    await expect(new MailTemplateService(ticketOnly).queue(templateId, ownRecordId, '11111111-1111-4111-8111-555555555555'))
      .rejects.toBeInstanceOf(AccessError);

    const service = new MailTemplateService(admin);
    await expect(service.queue(templateId, ownRecordId, 'not-a-uuid')).rejects.toBeInstanceOf(ValidationError);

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
