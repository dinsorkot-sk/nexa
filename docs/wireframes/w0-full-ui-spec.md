# W0: Full UI ASCII Wireframe & Nuxt UI Component Spec

Status: Design spec (pre-W1), extending [studio-first-v1](./studio-first-v1/README.md) with Auth, MFA, Invitations, Generic Dynamic Workspace (`/app/[actionXmlId]`), and Portal screens.
Target UI library: **Nuxt 4 + Nuxt UI (`@nuxt/ui` v4.12.0)** — use Nuxt UI components directly without custom wrapper layers.

---

## 1. Layout Shells

### 1.1 `auth` Layout (`layouts/auth.vue`)
Used for `/login`, `/login/verify`, `/mfa/enroll`, `/invitations/accept`.

```text
+------------------------------------------------------------------+
|                        [ NEXA ERP Logo ]                         |
|                                                                  |
|               +----------------------------------+               |
|               |                                  |               |
|               |          <slot />                |               |
|               |      (Auth / MFA / Invite)       |               |
|               |                                  |               |
|               +----------------------------------+               |
|                                                                  |
|                   Tenant & Security Notice                       |
+------------------------------------------------------------------+
```
- **Nuxt UI:** `UMain` (or centered flex container), `UCard`, `UColorModeButton` (optional).

### 1.2 `app` Layout (`layouts/app.vue`)
Used for all authenticated workspace, Studio, and Admin pages.

```text
+----------------------+-------------------------------------------+
| NEXA ERP             | [Toggle] Breadcrumb  [Company v] [User v] |
|----------------------|-------------------------------------------|
| ADMIN CONSOLE        |                                           |
| (if admin group)     |                                           |
| > Studio Home        |                                           |
|   Models & Fields    |                                           |
|   Views & Buttons    |              <slot />                     |
|   Roles & Access     |         (UDashboardPanel body)            |
|   Users & Invites    |                                           |
|   Company & Packs    |                                           |
|----------------------|                                           |
| WORKSPACE (dynamic)  |                                           |
| > [GET /api/ui/menus]|                                           |
|   ...                |                                           |
|----------------------|                                           |
| [User]  [Security]   |                                           |
+----------------------+-------------------------------------------+
```
- **Nuxt UI:** `UDashboardGroup`, `UDashboardSidebar`, `UDashboardSidebarToggle`, `UDashboardSidebarCollapse`, `UNavigationMenu` (2 groups: Admin + Dynamic `GET /api/ui/menus`), `UDashboardPanel`, `UDashboardNavbar`, `USelectMenu` (Company switcher), `UDropdownMenu` (User menu: Security, Logout), `UToast` (SSE `/api/bus` notifications).

### 1.3 `portal` Layout (`layouts/portal.vue`)
Used for `/portal` (token-scoped external document viewer, no internal sidebar).

```text
+------------------------------------------------------------------+
| NEXA PORTAL                             [Print / Download PDF]   |
|------------------------------------------------------------------|
|                                                                  |
|                          <slot />                                |
|                   (Read-only Document View)                      |
|                                                                  |
+------------------------------------------------------------------+
```
- **Nuxt UI:** `UHeader` (or top bar), `UMain`, `UContainer`, `UButton`.

---

## 2. Pages & Nuxt UI Component Maps

### 2.1 Auth, Onboarding & Account (`W2` + `S1`)

#### `/signup` (`pages/signup.vue`) — Layout: `auth` (SaaS Tenant Onboarding `S1`)
```text
+----------------------------------+
| Create your Nexa workspace       |
|----------------------------------|
| Workspace   [ acme             ] |
|             acme.nexa.app        |
| Admin Name  [ Alice Admin      ] |
| Email       [ alice@acme.co    ] |
| Password    [ ••••••••••••     ] |
|                                  |
| [      Create Workspace        ] |
| Already have one? Sign in        |
+----------------------------------+
```
- **Nuxt UI:** `UCard`, `UForm`, `UFormField`, `UInput`, `UAlert`, `UButton`, `ULink`.
- **API:** `POST /api/platform/signup` → provisions tenant DB + registry row (`active`) + admin user, returns Bearer session.

