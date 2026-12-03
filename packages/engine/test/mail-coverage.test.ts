import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  AccessError, ModuleCatalog, PgliteTenantManager, ValidationError, baseModule,
  type Env, type ModuleManifest, type TenantHandle,
} from '../src/index.js';
import { MailTemplateService, mailModule, parseTemplate, validateTemplate, TEMPLATE_LIMITS } from '../src/mail/index.js';

const all = { read: true, write: true, create: true, unlink: true };
const mailTest: ModuleManifest = {
  name: 'mail_coverage', version: '1.0.0', depends: ['mail'],
  models: [
    { name: 'mcov.ticket', origin: 'module', fields: {
      name: { type: 'char' }, amount: { type: 'float' }, deadline: { type: 'date' },
      created_at: { type: 'datetime' }, currency_id: { type: 'many2one', comodel: 'res.currency' },
      line_ids: { type: 'one2many', comodel: 'mcov.line', inverseName: 'ticket_id' },
      secret: { type: 'char', groups: ['base.group_system'] },
    } },
    { name: 'mcov.line', origin: 'module', fields: {
      ticket_id: { type: 'many2one', comodel: 'mcov.ticket', ondelete: 'cascade' },
      label: { type: 'char' }, qty: { type: 'integer' },
    } },
  ],
  access: [
    { model: 'mcov.ticket', group: 'base.group_user', perms: all },
    { model: 'mcov.line', group: 'base.group_user', perms: all },
  ],
  rules: [{ name: 'mail_coverage_owner', model: 'mcov.ticket', groups: ['base.group_user'], perms: all,
    domain: [['create_uid', '=', { $ctx: 'uid' } as never]] }],
};

let manager: PgliteTenantManager;
let tenant: TenantHandle;
let admin: Env;
let user: Env;
let userId: number;
let currencyId: number;

beforeAll(async () => {
  manager = new PgliteTenantManager({ catalog: new ModuleCatalog([baseModule, mailModule, mailTest]) });
  tenant = await manager.create('mail-coverage', ['mail_coverage']);
  admin = tenant.env({ uid: 1 });
  const company = (await admin.model('res.company').search([['name', '=', 'My Company']])).ids[0]!;
  const group = (await admin.model('res.groups').search([['code', '=', 'base.group_user']])).ids[0]!;
  [userId] = (await admin.model('res.users').create({
    name: 'Mail reader', login: 'mail-reader', company_id: company, company_ids: [company], group_ids: [group],
  })).ids;
  user = tenant.env({ uid: userId! });
  currencyId = (await admin.model('res.currency').search([['name', '=', 'USD']])).ids[0]!;
}, 120_000);

afterAll(() => manager.closeAll());

async function createTicket(env: Env, name: string, extras: Record<string, unknown> = {}): Promise<number> {
  return (await env.model('mcov.ticket').create({ name, ...extras })).ids[0]!;
}

