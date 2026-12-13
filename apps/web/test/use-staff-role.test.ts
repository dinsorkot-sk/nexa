import { describe, expect, it } from 'vitest';
import {
  deriveStaffRoles,
  isPermissionDeniedError,
  isPostedInvoiceCancellable,
  requiresConfirmationButton,
  staffButtonLabelKey,
} from '../app/composables/useStaffRole';

describe('useStaffRole helpers', () => {
  it('derives own scope and payment-status-only access for sales user', () => {
    const roles = deriveStaffRoles(['base.group_user', 'th_sales.user']);
    expect(roles.isSalesUser).toBe(true);
    expect(roles.isSalesManager).toBe(false);
    expect(roles.salesScope).toBe('own');
    expect(roles.canViewPaymentDetails).toBe(false);
    expect(roles.canAccessReconciliation).toBe(false);
    expect(roles.canCancelPostedInvoice).toBe(false);
  });

  it('derives team scope and payment-status-only access for sales manager', () => {
    const roles = deriveStaffRoles(['base.group_user', 'th_sales.user', 'th_sales.manager']);
    expect(roles.isSalesManager).toBe(true);
    expect(roles.salesScope).toBe('team');
    expect(roles.canViewPaymentDetails).toBe(false);
    expect(roles.canAccessReconciliation).toBe(false);
    expect(roles.canCancelPostedInvoice).toBe(false);
  });

  it('derives full read/reconciliation access but no posted-invoice cancel for accounting user', () => {
    const roles = deriveStaffRoles(['base.group_user', 'th_accounting.user']);
    expect(roles.isAccountingUser).toBe(true);
    expect(roles.isAccountingManager).toBe(false);
    expect(roles.salesScope).toBe('all');
    expect(roles.canViewPaymentDetails).toBe(true);
    expect(roles.canAccessReconciliation).toBe(true);
    expect(roles.canCancelPostedInvoice).toBe(false);
  });

  it('grants posted-invoice cancel only to accounting manager or admin', () => {
    expect(deriveStaffRoles(['th_accounting.manager']).canCancelPostedInvoice).toBe(true);
    expect(deriveStaffRoles(['base.group_system']).canCancelPostedInvoice).toBe(true);
    expect(deriveStaffRoles(['base.group_erp_manager']).canCancelPostedInvoice).toBe(true);
    expect(deriveStaffRoles(['th_accounting.user']).canCancelPostedInvoice).toBe(false);
    expect(deriveStaffRoles(['th_sales.manager']).canCancelPostedInvoice).toBe(false);
  });

  it('checks isPostedInvoiceCancellable only for posted out_invoice on x_move', () => {
    const postedInv = { x_move_type: 'out_invoice', x_state: 'posted' };
    const draftInv = { x_move_type: 'out_invoice', x_state: 'draft' };
    const postedRefund = { x_move_type: 'out_refund', x_state: 'posted' };

    expect(isPostedInvoiceCancellable('x_move', postedInv, ['th_accounting.manager'])).toBe(true);
    expect(isPostedInvoiceCancellable('x_move', postedInv, ['th_accounting.user'])).toBe(false);
    expect(isPostedInvoiceCancellable('x_move', draftInv, ['th_accounting.manager'])).toBe(false);
    expect(isPostedInvoiceCancellable('x_move', postedRefund, ['th_accounting.manager'])).toBe(false);
    expect(isPostedInvoiceCancellable('x_sale_invoice', postedInv, ['th_accounting.manager'])).toBe(false);
  });

  it('detects 403 / AccessError as permission denied', () => {
    expect(isPermissionDeniedError({ status: 403 })).toBe(true);
    expect(isPermissionDeniedError({ statusCode: 403 })).toBe(true);
    expect(isPermissionDeniedError({ name: 'AccessError' })).toBe(true);
    expect(isPermissionDeniedError({ status: 422 })).toBe(false);
    expect(isPermissionDeniedError(null)).toBe(false);
  });

  it('requires confirmation before posting, confirming, cancelling, invoicing, or reconciling', () => {
    expect(requiresConfirmationButton({ action: 'th_sales.confirm' })).toBe(true);
    expect(requiresConfirmationButton({ action: 'th_sales.create_invoice' })).toBe(true);
    expect(requiresConfirmationButton({ action: 'th_sales.invoice_post' })).toBe(true);
    expect(requiresConfirmationButton({ action: 'th_accounting.move_post' })).toBe(true);
    expect(requiresConfirmationButton({ action: 'th_accounting.payment_post' })).toBe(true);
    expect(requiresConfirmationButton({ action: 'th_accounting.move_cancel' })).toBe(true);
    expect(requiresConfirmationButton({ action: 'th_accounting.reconcile' })).toBe(true);
    expect(requiresConfirmationButton({ name: 'Preview', action: 'th_sales.preview' })).toBe(false);
  });

  it('maps known pack actions to i18n keys', () => {
    expect(staffButtonLabelKey('th_sales.confirm')).toBe('staff.actions.confirmOrder');
    expect(staffButtonLabelKey('th_accounting.move_post')).toBe('staff.actions.postEntry');
    expect(staffButtonLabelKey('th_accounting.payment_post')).toBe('staff.actions.postPayment');
    expect(staffButtonLabelKey('unknown.action')).toBeNull();
  });
});
