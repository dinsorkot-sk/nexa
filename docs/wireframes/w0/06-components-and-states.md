# 06. Nuxt UI Component Inventory, Responsive & UX States

Follow [team/UX-STANDARD.md](../../team/UX-STANDARD.md) on every user-facing screen.

## 1. Nuxt UI v4.12.0 Component Map

| Region / Screen | Components |
|---|---|
| SaaS Public (`public` layout) | `UHeader`, `UMain`, `UFooter`, `UFooterColumns`, `UPageHero`, `UPageSection`, `UPageFeature`, `UPricingPlans`, `UPricingPlan`, `UPageCTA`, `UAccordion`, `UColorModeButton`, `UContentSearch`, `UContentToc` |
| App Shell (`app` layout) | `UDashboardGroup`, `UDashboardSidebar`, `UDashboardPanel`, `UDashboardNavbar`, `UDashboardSidebarToggle`, `UDashboardSidebarCollapse`, `UNavigationMenu`, `USelectMenu`, `UDropdownMenu`, `UBadge`, `UToast` |
| Auth / Onboarding (`auth` layout) | `UPageCard`, `UAuthForm`, `UForm`, `UFormField`, `UInput`, `UPinInput`, `UButton`, `UAlert`, `ULink` |
| Studio Home | `UPageGrid`, `UPageCard`, `UTable`, `UEmpty`, `UAlert` |
| Generic List (`/app/[actionXmlId]`) | `UDashboardToolbar`, `UInput`, `USelectMenu`, `UTable`, `UBadge`, `UPagination`, `UButton`, `UModal`, `UEmpty`, `UCard` |
| Generic Form (`/app/[actionXmlId]/[id]`) | `UForm`, `UFormField`, `UInput`, `UInputNumber`, `UInputDate`, `UInputMenu`, `USelect`, `UTable`, `UTextarea`, `UBadge`, `UButton`, `UAlert` |
| Studio Builder | `UTable`, `UCard`, `UForm`, `UFormField`, `UInput`, `USelect`, `UCheckbox`, `UButton`, `UModal`, `UAlert` |
| Admin Console | `UTable`, `UForm`, `UFormField`, `UInput`, `UInputDate`, `USelectMenu`, `UCheckbox`, `UCheckboxGroup`, `UBadge`, `UProgress`, `UModal`, `UAlert` |
| Reconciliation & Portal | `UTable`, `UCard`, `UCheckbox`, `UInputNumber`, `UBadge`, `UButton`, `UModal`, `UAlert` |

## 2. Responsive Rules

- Collapse sidebar on narrow screens via `UDashboardSidebarToggle` and use a single content column.
- Render dense data tables as `UCard` rows on mobile to prevent horizontal scrolling.
- Stack forms vertically; place view designer preview below the field list on mobile.
- Render permission matrices as per-model `UCard`s on mobile with labeled CRUD controls.

## 3. Interaction States & Accessibility

- **Loading:** Use `UTable` `loading` prop and `UButton` `loading` prop.
- **Empty:** Use `UEmpty` with a clear primary next action.
- **Errors (403 / 422):** Use `UAlert` with plain-language message; **preserve all unsaved form inputs** on `422` validation/expression errors.
- **Confirmations:** Require `UModal` confirmation for destructive/irreversible actions (delete, elevated permission changes, invoice posting/reversal, reconciliation, starter-pack apply, API key revocation).
- **Accessibility:** Target WCAG 2.2 AA; visible labels, logical keyboard focus order, never communicate status by color alone (always pair text + `UBadge`).

## 4. Localization & Formatting (`app/composables/useFormatters.ts`)

Shared formatter composable used across List, Form, Reconciliation, and Portal views (per [team/UX-STANDARD.md](../../team/UX-STANDARD.md)):
- **Currency / Money:** `formatMoney(value, currency = 'THB')` using `Intl.NumberFormat('th-TH', { minimumFractionDigits: 2, maximumFractionDigits: 2 })` + currency code/symbol.
- **Dates:** `formatDate(isoDate)` displaying `YYYY-MM-DD` (matching API `date` strings) or Thai localized format when specified, without timezone shift bugs.
- **Numbers / Tax ID:** `formatNumber(value)` and 13-digit Thai Tax ID display helper (`X-XXXX-XXXXX-XX-X` or raw 13 digits in edit inputs).
