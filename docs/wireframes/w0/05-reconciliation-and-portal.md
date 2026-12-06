# 05. Reconciliation & External Portal (`W7`)

## 1. `/app/reconciliation` — Payment ↔ Invoice Matching (`app` layout)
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
- **Nuxt UI:** 2-column `UTable` (on mobile: stacked `UCard` selection flow: Payment → Invoice → Amount), `UCheckbox`, `UInputNumber`, `UButton`, `UModal` (confirm reconcile/unreconcile), `UAlert`.

## 2. `/portal` — Token-Scoped External Document Viewer (`portal` layout)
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
- **Nuxt UI:** `UCard`, `UBadge`, `UTable`, `UButton`, `UAlert` (invalid/expired portal token).
- **API:** `POST /api/portal/read`.
