# B3/B4 Requirements: Thai Tax, Purchasing, and Inventory

Status: product requirements proposal; not an implementation or compliance certification.
Date: 2026-12-03. Currency scope: THB only. Organization scope: multiple companies,
registered establishments/branches, and warehouses. Odoo is a product reference, not a
compatibility target.

## 1. Product recommendation and boundaries

### First customer segment

**Primary recommendation: Thai SME distributors / wholesale trading businesses** that buy
finished goods, keep stock in one or more warehouses, sell business-to-business, and are
VAT-registered. This segment exercises procurement, receiving, inventory, sales, accounts
payable/receivable, VAT, branch-level tax documents, and withholding tax in one coherent flow.
It is a better first design partner than a broad “all SMEs” target because the core workflow
and inventory cost model can be observed and reconciled against documents.

**Secondary candidate: small importers / multi-branch retailers** that buy finished goods and
transfer stock among branches. This is a useful next cohort after landed-cost, import VAT,
branch/warehouse transfers, and retail invoice variants have explicit requirements. Those
features are not assumed to be part of the first pilot.

Recruit 3–5 design partners across the primary segment before claiming fit. Validate their
document samples, inventory costing practice, tax filing workflow, number of branches, return
handling, and approval roles with their bookkeepers/accountants.

### Agreed inputs

- Several legal companies and establishments/branches are in scope. A full tax invoice must
  carry the correct seller establishment; branch code is five digits, with head office represented
  as `00000` only when that classification is valid for the taxpayer.
- THB only for initial delivery. Keep currency fields/extension points architecturally possible,
  but reject non-THB postings in this release.
- User-requested tax scope includes effective-dated VAT, input/output VAT and PP.30 data/report,
  WHT in both directions, PND.1/3/53 outputs, 50 bis certificates, e-Tax Invoice/e-Receipt,
  and credit/debit notes.
- Studio is intended to configure schema, views, expressions, actions, automation, and access.
  This means powerful **declarative, permission-checked, sandboxed** configuration; it does not
  mean arbitrary JavaScript, SQL, or a way to bypass accounting/inventory invariants.
- B4 scope: PO → receipt → vendor bill → supplier payment; stock receipt/delivery/internal
  movement/adjustment/reservation; stock valuation; multiple branches and warehouses.

### Verified repository evidence vs. recommendation

**Verified from repository documents (status can drift; re-check source/tests before implementation):**

- `docs/erp-capability-matrix.md` records a tested Sales → invoice → ledger → payment/reconcile
  path and a Thai accounting proof, including customer-side WHT credit, Thai tax document fields,
  CN/DN, and limitations. It says purchases/AP, stock and end-user screens are outside that proof.
- `docs/adr/0004-generic-ledger-primitives.md` establishes the design direction: accounting and
  other domains should be metadata-configured on generic lifecycle, transition, date-lock and
  matching primitives; preserve balance, immutability, numbering, company and reconciliation
  invariants.
- `docs/adr/0005-starter-packs.md` describes versioned data-only starter packs. Pack steps commit
  separately, so an error can leave earlier steps applied; re-apply is a replay/recovery strategy,
  not pack-wide atomic rollback.
- Historical `docs/erp-readiness-sales-to-ledger.md` and wireframes are dated design/evidence
  documents. They must not be used alone as proof of current API/UI availability. This requirements
  document does not assert that B3/B4 functionality is implemented.

**Recommendation:** build B3/B4 as backend-first vertical slices with a sample dataset and report
exports, then expose these through the product UI after the API contract is verified. Do not build
the purchase/inventory domain solely as a large Studio recipe: correctness-critical valuation,
posting, locks, and tax rules need named, testable domain primitives or equivalent guarded
transitions, while tenant-specific fields/forms/workflows remain Studio-configurable.

## 2. Personas and shared business rules

