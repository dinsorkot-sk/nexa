# 03. Studio Builder (`W5`)

All screens use `definePageMeta({ layout: 'app', middleware: ['auth', 'admin', 'company-context'] })`.

## 1. `/studio/models` — Model Directory (`app/pages/studio/models/index.vue`)
```text
+-------------------------------------------------------------------+
| Studio Models                                   [ + New Model ]   |
|-------------------------------------------------------------------|
| Model Name     | Label          | Mixins          | Action        |
| x_sale_order   | Sales Order    | mail.thread     | [ Design -> ] |
| x_invoice      | Invoice        | mail.thread     | [ Design -> ] |
+-------------------------------------------------------------------+
```
- **API:** `GET /api/studio/models` → `{ models }`, `POST /api/studio/model` (`{ name: /^x_[a-z0-9_]+$/, description?, draft? }`).
- **Nuxt UI:**
  - `UTable` (`:data="models"`, `:loading="pending"`), `UBadge` (mixin pills), `UButton` (`:to="/studio/models/${row.name}"`).
  - `UEmpty` (no custom models yet, CTA → open Create Model modal).
  - `UModal` ("New Studio Model"): `UForm` with Zod validation (`name` must start with `x_`, lowercase alphanumeric/underscore, max 63 chars), `UInput` (`name`, `description`), `UAlert` (on `422`).

---

## 2. `/studio/models/[model]` — Model & Field Designer (`app/pages/studio/models/[model].vue`)
```text
+-------------------------------------------------------------------+
| <- Models | x_sale_order (Sales Order)  [ Revisions ] [ + Field ] |
|-------------------------------------------------------------------|
| Display Name (rec_name): [ x_name v ]  Mixins: [mail.thread] [+]  |
|-------------------------------------------------------------------|
| Field          | Label      | Type     | Flags        | Action    |
| x_name         | Reference  | char     | defaultExpr  |           |
| x_partner_id   | Customer   | many2one | required     |           |
| x_line_ids     | Lines      | one2many | comodel      |           |
+-------------------------------------------------------------------+
```
- **API:**
  - Load model from `GET /api/studio/models` + `GET /api/studio/mixins` (`{ available, attached }`).
  - Update display name: `POST /api/studio/rec-name` (`{ model, field }`).
  - Attach/detach mixin: `POST /api/studio/mixin/attach` (`{ model, mixin }`) / `POST /api/studio/mixin/detach` (`{ model, mixin, confirmDestructive: true }`).
  - Add field: `POST /api/studio/field`.
  - Revisions: `POST /api/studio/revisions/:id/rollback` / `POST /api/studio/revisions/:id/discard`.
- **Add Field `UModal` (`UForm` + Zod matching `studioField` in `studio-ops.ts`):**
  - Core: `name` (`/^x_[a-z0-9_]+$/`), `label`, `type` (`USelect`: `char`, `text`, `integer`, `float`, `monetary`, `boolean`, `date`, `datetime`, `selection`, `json`, `many2one`, `one2many`, `many2many`, `reference`).
  - Conditional inputs by `type`:
    - `many2one` / `one2many` / `many2many`: `comodel` (`USelect` from models) + `inverseName` (required for `one2many`) + `ondelete` (`cascade` | `set null` | `restrict`).
    - `selection`: key/label pair editor (`selection: [string, string][]`).
    - `monetary`: `currencyField`.
  - Advanced options: `required`, `readonly`, `unique`, `index`, `tracking`, `companyDependent`, `defaultExpr`, `computeExpr`, `writeGroups`, `groups` (only when `computeExpr` is set).
  - Detach Mixin: require `UModal` confirmation warning that columns will be dropped (`confirmDestructive: true`).

---

## 3. `/studio/views` — View & Button Designer (`app/pages/studio/views.vue`)
```text
+-------------------------------------------------------------------+
| Views & Buttons | Model: [ x_sale_order v ]  View: [ form v ]     |
|-------------------------------------------------------------------|
| Fields in View                  | Live Preview                    |
| [↑] [↓] x_name       [x] Show  | +-----------------------------+ |
| [↑] [↓] x_partner_id [x] Show  | | Reference  [              ] | |
| [↑] [↓] x_date       [x] Show  | | Customer   [            v ] | |
|                                 | +-----------------------------+ |
| [ Save View ]                   |                                 |
+-------------------------------------------------------------------+
```
- **API:**
  - Load current view: `GET /api/ui/view/:model/:type`.
  - Save view: `POST /api/studio/view` (`{ model, name: /^x_[a-z0-9_]+$/, type: 'list' | 'form' | 'search', arch: { tag, attrs, children }, draft? }`) — matches `studioView` schema in `engine.controller.ts`.
  - Manage buttons & server actions: `ir.actions.server` & `ir.button` via `POST /api/model/ir.button/search_read`, `create`, `write`, `unlink`.
- **Nuxt UI:**
  - `USelect` (model & view type `list` | `form` | `search`), `UCard` (2-column on desktop, stacked preview below editor on mobile), `UButton` (Up/Down reorder buttons — no drag-and-drop), `UCheckbox` (toggle field visibility), `UAlert` (validation errors).

---

## 4. Menus & Window Actions (`app/pages/studio/views.vue` tab or `/studio/menus`)
Allows Studio admins to wire created models/views into the Workspace sidebar (`GET /api/ui/menus`):
- **API:** `GET /api/ui/menus`, `POST /api/studio/menu` (creates `ir.actions.act_window` + `ir.ui.menu` entry with `name`, `model`, `parent_id?`, `sequence?`, `groups?`).
- **Nuxt UI:** `UTable` (menu tree/list), `UModal` ("Add Menu Item": `UForm` + `UInput`, `USelect` for model/parent menu, `USelectMenu` for `groups`), `UButton`, `UAlert`.
