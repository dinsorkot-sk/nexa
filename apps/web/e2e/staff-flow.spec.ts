import http from 'node:http';
import { expect, test, type Page } from '@playwright/test';

interface MockState {
  groups: string[];
  orderState: string;
  invoiceState: string;
  paymentState: string;
  reconciled: boolean;
  emptyList: boolean;
  forceError: boolean;
}

function createDefaultState(): MockState {
  return {
    groups: ['base.group_user', 'th_accounting.manager', 'th_sales.manager'],
    orderState: 'draft',
    invoiceState: 'draft',
    paymentState: 'draft',
    reconciled: false,
    emptyList: false,
    forceError: false,
  };
}

let currentState: MockState = createDefaultState();
let mockServer: http.Server | null = null;

function handleApiRequest(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  bodyText: string,
): void {
  const url = new URL(req.url || '/', 'http://127.0.0.1:3001');
  const path = url.pathname.replace(/^\/api/, '');
  const postData = bodyText ? (JSON.parse(bodyText) as Record<string, unknown>) : null;

  const sendJson = (status: number, data: unknown) => {
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(data));
  };

  if (path === '/bus') {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
    res.end('event: bus.ready\ndata: {}\n\n');
    return;
  }

  if (path === '/auth/me') {
    return sendJson(200, {
      uid: 10,
      name: 'Staff E2E User',
      groups: currentState.groups,
      companyId: 1,
      companyIds: [1],
      plan: 'pro',
    });
  }

  if (path === '/ui/menus') {
    return sendJson(200, {
      menus: [
        {
          xmlId: 'th_sales.menu_sales',
          name: 'การขาย',
          sequence: 20,
          slug: 'sales',
          children: [
            { xmlId: 'th_sales.menu_orders', name: 'คำสั่งขาย', action: 'th_sales.action_orders', sequence: 10, slug: 'orders', children: [] },
            { xmlId: 'th_sales.menu_sale_invoices', name: 'ใบแจ้งหนี้ (ขาย)', action: 'th_sales.action_sale_invoices', sequence: 20, slug: 'sale-invoices', children: [] },
          ],
        },
        {
          xmlId: 'th_accounting.menu_accounting',
          name: 'บัญชี',
          sequence: 30,
          slug: 'accounting',
          children: [
            { xmlId: 'th_accounting.menu_invoices', name: 'ใบแจ้งหนี้', action: 'th_accounting.action_invoices', sequence: 10, slug: 'invoices', children: [] },
            { xmlId: 'th_accounting.menu_payments', name: 'การรับชำระเงิน', action: 'th_accounting.action_payments', sequence: 20, slug: 'payments', children: [] },
            { xmlId: 'th_accounting.menu_reconciliation', name: 'กระทบยอด', action: 'th_accounting.action_reconciliation', sequence: 30, slug: 'reconciliation', children: [] },
          ],
        },
      ],
    });
  }

  if (path === '/platform/tenant') {
    return sendJson(200, { plan: 'pro' });
  }

  if (path.startsWith('/ui/action/')) {
    const xmlId = decodeURIComponent(path.replace('/ui/action/', ''));
    const map: Record<string, { name: string; model: string; context?: Record<string, unknown> }> = {
      'th_sales.action_orders': { name: 'คำสั่งขาย', model: 'x_sale_order' },
      'th_sales.action_sale_invoices': { name: 'ใบแจ้งหนี้ (ขาย)', model: 'x_sale_invoice' },
      'th_accounting.action_invoices': { name: 'ใบแจ้งหนี้', model: 'x_move', context: { defaults: { x_move_type: 'out_invoice' } } },
      'th_accounting.action_payments': { name: 'การรับชำระเงิน', model: 'x_payment' },
      'th_accounting.action_reconciliation': { name: 'กระทบยอด', model: 'x_move_line', context: { nx_page: 'reconciliation' } },
    };
    const entry = map[xmlId] ?? { name: xmlId, model: 'x_sale_order' };
    return sendJson(200, { xmlId, type: 'ir.actions.act_window', ...entry });
  }

  if (path.startsWith('/ui/view/')) {
    const parts = path.split('/');
    const model = parts[3] || '';
    const type = parts[4] || 'list';
    if (type === 'list') {
      const cols: Record<string, string[]> = {
        x_sale_order: ['x_name', 'x_amount_total', 'x_state'],
        x_sale_invoice: ['x_name', 'x_amount_total', 'x_payment_state'],
        x_move: ['x_name', 'x_amount_total', 'x_state', 'x_payment_state'],
        x_payment: ['x_name', 'x_amount', 'x_state'],
      };
      const fields = cols[model] ?? ['x_name'];
      return sendJson(200, {
        arch: { tag: 'list', children: fields.map((name) => ({ tag: 'field', attrs: { name } })) },
        fields: {},
      });
    }
    const formFields: Record<string, string[]> = {
      x_sale_order: ['x_name', 'x_amount_total', 'x_state'],
      x_sale_invoice: ['x_name', 'x_amount_total', 'x_payment_state'],
      x_move: ['x_name', 'x_move_type', 'x_amount_total', 'x_state', 'x_payment_state'],
      x_payment: ['x_name', 'x_amount', 'x_state'],
    };
    const fields = formFields[model] ?? ['x_name'];
    return sendJson(200, {
      arch: {
        tag: 'form',
        children: [{ tag: 'sheet', children: [{ tag: 'group', children: fields.map((name) => ({ tag: 'field', attrs: { name } })) }] }],
      },
      fields: {},
    });
  }

  if (path.endsWith('/fields_get')) {
    return sendJson(200, {
      fields: {
        x_name: { type: 'char', string: 'เลขที่เอกสาร' },
        x_move_type: { type: 'char', string: 'ประเภท', readonly: true },
        x_amount_total: { type: 'monetary', string: 'ยอดรวม', readonly: true },
        x_amount: { type: 'monetary', string: 'จำนวนเงิน' },
        x_state: {
          type: 'selection',
          string: 'สถานะ',
          selection: [['draft', 'ร่าง'], ['sale', 'ยืนยันแล้ว'], ['posted', 'ผ่านรายการแล้ว'], ['cancel', 'ยกเลิก']],
        },
        x_payment_state: {
          type: 'selection',
          string: 'สถานะการชำระเงิน',
          selection: [['not_paid', 'ยังไม่ชำระ'], ['partial', 'ชำระบางส่วน'], ['paid', 'ชำระแล้ว']],
        },
      },
    });
  }

  if (path.endsWith('/filters/list')) {
    return sendJson(200, { filters: [] });
  }

  if (path === '/model/res.company/read') {
    return sendJson(200, { records: [{ id: 1, name: 'บริษัท เน็กซ่า จำกัด' }] });
  }

  if (path.startsWith('/model/x_sale_order/')) {
    if (currentState.forceError) {
      return sendJson(500, { message: 'Simulated server error' });
    }
    if (path.endsWith('/search_read')) {
      const records = currentState.emptyList ? [] : [{ id: 1, x_name: 'SO-2026-0001', x_amount_total: 1070, x_state: currentState.orderState }];
      return sendJson(200, { records });
    }
    if (path.endsWith('/search_count')) {
      return sendJson(200, { count: currentState.emptyList ? 0 : 1 });
    }
    if (path.endsWith('/read')) {
      return sendJson(200, {
        records: [{ id: 1, display_name: 'SO-2026-0001', x_name: 'SO-2026-0001', x_amount_total: 1070, x_state: currentState.orderState }],
      });
    }
    if (path.endsWith('/button')) {
      const action = String(postData?.action || '');
      if (action === 'th_sales.confirm') currentState.orderState = 'sale';
      return sendJson(200, { ok: true });
    }
  }

  if (path.startsWith('/model/x_sale_invoice/')) {
    if (path.endsWith('/search_read')) {
      return sendJson(200, { records: [{ id: 1, x_name: 'INV-2026-0001', x_amount_total: 1070, x_payment_state: 'not_paid' }] });
    }
    if (path.endsWith('/search_count')) {
      return sendJson(200, { count: 1 });
    }
  }

  if (path.startsWith('/model/x_move/')) {
    const isAccounting = currentState.groups.some((g) => g.startsWith('th_accounting.') || g === 'base.group_system');
    if (!isAccounting) {
      return sendJson(403, { message: 'Access denied' });
    }
    if (path.endsWith('/search_read')) {
      return sendJson(200, {
        records: [{ id: 10, x_name: 'INV/2026/0001', x_move_type: 'out_invoice', x_amount_total: 1070, x_state: currentState.invoiceState, x_payment_state: currentState.reconciled ? 'paid' : 'not_paid' }],
      });
    }
    if (path.endsWith('/search_count')) {
      return sendJson(200, { count: 1 });
    }
    if (path.endsWith('/read')) {
      return sendJson(200, {
        records: [{ id: 10, display_name: 'INV/2026/0001', x_name: 'INV/2026/0001', x_move_type: 'out_invoice', x_amount_total: 1070, x_state: currentState.invoiceState, x_payment_state: currentState.reconciled ? 'paid' : 'not_paid' }],
      });
    }
    if (path.endsWith('/button')) {
      if (postData?.action === 'th_accounting.move_post') currentState.invoiceState = 'posted';
      return sendJson(200, { ok: true });
    }
    if (path.endsWith('/write')) {
      currentState.invoiceState = 'cancel';
      return sendJson(200, { ok: true });
    }
  }

  if (path.startsWith('/model/x_payment/')) {
    const isAccounting = currentState.groups.some((g) => g.startsWith('th_accounting.') || g === 'base.group_system');
    if (!isAccounting) {
      return sendJson(403, { message: 'Access denied' });
    }
    if (path.endsWith('/search_read')) {
      return sendJson(200, { records: [{ id: 20, x_name: 'PAY/2026/0001', x_amount: 1070, x_state: currentState.paymentState }] });
    }
    if (path.endsWith('/search_count')) {
      return sendJson(200, { count: 1 });
    }
    if (path.endsWith('/read')) {
      return sendJson(200, { records: [{ id: 20, display_name: 'PAY/2026/0001', x_name: 'PAY/2026/0001', x_amount: 1070, x_state: currentState.paymentState }] });
    }
    if (path.endsWith('/button')) {
      if (postData?.action === 'th_accounting.payment_post') currentState.paymentState = 'posted';
      return sendJson(200, { ok: true });
    }
  }

  if (path.startsWith('/model/x_move_line/')) {
    if (path.endsWith('/search_read')) {
      const lines = currentState.reconciled
        ? []
        : [
            { id: 101, x_name: 'PAY/2026/0001', x_partner_id: [1, 'บริษัท ลูกค้า ทดสอบ จำกัด'], x_date: '2026-12-13', x_residual_currency: -1070, x_amount_currency: -1070 },
            { id: 102, x_name: 'INV/2026/0001', x_partner_id: [1, 'บริษัท ลูกค้า ทดสอบ จำกัด'], x_date: '2026-12-13', x_residual_currency: 1070, x_amount_currency: 1070 },
          ];
      return sendJson(200, { records: lines });
    }
    if (path.endsWith('/button')) {
      currentState.reconciled = true;
      return sendJson(200, { ok: true });
    }
  }

  if (path.startsWith('/ui/buttons/')) {
    const model = path.replace('/ui/buttons/', '');
    if (model === 'x_sale_order') {
      return sendJson(200, {
        buttons: [
          { name: 'Confirm', action: 'th_sales.confirm', method: null, guard: null, records: { 1: { enabled: currentState.orderState === 'draft' } } },
          { name: 'Create Invoice', action: 'th_sales.create_invoice', method: null, guard: null, records: { 1: { enabled: currentState.orderState === 'sale' } } },
        ],
      });
    }
    if (model === 'x_move') {
      return sendJson(200, {
        buttons: [
          { name: null, action: 'th_accounting.move_post', method: null, guard: null, records: { 10: { enabled: currentState.invoiceState === 'draft' } } },
        ],
      });
    }
    if (model === 'x_payment') {
      return sendJson(200, {
        buttons: [
          { name: null, action: 'th_accounting.payment_post', method: null, guard: null, records: { 20: { enabled: currentState.paymentState === 'draft' } } },
        ],
      });
    }
    return sendJson(200, { buttons: [] });
  }

  return sendJson(200, {});
}