| Persona | Main jobs | Minimum access boundary |
|---|---|---|
| Company/Settings admin | company and branch setup, Studio, tax tables, roles, starter packs | May configure; cannot silently bypass protected posting/stock rules |
| Buyer | suppliers, RFQ/PO, approvals, receipts coordination | Allowed company/branch; cannot post vendor bill or edit posted ledger |
| Warehouse operator | receive, pick, transfer, count and reserve stock | Allowed warehouse; cannot change valuation cost or edit posted movement |
| AP accountant | vendor bills, WHT, payment proposal, tax reports | Allowed company; payment release can require a separate role |
| AR/accountant | output/input VAT, invoices, CN/DN, PP.30, e-Tax operations | Allowed company/establishment; tax-period permissions enforced |
| Approver/auditor | approve thresholds, inspect audit trail and exports | Read/approve only as configured; no hidden write privilege |

Rules that apply across slices:

1. **Company/establishment/warehouse scope:** every document, tax setup, sequence, stock location,
   account, report row, and API query is scoped to an allowed company. Establishment is a separate
   tax/document dimension within a company. Warehouse is attached to a company and normally to an
   operating branch; explicit cross-company movement is prohibited in v1.
2. **THB amount handling:** store and calculate amounts using a defined decimal precision and THB
   minor-unit rounding. Tax rounding policy (per line vs document) must be selected and approved
   before production fixtures are locked. Never silently mix inclusive and exclusive prices.
3. **Posted/committed evidence is immutable:** posted invoices, bills, ledger entries, and completed
   stock moves cannot be edited/deleted. Correct with reversal, credit/debit note, return movement,
   or a controlled adjustment linked to the source. Preserve actor, timestamp, reason, source IDs,
   before/after values, and export hash where applicable.
4. **Atomicity and idempotency:** one business action either creates all required records/ledger
   entries/sequence numbers or none. Repeating a request with the same idempotency key returns the
   original result; a different payload with the same key is rejected. Concurrency must not reserve,
   receive, bill, pay, or consume quantity twice.
5. **No negative stock by default:** reservation/picking cannot exceed available-to-promise stock.
   Allow exceptions only by explicit company policy, authorized role, and audit event. Never let a
   backdated movement silently rewrite already-posted cost/COGS without a controlled recalculation
   policy.
6. **No-code safety:** all expressions/actions/automations are sandboxed, bounded, typed, versioned,
   and evaluated with caller permissions. They cannot invoke arbitrary code/SQL/network, forge
   protected fields, skip a transition, cross company/warehouse boundaries, or change frozen data.
7. **Effective dates:** tax, withholding, account mapping, and valuation configuration are versioned
   with start/end dates. A document uses the version appropriate to the approved tax/accounting
   date; edits after posting do not recalculate history.

## 3. Delivery sequence: implementable slices

Every slice below has independent API tests, sample data, documented migration/upgrade behavior,
and a demo path. Slices are ordered by dependency; do not start a dependent slice until the earlier
acceptance checks pass.

### B3.0 — Thai company, branch, tax configuration, and permissions (P0)

**Story:** As a Settings admin, I can configure each legal company and its tax establishments,
branches, periods, sequences, tax registrations, and roles so later documents use the right setup.

**Acceptance criteria**

- Given a company with multiple establishments, when I add head office and branch records, then
  each has a unique five-digit branch code within the company, legal name/address/tax ID, and
  active dates; invalid length, duplicate code, missing required address/ID, or overlapping invalid
  registration dates are rejected with field-level errors.
- Given a branch selected on an invoice/bill, when the document is posted, then its seller tax ID,
  address, establishment code, tax account mapping, and document sequence all resolve from that
  same company/branch; changing the user's active branch cannot rewrite the saved document.
- Given VAT/WHT rules with different effective dates, when a transaction is dated in each interval,
  then the matching version is applied and displayed. A future-dated rule does not affect an earlier
  document; overlapping conflicting rules are blocked or require a clearly defined priority.
- Given a user assigned to company A and warehouse A1, when they query/create/update against
  company B or warehouse B1 by API or Studio action, then the operation is denied and no partial
  record is written.
- The application can export a read-only tax setup snapshot and an audit record of setup changes.

**Edge cases:** main-office code vs branch code; inactive branch with open drafts; changed tax ID;
company merger; user has several allowed companies; pack reapply overwrites a managed tax row;
effective-date gaps/overlaps; branch transfer of stock vs legal company transfer.

