# 03. Studio Builder (`W5`)

Requires `admin` middleware (`app` layout).

## 1. `/studio/models` — Model Directory
```text
+-------------------------------------------------------------------+
| Studio Models                                   [ + New Model ]   |
|-------------------------------------------------------------------|
| Model Name     | Label          | Mixins          | Action        |
| x_sale_order   | Sales Order    | mail.thread     | [ Design -> ] |
| x_invoice      | Invoice        | mail.thread     | [ Design -> ] |
+-------------------------------------------------------------------+
```
- **Nuxt UI:** `UTable`, `UButton`, `UModal` (Create model: `POST /api/studio/model`), `UEmpty`.

## 2. `/studio/models/[model]` — Model & Field Designer
```text
+-------------------------------------------------------------------+
| <- Models | x_sale_order (Sales Order)  [ Revisions ] [ + Field ] |
|-------------------------------------------------------------------|
| Display Name (rec_name): [ x_name v ]  Mixins: [mail.thread] [+]  |
|-------------------------------------------------------------------|
| Field          | Label      | Type     | Flags        | Edit      |
| x_name         | Reference  | char     | defaultExpr  | [ Edit ]  |
| x_partner_id   | Customer   | many2one | required     | [ Edit ]  |
| x_line_ids     | Lines      | one2many | comodel      | [ Edit ]  |
+-------------------------------------------------------------------+
```
- **Add/Edit Field Modal:** `name`, `label`, `type`, `comodel`, `inverseName`, `defaultExpr`, `compute`, `unique`, `index`, `readonly`, `groups`, `writeGroups`.
- **Nuxt UI:** `UTable`, `USelect`, `UButton`, `UModal`, `UForm`, `UFormField`, `UInput`, `UCheckbox`, `UBadge`, `UAlert`.
- **API:** `GET /api/studio/models`, `POST /api/studio/field`, `POST /api/studio/rec-name`, `POST /api/studio/mixin/attach`, `POST /api/studio/revisions/:id/rollback`, `POST /api/studio/revisions/:id/discard`.

## 3. `/studio/views` — View & Button Designer
```text
+-------------------------------------------------------------------+
| Views & Buttons | Model: [ x_sale_order v ]  View: [ Form v ]     |
|-------------------------------------------------------------------|
| Fields in View                  | Live Preview                    |
| [↑] [↓] x_name       [x] Show  | +-----------------------------+ |
| [↑] [↓] x_partner_id [x] Show  | | Reference  [              ] | |
| [↑] [↓] x_date       [x] Show  | | Customer   [            v ] | |
|                                 | +-----------------------------+ |
| [ Save View ]                   |                                 |
+-------------------------------------------------------------------+
```
- **Nuxt UI:** `UCard`, `USelect`, `UButton` (move up/down; no drag-and-drop), `UCheckbox`, `UAlert`.
