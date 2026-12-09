# ADR 0006: Generic v0.6 automation, field and pack primitives

Status: Accepted (user chose Option A for Issue #47, 2026-12-09). Builds on ADRs 0002, 0004 and 0005.

## Context

The v0.6 Thai packs need to coordinate work across business models without adding pack-specific
behavior to `packages/engine`. They also need bounded access elevation for automation, stable links
after record creation, safe pack prerequisites, and generic concurrency and extension behavior.

## Decision

- **Automation elevation is explicit and model-scoped.** `ir.automation.run_as` is `caller` by
  default, or `system`; `system` requires a non-empty `elevated_models` list of installed models.
  A `caller` rule cannot declare that list. The engine still executes as the triggering user id and
  does not set `su`. For allowlisted models only, the automation may pass model ACL checks, field
  `writeGroups`, `lockAfterCreate`, and transition group gates. Approval requirements on transitions
  remain in force. Record rules, company checks, and other model invariants still apply.
- **Elevation cannot reach shared or security-sensitive data.** Definition and runtime checks refuse
  protected models (including every `ir.*` model, `res.users`, `res.groups`, `res.company`, and mail
  content models), reference data, and shared `res.partner` master data. The allowlist belongs to the
  `Env` for one rule run. Nested caller-run automations clear an inherited allowlist; elevation does
  not flow to another rule. Each elevated run writes an audit row with the triggering user, rule,
  action, records and allowlist. This is scoped elevation, never `sudo`.
- **`lockAfterCreate` protects stored identity fields.** It is valid only for stored, non-computed,
  non-related, non-company-dependent scalar fields (char, text, integer, float, monetary, boolean,
  date, datetime or selection) and many2one links. Create may set the field. Later writes that would
  change its value fail closed; a same-value write is accepted as a no-op. Invalid field definitions
  are rejected. Superuser operations and a system automation that allowlists the model may change the
  value. `writeGroups` remains a separate field-write restriction; only the stated, model-scoped
  automation elevation bypasses it. Request-context defaults do not gain that bypass.
- **Pack prerequisites and fresh-install floors are declared data.** `requires.packs` may name a
  required pack or specify a minimum version. Apply checks prerequisites before applying the pack.
  `freshFrom` refuses an existing tenant whose recorded pack version is older than that floor,
  including an existing unversioned install; a tenant with no prior pack data may install fresh.
  These checks do not migrate old tenant data.
- **Button locking is configurable metadata.** `ir.button.lock_records` locks the target rows inside
  the button transaction before the guard is checked again and the action or method runs. It is a
  generic option for avoiding concurrent state changes and lock-upgrade deadlocks.
- **Module extensions are ownership- and tenant-gated.** Manifest-declared NX-Expr helpers and
  callable methods have one owning module; conflicting registrations are rejected. A helper runs
  only when its owner is installed in the tenant and its required models exist. Catalog validation
  checks extension declarations before registration, so invalid catalogs do not partially register
  extensions.
- **Nested onchange previews accept relational drafts.** The ORM evaluates onchange against nested
  x2many draft records and relational command payloads without persisting those drafts. This remains
  preview behavior; persistence continues through ordinary ORM create/write operations.
- **Engine stays business-neutral.** These are generic mechanisms. Pack-specific workflows and
  business rules remain in pack data and bounded scripts as described by ADR 0005; no Thai or other
  business workflow is added to `packages/engine`.

## Consequences

- Pack authors must keep elevation allowlists as small as the action requires and use audit rows to
  trace elevated work.
- A field protected by `lockAfterCreate` must receive its final link or scalar value at creation,
  unless a deliberately elevated automation on that model performs a later correction.
- A pack author must raise `freshFrom` when a re-apply would otherwise preserve incompatible old
  metadata; operators must create a fresh tenant or perform a separately approved migration for
  tenants below that floor.
- The PGlite automation-elevation suite is also included in the real PostgreSQL parity set.

