# 05. Reconciliation & External Portal (`W7`)

## 1. `/app/reconciliation` — Payment ↔ Invoice Matching (`app/pages/app/reconciliation.vue`)
Uses `definePageMeta({ layout: 'app', middleware: ['auth', 'company-context'] })`.

```text
+-------------------------------------------------------------------+
| Payment Reconciliation                                            |
|-------------------------------------------------------------------|
| Unreconciled Payments             | Open Invoices                 |
| [x] PAY/2026/0001  1,070.00 THB   | [x] INV/2026/0001  1,070.00   |
| [ ] PAY/2026/0002    500.00 THB   | [ ] INV/2026/0002  2,000.00   |
|-------------------------------------------------------------------|
| Allocate Amount: [ 1070.00 ]              [ Reconcile Selected ]  |
+-------------------------------------------------------------------+
```
- **Data & API Flow:**
  - Load unreconciled receivable/payable move lines (`POST /api/model/x_move_line/search_read` where `x_residual_currency != 0` and `x_reconcilable = true`).
  - Reconcile: invoke `ir.button` / `ir.actions.server` (`type: 'match'`) via `POST /api/model/x_move_line/button` (or `call`).
  - Unreconcile: `type: 'unmatch'` via `UModal` confirmation.
- **Nuxt UI:**
  - Desktop: 2-column grid with `UTable` (left: Payments/Credits, right: Open Invoices) + `UCheckbox` single/multi selection.
  - Mobile (`< md`): Sequential `UCard` flow (1. Select Payment → 2. Select Invoice → 3. Enter Amount).
  - `UInputNumber` (allocated amount, default = `min(paymentResidual, invoiceResidual)`), `UButton` (`loading`), `UModal` (confirm reconcile/unreconcile), `UAlert` (`422` currency/partner/amount mismatch), `UEmpty` (when all items reconciled).

---

## 2. `/portal` — Token-Scoped External Document Viewer (`app/pages/portal/index.vue`)
Uses `definePageMeta({ layout: 'portal' })` (no `auth` middleware — authenticated by query token `?token=...`).

```text
+-------------------------------------------------------------------+
| Invoice INV/2026/0001                          [ Paid ] (UBadge)  |
|-------------------------------------------------------------------|
| Customer: Acme Thailand Co., Ltd.         Date: 2026-12-05        |
|-------------------------------------------------------------------|
| Description              | Qty | Unit Price | Tax   | Subtotal    |
| Office Chair             |  3  |   250.00   | VAT 7 |    750.00   |
|-------------------------------------------------------------------|
|                                   Untaxed: 750.00 | Total: 802.50 |
+-------------------------------------------------------------------+
```
- **API:** `POST /api/portal/read` (`{ token }`) → returns sanitized read-only document header + lines.
- **Nuxt UI:**
  - `UCard` (document header + totals formatted in THB/currency and `YYYY-MM-DD`), `UBadge` (status), `UTable` (line items; `UCard` items on mobile), `UButton` (`Print` via `window.print()`), `UAlert` (invalid, missing, or expired portal token).
