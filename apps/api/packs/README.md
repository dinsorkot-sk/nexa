# Starter packs

A starter pack is a JSON file that sets up a tenant for a business process using only no-code
surfaces: Studio models and fields, and ordinary records (access rights, record rules, `ir.*`
policies, sequences, server actions, buttons, master data). Decision: [ADR 0005](../../../docs/adr/0005-starter-packs.md).

| Pack | File | What it sets up |
|---|---|---|
| `th_accounting` | `th-accounting.json` | Thailand: sales order → tax invoice (VAT 7%) → ledger → payment with WHT → reconciliation; credit and debit notes. Not a statutory-compliance claim. |

## Apply

A Settings administrator calls:

```http
GET  /api/packs                              # list packs and their parameters
POST /api/packs/th_accounting/apply          # body: { "params": { "company": <res.company id> } }
```

The target company must be one of the administrator's allowed companies. The pack runs with the
administrator's own rights in that company, so access rights, record rules, constraints and policy
guards all apply.

The response counts what changed, for example
`{ "created": { "models": 12, "fields": 100, "records": 80 }, "updated": 2, "unchanged": 0 }`.

Applying again is safe:
- existing models and fields are kept;
- records are found again by their external id and rewritten, except records marked `noupdate`
  (such as the starter chart of accounts), which keep administrator edits.

Each step commits on its own. If a step fails, fix the cause and apply again.

After applying `th_accounting`, an administrator still enters the company's tax ID (`x_vat`, 13 digits)
and branch (`x_branch`, `00000` for head office), and each customer's tax ID, branch and receivable
account.

## Roles (th_accounting 1.1.0)

The pack no longer lets every internal user do everything. It creates four groups; each implies `base.group_user`:

| Group (code) | Sees | Does |
|---|---|---|
| Sales User (`th_acc.sales_user`) | own sales orders and invoices (`x_user_id` = the user) | create and edit own orders; read own invoices (total and payment state, not the outstanding amount) |
| Sales Manager (`th_acc.sales_manager`, implies Sales User) | also the documents of the team they manage (`x_team_id.x_manager_id` = the user) | as Sales User; a document without a team is visible only to its owner and the accountants |
| Accountant (`th_acc.accountant`) | every document of the active companies | invoices, payments, ledger, reconciliation; post invoices and payments (transition `groups`) |
| Accounting Manager (`th_acc.acc_manager`, implies Accountant) | as Accountant | as Accountant, plus edit the chart of accounts |

Sales roles have **no access rights at all** on `x_invoice_item`, `x_ledger_*`, `x_payment` and `x_payment_item`, so the ledger and the payment lines are refused (403), not filtered.
Settings administrators (`base.group_system`) keep full CRUD on every pack model but do not post invoices or payments unless they also hold an accounting role.
Teams are `x_sales_team` records (manager, members, company); there is no team screen yet, so an administrator maintains them through the generic model API.