describe('mail template coverage paths', () => {
  it('validates parser grammar, filters, nested blocks, and malformed templates', () => {
    expect(parseTemplate('{% if amount > 0 %}{{ amount | money(currency_id) }}{% elif name %}{{ deadline | date }}{% else %}none{% endif %}')).toHaveLength(1);
    expect(parseTemplate('{% for line in line_ids %}{{ line.label }}:{{ line.qty | datetime }}{% endfor %}{# ignored #}')).toHaveLength(1);
    expect(() => validateTemplate({ subject: '{{ amount | unknown }}' })).toThrow(/unknown filter/);
    expect(() => validateTemplate({ body_html: '{{ amount | money }}' })).toThrow(/money needs a currency/);
    expect(() => validateTemplate({ body_html: '{{ deadline | date(today) }}' })).toThrow(/date takes no argument/);
    expect(() => validateTemplate({ body_html: '{% else %}outside{% endif %}' })).toThrow(ValidationError);
    expect(() => validateTemplate({ body_html: '{% if amount %}{% else %}{% elif name %}{% endif %}' })).toThrow(/after 'else'/);
    expect(() => validateTemplate({ body_html: '{{ amount +' })).toThrow(/unclosed/);
    expect(() => validateTemplate({ email_to: 'name + ' })).toThrow(ValidationError);
  });

  it('renders nested templates, supported filters, localized formatting and escaped output', async () => {
    const id = await createTicket(user, '<b>Invoice</b>', {
      amount: 1234.5, deadline: '2026-02-03', created_at: '2026-02-03 14:05:06', currency_id: currencyId,
    });
    await user.model('mcov.line').create([
      { ticket_id: id, label: 'First & item', qty: 2 }, { ticket_id: id, label: 'Skip', qty: 0 },
    ]);
    const service = new MailTemplateService(user);
    const [mail] = await service.renderInline('mcov.ticket', [id], {
      subject: 'For {{ name }}',
      body_html: '<h1>{{ name }}</h1>{% if amount > 1000 %}{% for line in line_ids %}{% if line.qty %}<p>{{ line.label }} x{{ line.qty }}</p>{% endif %}{% endfor %}{% endif %}'
        + '<time>{{ deadline | date }}</time><time>{{ created_at | datetime }}</time><b>{{ amount | money(currency_id) }}</b>',
      lang: "'fr_FR'",
    });
    expect(mail!.subject).toBe('For <b>Invoice</b>');
    expect(mail!.body_html).toContain('<h1>&lt;b&gt;Invoice&lt;/b&gt;</h1>');
    expect(mail!.body_html).toContain('<p>First &amp; item x2</p>');
    expect(mail!.body_html).not.toContain('Skip');
    expect(mail!.body_html).toContain('03/02/2026');
    expect(mail!.body_html).toContain('1 234,50');
    expect(mail!.lang).toBe('fr_FR');
    const [dateOnly] = await service.renderInline('mcov.ticket', [id], { body_html: '{{ deadline | date }}', lang: "'fr_FR'" });
    expect(dateOnly!.body_html).toBe('03/02/2026');
    await expect(service.renderInline('mcov.ticket', [id], { body_html: '{{ amount | date }}' })).rejects.toThrow(/date needs a date/);
    await expect(service.renderInline('mcov.ticket', [id], { body_html: '{{ "not-money" | money(currency_id) }}' })).rejects.toThrow(/money needs a number/);
  });

  it('enforces parser, output, record-count, field, and caller access limits', async () => {
    const visible = await createTicket(user, 'visible');
    await admin.model('mcov.ticket').browse(visible).write({ secret: 'hidden' });
    const hidden = await createTicket(admin, 'admin-only');
    const service = new MailTemplateService(user);
    const oldOutput = TEMPLATE_LIMITS.maxOutput;
    TEMPLATE_LIMITS.maxOutput = 4;
    try {
      await expect(service.renderInline('mcov.ticket', [visible], { body_html: '12345' })).rejects.toThrow(/output quota/);
    } finally {
      TEMPLATE_LIMITS.maxOutput = oldOutput;
    }
    await expect(service.renderInline('mcov.ticket', [visible], { body_html: '{{ missing_field }}' })).rejects.toThrow(/unknown field/);
    await expect(service.renderInline('mcov.ticket', [visible], { body_html: '{{ record.secret }}' })).rejects.toBeInstanceOf(AccessError);
    await expect(service.renderInline('mcov.ticket', [hidden], { body_html: '{{ name }}' })).rejects.toBeInstanceOf(AccessError);
    await expect(service.renderInline('mcov.ticket', [], { body_html: 'x' })).rejects.toThrow(/Render 1 to/);
    await expect(service.renderInline('mcov.ticket', [0], { body_html: 'x' })).rejects.toThrow(ValidationError);
    await expect(service.renderInline('not.a.model', [visible], { body_html: 'x' })).rejects.toThrow(/Unknown model/);
    await expect(service.renderInline('mcov.ticket', [visible], { body_html: 'x', lang: 'missing_fn()' })).rejects.toThrow(ValidationError);
  });
});