### B3.1 — VAT engine and tax determination (P0)

**Story:** As an accountant, I can calculate input/output VAT using rules valid on the transaction's
tax point, with explicit inclusive/exclusive pricing, zero rate, exemption, and rounding.

**Acceptance criteria**

- Tax configuration supports configurable rate, tax category, purchase/sale applicability, included
  vs excluded price, effective-from/to, tax account(s), and company/establishment scope.
- Each line records tax category, rate/version, taxable base, VAT amount, and calculation/rounding
  method used; document totals reconcile to line totals and posted tax ledger lines.
- Zero-rated, exempt, out-of-scope, and standard-rated are distinct classifications and report
  separately; a zero amount alone cannot be used to infer exempt vs zero-rated.
- Tax-inclusive and tax-exclusive examples match accountant-approved reference calculations,
  including 0.01 THB rounding boundaries, discounts, quantities, mixed tax categories, and returns.
- A posted document preserves its original rate/version and totals even when tax configuration is
  later changed.
- The system refuses a missing tax mapping, inactive rate, date gap, illegal company/branch pairing,
  or a conflicting line tax setup; it never silently falls back to a current default.

**Edge cases:** line vs document rounding; discount before/after tax; tax-inclusive unit price; free
item; mixed taxable/exempt lines; negative/return line; tax point differs from invoice date; closed
period; retroactive tax correction; 7% rate boundary date; inventory return whose original purchase
was at a prior rate.

### B3.2 — Input VAT, output VAT, tax registers, and PP.30 preparation (P0)

**Story:** As an accountant, I can inspect purchase and sales tax registers and prepare/reconcile a
monthly PP.30 file for review and submission.

**Acceptance criteria**

- Period reports include output VAT, eligible input VAT, disallowed/non-creditable input VAT,
  adjustments, prior-period credit carried forward, net payable/overpayment, and source documents;
  each amount drills to source invoice/bill and ledger entry.
- Report is generated by tax month and company; if the taxpayer files separately by establishment,
  branch-level output is available. Consolidated output is allowed only under an explicit approved
  filing configuration.
- “No sales/no transactions” still produces the period's empty/zero return dataset when required by
  the taxpayer's filing obligation. A blank period is never silently omitted.
- Export uses the current Revenue Department PP.30 electronic data schema/format selected for the
  release; schema version, validation result, totals, and generated-at timestamp are retained.
- Importing an acknowledgement/rejection or a manually supplied filing result records status,
  receipt/reference, submitted period, payment/refund outcome, and amendment relation. No automatic
  tax filing is claimed unless an approved RD integration has passed certification/operational tests.
- Report and export totals reconcile to the tax ledger and are stable for the same closed-period
  snapshot.

**Edge cases:** input tax document received late; invalid/incomplete supplier tax invoice; VAT credit
carried forward; amended return; branch filing vs approved consolidated filing; partial records;
period close while a bill remains draft; returned purchase; duplicate supplier invoice; tax amount
differs by rounding one satang-equivalent (0.01 THB).

### B3.3 — Tax invoices, receipts, and CN/DN (P0)

**Story:** As an AR/AP accountant, I can issue, retain, and correct tax documents with correct branch,
numbering, source linkage, and immutable audit history.

**Acceptance criteria**

- Document template records legal document type, seller/buyer name/address and applicable tax IDs,
  five-digit establishment code, date, unique number, item/quantity/value, and separately displayed
  VAT where required; field rules vary by document type according to approved statutory template.
- Number series are unique by legal company, establishment, document type, and effective period as
  approved; sequence allocation happens in the same transaction as posting and no failed posting
  burns a number if no-gap policy is selected.
- Posted tax documents are immutable. A credit/debit note references the original document, reason,
  affected lines/tax amounts, and related ledger entry. CN total cannot exceed the remaining
  correctable amount unless a reviewed rule explicitly allows otherwise.
- A replacement/reprint/duplicate is marked as such and audit logged; it cannot create a second tax
  event or reuse a number.
- Supplier invoice intake retains the supplier's original document number/date/branch and attachment;
  internal vendor bill number is separately identified.

