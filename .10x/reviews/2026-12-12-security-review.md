# Security and correctness review: park-redesign-2, lanes A to D (commits `6640d9c0..28ff3a8d`)

Scope: `apps/api/src`, `packages/db/migrations`, `packages/contracts/src` for the four lanes and
core migrations 0021 to 0024; a targeted look at the clients for link and HTML rendering.
Method: reading only. No test was run and nothing in the repository was changed. Every finding
below was confirmed in the code unless it sits in the "Unverified" list. Paths are relative to
`/home/user/LasVegasSportsPark`.

No critical or high finding. Five medium, the rest low.

---

## Findings, most severe first

### 1. Medium: a slot hold consumed by a request-mode booking frees the slot with nothing reserved

- `apps/api/src/modules/enrollment/services/bookings.service.ts:784-792` (consume) and `:852-874`
  (the `confirmationMode === 'request'` branch);
  `apps/api/src/modules/scheduling/services/slot-holds.service.ts:321-368` (`consume`).
- `BookingsService.create` consumes the hold first (status `consumed`, its `reservation_units`
  released), then branches. For an offering whose booking terms say `request`, the booking is
  inserted `requested` and "nothing is held before approval". The conflict check in that branch
  reads through the same transaction (`executorFor`), sees the hold's units already released and
  passes. The result: the hold is gone, recorded as consumed by a booking that reserves nothing.
- `consume` also checks only that the hold's resource is one of the booking's `resourceIds`; it
  never compares the hold's range with the booking's times.
- Scenario: the desk holds Field 2, Saturday 3 to 4 pm, for a party whose terms are `request`, and
  books from the hold. The hold ends at once; a colleague or a customer books Field 2 at 3 pm a
  minute later; the scheduler's approval of the first booking then fails on a conflict. The hold
  promised exactly the opposite. The existing test (`bookings.spec.ts:1347`) covers the instant
  mode only.
- Fix: in the request branch either refuse `slotHoldId` (a hold cannot back a request) or leave
  the hold standing; and require the booking's occurrence to lie inside the hold's range before
  consuming.

### 2. Medium: a pay-time plan whose first charge is declined or unknown is never collected or escalated

- `apps/api/src/modules/finance/services/pay-time-plans.service.ts:251` (fee canceled), `:343-354`
  (first attempt), `apps/api/src/modules/finance/services/installments.service.ts:442-463`
  (`assertPlanCollectable`), `:675-698` (`collectDue` filter).
- Choosing a plan cancels the fee and creates N installment obligations in one transaction; the
  provider is called afterwards. If that first charge is declined, the plan stays `active`, the
  worker never touches sequence 1 (`FIRST_INSTALLMENT_PAID_BY_PAYER`) and skips every later
  installment while the first is unpaid (`FIRST_INSTALLMENT_UNPAID`). No `installment_failed`
  event, no retry, no finance exception, no default. The notices for the later installments
  ("we will charge your card on…") are still scheduled although nothing will be charged.
- Scenario: a payer with a fee due today saves a card that declines (the fake's
  `seti_fake_declines`, or any real card over its limit) and chooses 3 installments. Nothing is
  paid; two thirds of the debt now carry due dates 30 and 60 days out; nobody on staff is told.
  The saved card also cannot be removed any more, because the database guard
  `payment_methods_in_use_by_plan` holds while the plan is `active`, which is now forever.
- The module README lists "undoing a plan whose first charge was declined" as not built, so this
  is a known gap, but it is reachable by any payer once the switch is on.
- Fix: when the first attempt ends `failed`, either cancel the plan and restore the fee in the
  outcome handler, or record it as an installment failure (retry, exception, eventual default)
  like any other; do the same for an `unknown` that reconciles to failed.

### 3. Medium: the safeguarding review of family and coach messages ignores facility scope

- `apps/api/src/modules/communications/threads/message-thread-reviews.service.ts:38-41`.
- The target is `{ type: 'message_thread', organizationId }` with no `facilityId`.
  `AuthorizationService.decide` treats a missing facility as "in scope", so a `general_manager`
  whose role is scoped to one facility reads, with original text and withdrawn messages, the
  threads of any team of the organization by posting its `contextId`.
- Scenario: the general manager of the North complex reviews the direct threads of a South
  complex youth team (children's names, parents' messages to the coach). The read is audited, but
  it is allowed.
