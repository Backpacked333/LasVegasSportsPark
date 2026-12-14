# Implementation: park-redesign-2, lane D (desk and schedule rules), 2026-12-12

Plan and number ranges: `.10x/decisions/engineering-manager/park-redesign-2.md`. State per rule:
`docs/design/park-redesign-2.md`, lane D. Amendments PA-18 and PA-19; decisions DEC-120 to DEC-123.

## Grouping

- **PA-18** is slot holds alone (SPK-SCHED-011, switch `slot_holds`, DEC-120): a scheduling rule
  with its own physical guarantee.
- **PA-19** is "the desk follows up waiting and expected families", in three parts that can be
  accepted separately, each with its own switch and decision: more time on a waitlist offer and the
  pause of automatic offers (SPK-REG-013, `waitlist_offer_rules`, DEC-121), the contact log
  (SPK-SUPPORT-004, `contact_log`, DEC-122), "not coming" (SPK-ENTRY-009, `expected_absence`,
  DEC-123).
- The SPK identifiers are the next free ones per prefix on this branch. Another lane may have
  taken the same number; the merge renumbers if so.

## What was built, and the choices made

1. **Slot holds** (scheduling; migration 0310).
   - A hold takes `reservation_units` rows under the existing exclusion constraint, so the
     guarantee is the one reservations have and nothing new can drift from it. The alternative, a
     separate table checked in the service, would have been an application check only.
   - Expiry is the server's clock and policy. A lapsed hold stops holding at that instant (reads
     ignore it, the next writer clears its rows); the job only records the fact.
   - A booking consumes its hold inside the booking's unit of work (`SlotHoldsService.consume`,
     called by enrollment). A failed booking leaves the hold.
   - A per-person limit (3 live holds) bounds what one account can block.
   - Not built: extending a hold onto conflict units added to its space later; holds in the
     sibling-subdivision arrangement checks; a command for a facility's hold settings.
2. **Waitlist offer rules** (enrollment; migration 0532).
   - The brief assumed offers were manual today. They are not: SPK-REG-008 already offers a freed
     place by itself. The setting therefore defaults to on (no row and switch off both mean
     today's behaviour) and what is new is the pause. This is stated in PA-19 and DEC-121.
   - Extending moves the offer's capacity holds to the new expiry in the same unit of work
     (`CapacityService.reassignHold`). Limits are policy: steps 12 h or 24 h, twice, 48 h in all.
   - One organization-wide setting. Per offering or program is an open value of DEC-121.
   - Turning the capability off while paused resumes the queues, so a place never waits behind a
     switch nobody can see.
3. **Contact log** (support; migration 1181, append-only).
   - Hosted in support because the household timeline is its read. It authorizes with its own
     action and then asks identity whether the caller may read that person.
   - No free text: channel, outcome and subject are fixed lists. A wrong entry is retracted by a
     new row with a reason.
4. **"Not coming"** (entry; migration 0881, append-only).
   - A note, not attendance: it never writes an attendance observation, so no-show and absence
     rules are unchanged, and a child who arrives is checked in as usual.
   - Reason and "who told the desk" are codes. The command's free-text `reason` is not accepted.
   - The attendance read carries names only, for staff and the assigned coach; a customer gets
     null. The reason is read only by the desk roles.
   - The service does not check that the person is expected at the activity (entry does not own
     enrollment). The desk offers it only for expected people. A server check is a follow-up.
5. **Drag on Today's field board** (staff only; no API change).
   - The day timeline's drag engine moved out of `ResourceTimeline` into `useBlockDrag`, and the
     move glue into `useMoveControl`. Both surfaces use them, so there is one set of rules.
   - Move only. The board's blocks are a 14 px strip; edges for resizing would not be usable.
   - Keyboard: the session drawer's Move opens `DirectChange`, the form the timeline's rail uses.
6. **Space id on the family calendar** (enrollment contract and service; parent app).
   - `spaceResourceId` follows the same source as the label (the session's own place first) and is
     null unless that place names exactly one space. The parent app matches by id, then by label.
7. **Demo** (`apps/api/src/dev/demo/desk-rules.ts`, last stage): a hold, a logged call about the
   offer in flight, one child noted not coming. The hold lives 15 minutes from seeding because no
   command changes a facility's hold length; it then lapses, as a real one does.

## Not done

- **Refund "Over $200 needs a manager" from the policy register.** Left as the proposed constant
  in the staff client. No approved refund or approval policy exists (DEC-009), and the threshold
  belongs on the refund command in finance, which another lane is changing. A client-only read of
  a policy would look enforced and not be. The family-credit bonus stays proposed and unapplied
  for the same reason: no policy decides one.

## Record authority

Every new write route is classified: slot holds `future_schedule`; extend `program`; waitlist
settings, contact log and expected absences are exempt with a written reason (not a §5.3 record
category).

## Shared files touched outside the lane's modules and screens

`packages/contracts/src/capabilities.ts`, `packages/api-client/src/capabilities.ts`, core migration
0024, the two regenerated registration files, `docs/api/openapi.json`,
`packages/api-client/src/generated/paths.ts`, `docs/package-a/permission-matrix.generated.md`,
`docs/architecture/overview.md` (handler and job inventory), `apps/api/src/dev/seed-demo.ts` and
its spec, `apps/mobile/src/features/registration/testing/fixtures.ts` (two new offer fields),
`apps/staff/src/screens/finance/refund-requests/RefundRequestScreen.tsx` (reads the waitlist
setting), the mobile wayfinding helper and two of its callers.

## Dependencies added

None.
