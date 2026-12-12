# Implementation: park-redesign-2, fixes from the review of lanes A to D, 2026-12-12

The review read lanes A to D (commits `6640d9c0..28ff3a8d`) and the core migrations 0021 to 0024.
It found no critical or high finding: five medium (1 to 5), the rest low (6 to 12) and one note
(13). Below, each finding with what was done and the commit, or why it was left. "Verified" means
a test in the named file proves it on PGlite; the concurrency tests are written to pass under
`TEST_DATABASE_URL` too, but no PostgreSQL run was made for these fixes (none was available).

## Fixed

- **1. A slot hold consumed by a request-mode booking** (medium). `4656101e`. A request refuses
  `slotHoldId` (`HOLD_NOT_FOR_REQUEST`) and the hold stands; scheduling refuses a booking whose
  first occurrence is not inside the held range (`HOLD_RANGE_MISMATCH`). Verified:
  `enrollment/__tests__/bookings.spec.ts`, `scheduling/__tests__/slot-holds.spec.ts`. The contract
  change is a comment on `CreateBookingBody.slotHoldId` only (no schema change).
- **2. A pay-time plan whose first charge is declined** (medium). `82f85cec`. The unit that records
  the first charge as failed or canceled cancels the plan, its installments and their obligations
  and restores the fee as a new obligation (`PayTimePlanUndoService`,
  `finance.installment_plan_undone`); an unknown outcome undoes nothing until settled; money
  already received keeps the plan for the finance operator. Verified:
  `finance/__tests__/pay-time-plans.spec.ts`.
- **3. Facility scope of the safeguarding review** (medium). `5e909d56`. The review is authorized at
  the facility of the team's division; a team with no facility of record needs an
  organization-wide reviewer; out of scope reads as NOT_FOUND. Verified:
  `communications/__tests__/message-thread-reviews.spec.ts`.
  - **Left: the waitlist setting** (`waitlist-offer-rules.service.ts` `change`). It is one
    organization-wide setting authorized with an organization target, as every other
    organization-level setting in the code base is: the kernel treats a target without a facility
    as in scope for a role holding the action. Refusing facility-scoped general managers here
    alone would make this setting the only exception; whether a facility-scoped role may change
    organization-wide settings is a cross-cutting question for the owner (DEC-121 also leaves a
    per-facility setting open).
- **4. "Not coming" for a person not expected at the activity** (medium). `4a21b9b4`. `record`
  requires the participation the arrival checks read (`ArrivalChecks.participationBasis`:
  enrollment's, scheduling's and competition's ports; a confirmed registration that attends the
  session or a confirmed booking of it, a commitment on the event or a place on a roster playing
  in it). Anyone else, and an id that names nobody, gets one answer, RESOURCE_CONFLICT
  `not_expected`, and nothing is written. Tests (`entry/__tests__/expected-absences.spec.ts`):
  "SPK-ENTRY-009, §4.14: "not coming" is recorded only for a participant the activity expects…"
  and "SPK-ENTRY-009: at an event, a committed participant is expected…".
- **5. Corrections refused when the capability is off** (medium). `4a21b9b4`. `withdraw` (entry) and
  `retract` (support) no longer call `capabilities.require`; creating stays gated (the catalogue
  rule in `packages/contracts/src/capabilities.ts`). Tests: "SPK-ENTRY-009: with the switch off
  nothing new is noted…" and "SPK-SUPPORT-004: with the switch off nothing new is logged…"
  (`support/__tests__/contact-log.spec.ts`). `docs/package-a/proposed-specification-amendments.md`
  no longer says the service does not check who is expected.
  - **Follow-up, not done (client):** the staff arrival desk shows "Coming after all" only while
    `expected_absence` is on (`apps/staff/src/screens/arrival/desk/DeskSide.tsx`); the API now
    accepts it with the switch off, so the button could be shown for standing notes.
- **6. Money documents and currencies without two decimals** (low). `a67aa636`. `documentMoney`
  takes the exponent from contracts' `currencyMinorDigits` ("1,000 JPY", "1.500 KWD"). Test:
  "SPK-PAY-001: amounts print with the minor-unit exponent of their currency (JPY none, KWD
  three)" (`finance/documents/money-documents.spec.ts`).
- **7. Message rate limit across threads** (low). `0fbe82fa`. A post takes a per-author
  transaction-scoped advisory lock (after the thread row lock) before counting, as
  `PaymentMethodsService.add` and `SlotHoldsService.place` do. Test: "SPK-COMMS-010: the rate limit
  holds across threads…" (`communications/__tests__/message-threads.spec.ts`). The thread-open
  rate (20 a day) has the same shape and was left: its race needs many simultaneous opens by one
  adult.
- **9. Slot hold edge cases** (low), first point: `extend` on an expired hold. `4656101e` answered a
  plain `HOLD_EXPIRED` that writes nothing for a lapsed, still active hold; `4c6bc9b2` gives a
  hold whose expiry the job already recorded the same answer (it was INVALID_TRANSITION).
  Verified: `scheduling/__tests__/slot-holds.spec.ts`.
- **10. Two saved methods confirmed at once** (low). `0a78f702`. Recording a set-up's outcome takes
  the per-person advisory lock of `add`; removal and make-default take it too, always before any
  `payment_methods` row lock (taking it only in the outcome would deadlock against a removal of
  the default). Test: "SPK-PAY-017: two set-ups of one person confirmed at once both save…"
  (`finance/__tests__/payment-methods.spec.ts`).

## Left, recorded for the owner

- **9, other points.** `extendActiveReservations` does not release expired hold rows before an
  inventory change and does not extend a live hold to units a resource gains; `notFound` before
  authorization on slot holds and activities tells a signed-in user an existing id from a missing
  one (unguessable UUID v7 ids, records not customer-private). Not small: each changes shared
  scheduling or entry paths.
- **8. Unbounded reads** on `listMine` and the safeguarding review: pagination is a contract
  change.
- **11. Migrations that scan and lock populated tables** (`1074`, `0698`, `0310`, `0532`): applied
  migrations are immutable; a note for operating them on large tables (`not valid` then
  `validate`) belongs to the deployment plan.
- **12. Document link notes**: the secret in the query string is a hosting requirement (proxies
  must not log query strings); the ten-minute, non-revocable link is accepted as stated.
- **13. Tentative answers behind `tentative_rsvp`**: intended by PA-14; released clients must hide
  "Maybe" from the capability read.