- Fix: resolve the team's division facility (`ThreadParties` already reads it for `cardOf`) and
  pass it as `facilityId`; decide explicitly what happens for a division without a facility.
- Same pattern, lower stakes: `waitlist-offer-rules.service.ts:303` lets a facility-scoped general
  manager change the organization-wide "offer the next family by itself" setting.

### 4. Medium: "not coming" can be recorded for a person who is not expected at the activity

- `apps/api/src/modules/entry/services/expected-absences.service.ts:149-155`.
- `record` checks only that the person exists and is active. It does not check that the person is
  on the session's roster or is otherwise expected, and it reads the person through the directory
  port rather than with the operator's own read authority (the contact log does the latter).
- Scenario: desk staff of one facility post any `personId` of the organization against any
  activity of their facility. `AttendanceService` then returns that person's given and family
  name in `notComing` to every staff reader and to the coach assigned to that activity
  (`attendance.service.ts:361-365`). A child's name reaches a coach with no connection to them,
  and the append-only table keeps the row.
- Fix: require the person to be among the activity's expected participants (the roster port the
  attendance read already uses) before inserting.

### 5. Medium: corrections are refused when the capability is off

- `apps/api/src/modules/entry/services/expected-absences.service.ts:282` (`withdraw`) and
  `apps/api/src/modules/support/services/contact-log.service.ts:232` (`retract`).
- Both call `capabilities.require` although they create no new commitment. With `expected_absence`
  switched off, a standing "Not coming" note can no longer be taken back, so the coach's tile keeps
  saying "Not coming" for a child who is coming; with `contact_log` off, a call logged against the
  wrong family cannot be retracted. The catalogue's own rule (`capabilities.ts`: cancellations and
  reversals never check the switch) and the other lanes (thread withdraw, slot hold release,
  payment method removal) do the opposite.
- Fix: drop the capability check from `withdraw` and `retract`.

### 6. Low: money documents print wrong amounts for currencies without two decimals

- `apps/api/src/modules/finance/documents/money-documents.ts:54-64` (`documentMoney`).
- It always divides by 100 and ignores the currency's exponent, which the platform's Money helpers
  honour (`packages/contracts/src/money.ts:132-151`). 1000 JPY minor units print as "10.00 JPY";
  1500 KWD as "15.00 KWD". No effect while every organization is USD.
- Fix: format through the contracts Money helper (CLAUDE.md asks for it).

### 7. Low: message rate limit can be exceeded by posting to several threads at once

- `apps/api/src/modules/communications/threads/message-threads.service.ts:431-436`, `:708-725`.
- The count of an author's recent messages runs under the lock of the one thread being posted to.
  Concurrent posts by the same author to different threads each count before the others commit.
  A coach with many direct threads can exceed 10 a minute by a multiple; a family rarely has more
  than two threads. A per-author advisory lock (as `PaymentMethodsService.add` and
  `SlotHoldsService.place` take) closes it.

### 8. Low: unbounded reads on the new thread endpoints

- `message-threads.service.ts:85-170` (`listMine`): no limit or pagination, and `view` runs about
  six queries per thread. A coach of several teams gets every direct thread of every team in one
  response.
- `message-thread-reviews.service.ts:43-84`: every message of every thread of a team in one
  response and one transaction.
- Fix: keyset pagination on `listMine`; a per-thread or date window on the review.

### 9. Low: slot hold edge cases

- `slot-holds.service.ts:233-236`: `extend` on a hold whose time has passed calls
  `expireSlotHoldIfDue` and then throws, so the expiry it just wrote is rolled back. Harmless (the
  job records it within a minute), but the comment says the record is made.
- `scheduling/services/resources.service.ts:660-728` (`extendActiveReservations`): an inventory
  change does not release expired, not yet swept hold rows first, so it can fail with an inventory
  conflict on a hold that no longer holds anything; and a live hold is not extended to units the
  resource gains.
- `slot-holds.service.ts:211, 286, 383` and `expected-absences.service.ts:126`: the record is
  loaded and `notFound` thrown before authorization, so any signed-in user can tell an existing
  hold or activity id from a missing one (403 against 404). The ids are unguessable UUID v7 and
  neither record is customer-private.

### 10. Low: two saved methods confirmed at once can both try to become the default

