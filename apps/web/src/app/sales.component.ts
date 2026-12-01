import { afterNextRender, Component, computed, inject, Injector, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import {
  ApiError, SalesApi, pageSize, type ButtonState, type Challenge, type DraftLine, type Invoice, type Name,
  type Order, type OrderAction, type OrderLine, type Profile, type Session,
} from './sales-api';

const confirmOrder = 'th_acc.order_confirm';
const createInvoice = 'th_acc.order_invoice';
const stateNames: Record<string, string> = { draft: 'ใบเสนอราคา', sale: 'ใบสั่งขาย', invoiced: 'ออกใบแจ้งหนี้แล้ว' };
const groupNames: Record<string, string> = {
  'th_acc.sales_user': 'ฝ่ายขาย', 'th_acc.sales_manager': 'ผู้จัดการขาย',
  'th_acc.accountant': 'ฝ่ายบัญชี', 'th_acc.acc_manager': 'ผู้จัดการบัญชี', 'base.group_system': 'ผู้ดูแลระบบ',
};
const thaiNumber = new Intl.NumberFormat('th-TH', { maximumFractionDigits: 6 });
const thaiDate = new Intl.DateTimeFormat('th-TH', { dateStyle: 'medium', timeZone: 'UTC' });

interface DraftItem { name: string; qty: number | null; price: number | null; tax: boolean }
interface Alert { text: string; kind: 'notice' | 'error' }
interface Operation {
  api: SalesApi;
  current(): boolean;
  check(): void;
}
interface InvoiceLookup { invoice?: Invoice; reason?: 'missing' | 'multiple' | 'state' | 'access' | 'unavailable' }
interface Detail {
  order: Order;
  lines: OrderLine[];
  lineOffset: number;
  lineCount: number;
  linesUnavailable: boolean;
  button?: ButtonState;
  lookup?: InvoiceLookup;
}
const emptyLine = (): DraftItem => ({ name: '', qty: 1, price: 0, tax: false });
const invoiceMessages = {
  missing: 'ยังไม่พบใบแจ้งหนี้ที่บัญชีนี้อ่านได้',
  multiple: 'พบใบแจ้งหนี้หลายใบสำหรับรายการขายนี้ กรุณาตรวจสอบกับฝ่ายบัญชี',
  state: 'พบใบแจ้งหนี้ แต่สถานะล่าสุดไม่ตรงกับใบแจ้งหนี้ฉบับร่าง',
  access: 'บัญชีนี้ไม่มีสิทธิ์เปิดใบแจ้งหนี้',
  unavailable: 'ตรวจใบแจ้งหนี้ไม่สำเร็จ กรุณาอ่านสถานะล่าสุดอีกครั้ง',
};

@Component({
  selector: 'nexa-sales',
  imports: [FormsModule],
  templateUrl: './sales.component.html',
})
export class SalesComponent {
  protected readonly pageSize = pageSize;
  protected readonly view = signal<'login' | 'list' | 'draft' | 'order' | 'invoice'>('login');
  protected readonly profile = signal<Profile | null>(null);
  protected readonly challenge = signal<Challenge | undefined>(undefined);
  protected readonly alert = signal<Alert | undefined>(undefined);
  protected readonly busy = signal('');
  protected readonly companyName = signal('');
  protected readonly roles = computed(() => this.profile()?.groups.map(group => groupNames[group]).filter(Boolean).join(' / '));
  protected readonly canOfferDraft = computed(() => this.profile()?.groups.some(group =>
    ['th_acc.sales_user', 'th_acc.sales_manager', 'base.group_system'].includes(group)) ?? false);
  protected readonly list = signal<{ records: Order[]; length: number; offset: number } | undefined>(undefined);
  protected readonly detail = signal<Detail | undefined>(undefined);
  protected readonly customers = signal<Name[] | undefined>(undefined);
  protected readonly customerError = signal(false);
  protected readonly vatChoice = signal<Name | undefined>(undefined);
  protected readonly draftItems = signal([emptyLine()]);
  protected readonly labels = signal<Record<string, string>>({});
  protected readonly pendingOrders = signal<ReadonlySet<string>>(new Set());
  protected readonly draftUncertain = signal(false);
  protected readonly actionUncertain = computed(() => {
    const order = this.detail()?.order;
    if (!order) return false;
    return this.pendingOrders().has(this.actionKey(order.id, confirmOrder))
      || this.pendingOrders().has(this.actionKey(order.id, createInvoice));
  });
  protected tenant = '';
  protected loginName = '';
  protected password = '';
  protected code = '';
  protected orderSearch = '';
  protected orderState = '';
  protected customerSearch = '';
  protected partner: Name | undefined;
  protected draftDate = '';
  protected draftStarted = false;
  protected number = (value: number | null) => value == null ? '—' : thaiNumber.format(value);
  protected sameCustomer = (a?: Name, b?: Name) => a?.id === b?.id;
  protected sameSelectedCustomer = (candidate: Name) => candidate.id === this.partner?.id;

  private readonly injector = inject(Injector);
  private generation = 0;
  private api = this.newApi();
  private expiryTimer?: number;
  private tenantName = '';
  private selectedId?: number;

  protected login(): void {
    void this.run('กำลังเข้าสู่ระบบ…', async op => {
      const challenge = this.challenge();
      if (challenge) {
        if (Date.parse(challenge.expiresAt) <= Date.now()) {
          this.cancelChallenge();
          this.notice('รหัสยืนยันหมดอายุ กรุณาเข้าสู่ระบบอีกครั้ง', 'error');
          return;
        }
        const code = this.code;
        this.code = '';
        await this.startSession(op, await op.api.verify(challenge.challengeToken, code));
      } else {
        const password = this.password;
        this.password = '';
        const result = await op.api.login(this.tenant.trim(), this.loginName.trim(), password);
        op.check();
        if ('challengeToken' in result) {
          this.challenge.set(result);
          this.focus('mfa-code');
          return;
        }
        await this.startSession(op, result);
      }
    });
  }

  protected cancelChallenge(): void {
    this.challenge.set(undefined);
    this.code = '';
    this.focus('login-password');
  }

  protected logout(): void {
    void this.run('กำลังออกจากระบบ…', async op => {
      try {
        await op.api.logout();
        op.check();
        this.endSession('ออกจากระบบแล้ว');
      } catch (error) {
        op.check();
        if (error instanceof ApiError && error.status === 401) return;
        this.endSession('ออกจากหน้านี้แล้ว แต่ยืนยันการเพิกถอนเซสชันกับระบบไม่ได้');
      }
    });
  }

  protected showList(offset = 0): void {
    void this.run('กำลังโหลดรายการขาย…', async op => {
      this.view.set('list');
      this.detail.set(undefined);
      this.list.set(undefined);
      await this.loadList(op, offset);
      op.check();
      this.focus('page-title');
    });
  }

  protected resetFilters(): void {
    this.orderSearch = '';
    this.orderState = '';
    this.showList();
  }

  protected showDraft(fresh = false): void {
    if (!this.canOfferDraft()) return;
    void this.run('กำลังโหลดข้อมูลใบเสนอราคา…', async op => {
      const company = this.company();
      if (fresh) this.resetDraft();
      this.draftStarted = true;
      this.view.set('draft');
      this.customers.set(undefined);
      const vat = await this.optional(op.api.companyVat(company));
      op.check();
      this.vatChoice.set(vat);
      await this.loadCustomers(op);
      op.check();
      this.focus('page-title');
    });
  }

  protected searchCustomers(): void {
    void this.run('กำลังค้นหาลูกค้า…', op => this.loadCustomers(op));
  }

  protected addLine(): void {
    this.draftItems.update(lines => [...lines, emptyLine()]);
    this.focus('item-name-' + this.draftItems().length);
  }

  protected removeLine(index: number): void {
    this.draftItems.update(lines => lines.filter((_, i) => i !== index));
    this.focus('item-name-' + Math.min(index + 1, this.draftItems().length));
  }

  protected saveDraft(): void {
    if (!this.canOfferDraft() || this.draftUncertain()) return;
    void this.run('กำลังบันทึกร่าง…', async op => {
      const company = this.company();
      const partner = this.partner;
      if (!partner) {
        this.notice('เลือกลูกค้าจากผลค้นหาก่อนบันทึก', 'error');
        return;
      }
      const items = this.draftItems();
      const vat = this.vatChoice();
      if (!/^\d{4}-\d{2}-\d{2}$/.test(this.draftDate) || !items.length || items.some(item =>
        !item.name.trim() || item.qty == null || !Number.isFinite(item.qty) || item.qty <= 0
        || item.price == null || !Number.isFinite(item.price) || item.price < 0 || (item.tax && !vat))) {
        this.notice('ตรวจวันที่ รายละเอียด จำนวน และราคาในฟอร์มก่อนบันทึก', 'error');
        return;
      }
      const lines: DraftLine[] = items.map(item => ({
        x_name: item.name.trim(), x_qty: item.qty!, x_price_unit: item.price!, ...(item.tax && vat ? { x_tax_id: vat.id } : {}),
      }));
      let id: number;
      try {
        id = await op.api.create(company, partner.id, this.draftDate, lines);
      } catch (error) {
        op.check();
        if (error instanceof ApiError && !error.uncertain) throw error;
        this.draftUncertain.set(true);
        this.busy.set('กำลังอ่านรายการขายล่าสุด…');
        // Without a returned id the list cannot identify this mutation unambiguously.
        const latest = await this.optional(op.api.orders(company, '', '', 0));
        op.check();
        this.notice(latest
          ? 'อ่านรายการขายล่าสุดแล้ว แต่ยังระบุร่างจากคำขอนี้ไม่ได้ เปิดรายการขายเพื่อตรวจสอบ'
          : 'ยังยืนยันผลการบันทึกร่างไม่ได้ เปิดรายการขายเพื่อตรวจสอบ', 'error');
        return;
      }
      op.check();
      this.resetDraft();
      this.selectedId = id;
      this.view.set('order');
      this.detail.set(undefined);
      await this.loadOrder(op, id);
      op.check();
      this.notice('บันทึกใบเสนอราคาฉบับร่างแล้ว');
    });
  }

  protected showOrder(id: number): void {
    void this.run('กำลังอ่านรายละเอียดและสิทธิ์…', async op => {
      this.selectedId = id;
      this.view.set('order');
      this.detail.set(undefined);
      const order = await this.loadOrder(op, id);
      op.check();
      if (this.actionUncertain()) {
        this.notice('ยังยืนยันผลคำขอเดิมไม่ได้ ตรวจสถานะล่าสุดก่อนทำรายการต่อ', 'error');
      } else if (order.x_state === 'invoiced' && this.detail()?.lookup?.invoice) {
        this.notice('พบใบแจ้งหนี้ฉบับร่างที่เปิดได้');
      }
      this.focus('page-title');
    });
  }

  protected refreshOrder(): void {
    if (this.selectedId) this.showOrder(this.selectedId);
  }

  protected pageLines(offset: number): void {
    const detail = this.detail();
    if (!detail) return;
    void this.run('กำลังโหลดบรรทัดรายการ…', async op => {
      const company = this.company();
      const lines = await op.api.lines(company, detail.order.id, offset);
      await this.loadLabels(op, company, [detail.order], lines.records);
      op.check();
      this.detail.set({ ...detail, lines: lines.records, lineCount: lines.length, lineOffset: offset });
      this.focus('line-title');
    }, true);
  }

  protected openInvoice(): void {
    const id = this.selectedId;
    if (!id) return;
    void this.run('กำลังตรวจสถานะใบแจ้งหนี้…', async op => {
      this.detail.set(undefined);
      await this.loadOrder(op, id);
      op.check();
      if (this.detail()?.lookup?.invoice) {
        this.view.set('invoice');
        this.focus('page-title');
      } else {
        this.view.set('order');
        this.reportInvoice();
      }
    }, true);
  }

  protected askConfirm(dialog: HTMLDialogElement): void {
    if (this.busy() || this.actionUncertain() || !this.detail()?.button?.enabled) return;
    dialog.showModal();
  }

  protected execute(action: 'confirm' | 'invoice', dialog?: HTMLDialogElement): void {
    const current = this.detail();
    const target = action === 'confirm' ? confirmOrder : createInvoice;
    if (this.busy() || this.actionUncertain() || !current?.button?.enabled || this.actionFor(current.order) !== target) return;
    dialog?.close();
    void this.run(action === 'confirm' ? 'กำลังยืนยันใบสั่งขาย…' : 'กำลังสร้างใบแจ้งหนี้ฉบับร่าง…', async op => {
      const company = this.company();
      const id = current.order.id;
      const key = this.actionKey(id, target);
      this.markOrderPending(key, true);
      this.detail.set(undefined);
      let acknowledged = false;
      let rejected: ApiError | undefined;
      try {
        acknowledged = await op.api.execute(id, target);
      } catch (error) {
        op.check();
        if (error instanceof ApiError && !error.uncertain) {
          rejected = error;
          this.markOrderPending(key, false);
        }
      }
      op.check();

      this.busy.set('กำลังตรวจสถานะล่าสุด…');
      const state = await this.readAfterAction(op, company, id, target, rejected === undefined);
      await this.presentOrder(op, company, state.order, state.lookup);
      op.check();
      if (rejected) {
        if (rejected.status === 403) this.notice('บัญชีนี้ไม่มีสิทธิ์ทำรายการดังกล่าว', 'error');
        else this.notice('ทำรายการไม่สำเร็จ ระบบโหลดสถานะล่าสุดให้ตรวจอีกครั้ง', 'error');
        return;
      }
      if (target === createInvoice && state.lookup?.invoice) {
        this.view.set('invoice');
        this.notice('พบใบแจ้งหนี้ฉบับร่างของรายการขายนี้');
      } else if (target === confirmOrder && ['sale', 'invoiced'].includes(state.order.x_state)) {
        this.notice('รายการขายได้รับการยืนยันแล้ว');
      } else if (target === createInvoice && state.lookup?.reason && state.order.x_state === 'invoiced') {
        this.reportInvoice();
      } else {
        this.notice(acknowledged ? 'ระบบตอบรับแล้ว แต่ยังยืนยันผลล่าสุดไม่ได้' : 'ยังยืนยันผลคำขอไม่ได้ กรุณาอ่านสถานะล่าสุด', 'error');
      }
    }, true);
  }

  protected orderStatus(value: string): string {
    return stateNames[value] ?? 'สถานะอื่น';
  }

  protected label(model: string, id: number | null): string {
    return id ? this.labels()[model + ':' + id] ?? '#' + id : '—';
  }

  protected date(value: string | null | undefined): string {
    if (!value || value.trim() !== value) return '—';
    const day = /^(\d{4}-\d{2}-\d{2})(?:T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2}))?$/.exec(value)?.[1];
    if (!day || !Number.isFinite(Date.parse(value))) return '—';
    // x_date is a calendar date. Keep the day from the wire value even if the ISO suffix has an offset.
    const date = new Date(day + 'T00:00:00Z');
    // Some invalid dates (e.g. February 30) roll into the next month in Date parsing.
    return date.toISOString().slice(0, 10) === day ? thaiDate.format(date) : '—';
  }

  protected money(value: number | null, currency: number): string {
    if (typeof value !== 'number' || !Number.isFinite(value)) return '—';
    const code = this.labels()['res.currency:' + currency];
    if (code && /^[A-Z]{3}$/.test(code)) return new Intl.NumberFormat('th-TH', { style: 'currency', currency: code }).format(value);
    return this.number(value);
  }

  protected buttonReason(button: ButtonState | undefined): string {
    if (this.actionUncertain()) return 'ยังยืนยันผลคำขอเดิมไม่ได้ อ่านสถานะล่าสุดก่อน';
    if (button?.reason === 'access') return 'บัญชีนี้ไม่มีสิทธิ์ทำรายการ';
    if (button?.reason === 'guard' || button?.reason === 'blocked') return 'ข้อมูลหรือสถานะปัจจุบันยังทำรายการนี้ไม่ได้';
    return 'ยังตรวจความพร้อมของปุ่มไม่ได้ กรุณาอ่านสถานะล่าสุด';
  }

  protected invoiceMessage(lookup: InvoiceLookup): string {
    return lookup.reason ? invoiceMessages[lookup.reason] : '';
  }

  private async startSession(op: Operation, session: Session): Promise<void> {
    op.check();
    const expires = Date.parse(session.expiresAt);
    if (session.tokenType !== 'Bearer' || !session.accessToken || !Number.isFinite(expires) || expires <= Date.now()) {
      throw new ApiError(401);
    }
    op.api.setSession(session);
    let profile: Profile;
    try {
      profile = await op.api.me();
    } catch (error) {
      op.check();
      op.api.setSession();
      throw error;
    }
    op.check();
    this.tenantName = this.tenant.trim();
    this.challenge.set(undefined);
    this.profile.set(profile);
    this.view.set('list');
    this.watchExpiry(op, expires);
    op.check();
    if (profile.companyId && profile.companyIds.includes(profile.companyId)) {
      const record = await this.optional(op.api.names('res.company', profile.companyId, [['id', '=', profile.companyId]]));
      op.check();
      this.companyName.set(record?.[0]?.display_name || 'บริษัท #' + profile.companyId);
      await this.loadList(op, 0);
    } else {
      this.notice('บัญชีนี้ยังไม่มีบริษัทหลักที่ใช้งานได้', 'error');
    }
    op.check();
    this.focus('page-title');
  }

  private newApi(): SalesApi {
    const generation = this.generation;
    return new SalesApi(() => {
      if (generation === this.generation) this.endSession('เซสชันหมดอายุ กรุณาเข้าสู่ระบบอีกครั้ง');
    });
  }

  private watchExpiry(op: Operation, expires: number): void {
    if (!op.current()) return;
    window.clearTimeout(this.expiryTimer);
    const remaining = expires - Date.now();
    if (remaining <= 0) this.endSession('เซสชันหมดอายุ กรุณาเข้าสู่ระบบอีกครั้ง');
    else this.expiryTimer = window.setTimeout(() => this.watchExpiry(op, expires), Math.min(remaining, 2_147_483_647));
  }

  private endSession(message: string): void {
    this.generation++;
    window.clearTimeout(this.expiryTimer);
    this.api.close();
    this.api = this.newApi();
    this.profile.set(null);
    this.challenge.set(undefined);
    this.password = '';
    this.code = '';
    this.busy.set('');
    this.list.set(undefined);
    this.detail.set(undefined);
    this.customers.set(undefined);
    this.customerError.set(false);
    this.vatChoice.set(undefined);
    this.companyName.set('');
    this.labels.set({});
    this.resetDraft();
    this.orderSearch = '';
    this.orderState = '';
    this.selectedId = undefined;
    this.tenantName = '';
    this.view.set('login');
    this.notice(message);
  }

  private company(): number {
    const profile = this.profile();
    if (!profile?.companyId || !profile.companyIds.includes(profile.companyId)) throw new ApiError(403);
    return profile.companyId;
  }

  private async loadList(op: Operation, offset: number): Promise<void> {
    op.check();
    const company = this.company();
    const result = await op.api.orders(company, this.orderSearch.trim(), this.orderState, offset);
    op.check();
    if (offset > 0 && result.records.length === 0) {
      await this.loadList(op, 0);
      return;
    }
    const records = result.records.filter(order => order.x_company_id === company);
    await this.loadLabels(op, company, records);
    op.check();
    this.list.set({ ...result, records, offset });
  }

  private async loadCustomers(op: Operation): Promise<void> {
    op.check();
    this.customerError.set(false);
    this.customers.set(undefined);
    try {
      const customers = await op.api.customers(this.company(), this.customerSearch.trim());
      op.check();
      this.customers.set(customers);
    } catch (error) {
      op.check();
      if (error instanceof ApiError && error.status === 401) throw error;
      this.customerError.set(true);
      throw error;
    }
  }

  private async loadOrder(op: Operation, id: number): Promise<Order> {
    op.check();
    const company = this.company();
    const order = await op.api.order(company, id);
    op.check();
    const lookup = order.x_state === 'invoiced' || this.pendingOrders().has(this.actionKey(id, createInvoice))
      ? await this.findInvoice(op, company, order) : undefined;
    await this.presentOrder(op, company, order, lookup);
    return order;
  }

  private async presentOrder(op: Operation, company: number, order: Order, lookup?: InvoiceLookup): Promise<void> {
    op.check();
    if (order.x_state === 'sale' || order.x_state === 'invoiced') {
      this.markOrderPending(this.actionKey(order.id, confirmOrder), false);
    }
    if (lookup?.invoice) this.markOrderPending(this.actionKey(order.id, createInvoice), false);
    const action = this.actionFor(order);
    const [lines, button] = await Promise.all([
      this.optional(op.api.lines(company, order.id, 0)),
      action && !this.pendingOrders().has(this.actionKey(order.id, action))
        ? this.optional(op.api.buttons(order.id, action)) : undefined,
    ]);
    await this.loadLabels(op, company, lookup?.invoice ? [order, lookup.invoice] : [order], lines?.records);
    op.check();
    this.detail.set({
      order, lines: lines?.records ?? [], lineCount: lines?.length ?? 0, lineOffset: 0,
      linesUnavailable: !lines, button, lookup,
    });
  }

  private actionFor(order: Order): OrderAction | undefined {
    if (order.x_state === 'draft') return confirmOrder;
    if (order.x_state === 'sale') return createInvoice;
    return undefined;
  }

  private async readAfterAction(op: Operation, company: number, id: number, action: OrderAction, mayHaveRun: boolean) {
    const read = async () => {
      op.check();
      const order = await op.api.order(company, id);
      op.check();
      const lookup = order.x_state === 'invoiced' || (action === createInvoice && mayHaveRun)
        ? await this.findInvoice(op, company, order) : undefined;
      return { order, lookup };
    };
    let result: Awaited<ReturnType<typeof read>>;
    try {
      result = await read();
    } catch (error) {
      op.check();
      if (!mayHaveRun || !(error instanceof ApiError) || !error.uncertain) throw error;
      await new Promise<void>(resolve => window.setTimeout(resolve, 600));
      return read();
    }
    op.check();
    const reason = result.lookup?.reason;
    if (mayHaveRun && (action === confirmOrder ? result.order.x_state === 'draft'
      : reason === 'missing' || reason === 'unavailable' || (reason === 'state' && result.order.x_state === 'sale'))) {
      await new Promise<void>(resolve => window.setTimeout(resolve, 600));
      result = await read();
    }
    return result;
  }

  private async findInvoice(op: Operation, company: number, order: Order): Promise<InvoiceLookup> {
    op.check();
    try {
      const { records, length } = await op.api.invoices(company, order.id);
      op.check();
      if (length > 1 || records.length > 1) return { reason: 'multiple' };
      const invoice = records[0];
      if (length === 0 && !invoice) return { reason: 'missing' };
      if (length !== 1 || !invoice || invoice.x_company_id !== company || invoice.x_order_id !== order.id
        || invoice.x_type !== 'invoice' || invoice.x_state !== 'draft' || order.x_state !== 'invoiced') return { reason: 'state' };
      return { invoice };
    } catch (error) {
      op.check();
      if (error instanceof ApiError && error.status === 401) throw error;
      return { reason: error instanceof ApiError && error.status === 403 ? 'access' : 'unavailable' };
    }
  }

  private async loadLabels(op: Operation, company: number, records: (Order | Invoice)[], lines: OrderLine[] = []): Promise<void> {
    op.check();
    const entities = [
      { model: 'res.partner', ids: records.map(order => order.x_partner_id) },
      { model: 'res.currency', ids: records.map(order => order.x_currency_id) },
      { model: 'account.tax', ids: lines.map(line => line.x_tax_id) },
    ];
    const batches = await Promise.all(entities.map(async ({ model, ids }) => {
      const positiveIds = [...new Set(ids.filter((id): id is number => typeof id === 'number' && id > 0))];
      const names = positiveIds.length
        ? await this.optional(op.api.names(model, company, [['id', 'in', positiveIds]], '', pageSize + 1))
        : [];
      return { model, positiveIds, names: names ?? [] };
    }));
    op.check();
    this.labels.update(current => {
      const labels = { ...current };
      for (const { model, positiveIds, names } of batches) {
        for (const id of positiveIds) delete labels[model + ':' + id];
        for (const name of names) labels[model + ':' + name.id] = name.display_name;
      }
      return labels;
    });
  }

  private async optional<T>(promise: Promise<T>): Promise<T | undefined> {
    try {
      return await promise;
    } catch (error) {
      if (error instanceof ApiError && error.status === 401) throw error;
      return undefined;
    }
  }

  private resetDraft(): void {
    this.partner = undefined;
    this.customerSearch = '';
    this.draftDate = '';
    this.draftItems.set([emptyLine()]);
    this.draftStarted = false;
    this.draftUncertain.set(false);
  }

  private actionKey(id: number, action: OrderAction): string {
    return JSON.stringify([this.tenantName, this.profile()?.companyId, id, action]);
  }

  private markOrderPending(key: string, active: boolean): void {
    this.pendingOrders.update(current => {
      const next = new Set(current);
      if (active) next.add(key);
      else next.delete(key);
      return next;
    });
  }

  private reportInvoice(): void {
    const lookup = this.detail()?.lookup;
    this.notice(lookup ? this.invoiceMessage(lookup) : 'ยังตรวจสอบใบแจ้งหนี้ฉบับร่างไม่ได้', 'error');
  }

  private notice(text: string, kind: Alert['kind'] = 'notice'): void {
    this.alert.set({ text, kind });
    this.focus('sales-alert');
  }

  private focus(id: string): void {
    const generation = this.generation;
    afterNextRender(() => {
      if (generation === this.generation) document.getElementById(id)?.focus();
    }, { injector: this.injector });
  }

  private async run(progress: string, work: (op: Operation) => Promise<void>, clearOnForbidden = false): Promise<void> {
    if (this.busy()) return;
    const generation = this.generation;
    const current = () => generation === this.generation;
    const op: Operation = {
      api: this.api,
      current,
      check: () => { if (!current()) throw new ApiError(401); },
    };
    this.alert.set(undefined);
    this.busy.set(progress);
    try {
      await work(op);
    } catch (error) {
      if (!op.current()) return;
      const status = error instanceof ApiError ? error.status : 0;
      if (clearOnForbidden && (status === 403 || status === 404)) {
        this.detail.set(undefined);
        this.view.set('order');
      }
      if (status === 401) this.notice('ข้อมูลเข้าสู่ระบบหรือรหัสยืนยันไม่ถูกต้อง หรือหมดอายุแล้ว', 'error');
      else if (status === 403 || status === 404) this.notice('บัญชีนี้ไม่มีสิทธิ์ หรือเอกสารไม่พร้อมใช้งาน', 'error');
      else if (status === 409) this.notice('ข้อมูลถูกเปลี่ยนแล้ว กรุณาอ่านสถานะล่าสุด', 'error');
      else if (status === 422 || status === 400) this.notice('ระบบไม่รับข้อมูลนี้ กรุณาตรวจข้อมูลก่อนทำรายการอีกครั้ง', 'error');
      else if (status === 429) this.notice('มีคำขอมากเกินไป กรุณารอสักครู่แล้วลองใหม่', 'error');
      else this.notice('ติดต่อระบบไม่สำเร็จ กรุณาตรวจสถานะล่าสุด', 'error');
    } finally {
      if (op.current()) this.busy.set('');
    }
  }
}
