export interface Session {
  tokenType: 'Bearer';
  accessToken: string;
  expiresAt: string;
}

export interface Challenge {
  challengeToken: string;
  expiresAt: string;
}

export interface Profile {
  uid: number;
  name: string;
  groups: string[];
  companyId: number | null;
  companyIds: number[];
}

export interface Name {
  id: number;
  display_name: string;
}

export interface Order {
  id: number;
  x_company_id: number;
  x_partner_id: number | null;
  x_currency_id: number;
  x_date: string;
  x_state: string;
  x_amount_total: number | null;
}

export interface OrderLine {
  id: number;
  x_name: string;
  x_qty: number | null;
  x_price_unit: number | null;
  x_tax_id: number | null;
  x_subtotal: number | null;
}

export interface Invoice {
  id: number;
  x_company_id: number;
  x_order_id: number;
  x_partner_id: number | null;
  x_currency_id: number;
  x_type: string;
  x_state: string;
  x_name: string | null;
  x_date: string;
  x_amount_untaxed: number | null;
  x_amount_tax: number | null;
  x_amount_total: number | null;
}

export interface DraftLine {
  x_name: string;
  x_qty: number;
  x_price_unit: number;
  x_tax_id?: number;
}

export interface ButtonState {
  enabled: boolean;
  reason?: 'guard' | 'access' | 'blocked' | 'error';
}

export type OrderAction = 'th_acc.order_confirm' | 'th_acc.order_invoice';
type Domain = (['x_company_id' | 'x_order_id' | 'x_type' | 'x_state' | 'x_partner_id.name' | 'id' | 'user_ids' | 'owner_company_ids', '=' | 'ilike' | 'in', string | number | number[] | boolean])[];
interface Page<T> {
  records: T[];
  length: number;
}

const orderFields = ['id', 'x_company_id', 'x_partner_id', 'x_currency_id', 'x_date', 'x_state', 'x_amount_total'];
const invoiceFields = [
  'id', 'x_order_id', 'x_type', 'x_state', 'x_company_id', 'x_name', 'x_partner_id',
  'x_currency_id', 'x_date', 'x_amount_untaxed', 'x_amount_tax', 'x_amount_total',
];
export const pageSize = 20;

export class ApiError extends Error {
  constructor(readonly status: number) {
    super('Sales API request failed');
  }

  get uncertain(): boolean {
    return this.status === 0 || this.status === 408 || this.status >= 500;
  }
}

export class SalesApi {
  private readonly lifetime = new AbortController();
  private session?: { token: string; expiresAt: number };

  constructor(private readonly onExpired: () => void) {}

  setSession(session?: Session): void {
    this.session = session && { token: session.accessToken, expiresAt: Date.parse(session.expiresAt) };
  }

  close(): void {
    this.session = undefined;
    this.lifetime.abort();
  }

  async login(tenant: string, login: string, password: string): Promise<Session | Challenge> {
    const { status, data } = await this.request<Session | Challenge>('auth/login', { tenant, login, password }, false);
    if (status === 202 && 'challengeToken' in data) return data;
    if (status === 200 && 'accessToken' in data) return data;
    throw new ApiError(0);
  }

  async verify(challengeToken: string, code: string): Promise<Session> {
    return (await this.request<Session>('auth/login/verify', { challengeToken, code }, false)).data;
  }

  async me(): Promise<Profile> {
    return (await this.request<Profile>('auth/me')).data;
  }

  async logout(): Promise<void> {
    await this.request('auth/logout', {});
  }