**Edge cases:** multiple partial CNs; DN after partial CN; invoice fully/partly paid; duplicate number
from a supplier; branch changes after invoice draft; missing buyer ID when applicable; cancellation
before issue vs correction after issue; replacement copy; printed/Thai language layout.

### B3.4 — WHT in both directions, forms, and 50 bis (P0)

**Story A:** As AP, I can withhold tax from supplier payments using effective-dated income-category
rules and prepare PND.1/3/53 outputs plus 50 bis certificates.

**Story B:** As AR, I can record WHT withheld by a customer as a tax credit/receivable and reconcile
the certificate to the invoice and receipt.

**Acceptance criteria**

- Rules distinguish recipient/payee type, income type, payer/company/establishment, payment date,
  applicable threshold/conditions, rate, tax base, and reporting form. The engine does not hard-code
  an example percentage as a universal rate.
- AP payment stores gross amount, WHT base/rate/amount, net paid, WHT payable, income category,
  certificate number/date, and supplier identity. Gross = net + withheld amount at the selected
  rounding rule; ledger is balanced.
- AR receipt stores gross receivable settled, bank amount, customer-withheld tax credit, and source
  certificate details. Invoice residual reaches zero only when payment + accepted WHT credit equals
  the amount due.
- PND.1 supports employee income data as required by the approved filing contract; PND.3 and PND.53
  categorize payees/transactions according to current RD definitions. Export validation flags
  missing tax IDs, names, dates, income type, rate, and totals; amendments are clearly marked.
- A 50 bis certificate contains approved required fields, two matching copies/data representations
  where applicable, unique certificate reference, original payment/withholding reference, and
  corrected/replacement status. Issuance timing is configurable by legal case; do not assume a single
  timing rule covers all income types.
- WHT accrued, paid, reversed, certificate-issued, and reported statuses are separately visible and
  traceable; a payment retry cannot duplicate withholding.

**Edge cases:** multiple income types in one payment; one supplier paid by multiple companies;
partial payments; advance and credit-note settlement; rate threshold/treaty exception; employee
termination/year-end; certificate correction; customer gives certificate after receipt; gross-up
where payer bears tax; negative/zero withholding; PND amendment; form file rejected by RD.

### B3.5 — e-Tax Invoice & e-Receipt integration (P0 for user-requested scope; separate go-live gate)

**Story:** As a tax administrator, I can issue and transmit an eligible electronic tax document via
the selected approved channel and prove its delivery/signature/time evidence.

**Acceptance criteria**

- Before build, product selects the applicable RD/ETDA channel and eligibility: certificate-based
  electronic signature, timestamp-service route, or other current official channel. These are
  separate integrations and cannot be treated as “generate PDF and email.”
- Document payload conforms to the current schema, required fields, encoding, signature/timestamp,
  taxpayer registration and retention requirements for that channel; test against official
  validators/interoperability or provider conformance suite.
- Outbound queue has idempotent document ID, durable retry, delivery/accepted/rejected status,
  redacted diagnostic, and operator repair path. Retries never issue a new invoice number or tax
  event.
- Preserve the exact issued payload, signature/timestamp evidence, destination/recipient, response,
  and retention metadata. Correction uses CN/DN/cancel procedure allowed by the channel; issued XML
  is not mutated.
- Release gate: written sign-off from Thai accountant/tax counsel and successful end-to-end test
  with selected RD/provider route. Until then label feature “prepared/export only,” not e-Tax
  compliant or submitted.

**Edge cases:** certificate expiry/revocation; RD/provider downtime; duplicate submission; malformed
XML; rejected buyer tax ID; time zone/clock drift; document correction after transmission; lost
acknowledgment; legal retention/download failure.

### B4.0 — Purchase master data, approvals, PO (P0)

**Story:** As a buyer, I can request and approve a purchase order with vendor, branch, warehouse,
expected dates, prices, tax, and approval trail.

**Acceptance criteria**

- PO has company, establishment/receiving branch, supplier, supplier reference, currency THB,
  destination warehouse, item/service lines, unit of measure, expected date, terms, tax, and lifecycle.
- Configured approval thresholds/roles govern confirm, with separation of requester and approver
  where required. Approval is recorded with user/time/reason; no-code action cannot widen the
  approval boundary.
