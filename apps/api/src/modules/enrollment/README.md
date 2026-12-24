# enrollment module

**Owns:** applications, enrollments, household baskets and basket lines, placement requests,
session bookings, capacity pools, holds, allocations, waitlist entries and offers, makeup
entitlements and their redemption history, trial participations; and, behind their capability
switches (§3.16, §6.5 Package G), package entitlements and redemptions, membership suspensions and
benefit uses, rental and party bookings, assessment templates, assessments and progression
recommendations (the last three: owner **Proposed**, §4.4 names no entity)

**Specification:** §3.3 (SPK-REG-001..010), §3.6 (SPK-PLACE-001..005), §3.13 (SPK-YOUTH-001..004,
SPK-YOUTH-007), §4.4 Participation (Application, Enrollment, PlacementRequest, SessionBooking) and
Capacity (CapacityPool, Hold, Allocation, WaitlistEntry, WaitlistOffer), §4.5, §4.6 Application /
Enrollment / Placement / Hold / SessionBooking machines, §4.7 invariants 2, 3, 7, §4.8
(`POST /v1/enrollments/{id}/transfer`, `POST /v1/waitlist-offers/{id}/accept`), SPK-AT-001, 004,
005, 006, 015 (precondition), 019, 020; stage 3: §3.16 (SPK-COND-001 to SPK-COND-003),
SPK-YOUTH-005, SPK-YOUTH-006, SPK-UX-001, SPK-UX-004, SPK-SCHED-008, SPK-COMMS-002, SPK-IAM-007

**Migration range:** `packages/db/migrations/0500_enrollment_*.sql` … `0599` (this module uses
`0500` to `0519`; `0503` came from the review stage, `0510` to `0515` from the stage-5 review,
`0516` to `0519` from the stage-6 review)

**Depends on:** identity (`PERSON_DIRECTORY_PORT` for participants, `RelationshipAuthority` for the
family calendar's current grants), catalog (`OFFERING_LOOKUP_PORT`, `POLICY_PORT`, `PRICING_PORT`,
`SessionsService`), competition (`TEAM_ENTRY_QUERY_PORT`, `ELIGIBILITY_PORT`, `ROSTER_PORT`, and
`RosterService.changeRoster` for placement roster additions), scheduling (`EVENT_SCHEDULING_PORT`,
`AVAILABILITY_PORT`, `ResourcesService` names, local-time helpers), workforce
(`WORKFORCE_STAFFING_PORT`, `ASSIGNMENT_COVERAGE_PORT`), facilities (`ASSET_DIRECTORY_PORT`,
`OPERATING_STATUS_PORT.activeRestrictions` for booking equipment),
communications (`NotificationsService.composeAndQueueIn`, IF-22) and the kernel (capability
switches, periodic jobs, module settings, facility directory, operational exceptions). It never
writes another module's tables (§4.2).

**Status: implemented** — verified by `apps/api/src/modules/enrollment/__tests__` (PGlite and
`TEST_DATABASE_URL` PostgreSQL) and the unit specs next to the code
(`eligibility/registration-eligibility.spec.ts`, `enrollment.policy.spec.ts`,
`enrollment.shared.spec.ts`, `services/family-calendar.service.spec.ts`). Statements below are
verified unless marked proposed or pending.

## Tables (migration `0500_enrollment_core.sql`)

| Table                  | Purpose                                                                                                                                                                                                                                                                      |
| ---------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `capacity_pools`       | Scope `offering/session/division/team_entry/camp_group/rental`, unit (catalog capacity units), `constraint_kind` `commercial/staffing/space`, `capacity`, `committed`, `held`; staffing pools keep `participants_per_staff` and `staff_count`; one per scope+unit+constraint |
| `holds`                | Pool, quantity, owner (`basket/waitlist_offer/session_booking/placement/staff`), server-owned `expires_at`, exactly one terminal fact (`committed_at`/`released_at`/`expired_at`)                                                                                            |
| `allocations`          | Committed capacity per enrollment, session booking or placement; from at most one hold; `active/released` (released rows stay as history)                                                                                                                                    |
| `applications`         | Intent (the eight SPK-REG-001 intents), participant, submitter snapshot, payer, ApplicationMachine status, `eligibility_result` (policy version, reference date, reasons, alternatives), `override` (actor, reason, original reasons), `requires_approval`                   |
| `baskets`              | Owner (adult), payer, creator snapshot, `assisted_by_person_id` (staff actor), `fulfillment_mode` `all_or_nothing/partial` (+ explicit acceptance), status, hold expiry, currency, finance `order_ref`, last operation                                                       |
| `basket_lines`         | Participant, offering, session, team entry, intent, quantity, application, trial link, entitlement, equivalence key, eligibility, price snapshot (catalog `PricingPort`), policy references, approval flag, enrollment and outcome                                           |
| `desk_reservations`    | 0534: a held basket to be paid at the front desk: facility, six-character code, `pay_by`, who reserved it, `waiting/paid/released/expired` with who ended it                                                                                                                 |
| `enrollments`          | EnrollmentMachine status with its facts, equivalence key, payer, registrant snapshot and staff actor, source application, basket line, placement, trial, `order_ref`, price snapshot, policies, cancellation policy/consequence, transfer links both ways                    |
| `placement_requests`   | SPK-PLACE-001 information (availability, preferred competition/division, declared level, positions, requested teammates), PlacementMachine status, proposal/assignment facts and reasons, roster membership reference, operation                                             |
| `session_bookings`     | Kind `pickup/trial/makeup/session`, SessionBookingMachine status, pool and primary hold, makeup entitlement, session instants (copied), booker snapshot, staff actor, payer, price, policies, eligibility, expiry, who canceled it (`cancel_cause`, 0519)                    |
| `waitlist_entries`     | Offering (and session for session waitlists), primary pool, participant, intent, priority basis and rank, `joined_at` (fact) and `queued_at` (order), preferences, status `waiting/offered/accepted/expired/withdrawn/removed`, offer count                                  |
| `waitlist_offers`      | Entry, pool, primary hold, expiry, status `offered/accepted/expired/declined`, accepted basket/enrollment/session booking                                                                                                                                                    |
| `makeup_entitlements`  | Participant, origin (enrollment, session, kind, reference), eligible replacement offerings/programs, expiry, `redemption_limit`, `redeemed_count`, status `active/exhausted/expired/revoked`; no money columns (SPK-YOUTH-004)                                               |
| `makeup_redemptions`   | Append-only history (`forbid_mutation`): `redeem` and `reversal` rows; one per booking and kind; a reversal names what it reverses                                                                                                                                           |
| `trial_participations` | Trial offering/session/booking, status `scheduled/attended/no_show/canceled/converted`, follow-up consent, follow-up basket, converted enrollment                                                                                                                            |

Every table carries `organization_id`; references use composite `(organization_id, …)` keys,
including references into identity, catalog and competition tables; editable records carry
`revision` and `touch_updated_at`.

### Database guarantees (tests in `__tests__/enrollment-schema.spec.ts`)

- **§4.7 invariant 2 / SPK-AT-004:** `enrollments_equivalent_active_idx` — partial unique
  `(organization, participant, equivalence_key)` over `pending/confirmed`; the key comes from the
  catalog entitlement definition (`equivalenceKey`). Also one open application per participant and
  offering (`applications_open_idx`), one live booking per session, one live waitlist entry per
  pool, one live placement request per season, one scheduled trial per trial offering.
- **§4.7 invariant 3 / SPK-AT-005:** `check (committed + held <= capacity)` and non-negative
  counters; every acquisition is `UPDATE … WHERE committed + held + n <= capacity` under the row
  lock, pools acquired in id order. Fifty concurrent holds on the final place leave exactly one.
- **SPK-REG-006:** `holds_one_terminal_outcome` (status and fact agree) plus trigger `holds_guard`
  (a terminal hold never changes; pool and quantity are fixed).
- **SPK-REG-008:** trigger `waitlist_offers_guard` (an offer is consumed once) and one open offer
  per entry.
- **§4.6:** triggers `enrollments_transition_guard`, `applications_transition_guard`,
  `placement_requests_transition_guard` and `session_bookings_transition_guard` refuse every
  transition their machines do not allow (`holds_guard` does the same for holds); state checks list
  exactly the machine states (no "waitlisted" enrollment, §4.5).
- **§4.7 invariant 7 / SPK-AT-020:** trigger `makeup_redemptions_apply` locks the entitlement,
  refuses an inactive/expired/foreign redemption and a reversal that does not correct a redemption
  of the same entitlement and booking, and moves the counter; `check (redeemed_count <=
redemption_limit)` is the final guarantee.
- **SPK-YOUTH-004, one makeup per missed session:** issuing a makeup for a session the person already
  holds a makeup for is refused (409 `DUPLICATE_ENTITLEMENT`, `details.code = makeup_already_given`), so
  "a makeup for everyone" can be pressed again after a partial failure. An advisory lock on person and
  session decides two concurrent issues; a revoked makeup may be given again. The unique index
  `makeup_entitlements_one_per_session_idx` (0535) refuses a second one from any writer. Makeups
  that already repeated another when 0535 ran are kept, marked `duplicate_of_makeup_id` and still
  redeemable; staff may revoke them, and while one stands no other is accepted for that session,
  also when the first was revoked. To list them:
  `select id, participant_person_id, duplicate_of_makeup_id from makeup_entitlements where duplicate_of_makeup_id is not null and status = 'active'`.
  **Verified**, `__tests__/youth.spec.ts`, `__tests__/enrollment-schema.spec.ts`.
- **SPK-YOUTH-004 / R3-TRACE-B-02:** `makeup_entitlements_origin_referenced` (0520) refuses a
  `session_canceled` or `absence` makeup without its originating session and a `policy_event` one
  without a non-blank reference (`manual` may name neither); the issue command answers 400 for the
  same cases (contract and service), for an unknown session, for a session that is not one of
  the originating enrollment's offering (read through catalog's sessions service), and, with no
  originating enrollment, for a session the participant did not take part in (no confirmed
  enrollment in its offering, no session booking or trial for it). Rows written
  before 0520 were not given an invented origin: a reference-less policy event is marked "not
  recorded", a session-less canceled-session or absence makeup became `manual` with what it claimed
  kept in its reference. **Verified**, `__tests__/enrollment-schema.spec.ts`,
  `__tests__/youth.spec.ts` "SPK-YOUTH-004 / R3-TRACE-B-02 …".

## Endpoints (`/v1`, contracts in `packages/contracts/src/api/enrollment.ts`)

| Method   | Path                                                                                                      | Who (action)                                                                                                                                                                                                           |
| -------- | --------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| POST/GET | `/applications`, `/applications/{id}`                                                                     | adult self or a holder of `register` (`enrollment.apply`); staff assisting; reads: `view` holders, staff readers                                                                                                       |
| POST     | `/applications/{id}/override-eligibility`                                                                 | program/league manager, GM, sysadmin (`enrollment.override_eligibility`) with reason; audited                                                                                                                          |
| POST     | `/applications/{id}/accept`, `/decline`, `/withdraw`                                                      | review: program administration (`enrollment.review_application`); withdraw: participant authority or staff                                                                                                             |
| POST/GET | `/baskets`, `/baskets/{id}`, `/baskets/{id}/lines`, `/lines/{lineId}/remove`                              | the household adult (self) or desk staff (`enrollment.manage_basket`)                                                                                                                                                  |
| POST     | `/baskets/{id}/hold`, `/release`, `/complete`                                                             | same, re-checked per line; `release` refuses 409 `CHECKOUT_IN_PROGRESS` in a checkout; `complete` if nothing owed                                                                                                      |
| GET/POST | `/baskets/{id}/desk-reservation`, `/baskets/{id}/reserve-for-desk`                                        | whoever may read / manage the basket: whether, where and until when it can be paid at the front desk; reserving it                                                                                                     |
| GET      | `/desk-reservations`                                                                                      | front desk, program administration and finance operators at their facilities (`enrollment.read_desk_reservations`): families waiting to pay, by name or code                                                           |
| GET      | `/enrollments`, `/enrollments/{id}`, `/enrollments/{id}/cancellation-preview`                             | `view` holders (payer and registrant redacted for other adults, SPK-AT-004), staff readers                                                                                                                             |
| POST     | `/enrollments/{id}/cancel`, `/transfer` (`commit=false` preview), `/complete`                             | participant authority or desk staff; a transfer target requiring approval and complete: program administration                                                                                                         |
| POST/GET | `/waitlist-entries`, `/waitlist-entries/{id}`, `/withdraw`, `/remove`                                     | participant authority (`enrollment.join_waitlist`); listing an offering's queue: `enrollment.read_waitlist` staff (front desk included) at the offering's facility; `remove` (reason required): program administration |
| GET/POST | `/waitlist-offers/{id}`, `/accept`, `/decline`                                                            | participant authority                                                                                                                                                                                                  |
| POST/GET | `/placement-requests`, `/{id}`, `/{id}/candidates`, `/propose`, `/reject-proposal`, `/assign`, `/release` | request: participant authority; everything else league administration (`enrollment.manage_placement`)                                                                                                                  |
| POST/GET | `/session-bookings`, `/{id}`, `/confirm`, `/cancel`                                                       | pickup seats: participant authority (`enrollment.book_session`); session lists: staff                                                                                                                                  |
| POST/GET | `/makeup-entitlements`, `/{id}`, `/{id}/redeem`, `/{id}/revoke`                                           | issue/revoke: program administration and front desk; redeem: participant authority                                                                                                                                     |
| POST/GET | `/trial-participations`, `/{id}`, `/outcome`, `/convert`                                                  | participant authority; attendance outcomes: staff                                                                                                                                                                      |
| POST/GET | `/capacity-pools`, `/capacity-pools/{id}/adjust`, `/offerings/{id}/capacity-pools/sync`                   | program administration (`enrollment.manage_capacity`); staffing changes need a reason                                                                                                                                  |
| GET      | `/me/family-calendar?from&to`                                                                             | the acting adult: self plus every person they hold `view` over (`enrollment.read_family_calendar`)                                                                                                                     |

