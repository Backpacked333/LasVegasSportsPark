# Park redesign, second pass: what the first pass left proposed, and its state

Status legend (§6.7): **Verified** = implemented and asserted by tests in this repository (the test
is named). **Proposed** = built behind a capability switch, awaiting the operator's decision (the
decision record is named). **Pending decision** = not built because an answer is missing; the owner
is named. **Not started** = planned here, not yet built. A browser render is not native or facility
acceptance (§6.2, §6.3); nothing here was run on a phone or a facility tablet.

Design: `docs/design/redesign-handoff/` (the owner's handoff; received again on 2026-12-12 with the
request to implement it with the backend it needs). The first pass built every screen of the
handoff's phases 0 to 8 on the existing API; its state per screen is in `apps/mobile/README.md`
("Parent-app redesign" sections) and `apps/staff/README.md` ("Redesign handoff", "Front desk",
"Schedule and registrations", "Coach, manager and team", "Phase 8"). This document tracks the
second pass (ADR-009): the rules the first pass could only draw as "proposed". Plan and number
ranges: `.10x/decisions/engineering-manager/park-redesign-2.md`. Screen ids are the handoff's
(M = parent app board, S = staff board).

## Lane A: messaging

| Rule                                                        | Screens     | State                                                                                                                                                                                                                                                                                                                  | Module, routes, switch, decision record                                                                                                                                                                                                                                                           | Tests                                                                                                                                                                                                                                                    |
| ----------------------------------------------------------- | ----------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A parent and a coach write about an event, through the park | M 4d        | **Proposed** (built, **Verified** by the tests named; the product rule awaits DEC-108, DEC-109, DEC-110). A team's coach only: the coach of a class or camp (a workforce assignment) is **not built**. A coach's list of conversations is in the staff workspace; in the parent app a coach opens one from its notice. | communications; `GET /v1/message-contexts`, `GET /v1/me/message-threads`, `POST /v1/message-threads`, `GET/POST /v1/message-threads/{id}/messages`, `POST .../read`, `POST .../messages/{messageId}/withdraw`, `POST /v1/message-thread-reviews`; switch `coach_messaging`; PA-12 (SPK-COMMS-010) | `apps/api/src/modules/communications/__tests__/message-threads.spec.ts`, `message-threads-schema.spec.ts`; `apps/mobile/src/screens/messages/__tests__/MessageCoachScreen.test.tsx`; `apps/staff/src/screens/crew/__tests__/TeamMessagesScreen.test.tsx` |
| A team thread, private replies to the coach, read counts    | M 1i, S 8.4 | **Proposed** (built, **Verified** by the tests named; awaits DEC-108). The coach posts to everyone, a post can carry a game answered "Going" in place, a parent's answer is private and marked "to you only", posts show "Read by 7 of 9". Polls: **not built**.                                                       | communications; the same routes (a team thread is `kind: team`; a private answer is a message in the family's conversation with `replyToMessageId`); switch `coach_messaging`; PA-12                                                                                                              | `message-threads.spec.ts`; `apps/mobile/src/screens/messages/__tests__/TeamChatScreen.test.tsx`; `apps/mobile/src/screens/activity/__tests__/GameDay.test.tsx`; `TeamMessagesScreen.test.tsx`                                                            |
| Text-message fallback ("Text them")                         | S 8.4       | **Pending decision** DEC-020, DEC-062 (technical lead; operator/privacy owner). The button stays disabled with its pending tag.                                                                                                                                                                                        | none                                                                                                                                                                                                                                                                                              | `TeamMessagesScreen.test.tsx` ("Text them" stays a pending decision)                                                                                                                                                                                     |

## Lane B: game answers and game day

| Rule                                            | Screens      | State           | Module, routes, switch, decision record | Tests |
| ----------------------------------------------- | ------------ | --------------- | --------------------------------------- | ----- |
| "Maybe" as an answer (DEC-064)                  | M 1b, 1i, 1h | **Not started** |                                         |       |
| Players needed per game and "Enough to play"    | M 1i         | **Not started** |                                         |       |
| The coach on an activity page                   | M 3d         | **Not started** |                                         |       |
| Gates for directions; walk times between spaces | M 1b, 1h, 1i | **Not started** |                                         |       |
| Add the sessions to the device calendar         | M 1g         | **Not started** |                                         |       |

## Lane C: money at the point of paying

| Rule                                              | Screens            | State           | Module, routes, switch, decision record | Tests |
| ------------------------------------------------- | ------------------ | --------------- | --------------------------------------- | ----- |
| Saved payment methods behind the payments port    | M 2b, 3b; S 4a, 5a | **Not started** |                                         |       |
| Instalments chosen by the customer; manage a plan | M 2b, 4a           | **Not started** |                                         |       |
| A pay link for a phone booking                    | S 5a               | **Not started** |                                         |       |
| A receipt and the yearly summary as documents     | M 4a, 4b           | **Not started** |                                         |       |

## Lane D: desk and schedule rules

| Rule                                  | Screens  | State           | Module, routes, switch, decision record | Tests |
| ------------------------------------- | -------- | --------------- | --------------------------------------- | ----- |
| Slot holds kept by the server         | S 2b, 5a | **Not started** |                                         |       |
| Extend a waitlist offer               | S 2c     | **Not started** |                                         |       |
| Offer the next family by itself       | S 2c, 4b | **Not started** |                                         |       |
| Contact log ("Called 8:52")           | S 2c     | **Not started** |                                         |       |
| "Not coming" recorded by the desk     | S 2a     | **Not started** |                                         |       |
| Drag a booking on Today's field board | S 1a     | **Not started** |                                         |       |

## Lane E: people and account

| Rule                                                 | Screens                                 | State           | Module, routes, switch, decision record | Tests |
| ---------------------------------------------------- | --------------------------------------- | --------------- | --------------------------------------- | ----- |
| Profile photos                                       | M 3e, 3h and every avatar; S 2d, 3g, 2a | **Not started** |                                         |       |
| A child's colour chosen by the family                | M 3e, 3h                                | **Not started** |                                         |       |
| Notification categories, per-child mute, quiet hours | M 4c                                    | **Not started** |                                         |       |
| Which care notes flag at check-in                    | M 5c                                    | **Not started** |                                         |       |
| The scannable code on the pass; screen brightness    | M 1j                                    | **Not started** |                                         |       |
| Each tab keeps its own stack and scroll position     | Parent shell                            | **Not started** |                                         |       |

## Lane F: fidelity against the boards

| App        | State           | What was compared, and what was changed |
| ---------- | --------------- | --------------------------------------- |
| Parent app | **Not started** |                                         |
| Staff app  | **Not started** |                                         |

## Left as the first pass decided

| Item                                                           | Why                                                                                                            |
| -------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| Apple and Google Wallet passes                                 | A vendor question (DEC-023); the handoff says hidden until decided                                             |
| One-time sign-in codes outside demo builds (M 5a, 5b)          | Identity provider not chosen (DEC-018)                                                                         |
| Assigning an official without their acceptance (S 1a "Assign") | §4.8: only the assignee accepts; "Assign" sends the offer                                                      |
| The desk tablet PIN kept on the device (S 3h)                  | The first pass's security reasoning (`apps/staff/README.md`); whether tablets must lock is a facility question |
| The weather cancellation's Undo as a delayed send (S 3b)       | Games cannot be un-cancelled; the owner picks between Undo and "told within a minute"                          |
| Voice notes on an injury report (S 4d)                         | Needs audio storage, a hosting question (DEC-021)                                                              |
| One icon set for both apps                                     | **Pending decision** (product owner)                                                                           |