- Confirmed PO is immutable except explicitly allowed fields; change requires amendment/version
  with audit trail and re-approval when threshold or material line changes.
- Duplicate supplier reference is warned or blocked per company policy. Partial/closed/cancelled
  PO behavior is explicit.

**Edge cases:** partial approval; change after approval; inactive vendor/product; purchase of a
service with no stock; branch and destination warehouse mismatch; date lock; duplicate external
reference; item tax category missing.

### B4.1 — Receiving, stock ledger, transfer, and adjustment (P0)

**Story:** As a warehouse operator, I can receive/return/transfer/count items while the system
records a traceable quantity ledger by company, warehouse, and location.

**Acceptance criteria**

- Receipt is created from PO and supports partial quantities, over-receipt policy, rejected/damaged
  quantities, backorder, and supplier return. Received quantity cannot exceed remaining ordered
  quantity unless a configured authorized tolerance applies.
- Every completed move has source/destination location, item, quantity/UoM, lot/serial fields only
  if that tracking feature is explicitly enabled, source document, operator, timestamp, and state.
- Internal transfers require both locations in the same company; they reduce source and increase
  destination exactly once. Transit locations are supported only if explicitly configured.
- Stock adjustments require reason, approver/permission, count reference, and before/after quantity;
  they never rewrite the historical movement ledger.
- Available quantity = on hand − reservations (plus/minus only explicitly defined transit or
  quality holds). Negative availability is rejected by default. Concurrent allocations cannot
  reserve the same units twice.

**Edge cases:** duplicate receipt request; zero/negative quantity; UoM conversion rounding; partial
receipt then PO cancellation; receipt after PO date lock; damaged items; stock count while picks are
reserved; adjustment of reserved quantity; transfer across branch/warehouse; returned goods;
concurrent receipts.

### B4.2 — Stock reservation and delivery coordination (P0)

**Story:** As an order/warehouse operator, I can reserve available stock for approved demand and
release/reassign reservations safely.

**Acceptance criteria**

- Reservation identifies demand document, company, warehouse/location, item, quantity, and
  priority/expiry where configured; the system exposes on-hand, reserved, and available quantities.
- Two concurrent reservations for the last unit cannot both succeed. A denied reservation states
  the shortage and candidate warehouses without disclosing unauthorized-company inventory.
- Cancelled demand releases reservation once; partial fulfillment decrements it by fulfilled amount;
  retries are idempotent.
- A transfer cannot move reserved quantity unless reservation is moved/released through an
  authorized operation with audit trail.

**Edge cases:** stale/expired reservation; split fulfillment; cancellation during picking; stock
becomes damaged after reservation; competing priority orders; user lacks warehouse access.

### B4.3 — Vendor bill, 2/3-way match, AP posting (P0)

**Story:** As an AP accountant, I can enter a supplier bill and match it to PO and receipt before
posting input VAT and payable.

**Acceptance criteria**

- Bill records vendor legal identity, supplier invoice number/date/branch, company/receiving branch,
  lines, PO/receipt references, payment terms, input VAT, WHT applicability, due date, attachment,
  and duplicate-detection key.
- Configured match policy supports at minimum PO ↔ receipt ↔ bill quantity/value checks; service
  bills can use PO ↔ bill. Tolerance and override roles are explicit and logged.
- Duplicate supplier invoice for same supplier/company is blocked or routed for authorized override;
  system detects duplicates despite spacing/case normalization as specified.
- Posting validates tax-document completeness, received/billed quantities, tax calculation,
  accounts, company, accounting date, period lock and balance. Failed post leaves no partial ledger,
  tax-register row, sequence number, or status change.
- Posted bill is immutable. Credit note/return and reversal remain linked and preserve quantity,
  VAT, WHT and payable effects.

**Edge cases:** invoice before receipt; bill quantity exceeds receipt; freight/discount allocation;
duplicate invoice; invoice tax differs from PO; branch on supplier bill differs from receiving
branch; late bill after period lock; credit note after partial payment; partial bill/partial receipt.

### B4.4 — Valuation policy and COGS/GL bridge (P0)

