# 04. Admin Console (`W6`)

Requires `admin` middleware (`app` layout).

## 1. `/admin/roles` — Roles & Permission Matrix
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
- **Nuxt UI:** `USelectMenu`, `UTable` (per-model `UCard` on mobile), `UCheckbox`, `UBadge`, `UButton`, `UModal` (confirm elevated permission changes), `UAlert`.
- **API:** `res.groups`, `ir.model.access`, `ir.rule` via generic model API.

## 2. `/admin/users` — Users & Invitations
```text
+-------------------------------------------------------------------+
| Users & Invitations                          [ + Invite User ]    |
|-------------------------------------------------------------------|
| Name        | Login / Email   | Groups       | Status  | Action   |
| Alice Admin | alice@acme.co   | System       | Active  | [ Edit ] |
| Bob Sales   | bob@acme.co     | Sales / User | Invited | [Resend] |
+-------------------------------------------------------------------+
```
- **Invite Modal:** Email, Company (`companyId`), Role (`internal` | `portal`), Admin password/TOTP proof → `POST /api/auth/invitations`.
- **Edit User Modal:** Assign Groups (`UCheckboxGroup`), Companies (`USelectMenu`), Reset Password (`POST /api/auth/users/:id/password`).
- **Nuxt UI:** `UTable`, `UBadge` (Active / Invited / Revoked), `UButton`, `UModal`, `UCheckboxGroup`, `USelectMenu`, `UAlert`.

## 3. `/admin/company` — Company, Lock Dates & Starter Packs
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
- **Nuxt UI:** `UForm`, `UFormField`, `UInput`, `UInputDate` (Lock dates), `UTable`, `UProgress`, `UModal` (confirm pack apply), `UAlert`.
- **API:** `res.company` write, `GET /api/packs`, `POST /api/packs/:name/apply`.

## 4. `/admin/billing` — Plan & Subscription Overview (`S1` / SaaS)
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
- **Nuxt UI:** `UCard`, `UBadge`, `UProgress`, `UButton`, `UAlert` (suspended/trial expiry notice).