#### `/login` (`pages/login.vue`) — Layout: `auth`
```text
+----------------------------------+
| Sign in to Nexa                  |
|----------------------------------|
| Tenant   [ default             ] | (auto-resolved from subdomain if present)
| Login    [ alice@acme.co       ] |
| Password [ ••••••••••••        ] |
|                                  |
| [!] Invalid credentials (UAlert) |
|                                  |
| [          Sign in             ] |
| Need a workspace? Sign up        |
+----------------------------------+
```
- **Nuxt UI:** `UCard`, `UForm`, `UFormField`, `UInput` (text & password), `UAlert`, `UButton` (`loading` state).
- **API:** `POST /api/auth/login` → `200` (store Bearer token, redirect `/`) or `202` (`challengeToken` → `/login/verify`).

#### `/login/verify` & `/mfa/enroll` (`pages/login/verify.vue`, `pages/mfa/enroll.vue`) — Layout: `auth`
```text
+----------------------------------+
| Two-Factor Verification          |
|----------------------------------|
| (Enroll: QR SVG + Secret Key)    |
| Code     [ 123456              ] |
|                                  |
| [           Verify             ] |
| Use a recovery code instead      |
+----------------------------------+
```
- **Nuxt UI:** `UCard`, `UForm`, `UFormField`, `UInput` / `UPinInput`, `UButton`, `UAlert`, `ULink` (to `/login/recover`).
- **API:** `POST /api/auth/login/verify`, `POST /api/auth/login/recover`, `POST /api/auth/mfa/enroll`, `POST /api/auth/mfa/confirm`.

#### `/invitations/accept` (`pages/invitations/accept.vue`) — Layout: `auth`
```text
+----------------------------------+
| Accept Invitation                |
|----------------------------------|
| Invited to: Acme Thailand        |
| New Password     [ ••••••••••• ] |
| Confirm Password [ ••••••••••• ] |
|                                  |
| [     Activate Account         ] |
+----------------------------------+
```
- **Nuxt UI:** `UCard`, `UForm`, `UFormField`, `UInput`, `UButton`, `UAlert`.
- **API:** `POST /api/auth/invitations/accept`.

#### `/settings/security` (`pages/settings/security.vue`) — Layout: `app`
```text
+--------------------------------------------------------+
| Security Settings                                      |
|--------------------------------------------------------|
| [ Change Password ]                                    |
| Current [ •••••• ]  New [ •••••• ]  [ Update ]         |
|--------------------------------------------------------|
| [ API Keys ]                        [ + New API Key ]  |
| Name          | Created    | Expires    | Action       |
| CI Runner     | 2026-12-01 | 2027-03-01 | [ Revoke ]   |
+--------------------------------------------------------+
```
- **Nuxt UI:** `UCard`, `UForm`, `UFormField`, `UInput`, `UTable`, `UButton`, `UModal` (create API key + one-time token display with copy button, revoke confirmation), `UAlert`.
- **API:** `POST /api/auth/password`, `POST /api/auth/api-keys`, `POST /api/auth/api-keys/:id/revoke`.

---

### 2.2 App Shell & Studio Home (`W3`)