**Recommendation: AVCO (moving weighted average) for the first target cohort.** It is a smaller,
operationally simpler first costing policy for ordinary distributors with fungible, non-serialized
goods than FIFO layer tracking. It supports the PO/receipt/vendor bill journey while preserving
traceability. Do not claim it fits lot-cost, expiry, high-value serial, or regulated inventory
without design-partner validation. Keep costing policy immutable per product/company after first
valuation unless an audited migration is approved. Add FIFO as a separate later slice if target
customers require layer-level traceability or accountant validation favors it.

**Story:** As an accountant, I can inspect receipt valuation, inventory asset, COGS, and variance
entries and reconcile them to the stock ledger.

**Acceptance criteria**

- For AVCO, a receipt updates quantity and weighted unit cost using an accountant-approved formula;
  issue/return uses the approved cost at movement time and stores the chosen unit cost on the move.
- Total stock value = sum of quantity × stored unit cost at the approved precision; stock valuation
  report reconciles to inventory asset GL. COGS on delivery and reversal on customer return are
  traceable to source move and accounting entry.
- Invoice price variance and landed-cost allocation are not silently mixed into the first AVCO
  formula. Initial scope either records variance in a configured variance account or blocks bill
  posting until the policy is chosen.
- Backdated receipt after a later issue is blocked or processed by an explicit recalculation policy
  that produces auditable adjustment entries; previously posted documents are never rewritten.
- Concurrent receipts/issues serialize valuation updates so two moves cannot read the same old
  average and lose an update.

**Edge cases:** zero on-hand then receipt; full depletion; return after cost change; negative stock
attempt; vendor price different from PO; freight/discount/landed cost; backdated receipt; partial
receipt and bill; unit cost with >2 decimals; concurrent receipt/delivery; change of costing policy.

### B4.5 — Supplier payment, WHT settlement, AP reconciliation (P0)

**Story:** As AP, I can pay a vendor bill in full or partially, with WHT where applicable, and
reconcile the bank/payable/WHT liability and certificates.

**Acceptance criteria**

- Payment proposal selects company, branch/bank journal, vendor, due bills, payment date, gross
  settlement, bank amount, WHT, and remittance reference. THB only.
- Posting atomically creates payment and balanced ledger lines; payable residual changes by net cash
  plus WHT settled, and cannot cross zero. Partial payment leaves an accurate residual.
- Repeated request is idempotent; payment reversal restores payable/WHT/bank balances through
  linked entries; posted payment cannot be edited/deleted.
- Supplier WHT certificate and PND export rows tie to the payment and period; user can review before
  export.

**Edge cases:** payment exceeds bill; several bills in one payment; several payments for one bill;
bank fee; WHT rate override; payment date locked; bill credit note; duplicate bank reference; failed
bank/ledger step.

### B3/B4.6 — Studio configuration and safe publication (cross-cutting P0)

**Story:** As a trained Settings admin, I can configure models, forms/lists, expressions, guarded
actions, automations, and role/company/warehouse access without modifying application code.

**Acceptance criteria**

- Studio supports schema, relations, views, expressions, actions, automation conditions/triggers,
  ACLs, record rules, field groups, buttons and workflows through typed metadata and allowlisted
  effects.
- Draft → validate → preview-as-role/company → publish is versioned and auditable. Invalid fields,
  dependency cycles, unsafe expression, invalid domain, missing transition, unbounded fan-out, or
  access broadening fail before publish. Rollback semantics for schema/data/ACL changes are explicit;
  rollback cannot restore records already correctly posted or undo an external submission.
- Every published action/automation runs as the initiating user or an explicitly named restricted
  service identity, with permission checks repeated at execution time; no generic superuser
  execution or user-supplied raw SQL/JS.
- Protected invariants (balance, posted immutability, sequence, date lock, stock reservation,
  valuation, company/warehouse scope, tax document identity) cannot be removed by Studio.
- Automation loops/retries have quotas, cycle detection, idempotency and a dead-letter/error report;
  bulk actions show affected record count and require approval above configured threshold.
- Starter-pack failures expose completed/failed steps and safe replay path. Do not promise atomic
  rollback across schema/registry rebuild unless proven by implementation and tests.