Every consequential POST is `@Idempotent()` and zod-validated; every write runs in
`UnitOfWork.run` with an audit record and outbox follow-ups. Customer-private records answer
`NOT_FOUND` to anyone without authority (§4.10); organization scope comes from the token. A
staff-only command (override, review, placement, waitlist removal, makeup revocation) answers
`NOT_FOUND` to anyone who may not read the record (another household, or a staff member whose roles
and own relationships do not reach it, a reader scoped to another facility included: the read is
decided at the record's facility, as its GET decides it) and `ACCESS_DENIED` to whoever may read it
(their own child's record, or a staff reader without the command's role). Adding a basket line needs `register` over both
the basket's household adult and the participant, so authority over a shared child never opens
another household's basket. A command that names a person by id (the participant of an
application, waitlist entry, trial, session booking, placement request or basket line, a booking's
`bookerPersonId`, a basket or accepted offer's `ownerPersonId`) answers an unknown id and another
household's person alike, `NOT_FOUND` "The requested person was not found.", to anyone who may not
read that person (`identity.read_person`); whoever may read them but lacks the command's authority
(a guardian holding `view` but not `register`, a staff reader without the role) gets
`PARTICIPANT_AUTHORITY_REQUIRED`, and an owner's kind (adult or child) is checked only after
authority (`requireOverNamedPersons`, R4-PRIVACY-03, §4.10, **Verified** `participant-privacy.spec.ts`
"§4.10 (R4-PRIVACY-03): …"). Requested teammates of a placement request are recorded by id
without saying whether the id names a person (SPK-PLACE-005).

## Ports (`enrollment.ports.ts`, provided by `EnrollmentModule`)

- `ENROLLMENT_PORT` (`EnrollmentPort`, finance and entry): `participationsOf` (per-child active
  enrollments and session bookings), `getEnrollment`, `holdsForBasket`, `commitHolds(trx, org,
holdIds)` (locks in id order; CAPACITY_UNAVAILABLE and nothing written when any hold is not
  active or has passed its server-owned expiry; each allocation names the line's enrollment, the
  booking or the placement), `confirmEnrollment(trx, …)` after payment facts (commits its holds,
  or re-acquires a free place after expiry while nobody waits; never displaces an offer —
  SPK-AT-006), `failConfirmation` (pending enrollments only), `confirmSessionBooking` (same rules
  for session seats).
- `CAPACITY_PORT` (`CapacityPort`): `poolsForOffering`, `getPool`, `acquireHolds`, `releaseHold`.
- `BASKET_PORT` (`BasketPort`, the finance checkout coordinator, §4.11): `getBasket` (lines with
  price snapshots and policy references), `assertPaymentPermitted` (RESOURCE_CONFLICT
  `APPROVAL_PENDING` while a pending or held line awaits review, SPK-REG-007; `BASKET_INCOMPLETE`
  when a line of an all-or-nothing basket failed or was released after the hold, SPK-REG-004 /
  DEC-026; `NOTHING_HELD` when no line is left), `startCheckout`, `finishCheckout` (the only way a
  `checking_out` basket ends).
- `WAITLIST_PORT` (`WaitlistPort`): `getOffer`, `entriesForPool`, `offerFromPool`.
- `FINANCE_POLICY_PORT` (`FinancePolicyPort` interface): finance registers `FINANCE_POLICY_IMPL`
  (`transferConsequence`, `cancellationConsequence`); until then the consequence is `none`
  (resolved lazily through the kernel's `lazyPort`).
- `MEMBERSHIP_PRICING_PORT` (`MembershipPricingPort`, finance): `memberStanding(organizationId,
participantPersonId, entitlementDefinitionId, at)` says whether the participant, after
  merged-person resolution (SPK-IAM-007), holds a confirmed, unsuspended membership granting that
  entitlement whose term covers the instant, which membership qualified, and otherwise why not
  (`no_active_membership`, `membership_suspended`). It is the membership ledger's own rule
  (ENR-12, SPK-COND-001). **Verified** `__tests__/membership-pricing.spec.ts`. It serves the
  **Proposed** requirement SPK-PAY-015 (amendment PA-04; the reference date and whose membership
  counts for a child are **Pending decision** DEC-098), and finance calls it only while the
  `member_pricing` capability is on.
- Fixtures for downstream tests: `testing/enrollment-fixtures.ts` (`createCapacityPoolFixture`,
  `createEnrollmentFixture`, `createHoldFixture`, `createSessionBookingFixture`,
  `createMakeupEntitlementFixture`).

## Outbox handlers

- `enrollment.expire_hold` on `enrollment.hold_expiry_due` (enqueued with `availableAt =
expiresAt`): expires an active hold once due, gives the place back, emits
  `enrollment.capacity_released`, then expires the basket (only while `held`; a checkout keeps its
  pending enrollments for finance), the waitlist offer or the pending session booking.
- `enrollment.remind_desk_payment` on `enrollment.desk_reminder_due` (enqueued with `availableAt` the
  reminder time): while the place reserved for the front desk still waits for its payment, emits
  `enrollment.desk_payment_due_soon` for communications; a place that was paid or given up is left
  alone (SPK-REG-006, SPK-COMMS-002).
- `enrollment.offer_waitlist` on `enrollment.capacity_released`: offers free places by priority,
  each offer holding every pool its participant needs until it expires. A queue whose capability
  switch is off is held as it is; an entry no offer could ever be accepted for (a rental or party
  intent, a makeup intent, or a session seat that owes money) is `removed` with reason
  `booking_required`, `makeup_redemption_required` or `session_payment_unavailable` and is never
  offered (CAPABILITIES-04, SPK-YOUTH-004, GAPS-TRIAGE-01).
- `enrollment.count_session_seats` on `enrollment.enrollment_confirmed` and
  `enrollment.enrollment_transferred` (SPK-REG-008, SPK-YOUTH-004): everybody registered is seated
  in the sessions of the offering that were booked before, so a session with more people than
  seats is raised for program staff (`enrollment.capacity_below_commitments`). Nothing for an
  offering none of whose sessions was booked. **Verified**, `__tests__/session-seats.spec.ts`.
- `enrollment.retire_redundant_waitlist_entries` on `enrollment.enrollment_confirmed`,
  `enrollment.enrollment_transferred` (the new enrollment), and `enrollment.session_booked` /
  `enrollment.session_booking_changed` when confirmed: the participant's live entries for what
  they now hold (the same offering, an equivalent entitlement, or the booked session) are
  `removed` with reason `equivalent_entitlement`, an open offer is declined (its places go to the
  next waiter), and offer generation runs again for a free place (SPK-REG-008). Offer generation
  itself also retires such an entry and passes over one whose own registration is still pending.
- `enrollment.expire_makeup` on `enrollment.makeup_expiry_due`.
- `enrollment.follow_session_canceled` on `catalog.session_canceled` (R2-JOURNEYS-01; a session
  canceled in the catalog, or by a closure's `cancel_affected` through scheduling and
  `catalog.follow_scheduling_event`): the session's capacity pools close (`status = 'closed'`, so
  no hold, booking or offer takes a seat again), its live waitlist entries are `removed` with
  reason `session_canceled` (an open offer is declined; the family gets a `registration_outcome`
  notice), and its pending and confirmed session bookings are canceled with the facility as the
  cause (`cancel_cause = 'session_canceled'`, migration 0519): the customer notice window does not
  apply, a makeup redemption is reversed whatever the start time, a package credit returns only
  where the approved cancellation policy returns it at that instant, a membership session before
  the start, and anything kept (`retained_pending_policy`, or a makeup, package or membership that
  has ended: `retained_entitlement_ended`, or a makeup not reversed) raises one
  `enrollment.canceled_session_entitlement_pending` exception per booking for `program_manager`.
  The exception names the package redemption to reverse (`packageRedemptionId`) only when the
  package can still take it back; for an ended package, membership or makeup it says
  `entitlementEnded: true` and names none (POL-007, POL-041, DEC-003 pending). Linked trials are
  canceled with their booking. Whether a makeup is issued for the lost session stays DEC-003.
  Afterwards a new booking of the session answers 422 `ELIGIBILITY_FAILED` (`session_not_bookable`:
  the catalog reads it as canceled) and a waitlist join 409 `RESOURCE_CONFLICT` `SESSION_CANCELED`.
  A booking whose session was read as scheduled before the follow-up closed its pools is refused
  by the closed-pool guard in `createInTrx`, 409 `CAPACITY_UNAVAILABLE` `SESSION_CANCELED` (defence
  in depth for that read-then-commit window; it applies once the session has pools, which every
  booked session has). **Verified**, `__tests__/session-canceled.spec.ts` (PGlite and
  `TEST_DATABASE_URL`).
  The canceled bookings carry the catalog's customer-safe reason (`sessionCanceledWords`: the words
  of the `familyReason` staff chose, or `SESSION_CANCELED_EVENT_REASON`),
  never the staff-only reason of the catalog cancel, because a booking's `cancelReason` is shown to
  the family (§4.14; `__tests__/session-canceled.spec.ts`, first test).
- `enrollment.follow_session_retimed` on `catalog.session_retimed` (R2-JOURNEYS-03, SPK-AT-009,
  SPK-COMMS-005): the session's pending and confirmed session bookings take the session's current
  times, read in the handler's transaction (never the payload), with a revision bump and an
  `enrollment.follow_session_retimed` audit record each; a booking already at those times, a
  canceled booking and a session that is no longer scheduled are left alone, so a replay or a late
  delivery writes nothing (`__tests__/session-retimed.spec.ts`). **Pending (POL-039):** a
  membership booking keeps the membership period it was counted in when its session moves into
  another period.
- `SessionParticipants` (SESSION_AUDIENCE_IMPL) leaves the participants of a canceled session out of
  the audience of a scheduling event another linked session still holds (R2-JOURNEYS-02
  `kept_shared`; catalog `session-scheduling-follow.spec.ts` "kept_shared"); while no linked session
  is scheduled any more they are still the event's audience, so its cancellation reaches them. A
  session canceled while its event goes on (`kept_shared`, `kept_owned_elsewhere`) lets go of the
  event, so its families, told once when it was canceled, hear nothing when the event moves or is
  canceled later (`__tests__/session-cancel-notice.spec.ts`).
- `enrollment.notify_session_booking_canceled` on `enrollment.session_booking_changed` (stage-6
  rework of R2-JOURNEYS-01; SPK-AT-009, SPK-COMMS-002): a booking canceled with
  `cancel_cause = 'session_canceled'` composes one `cancellation` notice ("Session canceled", the
  local date and time, and what happened to the package credit, membership session or makeup:
  given back, or reviewed by staff) for the participant and the holders of `receive_messages`. A
  session canceled in the catalog whose event is kept (no event, or `kept_shared` /
  `kept_owned_elsewhere`) emits no scheduling change, so this is how its booked families hear of
  it; when the event is canceled too (R2-JOURNEYS-02, or a closure), communications' "Canceled:"
  notice leaves the session's bookings out (`participantsOfSchedulingEvent`, `canceled`), so a
  booked family is told once, by the notice that says what happens to its credit. For any other
  change of the event the audience keeps the bookings canceled with the session whichever follow-up
  commits first (ASYNC-01 for session bookings), never one the family canceled itself. One notice per change event (`notifications_source_event_idx`). **Verified**,
  `session-canceled.spec.ts` "stage-6 R2-JOURNEYS-01 …" and the waiter test.
- `enrollment.settle_applications_signed` on `catalog.acknowledgment_recorded` (SPK-REG-002,
  SPK-REG-011): the signed person's `submitted` applications are evaluated again; one that now
  passes becomes `accepted`, or `awaiting_review` where a human approval is configured, as a
  complete one does at once (`ApplicationsService.settleWhenEligible`, which a hold runs too). It
  leaves the staff's list of decisions and tells the family nothing. An application for one session
  is settled by its hold only. **Verified**, `__tests__/registration-waivers.spec.ts`.
- `enrollment.notify_session_retimed` on `catalog.session_retimed`, only when the session held no
  space (no scheduling event, so communications hears of no change): one notice with the old and the
  new local time to everyone the offering's live registrations put in that session and to its live
  bookings. A cancellation is told by `enrollment.follow_session_canceled`. **Verified**,
  `catalog/__tests__/session-commands.spec.ts`.
- `enrollment.notify_makeup_issued` on `enrollment.makeup_issued` (SPK-YOUTH-004): one
  `registration_outcome` notice, "You have a makeup session", with what it can be used for and until
  when; never the staff reason. **Verified**, `__tests__/youth.spec.ts`.
- `enrollment.notify_waitlist_retired` on `enrollment.waitlist_left`: for an entry offer generation
  removed with one of the three reasons above, or one removed because its session was canceled
  (`session_canceled`), composes a `registration_outcome` notice saying why the family no longer
  waits and what to do instead; withdrawals, staff removals and `equivalent_entitlement` send
  nothing.