async function setStaffCookies(page: Page): Promise<void> {
  await page.context().addCookies([
    { name: 'nexa_token', value: 'e2e-staff-token', domain: '127.0.0.1', path: '/' },
    { name: 'nexa_locale', value: 'th', domain: '127.0.0.1', path: '/' },
    { name: 'nexa_company_id', value: '1', domain: '127.0.0.1', path: '/' },
  ]);
}

test.describe('Staff Flow (#17) — Thai UI, Full Flow & Role States', () => {
  test.describe.configure({ mode: 'serial' });

  test.beforeAll(async () => {
    mockServer = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        handleApiRequest(req, res, Buffer.concat(chunks).toString('utf8'));
      });
    });
    await new Promise<void>((resolve) => {
      mockServer!.listen(3001, '127.0.0.1', () => resolve());
    });
  });

  test.afterAll(async () => {
    await new Promise<void>((resolve) => {
      if (!mockServer) return resolve();
      mockServer.close(() => resolve());
    });
  });

  test.beforeEach(async ({ page }) => {
    currentState = createDefaultState();
    await setStaffCookies(page);
  });

  test('runs full flow: sale confirmation -> invoice -> posting -> payment -> reconciliation', async ({ page }) => {
    // 1. Sales Order -> Confirm (with confirmation modal) -> Create Invoice
    await page.goto('/app/th_sales.action_orders/1', { waitUntil: 'domcontentloaded' });
    await expect(page.getByRole('heading', { name: 'SO-2026-0001' })).toBeVisible();

    const confirmBtn = page.getByRole('button', { name: 'ยืนยันคำสั่งขาย' });
    await expect(confirmBtn).toBeEnabled();
    await confirmBtn.click();
    await expect(page.getByText('ยืนยันการยืนยันคำสั่งขาย')).toBeVisible();
    await page.getByRole('dialog').getByRole('button', { name: 'ยืนยันคำสั่งขาย' }).click();
    await expect(page.getByRole('button', { name: 'สร้างใบแจ้งหนี้' })).toBeEnabled();

    await page.getByRole('button', { name: 'สร้างใบแจ้งหนี้' }).click();
    await expect(page.getByText('ยืนยันการสร้างใบแจ้งหนี้')).toBeVisible();
    await page.getByRole('dialog').getByRole('button', { name: 'สร้างใบแจ้งหนี้' }).click();

    // 2. Invoice -> Post (with confirmation modal) & Accounting Manager posted-cancel visibility
    await page.goto('/app/th_accounting.action_invoices/10', { waitUntil: 'domcontentloaded' });
    await expect(page.getByRole('heading', { name: 'INV/2026/0001' })).toBeVisible();
    const postBtn = page.getByRole('button', { name: 'ผ่านรายการ' });
    await expect(postBtn).toBeEnabled();
    await postBtn.click();
    await expect(page.getByText('ยืนยันการผ่านรายการ')).toBeVisible();
    await page.getByRole('dialog').getByRole('button', { name: 'ผ่านรายการ' }).click();

    // Accounting Manager sees Cancel Posted Invoice (Credit Note)
    await expect(page.getByRole('button', { name: 'ยกเลิกใบแจ้งหนี้ที่ผ่านรายการ (ออกใบลดหนี้)' })).toBeVisible();

    // 3. Payment -> Post (with confirmation modal)
    await page.goto('/app/th_accounting.action_payments/20', { waitUntil: 'domcontentloaded' });
    await expect(page.getByRole('heading', { name: 'PAY/2026/0001' })).toBeVisible();
    await page.getByRole('button', { name: 'ผ่านรายการชำระเงิน' }).click();
    await expect(page.getByText('ยืนยันการผ่านรายการชำระเงิน')).toBeVisible();
    await page.getByRole('dialog').getByRole('button', { name: 'ผ่านรายการชำระเงิน' }).click();

    // 4. Reconciliation via menu action redirect -> match & reconcile
    await page.goto('/app/th_accounting.action_reconciliation', { waitUntil: 'domcontentloaded' });
    await expect(page).toHaveURL(/\/app\/reconciliation/);
    await expect(page.getByRole('heading', { name: 'กระทบยอดการชำระเงิน' })).toBeVisible();

    await page.getByRole('checkbox', { name: /Select payment PAY\/2026\/0001/i }).click();
    await page.getByRole('checkbox', { name: /Select invoice INV\/2026\/0001/i }).click();
    await page.getByRole('button', { name: 'กระทบยอดรายการที่เลือก' }).click();
    await expect(page.getByText('ยืนยันการกระทบยอดการชำระเงิน')).toBeVisible();
    await page.getByRole('dialog').getByRole('button', { name: 'ยืนยัน' }).click();
    await expect(page.getByText('กระทบยอดครบทุกรายการแล้ว')).toBeVisible();
  });

  test('enforces role visibility: sales own/team scope, payment-status-only, and permission-denied', async ({ page }) => {
    currentState.groups = ['base.group_user', 'th_sales.user'];

    // Sales User sees own scope on Sales Orders
    await page.goto('/app/th_sales.action_orders', { waitUntil: 'domcontentloaded' });
    await expect(page.getByText('แสดงเฉพาะรายการของคุณ (พนักงานขาย)')).toBeVisible();

    // Sales User sees payment-status-only notice on Sale Invoices
    await page.goto('/app/th_sales.action_sale_invoices', { waitUntil: 'domcontentloaded' });
    await expect(page.getByText('มุมมองฝ่ายขายแสดงเฉพาะสถานะการชำระเงินเท่านั้น')).toBeVisible();
    await expect(page.getByRole('table').getByText('ยังไม่ชำระ')).toBeVisible();

    // Sales User gets Permission Denied on Reconciliation & Payments
    await page.goto('/app/reconciliation', { waitUntil: 'domcontentloaded' });
    await expect(page.getByText('ไม่มีสิทธิ์เข้าถึง (403)')).toBeVisible();
    await expect(page.getByRole('link', { name: 'กลับสู่พื้นที่ทำงาน' })).toBeVisible();

    await page.goto('/app/th_accounting.action_payments', { waitUntil: 'domcontentloaded' });
    await expect(page.getByText('ไม่มีสิทธิ์เข้าถึง (403)')).toBeVisible();
  });

  test('shows empty and error states on staff list screen', async ({ page }) => {
    currentState.emptyList = true;

    await page.goto('/app/th_sales.action_orders', { waitUntil: 'domcontentloaded' });
    await expect(page.getByText('ไม่พบรายการ')).toBeVisible();

    currentState.emptyList = false;
    currentState.forceError = true;
    await page.reload({ waitUntil: 'domcontentloaded' });
    await expect(page.getByText('ไม่สามารถโหลดรายการได้')).toBeVisible();
    await expect(page.getByRole('button', { name: 'ลองใหม่' })).toBeVisible();
  });
});