**Edge cases:** expression timeout; stale draft published after underlying metadata changed;
two admins editing same revision; access rule accidentally hides all records or broadens to another
company; automation retries an e-Tax submission; pack reapply overwrites tenant edits; published
schema removal with existing data; inability to rollback external effects.

## 4. Cross-slice release acceptance (definition of MVP done)

The first MVP cohort is ready for a controlled pilot only when all of the following pass:

1. A clean tenant is configured by a documented Thai setup pack and a trained admin; all pack
   failures/retries are observable and recoverable.
2. A user completes one distributor journey end-to-end: configure two companies/branches; create PO;
   receive part of it; record a vendor bill with input VAT/WHT; reserve/move stock; issue customer
   invoice with output VAT; receive partial/full payment including customer WHT; create a CN/DN;
   prepare tax exports/reports; reconcile both ledgers and stock valuation.
3. Each posted document and stock movement has source lineage, correct company/establishment/
   warehouse, actor, effective-date tax/cost rule, audit history, and a retrievable export/attachment.
4. Role/access probes demonstrate cross-company, cross-branch, cross-warehouse, restricted-field,
   and unauthorized-button denial through API and configured Studio actions.
5. Duplicate requests, concurrent stock reservations, concurrent posting/numbering, mid-transaction
   failures, period locks, reversal, retries, and restore/replay preserve money, stock, sequence, and
   tax-register invariants.
6. Every report export is reproducible from a period snapshot and reconciles to ledger and source
   documents; generated e-Tax documents pass the selected official/provider validation path.
7. Full supported test suites, typecheck, lint, build, database migrations, backup/restore rehearsal,
   and a real PostgreSQL integration run pass. Coverage is monitored by critical behavior and
   modules; 100% line/branch coverage is not a substitute for these acceptance tests.
8. A Thai accountant signs off example documents, tax calculations, PND/PP.30 exports, WHT rules,
   branch treatment, tax point, rounding, retention, and correction cases. Until signed off, do not
   market the product as legally compliant or production-ready.

## 5. Priorities and deferred work

| Priority | Scope | Notes |
|---|---|---|
| P0 | Company/branch tax setup, effective VAT engine, tax registers/PP.30 prep, tax invoices/CN/DN, WHT AP+AR, PND.1/3/53 exports, 50 bis, PO/receipt/bill/payment, stock ledger/reservation, AVCO, GL bridge, secure Studio | Required by the user's requested first Thai purchasing/tax workflow. e-Tax transmission has a separate external conformance gate. |
| P1 | FIFO; multiple valuation profiles by item; landed-cost allocation/import duty; lots/serials/expiry; intercompany transfers; multiple UoM complexity; automated bank import/reconciliation; purchase price analytics | Enable only after target-segment validation and audited cost policy. |
| P2 | Manufacturing/MRP, payroll, POS, advanced retail simplified tax invoices, consolidation, foreign currency/FX, electronic supplier invoice ingestion, automatic filing/payment to RD, advanced tax planning | Separate business and compliance scope. |

## 6. Open decisions before architecture/API contract freeze

1. **AVCO sign-off:** accept AVCO for distributor pilot, or require FIFO? Validate stock costing and
   returns with at least one prospective customer accountant.
2. **Branch semantics:** will each branch maintain its own tax registers and sequences, or is any
   taxpayer approved for consolidated filings? The system must support branch-specific documents;
   consolidated PP.30 is an explicit opt-in supported by evidence, not the default assumption.
3. **Tax point + rounding:** which event/date determines VAT for sale/purchase, and line vs document
   rounding? Obtain signed worked examples for inclusive/exclusive rates and mixed lines.
4. **PP.30 file interface:** exact current file schema and whether the release only exports a
   reviewed upload file, uses an RD/provider API, or supports manual acknowledgement import.
5. **WHT scope:** confirm employee payroll/salary data needed for PND.1; whether contractor/vendor
   certificate must be immediate, grouped, or on request in each applicable case; treatment of
   supplier advances, gross-up, exemptions, and amendments.
