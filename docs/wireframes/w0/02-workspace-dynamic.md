# 02. Studio Home & Generic Dynamic Workspace (`W3` + `W4`)

All screens use the `app` layout.

## 1. `/app` — Studio Home (`W3`)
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
| Name              | Model           | Action                      |
| Sales Orders      | x_sale_order    | [ Open -> ]                 |
| Invoices          | x_invoice       | [ Open -> ]                 |
+-------------------------------------------------------------------+
```
- **Nuxt UI:** `UPageGrid`, `UPageCard`, `UTable`, `UEmpty` (empty tenant CTA → `/admin/company`), `UAlert`.

## 2. `/app/[actionXmlId]` — Generic List View (`W4`)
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
- **Nuxt UI:** `UDashboardToolbar`, `UInput`, `USelectMenu` (saved filters from `filters/list`), `UTable` (`UCard` list on mobile), `UBadge`, `UPagination`, `UButton`, `UModal` (XLSX Import/Export), `UEmpty`.
- **API:** `GET /api/ui/action/:xmlId`, `GET /api/ui/view/:model/list`, `POST /api/model/:model/search_read`, `POST /api/model/:model/import`, `POST /api/model/:model/export`.

## 3. `/app/[actionXmlId]/[id]` — Generic Form View (`W4`)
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
- **Nuxt UI:** `UButton` (workflow & print), `UBadge`, `UAlert`, `UForm`, `UFormField`, `UInput`, `UInputNumber`, `UInputDate` (`YYYY-MM-DD`), `UInputMenu` (`many2one` via `name_search`), `USelect` (`selection`), `UTable` (inline `one2many`), `UTextarea` (Chatter).
- **API:** `GET /api/ui/view/:model/form`, `POST /api/model/:model/read`, `POST /api/model/:model/onchange`, `POST /api/model/:model/create`, `POST /api/model/:model/write`, `POST /api/ui/buttons/:model`, `POST /api/model/:model/button`, `POST /api/ui/action/:xmlId/pdf`.