- `apps/api/src/modules/finance/services/payment-methods.service.ts:409-441`.
- The per-person advisory lock covers only the first transaction of `add`. Two set-ups whose
  provider answers land together both find no default, both set `is_default`, and the unique index
  `payment_methods_one_default_idx` fails one of them with a 500 after the provider vaulted the
  card. The row stays `pending` and the sweep activates it 15 minutes later, so nothing is lost.
  Taking the same advisory lock in `recordSetupOutcome` removes it.

### 11. Low: migrations that scan and lock populated tables

None fails on existing data that the code could have written; each takes an `ACCESS EXCLUSIVE`
lock for a full scan, which matters on a busy production table:

- `1074`: drops and re-adds `notifications_kind_check` on `notifications`.
- `0698`: drops and re-adds checks on `obligations`; adds a foreign key, a non-concurrent index and
  a row trigger on `payment_attempts`; adds checks and foreign keys on `installment_plans`.
- `0310`: adds a check and a foreign key on `reservation_units`.
- `0532`: adds a check on `waitlist_offers`.
- `0698` `obligations_installment_source` would fail if any imported installment obligation lacked
  `installment_plan_id`; the application has always set it (`checkout.service.ts:730-741`).
- Use `add constraint … not valid` followed by `validate constraint` where the table is large.

### 12. Low: document link notes

- The secret travels in the query string. The application's access log drops query strings
  (`request-log.middleware.ts:17`), the audit and the idempotency store never hold it, but any
  reverse proxy, CDN or load balancer in front of the API logs full URLs by default. Hosting is
  not selected yet; record it as a deployment requirement.
- A link is valid for 10 minutes regardless of whether the requester keeps their authority, and
  cannot be revoked (the table is append-only). Acceptable at 10 minutes; worth stating.

### 13. Note: behaviour change in lane B

`fixtures.service.ts:655-659` now refuses a new `tentative` answer unless `tentative_rsvp` is on.
The state was accepted unconditionally before, so with the switch at its default (off) a client
that still offers "Maybe" gets `CAPABILITY_DISABLED`. Intended by PA-14; make sure released
clients hide the option from the capability read.

---

## Checked and found sound

**Authorization and tenancy**

- Threads: the side of a caller is decided on every call from team roles and relationship
  permissions (`thread-parties.ts` `viewerOf`); a direct thread is readable only by its opening
  adult while they hold `receive_messages` over the subject, or by the team's current captain or
  co-captain; staff roles give no access outside the audited review. The same `NOT_FOUND` answers
  a missing thread and someone else's. Party lists never come from the request. Children's
  accounts cannot open or read (`isActiveAdult`). Notices carry the team's name only, never text.
- Every new query I read filters by `organization_id`; new tables reference persons, facilities
  and each other with composite keys that include it.
- Saved methods: every route is the owner's own; another person's id answers `NOT_FOUND`; staff
  cannot charge one (`requireOwnForPayment` requires payer = caller, in checkout, retry, obligation
  and contribution payments); the database ties an attempt and a plan to a method of the same
  payer (`payment_attempts_saved_method_owner`, `installment_plans_saved_method_owner`) and
  refuses an attempt on a method that is not active.
- Plans: the fee is authorized with the same target as paying it; amounts and dates are never
  accepted from the client; team fees, order fees, installments, partly paid fees and fees with a
  live charge are refused.
- Contact log and expected absences are staff-only; customers get `NOT_FOUND`; the coach sees
  names without reason or who told staff; parents see nothing of either.
- `GET /offerings/{id}/coaches` returns names and counts only, for published offerings, and only
  the caller's own people in `coachesTeamsOf`.

**Money**

- No provider call inside a transaction (`add`, `remove`, `choose`, sweep all call before or
  after). Unknown outcomes stay `unknown` and are reconciled by key.
- Double charge: one live attempt per obligation (existing unique indexes), the obligation row
  lock orders a direct payment against the worker, idempotency keys on every command.
- One plan per fee: the fee row is locked and canceled in the same transaction, plus
  `installment_plans_source_obligation_idx`. The canceled fee cannot be paid as well.
- Amounts are integers in minor units with currency carried; the split uses `allocate` and sums
  to the fee.
- Removing a method is blocked while an active plan or a live attempt names it, in the service
  and in the database trigger; the row locks (`for share` against `for update`) make the race safe.