  orders(company: number, query: string, state: string, offset: number): Promise<Page<Order>> {
    const domain: Domain = [['x_company_id', '=', company]];
    if (state) domain.push(['x_state', '=', state]);
    if (query) {
      const number = /^(?:#)?([1-9][0-9]{0,9})$/.exec(query);
      if (number && Number(number[1]) <= 2_147_483_647) domain.push(['id', '=', Number(number[1])]);
      else domain.push(['x_partner_id.name', 'ilike', query]);
    }
    return this.model('x_sale_order', 'search_read', company, { domain, fields: orderFields, order: 'id desc', limit: pageSize, offset });
  }

  async order(company: number, id: number): Promise<Order> {
    const { records } = await this.model<{ records: Order[] }>('x_sale_order', 'read', company, {
      ids: [id], fields: orderFields,
    });
    const record = records[0];
    if (records.length !== 1 || record.id !== id || record.x_company_id !== company) throw new ApiError(404);
    return record;
  }

  lines(company: number, id: number, offset: number): Promise<Page<OrderLine>> {
    return this.model('x_sale_order_line', 'search_read', company, {
      domain: [['x_order_id', '=', id]], fields: ['id', 'x_name', 'x_qty', 'x_price_unit', 'x_tax_id', 'x_subtotal'],
      order: 'id asc', limit: pageSize, offset,
    });
  }

  customers(company: number, name: string): Promise<Name[]> {
    return this.names('res.partner', company, [['user_ids', '=', false], ['owner_company_ids', '=', false]], name);
  }

  async names(model: string, company: number, domain: Domain, name = '', limit = 30): Promise<Name[]> {
    return (await this.model<{ records: Name[] }>(model, 'name_search', company, { name, domain, limit })).records;
  }

  async companyVat(company: number): Promise<Name | undefined> {
    const { records } = await this.model<{ records: { x_vat_tax_id?: number }[] }>(
      'res.company', 'read', company, { ids: [company], fields: ['x_vat_tax_id'] },
    );
    const tax = records[0]?.x_vat_tax_id;
    if (typeof tax === 'number' && tax > 0) return (await this.names('account.tax', company, [['id', '=', tax]]))[0];
    return undefined;
  }

  async create(company: number, partner: number, date: string, lines: DraftLine[]): Promise<number> {
    const { ids } = await this.model<{ ids: number[] }>('x_sale_order', 'create', company, {
      values: {
        x_partner_id: partner, x_date: date,
        x_line_ids: lines.map(values => ({ op: 'create', values })),
      },
    });
    if (ids?.length !== 1 || !Number.isSafeInteger(ids[0]) || ids[0] <= 0) throw new ApiError(0);
    return ids[0];
  }

  async buttons(id: number, action: OrderAction): Promise<ButtonState | undefined> {
    const { data } = await this.request<{ buttons: { action: string | null; records?: Record<number, ButtonState> }[] }>(
      'ui/buttons/x_sale_order', { ids: [id] },
    );
    return data.buttons.find(button => button.action === action)?.records?.[id];
  }

  async execute(id: number, action: OrderAction): Promise<boolean> {
    const { data } = await this.request<{ result?: { done?: number[]; skipped?: number[] } }>(
      'model/x_sale_order/button', { ids: [id], action },
    );
    return data.result?.done?.includes(id) === true && data.result.skipped?.length === 0;
  }

  invoices(company: number, id: number): Promise<Page<Invoice>> {
    return this.model('x_invoice', 'search_read', company, {
      domain: [['x_order_id', '=', id], ['x_type', '=', 'invoice'], ['x_company_id', '=', company]],
      fields: invoiceFields, limit: 2,
    });
  }

  private async model<T>(model: string, method: string, company: number, body: object): Promise<T> {
    return (await this.request<T>('model/' + model + '/' + method, { ...body, context: { companyIds: [company] } })).data;
  }

  private async request<T>(path: string, body?: object, authorized = true): Promise<{ status: number; data: T }> {
    const session = authorized ? this.session : undefined;
    const check = () => {
      if (this.lifetime.signal.aborted || (authorized && (!session || session !== this.session))) throw new ApiError(401);
      if (session && Date.now() >= session.expiresAt) {
        this.onExpired();
        throw new ApiError(401);
      }
    };
    check();
    const headers: Record<string, string> = { Accept: 'application/json' };
    if (body) headers['Content-Type'] = 'application/json';
    if (session) headers['Authorization'] = 'Bearer ' + session.token;
    let response: Response;
    let data: unknown;
    try {
      response = await fetch('/api/' + path, {
        method: body ? 'POST' : 'GET', headers, body: body ? JSON.stringify(body) : undefined,
        credentials: 'same-origin', redirect: 'error', cache: 'no-store',
        signal: AbortSignal.any([this.lifetime.signal, AbortSignal.timeout(15_000)]),
      });
      data = await response.json().catch(() => undefined);
    } catch {
      check();
      throw new ApiError(0);
    }
    check();
    if (response.status === 401 && authorized) this.onExpired();
    if (!response.ok) throw new ApiError(response.status);
    if (data === undefined && path !== 'auth/logout') throw new ApiError(0);
    return { status: response.status, data: data as T };
  }
}