6. **e-Tax route:** choose certificate-signature vs timestamp service or other eligible channel;
   identify registration, provider, signing/retention obligations, and production test access.
7. **Inventory rules:** negative stock policy, quality/damaged/consignment stock, over/under-receipt
   tolerances, backdated movement policy, cost variance/landed-cost accounting, and whether v1 tracks
   lots/serials.
8. **Studio governance:** who may publish access/actions/automations; whether dual approval is
   required; how to version, export, roll back and migrate custom metadata safely.
9. **Pilot definition:** name design partners, representative sample documents, required data
   migration, acceptance owner, operating support and pilot exit criteria.

## 7. Legal and authoritative sources checked 2026-12-03

This source list is a requirements reference, not legal advice. Tax treatment depends on the facts,
taxpayer registration, transaction type, and later amendments. A Thai accountant/tax counsel must
approve calculations, templates, filing files, and the release's compliance claims.

| Topic | Official source and verified point | Product requirement / caution |
|---|---|---|
| VAT rate | [Revenue Department listing of Royal Decree No. 807 B.E. 2569](https://rd.go.th/21221/page-1.html), and [decree PDF](https://rd.go.th/fileadmin/user_upload/kormor/newlaw/dc807.pdf): extension of reduced VAT through 30 Sep 2570. | Treat 7% as valid only for the documented statutory interval and taxpayer/transaction applicability; store rates as effective-dated data, never a permanent constant. Recheck after the decree expires or law changes. |
| Tax invoice and establishment | [Revenue Code, sections 85–86, Revenue Department](https://www.rd.go.th/5208): section 86 requires invoice issuance at the VAT liability event; invoices are issued per place of business unless otherwise prescribed. Section 86/4 fields include seller identity/address/tax ID, buyer identity/address, serial number, item details/value, VAT separately, and date; some fields/exceptions vary by type. | Model company vs establishment explicitly. Validate branch code and exact field list against applicable current notifications/templates; do not assume 13-digit syntax alone proves a valid TIN/check digit or entitlement. |
| PP.30 and VAT records | [PP.30 instructions, Revenue Department (2025 form guidance)](https://www.rd.go.th/fileadmin/tax_pdf/vat/2568/pp30_010968.pdf) describe monthly tax computation, output/input tax, carried-forward excess tax and filing requirements. [RD VAT forms index](https://www.rd.go.th/62381.html) lists PP.30 and attachments. | Build a reconciliation/report/export workflow first. Due date, branch vs consolidated filing, eligibility of input tax, amendment, credit carry-forward and online extensions must be rechecked for the filing period. |
| WHT returns | [RD WHT return forms](https://www.rd.go.th/7049-1.html) identifies PND.1 for income under sections 40(1)/(2), PND.3 for specified individual-payee income types, and PND.53 for specified corporate/other cases. | The form does not determine every rate or obligation. Rules must be selected from current law/orders by income class, payee, payer, date, thresholds and conditions. Have an accountant approve mappings and current electronic file schemas. |
| 50 bis certificate | [Revenue Code section 50 bis, Revenue Department](https://www.rd.go.th/5937.html) states certificate issuance and timing differ by the applicable income/payment case; RD's [certificate form/rules](https://www.rd.go.th/3171.html) provides form and replacement-copy rules. | Do not implement one universal issue timing. Store original/copy/replacement references and get legal sign-off on each supported case. |
| e-Tax Invoice/e-Receipt | [RD electronic tax transaction standards](https://www.rd.go.th/65244.html) lists separate certificate-signature and timestamp-service standards (RD FP 01-2566 and 02-2566). | Confirm current standards, eligibility, schema, key/certificate handling, retention, and provider/RD test requirements at implementation time. PDF/email alone is not e-Tax compliance. |

## 8. Requirement traceability to the repository

- Sales/tax starting point and current known limits: `docs/erp-capability-matrix.md`.
- Generic accounting lifecycle, locking, matching and invariants: `docs/adr/0004-generic-ledger-primitives.md`.
- Starter-pack step semantics and recovery risk: `docs/adr/0005-starter-packs.md`.
- The earlier product overview and wireframes are context only; verify latest implementation before
  treating their UI/API availability claims as current.
