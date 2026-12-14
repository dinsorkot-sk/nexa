export interface StaffRoles {
  isAdmin: boolean;
  isSalesUser: boolean;
  isSalesManager: boolean;
  isAccountingUser: boolean;
  isAccountingManager: boolean;
  canCancelPostedInvoice: boolean;
  canViewPaymentDetails: boolean;
  canAccessReconciliation: boolean;
  /** Scope of sales/invoice records visible to this user. */
  salesScope: 'all' | 'team' | 'own' | 'none';
}

const ADMIN_GROUPS = new Set(['base.group_system', 'base.group_erp_manager']);

/**
 * Derive role flags and UI capabilities from the user's backend security groups.
 * Backend record rules and ACLs remain authoritative; this helper controls UI
 * affordances, scope notices, and client-side gating.
 */
export function deriveStaffRoles(groups: readonly string[] | undefined): StaffRoles {
  const set = new Set(groups ?? []);
  const isAdmin = [...ADMIN_GROUPS].some((g) => set.has(g));
  const isSalesManager = set.has('th_sales.manager');
  const isSalesUser = set.has('th_sales.user');
  const isAccountingManager = set.has('th_accounting.manager');
  const isAccountingUser = set.has('th_accounting.user');

  const canViewPaymentDetails = isAdmin || isAccountingUser || isAccountingManager;
  const canCancelPostedInvoice = isAdmin || isAccountingManager;
  const canAccessReconciliation = isAdmin || isAccountingUser || isAccountingManager;

  let salesScope: StaffRoles['salesScope'] = 'none';
  if (isAdmin || isAccountingUser || isAccountingManager) {
    salesScope = 'all';
  } else if (isSalesManager) {
    salesScope = 'team';
  } else if (isSalesUser) {
    salesScope = 'own';
  }

  return {
    isAdmin,
    isSalesUser,
    isSalesManager,
    isAccountingUser,
    isAccountingManager,
    canCancelPostedInvoice,
    canViewPaymentDetails,
    canAccessReconciliation,
    salesScope,
  };
}

/**
 * Only an Accounting Manager (or Admin) may cancel a posted customer invoice,
 * and it is done via a full credit note (`x_cancel_requested` + `x_cancel_reason`).
 */
export function isPostedInvoiceCancellable(
  modelName: string,
  values: Record<string, unknown>,
  groups: readonly string[] | undefined,
): boolean {
  if (modelName !== 'x_move') return false;
  if (values.x_move_type !== 'out_invoice') return false;
  if (values.x_state !== 'posted') return false;
  return deriveStaffRoles(groups).canCancelPostedInvoice;
}

/**
 * Detect HTTP 403 / AccessError responses so screens can render a dedicated
 * permission-denied state instead of a generic failure banner.
 */
export function isPermissionDeniedError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const rec = err as { status?: unknown; statusCode?: unknown; name?: unknown };
  return rec.status === 403 || rec.statusCode === 403 || rec.name === 'AccessError';
}

/**
 * Determine whether a workflow button requires an explicit confirmation modal
 * before execution (e.g., confirm order, create invoice, post, cancel, reconcile).
 */
export function requiresConfirmationButton(btn: {
  name?: string | null;
  action?: string | null;
  method?: string | null;
}): boolean {
  const text = `${btn.name || ''} ${btn.action || ''} ${btn.method || ''}`.toLowerCase();
  return /(post|cancel|reverse|confirm|delete|unlink|lock|close|done|void|reject|create_invoice|delivery_validate|reconcile)/.test(
    text,
  );
}

const ACTION_LABEL_KEYS: Record<string, string> = {
  'th_sales.confirm': 'staff.actions.confirmOrder',
  'th_sales.cancel': 'staff.actions.cancelOrder',
  'th_sales.create_invoice': 'staff.actions.createInvoice',
  'th_sales.create_delivery': 'staff.actions.createDelivery',
  'th_sales.delivery_validate': 'staff.actions.validateDelivery',
  'th_sales.invoice_post': 'staff.actions.postInvoice',
  'th_accounting.move_post': 'staff.actions.postEntry',
  'th_accounting.move_cancel': 'staff.actions.cancelDraft',
  'th_accounting.payment_post': 'staff.actions.postPayment',
  'th_accounting.payment_cancel': 'staff.actions.cancelPayment',
  'th_accounting.reconcile': 'staff.actions.reconcile',
  'th_accounting.unreconcile': 'staff.actions.unreconcile',
};

/** Map a known pack action XML ID to an i18n key when available. */
export function staffButtonLabelKey(actionOrMethod: string | null | undefined): string | null {
  if (!actionOrMethod) return null;
  return ACTION_LABEL_KEYS[actionOrMethod] ?? null;
}

/**
 * Reactive staff role helper backed by `useAuthStore()`.
 */
export function useStaffRole() {
  const auth = useAuthStore();
  const roles = computed(() => deriveStaffRoles(auth.me.value?.groups));
  return {
    roles,
    canCancelPostedInvoice: computed(() => roles.value.canCancelPostedInvoice),
    canViewPaymentDetails: computed(() => roles.value.canViewPaymentDetails),
    canAccessReconciliation: computed(() => roles.value.canAccessReconciliation),
    salesScope: computed(() => roles.value.salesScope),
  };
}