- `enrollment.notify_registration_confirmed` on `enrollment.enrollment_confirmed` (R2-JOURNEYS-04,
  SPK-COMMS-002 "Registration outcome"): a registration confirmed through its basket (after the
  checkout's payment, or owing nothing) composes one `registration_outcome` notice ("Registration
  confirmed", or "Membership confirmed" / "Session package confirmed") for the participant and the
  holders of `receive_messages`, read from the enrollment as it stands (one canceled meanwhile is
  not announced; a rental or party is confirmed by its booking's staffing, so it is not announced
  here). The copy follows the intent (`registrationConfirmedCopy`): a session offering's sessions
  appear in the family calendar; a league or team registration (`individual_league`, `join_team`,
  `create_team_entry`) has no catalog sessions, so its notice points at the team placement and the
  team's fixtures instead. One notice per event (`notifications_source_event_idx`). **Verified**,
  `follow-ups.spec.ts` "R2-JOURNEYS-04 …" (both tests). Notices for a checkout that ends in
  `recovery_required` or is compensated are finance's (finance owns those events).
- `enrollment.notify_enrollment_canceled` on `enrollment.enrollment_canceled` (SPK-COMMS-002
  "Cancellation", SPK-REG-010): a registration, membership or session package canceled by the desk
  or by the family composes one `cancellation` notice for the participant and the holders of
  `receive_messages`: what ended and, from the recorded consequence, what happens to the money
  (without the amount, because the reader may not be the payer; never the staff reason). Silent for
  a pending place that ended by itself and for a rental or party, whose reserved times are
  announced as canceled by the schedule. **Verified**, `enrollment-ended-notices.spec.ts`.
- `enrollment.notify_enrollment_transferred` on `enrollment.enrollment_transferred`
  (SPK-COMMS-002, SPK-REG-010): one `registration_outcome` notice, from which activity to which,
  with the next session of the new one. **Verified**, `enrollment-ended-notices.spec.ts`.
- A canceled catalog session (SPK-AT-009, SPK-COMMS-002, SPK-YOUTH-007): when no scheduling event
  announces it, `enrollment.follow_session_canceled` tells the families registered for it once
  (`EnrollmentNotices.sessionCanceled`); the session stays on the family calendar with status
  `canceled` until the end of its day, counts as no overlap, and
  `GET /offerings/:id/sessions/:sessionId/cancel-preview` tells staff how many people hear of it
  before they cancel. **Verified**, `session-cancel-notice.spec.ts`.
- `enrollment.sync_capacity` on `catalog.offering_updated`: commercial pools follow catalog limits;
  staffing pools keep their staff count (SPK-YOUTH-002); a limit below commitments raises an
  operational exception. The event only says the limits changed: the offering's pools are locked
  in id order and then sized from the catalog's current units read in the same transaction, never
  from the payload, so an earlier change delivered late (a retry) or two deliveries running at
  once end at the latest limit, and a pool update that misses its row fails the delivery instead of
  being recorded as done (R2-RACES-01; **Verified**, `capacity.spec.ts` "R2-RACES-01: …", PGlite
  and `TEST_DATABASE_URL`).
- `enrollment.resume_after_capability_enabled` on `core.capability_changed` (enabled only;
  CAPABILITIES-03, CAPABILITIES-06): the free places of the queues offer generation held while the
  switch was off are offered again (`enrollment.capacity_released`, cause `capability_enabled`),
  and for `memberships` the renewal notices still owed become due at once
  (`renewal_notice_due_at` cleared). Disabling needs no follow-up: every gate reads the switch.

- `enrollment.booking_follow_cancellation` on `enrollment.enrollment_canceled`.
- `enrollment.booking_follow_confirmation` on `enrollment.enrollment_confirmed`.
- `enrollment.booking_follow_event` on `scheduling.event_changed`.
- `enrollment.booking_staffing` on `workforce.assignment_changed`.
- `enrollment.follow_person_merge` on `identity.persons_merged`.
- `enrollment.issue_package` on `enrollment.enrollment_confirmed`.
- `enrollment.membership_canceled` on `enrollment.enrollment_canceled`.
- `enrollment.membership_completed` on `enrollment.enrollment_completed`.
- `enrollment.notify_assessment_published` on `enrollment.assessment_published`.
- `enrollment.notify_placement` on `enrollment.placement_assigned`.
- `enrollment.notify_recommendation_shared` on `enrollment.recommendation_shared`.
- `enrollment.notify_registration_outcome` on `enrollment.application_decided`.
- `enrollment.notify_waitlist_offer` on `enrollment.waitlist_offer_made`.
- `enrollment.notify_waitlist_offer_extended` on `enrollment.waitlist_offer_extended` (PA-19,
  SPK-REG-013): the "More time to decide" notice, kind `waitlist_offer`, one per extension.
- `enrollment.revoke_package` on `enrollment.enrollment_canceled`.
- `enrollment.start_membership` on `enrollment.enrollment_confirmed`.

The Package G, youth and booking handlers above are described with their behaviour in the sections
below; this list is complete for the module (`__tests__/readme-handlers.spec.ts` compares it with
`EventHandlerRegistry`, R3-DOCS-TRUTH-3-08), and `docs/architecture/overview.md` §7.1 is the
inventory across modules.

All are idempotent under replay.

## Events (`enrollment.events.ts`)

`enrollment.application_submitted`, `eligibility_overridden`, `application_decided`,
`application_withdrawn`, `basket_held`, `basket_released`, `basket_fulfilled`, `desk_reserved`,
`desk_reservation_ended`, `hold_expiry_due`,
`hold_expired`, `hold_committed`, `hold_released`, `capacity_released`, `capacity_pool_changed`,
`enrollment_created`, `enrollment_confirmed`, `enrollment_canceled`, `enrollment_completed`,
`enrollment_transferred`, `waitlist_joined`, `waitlist_left`, `waitlist_offer_made`,
`waitlist_offer_resolved`, `placement_requested`, `placement_proposed`, `placement_assigned`,
`placement_released`, `session_booked`, `session_booking_changed`, `makeup_issued`,
`makeup_redeemed`, `makeup_expiry_due`, `makeup_changed`, `trial_recorded`, `trial_changed`.
Payloads carry identifiers only (§4.14); `desk_reserved` also carries the short desk code, which
finds a reservation for staff and gives no access to anything.

## Behaviour notes — verified

- **Facility scope (§4.3, §4.14):** every application, enrollment, waitlist entry and offer,
  session booking, trial, placement request, basket line and offering pool is authorized at its
  offering's facility (catalog `OFFERING_LOOKUP_PORT.facilitiesOfOfferings`;
  `services/facility-scope.ts`). Facility-scoped staff read, list and change only their
  facilities' records (another facility's customer-private record reads as NOT_FOUND, a list
  filtered by another facility's offering is ACCESS_DENIED); a transfer or trial conversion is
  checked at both offerings, a basket hold, release or completion at every line's facility, a
  makeup at its eligible offerings'. Pools and placement requests without an offering stay
  organization-wide. A staff member who is also the participant or a guardian keeps that own
  authority at every facility (SPK-IAM-001/003). **Verified**, `__tests__/facility-scope.spec.ts`.
- **Staff acting as a guardian (R3-TRACE-A-02; §2.1, SPK-IAM-001/003):** every staff-only branch
  follows a staff role that holds the command's action at the offering's facility
  (`EnrollmentFacilityScope.actsAsStaff`, the kernel's decision without subject persons), never the
  principal's kind. A scheduler, coach or other staff member acting for their own child through
  `register` is a customer for that command: they cannot set a waitlist priority (only a role
  holding `enrollment.manage_waitlist` does, SPK-REG-008), skip the approval a transfer target
  requires, record trial attendance (SPK-YOUTH-003), name another payer or basket owner
  (SPK-REG-009), or list without naming a participant. A required approval is the human review the
  registration path reserves for `enrollment.review_application` (SPK-REG-007/010): only a role
  holding it at the target offering's facility, on top of `enrollment.transfer_enrollment` at both
  offerings, commits such a transfer; desk staff get 409 `APPROVAL_REQUIRED` as a family does, and
  the transfer's audit names the approver. Listing one participant (`GET /applications`,
  `/enrollments`) narrows through the read action, so a staff member's own self or guardian
  authority lists every record GET shows them, at any facility. Their records carry no
  staff-assisted actor and a registrant snapshot that is wholly a customer's (kind `customer`, no
  staff roles, label `customer:<account>`, the same for rental and party requests), and their reads
  are redacted for payer privacy as any guardian's are (SPK-AT-004, decided per record at its
  facility). The audit keeps the full principal. **Verified**,
  `__tests__/staff-guardian-authority.spec.ts`, `enrollment.shared.spec.ts`.
- **Eligibility (SPK-REG-002):** pure evaluation (`eligibility/registration-eligibility.ts`) of the
  catalog's versioned eligibility policy at the offering's configured reference date, from the
  identity date of birth (never a stored age); unknown evidence is never a pass; outstanding forms
  are warnings at application and block the hold (MISSING_ACKNOWLEDGMENT). Overrides keep the
  original reasons, the actor and the reason, and are audited. At the hold an override covers only
  the blocking or unknown reasons it recorded, and only for its application's intent: a reason that
  appears later (registration closed or paused, another intent) still fails with
  `ELIGIBILITY_FAILED` (`details.overriddenReasonCodes`); a line never reuses an application made
  for another intent (an accepted one gets a new application; one under review answers 409
  `APPLICATION_INTENT_MISMATCH`). **Verified**, `__tests__/registration-integrity.spec.ts`.
- **Baskets (SPK-REG-004):** all-or-nothing by default; `partial` needs explicit acceptance and
  isolates each line in a savepoint. Each line keeps its own participant, entitlement, eligibility,
  price snapshot, policy references and outcome. Reading an open basket evaluates each line's
  eligibility again (the stored result stays as the record of the add), so a form or waiver the
  parent signs on their phone shows at the desk at the next read. A held line keeps the result of
  its hold, and only what was still to be signed then is read again: a waiver that only warns may be
  signed after the place is held and before the desk takes the payment. **Verified**,
  `__tests__/registration-waivers.spec.ts`. The price snapshot is refreshed from the rule
  effective at the hold (an open basket never expires), and `complete` (no checkout) is allowed
  only when every held line owes nothing at the hold and at the rule effective now, counting the
  approved non-inclusive fees and taxes (`PAYMENT_REQUIRED` otherwise; SPK-PAY-001/002).
  `subtotalMinor` stays the sum of base prices. **Verified**,
  `__tests__/registration-integrity.spec.ts`.
- **Current authority (§4.7 (1), SPK-IAM-003/006):** `hold` and `complete` re-check
  `enrollment.manage_basket` over the owner and each line's participant, so a revoked or suspended
  `register` grant stops the hold (a partial basket fails only that line) and the completion.
  Accepting a waitlist offer requires the same authority over the basket owner it names. A
  customer names only themselves (or the basket owner) as payer on baskets, applications,
  waitlist entries, offer acceptance, session bookings, trials and trial conversion; staff acting
  on their role may name another payer (SPK-REG-009). Unnamed, the payer of an accepted offer is its basket owner,
  and staff must name the owner of a staff-joined entry. **Verified**,
  `__tests__/registration-authority.spec.ts`.
- **Approval (SPK-REG-007):** the eligibility policy, then the organization's `approval` policy
  family (`registration`), then the default intents decide. Holding is allowed; payment capture
  (`assertPaymentPermitted`, `startCheckout`), completion and confirmation wait for the decision.
  Only a line that can still be fulfilled (pending or held) waits; a failed or released line no
  longer blocks the held lines of a partial basket.
- **Assisted registration (SPK-REG-009):** staff use the same commands; the staff actor is stored
  apart from participant, payer and signer; acknowledgments come from catalog with the real signer.
- **Payer privacy (SPK-AT-004):** a second guardian gets DUPLICATE_ENTITLEMENT without learning who
  else registered; their reads show `payerPersonId`, registrant, basket and order as redacted. The
  other household's application blocks while it is under review or has a pending or confirmed
  enrollment; an accepted one whose line was released, removed or abandoned does not (the one
  entitlement is guaranteed by `enrollments_equivalent_active_idx`: the first hold wins). A
  household reuses its own accepted application (its approval or override), also when the held
  place it was for ran out or was released before payment: only an enrollment that was confirmed
  uses the approval up, and the approval notice then says to register again. Trial participations
  hide a customer registrant the same way (`registeredBy` redacted, `assistedByPersonId` null) on
  `GET /me/trial-participations`, `GET /trial-participations/{id}` and the command responses.
  **Verified**, `__tests__/registration-integrity.spec.ts`, `__tests__/customer-lists.spec.ts`.
- **Checkout ownership (§4.11, SPK-PAY-007):** while a basket is `checking_out`, `release` and
  the cancel of its pending enrollments answer 409 `CHECKOUT_IN_PROGRESS` (with the `orderRef`);
  finance ends it through `finishCheckout('abandoned')` once no attempt can still capture.
- **Late payment (SPK-AT-006):** a hold past its server-owned expiry never commits, even before the
  expiry timer has run (it is expired then and there). A checkout whose hold expired is confirmed
  only by re-acquiring a free place while nobody else waits for the offering (waitlist-first,
  DEC-006); an offer's hold counts in `held`. Otherwise the late payment gets CAPACITY_UNAVAILABLE,
  nothing is written, and finance compensates.
- **Transfers (SPK-REG-010):** the preview shows existing and proposed participation, dates,
  capacity released and required, the waitlist ahead, the finance consequence and approval; commit
  marks the old enrollment `transferred` (its row, confirmation instant and released allocation
  stay as history) and links both ways; it never skips people waiting for the target (DEC-006).
  The accepted refund, credit or charge is recorded on the old enrollment (`transfer_consequence`,
  migration 0501; `transferConsequence`, redacted like the payer), in the audit, the operation
  result and the `enrollment_transferred` payload, and a non-`none` consequence opens an
  operational exception for `finance_operator` (`enrollment.transfer_consequence_pending`) until
  DEC-009 decides how finance settles it. **Verified**, `__tests__/transfer-consequence.spec.ts`.
  Cancellation has the same preview (`cancellation-preview`). A membership, session package,
  rental or party (the intents behind a capability switch) is not transferred: preview and commit
  answer 409 `NOT_TRANSFERABLE`, because a transfer moves none of their lifecycle (term, credits,
  reservation) and their transfer rules are DEC-009; cancel and buy or book the new one. The
  read-only `GET /v1/enrollments/{id}/transfer-preview` documents both refusals (400 for the
  current offering as target, 409 `NOT_TRANSFERABLE`; R2-API-CONTRACT-04).
  **Verified**, `memberships.spec.ts`, `session-packages.spec.ts`.
