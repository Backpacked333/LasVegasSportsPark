# communications module

**Owns:** notifications, notification recipients, delivery attempts, communication preferences
(and their import records), notification acknowledgments, calendar feeds, push device registrations,
activity reminder marks, person-merge follow-ups, its own calendar-entry projection of scheduled
events, and (proposed amendment PA-05) message templates, message sequences with their steps, and
scheduled messages.

**Specification:** §3.18 (SPK-COMMS-001..008), §4.4 Communications (Notification, DeliveryAttempt,
Preference, Acknowledgment), §4.5 "Messages must represent actual delivery states", §4.7 invariant
10 ("No protected message dispatched using revoked authority"), SPK-IAM-006, SPK-AT-017,
SPK-UX-003/006 (inbox, failed urgent communications). **Proposed:** SPK-COMMS-009 (amendment
PA-05, message templates and sequences), see
[Message templates and sequences](#message-templates-and-sequences-spk-comms-009-proposed-amendment-pa-05).

**Migration range:** `packages/db/migrations/1000_communications_*.sql` … `1099` (this module uses
`1000` to `1014`; stage 3 added `1004` to `1008`, review rounds `1009` to `1011`, the result
reminder kind `1012`, message templates and sequences `1013`, the team waiting list kinds `1014`;
`1015` the answers of a real email or push service, `1016` the events of a grouped notice, `1046`
the reason and the record behind each of them; `1017` to `1030` are free for this module).

**Depends on:** identity (`PERSON_DIRECTORY_PORT` incl. `displayNames` and `personIdsResolvingTo`
(IF-09), `AUTHORITY_LOOKUP_PORT`, `STAFF_DIRECTORY_PORT`, `PeopleService` for contact points and for who has
an account; events `identity.account_linked`, `identity.access_grant_revoked`, `identity.access_restricted`, `identity.account_relinked`
(IF-17), `identity.persons_merged` (IF-21)), scheduling (`scheduling.event_changed`,
`scheduling.events_changed_together` and `scheduling.schedule_published` events, `EventDetails` shape), competition (`ROSTER_PORT`,
`TEAM_ENTRY_QUERY_PORT` incl. `roleHolders` (IF-15), `FIXTURE_PORT`; events
`competition.team_invitation_created`, `competition.result_published`,
`competition.availability_requested` (IF-45)), kernel (`INTEGRATION_REGISTRY` (IF-04),
`PeriodicJobRegistry` (IF-24), module settings (IF-43), import provenance (IF-40),
`FacilityDirectory`, `CapabilityService`). For message sequences (PA-05): competition
(`TEAM_ENTRY_QUERY_PORT.findSeason` and `listSeasonEntries`, `FIXTURE_PORT.listSeasonFixtures`;
events `competition.season_created`, `competition.season_updated`, `competition.fixture_changed`),
catalog (`OFFERING_LOOKUP_PORT.getOffering`; events `catalog.offering_published`,
`catalog.offering_updated`, `catalog.offering_archived`; the module now imports `CatalogModule`)
and enrollment through this module's own `SESSION_AUDIENCE_PORT.participantsOfOffering`
(implemented by enrollment, resolved lazily). It never reads or writes another module's tables
(§4.2).

**Status: implemented** — verified by `apps/api/src/modules/communications/__tests__` and the unit
specs next to the code (`communications.machines.spec.ts`, `calendar/ics.spec.ts`,
`providers/fake-messaging.provider.spec.ts`, `services/schedule-notices.spec.ts`), on PGlite and on
PostgreSQL (`TEST_DATABASE_URL`). Statements below are **verified** unless marked **proposed** or
**pending** (§6.7). The stage-3 work items (COM-01 … COM-06) are summarised in
[Stage 3](#stage-3-com-01--com-06).

## Model

A notification is composed once (by staff or by another module's handler), its **audience** is a
definition (subject persons, team entries, staff roles, explicit person ids), never a stored list of
people. Recipients are resolved from **current** permissions when the send is confirmed, re-checked
when the follow-up dispatches, and — for protected content — re-checked once more immediately before
an external provider is called (SPK-COMMS-003). Every hand-off to a channel is a **delivery attempt**
whose state is exactly what the platform knows (SPK-COMMS-004): `queued`, `provider_accepted`,
`delivered` (confirmed by the platform for in-app, by a receipt for external channels), `failed`,
`unknown` (kept explicit until a receipt resolves it or staff record what they established, with an
owned front-desk exception meanwhile), `read`, `acknowledged`. A push is never marked
delivered without a receipt.

Lifecycles (`communications.machines.ts`; the database check constraints list exactly these states):

- Notification: `composed → queued → dispatched`; `composed | queued → suppressed` (obsolete,
  no recipients, authority revoked).
- Recipient: `pending → authorized | revoked`; `authorized → revoked` while nothing external has
  been handed over. A recipient a newer notice replaced for them (`superseded_by_notification_id`,
  migration 1011) keeps its state; a `pending` one is never authorized, so a queued notice is not
  dispatched to them.
- DeliveryAttempt: `queued → provider_accepted | delivered | failed | unknown`;
  `provider_accepted → delivered | failed | unknown`; `unknown → provider_accepted | delivered | failed`;
  `delivered → read | acknowledged`; `read → acknowledged`. A retry of a `failed` attempt is a new
  attempt row naming it (`retry_of_attempt_id`, COM-02); the failed fact is never rewritten. An
  `unknown` attempt leaves that state only by a provider receipt or a staff reconciliation
  (`POST /delivery-attempts/{id}/reconcile`).
- PushDevice (COM-01): `active → revoked`; a revoked registration is never reactivated.

## Tables (migrations `1000` to `1011`)

| Table                                                                         | Purpose                                                                                                                                                                                                                                                                                                                                  |
| ----------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `notifications`                                                               | kind (SPK-COMMS-002 triggers + `staff_broadcast`), category `operational/promotional` (SPK-COMMS-007), subject record, audience jsonb, title/body, `details_before/after` (SPK-COMMS-005), `protected`, `scheduled_for`, status, `supersedes_notification_id` / `superseded_by_notification_id`, suppression reason, operation, revision |
| `notification_recipients`                                                     | one row per person per notification: `resolved_basis` (`self`, `receive_messages`, `staff_role`, `team_member`, `explicit`), `basis_detail`, `subject_person_ids` (who justified inclusion), status `pending/authorized/revoked`, instants, revision                                                                                     |
| `delivery_attempts`                                                           | per recipient and channel (`in_app`, `push`, `email`, `sms`): provider, provider message id, status, `queued_at/attempted_at/accepted_at/delivered_at/failed_at/read_at/acknowledged_at`, provider response, failure code, error, lease (`ready_at`, `locked_until`), revision                                                           |
| `communication_preferences`                                                   | per person × channel × category: enabled flag; the database refuses `operational + in_app + false` (SPK-COMMS-007)                                                                                                                                                                                                                       |
| `notification_acknowledgments`                                                | append-only (`forbid_mutation`), at most one per recipient, `via`, note                                                                                                                                                                                                                                                                  |
| `calendar_feeds`                                                              | owner, label, `token_hash` (unique; the token itself is never stored), scope (other people in the feed), access counters, revocation (attributed), revision                                                                                                                                                                              |
| `calendar_entries` (+`_parties`)                                              | this module's projection of scheduled events built from `scheduling.event_changed`: stable `event_id` (the iCalendar UID), `sequence` bumped per change, status, parties (team / person)                                                                                                                                                 |
| `push_devices` (1004)                                                         | one registration per app install and account: person, account, platform, `token` (kept only while active), `token_hash` (SHA-256; one active registration per token), `token_hint`, app version, status `active/revoked`, last seen, revocation reason, revision                                                                         |
| `delivery_attempts.retry_of_attempt_id` (1005)                                | the failed attempt a retry repeats; trigger `delivery_attempts_retry_guard` refuses a source that is not `failed`, failed `RECIPIENT_REVOKED`/`SUPERSEDED`, or of another recipient or channel; one retry per source                                                                                                                     |
| `communication_preferences.source` (1006), `communication_preference_imports` | who last wrote a stored choice (`person` / `import`); one append-only import record per import record id with its content and outcome                                                                                                                                                                                                    |
| `reminder_marks` (1007)                                                       | append-only, one row per (scheduling event, event revision) reminded; `notifications.kind` gains `availability_request`, `activity_reminder`                                                                                                                                                                                             |
| `communication_merge_follow_ups` (1008)                                       | append-only, one row per person merge followed: survivor, merged person, the survivor's stored preference revisions at that moment, the conflicts found                                                                                                                                                                                  |
| `reminder_marks`, `communication_merge_follow_ups` (1009)                     | the mark names its event and the follow-up its merge by organization-scoped foreign key (`reminder_marks_event_fk`, `communication_merge_follow_ups_merge_fk`; INTEGRITY-07, §4.3)                                                                                                                                                       |
| `delivery_attempts.failure_code` (1010)                                       | gains `CHANNEL_DISABLED`: an attempt on a channel the person switched off before its hand-off (R4-COMMS-AUTOMATION-05, SPK-COMMS-007)                                                                                                                                                                                                    |
| `notification_recipients.superseded_by_notification_id`, `_at` (1011)         | the newer notice that replaced this notice for this recipient only (SPK-COMMS-005, R4-COMMS-AUTOMATION-03), set once (trigger `notification_recipients_supersession_fixed`); trigger `delivery_attempts_supersession_guard` refuses any new attempt (a dispatch, a retry) for such a recipient or for a notice replaced as a whole       |
| `notification_events` (1016, 1046)                                            | append-only: the events one notice is about when it is about several (a published draft, a changed series), each with the kind, the old and new details and the reason the notice gave, and the record behind the event; a notice about one event keeps that event as its subject                                                        |

Database-enforced invariants (tests in `__tests__/schema-invariants.spec.ts`): organization scope
and composite `(organization_id, id)` foreign keys everywhere (an attempt or acknowledgment names a
recipient of its own notification, and an acknowledgment one of that recipient's attempts:
migration `1003`); status/kind/category/channel check
constraints equal to the machines; timestamps consistent with states (`failed ⇔ failed_at`,
`delivered/read/acknowledged ⇒ delivered_at`, …); `in_app ⇔ provider = 'in_app'`; one notice per
source domain event; one recipient per person per notification; at most one live (non-failed)
attempt per recipient and channel; a provider message id maps to one attempt; one acknowledgment per
recipient; unique token hashes; one calendar entry per event. Stage 3 (tests in the COM spec files
named below): one active push registration per device token, `token` present exactly while active,
revocation timestamped and explained; one retry per failed attempt and only of a retryable failure of
the same recipient and channel; preference sources limited to `person`/`import`; one reminder mark
per event revision; import records, reminder marks and merge follow-ups append-only
(`forbid_mutation`). Review rounds: no delivery attempt for a recipient whose notice a newer one
replaced for them, or for a notice replaced as a whole, and that per-recipient fact is never
rewritten (migration 1011, `__tests__/supersede-coverage.spec.ts`).

## Endpoints (`/v1`, contracts in `packages/contracts/src/api/communications.ts`)

| Method | Path                                    | Who (action)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| ------ | --------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| POST   | `/notifications`                        | composer roles (`communications.compose`): compose against an audience; `protected` marks participant-private content; `scheduledFor` makes a reminder                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| GET    | `/notifications`, `/notifications/{id}` | reader roles (`communications.read_notification`), newest first, filters status/kind/facility, cursor paging (the cursor keeps the database's microsecond instant, so pages are complete and disjoint; `__tests__/keyset-paging.spec.ts`)                                                                                                                                                                                                                                                                                                                                                        |
| GET    | `/notifications/{id}/recipients`        | composer roles (`communications.preview_recipients`): names, basis and a count from CURRENT permissions; never contact details (SPK-COMMS-006)                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| POST   | `/notifications/{id}/send`              | composer roles (`communications.send`): resolves recipients now, suppresses obsolete unsent notices about the same subject, creates an operation, requests delivery                                                                                                                                                                                                                                                                                                                                                                                                                              |
| GET    | `/notifications/{id}/deliveries`        | reader roles: recipients (with `displayName`, COM-02, and `supersededByNotificationId` when a newer notice replaced it for that recipient only) and attempts (with `retryOfAttemptId`) with their actual states (SPK-COMMS-004, SPK-UX-006)                                                                                                                                                                                                                                                                                                                                                      |
| GET    | `/notifications/{id}/not-seen`          | reader roles (`communications.read_notification`): for a sent operational notice of a kind that should not wait (`callWorthyKinds`), the people nothing has reached and who have not opened it (never one who may no longer hear about the child, SPK-IAM-006), with the reason (no account, not opened, on its way) and, for a reader who may open the person's record (`identity.read_person`), their phone numbers                                                                                                                                                                            |
| GET    | `/me/inbox`                             | self: in-app attempts newest first (`unreadOnly`), cursor paging with a microsecond cursor (SPK-UX-003, §4.5); each item carries `revision` and `subjectPersonIds` (COM-02); after a merge, also the merged person's notices (COM-05)                                                                                                                                                                                                                                                                                                                                                            |
| POST   | `/me/inbox/{id}/read`, `/acknowledge`   | self (`communications.acknowledge`); `expectedRevision` honoured (STALE_REVISION) for a change; a repeat of a read or acknowledgment already recorded answers the current item whatever revision was sent (§4.9: nothing is overwritten); another person's notice is NOT_FOUND; acknowledgment recorded once                                                                                                                                                                                                                                                                                     |
| GET    | `/me/communication-preferences`         | self: the effective 4 × 2 matrix with `stored` and `locked` flags                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| PATCH  | `/me/communication-preferences`         | self (`communications.manage_preferences`); disabling operational in-app is refused by the service and the database                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| GET    | `/me/calendar-feeds`                    | self: feeds without tokens                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| POST   | `/me/calendar-feeds`                    | self (`communications.manage_calendar_feeds`); including another person requires `view` over them (`communications.include_in_calendar_feed`, otherwise NOT_FOUND)                                                                                                                                                                                                                                                                                                                                                                                                                               |
| POST   | `/me/calendar-feeds/{id}/revoke`        | owner only; future fetches answer 404 (SPK-COMMS-008, SPK-IAM-006)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| GET    | `/calendar-feeds/{token}.ics`           | public, token-authorized `text/calendar`; unknown, malformed or revoked tokens are NOT_FOUND; scope re-checked on every fetch                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| POST   | `/delivery-attempts/{id}/retry`         | general manager, system administrator, support (`communications.retry_delivery`, COM-02): one failed push/email/SMS attempt as a new queued attempt; `unknown` → INVALID_TRANSITION, revoked recipient → RESOURCE_CONFLICT `RECIPIENT_REVOKED`, second retry → `ALREADY_RETRIED`, obsolete notice (for everyone, or for this recipient) → `NOTICE_SUPERSEDED`, channel switched off since → `CHANNEL_DISABLED`                                                                                                                                                                                   |
| POST   | `/delivery-attempts/{id}/reconcile`     | front desk, general manager, system administrator, support (`communications.reconcile_delivery`; §4.11, §5.11, R4-COMMS-AUTOMATION-07): `{ outcome: provider_accepted \| delivered \| failed, evidence, expectedRevision?, reason? }` records what staff established for one `unknown` push/email/SMS attempt, recorded like a receipt (same events; `failed` is `PROVIDER_ERROR`, which a retry may then repeat); resolves its `communications.delivery_unknown` exception; audited with the evidence; any other state or in-app → INVALID_TRANSITION                                           |
| POST   | `/me/push-devices`                      | self (`communications.register_push_device`, COM-01): register `{ platform, token, appVersion? }`; same token and account refreshes the row; a token active for another account is moved (the older row revoked `reregistered`); the token is never returned (`tokenHint`)                                                                                                                                                                                                                                                                                                                       |
| GET    | `/me/push-devices`                      | self: the signed-in account's devices, token hints only                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| POST   | `/me/push-devices/{id}/revoke`          | self, own account's device only (another's is NOT_FOUND): `{ reason }`; erases the token, nothing more is pushed to it                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| POST   | `/webhooks/messaging/{provider}`        | public, signed receipt from a selected messaging provider that has webhooks, checked over the raw bytes received; recorded once in the kernel inbox (202 with `duplicate`), applied by the inbox worker. A provider that is not selected answers NOT_FOUND. The fake provider's default secret is a published test constant, so the endpoint answers NOT_FOUND in production, and a host reachable from the internet sets `COMMUNICATIONS_FAKE_WEBHOOK_SECRET` (§4.14), after which receipts signed with the constant are refused; a receipt resolves only attempts of the provider that sent it |

Every consequential POST/PATCH is `@Idempotent()` and zod-validated; the stage-3 write routes carry
`@NoRecordAuthority('Not a §5.3 record category')` (IF-41); every write runs in
`UnitOfWork.run` with an audit record and outbox follow-ups. Confirming a send creates an operation
(`communications.send_notification`, readable at `GET /v1/operations/{id}`) that succeeds when the
dispatch creates the attempts or suppresses the notice.

## Behaviour — verified

- **Audience resolution** (`services/audience-resolver.ts`, SPK-COMMS-003): subject persons → the
  person themself when an active adult (`self`) plus every active person currently holding
  `receive_messages` over them (identity's `AUTHORITY_LOOKUP_PORT`); team entries → the effective
  roster from competition's `ROSTER_PORT` treated as subject persons (`team_member`, guardians of
  child players through `receive_messages`); staff roles → identity's `STAFF_DIRECTORY_PORT` within
  the optional facility; explicit person ids. `isStillAuthorized` re-evaluates one recipient against
  the same sources: a recipient reached several ways is stored once with its first basis and every
  subject merged in, and the re-check requires each one (the `receive_messages` grant over every
  subject other than the person themself, and that subject still in the audience, so a guardian
  stops receiving a team's protected notices when the child leaves the roster); staff roles are
  re-checked in the audience's facility scope, the one resolution used.
- **Composition scope** (SPK-COMMS-006, §4.14): compose, preview and send authorize the audience's
  facility as well as the notification's own, and a facility-scoped composer cannot address a staff
  role across every facility. A protected notice refuses explicit person ids
  (`PROTECTED_EXPLICIT_RECIPIENT`): a person named by id carries no authority that could be
  re-checked, so an explicit basis never justifies protected content. `GET /notifications` lists,
  for a facility-scoped reader, only organization-wide notices and those of their facilities (the
  rows `GET /notifications/{id}` would allow).
- **Dispatch** (`communications.delivery_requested` handler → `NotificationsService.dispatch`): a
  protected notice re-checks every pending recipient; a recipient without authority becomes
  `revoked` and gets no attempt; the rest become `authorized`, an in-app attempt is created
  `delivered` (the platform delivers its own channel) and one `queued` attempt per external channel
  the person's preferences enable. A notice nobody may receive is `suppressed`
  (`authority_revoked` or `no_recipients`).
- **People without an account** (`services/waiting-notices.ts`, SPK-COMMS-004, SPK-UX-006): nobody
  can open the app copy of somebody who cannot sign in, so it is stored `queued` with no delivery
  time, never `delivered`. When an account is linked to them (`identity.account_linked`,
  `identity.account_relinked`, or a merge into a person who has one) the waiting copies are
  delivered, after the authority re-check for a protected notice; somebody who signs in before that
  follow-up ran already reads them. The composer's count says how many people have no account or no
  usable address (`noAccount`, `noAddress`) and counts only people a channel can reach. When an
  operational notice of a kind that should not wait (`callWorthyKinds`) goes to people with no
  account and through no other channel, one `front_desk` exception
  `communications.recipients_not_reachable` per notice leads to the list of whom to call; it closes
  when they can all open the notice or a newer notice replaces it. **Verified**:
  `__tests__/out-of-reach.spec.ts`, staff `Communications.test.tsx`.
- **Delivery worker** (`services/delivery-worker.ts`, §4.11): claims queued external attempts with a
  lock lease (`FOR UPDATE SKIP LOCKED`), resolves the addresses — email and SMS through identity's
  `PeopleService` (contact points are never copied), push to every active registered device of the
  person (COM-01), whose locked screen never shows a child's name or an injury
  (`services/push-text.ts`, §4.14: such a notice is pushed as "You have a new notice") — then in one transaction locks the recipient and the attempt,
  re-checks a protected recipient (invariant 10) and the person's current channel preference for
  the notice's category (SPK-COMMS-007, R4-COMMS-AUTOMATION-05: a channel switched off after
  dispatch, a retry or a recovery pause fails the attempt `CHANNEL_DISABLED`, never handed over and
  not raised as an exception), and marks `attempted_at` only if the attempt is
  still queued, unmarked and held under this worker's lease (renewing it for the call); after that
  commits it calls the provider OUTSIDE any transaction and records exactly its answer:
  `provider_accepted`, `failed` (`PROVIDER_REJECTED`, `NO_ADDRESS`, `PROVIDER_ERROR`,
  `RECIPIENT_REVOKED`, `SUPERSEDED`, `CHANNEL_DISABLED`) or `unknown`. An attempt of a notice found superseded inside
  that transaction fails `SUPERSEDED` and is never handed over. A revocation that commits first fails the attempt and nothing is
  sent; one processed later finds the hand-off committed and leaves it alone, so the record matches
  what the provider received. An attempt another poller re-claimed after the lease expired is
  skipped, so it reaches the provider once; an interrupted hand-off is recorded `unknown` and never
  retried blindly (§4.12). What a provider did not take from us, whatever the message (a wrong key,
  missing push credentials, a service that stayed away), is counted per channel for `GET /v1/metrics`
  (`services/delivery-gauges.ts`, §5.11), and the health watch tells a person.
  A failed essential notice raises a `front_desk` operational exception
  (SPK-UX-006); a revocation, a superseded (obsolete) notice, or a channel the person never gave
  us (`NO_ADDRESS` with no email address or phone number on record, or a push without a
  registered device, COM-01) is not raised. An address on record that cannot be used (not
  confirmed, came back, reported as spam) is. An essential notice whose
  hand-off ends `unknown` (a timeout, an adapter error, an interrupted hand-off) raises a
  `front_desk` exception `communications.delivery_unknown` (§4.11, §5.11; R4-COMMS-AUTOMATION-07,
  R4-PROVIDER-OUTCOMES-07: the channel port has no status lookup, so a provider that never got the
  request sends no receipt); it is resolved when a receipt arrives or when staff reconcile the
  attempt, and the attempt is still never retried while `unknown`. **Verified**:
  `__tests__/delivery-unknown.spec.ts`. When an unknown outcome is escalated is **Proposed**: the
  exception is raised at once, the conservative default while the unknown-delivery threshold is a
  **pending decision** (DEC-015; reporting's MET-062 counts every unknown at once for the same
  reason). The front desk's resolution action in the Today queue and on the staff delivery screen
  (`POST /delivery-attempts/{id}/reconcile`) belongs to the support and staff owners (deferred in
  the stage-8 report).
- **Hand-off of a notice replaced for its recipient** (SPK-COMMS-005, R4-COMMS-AUTOMATION-03): the
  hand-off reads the recipient's own `superseded_by_notification_id` under the recipient lock as
  well as the notification's, so an attempt left queued by a supersede that committed first fails
  `SUPERSEDED` and is never handed over. **Verified**: `__tests__/supersede-coverage.spec.ts`.
- **Receipts** (`DeliveryWorker.applyReceipt`, one inbox provider per adapter with webhooks): resolve
  `queued/provider_accepted/unknown` into `provider_accepted/delivered/failed`; duplicates and
  out-of-order receipts are ignored rather than rewriting a later fact. An outcome staff reconciled
  as `delivered` or `failed` is final; one reconciled as `provider_accepted` is an acceptance and a
  later receipt still moves it to `delivered` or `failed`, as for any accepted attempt
  (`__tests__/delivery-unknown.spec.ts`). A receipt that resolves an `unknown` attempt resolves its
  exception.
- **Revocation** (SPK-IAM-006, SPK-AT-017): `identity.access_grant_revoked` (for `receive_messages`)
  and `identity.access_restricted` re-evaluate every pending or authorized recipient of a protected
  notice that is still queued or whose external attempts have not been handed over; those lose
  their attempts (`RECIPIENT_REVOKED`). The delivered in-app fact is not rewritten, but the inbox
  stops serving a protected notice to a recipient who no longer holds the authority that justified
  it, re-checked on every read; reading or acknowledging it then answers NOT_FOUND.
- **Schedule notices** (`services/schedule-notices.ts`, SPK-COMMS-002/005): `scheduling.event_changed`
  for a published event composes `schedule_published`, `schedule_changed` (old and new practical
  details rendered in facility-local time) or `cancellation` addressed to the committed parties,
  keyed on the source event id so a replay never composes twice; a change older than the one the
  calendar projection last applied (a late retry or another worker's order) is ignored and
  composes nothing — ordered by the event `revision` the payload carries (stored as
  `calendar_entries.source_revision`, migration 1002), and by the UUID v7 outbox id only for
  changes without a revision or of equal revision, so clock skew between instances cannot reorder
  them — so it can neither roll the feed back with a higher `SEQUENCE` nor
  supersede the current notice; `scheduling.schedule_published`
  composes a staff summary for schedulers and league managers of the facility, in words (counts and
  what is left to do; no codes or record ids). Draft events produce nothing (SPK-SCHED-005).
- **One message for changes made together** (`services/schedule-digest.ts`, SPK-COMMS-002/005): when
  a draft with several changes is published, a series is made, edited or called off, or a closure
  calls off several events, scheduling
  adds `scheduling.events_changed_together` and marks each `scheduling.event_changed` with its
  `groupId`. The single changes then only update the calendar projection; the group is one notice
  per set of people with the same events, so a parent with children on two teams gets one message
  with all their games. The kind is `schedule_published`, `cancellation` or, when mixed,
  `schedule_changed`; the text gives the count and the first date, then at most 20 events (called
  off and moved first, with old and new details). Somebody with one event in the group gets the
  ordinary notice about it. What was said of each event is in `notification_events`, which fixture
  readiness (`change-notice-check.ts`), the closure impact and the replacement of older unsent
  notices read. When something was called off, the title says so first ("Canceled: U10 clinic, Sat,
  Jan 16, 10:00 AM. Also 1 added"). **Verified**:
  `__tests__/schedule-digest.spec.ts`, `services/schedule-digest.spec.ts`.
- **A grouped notice is replaced too** (`services/open-groups.ts`, SPK-COMMS-005): when one of its
  events is moved or canceled again, a person who was not told of the group yet gets one new
  message in its place, with the newest change and what the group said of the other events. Not
  told yet means: the group is not dispatched, a push, email or SMS to them is still to go out, or
  nothing reached them and they did not open it in the app. Whoever was sent it or read it keeps
  it and is told of the new change alone, so nobody hears of a whole season twice. The repeated
  events come from `notification_events`, which since migration 1046 also keeps the reason and the
  record behind each event; an event that is over, that changed since, or a postponed game that
  has its new date is not repeated, and only events that still concern the person are. A repeated
  event replaces no reminder about itself. A notice staff write about one event does not replace a
  grouped one. The handler of a group projects its changes into the calendar entries first, so the
  outcome is the same when the single changes arrive after it, and keeps those entries locked until
  its notices are written, so a newer change handled by another worker replaces them instead of
  overtaking them. A change that a newer one overtook is left out, unless the newer one was a new
  name only, which nobody is told of: then it is still told, under the new name. **Verified**:
  `__tests__/schedule-digest.spec.ts`.
- **Obsolete reminders** (SPK-COMMS-005): queuing a `schedule_changed` or `cancellation` about a
  subject suppresses unsent `schedule_published/schedule_changed` notices about the same subject
  (`obsolete`, `supersedes_notification_id`) and points dispatched ones at the newer notice
  (`superseded_by_notification_id`, shown in the inbox); their push/email/SMS attempts not yet
  handed to a provider are failed with `SUPERSEDED` in the same transaction (migration 1001), so
  a stale "moved" never arrives after the cancellation. Delivered in-app items stay. **Only for
  the people the newer notice reaches** (R4-COMMS-AUTOMATION-03): an older notice is obsolete as a
  whole when the newer one addresses at least its parties (the same or more subject persons, team
  entries, persons and staff roles) or reaches every one of its recipients (a composed notice's
  audience is resolved now for that comparison; recipients already replaced for themselves are
  not counted). A narrower notice (one team of a fixture, the one family support resends to)
  neither suppresses nor points at anything other people were told, and nothing stale reaches the
  people it does reach: each recipient of the older notice it covers carries its id
  (`notification_recipients.superseded_by_notification_id`, migration 1011; audit
  `communications.notification_superseded_for_recipients` names them). A queued older notice (a
  scheduled reminder) is dispatched to the others only: the covered people get no in-app, push,
  email or SMS copy. Of a dispatched one, their unsent external attempts fail `SUPERSEDED`, a staff
  retry of their earlier failed attempt is refused (`NOTICE_SUPERSEDED`), the hand-off refuses an
  attempt still queued, the database refuses any new attempt for them, and their inbox item shows
  the notice that replaced it. A composed staff draft covered only in part is left alone (it has
  no recipients yet). **Verified**: `__tests__/supersede-coverage.spec.ts`. A module that tells
  people their own record behind an event is over (`GroupedNotice.endsEventId`: enrollment, for a
  canceled session) withdraws in the same way what they were told of the event and did not get
  yet, but only where everyone the older notice was sent to them for is a subject of the newer
  one: a parent whose other child still takes part keeps the new time. An unsent grouped notice
  that names the event among others is not replaced by it. **Verified**:
  `../enrollment/__tests__/session-cancel-notice.spec.ts`.
- **Preferences** (SPK-COMMS-007): operational and promotional choices are separate rows; defaults
  come from `COMMUNICATIONS_POLICY`; the operational in-app notice is locked on. They are read
  before every send, not only at dispatch (R4-COMMS-AUTOMATION-05): a staff retry on a channel
  switched off since is refused (`CHANNEL_DISABLED`), and the worker's hand-off fails such an
  attempt `CHANNEL_DISABLED`. **Verified**: `__tests__/preference-recheck.spec.ts`.
- **Calendar feeds** (SPK-COMMS-008): 32 random bytes, hash stored; the ICS uses the scheduling
  event id as UID and `SEQUENCE` per change; every fetch re-checks `view` over each person in scope
  and includes the team entries each person is on; revocation stops future access (404) and cannot
  recall what an external calendar already fetched. Every TEXT value (summary, location,
  description, calendar name) escapes each line break, a bare CR included, to a literal `\n` and
  drops the other control characters RFC 5545 §3.3.11 excludes, so a stored string such as a
  captain's team name in a fixture title cannot add content lines to another family's feed
  (R2-TENANCY-INPUT-04; `calendar/ics.spec.ts`, `__tests__/calendar-feeds.spec.ts`).
- **Request text — verified** (R2-TENANCY-INPUT-04, §4.10; `__tests__/request-text.spec.ts`):
  PostgreSQL `text` and `jsonb` cannot hold U+0000, so every communications command refuses it
  as 400 `VALIDATION_FAILED` naming the field instead of failing at the insert with 500.
  Single-line text (title, feed label, subject type and id, push token, app version) refuses
  every C0 control character and DEL; multi-line text (body, reasons, acknowledgment note) keeps
  tab, line feed and carriage return. Practical details are checked for NUL in every key and
  value; the shared `reason` and `policyReferences`, and the provider receipt's id, message id
  and error, for NUL only. In-process composition by other modules
  (`ModuleComposeNotificationBody`) is not checked: it is built from text they already store, and
  refusing it would lose the notice inside an event handler.

## Ports (`ports.ts`)

- `CHANNEL_PROVIDERS` (`ChannelProviderPort[]`): `send(request, signal) → accepted | failed |
retry_later | unknown`, called outside any transaction; the request carries `addresses[]` (one
  email address or phone number, or every active push token), the words of the message, the
  facility's name, an https link and, for promotional email, the unsubscribe link. Real adapters:
  see [Real email and push](#real-email-and-push-dec-020). Fakes: `FakePushProvider`,
  `FakeEmailProvider`, `FakeSmsProvider` (`providers/fake-messaging.provider.ts`) with the four §5.2 scenarios — success,
  failure (`+fail` or scripted), timeout/unknown (`+unknown`, scripted `unknown` or `throw`) and
  duplicate (a second hand-off of an accepted attempt answers the same message id and sends
  nothing; a repeated receipt id is recorded once by the kernel inbox) — and signed receipts
  (`receipt()`) for the webhook. The push fake fans out per device (`deviceSends`). No vendor SDK
  (§5.2). The selected adapters are in the kernel integration register as
  `communications.{push,email,sms}_provider` (gate `messaging`, a fake with
  `productionAllowed: false`, a real one only with the gate's decision recorded, reconciliation
  owner `front_desk`; COM-01, K-09): the front desk receives the
  `communications.delivery_unknown` exceptions and reconciles them. The port has no status lookup
  (a provider's is unselected, DEC-020); a selected adapter's lookup could feed a periodic
  reconciliation job (**Proposed**).
- `TEAM_MEMBERSHIP_PORT` (`TeamMembershipPort`): `membersOf`, `isMember`, `teamEntriesOf`,
  implemented by `CompetitionTeamMembership` over competition's `ROSTER_PORT` and
  `TEAM_ENTRY_QUERY_PORT` at the clock: the effective roster plus the captain and co-captain role
  holders with or without a roster row (`roleHolders`, COM-03).
- `COMMUNICATIONS_POLICY` (`communications.policy.ts`): default channels per category, the
  category of each kind (`categoryByKind`, SPK-COMMS-007: every SPK-COMMS-002 trigger is
  operational, `renewal_opportunity` promotional, `staff_broadcast` must name its category; a
  contradicting category is `VALIDATION_FAILED` `CATEGORY_MISMATCH`, a missing one
  `CATEGORY_REQUIRED`; proposed split pending DEC-062), delivery lease and batch size,
  supersedable/superseding kinds, feed window, iCalendar product id.
- `CHANGE_NOTICE_CHECK_IMPL` (competition's `ChangeNoticeCheckPort`, `ChangeNoticeCheck`): fixture
  readiness "material change notifications" (SPK-READY-001) from this module's own evidence — the
  schedule-change notices of the fixture's scheduling event that describe its current time,
  composed since the last notice that went out describing another time or the cancellation (a
  fixture moved 14:00 → 16:00 → back to 14:00 is evidenced only by the move back), and their
  delivery attempts. A resend to one family is one of them, never a stand-in for the rest, and
  while any of them is still composed or queued the check is `unknown` (not sent yet). A person
  counts as told when a push/email/SMS attempt was provider-accepted (or better) or they read or
  acknowledged the in-app notice; the in-app copy dispatch delivers to every inbox is not evidence
  (R4-COMMS-AUTOMATION-06, §4.5). Satisfied when every authorized recipient was told; unsatisfied
  when nobody could be told, or every external attempt of each recipient not told failed;
  otherwise `unknown` (external attempts queued or `unknown`, or only an unread in-app notice;
  SPK-READY-002). An attempt that never was a way to reach the person is not a failure: a channel
  they switched off before the hand-off (`CHANNEL_DISABLED`, so the result does not depend on
  when they switched it off), push without a registered device (`NO_ADDRESS`, COM-01), or an
  attempt withdrawn as `SUPERSEDED` or `RECIPIENT_REVOKED`. The required action of a failed
  notice names what clears it (a retry once the contact details are fixed, or the person opening
  the in-app notice). **Verified** (`__tests__/change-notice-check.spec.ts`;
  the assembled-application test `apps/api/src/__tests__/cross-module-ports.spec.ts` needs its
  players given an email the provider accepts and every queued attempt handed over
  (`deliverQueued`: its 26 attempts exceed one worker batch), deferred to its owner).
- For other modules: `NotificationsService.compose / composeAndQueue / composeAndQueueIn(trx, …)`
  (the `ComposeInput` carries `sourceEventId` so a replayed handler never composes twice),
  `PreferencesService.enabledChannels`, `InboxService`, `CalendarFeedsService`,
  `CommunicationPreferencesService.importPreferences` (IF-40, the migration module's import
  provider; the same class as `PreferencesService`), `PushDevicesService`, `DeliveryRetryService`.
- Fixtures for downstream tests: `testing/communications-fixtures.ts` (`fakeProviders`,
  `dispatchOutbox`, `deliverQueued`, `composeAndDispatch`, `recordReceipt`, `attemptsOf`,
  `recipientsOf`, `inboxOf`, `registerPushDeviceFixture` — a test that expects a push to reach
  someone registers a device for them first); use with
  `createTestApp({ imports: [CommunicationsModule], principalResolver: 'module' })` and the
  identity fixtures.

### Session participants (SPK-AT-009, SPK-COMMS-002) — verified

`SESSION_AUDIENCE_PORT` (implemented by enrollment as `SESSION_AUDIENCE_IMPL`, resolved lazily, none
without enrollment): a scheduling event that commits no person or team (a youth session) still gets
its change or cancellation notice to the enrolled and booked participants of the catalog sessions
behind it (their guardians through `receive_messages`); such a notice is `protected`, so recipients
are re-checked before dispatch. A closure preview lists unsent notices about affected events
(`impact.messages`). **Verified**: `apps/api/src/__tests__/journeys/spk-at-009.spec.ts`.

## Events (`communications.events.ts`)

`communications.notification_composed`, `communications.notification_queued`,
`communications.delivery_requested` (consumed by this module's dispatch handler),
`communications.notification_dispatched`, `communications.notification_suppressed`,
`communications.recipient_revoked`, `communications.delivery_provider_accepted`,
`communications.delivery_delivered`, `communications.delivery_failed`,
`communications.delivery_unknown`, `communications.notification_read`,
`communications.notification_acknowledged`, `communications.calendar_feed_created`,
`communications.calendar_feed_revoked`, and (stage 3) `communications.delivery_retry_queued`,
`communications.push_device_registered`, `communications.push_device_revoked`. Payloads carry
identifiers only (never a push token).

Handlers registered: `communications.dispatch_notification` (`communications.delivery_requested`),
`communications.schedule_change_notice` (`scheduling.event_changed`),
`communications.notify_events_changed_together` (`scheduling.events_changed_together`),
`communications.deliver_waiting_notices` (`identity.account_linked`) and
`communications.deliver_waiting_notices_on_relink` (`identity.account_relinked`),
`communications.schedule_published_summary` (`scheduling.schedule_published`),
`communications.reevaluate_revoked_grant` (`identity.access_grant_revoked`),
`communications.reevaluate_restricted_access` (`identity.access_restricted`),
`communications.revoke_push_on_relink` (`identity.account_relinked`, failure owner support),
`communications.follow_person_merge` (`identity.persons_merged`, failure owner support),
`communications.notify_team_invitation` (`competition.team_invitation_created`),
`communications.notify_result_published` (`competition.result_published`),
`communications.notify_availability_request` (`competition.availability_requested`),
`communications.notify_result_reminder` (`competition.result_reminder_requested`),
`communications.notify_suspension` (`competition.suspension_changed`),
`communications.notify_dispute_submitted` (`competition.dispute_submitted`),
`communications.notify_dispute_decided` (`competition.dispute_changed`) (the last seven
with failure owner league manager), inbox handler `communications.delivery_receipt` (every provider
in `WEBHOOK_PROVIDERS`). Periodic jobs `communications.compose_activity_reminders` and
`communications.check_push_receipts` (300 s each, failure owner support). The events, handlers and job of message sequences are listed in their own section below.

A game that lost its calendar event but is still to be played (its fixture is `postponed` or
`unscheduled`, or `scheduled` when it already has its new date) is announced as "Postponed: ..." and
says that a new date will be told; only a game that was called off reads "Canceled: ..."
(SPK-FIX-002, SPK-COMMS-005). Both keep the notice kind `cancellation`; the postponed one carries
`waitsForDate` and the game (`fixtureId`) in its new details, so the app says "No date yet" and not
"Canceled", and takes the line off Home and the calendar once the game has its new date. The notice of
a new time or a new date of a game asks its players to answer again (SPK-CAP-003).

## Policy defaults (proposed, pending operator decisions DEC-012, DEC-020, DEC-062)

- Channel use is not yet approved by the operating team (SPK-COMMS-001). The mechanism exists; the
  defaults in `DEFAULT_COMMUNICATIONS_POLICY` are: operational → in-app (locked), push, email on,
  SMS off; promotional → in-app on, email, push and SMS off (SPK-UX-003). Promotional email is off
  until the person turns it on themself: the cautious default until the owner decides
  (DEC-012, DEC-062).
- `schedule_published`, `schedule_changed` and (stage 3) `activity_reminder` notices are
  supersedable, by `schedule_changed` and `cancellation` notices about the same subject.
- `availability_request` and `activity_reminder` are operational kinds (proposed split, DEC-062).
- Calendar feeds cover 30 days back and 365 days ahead.
- **Pending (DEC-012): the activity reminder lead time.** `COMMUNICATIONS_ACTIVITY_REMINDER_LEAD_MINUTES`
  (module settings, IF-43) has no default; unset, no activity reminder is composed. Whether and when
  invitations to contact details are messaged by the platform is part of the same decision.
- **Pending (DEC-020, DEC-061): push.** The adapter exists and is off until selected; the app's
  push registration (bundle identifiers, permission prompts) waits for DEC-061.

## Real email and push (DEC-020)

Two real adapters exist and are **off until the owner selects them**. Both call the service over
plain HTTPS with the platform's `fetch`; there is no vendor SDK. **Verified** only against a local
stub server that answers as the services' public API pages document (the pages are cited in the
code): `providers/{resend-email,expo-push}.provider.spec.ts`, `__tests__/real-adapters.spec.ts`,
`__tests__/message-links.spec.ts`, `kernel/__tests__/messaging-config.spec.ts`,
`src/__tests__/production-boot.spec.ts`. No message has been sent through the real services
(**pending**: accounts, a sending domain and a test with real mailboxes and phones). Text messages
(SMS) have no real adapter.

| Setting                          | For                                                                                                                                                                                                                |
| -------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `MESSAGING_EMAIL_PROVIDER`       | `resend`, `none` (or `fake` outside production)                                                                                                                                                                    |
| `MESSAGING_EMAIL_API_KEY`        | secret; the email service's key                                                                                                                                                                                    |
| `MESSAGING_EMAIL_FROM`           | sender address on a domain verified with the service; the facility's name is put in front                                                                                                                          |
| `MESSAGING_EMAIL_REPLY_TO`       | the inbox that answers go to                                                                                                                                                                                       |
| `MESSAGING_EMAIL_WEBHOOK_SECRET` | secret; `whsec_...` of the webhook endpoint `/v1/webhooks/messaging/resend`                                                                                                                                        |
| `MESSAGING_PUSH_PROVIDER`        | `expo`, `none` (or `fake` outside production)                                                                                                                                                                      |
| `MESSAGING_PUSH_ACCESS_TOKEN`    | secret; the push service's access token                                                                                                                                                                            |
| `MESSAGING_SEND_TIMEOUT_MS`      | how long one call may take before its outcome is `unknown` (15000)                                                                                                                                                 |
| `PUBLIC_LINK_BASE_URL`           | the one public https address message links are built on (`/v1/open`, `/v1/unsubscribe`); while `CUSTOMER_WEB=on` a link into the app names `CUSTOMER_WEB_ORIGIN` instead and `/v1/open` offers both ways (ADR-012) |
| `IDENTITY_STAFF_SITE_URL`        | identity's setting: a notice about somebody's own work links to `/workspace` there                                                                                                                                 |
| `PUBLIC_LINK_SECRET`             | secret; signs unsubscribe links                                                                                                                                                                                    |
| `COMMUNICATIONS_POSTAL_ADDRESS`  | the facility's postal address, printed under promotional email; without it none is sent                                                                                                                            |

The process refuses to start when a selected adapter lacks one of its settings (`kernel/config.ts`)
or `PROVIDER_DECISIONS` does not carry `messaging=DEC-020` (`IntegrationRegistry`).

- **Answers of the service.** Accepted; refused for good (`PROVIDER_REJECTED`); "later" (a rate
  limit, a server error, a refused connection): the attempt goes back to the queue with the same
  idempotency key and a growing wait (`retryLater`: 8 tries over about two hours), then fails and
  the front desk hears of it; no answer in time: `unknown`, never retried blindly (§4.12).
- **Bounces and complaints.** A receipt that says the address does not work or its owner reported
  spam is stored by address fingerprint (`undeliverable_addresses`, migration 1015). Later email to
  it fails at once (`NO_ADDRESS`). A bounce is lifted when the person confirms the address again; a
  spam complaint is not.
- **Dead push tokens.** A token the service no longer knows retires that device
  (`not_registered`), both from the answer to the send and from the delivery receipt, which
  `communications.check_push_receipts` asks for after 15 minutes and for at most 24 hours.
- **What an email looks like** (`providers/email-content.ts`). Subject, plain text and simple HTML;
  the facility's name as sender; a reply-to; one https link that opens in any mail app. A
  promotional email also has the postal address, an unsubscribe link and the one-click headers of
  RFC 8058; opening the link shows a page with a button (mail scanners open links), pressing it or
  the mail app's own button records the choice once.
- **A child's name goes only to a confirmed address.** A protected notice, or one about somebody
  else than its reader, is sent only to an email address or phone its owner confirmed; without one
  the attempt fails `NO_ADDRESS` with the reason in words.

## Message templates and sequences (SPK-COMMS-009, proposed amendment PA-05)

**Status.** The requirement is **Proposed** (`docs/package-a/proposed-specification-amendments.md`,
PA-05) and its open values are **Pending decision** (DEC-099: the set of messages per program, K1;
who sends and on which days, K2; which reminders are automatic, K3). What the code does while an
organization has the capability `message_sequences` turned on is **Verified** by
`__tests__/message-sequences.spec.ts`, `__tests__/message-sequences-schema.spec.ts`,
`sequences/due-time.spec.ts`, `communications.machines.spec.ts` and, in the contracts,
`packages/contracts/src/communications-sequences.spec.ts`. The switch is off unless an
organization turns it on (ADR-002).

**What it is.** Staff keep reusable **templates** (a title and a text with named placeholders,
essential or promotional) and **sequences** (ordered steps: a template and a number of days before
or after an anchor date, at a facility-local time). When a season is created or an offering is
published, every active sequence that applies produces that record's **message schedule**: one
scheduled message per step. Nothing is sent until a staff member confirms a message. A confirmed
message is sent when it is due through `NotificationsService.composeAndQueueIn`, with its audience
as a definition, so recipients, consent and preferences are resolved at send time (SPK-COMMS-003,
SPK-COMMS-006, SPK-COMMS-007).

### Tables (migration `1013`)

| Table                    | Purpose                                                                                                                                                                                                                                                                                                          |
| ------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `message_templates`      | name (one active template per name), category `operational/promotional` (fixed for good, SPK-COMMS-007), title, body, status `active/archived`, versioned by `revision`                                                                                                                                          |
| `message_sequences`      | name, facility (whose zone its times are read in; fixed), `subject_type` `season/offering` (fixed), `scope_id` (a competition or a program; null: every one; a reference without a cross-module key), `active`                                                                                                   |
| `message_sequence_steps` | sequence, template, `position`, `anchor` (`registration_opens`, `registration_closes`, `starts`, `ends`, `first_game`), `offset_days` (-365..365), `send_time_local` (`HH:MM`, or null for the policy's time), `retired_at` (a removed step; never brought back)                                                 |
| `scheduled_messages`     | one per step and season or offering: facility, sequence, step, subject, `anchor_at`, `due_at`, status, `attention`, the edited copy (`edited_title/body/by/at`), the exact confirmed text (`confirmed_title/body/by/at`), skip and cancel facts, `notification_id` and `sent_at` of what it produced, `revision` |

Lifecycle: `ScheduledMessageMachine` in `packages/contracts/src/state-machines.ts`
(`needs_confirmation → confirmed | skipped | canceled`; `confirmed → sent | needs_confirmation |
skipped | canceled`; `skipped → needs_confirmation | canceled`; `sent` and `canceled` final).

Database-enforced invariants (each proved by a test in `__tests__/message-sequences-schema.spec.ts`):

- one scheduled message per step and record (`scheduled_messages_step_subject_idx`), so a
  replayed event, a second worker or a repeated request creates nothing twice;
- the status check lists exactly the machine states; a row is inserted only as
  `needs_confirmation`; the trigger `scheduled_messages_guard` allows exactly the machine's moves
  (`scheduled_messages_machine`);
- a `sent` or `canceled` row is never changed and no scheduled message is deleted;
- a message never changes its step, sequence or record;
- `confirmed` and `sent` carry the confirmed text, who confirmed and when, and a due time; no
  other state keeps them; a due time comes with its anchor date;
- a confirmed text holds no placeholder marks (`scheduled_messages_no_raw_placeholder`);
- `sent` names the notification it produced and when; one notification belongs to one message;
- an edited copy is a title and a body together with who edited and when;
- organization-scoped composite foreign keys everywhere (facility, sequence, step of that
  sequence, template, notification);
- a template never changes its category; a sequence never changes its facility or kind of record;
  a step stays in its sequence, with a known anchor, offset and time of day.

### Endpoints

| Method | Path                                                    | Who (action)                                                                                                                      |
| ------ | ------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| GET    | `/message-placeholders`                                 | readers (`communications.read_message_schedule`): the placeholder vocabulary                                                      |
| GET    | `/message-templates`, `/message-templates/{id}`         | readers                                                                                                                           |
| POST   | `/message-templates`                                    | managers (`communications.manage_message_templates`)                                                                              |
| PATCH  | `/message-templates/{id}`                               | managers: name, title, body, archive or reactivate; never the category                                                            |
| GET    | `/message-sequences`, `/message-sequences/{id}`         | readers, within their facilities                                                                                                  |
| POST   | `/message-sequences`                                    | managers of the facility (`communications.manage_message_sequences`); created switched off                                        |
| PATCH  | `/message-sequences/{id}`                               | managers: name, scope, switch on or off                                                                                           |
| POST   | `/message-sequences/{id}/steps`                         | managers: add a step                                                                                                              |
| PATCH  | `/message-sequences/{id}/steps/{stepId}`                | managers: change a step; its unsent messages follow                                                                               |
| POST   | `/message-sequences/{id}/steps/{stepId}/remove`         | managers: retire a step; its unsent messages are canceled. **Not gated** (it creates nothing)                                     |
| GET    | `/message-schedules/{subjectType}/{subjectId}`          | readers: the schedule, each message with its text as it stands and what it produced                                               |
| POST   | `/message-schedules/{subjectType}/{subjectId}/generate` | managers: produce the missing messages for a record that existed before its sequence; existing ones are kept                      |
| GET    | `/scheduled-messages/{id}`                              | readers                                                                                                                           |
| GET    | `/scheduled-messages/{id}/preview`                      | managers (`communications.preview_scheduled_message`): the text, what is missing, and the recipients now by name and count only   |
| POST   | `/scheduled-messages/{id}/edit`                         | managers (`communications.confirm_scheduled_message`): an edited copy for this message, or back to the template                   |
| POST   | `/scheduled-messages/{id}/confirm`                      | managers: stores the exact text; refused for a missing placeholder (`UNFILLED_PLACEHOLDER`), no date (`NO_DUE_TIME`), a long text |
| POST   | `/scheduled-messages/{id}/skip`                         | managers (`communications.skip_scheduled_message`). **Not gated**                                                                 |
| POST   | `/scheduled-messages/{id}/restore`                      | managers: a skipped message needs confirmation again                                                                              |

Readers are the staff who read notifications; managers are league manager, program manager,
general manager and system administrator (**Proposed** roles; the review observed that managers
hold the template and broadcast permissions; who sends is K2 of DEC-099). Every write is
`@Idempotent()`, zod-validated, classified `@NoRecordAuthority`, and runs in `UnitOfWork.run` with
an audit record and an outbox event.

### Behaviour of message sequences: verified

- **Producing a schedule.** `competition.season_created` and `catalog.offering_published` produce
  one message per live step of every active sequence whose kind of record matches, whose
  `scope_id` is null or the record's competition or program, and (for an offering) whose facility
  is the offering's. A season belongs to no facility: the sequence's facility gives the zone.
  Idempotent under replay.
- **Due time** (`sequences/due-time.ts`, SPK-SCHED-008): the anchor's date in the facility zone,
  plus the step's days, at the step's local time (or the policy's). Daylight-saving changes follow
  the scheduling module's rule. A record without the anchor date (no game scheduled yet, no
  registration window) leaves the message without a due time, and it cannot be confirmed.
- **Placeholders** (vocabulary in `packages/contracts/src/api/communications-sequences.ts`):
  `season_name`, `competition_name`, `offering_name`, `start_date`, `end_date`,
  `registration_opens_date`, `registration_closes_date`, `first_game_date`, `first_game_time`,
  `field`, `facility_name`, filled from the owning module's port every time
  (`sequences/subject-facts.ts`); the field of a season's first game comes from this module's own
  calendar projection of the scheduling event behind the fixture. A name outside the vocabulary,
  or a stray `{{`, is refused when a template or an edited copy is saved. A placeholder the record
  cannot fill is named by the preview and blocks confirmation; the database refuses a confirmed
  text with placeholder marks, so a raw placeholder is never sent.
- **Confirmation.** Confirming stores the text with the record's details as they are then, and
  that exact text is what is sent.
- **Following the record.** `competition.season_updated`, `competition.fixture_changed`,
  `catalog.offering_updated` and `catalog.offering_archived`, a changed step and a changed template
  review every message that can still change: a moved anchor date moves the due time and a
  confirmed message returns to `needs_confirmation` (`attention: anchor_moved`); a confirmed
  message whose text would now differ from what was confirmed returns too (`text_changed`); an
  archived record or a removed step cancels what was not sent. The same review runs again
  immediately before a message is sent, so a date that moved without its event having been handled
  yet sends nothing.
- **Sending** (`communications.send_scheduled_messages`, K-06 periodic job, 300 s, failure owner
  support): confirmed messages that are due, each in its own transaction, claimed with
  `FOR UPDATE SKIP LOCKED`. The audience is a definition read then: the season's team entries
  (statuses of the policy) or the participants of the offering's live enrollments. The notice is a
  `staff_broadcast` in the template's category, `protected` for an offering (who is enrolled is
  customer-private). Someone who opted out between confirmation and sending receives nothing;
  someone who joined receives it. With nobody to address, or more teams or people than one notice
  holds (100 team entries, 500 people), nothing is sent and the message returns to
  `needs_confirmation` (`no_audience`, `audience_too_large`). A message that fails raises one
  `communications.scheduled_message_send_failed` exception for support and is tried again on the
  next run. The job reads the due messages page by page and passes over the ones it cannot send
  now (an organization with the switch off, a failing message), so they never hold back the
  messages behind them. The exception is not closed by a later success: closing it stays a staff
  step.
- **Capability off.** The two producing handlers create nothing, the job sends nothing (a message
  confirmed earlier waits), and creating or changing a template or a sequence, producing a
  schedule, and editing, confirming or restoring a message answer ACCESS_DENIED
  `CAPABILITY_DISABLED`. Reads, skipping a message and removing a step stay available, and the
  following handlers keep existing messages truthful (they send nothing). Ordinary notices are
  untouched.
- **Scope** (§4.14): a facility-scoped manager manages the sequences and messages of their
  facilities only, and a facility-scoped reader lists only those.

Events: `communications.message_schedule_generated`, `communications.scheduled_message_changed`
(`confirmed`, `edited`, `skipped`, `restored`, `canceled`, `rescheduled`, `reopened`),
`communications.scheduled_message_sent`. Payloads carry identifiers only, never the text.

Handlers registered (all in `apps/api/src/__tests__/event-handler-manifest.json`):
`communications.schedule_season_messages` (`competition.season_created`),
`communications.follow_season_messages` (`competition.season_updated`),
`communications.follow_season_first_game` (`competition.fixture_changed`) with failure owner league
manager; `communications.schedule_offering_messages` (`catalog.offering_published`),
`communications.follow_offering_messages` (`catalog.offering_updated`),
`communications.cancel_archived_offering_messages` (`catalog.offering_archived`) with failure owner
program manager.

### Assumed defaults of message sequences (proposed; open values pending decision, DEC-099)

Policy content in `sequences/message-sequences.policy.ts` (`MESSAGE_SEQUENCE_POLICY`), not
constants in the services. Each value is **Proposed**; what it stands in for is **Pending
decision**.

| Value                         | Assumed default   | Open value                                                                  |
| ----------------------------- | ----------------- | --------------------------------------------------------------------------- |
| `automaticSending`            | `false`           | K3, which reminders are automatic: none; nothing is sent without confirming |
| `defaultSendTimeLocal`        | `09:00`           | K2, who sends and on which days; a step may name its own time               |
| `seasonAudienceEntryStatuses` | `approved`        | K1, the set of messages per program and who they reach                      |
| `noticeKind`                  | `staff_broadcast` | the essential or promotional split is DEC-062                               |
| `sendIntervalSeconds`         | `300`             | technical                                                                   |

The set of messages per program (K1) is not code at all: it is the templates and sequences staff
write. No template or sequence ships with the module.

### Known gaps of message sequences

- `scope_id` is stored unverified: competitions and programs belong to other modules and there is
  no cross-module key.
- A season's audience is its team entries; a season with more than 100 entries, or an offering
  with more than 500 participants, cannot be addressed by one notice, so such a message is not
  sent (`audience_too_large`). Splitting one message over several notices is not built.
- An offering's anchors are its own dates; its first session is not an anchor.
- Placeholder values are written in English (`en-US`) in the facility's zone.
- A switched-off sequence produces nothing more; messages it already produced stay and can be
  skipped.
- Nothing recalls a notice once it was sent; a sent message is final.
- Not verified here: PostgreSQL (`TEST_DATABASE_URL`); every test ran on PGlite. The sending job
  claims rows with `FOR UPDATE SKIP LOCKED` and the unique index answers a second insert, but two
  truly concurrent workers were not exercised.

## Team waiting list notices (SPK-COMP-006, QA M-5 and M-7) — 2026-11-15

**Verified** (`services/team-waiting-notices.ts`; `__tests__/team-waiting-notices.spec.ts`, every
test driven by competition's own commands over the API and the outbox):

- Migration `1014_communications_team_waiting_kinds.sql` adds the operational kinds
  `team_place_offer` and `team_waiting_list` (`categoryByKind`: both `operational`, never
  promotional). The existing notification path delivers them: no new provider, no new channel.
- `communications.notify_team_place_offered` (`competition.team_place_offered`): one protected
  `team_place_offer` notice to the people holding captain or co-captain on the entry at the
  clock (subjects, so whoever holds `receive_messages` over a youth captain hears too). It names
  the team and the division, says until when the offer is open (the division's facility zone,
  SPK-SCHED-008; UTC, and it says so, when the division names no facility) and that it is
  answered in the app.
- `communications.notify_team_place_offer_resolved` (`competition.team_place_offer_resolved`):
  one short `team_waiting_list` notice when the offer was accepted, declined, withdrawn by staff
  or expired. An offer closed because the team itself was withdrawn or rejected composes nothing
  here (the next notice says it once).
- `communications.notify_team_waiting_status` (`competition.team_entry_status_changed`): one
  `team_waiting_list` notice when the entry is moved onto the waiting list (by staff, or by a
  placement into a full division) and one when it leaves the list by withdrawal or rejection.
  Leaving it by accepting a place is told by the offer notice; any other status change composes
  nothing.
- Each handler is in the event handler manifest and idempotent under replay (keyed on the source
  event id). Recipients are resolved at send time and re-checked before dispatch; each person's
  channel preferences apply as for any operational notice.
- With `team_waitlist` off, competition refuses to wait, offer and accept, so none of these facts
  is announced and no notice is composed; the handlers themselves read no capability, because
  declining, withdrawing and expiring stay possible with the switch off and are still told.

**Proposed**: the wording of the five notices; that a declined offer is also told (so that the
other role holder learns of it).

**Not built**: the customer app's Home does not list these kinds in a section of their own (they
are in the inbox and go out by push and email as any operational notice); a rostered player who
is not a captain or co-captain is not told.

- `communications.notify_desk_reserved` (`enrollment.desk_reserved`, SPK-REG-006, SPK-PAY-012): one
  protected `payment_attention` notice to the household adult and the payer with the desk code, the
  facility and the deadline in the facility's time.
- `communications.notify_desk_payment_due_soon` (`enrollment.desk_payment_due_soon`, SPK-REG-006,
  SPK-COMMS-002): one protected `payment_attention` reminder to the same people while the place still
  waits for its payment. Enrollment decides when (a day before the deadline, or three hours before
  when it is closer) and is asked again when the notice is written (`DESK_RESERVATION_STATE_PORT`,
  implemented by enrollment as `DESK_RESERVATION_STATE_IMPL` and resolved lazily), so a place that
  was paid or given up in between is not reminded about. **Verified**,
  `enrollment/__tests__/desk-reservations.spec.ts`.
- `communications.notify_desk_reservation_ended` (`enrollment.desk_reservation_ended`): one protected
  `registration_outcome` notice when the place was released at the deadline or by staff; a family
  that gave the place up itself is not told what it just did. **Verified**,
  `enrollment/__tests__/desk-reservations.spec.ts`.

## Team application notices (SPK-COMP-004)

**Verified** (`services/team-entry-notices.ts`; `__tests__/team-entry-notices.spec.ts`, over the API
and the outbox):

- `communications.notify_team_entry_decision` (`competition.team_entry_status_changed`): one
  protected, operational `registration_outcome` notice to the captain and co-captains when league
  staff accept an applied team (the league, the season, the division when it has one, the next
  step) and one when they do not. The staff reason is not put into the message (§4.14): the team's
  page in the app shows it. One notice, too, when an applied or accepted team is withdrawn: it plays
  no more games, and what was paid for it is a question for the front desk (nothing is promised). A team that joins or leaves the waiting list is told by the notices above.
- `communications.notify_team_placed` (`competition.team_entry_placed`): one such notice when an
  accepted team gets its division afterwards or moves to another one. It names the division the
  team has when the notice is composed, so a team moved twice in a row is told once, and a division
  the acceptance already named is not told again.
- The provider registers its own handler, so `communications.module.ts` only lists the class.
- The fee a team is asked to pay afterwards is told by finance
  (`finance.notify_obligation_created`), when finance staff record it.

**Not built**: staff get no message when a team applies; they see the number beside "Teams and
placement" (`GET /v1/me/attention`), in the season's "Needs your call" and on the season's card.

## Stage 3 (COM-01 … COM-06)

No communications behaviour of stage 3 is a Package G capability: none of the K-12 capability
switches of that stage (DEC-016) applies to this module. The one switch this module has is
`message_sequences` of the proposed amendment PA-05 (above); nothing else here is behind a
capability switch. What stays
undecided is policy and provider choice, kept as configuration without defaults or as fakes:
channel approval and the essential/promotional split (DEC-012, DEC-062), the reminder lead time
(DEC-012), the messaging provider (DEC-020) and app push registration (DEC-061).

- **COM-01 push devices — verified** (`__tests__/push-devices.spec.ts`): register, refresh on
  re-registration (one row), move a token from another account (older row revoked
  `reregistered`, one transaction; a registration whose insert loses a race retries once and then
  revokes the winner's row as `reregistered`, so both answer 201 and one row stays active. The
  insert race itself is proved under PostgreSQL only: the first registration is held uncommitted
  after its insert until the second blocks on `push_devices_active_token_idx`, whose real 23505
  fails the second's insert. PGlite runs one transaction at a time, so there the test makes the
  second registration's first pass throw a unique-violation error before it writes anything: only
  the retry path is exercised, not the index), list and revoke; the token is never returned,
  logged, audited or put in an event (`tokenHint`); push fans out to every active device and never
  to a revoked one; no device → `NO_ADDRESS` without a front-desk exception, the in-app notice is
  delivered; `identity.account_relinked` revokes the account's devices last registered or
  refreshed at or before the relink instant, the event's `occurredAt` (`account_relinked`,
  SPK-AT-025, §4.12, replay-safe; the audit records the instant). A device the recovered sign-in
  registers or refreshes before a late follow-up runs stays active. The handler depends on
  identity enqueuing the event in the relink transaction, so that `occurredAt` is the relink
  instant (`accounts.service.ts`; the late-follow-up test fails if it were stamped at dispatch).
  Not covered, and an operating assumption: the comparison orders two wall-clock stamps from
  different processes (`occurredAt` from the process that ran the relink, `last_seen_at` from the
  one that handled the registration or refresh), so all API processes must share a synchronized
  clock. A registration or refresh by the old sign-in whose stamp falls after the relink instant
  stays active: one made up to the clock offset between those processes before the relink (an
  instance whose clock runs ahead, a backward clock step), or one authenticated before the relink
  committed and stamped after it. The window is the clock offset plus the relink's commit
  latency plus the request latency. The handler runs once, so such a device keeps receiving
  pushes until the owner revokes it or another account registers its token (Known gaps). The
  database refuses two active registrations of one token and inconsistent
  token/status/revocation columns; push, email and SMS fakes are in the integration register
  (DEC-020).
- **COM-02 retry, names, inbox revision — verified** (`__tests__/delivery-retry.spec.ts`): a failed
  external attempt is retried as a new queued attempt (the failed row untouched, audited with the
  reason, delivered by the next worker pass); front desk is refused; a second retry, an `unknown`, a
  queued, an in-app attempt and a revoked recipient (re-checked as at dispatch) are refused with
  nothing queued; the database trigger and unique index refuse the same; `GET …/deliveries` names
  every recipient (`displayName`, identity's `displayNames`); inbox items carry `revision` and
  `subjectPersonIds`, and read/acknowledge refuse a stale `expectedRevision` for a change (a repeat
  of one already recorded answers the current item, 2026-11-09).
- **COM-03 team role holders and competition notices — verified**
  (`__tests__/competition-notices.spec.ts`): a co-captain (and a captain) without a roster row is a
  team-audience recipient while the role is effective, re-checked at dispatch when it ends;
  `competition.team_invitation_created` with a known recipient queues one protected
  `team_invitation` notice (the invitee if an adult, a child invitee's guardian through
  `receive_messages`); one addressed to a contact queues it for the adults who proved that contact
  and none when nobody did; `competition.result_published` queues
  one `result_published` notice to both entries' team audiences, naming the local day of the game
  (the same teams meet more than once).
- **COM-04 preference import — verified** (`__tests__/preference-import.spec.ts`):
  `importPreferences` is refused for any principal but the batch's import principal; importing twice
  writes once (same outcome, one record, one audit); different content is
  `IMPORT_CONTENT_MISMATCH`; the mandatory operational in-app notice stays on whatever is imported;
  a person's own later choice is kept by later imports.
- **COM-05 person merge follow-up — verified** (`__tests__/person-merge.spec.ts`, merges through
  identity's API): the survivor's inbox lists, reads and acknowledges the merged person's notices
  (a protected one re-checked for the survivor) without rewriting a row; disagreeing explicit
  preferences resolve to opted out and raise one `communications.merged_preference_conflict`
  exception for support; the mandatory in-app notice still goes out; the survivor's own later
  choice wins; a replayed merge event raises nothing new. **Proposed:** identity's merge chain is
  consulted only when a merge involves the person (their canonical id differs, or this module has
  followed a merge into them), so until the follow-up of a fresh merge has run the survivor reads
  only their own rows (`services/merged-persons.ts`).
- **COM-06 availability requests and activity reminders — verified**
  (`__tests__/competition-notices.spec.ts`, `__tests__/activity-reminders.spec.ts`):
  `competition.availability_requested` queues one protected `availability_request` notice per
  request (adult players themselves, guardians of child players), with the fixture start in the
  facility's zone; a replayed event queues nothing; without
  `COMMUNICATIONS_ACTIVITY_REMINDER_LEAD_MINUTES` the reminder job composes nothing; with it each
  published event revision starting within the lead time is reminded once (a second pass or a
  concurrent worker composes nothing, a moved event is reminded again for its new revision and its
  old reminder's unsent part is superseded); the database refuses a second mark per revision and
  any change to a mark.

**Integration notes (stage-3 branch).** `PersonDirectoryPort.displayNames` /
`personIdsResolvingTo` (identity, ID-01) and `TeamEntryQueryPort.roleHolders` (competition,
CMP-01) are declared on the core branch and implemented on their owners' branches; this module's
tests run with `__tests__/support.ts` doubles that answer from the owner's implementation when
present and otherwise follow the declared contract. On this branch alone, other modules' flows that
resolve a team audience or read `GET /notifications/{id}/deliveries` reach the declared stubs until
those branches are merged. The new routes need `docs/api/openapi.json` regenerated
(`pnpm build && pnpm openapi`) and are classified with `@NoRecordAuthority`, which the migration
module's route classification counts once MIG-00 lands.

## Kernel notes

- **Recovery and shutdown (R3-OPERATIONS-05, R3-OPERATIONS-10, §5.8, §4.12):** while an
  organization recovers from a restore the delivery worker claims none of its queued attempts, so
  nothing reaches a messaging provider until `POST /v1/recovery/resume`
  (`__tests__/delivery-recovery.spec.ts`); `DeliveryWorker.stop()` claims nothing more and resolves
  once the batch in flight has recorded its outcomes, so the worker process's bounded stop waits
  for a hand-off instead of cutting it off (`__tests__/worker-stop.spec.ts`). **Verified**.
- The kernel's outbox dispatcher runs every handler inside a transaction with its consumption
  record, so the provider call cannot live in the `communications.delivery_requested` handler
  itself (§4.11). The handler does the transactional half (recipient re-check, attempts) and
  `DeliveryWorker` performs the hand-off outside any transaction, nudged after commit and otherwise
  driven by its own poll loop (`start()` in every non-test process; tests call `runOnce()`).
- Each adapter authenticates its own webhook over the raw bytes received (`webhooks.read`), before
  anything is recorded. The fake's HMAC secret is `COMMUNICATIONS_FAKE_WEBHOOK_SECRET` when set,
  else the published test constant (`providers/fake-messaging.provider.spec.ts`).

## Stage-6 integration — verified 2026-10-31

- Notice titles built around stored names (R2-TENANCY-INPUT-02, SPK-COMMS-002, SPK-COMMS-005): an
  event title or team name may itself be 200 characters, the compose limit for a whole title. The
  schedule notices ("Schedule changed:", "Canceled:", "Scheduled:"), the activity reminder
  ("Reminder:") and the competition notices ("Team invitation:", "… are you available?", "Result
  published:") build their titles with `noticeTitle` (`communications.shared.ts`), which keeps the
  words around the name and shortens only the name, ending it in `…` and never splitting a
  surrogate pair. Before this, `ModuleComposeNotificationBody` refused the title inside the handler
  or the job and the notice was never composed (`__tests__/notice-titles.spec.ts`, a 200-character
  event moved, reminded and canceled).
- The activity reminder job composes each due entry in its own transaction and no longer stops at
  the first failure: a failing entry raises one `communications.activity_reminder_failed`
  exception for `support_operator` (per event revision), its mark is not claimed so the next run
  tries it again, and the other entries are reminded (same test file).

## Park UI redesign gaps — verified 2026-11-06

Verified by `__tests__/composer-counts.spec.ts`:

- `POST /v1/notification-audience-counts` (a read; `communications.preview_recipients`, audience
  authorized as for a preview): the count of people the audience resolves to now and, per channel,
  reachable / opted out (a stored choice) / off by the policy default / without a provider. No
  name, id or contact detail is returned. The defaults remain the engineering placeholder pending
  DEC-012 and DEC-062.
- `GET /v1/me/inbox/unread-count`: delivered, unread in-app notices not replaced by a newer one
  and still entitled (protected re-check), capped at 99 (`capped`).

## Known gaps

- Pending: a per-person authority basis for protected notices to explicitly chosen people (an
  identity port for "active staff at facility"); until then protected content goes only through
  subject persons, team entries (roster and captain/co-captain holders) and staff roles.
- Customer audiences (subject persons, team entries, person ids) are not scoped by facility: persons
  are organization-wide, and what makes a customer audience "authorized" for a composer is
  POL-024 / DEC-012 (pending decision). Only the facility dimension is enforced today.
- A grant revocation that commits while the worker's hand-off claim transaction is open is ordered
  after that hand-off (identity's relationship authority reads grants without `FOR SHARE`); the
  record stays truthful, the window is one short transaction.
- A child leaving a team's roster is caught by the re-checks at dispatch, at the hand-off and in the
  inbox; there is no `competition.roster_changed` consumer failing queued attempts promptly.
- Activity reminders cover published events of this module's calendar projection that carry an
  event revision (entries projected before migration 1002 are reminded after their next change);
  composed reminders go out at once, not at a chosen instant before the start.
- A retry re-sends one attempt; there is no re-route to another channel and no bulk retry. Queuing
  a retry does not close the failed attempt's `communications.delivery_failed` exception; closing it
  stays a staff step.
- Triggers other than schedule publication/change/cancellation, team invitations, results and
  availability requests (registration outcome, placement, waitlist offer, payment attention,
  assignment offer, renewal, approved youth feedback) are composed by their owning modules through
  `NotificationsService.composeAndQueueIn` (IF-22). Invitation and claim codes for an email address
  are not notifications: identity queues them and `services/code-mail-sender.ts` hands them to the
  email provider (`__tests__/code-mail-sender.spec.ts`); a phone number is not messaged.
- Push, account recovery (SPK-AT-025, COM-01): the relink revocation orders the event's
  `occurredAt` against `last_seen_at`, two wall-clock stamps from different processes, so it holds
  only while the API processes' clocks agree. That is an operating assumption no deployment
  document records yet (hosting is DEC-021, **Pending decision**). A clock-free comparison needs
  the sign-in generation on both sides: identity putting the relinked account revision in the
  `identity.account_relinked` payload, the kernel principal carrying the account revision it was
  resolved at, and a new 10xx migration storing that revision on each device row at registration
  and refresh, so the follow-up revokes rows of an older generation. That is an identity and
  kernel change (**Proposed**), not made here.
- Push: a merged person's devices keep addressing the merged person until the app re-registers
  under the survivor's account (a refresh takes the account's current person over).
- A protected notice reached through a team role or roster row of a merged person is not served to
  the survivor's inbox (team membership is checked for the survivor's own id); unprotected ones are.
- The ICS feed is a projection of `scheduling.event_changed`; it carries the facility zone in the
  description and UTC instants, not VTIMEZONE blocks.
- Request text outside this module's contract is not checked here for control characters other
  than NUL. The kernel's `ZodValidationPipe` refuses U+0000 in every module's body, query and
  params with 400 `VALIDATION_FAILED` naming the field (R2-TENANCY-INPUT-04b, **Verified** in
  `kernel/__tests__/request-nul.spec.ts`); the shared command metadata (`reason`,
  `policyReferences`) still accepts the other C0 controls. Whatever is stored, the ICS rendering
  above never emits a control character.

## Messages between families and coaches (SPK-COMMS-010, proposed amendment PA-12) — 2026-12-12

**Proposed** behind capability `coach_messaging` (off by default; DEC-108, with DEC-109 for
safeguarding and retention and DEC-110 for limits). **Verified** by
`__tests__/message-threads.spec.ts` and `__tests__/message-threads-schema.spec.ts`. Code in
`threads/`, contracts in `packages/contracts/src/api/communications-threads.ts`.

### Model

- A **direct conversation** is between one adult customer and the coaches of one team entry, about
  one participant (the adult, or a child the adult holds `receive_messages` over). A **team
  thread** is one per team entry: its coaches post to every family of the team.
- The coach side is whoever holds `captain` or `co_captain` on the team entry now
  (`TEAM_ENTRY_QUERY_PORT.roleHolders`), never a stored list and never an id from the request. The
  family side of a direct conversation is the adult who opened it, re-checked on every read and
  write (`ThreadParties.viewerOf`); anyone else gets a protected NOT_FOUND.
- A family's answer to a team post is a message in the family's own direct conversation with
  `reply_to_message_id`; the team thread's read shows it under the post to the coaches and to
  that family only.
- People are returned as `{ personId, displayName }`. No contact point is read anywhere in
  `threads/`.

### Tables (migrations `1073`, `1074`)

| Table                        | Purpose                                                                                                    |
| ---------------------------- | ---------------------------------------------------------------------------------------------------------- |
| `message_threads`            | kind, context (`team_entry`), the adult and the participant of a direct conversation, `last_seq`, revision |
| `thread_messages`            | append-only: seq per thread, author and side, body, the game it is about, the post it answers              |
| `thread_message_withdrawals` | append-only correction row, one per message                                                                |
| `thread_read_cursors`        | how far each reader has read, per thread (a guardian's cursor is per participant acted for)                |

### Endpoints

| Method | Path                                                      | Who                                                                                                     |
| ------ | --------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| GET    | `/me/message-threads` (`side=family\|coach`)              | the caller's conversations with unread counts                                                           |
| GET    | `/message-contexts` (`fixtureId` or `teamEntryId`)        | whom the caller may write to and about whom, with the existing thread ids and the game's card           |
| POST   | `/message-threads`                                        | open (find or create) a direct conversation (`communications.message_coach`) or a team thread (a coach) |
| GET    | `/message-threads/{id}`, `/message-threads/{id}/messages` | a party of the conversation                                                                             |
| POST   | `/message-threads/{id}/messages`                          | a party; in a team thread only a coach (`communications.coach_team_messages`)                           |
| POST   | `/message-threads/{id}/read`                              | a party; also marks the caller's in-app notices about the conversation read                             |
| POST   | `/message-threads/{id}/messages/{messageId}/withdraw`     | the writer                                                                                              |
| POST   | `/message-thread-reviews`                                 | `communications.review_message_threads` (general manager, system administrator), with a reason          |

Opening and posting need the capability (`CAPABILITY_DISABLED` otherwise); reading, marking read
and withdrawing do not. Every command is idempotent; the review's transcript is withheld from the
idempotency store.

### Behaviour: verified

- Parties, as in the model; an adult's authority that ended, a coach who left the role and a
  participant who left the roster each lose what they should at once.
- `communications.thread_message_posted` composes one protected operational `thread_message`
  notice about the conversation (`subject: { type: 'message_thread', id }`), titled with the team
  name, with no message text and no person's name; a direct conversation gets one notice per run
  of unread messages.
- Read counts of a team post count the team's participants (the roster without its coaches) for
  whom someone has read it.
- Withdrawal leaves the row; participants read `body: null`, a review reads the original.
- Limits (`threads/messaging.policy.ts`, proposed defaults): 1,000 characters, 10 messages a minute
  and 200 a day per writer, 20 new direct conversations a day. The message limits count the
  writer's messages in all their conversations, and one writer's posts are taken one at a time (a
  transaction-scoped advisory lock per writer), so posting to several conversations at once cannot
  exceed them.
- A safeguarding review writes one audit record per conversation read (and one when none is
  found), with the reason and never the text.
- A safeguarding review is authorized at the facility of the team's division (§4.3): a reviewer
  whose role is scoped to one facility reads that facility's teams only and gets NOT_FOUND for any
  other team. A team with no facility of record (no division, or a division without a facility)
  and an id that names no team are reviewed by an organization-wide reviewer only, with the same
  NOT_FOUND for a scoped one. **Verified**: `__tests__/message-thread-reviews.spec.ts`.

### Known gaps of messages

- Class and camp coaches (workforce assignments) are not parties; only team entries are contexts.
- Polls are not built. Text messages are DEC-020 and DEC-062.
- No retention period and no deletion (DEC-109). Person merges are not followed.
- The body of a posted message sits in the idempotency store until its sweep.

## Injury report notice (staff S 4d, migration 1072) — verified 2026-11-21

`communications.notify_injury_report` on `competition.incident_reported`: an injury about a person
is one protected operational `injury_report` notice with that person as its subject (the guardians
holding `receive_messages` over a child hear about it, re-checked before dispatch), keyed on the
source event (a replay composes nothing). It says that a report was made, on which day it happened
(on the facility's clock, not the day of the report) and where to ask, in words for its reader:
"you" for an adult who alone is told, "your child" for a child's guardians, the person's name when
somebody else hears for an adult; the restricted narrative is never copied. Migration 1072 adds the kind to the check constraint (a
parallel branch adding another kind must merge both lists). Tested in
`apps/api/src/modules/competition/__tests__/session-incidents.spec.ts` and
`__tests__/result-and-injury-notices.spec.ts`.

`GET /v1/incidents/{id}/family-notice` (`services/incident-family-notice.service.ts`) tells the
reporter and the desk how far that notice got, counted by channel (waiting, arrived, opened, failed),
without naming a recipient: a delivered message has not been read, and "none" means that nobody was
reached and somebody must phone. Tested in
`apps/api/src/modules/competition/__tests__/injury-family-contact.spec.ts`.

## A missing result, a suspension, a dispute (SPK-RESULT-001, SPK-AT-013, SPK-RESULT-005) — verified 2026-12-23

- `communications.notify_result_reminder` composes two protected `result_reminder` notices from one
  reminder: the accepted officials are asked to submit the result in their workspace; the captains,
  whom the app refuses to submit one, are asked to send the score to the league office. Somebody who
  is both is asked once, to submit (`__tests__/result-and-injury-notices.spec.ts`).
- `communications.notify_suspension` tells the player (or their guardians) and the captains and
  co-captains of each team the suspension covers when it takes effect (for how many games or until
  when), is served or is lifted. The cause is never written (SPK-DISC-004): the player is sent to
  the league office. A proposal, a proposal turned down and a game served on the way are announced
  to nobody (`services/suspension-notices.ts`, `__tests__/suspension-notices.spec.ts`).
- `communications.notify_dispute_submitted` tells the captains of the team that submitted a dispute
  that it arrived; `communications.notify_dispute_decided` tells the captains of both teams the
  decision and what follows from it, never the reason staff wrote
  (`services/dispute-notices.ts`, `__tests__/dispute-notices.spec.ts`).
- Suspension and dispute notices use a kind that exists: `staff_broadcast` of category
  `operational`. A kind of their own needs a migration that re-creates `notifications_kind_check`
  after 1074.

## Notification topics, a mute per participant, quiet hours (SPK-COMMS-011, proposed amendment PA-20) — 2026-12-12

**Proposed** rule behind the capability `notification_topics` (off by default; DEC-124). **Verified**
by `__tests__/notification-settings.spec.ts`, `__tests__/notification-settings-schema.spec.ts` and
`services/quiet-hours.spec.ts`.

- **Model.** Every notice kind maps to at most one topic (`communications.policy.ts` `topicByKind`):
  `changes` (locked on), `reminders`, `coach_requests`, `results`, `new_programs`. Kinds with no
  topic (payment attention, injury report, waiting-list offer, thread message, and others) are
  never affected. `new_programs` is the promotional category of SPK-COMMS-007: it is read from and
  written to those rows (`PreferencesService.setPromotionalIn`), never stored twice.
- **Tables (migration `1077`).** `notification_topic_preferences`, `notification_participant_mutes`,
  `notification_quiet_hours` (minutes of the day and the facility whose clock they follow) and the
  append-only `delivery_preference_decisions` (`not_sent` for `topic_off` or `participant_muted`;
  `held` for `quiet_hours` with its attempt and release time).
- **Endpoints.** `GET /v1/me/notification-settings` (defaults when nothing is stored; open while
  the switch is off) and `PATCH /v1/me/notification-settings` (idempotent; refused
  `CAPABILITY_DISABLED` while off; a mute needs `receive_messages` over the participant, else the
  participant is "not found"). `GET /v1/notifications/{id}/deliveries` carries
  `preferenceDecisions`.
- **Delivery.** `NotificationsService.dispatch` asks `NotificationSettingsService.rulingFor` per
  recipient: a topic switched off, or a notice whose every subject is muted, creates no attempt on
  a channel the person can turn off, and writes the fact; the in-app notice is always written
  (SPK-COMMS-007). Inside quiet hours an external attempt is queued with `ready_at` at the
  window's end and a `held` fact. `DeliveryWorker` asks again at the hand-off, so a choice made
  after dispatch is honoured (`CHANNEL_DISABLED` plus the fact, or back to waiting), and
  `DeliveryRetryService` refuses to retry what the person has since switched off. Replays write
  each fact once (partial unique indexes).
- **Known gaps.** Choices are not carried when two person records are merged. Quiet hours follow
  one facility's clock per person. No staff screen lists the facts. Channels stay **Pending
  decision** DEC-062 and DEC-020.
