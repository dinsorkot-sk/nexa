# 04. Admin Console (`W6` + `S1`)

All screens use `definePageMeta({ layout: 'app', middleware: ['auth', 'admin', 'company-context'] })`.

## 1. `/admin/roles` — Roles & Permission Matrix (`app/pages/admin/roles.vue`)
```text
+-------------------------------------------------------------------+
| Roles & Access Control                     [ + New Role Group ]   |
|-------------------------------------------------------------------|
| Group: [ Sales / User (x_sales.user) v ]                          |
|-------------------------------------------------------------------|
| Model          | Read | Create | Write | Unlink | Record Scope    |
| x_sale_order   | [x]  | [x]    | [x]   | [ ]    | Own + Company   |
| x_invoice      | [x]  | [ ]    | [ ]   | [ ]    | Company only    |
|-------------------------------------------------------------------|
|                                          [ Save Permissions ]     |
+-------------------------------------------------------------------+
```
- **API:**
  - Groups: `POST /api/model/res.groups/search_read`, `create`, `write`.
  - Model ACLs: `POST /api/model/ir.model.access/search_read`, `create`, `write`, `unlink` (`perm_read`, `perm_create`, `perm_write`, `perm_unlink`).
  - Record rules: `POST /api/model/ir.rule/search_read`, `create`, `write` (domain presets: All, Company only, Own records).
- **Nuxt UI:**
  - `USelectMenu` (select group), `UTable` (desktop matrix) / per-model `UCard` list (mobile), `UCheckbox` (CRUD), `USelect` (record scope), `UBadge` (system-protected group indicator), `UModal` (confirm elevated permission changes), `UAlert`.

---

## 2. `/admin/users` — Users & Invitations (`app/pages/admin/users.vue`)
```text
+-------------------------------------------------------------------+
| Users & Invitations                          [ + Invite User ]    |
|-------------------------------------------------------------------|
| Name        | Login / Email   | Groups       | Status  | Action   |
| Alice Admin | alice@acme.co   | System       | Active  | [ Edit ] |
| Bob Sales   | bob@acme.co     | Sales / User | Invited | [Resend] |
+-------------------------------------------------------------------+
```
- **API:**
  - List users: `POST /api/model/res.users/search_read` (`fields: ['id', 'name', 'login', 'active', 'group_ids', 'company_ids']`).
  - Invite user: `POST /api/auth/invitations` (`{ email, companyId, role: 'internal' | 'portal', password, code? }`).
  - Resend / Revoke invite: `POST /api/auth/invitations/:id/resend`, `POST /api/auth/invitations/:id/revoke` (`{ password, code? }`).
  - Update groups/companies: `POST /api/model/res.users/write`.
  - Reset user password: `POST /api/auth/users/:id/password` (`{ currentPassword, password }`).
- **Nuxt UI:**
  - `UTable` (`UCard` on mobile), `UBadge` (`Active` / `Invited` / `Inactive`), `UButton`.
  - **Invite `UModal`:** `UForm` with `email`, `companyId` (`USelect`), `role` (`USelect`: `internal` | `portal`), and admin `password` (+ optional TOTP `code`).
  - **Edit User `UModal`:** `UCheckboxGroup` (`group_ids`), `USelectMenu` (`company_ids`, multiple), and Reset Password sub-form.

---

## 3. `/admin/company` — Company, Lock Dates & Starter Packs (`app/pages/admin/company.vue`)
```text
+-------------------------------------------------------------------+
| Company Setup & Starter Packs                                     |
|-------------------------------------------------------------------|
| Company Name [ Acme Thailand Co., Ltd. ]  Tax ID [ 010555... ]    |
| Soft Lock    [ 2026-11-30 ]               Hard Lock [ 2026-10-31] |
|                                           [ Save Company ]        |
|-------------------------------------------------------------------|
| Starter Packs (GET /api/packs)                                    |
| Pack Name      | Description                | Action              |
| th_accounting  | Thai VAT 7%, WHT, INV/CN   | [ Apply Pack ]      |
| th_purchasing  | Thai Purchasing Flow       | [ Apply Pack ]      |
+-------------------------------------------------------------------+
```
- **API:**
  - Read/Write active company: `POST /api/model/res.company/read`, `POST /api/model/res.company/write`.
  - Packs: `GET /api/packs`, `POST /api/packs/:name/apply` (`{ companyId? }`).
- **Nuxt UI:**
  - `UForm` (`UFormField`, `UInput`, `UInputDate` for lock dates), `UTable` (Starter Packs), `UProgress` (during pack install), `UModal` (confirm pack apply/re-apply), `UAlert` (ratchet/validation errors).

---

## 4. `/admin/billing` — Plan & Subscription Overview (`app/pages/admin/billing.vue`, `S1` / SaaS)
```text
+-------------------------------------------------------------------+
| Plan & Billing                                                    |
|-------------------------------------------------------------------|
| Current Plan: [ Pro (Trial) ] (UBadge)   Status: [ Active ]       |
| Users: 3 / 25  [======----]              Companies: 1 / 5         |
|-------------------------------------------------------------------|
| [ Change Plan -> /pricing ]              [ Manage Billing ]       |
+-------------------------------------------------------------------+
```
- **API:** `GET /api/platform/tenant` (returns `{ slug, name, plan, status, limits, usage }`).
- **Nuxt UI:** `UCard`, `UBadge` (`Active` / `Trial` / `Suspended`), `UProgress`, `UButton` (`to="/pricing"`), `UAlert` (suspended/trial expiry notice).