#### `/` (`pages/index.vue`) — Layout: `app`
See [01-studio-builder.md#1-studio-home](./studio-first-v1/01-studio-builder.md).
- **Nuxt UI:** `UPageGrid`, `UPageCard`, `UTable` (recent models/menus), `UEmpty` (empty tenant CTA → Company / Starter Pack), `UAlert`.

---

### 2.3 Generic Dynamic Workspace (`W4`)

#### `/app/[actionXmlId]` — Generic List View (`pages/app/[actionXmlId]/index.vue`) — Layout: `app`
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
- **Nuxt UI:** `UDashboardToolbar`, `UInput` (search), `USelectMenu` (saved filters from `filters/list`), `UTable` (columns from `GET /api/ui/view/:model/list`), `UBadge` (status), `UPagination`, `UButton`, `UModal` (XLSX Import `model/:model/import` & Export `model/:model/export`), `UEmpty` (zero rows).
- **Mobile:** Render rows as `UCard` list instead of wide table.
- **Permissions:** Hide `+ New Record` / `Import` if user lacks create ACL.

#### `/app/[actionXmlId]/[id]` — Generic Form View (`pages/app/[actionXmlId]/[id].vue`) — Layout: `app`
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
- **Nuxt UI:** `UButton` (workflow buttons from `POST /api/ui/buttons/:model`, executed via `POST /api/model/:model/button`), `UBadge` (state), `UAlert` (403/422 errors), `UForm`, `UFormField`, `UInput`, `UInputNumber`, `UInputDate` (bound to `YYYY-MM-DD`), `UInputMenu` (`many2one` via `name_search`), `USelect` (`selection`), `UTable` (inline `one2many`), `UTextarea` (chatter).
- **Permissions:** Hide fields with `groups` user lacks; mark fields with `writeGroups` user lacks as `disabled`/`readonly`.
- **PDF Print:** `POST /api/ui/action/:xmlId/pdf` or `report` button.

---

### 2.4 Studio Builder (`W5`)

- **`/studio/models`** & **`/studio/models/[model]`** — See [01-studio-builder.md](./studio-first-v1/01-studio-builder.md).
  - **Nuxt UI:** `UTable`, `UForm`, `UFormField`, `UInput`, `USelect`, `UCheckbox`, `UModal` (Add Field, Revision Rollback/Discard), `UAlert`.
- **`/studio/views`** — See [01-studio-builder.md#4-view-designer-and-preview](./studio-first-v1/01-studio-builder.md).
  - **Nuxt UI:** `UCard`, `USelect`, `UButton` (move up/down, no drag-and-drop), `UCheckbox`.

---

### 2.5 Admin Console (`W6`)

- **`/admin/roles`** — See [02-roles-and-access.md](./studio-first-v1/02-roles-and-access.md).
  - **Nuxt UI:** `UTable`, `UBadge`, `UCheckbox` (CRUD matrix), `USelectMenu` (record scope), `UModal` (confirm elevated permission changes), `UAlert`.
- **`/admin/users`** — See [02-roles-and-access.md#7-user-and-role-assignment](./studio-first-v1/02-roles-and-access.md) + Invitations (`POST /api/auth/invitations`, `/resend`, `/revoke`) + Password reset (`POST /api/auth/users/:id/password`).
  - **Nuxt UI:** `UTable`, `USelectMenu`, `UCheckboxGroup`, `UModal`, `UBadge` (Active / Invited / Revoked).
- **`/admin/company`** — See [03-company-starter-pack.md](./studio-first-v1/03-company-starter-pack.md).
  - **Nuxt UI:** `UForm`, `UFormField`, `UInput`, `UInputDate` (Hard/Soft lock dates), `USelect`, `UProgress`, `UModal` (confirm starter pack apply), `UAlert`.

---

### 2.6 Reconciliation & Portal (`W7`)

- **`/app/reconciliation`** — See [06-payments-reconciliation.md#15-reconciliation](./studio-first-v1/06-payments-reconciliation.md).
  - **Nuxt UI:** 2-column `UTable` (Unreconciled Payments vs Open Invoices), `UCheckbox`, `UInputNumber` (allocate amount), `UButton` (Reconcile / Unreconcile), `UModal`, `UAlert`.
- **`/portal`** (`pages/portal/index.vue`) — Layout: `portal`
  - **Nuxt UI:** `UCard`, `UTable` (line items), `UBadge` (status), `UButton` (Print/Download), `UAlert` (invalid/expired token).
  - **API:** `POST /api/portal/read`.
