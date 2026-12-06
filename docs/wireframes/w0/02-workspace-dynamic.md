# 02. Studio Home & Generic Dynamic Workspace (`W3` + `W4`)

All screens use `definePageMeta({ layout: 'app', middleware: ['auth', 'company-context'] })`.

## 1. `/app` — Studio Home (`app/pages/app/index.vue`, `W3`)
```text
+-------------------------------------------------------------------+
| Studio-First Workspace                                            |
|-------------------------------------------------------------------|
| +-------------------+ +-------------------+ +-------------------+ |
| | Models (4)        | | Active Menus (3)  | | Company & Packs   | |
| | Manage schemas    | | Configure nav     | | Thai v1 Ready     | |
| | [ Open Models ->] | | [ Open Views -> ] | | [ Setup -> ]      | |
| +-------------------+ +-------------------+ +-------------------+ |
|-------------------------------------------------------------------|
| Quick Launch (from GET /api/ui/menus)                             |
| Name              | Action XML ID       | Open                    |
| Sales Orders      | x_sale.action_order | [ Open -> ]             |
| Invoices          | x_acc.action_inv    | [ Open -> ]             |
+-------------------------------------------------------------------+
```
- **Nuxt UI:**
  - `UPageGrid` + `UPageCard` (3 summary cards; Admin-only cards hidden when `!auth.isAdmin`).
  - `UTable` (`:data="flatMenus"`, `:loading="pending"`) with `UButton` (`:to="/app/${row.action}"`).
  - `UEmpty` (when `flatMenus.length === 0`, CTA button → `/admin/company` for admins or notice for users).
  - `UAlert` (when menu/model fetch fails).
- **API:** `GET /api/ui/menus`, `GET /api/studio/models` (when `auth.isAdmin`).

---

## 2. `/app/[actionXmlId]` — Generic List View (`app/pages/app/[actionXmlId]/index.vue`, `W4`)
```text
+-------------------------------------------------------------------+
| Sales Orders              [ Import ] [ Export ] [ + New Record ]  |
|-------------------------------------------------------------------|
| [ Search...              ] [ Filter: My Orders v ] [ Save Filter] |
|-------------------------------------------------------------------|
| [ ] | Reference      | Customer     | Date       | Total  | State |
| [ ] | SO/2026/0001   | Acme Co.     | 2026-12-05 | 754.35 | Draft |
| [ ] | SO/2026/0002   | Siam Retail  | 2026-12-05 | 1,200  | Sale  |
|-------------------------------------------------------------------|
| Showing 1-2 of 2                                  [ < ] [ 1 ] [ >]|
+-------------------------------------------------------------------+
```
- **Lifecycle & Data Flow:**
  1. `GET /api/ui/action/:xmlId` → resolves `{ res_model, name, domain, context }`.
  2. In parallel: `GET /api/ui/view/:model/list` (column field names) + `POST /api/model/:model/fields_get` (labels, types, selection options) + `POST /api/model/:model/filters/list`.
  3. `POST /api/model/:model/search_read` with `{ domain, fields, offset, limit, order }` and `POST /api/model/:model/search_count`.
- **Nuxt UI:**
  - `UDashboardToolbar`: `UInput` (debounced search on `rec_name` / char fields), `USelectMenu` (saved filters), `UButton` (`Save Filter` → `POST /api/model/:model/filters/create`).
  - Header actions: `UButton` (`Import` → XLSX `UModal`, `Export` → `POST /api/model/:model/export`, `+ New Record` → `/app/${actionXmlId}/new`; hidden if ACL `create === false`).
  - Desktop: `UTable` (`:loading="loading"`, `UBadge` for `selection`/`state` fields, formatted `YYYY-MM-DD` dates and THB/currency numbers).
  - Mobile (`< md`): `UCard` list rendering each row vertically.
  - Empty / Error: `UEmpty` (0 rows) and `UAlert` (`403` / `422` domain error).
  - Footer: `UPagination`.

---

## 3. `/app/[actionXmlId]/[id]` — Generic Form View (`app/pages/app/[actionXmlId]/[id].vue`, `W4`)
Supports both **create** (`id === 'new'`) and **edit/view** (`id` numeric).
```text
+-------------------------------------------------------------------+
| <- Back | SO/2026/0001   [ Confirm ] [ Send Email ] [ Print ]     |
|                          Status: [ Draft ] (UBadge)               |
|-------------------------------------------------------------------|
| [!] Validation error (UAlert - preserves unsaved form inputs)     |
|-------------------------------------------------------------------|
| Customer *    [ Acme Co. v ]     Order Date  [ 2026-12-05 ]       |
| Pricelist     [ VIP THB  v ]     Currency    [ THB (readonly) ]   |
|-------------------------------------------------------------------|
| Order Lines (one2many inline)                     [ + Add Line ]  |
| Product        | Qty | Unit Price | Tax   | Subtotal |            |
| Office Chair   |  3  |   250.00   | VAT 7 |   750.00 | [Delete]   |
|-------------------------------------------------------------------|
|                                   Untaxed: 750.00 | Total: 802.50 |
|-------------------------------------------------------------------|
| Chatter (mail.message)                                            |
| [ Write a message...                           ] [ Post ]         |
| • Alice (2m ago): Order confirmed.                                |
+-------------------------------------------------------------------+
```
- **Lifecycle & Data Flow:**
  1. `GET /api/ui/action/:xmlId` + `GET /api/ui/view/:model/form` + `POST /api/model/:model/fields_get`.
  2. If `id === 'new'`: `POST /api/model/:model/default_get` (`{ fields }`) to populate defaults (never burns `ir.sequence` previews).
  3. If numeric `id`: `POST /api/model/:model/read` (`{ ids: [id], fields }`) + `POST /api/ui/buttons/:model` (`{ ids: [id] }`) + `POST /api/model/mail.message/search_read` (when `mail.thread` is attached).
- **Field Rendering (`app/components/record/FieldInput.vue`):**
  - Respects `groups` (hide if user lacks group) and `writeGroups` / `readonly` (render disabled/readonly).
  - `char` / `text` → `UInput` / `UTextarea`
  - `integer` / `float` / `monetary` → `UInputNumber`
  - `boolean` → `UCheckbox` / `USwitch`
  - `date` → `UInputDate` (string `YYYY-MM-DD`)
  - `selection` → `USelect` (`:items="selectionOptions"`)
  - `many2one` → `UInputMenu` (async `POST /api/model/:comodel/name_search`)
  - `one2many` → Inline `UTable` with `Add Line` / `Delete` (`{ op: 'create' | 'update' | 'delete', ... }` commands)
  - On field change: call `POST /api/model/:model/onchange` (`{ values, field }`) and merge returned values.
- **Actions & Error Handling:**
  - **Save:** `POST /api/model/:model/create` (if `new`) or `POST /api/model/:model/write` (if existing). On `422` (`ValidationError` / `ExpressionError`), display `UAlert` at top and **keep all unsaved form state intact**.
  - **Workflow Buttons:** Render buttons from `POST /api/ui/buttons/:model`; on click, call `POST /api/model/:model/button` (`{ ids: [id], action }`) — require `UModal` confirmation for destructive/irreversible transitions (e.g., Post, Cancel, Reverse).
  - **Print PDF:** `POST /api/ui/action/:xmlId/pdf` (`{ recordId: id }`) → open/download PDF blob.
  - **Chatter:** `POST /api/model/:model/call/message_post` (or `mail.message` create) + live refresh via SSE `GET /api/bus`.
