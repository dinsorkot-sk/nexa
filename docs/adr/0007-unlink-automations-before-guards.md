# ADR 0007: on_unlink automations run before the record guards

Status: Accepted (issue #163, 2026-12-16). Amends the unlink ordering of ADRs 0004 and 0006.

## Context

`RecordsetImpl.unlink` ran the record guards (`recordGuards().beforeUnlink`: lifecycle locks, locked
referrers, period/date locks) before `on_unlink` automations. A pack could therefore never refuse a
delete with its own domain message: the engine's generic lifecycle refusal always came first. Write and
transition paths already let packs answer first (e.g. a pack check inside a server action), so delete was
the odd one out (#155 / #163: deleting a posted credit note should answer `[CN-POSTED-LOCKED]`).

## Decision

- Inside the unlink transaction the order is now: access check, record rules, hierarchy lock,
  **`on_unlink` automations**, record guards, then the delete itself.
- The engine adds no business logic and no new primitive: a pack that wants a specific refusal declares
  an ordinary `ir.automation` with `trigger: on_unlink`, a filter domain, and a server action that raises.
- Guards are unchanged and still authoritative. If an automation does not refuse, the guards run and
  refuse as before. Anything an automation wrote is rolled back with the transaction when a guard refuses.

## Consequences

- `on_unlink` automations see the rows before the guards take their row and period locks. They should be
  read-only checks or idempotent effects; effects that depend on the delete being allowed must tolerate a
  later rollback (they always had to tolerate the DELETE itself failing).
- No pack used `on_unlink` before this change, so no existing behaviour moves.