- **Placement (SPK-PLACE-002/003):** candidates and proposals reserve nothing; assignment
  re-evaluates eligibility, holds a place in every team-entry roster pool configured for the team
  (the same pools a `join_team` registration naming the team holds, SPK-REG-005; **Verified**,
  `__tests__/waitlist-capacity-integrity.spec.ts`), adds the roster
  row through competition's command (which evaluates again), then commits, all under one operation
  and in ONE transaction (competition's command joins it; `UnitOfWork.run` is reentrant), so an
  interruption leaves neither a roster row the pool does not count nor an operation `running`
  (§4.7 invariants 3 and 12; **Verified**, `__tests__/placement-atomic.spec.ts`). Release is one
  transaction in the same way.
- **Pickup (SPK-PLACE-004):** session pools, entry requirements (eligibility and forms), waitlist
  and cancellation; no roster or enrollment is ever created. Payment: a booking that owes nothing
  (base price, approved fees and taxes) or that a package credit, a membership or a makeup pays
  for is confirmed at once. A booking that would owe money (a fee-only one included) is refused
  with 409 RESOURCE_CONFLICT `details.code SESSION_PAYMENT_UNAVAILABLE` (`kind`, `amountMinor`,
  `currency`, `pendingDecisions`: `POL-045`, `DEC-082` for pickup, `DEC-003` for a trial) before any
  seat is held or record written, by `POST /v1/session-bookings` and
  `POST /v1/trial-participations` (with or without a session): no payment path exists for a single
  session (GAPS-TRIAGE-01; see Known gaps). A pickup or trial waitlist follows the same rule: the
  join is refused; once the seat became priced after the waiters joined (a later price rule), the
  staff offer answers the same 409, an offer made before cannot be accepted (409; it stays
  `offered` with its seat held until it is declined or expires), and offer generation makes no
  offer but removes each waiting entry with reason `session_payment_unavailable` and a
  `registration_outcome` notice (it may join again once the seat owes nothing).
  `POST /session-bookings/{id}/confirm` still refuses a pending booking recorded earlier that owes
  money (`PAYMENT_REQUIRED`, with the same per-kind `pendingDecisions`); it is cancelled or expires
  with its hold. **Verified**, `__tests__/youth.spec.ts` ("GAPS-TRIAGE-01 / SPK-PLACE-004: …",
  "GAPS-TRIAGE-01 / SPK-PAY-002: …", "GAPS-TRIAGE-01 / SPK-REG-008: a pickup queue whose seat
  became priced …", "GAPS-TRIAGE-01 / SPK-YOUTH-003: …").
- **Waitlists (SPK-REG-008):** an entry whose participant now holds what the queue waits for
  leaves it (see `enrollment.retire_redundant_waitlist_entries`), so places are offered only to
  people who can accept them. **Verified**, `__tests__/waitlist-capacity-integrity.spec.ts`.
  Nobody waits for what a queue can never give: a makeup seat is taken by redeeming the makeup
  entitlement (`POST /v1/makeup-entitlements/{id}/redeem`, SPK-YOUTH-004), and a waitlist entry
  carries no entitlement, so joining with intent `makeup` answers 400 `VALIDATION_FAILED`
  `details.code MAKEUP_REDEMPTION_REQUIRED` (with that `command`), never the pickup decisions or
  the parent term's price; a `rental_request` or `party_request` entry answers
  `BOOKING_REQUIRED` (SPK-COND-003). An entry of either kind recorded earlier is refused by the
  staff offer and acceptance (400, the same codes) and removed by offer generation with reason
  `makeup_redemption_required` or `booking_required` and a notice, never offered. **Verified**,
  `youth.spec.ts` ("SPK-YOUTH-004 / GAPS-TRIAGE-01: a makeup seat is redeemed, never waited for …"),
  `package-g-foundation.spec.ts` ("CAPABILITIES-04 / SPK-COND-003: nobody waits for a bare rental
  or party …").
- **Trials (SPK-AT-019):** a trial is its own record with a trial booking; conversion opens a
  follow-up basket (nothing held, charged or enrolled) that reuses permitted information. A trial
  converts into participation (term, season, camp and the other basket intents): a session intent
  has its own command, a `rental_request` or `party_request` answers 400 `BOOKING_REQUIRED` (a
  rental or party exists only with its reservation, SPK-COND-003), and a membership or session
  package needs its switch (403 `CAPABILITY_DISABLED`), all before any application or basket is
  written (CAPABILITIES-04; **Verified**, `youth.spec.ts` "CAPABILITIES-04 / SPK-COND-003: …"). A
  priced trial is refused (`SESSION_PAYMENT_UNAVAILABLE`, pending DEC-003). The paid
  enrollment links back and marks the trial `converted`, keeping its attendance outcome
  (`attendedAt`, or `noShowAt`, migration 0502). Attendance and no-show are observations: they are
  refused before the trial session starts (400 `VALIDATION_FAILED`, `details.code
trial_not_started`); cancellation stays allowed. A trial converted before its session keeps
  taking its outcome afterwards (R2-JOURNEYS-07): attendance or a no-show is recorded once on the
  `converted` trial (only the fact is written; the paid entitlement stays linked), and cancelling
  it before the session ends only its trial seat; an outcome already recorded, or a seat already
  given up, answers 409 `INVALID_TRANSITION`. **Verified**, `__tests__/youth.spec.ts` and,
  paid through finance, `apps/api/src/__tests__/journeys/spk-at-019.spec.ts` (which converts
  after attendance; the early-conversion case is verified in `youth.spec.ts` "R2-JOURNEYS-07").

## Stage 3 (ENR-01 to ENR-14)

Statements in this section are **verified** by the named tests (PGlite and `TEST_DATABASE_URL`
PostgreSQL) unless marked **proposed** or **pending**.

### Customer reads, paging and views (ENR-01, ENR-02)

- `GET /v1/me/baskets` (the caller's own baskets), `/me/waitlist-entries` (with `offeringName` and
  the `openOffer` and its expiry), `/me/applications`, `/me/trial-participations`: keyset pages
  (created_at desc, id desc) over the people the caller may view (`customerSubjects`, each
  expanded with `personIdsResolvingTo`, so a merged duplicate's history shows under the survivor).
  Migration `0504` adds the read indexes. Tests: `__tests__/customer-lists.spec.ts`
  ("SPK-REG-008: a guardian lists their child's waitlist entries…", "SPK-UX-001: an interrupted
  registration is found from GET /v1/me/baskets after a reinstall").
- `GET /v1/applications`, `/enrollments` and `/placement-requests` honour `cursor`/`nextCursor`.
  An enrollment carries `offering` (name, kind, dates, facility and its IANA zone, also for closed
  offerings) and `pendingReason` (`approval`, `forms`, `payment`, `placement`); family calendar
  items carry `facilityId` and `timezone`; a placement request carries `assignedTeamName`.
  Tests: "SPK-UX-004: a pending enrollment states what is outstanding", "SPK-SCHED-008: family
  calendar items carry the facility time zone".

### Commands (ENR-03 to ENR-06)

- `GET /v1/enrollments/{id}/transfer-preview` (read only). Cancel and transfer bind the previewed
  consequence: `acceptedConsequence` must match the current one (`CONSEQUENCE_ACCEPTANCE_REQUIRED`,
  `CONSEQUENCE_CHANGED`); `commit: false` and `acceptConsequence` are deprecated. A target the
  public catalog does not show (draft, unpublished) answers protected NOT_FOUND to anyone but staff
  who transfer at its facility, before any of its facts are computed (§4.10, as registration
  options do). `__tests__/transfer-consequence.spec.ts`, `registration-commands.spec.ts`.
- `POST /v1/waitlist-entries/{id}/offer` (program administration): offers the place to the next in
  queue only (`NOT_NEXT_IN_QUEUE` names who is), `CAPACITY_UNAVAILABLE` without a free place;
  the same offer payload as the generator.
- `GET /v1/offerings/{id}/registration-options?participantPersonIds=`: the intents an offering
  takes and a read-only evaluation per participant (customers: public offerings only). An intent
  whose capability switch is off (INTENT_CAPABILITIES, `pickup` → `pickup_sessions` included) is
  not in `availableIntents` but in `unavailableIntents` with `code: CAPABILITY_DISABLED`, its
  capability and applicability decisions, and no participant eligibility is evaluated for it
  (CAPABILITIES-07; **Verified**, `registration-commands.spec.ts` "CAPABILITIES-07 / DEC-016: …";
  the staff Assisted registration screen and the mobile intent chooser follow it).
  An offering that counts `team_entries` and no seats sells teams: `individual_league` and `youth`
  are not offered for it and their lines are refused with `intent_offering_mismatch`
  (`offeringTakesIntent`; **Verified**, same spec "SPK-REG-001 / SPK-PLACE-001"). Neither app adds a
  `create_team_entry` line, because it creates no team: the customer app opens the new team's form
  (SCR-C-27) and the staff screen points to the season's "Add a team".
- The finance checkout operation is recorded as `last_operation_id` on the basket and its pending
  enrollments (SPK-UX-001).

### Follow-ups (ENR-07 to ENR-09)

- `enrollment.follow_person_merge` (identity.persons_merged): pairs the survivor's and the merged
  person's live records a partial unique index would have refused for one person and raises one
  `enrollment.merged_duplicate_entitlement` (owner `program_manager`) per pair; nothing is
  canceled automatically. `__tests__/follow-ups.spec.ts`.
- Periodic job `enrollment.reconcile_placements` (60 s, failure owner `program_manager`;
  technical setting `ENROLLMENT_PLACEMENT_RECONCILE_AFTER_SECONDS`, default 300): a placement
  assignment whose operation stayed `running` is completed when the roster already holds the
  player, else its holds are released, the operation fails and
  `enrollment.placement_interrupted` is raised.
- Notices composed by enrollment in the handler transaction with the event id as `sourceEventId`
  (IF-22; one per event, replays compose nothing): `waitlist_offer` (expiry in the facility's local
  time), `placement` (team name), `registration_outcome` (an application decided, or a waitlist
  entry retired because it could never be accepted).

### Family calendar space id (handoff M 1h, SPK-YOUTH-007) — verified

Each `FamilyCalendarItem` carries `place` (the session's own place label, else the offering's) and
`spaceResourceId`: the scheduling resource of that place when it names exactly one space, from the
same source as the label (the session's own place first), else null. A place in words only, or one
spanning several spaces, names no single space. The parent app matches the facility's recorded
gates and walk times by this id and falls back to the label. The id is read from catalog's
offering lookup and session list (no scheduling query). `__tests__/youth.spec.ts` "a calendar item
carries the id of its space when its place names exactly one".

### Family calendar booking kind (ENR-15)

- **Verified** (`youth.spec.ts`, "SPK-YOUTH-007: one calendar … each booking says its kind
  (ENR-15)"): `FamilyCalendarItem.bookingKind` is the session booking's kind (`pickup`, `trial`,
  `makeup`, `session`) and null for a session of an enrollment, so the customer app labels a
  pickup session without reading its offering (SCR-C-19, 2026-11-09).

### Payment in flight (ENR-16)

- **Verified** (`registration-commands.spec.ts`, "SPK-UX-001: … reads payment_processing while it
  runs (ENR-16)"): `Enrollment.pendingReason` is `payment_processing` while the enrollment's basket
  is checking out, and `payment` only for a held basket not yet paid, so no client invites a second
  payment while one is running (§4.11, SPK-PAY-007).

### Bookings by kind (ENR-17)

- **Verified** (`bookings.spec.ts`, "reads: … the staff list filters by kind, ENR-17 …"):
  `GET /bookings?kind=rental|party` narrows the staff list to one kind, so the Rentals and Parties
  screens page through their own bookings only (SCR-S-51, SCR-S-52).

### Staff read of a membership (ENR-18)

- **Verified** (`memberships.spec.ts`, "ENR-18: staff read one membership …"):
  `GET /enrollments/{id}/membership` returns the membership's term dates, usage per period and
  suspensions to whoever may read the enrollment (`enrollment.read_enrollment`: staff of its
  facility, the member, or a guardian holding view); the member reads exactly what
  `GET /me/memberships` lists. Anyone else, a non-membership enrollment and an unknown id are
  NOT_FOUND. The staff member page shows the term and usage (SCR-S-53).

### Youth progression lists (ENR-19)

- **Verified** (`youth-progression.spec.ts`, "ENR-19: staff list a program's templates and a
  participant's recommendations; others learn nothing"): `GET /programs/{id}/assessment-templates`
  (every version, `status` filter; program managers and coaches, `enrollment.read_assessments`)
  and `GET /participants/{personId}/progression-recommendations` (newest first, `offeringId`
  filter) by the same access as the participant's assessments, now one shared rule
  (`participantAccess`): a program manager sees those from offerings at their facilities, a coach
  those from offerings they coach (others' shared or withdrawn ones and their own drafts); anyone
  else is NOT_FOUND. Reads are never gated by `youth_progression`. The staff youth groups screen
  lists a chosen child's recommendations (SCR-S-19).

### Package G behind capability switches (ENR-10 to ENR-14)

Each capability is off by default per organization and changed only by an administrator with
audit (K-12). Whether the complex uses it is **pending** (DEC-016 and the decision named below).
A disabled capability refuses new commitments with 403 `ACCESS_DENIED`, `details.code`
`CAPABILITY_DISABLED`; reads, cancellations, declines, reversals, suspensions, expiry jobs, staffing
follow-ups and payment outcomes never check it. Every path that opens or holds a Package G line or
booking checks it (CAPABILITIES-03, CAPABILITIES-04): `POST /baskets/{id}/lines`, hold, complete
and checkout; `openForLine` and `holdOpenedBasket` for every caller (waitlist acceptance, trial
conversion, `POST /v1/bookings`; `openForLine` also refuses a session intent and a bare
`rental_request`/`party_request` line, `BOOKING_REQUIRED`, unless the booking command opens it);
joining a waitlist, a staff offer (`POST /waitlist-entries/{id}/offer`) and accepting an offer
(refused, the offer stays open with its place until it is declined or expires); trial
conversion. Offer generation makes no offer for a queue whose switch is off (nobody loses their
place to an offer they could not accept) and offers the free places once it is enabled again
(`enrollment.resume_after_capability_enabled`); a rental or party entry, whose acceptance could
only open a bare line, is removed then instead of offered (`booking_required`, above). A renewal notice waits while `memberships` is off,
unstamped, and is sent once the switch is back on (CAPABILITIES-06). **Verified**, journey
`apps/api/src/__tests__/journeys/capabilities-03-waitlist-gates.spec.ts` and
`package-g-foundation.spec.ts` ("CAPABILITIES-03 / DEC-072: …", "CAPABILITIES-03 /
CAPABILITIES-04: every caller of openForLine and holdOpenedBasket gets the line checks"),
`memberships.spec.ts` ("CAPABILITIES-06 / DEC-072: …"). Policy values (prices, expiry, credit return,
benefits, terms, deposits) are configuration in the catalog; nothing here supplies a default.

| Capability          | Decision                            | Gated here                                                                                                      | Migration             | Tests                                                                    |
| ------------------- | ----------------------------------- | --------------------------------------------------------------------------------------------------------------- | --------------------- | ------------------------------------------------------------------------ |
| `pickup_sessions`   | DEC-016, DEC-082                    | a new pickup booking (`POST /v1/session-bookings`); joining, offers and acceptance of a pickup waitlist         | —                     | `package-g-foundation.spec.ts`, journey `capabilities-03-waitlist-gates` |
| `memberships`       | DEC-016, DEC-072                    | membership lines, membership bookings, renewal and its notice, a membership waitlist, trial conversion into one | 0505, 0507, 0513      | `package-g-foundation.spec.ts`, `memberships.spec.ts`                    |
| `session_packages`  | DEC-016, DEC-074                    | package purchase lines, redemption (`packageEntitlementId`), a package waitlist, trial conversion into one      | 0505, 0506, 0516      | `package-g-foundation.spec.ts`, `session-packages.spec.ts`               |
| `rentals`           | DEC-016, DEC-076                    | `POST /v1/bookings` and approval of a rental                                                                    | 0508, 0512, 0514      | `bookings.spec.ts`                                                       |
| `parties`           | DEC-016, DEC-077                    | `POST /v1/bookings` and approval of a party                                                                     | 0508, 0512, 0514      | `bookings.spec.ts` (party case needs CAT-02's `party` kind)              |
| `youth_progression` | DEC-016 (DEC-003, DEC-054, DEC-055) | template drafting/approval, assessment authoring/review, recommendation drafting/sharing                        | 0509–0511, 0515, 0517 | `youth-progression.spec.ts`                                              |

Every basket entry point finance calls (`hold`, `complete`, `assertPaymentPermitted`,
`startCheckout`) re-checks every live line's capability before any payment attempt ("DEC-016:
checkout of a held package line after session_packages was disabled is refused before any payment
attempt"), and so do `openForLine` and `holdOpenedBasket` for the commands that open a basket
themselves. A plain `rental_request` or `party_request` line is refused with `BOOKING_REQUIRED`;
membership and package lines are one entitlement (`QUANTITY_ONE`; migration 0505 check). The
module-local lifecycles are in `enrollment.state-machines.ts` (DEC-093 **proposed**), each
mirrored by a database transition guard.

- **Session packages (ENR-11, SPK-COND-002, SPK-AT-020).** A confirmed `package_purchase` issues
  (reading the purchase `FOR UPDATE`, so a cancellation that overlaps the issue waits for it and
  the revoke handler then finds the entitlement: R2-RACES-03, **Verified** `session-packages.spec.ts`
  "R2-RACES-03 …", PGlite and `TEST_DATABASE_URL`)
  one `package_entitlements` row with the definition's credits and expiry (`none`,
  `days_after_issue`, `fixed_date` → the next local midnight after it); an unreadable scope issues
  nothing and raises `enrollment.package_scope_invalid`. `POST /v1/session-bookings` with
  `packageEntitlementId` books a covered session and records the redemption in one unit of work;
  the `package_redemptions_apply` trigger (row lock, `redeemed_count <= credits`) is the guarantee:
  two concurrent redemptions of the last credit leave one booking (PGlite and PostgreSQL). A
  canceled package booking returns its credit only as the package's approved cancellation policy
  says (`packageCreditReturn.untilMinutesBeforeStart`: `returned`), else `retained_by_policy`, or
  `retained_pending_policy` when no policy states it (POL-007, POL-039). When the facility canceled
  the session the notice window is not the family's: a credit the policy does not return at that
  instant is `retained_pending_policy` with an owned exception, never `retained_by_policy`
  (R2-JOURNEYS-01, above). A package that has ended (`revoked` or `expired`, final, or past its
  expiry while still `exhausted`: the expiry job only expires active packages and the machine has
  no exhausted → expire transition) gets nothing back: the canceled booking records
  `retained_entitlement_ended` (no cancellation policy kept the credit; the package's own end did),
  its count does not move, and a staff reversal answers 409 `PACKAGE_ENDED`; the
  `package_redemptions_apply` trigger refuses such a reversal too (migrations 0516 and 0518,
  R2-LIFECYCLES-06; the same holds for a makeup that has expired, was revoked or is past its
  expiry, and for a session of a membership that has ended, which records
  `retained_entitlement_ended` as well). **Verified**, `session-packages.spec.ts`
  "R2-LIFECYCLES-06 …", `session-canceled.spec.ts` "stage-6 R2-LIFECYCLES-06 …" (makeup and
  package past expiry), `memberships.spec.ts` "stage-6 R2-LIFECYCLES-06 …". Staff reverse a redemption
  (`POST /v1/package-redemptions/{id}/reverse`, ungated; an `expectedRevision` other than the
  entitlement's answers STALE_REVISION, COMMANDS-04). A canceled purchase revokes the package;
  future bookings stay and raise `enrollment.revoked_package_has_bookings`. Job
  `enrollment.expire_package_entitlements`. Reads: `GET /v1/me/package-entitlements`,
  `GET /v1/package-entitlements`.
- **Memberships (ENR-12, SPK-COND-001).** The term is set when the membership is confirmed
  (`offering_dates` in the facility zone or `from_confirmation` plus `lengthDays`; an unreadable
  term books nothing and raises `enrollment.membership_term_unknown`). Attendance is exactly what
  the definition states: `none` books nothing, `included_sessions` books covered sessions in the
  term and outside active suspensions, counted per `week:<first local date>`, `month:<YYYY-MM>` or
  `term` (`membership_benefit_uses`, `used_count <= limit_count`), `unlimited` books without a
  count. A membership never admits at check-in by itself: entry admits through the session
  booking (verified with the entry module). So bookings a membership made keep admitting after it
  ends: a cancellation or completion (staff or the term end) that leaves live bookings after it
  raises one `enrollment.ended_membership_has_bookings` exception, and a suspension created over
  booked sessions raises `enrollment.suspended_membership_has_bookings` (both `program_manager`,
  deadline at the first booking, booking ids in the details; handlers
  `enrollment.membership_canceled` and `enrollment.membership_completed`). Nothing is canceled
  automatically: what a membership's end does to its bookings is DEC-072 (R2-LIFECYCLES-03,
  **Verified**, `memberships.spec.ts` "R2-LIFECYCLES-03 / SPK-COND-001: …"). Member-only eligibility (`membershipRequired` in the
  eligibility policy) is the known reason `MEMBERSHIP_REQUIRED`. Suspensions
  (`POST /v1/enrollments/{id}/membership-suspensions`, `/membership-suspensions/{id}/end`; active
  periods never overlap: exclusion constraint; staff who may suspend the membership list its
  suspensions, newest first with id and revision, `GET /v1/enrollments/{id}/membership-suspensions`
  `?status=&cursor=`, protected NOT_FOUND to anyone else, never gated: GAPS-TRIAGE-02, **Verified**
  `memberships.spec.ts` "GAPS-TRIAGE-02 / §4.9: …"), renewal (`POST /v1/enrollments/{id}/renew` adds a
  linked membership line; nothing is charged until checkout), job `enrollment.membership_lifecycle`
  (completes ended terms, ends elapsed suspensions, one `renewal_opportunity` notice when the
  definition sets `renewal.noticeLeadDays` and `memberships` is on (while it is off the notice is
  deferred, never stamped, CAPABILITIES-06); a membership not due yet records when it becomes due,
  `renewal_notice_due_at` (0513), and is not re-read before then, so memberships that are never
  due cannot keep a due one out of the batch; a lead changed on the definition later applies from
  that recorded instant; the notice names the term's last included local day, since a term's end
  is exclusive (an `offering_dates` term ending Dec 31 ends at the local midnight after it and is
  announced as "ends on Dec 31", as the customer app shows it: R3-TIME-MONEY-05, SPK-SCHED-008,
  **Verified** `memberships.spec.ts` "… R3-TIME-MONEY-05 …"), `GET /v1/me/memberships`.
- **Rentals and parties (ENR-13, SPK-COND-003).** `POST /v1/bookings` validates the offering's
  approved booking terms (`BOOKING_TERMS_REQUIRED`), its resources (exact count from the allowed
  set), guests (party) and equipment (`EQUIPMENT_UNAVAILABLE`, decided for the booking's
  occurrences, not the clock instant: `ASSET_DIRECTORY_PORT` rules out an unknown, other-facility,
  retired or out-of-service asset, and the facility's active restrictions naming the asset
  (`OPERATING_STATUS_PORT.activeRestrictions`) decide each occurrence. A restriction blocks the
  occurrences that meet its window; one whose window ended without an authorized release keeps the
  asset out of service and blocks every later occurrence until it is released (SPK-FAC-004); an
  asset in `restricted` that no restriction names stays unusable. Approval re-checks the same.
  R4-MODULE-BOUNDARIES-02, SPK-FAC-003, **Verified** `bookings.spec.ts` "SPK-FAC-003 / SPK-FAC-004
  / SPK-COND-003 (R4-MODULE-BOUNDARIES-02): …"). A booking is accepted for its equipment as
  facilities describes it then, so a party booked for a date after a still-active restriction's
  window relies on that restriction being released in time. The booking keeps its reservation when
  that changes, but the lifecycle job re-checks every live (held, awaiting staff, confirmed) booking
  with equipment by the same rules, for its occurrences that have not ended, and raises
  `enrollment.booking_equipment_unavailable` (owner `scheduler`, deadline the first affected
  occurrence) once per booking and cause: a restriction approved later whose window meets an
  occurrence, a restriction whose window passed without an authorized release (every later
  occurrence, SPK-FAC-004), or an asset taken out of service, retired or put in `restricted`
  without a restriction. The job settles it itself when the cause is gone (released, back in
  service), a booking that ends settles its own, and one a scheduler resolved is not raised again
  for the same cause (R4-MODULE-BOUNDARIES-02 rework, **Verified** `bookings.spec.ts` "SPK-COND-003
  / SPK-FAC-003 / SPK-FAC-004 (R4-MODULE-BOUNDARIES-02): the lifecycle job flags …"). What the
  scheduler then does (arranging the equipment, or a cancellation with its consequence) is
  their call; nothing is cancelled automatically. An asset's `restricted` status always has a
  restriction behind it: facilities refuses `restricted` on asset create and update and marks a
  hand-unusable asset `out_of_service`, which is never bookable and which a release leaves as it
  is (migration 0908 moved earlier hand-set ones; **Verified**: facilities
  `asset-directory.spec.ts` "SPK-FAC-004 / SPK-COND-003 (R4-MODULE-BOUNDARIES-02) …").
  Instant mode reserves the event or weekly series (every conflict first; a taken slot writes
  nothing), declares must-be-accepted staffing on every event, and opens the basket line with a
  server-owned hold on a one-place pool for the booking, all in one unit of work. Request mode
  (DEC-029, POL-005) only checks availability (each occurrence is asked of `AVAILABILITY_PORT` as
  itself, with the terms' setup and cleanup minutes, and scheduling adds the buffers around it, so
  a setup that is not a multiple of the facility's availability step no longer refuses a free time:
  R4-MODULE-BOUNDARIES-01, **Verified** `bookings.spec.ts` "DEC-029, POL-005 / SPK-SCHED-003
  (R4-MODULE-BOUNDARIES-01): …") and raises `enrollment.booking_request_pending`
  (owner `scheduler`); approval reserves, decline ends it. After payment the booking is
  `confirmed` only when every staff slot is covered, else `awaiting_staff` with
  `enrollment.booking_awaiting_staff` (owner `scheduler`); `workforce.assignment_changed`
  re-evaluates both ways. Hold expiry expires an unpaid booking and cancels its events; cancel
  releases what the state holds (a paid booking through the enrollment cancellation with the
  accepted consequence) and withdraws the staffing of exactly the occurrences it cancels: an
  occurrence that already started keeps its events, requirements and accepted assignments, so the
  work done can still be completed (SPK-SCHED-007); a held booking whose basket is in checkout answers 409
  `CHECKOUT_IN_PROGRESS`, and one whose basket is already paid but not yet confirmed 409
  `BOOKING_CONFIRMATION_PENDING`, before anything is written (§4.11). A booking follows its
  scheduling events (handler `enrollment.booking_follow_event` on every `scheduling.event_changed`
  but `created`, failure owner `scheduler`; the events are re-read, so a late or replayed change
  gives the same answer whenever it is handled): when none of its occurrences takes place any more
  (a closure, any cancellation) it is `canceled`, a held basket is released, its staffing
  exceptions are settled and, when money was taken or is moving,
  `enrollment.booking_canceled_by_schedule` (owner `finance_operator`) names the enrollment and the
  order so the consequence is decided under DEC-009 instead of executed. Every lost occurrence of a
  continuing booking, whether lost before or after its start, has its declared staffing withdrawn
  (requirements retired, as when the booking itself cancels it) and raises
  `enrollment.booking_occurrence_canceled` once (a resolved one is not raised again); the lifecycle
  job does the same before it completes a booking whose change notice is still on its way. The
  booking then lists only the occurrences that take place, each with its event and the resources
  scheduling holds for it, so `firstStart`, `lastEnd` and `occurrences` agree: a move or resize
  moves its times and a relocation (SPK-SCHED-009) names the new field on that occurrence and in
  the booking's resources, audited as `enrollment.booking_follow_schedule`; a lost occurrence is
  named in that audit and in its exception (marking it in the Booking response is a contract and
  client change, not made). When the booking's enrollment is cancelled while still pending (hold
  expiry, an abandoned checkout, a cancelled hold) nothing was paid, and both money exceptions are
  settled. A closure
  preview names the booker (`via: booking`) and the order a paid booking went through, and the
  booker is in the event's notice audience (`SESSION_AUDIENCE_IMPL`). Job
  `enrollment.booking_lifecycle` (failure owner `scheduler`): undecided requests expire at their
  start, an unstaffed booking that starts raises the critical `enrollment.booking_started_unstaffed`
  once per unstaffed episode (`started_unstaffed_at`, 0514; covered again clears it), ended
  bookings complete, a booking whose every occurrence was cancelled is never completed, and the
  equipment of live bookings is re-checked per facility (above). Reads:
  `GET /v1/offerings/{id}/booking-availability`, `/v1/me/bookings`, `/v1/bookings/{id}` (booker or
  staff; anyone else NOT_FOUND), `/v1/bookings` (staff). `BOOKING_QUERY_IMPL` is provided (IF-36).
- **Youth progression (ENR-14, SPK-YOUTH-005, SPK-YOUTH-006; owner Proposed).** Approved
  templates (program managers) name skill areas and an ordinal scale; the
  `assessments_template_guard` trigger refuses an unapproved template, an unknown skill area or a
  value off the scale. Program managers, or a coach accepted on the offering (IF-34), author
  assessments of enrolled participants; a program manager other than the author approves them
  (`assessments_reviewer_differs`): family rows are published, staff-only rows recorded, both then
  immutable; while submitted, the content the reviewer approves is fixed too
  (`assessments_submitted_content_fixed`, 0511). A correction is a new row
  (`correctsAssessmentId`) that requires `reason` (§4.9; stored as `correctionReason`, refused by
  `assessments_correction_reason` without one, and audited with the corrected id); an assessment
  has at most one live correction (`assessments_one_live_correction_idx`, 409 `ALREADY_CORRECTED`),
  so a later correction corrects the correction. A correction corrects the same observation: the
  same participant and offering, a template of the same program, the same skill area and the same
  visibility (400 `CORRECTION_MISMATCH`, also on edit and review; `assessments_correction_match`,
  0515), and an assessment of another offering answers as one that does not exist; another
  author's live draft is not named to a coach (409 `ALREADY_CORRECTED` with
  `correctedByAssessmentId: null`). `GET /v1/me/youth-feedback` shows only published family
  feedback that no published family correction replaces, and shared recommendations,
  never staff or review notes; one `youth_feedback` notice per published assessment or shared
  recommendation carries no staff content. A shared recommendation's content is fixed and a
  withdrawn one never changes (`progression_recommendations_content_fixed`, 0511), and neither
  is ever deleted: trigger `progression_recommendations_no_delete` refuses deleting any row past
  `draft` (0517, R2-SCHEMA-01; a draft was never shown to the family). **Verified**,
  `__tests__/youth-progression.spec.ts`.
  `GET /v1/participants/{personId}/assessments` is the staff view, decided from the caller's own
  scope and never from which assessment rows exist (GAPS-TRIAGE-04, §4.10): a program manager sees
  the offerings in their facility scope and always gets a page (empty when nothing is visible,
  whatever exists at other facilities); a coach accepted on an offering the participant is or was
  enrolled in (an enrollment once confirmed) gets a page of that offering's rows (others' submitted
  and later rows, their own drafts), empty before the first assessment; any other caller, and a
  coach asking about another offering, gets NOT_FOUND, as for a person who does not exist.
  **Verified**, `youth-progression.spec.ts` "GAPS-TRIAGE-04 / §4.10: …".
  A recommendation stores the read-only eligibility of the recommended offering and never holds
  capacity.

### Test doubles (`__tests__/stage3-doubles.ts`)

Stage-3 port members other work items implement (ID-01, ID-04, CMP-01, SCH-02, WRK-02, WRK-03;
CAT-02 booking terms) answer through their declared contract in these tests only while the real
member is still `declaredNotImplemented`; once merged the tests run against the real
implementation. Typed Package G scopes are written in the shape CAT-02 validates
(`__tests__/package-g-support.ts`); enrollment parses them again at the point of use
(`package-g/scopes.ts`) and refuses rather than guesses when they do not match.

## Policy defaults (proposed, pending operator decisions §6.6)

`enrollment.policy.ts` (`DEFAULT_ENROLLMENT_POLICY`): hold 10 minutes (DEC-027); waitlist offer 48
hours (engineering placeholder, DEC-006); an expired offer requeues at the end (DEC-006);
waitlist-first while anyone waits (DEC-006); an offer may be extended by 12 or 24 hours, at most
twice and 48 hours in all (`waitlistOfferExtension`, proposed, DEC-121); approval intents `join_team`, `create_team_entry`
(DEC-028); approval does not reserve capacity (DEC-029); household fulfillment all-or-nothing
(DEC-026); placement is staff-reviewed by league administration (DEC-031). Family calendar windows
are at most 120 days.

Reserving a place without paying is an open owner question; the defaults are configurable
(`deskReservation`, `maxUnpaidPlacesPerAccount`; see "Reserve in the app, pay at the front desk").

## Reserve in the app, pay at the front desk (SPK-REG-006, SPK-PAY-012) — verified

A family that cannot or does not want to pay in the app keeps the places its basket already holds
until a clear deadline (`POST /baskets/{id}/reserve-for-desk`) and gets a six-character code
(letters and digits that are not misread for one another). `services/desk-reservations.service.ts`
moves the expiry of the basket's holds to the deadline, so the ordinary hold expiry
(`enrollment.expire_hold`) releases the places; no second timer exists. The reservation ends with
its basket: `paid` when the basket is fulfilled, `released` when a person gives it up, `expired` at
the deadline. Capacity, eligibility and price are not touched: the desk takes the payment through
finance's usual quote and checkout.

- **Deadline** (`services/desk-reservation-deadline.ts`): the facility's closing time on its next
  open day, but never later than 24 hours before the first session the place is for. When that
  leaves less than an hour, closing time today or one hour, whichever is later, and never past the
  start of the first session. Closing time is scheduling's facility-wide operating hours
  (`operating_hours` without a resource), otherwise 21:00 facility time (SPK-SCHED-008). A basket
  with several places gets the soonest deadline; an existing longer hold (an accepted waitlist
  offer) is not shortened.
- **Limits:** an account holds at most 8 places it has not paid for, and reserves at most 4 of them
  for the desk; the refusal is `RESOURCE_CONFLICT` with detail code `UNPAID_PLACES_LIMIT`, the limit
  and the unpaid baskets. A hold that ran out no longer counts, even before the worker releases it.
  An account lock makes concurrent holds count each other. Places staff hold or reserve are not
  limited.
- **Refused:** a basket that is not held, that owes nothing, that waits for an approval, that is a
  rental or party booking, or that is already reserved.
- **Told to the family** by communications (`services/desk-reservation-notices.ts` there): the code
  and deadline when the place is reserved, one reminder before the deadline
  (`enrollment.desk_payment_due_soon`, written by the timer `enrollment.desk_reminder_due` only
  while the place still waits to be paid), and that it was released when the deadline passed or
  staff released it.
- **Settings** (environment, all optional): `ENROLLMENT_DESK_RESERVATIONS` (`on`/`off`),
  `ENROLLMENT_DESK_CLOSING_TIME` (`21:00`), `ENROLLMENT_DESK_RELEASE_HOURS_BEFORE_SESSION` (`24`),
  `ENROLLMENT_DESK_MINIMUM_MINUTES` (`60`), `ENROLLMENT_DESK_MAX_PLACES` (`4`),
  `ENROLLMENT_DESK_REMINDER_HOURS_BEFORE` (`24`; `0` sends none) and
  `ENROLLMENT_DESK_SHORT_REMINDER_HOURS_BEFORE` (`3`, when the deadline is within a day),
  `ENROLLMENT_MAX_UNPAID_PLACES` (`8`). The values are engineering defaults, **pending** the owner.
- **Verified** `__tests__/desk-reservations.spec.ts`,
  `services/desk-reservation-deadline.spec.ts` and finance's
  `__tests__/desk-reservation-payment.spec.ts`.

## Known gaps

- SPK-YOUTH-005/006 are implemented behind `youth_progression` with enrollment as **proposed**
  owner; templates, scales, family-visible feedback and recommendation inputs remain **pending**
  (DEC-003, DEC-054, DEC-055).
- **Pending on this branch, closed at integration:** the migration module's record-authority test
  (MIG-00) lists write routes statically, so the stage-3 routes decorated here
  (`@RecordAuthority`, `@NoRecordAuthority`) are reported until MIG-00 is merged; and
  `docs/api/openapi.json` is regenerated by the integrator, so the served-vs-documented parity test
  reports it stale on this branch.
- A booking's deposit (the first installment of the terms' `installmentPolicyKey`) is finance's
  checkout concern; enrollment records the terms version on the line (`policyReferences.
bookingTermsPolicyVersionId`). **Pending** finance (FIN) and DEC-073.
- Withdrawing staffing requirements on booking cancellation and the real requirement declaration
  are WRK-02's; on this branch they run through the test double only.
- `approvalReservesCapacity` (DEC-029) is configuration only; an approval never takes a hold.
  Deposit-before-approval workflows (DEC-030) are not supported.
- `join_team` and `create_team_entry` enrollments hold roster-place / team-entry capacity (a
  `join_team` line the offering's `roster_places` pools and the named team entry's `roster_places`
  pools). **Verified** (SPK-AT-002, `apps/api/src/__tests__/journeys/spk-at-002.spec.ts`): a
  `join_team` line is evaluated against competition's player eligibility for the entry
  (`ELIGIBILITY_PORT`, restricted reasons, source `team_entry`) before approval, quote or payment,
  and confirming a `join_team` enrollment places the player on the roster through
  `RosterPort.addRegisteredMember` in the confirming transaction (source `registration`; the audit
  records name each other). A refusal at confirmation fails the confirmation, so finance keeps the
  payment visible as `recovery_required`. Still open: `create_team_entry` creates no team entry;
  cancelling or transferring a confirmed `join_team` enrollment does not end its roster membership;
  payment on invitation or join-request acceptance follows the billing model (**Pending decision**
  DEC-008). Offerings carry no season, so a `join_team` line is not checked against the team
  entry's season.
- SPK-AT-009 (**Verified**, `__tests__/journeys/spk-at-009.spec.ts`): `SessionParticipants` answers
  who takes part in the catalog sessions behind scheduling events (live enrollments of the offering,
  live bookings of the session). It is communications' `SESSION_AUDIENCE_IMPL` (change notices reach
  those participants' guardians; that audience also keeps the bookings canceled with the session,
  `cancel_cause = 'session_canceled'`) and a closure impact contributor (customers, and the orders
  they paid through; live bookings only). After the cancellation, the session's bookings and
  waiters follow it (`enrollment.follow_session_canceled`, R2-JOURNEYS-01; each booked family gets
  enrollment's own `cancellation` notice), and the family calendar shows a booking whose session is
  no longer scheduled as canceled even before that follow-up has run. The audience is shared with
  communications' activity reminders, which only remind of published scheduling events: a session
  canceled directly in the catalog leaves its scheduling event (if it has one) as scheduling
  published it, so its reminder still reaches the session's participants (enrolled, and booked
  ones canceled with it); aligning that event is catalog's and scheduling's (proposed, not built
  here).
- Makeups are issued by staff, naming the originating session (`session_canceled`, `absence`) or
  policy event (`policy_event`), or as `manual` goodwill; automatic issue on
  `catalog.session_canceled` awaits the makeup rules (DEC-003). The session's own bookings and
  waiters do follow the cancellation (`enrollment.follow_session_canceled`, above); enrolled
  participants of a canceled term session keep their enrollment. Package-credit redemption
  (invariant 7 for packages) is enrollment's (ENR-11, above). Proposed, not built here: a
  closure-path case in the SPK-AT-009 journey (`apps/api/src/__tests__/journeys/spk-at-009.spec.ts`)
  with a package-paid pickup booking; the catalog path is verified in this module.
- Pickup organizer assignment (workforce) and attendance (entry) are other modules' records.
- The money side of a non-`none` transfer or cancellation consequence is finance's. Both are
  recorded here as facts (`cancellation_consequence`, `transfer_consequence`), and each also opens
  a `finance_operator` exception (`enrollment.transfer_consequence_pending`,
  `enrollment.cancellation_consequence_pending`, MONEY-04; **Verified**,
  `__tests__/transfer-consequence.spec.ts`). Finance registers `FINANCE_POLICY_IMPL`
  (`FinancePolicyAdapter`), which computes the consequence from the approved policy; nothing
  executes the refund, credit or charge automatically yet, and whether a charge keeps the new
  place pending until paid is pending DEC-009 (finance README, "Known gaps"). The consequence is
  computed from the enrollment's base price snapshot, not from what the order actually charged
  (discounts, fees): **pending DEC-009**.
- A `register` grant revoked while a basket is already held (the hold window) is not re-checked
  when finance starts the checkout; finance's own `pay` check over each participant applies there.
- **No payment path for a single session (GAPS-TRIAGE-01).** The finance checkout pays held basket
  lines that each carry an enrollment; a pickup, trial or makeup seat is never an enrollment
  (SPK-PLACE-004, SPK-YOUTH-003) and no checkout, order line or finalizer step takes a session
  booking. A booking that would owe money is therefore refused up front
  (`SESSION_PAYMENT_UNAVAILABLE`) instead of being held pending and left to expire unpaid. The
  rules a payment path would implement are **pending decisions**: pickup payment rules POL-045
  (applicability DEC-082) and trial rules DEC-003. Building it is a finance and enrollment change
  (a session-booking checkout target or basket line, an order line naming the booking, the
  finalizer confirming it through `EnrollmentPort.confirmSessionBooking`, compensation of a late
  payment); none of it exists. Free bookings, and bookings a package credit, a membership or a
  makeup redemption pays for, are unaffected. Waiting entries of a session queue whose seat became
  priced are removed when a place frees (offer generation), not when the price rule is created,
  and are not restored if the price returns to free (the family joins again).
- **No makeup waitlist (SPK-YOUTH-004).** A makeup seat is only redeemed, so a family whose
  eligible replacement session is full cannot wait for it (`MAKEUP_REDEMPTION_REQUIRED`). A
  makeup waitlist would need an entry bound to the entitlement it redeems (and a rule for which
  one, and for an entitlement that expires or is used while the entry waits); that is
  **proposed**, not built, and the makeup rules are **pending DEC-003**.
- `GET /v1/applications`, `/enrollments`, `/placement-requests` and every `/me/*` list are cursor
  pages; waitlist, session-booking and makeup lists still return one page.

## Kernel limitations worked around here

- Outbox handlers receive the dispatcher's transaction but not the kernel's transaction context;
  the module binds it with `runWithTransaction` so port reads go through it.
- Catalog's `SessionsService.list` reads through the root database, which waits forever for the
  single PGlite connection inside a transaction; sessions are read before or after transactions
  (`services/catalog-sessions.ts` refuses to run inside one).
- Competition's `RosterService.changeRoster` is called inside placement's transaction; its unit
  of work joins it (the kernel's `UnitOfWork.run` is reentrant).

## Stage-3 integration notes — verified 2026-10-29

- A booking's deposit is now quoted by finance from the approved installment policy its terms name
  (finance README, "Stage-3 integration fixes"; journey `spk-cond-003-rentals.spec.ts`): the
  earlier "**Pending** finance (FIN)" note is resolved; DEC-073 (the deposit rule itself) is still
  **Pending decision**.
- Booking staffing requirements are declared and retired through workforce's implementation
  (WRK-02), not the test double: the earlier "test double only" note is resolved (journey
  `spk-cond-003-party-booking.spec.ts`: an expired hold retires the requirement, which leaves Today
  and the uncovered-assignments report).
- The module now imports `SchedulingModule`, `CommunicationsModule`, `WorkforceModule` and
  `FacilitiesModule` (bookings, notices, staffing, equipment); the record-authority classification
  and OpenAPI parity notes above were closed at integration (both tests pass).
- Journeys over this module: `spk-cond-001` to `spk-cond-003`, `capability-switches`,
  `spk-reg-008-waitlist-offer`, `spk-youth-005-progression`, `spk-at-023-interrupted-payment` in
  `apps/api/src/__tests__/journeys/`.

## Park UI overview reads (docs/design/park-ui-redesign.md) — verified

Read-only (no idempotency key), in `services/enrollment-overview.service.ts`; tests in
`__tests__/park-ui-overview.spec.ts`. Contracts in `packages/contracts/src/api/enrollment-overview.ts`.

- `GET /v1/offering-enrollment-summaries?offeringIds=` (at most 100):
  `enrollment.read_enrollment_summary` (READERS), decided per offering facility; the others are
  listed in `unavailableOfferingIds` with unknown ids. Per offering: confirmed and pending
  enrollments by whole-year age on the eligibility reference date (null = no date of birth; no
  bands, DEC-003 pending), required-form completion (catalog `acknowledgedSubjects`), waiting and
  offered waitlist entries. Counts only (§4.14).
- `GET /v1/waitlist-queue?status&offeringId&facilityId&participantPersonId`:
  `enrollment.manage_waitlist`, narrowed to the managing roles' facilities; newest first, each with
  its offering and open offer, plus `counts` over the filter.
- `GET /v1/participants/{personId}/activities`: `enrollment.read_participant_activity` (staff roles
  holding both read_enrollment and entry's read_attendance, the participant, a guardian with
  `view`; protected NOT_FOUND otherwise). Each enrollment with its last 8 started sessions and the
  effective attendance from entry's `ATTENDANCE_PORT`, resolved lazily through `ModuleRef` (entry
  imports this module, so the port file is imported directly, never entry's index). Without entry
  in the application, `attendance` is null. People merged into the participant are included.
- `GET /v1/me/offering-suggestions?participantPersonId=`: for someone the caller may register
  (`enrollment.apply` customer subjects; protected NOT_FOUND otherwise). Published (not paused)
  offerings ending today or later whose program age band contains the participant's age on the
  offering's reference date, excluding offerings with a live enrollment or waitlist entry. Age is
  the only input; `basis: date_of_birth_unknown` when none is recorded. Not an eligibility decision.
- `GET /v1/offering-availability?offeringIds=` (at most 20): places left (capacity minus committed
  and held) of the tightest active offering-level pool; published offerings for anyone of the
  organization, unpublished ones for staff with `enrollment.read_capacity` there.

## Required waivers at registration and on rosters (SPK-REG-011, proposed amendment PA-01)

**Proposed**, behind the capability `liability_waivers` (DEC-095; off by default). Enrollment owns
no waiver data: it asks the catalog policy port (`PolicyPort.waiverFindings`) and maps the answer.

- **Registration** (`services/registration-evaluator.ts`,
  `eligibility/registration-eligibility.ts`): for each waiver family the offering requires
  (`OfferingSnapshot.requiredWaiverKeys`) a missing or lapsed waiver becomes a reason
  `waiver_missing` or `waiver_lapsed` whose severity is the approved waiver rule: a warning leaves
  the application eligible; a block makes it ineligible until the waiver is accepted or a permitted
  override is recorded for the offering (then it is a warning that says so). **Verified**
  `__tests__/registration-waivers.spec.ts`, `eligibility/registration-eligibility.spec.ts`.
- **Roster readiness** (`services/competition-forms-check.ts`, competition's FORMS_CHECK_IMPL): the
  season's registration offering's required waivers are judged for the whole roster in one port
  call; findings carry the count only and the severity of the rule (`warning` or `blocking`).
  **Verified** `__tests__/registration-waivers.spec.ts`,
  `services/competition-forms-check.spec.ts`.
- **Who needs a waiver now** (`services/current-participation.ts`, catalog's
  CURRENT_PARTICIPATION_IMPL): the offerings of a person's pending and confirmed registrations,
  open applications and trials without a date; and of their booked sessions and rentals that are
  not over, their places reserved to be paid at the desk, and each team they play for (the season's
  registration offering, until the season ends). Records merged into one person count together
  (SPK-IAM-007). Catalog answers `needed` from them, and the app asks a family only for what is
  needed. **Verified**
  `__tests__/registration-waivers.spec.ts`, `__tests__/booking-rosters.spec.ts`.
- With the capability off the port returns nothing, so neither caller evaluates or shows anything
  and the form behaviour is unchanged (**Verified**, same files).

A rental's booker is the participant of the booking's registration, so a waiver the rental
offering requires and whose rule blocks must be accepted by the booker before booking. That is this
section's rule, not the roster's.

## Rental-group rosters (SPK-COND-005, proposed amendment PA-09): proposed, behind `rental_rosters`

**Proposed.** Not part of the master specification until accepted
(`docs/package-a/proposed-specification-amendments.md`, DEC-103). Built ahead of the decision and
off until a system administrator turns the capability `rental_rosters` on. What the code does with
it on is **Verified** by `__tests__/booking-rosters.spec.ts`.

A rental booking (one booking row also covers a standing weekly series) may have a group roster:
the people the renter brings. `services/booking-rosters.service.ts`, beside
`services/bookings.service.ts`; tables in migrations `0530_enrollment_booking_rosters.sql` and
`0531_enrollment_booking_roster_acceptance.sql`:

- `booking_roster_members`: a person, or an invited contact with no record yet; `invited`,
  `joined` or `removed`. One live row per booking and person, and one open row per booking and
  contact, are partial unique indexes. A row's booking never changes and its person is named once;
  the lifecycle only moves forward (transition guard); rows are never deleted.
- `booking_roster_invitations`: the invitation behind an invited row (token hash, expiry;
  `pending` then `accepted`, `declined`, `revoked` or `expired`), modelled on `team_invitations`.
  One pending invitation per roster row; nothing about who was invited can be rewritten. An
  accepted invitation records who joined (`accepted_for_person_id`), who acted
  (`accepted_by_person_id`) and in what capacity (`accepted_as`: `self` or `representative`;
  `legacy` only for rows accepted before migration 0531, whose capacity was never checked).
- Lifecycles: `BookingRosterMemberMachine` and `BookingRosterInvitationMachine`
  (`enrollment.state-machines.ts`).

| Route                                                     | Who                                                                                                                                | Needs the capability |
| --------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- | -------------------- |
| `GET /v1/bookings/{id}/roster`                            | the renter; staff at the facility; anyone else 404                                                                                 | no                   |
| `POST /v1/bookings/{id}/roster`                           | staff (anyone); the renter or a joined member, for themselves or someone they may register                                         | yes                  |
| `POST /v1/bookings/{id}/roster/invitations`               | staff (a contact, or any active person); the renter (a contact, or themselves or someone they may register)                        | yes                  |
| `POST /v1/bookings/{id}/roster/members/{memberId}/remove` | the renter; staff; the member or someone who may register them                                                                     | no                   |
| `GET /v1/me/booking-roster-invitations`                   | the open invitations that name the signed-in person or someone they may register                                                   | no                   |
| `GET /v1/booking-roster-invitations/{id}`                 | the person it names or someone who may register them; the renter; staff                                                            | no                   |
| `POST /v1/booking-roster-invitations/{id}/open`           | the holder of a contact invitation's token (token in the body; a read)                                                             | no                   |
| `POST /v1/booking-roster-invitations/{id}/accept`         | the person it names or someone who may register them (no token); or a contact invitation's token holder, for themselves or a child | yes                  |
| `POST /v1/booking-roster-invitations/{id}/decline`        | the person it names or someone who may register them; or a contact invitation's token holder                                       | no                   |
| `POST /v1/booking-roster-invitations/{id}/revoke`         | the renter; staff                                                                                                                  | no                   |

- Only a live rental has a roster that can be added to (`ROSTER_RENTAL_ONLY`, `BOOKING_NOT_LIVE`);
  an ended booking's roster stays readable.
- The roster read carries each joined member's waiver status for the rental offering's required
  waiver families, from `PolicyPort.waiverStatuses` (the worst when several are required):
  `current`, `lapsed`, `missing`, or `not_evaluated` when liability waivers are off, the offering
  requires no waiver, the row has not joined, or the row is removed. `waiver.state` says which.
- **Whose person may be named, shown and joined** (security review M-1 and L-1, 2026-11-14;
  **Verified** by the `whose person may be named, shown and joined` tests and the migration 0531
  database test):
  - A renter or member names a person by reference only when that person is themselves or
    someone they hold registering authority for (`CustomerScope.subjectIds`, the rule a
    registration uses; a staff role held elsewhere never widens it), when adding and when
    inviting. Any other reference, whether or not it names anybody, gets one answer
    (`ROSTER_INVITE_BY_CONTACT` when inviting, `ROSTER_INVITATION_REQUIRED` when adding) and no
    lookup is made. Everybody else is invited by contact. Staff name any active person.
  - A person's details are theirs until they join. A row that has never joined (`invited`, or
    removed before joining) shows no display name and no waiver status to any reader, and nothing
    is read about its person. Its person reference is returned only to staff and to a reader who
    may act for that person; the renter sees the contact they typed, or only that somebody is
    invited. The same holds for the invitation a renter reads or withdraws: when staff invited
    somebody by name, the renter's answer carries no `recipientPersonId`.
  - An invitation that names a person joins that person and nobody else, and is read, accepted
    and declined only by that person or by somebody who may register them. Its token is neither
    needed nor enough. A contact invitation is opened and answered by the holder of its token and
    joins the signed-in caller or a child they may register; the roster row becomes that joiner.
  - The database refuses an acceptance that joins somebody other than the person named
    (`booking_roster_invitations_named_joiner`), that misstates whether the acting person is the
    joiner (`booking_roster_invitations_capacity`), or whose roster row is not joined as the
    recorded joiner (`booking_roster_invitations_joiner`, a trigger). Whether a representative
    holds registering authority is a relationship fact of the identity module: the service checks
    it inside the unit of work and the audit record names the actor.
  - The token is returned once and is not kept with the idempotency record
    (`@Idempotent({ withhold: ['token'] })`); a replay answers `IDEMPOTENCY_SECRET_WITHHELD`. A
    token is read from a request body only (`POST .../open`, `accept`, `decline`), never from a
    query string, and is compared in constant time. Those three routes count against the
    `invitations` rate limit per client address, like account, staff and team invitations
    (**Verified**: `booking-rosters.spec.ts`, "…share the `invitations` limit per address").
- **A missing waiver is shown and never blocks the booking** (the assumed default; **Pending
  decision** DEC-103). Nothing in this service reads or changes the booking's state.
- **Being on a roster grants nothing else.** The service writes only its two tables: no
  enrollment, entitlement, hold, team entry or roster membership, and no module subscribes to its
  events (`enrollment.booking_roster_changed`, `enrollment.booking_roster_invitation_created`).
  **Verified**: the requirement test counts the other records and the event handlers.
- Capability off: adding, inviting and accepting answer ACCESS_DENIED `CAPABILITY_DISABLED`;
  every read, and declining, revoking and removing, keep working.

**Deviations from the team invitation model, and known gaps:**

- An invitation that names a person is accepted by that person signed in (or by somebody who may
  register them), without the token: signing in proves who they are. The token is required only
  for an invitation to a contact, and does nothing for one that names a person. No messaging
  channel delivers tokens (DEC-012, DEC-062), so the inviter is shown the token once and passes it
  on.
- A renter cannot name another adult by reference, so a known adult is invited by contact, or by
  staff. **Pending decision** (DEC-103): whether a renter should be able to find and name people
  they already share a team or a household with.
- A contact invitation is accepted by whoever holds its token; the contact is **not** matched
  against a verified contact point of the acceptor (a team invitation is). A roster grants nothing,
  so the exposure is a name on a list the renter can remove. **Proposed** to match the contact
  once delivery exists.
- Invitations expire lazily: an attempt to accept past the expiry records it; reads show `expired`
  meanwhile. There is no periodic job, so an unanswered expired invitation keeps its roster row
  `invited` until somebody removes it.
- The invitation expiry default (14 days) is an engineering default, **Proposed**.
- The renter and staff see joined members' display names, children included. **Pending decision**
  (DEC-103, with J1 and D18) whether a renter should see a child's name or only "a child of ...".
  Staff see no name on an invited row either; the person record is where staff read a name.
- How regular renters are billed (I2) is not touched by this amendment.

## Tiers, days, add-ons and uniforms of a registration (PA-03, PA-07): implemented behind capability switches

SPK-PAY-014 (price tiers and add-ons, capability `price_tiers_addons`, DEC-097) and SPK-REG-012
(uniforms, capability `uniforms`, DEC-101) are **Proposed** requirements
(`docs/package-a/proposed-specification-amendments.md`); each is off for an organization until its
capability is turned on. What the code does is **Verified** by the tests named; the values the
amendments leave open are **Pending decision**.

**Verified** (`__tests__/registration-extras.spec.ts`, also under PostgreSQL; the camp journey
`apps/api/src/__tests__/journeys/facility-camp.spec.ts`; migrations
`0521_enrollment_registration_selections.sql`, `0522_enrollment_basket_line_addons.sql`,
`0523_enrollment_uniform_orders.sql`):

- `POST /v1/baskets/{id}/lines` accepts `priceTierId`, `selectedSessionIds`, `addons`
  (`{ addonId, sessionIds? }`) and `uniform` (`{ offeringUniformId, size }`). A field of an
  amendment whose capability is off is refused inside the unit of work (ACCESS_DENIED
  `CAPABILITY_DISABLED`); a line without them is added, held and completed exactly as before.
  `services/registration-extras.ts` validates the choices against catalog's `PRICING_PORT`:
  - exactly one tier applies: while the effective rule has tiers, a line names one of them
    (`TIER_REQUIRED`, `TIER_NOT_OFFERED`), that can still be bought (`TIER_NOT_AVAILABLE` after its
    deadline), with a day selection within its bounds (`TIER_SESSION_COUNT`,
    `TIER_ATTENDS_ALL_SESSIONS`) of sessions of the offering that are scheduled and have not
    started (`SESSION_NOT_SELECTABLE`);
  - an add-on is an active add-on of the offering (`ADDON_NOT_OFFERED`), named once, with sessions
    exactly when it is selected per session (`ADDON_SELECTION_SHAPE`), each a session the
    participant attends (`ADDON_SESSION_NOT_SELECTED`);
  - a uniform is the offering's active uniform in one of its sizes (`UNIFORM_NOT_OFFERED`,
    `UNIFORM_SIZE_NOT_OFFERED`), and a required uniform must be chosen (`UNIFORM_REQUIRED`);
  - a line with a tier, add-ons or a uniform is for one participant (`QUANTITY_ONE`).
- `BasketLine` carries `priceTierId`, `selectedSessionIds` (null: every session), `addons` (name,
  price each, sessions, quantity) and `uniform` (name, size, price, `returningHolderFree`,
  `heldUniformOrderId`). The tier and the selection are copied to the enrollment the line becomes
  and never change afterwards.
- **Price estimate** (the debt Track A reported, closed here): the price snapshot of a basket line
  and of an enrollment gains `estimate` when the line is not a plain term price. It is worked out
  from the same facts a quote uses, in the quote's order (tier, member price, per-session
  multiplication): the tier named on the line, the participant's membership through this module's
  ledger (`MembershipPricing`), and the sessions still to attend through
  `PRICING_PORT.remainingSessions`. `Basket.subtotalMinor` sums the estimate (or the base price),
  the add-ons and the priced uniform. A plain term line stores the snapshot exactly as before (no
  `estimate`). A basket with a priced add-on or uniform never completes without the checkout
  (`PAYMENT_REQUIRED`). A cancellation or transfer preview passes the estimate, not the base
  price, where the enrollment has one.
- **Capacity**: while the effective rule lets some customers choose days, every line with a tier
  holds the session pool of each session it attends (`ensureSessionPool`), so a full-week place
  and a single day share that day's seats and a participant counts only on the sessions selected;
  a line of chosen days takes no place in the offering-wide pool. Add-on capacity is its own pool
  (`capacity_pools.scope_type = 'addon'`, `scope_session_id` for an add-on limited per session,
  no offering, `CapacityService.ensureAddonPool`), held and committed with the line like any other
  pool. Twelve concurrent holds for the last place of an add-on yield exactly one.
- **Uniform orders** (`services/uniform-orders.service.ts`, `UniformOrderMachine` in
  `packages/contracts/src/state-machines.ts`): holding a line orders its uniform (`ordered`);
  confirming the registration makes it `paid` (a uniform that is not charged records no price);
  canceling a registration cancels a uniform not yet handed over. `GET /v1/uniform-orders`
  (`?offeringId=` and/or `?teamEntryId=`, staff, `enrollment.read_uniform_orders`) lists size, paid
  state and hand-over with the participant's name. `POST /v1/uniform-orders/{id}/hand-over` and
  `POST /v1/uniform-orders/{id}/hand-over-corrections` (`enrollment.hand_over_uniform`, capability
  `uniforms`) record who handed it over and when, and undo that only by a correction with a
  reason; both write the append-only `uniform_handover_events`, the audit log and
  `enrollment.uniform_order_changed`. The list stays readable with the capability off. The two
  hand-over commands answer a caller who may not hand uniforms over at the order's facility (a
  customer, the family itself included, or staff without the role or the scope) exactly as they
  answer an unknown order (`errors.protectedNotFound`, §4.10; security review L-5; **Verified**
  in `__tests__/uniform-orders-visibility.spec.ts`).
- `SESSION_ROSTER_PORT` (`services/session-roster.ts`, for the entry module):
  `expectedAtSession(organizationId, offeringId, sessionId)` names the participants of confirmed
  registrations whose selection includes the session, each with the add-ons bought for that day;
  `bookedAtSession(organizationId, sessionId)` names the people with a confirmed booking of the one
  session (the desk's printed list needs both).
  `SessionParticipants` (session notices, closure previews) applies the same selection.
- The database refuses: a tier of another offering on a line or an enrollment; a day selection
  without a tier, empty, with a day listed twice, or with a session of another offering; a tier or
  selection changed after it was written; an add-on of another offering, in the wrong shape, twice,
  or for a session outside the participant's selection; an add-on selection rewritten, or removed
  from a decided line; an add-on pool beyond its capacity, without an add-on, or a second pool for
  the same add-on and session; a uniform of another offering or in a size it does not come in; a
  second live uniform order for the same participant and offering; a uniform order moved against
  its machine, handed over without a recorded hand-over, or changed in what it ordered; a hand-over
  event rewritten or deleted, corrected twice, or corrected without a reason; every such record
  pointing at another organization.

**Proposed** (assumed defaults): tiers and add-ons are set per offering and exactly one tier
applies; the purchase instant a tier deadline is checked against is the instant of the command
(and of the quote) (**Pending decision** DEC-097). No stock is counted and a returning participant
who holds the current uniform is not charged again where the offering says so (**Pending
decision** DEC-101).

Known limits:

- A canceled session of a day selection is not followed here (nothing re-prices a purchase; the
  refund and credit policy, DEC-009, is not built). A transfer moves the place only: its add-ons
  and uniform stay with the original registration and finance reviews the money.
- A selection of chosen days on an offering that has no `seats` or `session_seats` capacity unit
  holds no pool at all (quality review n-7, not changed).
- A team season's uniform is the uniform of the league offering its teams register through; the
  list by team reads the team entry recorded on the basket line. Nothing is stored on the season.

## Tiers, days and uniforms on every path into an enrollment (quality review of 2026-11-14)

Findings M-1 to M-4 and M-8 of `.10x/reviews/2026-11-14-qa-report.md`. SPK-PAY-013, SPK-PAY-014
and SPK-REG-012 stay **Proposed** requirements behind `per_session_pricing`, `price_tiers_addons`
and `uniforms`; with the capabilities off every path below behaves as before
(`__tests__/selection-paths.spec.ts` "with the capabilities off…", and the earlier capability-off
tests). What is described is **Verified** by the tests named, on PGlite and on PostgreSQL 16.

**The sessions an enrollment attends are one rule** (`services/attended-sessions.ts`, exported from
`index.ts`): every session of the offering when no day selection is stored, the selected sessions
otherwise. `Enrollment` states `priceTierId` and `selectedSessionIds`. Readers, all through that
function: the attendance list (`session-roster.ts`), the notice and reminder audience and the
closure impact (`session-participants.ts`, which communications reads through
`SESSION_AUDIENCE_PORT`), the family calendar, a participant's recent attendance
(`enrollment-overview.service.ts`), the session a makeup replaces (`makeups.service.ts`), session
capacity (`CapacityService.seatRegistrations`), and in the entry module the arrival checks and
the pass scan. **Verified**: `services/attended-sessions.spec.ts`, `selection-paths.spec.ts`
("the family calendar shows only the sessions the participant attends"),
`entry/__tests__/arrival-days.spec.ts`.

**The waiting list of an offering sold by tier** (migration 0524). `POST /v1/waitlist-entries`
takes `priceTierId`, `selectedSessionIds`, `addons` and `uniform` with the rules of a basket line
(`RegistrationExtras.resolve`). The entry waits on the pools its selection needs
(`RegistrationExtras.selectionPools`: the seat pool of each session attended, the offering-wide
pools unless days were chosen, the pool of each limited add-on) and is refused with
`CAPACITY_AVAILABLE` only when each of them has a free place and nobody waits on one of them. An
offer holds a place in each of those pools; offers follow the queue order, an entry that asked for
a tier and cannot be served is passed over and keeps the pools it waits on, and an entry that
names no tier once the offering is sold by tier, or whose selection can no longer be bought,
leaves the queue with a notice (`removal_reason` `tier_required`, `selection_not_available`).
Accepting opens a basket line with the tier, days, add-ons and uniform and holds it; a pool the
selection needs that the offer did not hold (a session scheduled since) is held then.
"Waitlist first" (DEC-006) counts who waits on a pool the new registration would take a place in,
once somebody in the queue asked for a tier; before that, everyone waiting, as before.
**Verified**: `selection-paths.spec.ts` (two tests, and the database refusals of 0524),
`finance/__tests__/selection-paths-money.spec.ts` (the accepted line is quoted by its tier and
paid).

**One check where an enrollment is created.** `EnrollmentsService.createPending` is the only place
an enrollment row is written; it calls `RegistrationExtras.assertComplete`: while the price rule in
effect has tiers the registration names one (`TIER_REQUIRED`), and a required uniform was chosen
with a size (`UNIFORM_REQUIRED`). `details.nextAction` says what to do: `choose_price_tier`,
`choose_uniform_size` (the command can name it), `remove_line_and_choose_tier`,
`remove_line_and_choose_uniform_size` (a basket line added before the offering changed),
`name_tier`, `register_in_basket` (a transfer). A basket hold, a waitlist acceptance
(`AcceptWaitlistOfferRequest.uniform` for an entry that recorded none), a trial conversion
(`ConvertTrialRequest` takes the choices) and a transfer pass it. A rental or party booking is
not a participant's registration and is not checked. Free-agent placement creates no enrollment
(the registration it places was created through a basket), so it needs no check of its own.
**Verified**: `selection-paths.spec.ts` (trial conversion; "a line added before the offering
required a uniform…"; the transfer test).

**Session seats count everyone who attends** (migration 0525). Where the price rule lets customers
choose days, and where the offering has no `session_seats` and its sessions so use its places, a
session's seats are shared by everyone who attends that day: a full class has no seat for a makeup,
a trial or a pickup booking (`youth.spec.ts`: "nor on a class that is full"). An offering with
`session_seats` keeps those beside the places it sells. A session that uses the offering's places
follows them: its pool starts as they stand and changes with the catalog limit, the staff count
and a place given by staff, except where staff set that day's pool themselves
(`CapacityService.followPlaces`, `session-seats.spec.ts`). Nobody books a session they are already
registered for (`ALREADY_REGISTERED_FOR_SESSION`), so a makeup or a package credit is never spent
on it; a child who booked a day and registers afterwards takes one seat that day. A registration
for the whole class is not refused because of a makeup already booked: once it is confirmed
everybody is counted and `enrollment.capacity_below_commitments` tells program staff of a session
over its seats (`enrollment.count_session_seats`). Before a seat of a
session pool is reserved (a basket hold, a waitlist entry and its offer, a transfer, a pickup,
trial or makeup booking), every live enrollment of the offering that attends the session and has
no place in its pool is committed to it, under the locks of the offering's pools
(`CapacityService.seatRegistrations`, called by `RegistrationExtras.selectionPools` and
`reconcileSessionSeats`). Why this and not a migration that backfills or a count derived from
enrollments: a rule with a tier of chosen days can be added to an offering at any time after a
migration ran, so a one-time backfill cannot be the mechanism, and a count read from enrollments
would move the guarantee out of the pool row, where the check constraint
`capacity_pools_within_capacity` enforces it under concurrency. The pool row stays the ledger;
`allocations_one_per_enrollment_idx` (0525) is the database's refusal of counting one enrollment
twice in one pool. A session already over its seats when days start to be sold keeps everyone on
its pool (capacity is kept at what is used) and raises the operational exception
`enrollment.capacity_below_commitments` for program staff. **Verified**: `selection-paths.spec.ts`
("add a single-day tier to a half-sold camp…", "eight concurrent holds…" under PostgreSQL and
PGlite, "a session that is already over its seats…", "the database refuses a second active
allocation…").

**A transfer names the tier and days and stores its price.** `TransferEnrollmentRequest` and the
transfer preview take `priceTierId` and `selectedSessionIds`; the new enrollment stores them, sits
on the pools of that selection, and stores the price worked out from the tier, the member price
and the sessions counted at the transfer (`PriceSnapshot.estimate`, through
`RegistrationExtras.priceSnapshot`), so a later cancellation is a share of that price and never of
the rule's base price. A transfer into an offering that requires a uniform is refused
(`UNIFORM_REQUIRED`, `register_in_basket`): a transfer has no basket line a uniform could be
charged on. **Verified**: `selection-paths.spec.ts` (the transfer test),
`finance/__tests__/selection-paths-money.spec.ts` (transfer then cancellation: half of 168.00,
not of 24.00).

**Proposed** (assumed, no decision recorded): an entry is passed over rather than blocking the
queue when it waits for other pools; an entry whose selection can no longer be bought is removed
rather than held; the price a transferred place is later canceled on is the price it was moved in
at, whatever finance decides about the transfer itself (**Pending decision** DEC-009). Not built:
the staff and customer transfer screens do not choose a tier or days (the API answer says to
register in a basket where they cannot), no staff screen converts a trial, and the staff waitlist
screen does not show what an entry waits for.

## Waitlist offer rules (SPK-REG-013, proposed amendment PA-19): proposed, behind `waitlist_offer_rules`

**Proposed.** Not part of the master specification until accepted
(`docs/package-a/proposed-specification-amendments.md` PA-19 part 1, DEC-121). Built ahead of the
decision and off until a system administrator turns the capability `waitlist_offer_rules` on. What
the code does is **Verified** by `__tests__/waitlist-offer-rules.spec.ts` (PGlite and
`TEST_DATABASE_URL`). `services/waitlist-offer-rules.service.ts`; migration
`0532_enrollment_waitlist_offer_rules.sql`.

- **Extend an offer** (`POST /v1/waitlist-offers/{id}/extend`, `enrollment.extend_waitlist_offer`:
  program, league and general managers, system administrators). `hours` must be a step of the
  policy (12 or 24), at most `maxExtensions` times (2) and `maxTotalHours` in all (48) per offer;
  the row keeps `extension_count` and `extended_minutes` and the bound is checked against them.
  The offer keeps its place: every hold it owns moves to the new expiry in the same unit of work
  (`CapacityService.reassignHold`, which sets the new expiry timer; the earlier timer finds the
  hold not yet due). Refused: switch off (ACCESS_DENIED `CAPABILITY_DISABLED`), a step the policy
  does not allow (VALIDATION_FAILED `EXTENSION_STEP_NOT_ALLOWED`), a limit reached
  (RESOURCE_CONFLICT `OFFER_EXTENSION_LIMIT`), an offer no longer open (INVALID_TRANSITION), an
  offer already past its expiry (CAPACITY_UNAVAILABLE; it is not revived). Audited
  (`enrollment.extend_waitlist_offer`); `enrollment.waitlist_offer_extended` composes the family's
  "More time to decide" notice. The family itself cannot extend its own offer.
- **Offer the next family by itself** (`GET`/`POST /v1/waitlist-settings`, table
  `waitlist_settings`, one row per organization). Read by staff readers
  (`enrollment.read_waitlist_settings`); changed, with a reason, only by a general manager or
  system administrator (`enrollment.change_waitlist_settings`). **It is on unless they turn it
  off**: SPK-REG-008's offer generation has always offered a freed place by itself, so "no row"
  and "switch off" both mean exactly that. Off pauses `enrollment.offer_waitlist`: a freed place
  (expired, declined or withdrawn offer, cancellation, refund that cancels the enrollment) waits,
  still closed to anyone who did not queue (`waitlistFirst`), until staff offer it with the
  existing command (`POST /v1/waitlist-entries/{id}/offer`, same order and checks). Turning it on
  again, or switching the capability off while paused, enqueues `enrollment.capacity_released`
  for every pool with a free place and someone waiting, so the same handler offers them.
- **Never two live offers for one place** is the database's job and unchanged: one hold per offer
  (`waitlist_offers_hold_idx`), one open offer per entry (`waitlist_offers_open_idx`) and
  `capacity_pools_within_capacity` (`committed + held <= capacity`). The spec file proves each
  rejection with direct statements and that a replayed `capacity_released` makes no second offer.

**Pending decision** (DEC-121, with DEC-006): whether offers may be extended at all, the steps,
count and total, who may extend, and whether an organization may pause automatic offers. Not
built: a per-offering setting; a reminder to staff about places waiting while paused (the staff
waitlist screen lists them).

## A booking made from a slot hold (SPK-SCHED-011, proposed amendment PA-18)

`POST /v1/bookings` accepts `slotHoldId`: the scheduling module's hold on the space and time the
staff member is booking. `BookingsService.create` calls `SlotHoldsService.consume` in the same unit
of work, before the booking's own reservation is placed, so the hold's physical units are freed
for the booking and nobody else can take the slot in between; a failure later in the command rolls
the consumption back with it. Only the holder may consume a hold, only for the space it is on
(`HOLD_SPACE_MISMATCH`) and only for a booking whose first occurrence lies inside the held time
(`HOLD_RANGE_MISMATCH`; a weekly series takes its later occurrences like any booking without a
hold). An offering whose booking terms say `request` refuses `slotHoldId` (VALIDATION_FAILED
`HOLD_NOT_FOR_REQUEST`): a request reserves nothing until it is approved (DEC-029), so consuming
the hold would leave the slot open to anybody; the hold stands and the request is sent after the
hold is released. In every refusal the hold is unchanged. Scheduling owns the hold's rules (its
README, "Slot holds"). **Verified**: `__tests__/bookings.spec.ts` ("PA-18 …", three tests).