- The fake provider is refused at boot in production (`kernel/config.ts:376-391`); unselected
  provider fails closed.

**Document links**

- 32 random bytes, base64url; only the SHA-256 is stored (a check constraint refuses anything
  else); comparison with `timingSafeEqual` on the hashes; expiry checked on the injected clock;
  one answer for unknown, wrong and expired. The idempotency store withholds `path`; the audit
  holds neither the secret nor its hash.
- `Content-Disposition` file names are built from hex digits and a validated year only.
- `pdfString` escapes `(`, `)` and `\`, writes non-ASCII as octal escapes and turns control
  characters into `?`, so stored text cannot close a string or add PDF structure; all text goes
  through it, including the title. Response is `private, no-store`, `nosniff`, `no-referrer`.
- The documents name no person; order line descriptions are offering and tier names.

**Concurrency and database guarantees**

- Slot holds take `reservation_units` rows under the existing partial GiST exclusion constraint,
  so holds exclude bookings and each other in the database. Writers release expired hold rows
  under the unit locks before inserting; the detector and availability ignore expired holds; the
  per-holder cap is serialized by an advisory lock; lock order shows no cycle.
- Waitlist extension moves the offer's holds and expiry in one transaction under the pool locks;
  the one-offer-per-place constraints are untouched.
- One default method per person (partial unique index); one chain per person and activity and one
  follower per row for expected absences; one retraction per contact; one withdrawal per message.
- `forbid_mutation` is on `thread_messages`, `thread_message_withdrawals`, `contact_log_entries`,
  `expected_absences`, `money_document_links`; `message_threads` and `payment_methods` have guard
  triggers and no-delete triggers.

**Input and abuse**

- Message length (policy 1000, ceiling 4000 in contract and database), per-author rate rules and a
  thread-open rate are enforced server-side; set-ups of saved methods are limited per hour and per
  person under a lock.
- No `dangerouslySetInnerHTML`, link rendering or auto-linking of message text in the staff or
  mobile screens touched; the maps link encodes its label; the document URL is the API origin plus
  the server's path.
- No `Date.now()` or `new Date()` as a clock in the new services.

**Migrations 0021 to 0024**

- Each list is cumulative (25, 26, 28, 31, 35 ids); 0024's list equals `CAPABILITY_IDS` exactly and
  its applicability check keeps every pair of 0020 plus the ten new ones. `1074` keeps every
  earlier notification kind.

**Capability switches**

- Refused server-side when off: opening a thread and posting; a new tentative answer; saving a
  method and paying with one; choosing a plan; making a document link; placing a hold; extending
  an offer and changing the pause; logging a contact; recording "not coming".
- Still possible when off: all reads, marking read, withdrawing a message, releasing and expiring
  a hold, removing a method and choosing the default, collection of existing plans. Turning
  `waitlist_offer_rules` off while offers are paused resumes automatic offers.

## Unverified

- Whether a co-captain role can be given to a child's account. The captain must be an adult
  (`team-entries.service.ts:329`), and the coach side of `viewerOf` does not itself require an
  adult. Confirm by reading the co-captain assignment command.
- Whether the year summary's zone (`money-documents.service.ts` `setting`: UTC when facilities
  differ) always matches `personMoney`'s `yearTimeZone`, which the "year has begun" check uses.
  Confirm by comparing `FinanceDeskService.personMoney` for an organization with two zones.
- Whether a real provider's set-up can stay unanswered longer than `reconcileAfterMinutes` (15):
  the sweep would mark the row `failed` while the vault later holds the card. Depends on the
  provider chosen.

## Not covered

- `wayfinding.service.ts` was skimmed for authorization and scoping only, not read line by line.
- The staff and mobile screens were searched for unsafe rendering and link building, not reviewed
  as code.
- `apps/api/src/dev/demo/*`, `family-calendar.service.ts`, `timeline.service.ts` beyond the contact
  log source, the OpenAPI output and all test files.
- No test was executed; concurrency findings rest on reading the locks and constraints.

## Outcome (added 2026-12-12)

Findings 1 to 10 are fixed with tests, merged in `bfef4747`; 11 to 13 are recorded for the owner.
What was done for each: `.10x/decisions/sde/park-redesign-2-review-fixes.md`. Lane E (people and
account) merged after this review and was not part of it.
