# Park redesign 2: what is built from the design handoff

Status legend (§6.7): **Verified** = implemented and asserted by tests in this repository (the test
is named). **Proposed** = built behind a capability switch or as an engineering proposal awaiting
the operator's decision. **Pending decision** = not built because an answer is missing; the owner
is named. **Not started** = designed, not yet built. A browser render is not native or facility
acceptance (§6.2, §6.3); nothing here was run on a phone or a facility tablet.

Design: `docs/design/redesign-handoff/` (the owner's handoff of 2026-12-12). Decision record:
ADR-009. Plan and lanes: `.10x/decisions/engineering-manager/park-redesign-2.md`. Screen ids are the
handoff's (M = parent app board, S = staff board).

## Parent app (`apps/mobile`)

| Id   | Screen                                                     | Phase | State                                                 | Where, and what it reads | Tests |
| ---- | ---------------------------------------------------------- | ----- | ----------------------------------------------------- | ------------------------ | ----- |
| M 1a | Home today on main (recreated, full scroll)                | none  | Out of scope (comparison or variant, per the handoff) |                          |       |
| M 1b | Home · "Today first" (recommended)                         | 1     | **Not started**                                       |                          |       |
| M 1c | Home · "One card per child" variant                        | none  | Out of scope (comparison or variant, per the handoff) |                          |       |
| M 1d | Explore · shop for one child                               | 2     | **Not started**                                       |                          |       |
| M 1e | Register 1/3 · Who (sheet over the offering)               | 2     | **Not started**                                       |                          |       |
| M 1f | Register 3/3 · Review and pay on one screen                | 2     | **Not started**                                       |                          |       |
| M 1g | Register · Confirmation that sets up the season            | 2     | **Not started**                                       |                          |       |
| M 1h | Calendar · color per child, clashes called out             | 3     | **Not started**                                       |                          |       |
| M 1i | Teams · Game day                                           | 3     | **Not started**                                       |                          |       |
| M 1j | Facility pass · switch who's checking in                   | 1     | **Not started**                                       |                          |       |
| M 2a | Register 2/3 · Options (camp weeks, live total)            | 2     | **Not started**                                       |                          |       |
| M 2b | Pay from Home · sheet, no page change                      | 1     | **Not started**                                       |                          |       |
| M 2c | Sign a form · sheet, signed for a child                    | 1     | **Not started**                                       |                          |       |
| M 2d | Inbox · sorted by what to do                               | 3     | **Not started**                                       |                          |       |
| M 2e | Waitlist offer · decide before the clock runs out          | 2     | **Not started**                                       |                          |       |
| M 2f | You · one family hub                                       | 3     | **Not started**                                       |                          |       |
| M 3a | Home · right after tapping Going and paying                | 1     | **Not started**                                       |                          |       |
| M 3b | Pay sheet · card declined (from 2b › Pay)                  | 1     | **Not started**                                       |                          |       |
| M 3c | Join a team · confirm sheet (from To do › Join)            | 1     | **Not started**                                       |                          |       |
| M 3d | Activity detail (from Explore card 1d)                     | 2     | **Not started**                                       |                          |       |
| M 3e | Child profile (from You 2f › Maya)                         | 3     | **Not started**                                       |                          |       |
| M 3f | Home · offline at the field                                | 1     | **Not started**                                       |                          |       |
| M 3g | Game cancelled · lightning hold → push → Home              | 1     | **Not started**                                       |                          |       |
| M 3h | Add a child (from You › Add)                               | 3     | **Not started**                                       |                          |       |
| M 4a | Payments & receipts (from You › Payments)                  | 3     | **Not started**                                       |                          |       |
| M 4b | Receipt · with refund request (tap a payment)              | 3     | **Not started**                                       |                          |       |
| M 4c | Notification settings (You › Notifications)                | 3     | **Not started**                                       |                          |       |
| M 4d | Message the coach (from "Message coach" in 3g or Game day) | 3     | **Not started**                                       |                          |       |
| M 4e | Register · last place went during payment (from Pay in 1f) | 2     | **Not started**                                       |                          |       |
| M 5a | Welcome and sign in (first launch)                         | 3     | **Not started**                                       |                          |       |
| M 5b | Enter the code, then "is this your family?"                | 3     | **Not started**                                       |                          |       |
| M 5c | Care notes editor (from the child profile 3e)              | 3     | **Not started**                                       |                          |       |
| M 5d | Home in Legends mode (You › Legends mode)                  | 3     | **Not started**                                       |                          |       |

## Staff app (`apps/staff`)

| Id    | Screen                                                                          | Phase | State           | Where, and what it reads | Tests |
| ----- | ------------------------------------------------------------------------------- | ----- | --------------- | ------------------------ | ----- |
| S 1a  | Today · desktop 1440 · readiness strip, a full-day board, issues you can act on | 4     | **Not started** |                          |       |
| S 1b  | Schedule timeline · front-desk tablet 1180 (rail sidebar)                       | 6     | **Not started** |                          |       |
| S 1c  | Registrations · triage queue with keyboard and bulk actions                     | 6     | **Not started** |                          |       |
| S 1d  | Today · phone on the field (issues first)                                       | 4     | **Not started** |                          |       |
| S 2a  | Arrival desk · tablet 1180 · scan a family, check in everyone at once           | 5     | **Not started** |                          |       |
| S 2b  | Schedule · week by use, with "Find a free slot" open                            | 6     | **Not started** |                          |       |
| S 2c  | Registrations · Waitlist offers tab                                             | 6     | **Not started** |                          |       |
| S 2d  | Coach workspace · take attendance by tapping                                    | 7     | **Not started** |                          |       |
| S 3a  | Today · session drawer (click a next-hour card in 1a)                           | 4     | **Not started** |                          |       |
| S 3b  | Cancel for weather · confirm and preview the message (from Cancel game)         | 6     | **Not started** |                          |       |
| S 3c  | Arrival · tablet handed to the parent (from "Dana signs on this tablet" in 2a)  | 5     | **Not started** |                          |       |
| S 3d  | Arrival · checked in, Wi-Fi dropped (after Check in)                            | 5     | **Not started** |                          |       |
| S 3e  | Schedule · dragging a booking, clash and the toast after (from 1b)              | 6     | **Not started** |                          |       |
| S 3f  | Registrations · decline with a reason (D key or Decline in 1c)                  | 6     | **Not started** |                          |       |
| S 3g  | Coach · release a child at pickup (from "Pickup at 10:00" in 2d)                | 7     | **Not started** |                          |       |
| S 3h  | Shared desk tablet · locked after 10 min idle                                   | 4     | **Not started** |                          |       |
| S 4a  | Front desk sale · tablet (rail › Sell, or "Take payment" on a household)        | 5     | **Not started** |                          |       |
| S 4b  | Approve a refund request (from the family's "Cancel a week")                    | 5     | **Not started** |                          |       |
| S 4c  | Household record (rail › People, or click any name)                             | 5     | **Not started** |                          |       |
| S 4d  | Coach · report an injury (Issues tab in the coach workspace)                    | 7     | **Not started** |                          |       |
| S 4e  | Manager · this week at a glance (rail › Reports)                                | 7     | **Not started** |                          |       |
| S 5a  | New booking from a held slot (Hold in 2b)                                       | 6     | **Not started** |                          |       |
| S 5b  | Staff shifts · week, with a swap request (rail › Team)                          | 7     | **Not started** |                          |       |
| S 5c  | Coach · skills assessment (Assess tab)                                          | 7     | **Not started** |                          |       |
| S 8.1 | Coach: my week (specified in words, `BUILD_PLAN.md` phase 8)                    | 8     | **Not started** |                          |       |
| S 8.2 | Coach: lineup (specified in words, `BUILD_PLAN.md` phase 8)                     | 8     | **Not started** |                          |       |
| S 8.3 | Coach: live game day (specified in words, `BUILD_PLAN.md` phase 8)              | 8     | **Not started** |                          |       |
| S 8.4 | Coach: team messages (specified in words, `BUILD_PLAN.md` phase 8)              | 8     | **Not started** |                          |       |
| S 8.5 | Referee home (specified in words, `BUILD_PLAN.md` phase 8)                      | 8     | **Not started** |                          |       |
| S 8.6 | Referee match report (specified in words, `BUILD_PLAN.md` phase 8)              | 8     | **Not started** |                          |       |
| S 8.7 | Field crew: fields (specified in words, `BUILD_PLAN.md` phase 8)                | 8     | **Not started** |                          |       |
| S 8.8 | Maintenance tasks board (specified in words, `BUILD_PLAN.md` phase 8)           | 8     | **Not started** |                          |       |

## Foundations (phase 0)

| Part | App | State | Where | Tests |
| ---- | --- | ----- | ----- | ----- |

## Backend added for the redesign

| What | Module, routes, migration | Switch and decision record | State | Tests |
| ---- | ------------------------- | -------------------------- | ----- | ----- |

## Open decisions of the handoff

| Question                                               | Owner                                                               | What is built meanwhile                                                              |
| ------------------------------------------------------ | ------------------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| "Maybe" as an attendance answer (DEC-064)              | Product and operations                                              | See the specification's defaults (`.10x/specs/2026-12-12-park-redesign-2-design.md`) |
| Instalment plans on fees                               | Operator (DEC-019 and the `installments` capability)                | same                                                                                 |
| Apple and Google Wallet passes (DEC-023)               | Technical lead/account owners                                       | Hidden                                                                               |
| Offering a waitlist place to the next family by itself | Operator                                                            | same                                                                                 |
| Slot holds and prices on the staff side                | Operator                                                            | same                                                                                 |
| Players needed per game                                | League operations                                                   | same                                                                                 |
| One icon set for both apps                             | Product owner                                                       | Each app keeps its set                                                               |
| A messaging API (threads, text-message fallback)       | Operator/privacy owner (DEC-012, DEC-062), technical lead (DEC-020) | same                                                                                 |