Things to know:
- `x_residual` of an invoice is restricted to the Accountant group (`groups` on a computed field). `x_payment_state` is a **stored** computed field so sales can still read it: a non-stored computed field would read the ledger under the caller's rights and be refused.
- A read of an invoice without a field list asks for `x_item_ids` and is refused for sales. Sales screens must name their fields.
- Sales orders have a lifecycle: `draft` -> `sale` (transition `confirm`, groups Sales User / Sales Manager / Settings, needs a line) -> `invoiced` (transition `invoiced`, groups Accountant / Accounting Manager). `x_state` changes only through these transitions (buttons `th_acc.order_confirm`, `th_acc.order_invoice`); a confirmed or invoiced order and its lines are locked for everybody, including Settings administrators.
- The accountant roles read every order but cannot edit one. The engine only lets a transition run for a user who has the `write` access right on the model, so the pack keeps `write` on `x_sale_order` for these roles and neutralises it: a record rule lets them write only confirmed or invoiced orders, and the lifecycle lock makes every field of those read-only, so the only change they can make is the `invoiced` transition. (Removing `write` outright was tried: `th_acc.order_invoice` then fails with 403.)
- Credit-note cap (decision A4, the tax expert must still confirm it): when a credit note (`x_type = refund`) is posted, the sum of the untaxed amounts of all posted credit notes of its original invoice may not exceed the original's untaxed amount (0.01 tolerance). The check is part of the invoice `post` transition and fails with 422 and a Thai message. Credit notes are stored negative, so the check compares absolute values. A credit note must reference an original of type `invoice`. Debit notes and drafts never count. The original shows `x_refunded` (stored, negative sum of its posted credit notes, via `x_refund_ids` and `x_counted`) and `x_refundable` (what is still left to credit); the Thai message is static, so a screen should show `x_refundable`.
- A credit note is also refused unless its original is posted, its untaxed amount is negative, and its company, customer and currency equal the original's (each its own check with a Thai message). A refused post rolls back completely (no extra items, journal entries or ledger lines; tested), so the same draft can be reduced and posted again. The company match is only exercised indirectly: record rules already keep a single-company user away from the other company's documents.
- Cancelling a posted tax invoice (assumption A5, not yet confirmed by the user: cancel = a full credit note, the original keeps its number) is for the Accounting Manager only. The button `th_acc.invoice_cancel` on the original creates a draft cancellation note (full amount, reason preset, `x_is_cancel = true`); the flag can be set only by the Accounting Manager group, so every other role, including Settings administrators, gets 403 on the button. The manager then posts the note with `th_acc.invoice_post_cancel` (transition `cancel_post`, group Accounting Manager). It is two clicks because an action works on one record. The ordinary Post button refuses a cancellation note, and the ordinary `post` refuses a credit note that would bring the total to the full amount: a full credit is a cancellation, so an accountant can credit an invoice up to just below its amount but not cancel it. Refused with a Thai message: the original is paid or reconciled (undo the reconciliation first), was credited in part (the ceiling message, see `x_refundable`), or is cancelled already.
- Cancelling does not reconcile by itself: after posting, the manager reconciles the receivable lines of the invoice and of the note with `th_acc.reconcile` to clear the open balance (an action cannot reach the ledger lines of another document). Until then the ledger already nets to zero per account.
- `x_refundable` (on the original) is what an ordinary credit note may still take: the untaxed amount minus what was credited minus one cent. The last cent, and so the full amount, is a cancellation. A credit note larger than `x_refundable` is refused with a Thai message that points at this field; an invoice credited in part can no longer be cancelled (its cancel button is hidden by a guard and the cancel post refuses it), so crediting up to `x_refundable` is the way to finish it.
- A cancelled invoice carries `x_cancelled = true` (stored; set when its cancellation note is posted) and its `x_payment_state` reads `cancelled`, so a reconciled pair never reads as `paid`. Known limit: payments are not linked to invoices, so nothing stops a payment line from being reconciled against the lines of a cancelled invoice (the engine allows one match rule per ledger link model, so a separate rule for the cancelled pair is not possible without changing the engine); the credit-note and cancel buttons are removed from a cancelled invoice.
- A cancellation note is checked against its original when posted: same untaxed amount, same VAT and same total (editing the tax code or the lines of the draft makes the post fail with a Thai message). The date of the draft is not checked.
- Menus (`th_accounting`): "ขาย" (customers, sales orders, invoices) for the Sales roles and the accountants, and "บัญชี" (payments, reconciliation, journal, chart of accounts) for the accountants only. They come from `menu` steps (see Format) and open window actions `pack_th_accounting.action_<id>`. `GET ui/menus` also hides an entry whose model the user may not read, so the group list and the access rights agree. A Settings administrator without an accounting or sales role sees neither menu. Studio (new models and their Settings menus) stays Settings-only. Re-applying rewrites these menus and their actions (name, groups, order, parent): a change an administrator made by hand to a pack menu is put back, so keep own menus under other ids.
- Versions: the pack records its version in the tenant parameter `pack.th_accounting.version`. A pack that declares `freshFrom` refuses a tenant whose recorded version is older, or that has pack records but no recorded version (installed before versions were kept), with a Thai and English message to create a new tenant. A fresh tenant gets the version recorded at the start of its first apply, so a failed first apply can be repeated. At the end of an apply the version is written only when it is newer than the recorded one: applying an older pack never makes the tenant look older.
- Accounting lock date (decision A7, backend only, no screen): `x_period_lock` holds one row per company with `x_lock_date` (inclusive). Only the Accounting Manager group may change it (field `writeGroups`), it can only move forward (ratchet), accountants read it, sales have no access, and a Settings administrator without the role is refused. It replaced the 1.0.0 lock fields on `res.company`, which could not be given to the accounting manager without opening every company field. Invoice, cancellation and payment posts first run a draft-to-draft transition `lock_check` that refuses a document dated on or before the lock with a Thai message; the engine's own hard date lock on journal entries (`ir.date.lock` on `x_ledger_move`, English message, binds everybody including the superuser) stands behind it. The soft lock of 1.0.0 is gone: one date, no bypass. Maintenance without a screen: the manager writes `x_lock_date` through the model API (`POST model/x_period_lock/write`). Protection of the lock row: Studio gives Settings administrators full CRUD on every model it creates and an access row cannot take that away, so the row is guarded by record rules instead: a Settings administrator cannot change or delete a row (only the accounting manager can change it, nobody can delete it), and cannot lower or clear the date (field rules). The pointer `res.company.x_lock_id` is written by the apply step and cannot be made unwritable for the administrator, so every posting also checks that the pointer leads to the company's own row and refuses, in Thai, when it does not (a repointed or cleared pointer, or a company without a row): the lock fails closed, and re-applying the pack restores the pointer with the date intact. The engine's own date lock reads the same pointer and stands behind the checks.
- A draft cancellation note (`x_is_cancel`) and its lines can be edited only by the Accounting Manager: record rules let accountants read every invoice and edit only ordinary ones, and the sales roles' rules on invoices and their lines are read-only (so a user who is both sales and accountant gets no edit through the "own" or "team" rule). What the manager can still change is held to the original when the note is posted, in Thai: same untaxed amount, VAT and total, a date not before the original's, the same receivable account. The revenue accounts of the lines are not compared (a manager may move the credit to another revenue account as long as the totals match); a per-account comparison is not expressible in the check language.
- `POST ui/buttons/:model` with `ids` answers "can this caller press this button now" by running the real button on each record inside a transaction that is always rolled back. It is bounded: at most 20 records, 50 buttons, 100 records x buttons per call (400 with a Thai and English message beyond that) and 15 seconds (408). A screen should ask only for the records on show. An unexpected failure of one probe comes back as `reason: "error"` for that button and is logged, not a 500. Rule for pack authors: a button that draws a document number must use a `no_gap` sequence (all of this pack's do): a rolled-back probe gives a `no_gap` number back, but a `standard` (database) sequence is not given back, so probing would burn numbers. A button that acts outside the database (mail to the outside, files) is not undone by the rollback either; this pack has none.
- Views (`th_accounting`, 23 `view` steps): list, form and search views of customers (`res.partner`), sales orders and their lines, invoices (a **sales** view with the total and the payment state only, and an **accounting** view with items, residual, refunded, refundable and the cancellation buttons), invoice items, payments and the ledger lines to reconcile (list and search). Role views carry `groups` and a priority (accounting 10, sales 20): an accountant who is also a salesperson gets the accounting view. No view served to sales lists a field they may not read (`x_item_ids`, `x_line_ids`, `x_residual`, `x_receivable_id`, refund fields), so a screen that reads exactly the fields of its view never meets a 403; the tests check this for every role, run every filter, and check that every form button names an existing button of its model. Vocabulary used in the arch (read by the screen, not by the engine): `button name=<action key> string confirm flow`, `field widget` (for example `nx_refundable`) and `filter name string domain`. The invoice form's cancel button carries `flow: cancel_invoice`: the cancellation is two steps (create the draft cancellation note, edit it, post it) and the screen takes the manager to the draft. Withholding tax is not in these views (not part of v1).
- Who sees the cancellation buttons: the accounting view (accountants) carries only the posting and credit-note buttons; `th_acc.invoice_cancel` and `th_acc.invoice_post_cancel` are added by a view that inherits it and is limited to the accounting manager group (`invoice_form_acc_manager`), so no role is shown a button that answers 403. The sales invoice views carry no credit or cancellation field (not `x_origin_id` nor `x_reason`). The payment state is drawn with `widget: nx_payment_state` (values not_paid, partial, paid, cancelled) in the invoice lists and forms.
- Sales cannot read the ledger accounts, yet the revenue account of an order line is required: an `ir.default` record per company fills it with the revenue account (4000) and the sales views do not show it.
- Pages and flows chosen by the action context (read by the screen, not by the engine): the "กระทบยอด" menu opens the reconcilable ledger lines (`domain` `x_reconcilable = true`) with `context.nx_page = "reconcile"`, which tells the screen to show its reconciliation page instead of a plain list; the accounting manager's "ใบยกเลิกรอลงบัญชี" menu lists the draft cancellation notes (`x_is_cancel = true`, state draft) with `context.nx_flows = ["cancel_invoice"]`, the same flow the invoice form's cancel button names. Both are data in the pack: another pack can point its own action at the same page or flow.
- The revenue account of an order line: sales cannot read the ledger accounts, but the engine lets them write any account id on a line (it does not check read access of a many2one it is given), and `writeGroups` cannot guard the field because it would also drop the company default. So the account is held where it counts: `res.company.x_revenue_account_id` (set by the apply step to 4000) and a per-line check `x_account_ok` in the `confirm` and `invoiced` transitions of the order, with a Thai message. A line with another account, or a company with no revenue account set, cannot be confirmed (fail closed; re-applying the pack sets it again). One revenue account per company is a v1 simplification.
- The lock row cannot be moved to another company: the company record rule is checked on the new value of a write as well as the old, and it holds only for the active companies, so the accounting manager can neither point the row away from the company nor see the row of another one (tested, also with the other company among their companies). Without that a manager could free the company of its row and let somebody who can create rows start a dateless one. Remaining limit: this relies on the company rule and on the API choosing the active company from the user's main company; a way to work with several active companies, or a direct database change, would reopen it.
- The cap is checked, not locked: two credit notes posted at the same instant are not serialised by the engine (spike S2 saw one pass and one refused in 5 of 5 PostgreSQL rounds, which is not proof). Repeated race runs are a separate task.
- Only new tenants: `th_accounting` 1.2.0 cannot be applied over a tenant installed from an older version (1.0.0, or 1.1.0 as first shipped, before the lock model, the cancellation fields and the stored payment state): `freshFrom` refuses it with a Thai and English message and the tenant is created again (existing tenants are test data, confirmed). The refusal comes from the version parameter described above, not from guessing at the field definitions.
- The salesperson (`x_user_id`) of an order or invoice can be changed only by the Sales Manager, Accountant and Settings groups; the sales team (`x_team_id`) is not restricted, so a salesperson can file their own order under any team.
- Sales roles read `x_sales_team` (the names of all teams of the company). Only Settings administrators edit teams.
- The sales manager cannot invoice an order: `th_acc.order_invoice` creates the invoice with the caller's rights, so it is refused (403) for every role without access to invoices. Buttons carry no groups, so the screen must hide it for sales roles.

## Menus, actions and views (steps `menu` and `view`)

`menu` makes an entry of the tenant's menu and, with `model`, the window action it opens (`pack_<name>.action_<id>`): `name`, `parent` (a menu id of this pack or an external id), `sequence`, `groups` (empty: everybody) and, new, `viewTypes` (default list and form), `domain` (JSON terms the action applies) and `context`. The context accepts only `defaults` (an object of field values for new records), `lang` and `nx_*` keys that a screen reads (for example `nx_page` to pick a special page); anything else is refused. `domain`, `context` and `viewTypes` need a `model`, and each is limited in size. `GET ui/action/<id>` returns them.

`view` writes a view of a model (`pack_<name>.view_<id>`): `model`, `type` (list, form, search, kanban, calendar, pivot, graph), `priority` (lower wins, default 16), `groups` (empty: everybody) and either an `arch` tree `{tag, attrs, children}` or `inherit: {from, patches}` (patches as the engine understands them: `target` selector, `position`, `node` or `attrs`). The user gets the view with the lowest priority among those of the groups they belong to, so a view for a role has a lower priority than the view for everybody. At apply time the arch is checked against the model: an unknown `field` name, a bad `attrs.groups`, an unknown model or group, a missing or foreign parent view, patches that do not fit the parent, and size (600 nodes, 16 levels) are refused with a Thai and English message. The engine itself drops from a served view the fields a user may not see (`groups` on a field) and the nodes whose `attrs.groups` the user lacks, but it does not drop a many2one or one2many whose target model the user may not read, so a view for sales must not list such a field. Both steps are idempotent (an identical entry is left alone; objects are compared regardless of key order). Re-applying rewrites a pack menu, action or view that an administrator changed by hand (the pack owns its own ids), so keep your own views and menus under other ids. A domain (an action's, or a view filter's) is compiled against the model when it is applied, so an unknown field or operator fails at once and not when somebody opens the screen, and context and domain may nest at most 8 levels.

- `POST studio/menu` (Settings administrators, like all of Studio): `{model, name?, parent?, sequence?, groups?, viewTypes?, domain?, context?}` gives a model created in Studio an app menu `studio.menu_app_<model>` opening the window action `studio.action_app_<model>` (the same limits as the pack `menu` step; `name` defaults to the model's description; `parent` is an existing menu, never the menu itself or one of its own children). Posting again with the same body changes nothing, with another body updates the same entry. Module models and protected models are refused. The menu shows only to users who may read the model: Studio models start Settings-only, so the administrator also adds an access right (`ir.model.access`) for the people who should use it. The screen then opens it like any pack menu, which is how a model made in Studio becomes usable without code.

## Format

```jsonc
{
  "name": "th_accounting", "version": "1.0.0", "title": "...", "description": "...",
  "modules": ["base", "uom", "product", "account_core"],          // must be installed
  "requires": { "currency": "THB" },                               // optional company prerequisite
  "params": { "company": { "model": "res.company", "label": "..." } },
  "steps": [                                                       // applied in order
    { "model":  { "name": "x_invoice", "description": "..." } },    // POST /api/studio/model rules
    { "field":  { "model": "x_invoice", "name": "x_state", "type": "selection", ... } },  // POST /api/studio/field rules
    { "record": { "id": "tax_vat7", "model": "account.tax", "values": { ... }, "noupdate": true, "perCompany": false } },
    { "update": { "model": "res.company", "target": { "$param": "company" }, "values": { ... } } }
    ,{ "menu": { "id": "orders", "name": "...", "parent": "sales", "model": "x_sale_order", "sequence": 20, "groups": ["th_acc.sales_user"] } }   // nx_menu row, plus a window action when model is given
  ]
}
```

Special values, usable anywhere inside `values` and `target`:

| Form | Meaning |
|---|---|
| `{ "$ref": "acc_2201" }` | Id of a record created by this pack. The per-company record is used first, then the global one. |
| `{ "$ref": "module.name" }` | Id behind any external id. |
| `{ "$param": "company" }` | A parameter given when the pack is applied. |
| `{ "$search": { "model": "...", "domain": [...] } }` | Id of the one matching record. Archived records are included; zero or several matches are an error. |
| `{ "$jsonText": <value> }` | The value serialized as a JSON string, for text fields such as `values_json` or `domain_force`. |

External ids are stored as `pack_<name>.<id>`, and per-company records as `pack_<name>_c<company>.<id>`.
