# scheduling module

**Owns:** Resources, configurations, conflict units, operating hours, closures, event series,
events, reservations, reservation units, party commitments, schedule drafts, publications

**Specification:** §3.7 (SPK-SCHED-001..009), §3.8 SPK-FIX-005 (fixture suggestions publish through
the normal scheduling command; the generator and SPK-FIX-001..004 data live in competition), §4.4
Scheduling, §4.5 "Resource must express physical overlap and configurations", §4.7 invariant 4,
SPK-AT-008/009/021, SPK-COMMS-005 (old and new practical details on every schedule notice)

**Migration range:** `packages/db/migrations/0300_scheduling_*.sql` … `0399`

**Status: implemented** (verified by `apps/api/src/modules/scheduling/__tests__` and
`time/recurrence.spec.ts`). Pending decisions are listed at the end. Labels follow §6.7:
**verified** (implemented and covered by the named test), **proposed** (implemented with a value or
reading that awaits a decision) and **pending** (not built until a decision is made).

**Capability switches:** none. Scheduling's own commands are core capabilities and are never behind
a per-organization switch. The Package G bookings that call the port's series methods (rentals
DEC-076, parties DEC-077) are switched off by default in the modules that own them (enrollment,
catalog; DEC-016); scheduling only accepts their `sourceType 'enrollment.booking'` events.

## Tables (migration `0300_scheduling_core.sql`; facility-scoped keys `0301`; closure withdrawal `0302`; closure transition guard `0303`)

| Table                                    | Purpose                                                                                                                                                                                                                                       |
| ---------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `resources`                              | Pitches, subdivisions (always with a parent), rooms, other spaces: dimensions, formats, default buffers, equipment, staffing, status `active/restricted/closed`                                                                               |
| `resource_configurations` (+ `_members`) | A physical arrangement: the set of resources that may operate simultaneously ("full pitch", "two halves")                                                                                                                                     |
| `conflict_units`                         | Atomic physical areas; `resource_conflict_units` maps a whole pitch to all of its subdivisions' units and a subdivision to its own                                                                                                            |
| `operating_hours`                        | Local windows per weekday for a resource or (resource null) the whole facility                                                                                                                                                                |
| `closures`                               | Facility- or resource-level `tstzrange` closures with impact preview, resolution and lifecycle `pending → active → lifted` (`withdrawn` from pending, with `withdrawn_at`, `withdrawn_by`, `withdrawal_reason`, migration 0302)               |
| `event_series`                           | Recurrence rule in facility-local wall-clock time + IANA zone, DST policies, exceptions                                                                                                                                                       |
| `events`                                 | Scheduled instants in UTC with the facility zone, buffers, `dst_resolution`, lifecycle `draft → published → canceled`, `published_revision`, owning record                                                                                    |
| `reservations` / `reservation_units`     | Holds per resource / per conflict unit for the occupied interval (scheduled ± buffers). `EXCLUDE USING gist (organization_id, conflict_unit_id, occupied) WHERE status = 'active'` is invariant 4                                             |
| `event_commitments`                      | Teams, people (officials, coaches, participants) and equipment committed to an event; exclusion on `(organization_id, party_type, party_id, occupied)`                                                                                        |
| `schedule_drafts` / `draft_changes`      | Autosaved drafts with base revisions (autosave keeps the base a target already holds, so a draft never re-bases silently, SPK-SCHED-005), author, validation results, publication status; changes `create/move/cancel/resize/resource_change` |
| `publications`                           | Append-only publication groups: actor, committed events, enqueued notices, remaining fixture obligations                                                                                                                                      |

Every table carries `organization_id`; references use composite `(organization_id, id)` keys.

## Endpoints (`/v1`, contracts in `packages/contracts/src/api/scheduling.ts`)

| Method          | Path                                          | Action                                                                                     |
| --------------- | --------------------------------------------- | ------------------------------------------------------------------------------------------ |
| POST/GET/PATCH  | `/resources`, `/resources/{id}`               | `scheduling.manage_inventory` / `read_inventory`                                           |
| GET             | `/resources/{id}/availability`                | `scheduling.read_schedule`; `start < end`, at most 31 days (R3-PERFORMANCE-04)             |
| POST/GET/PATCH  | `/resource-configurations[/{id}]`             | manage / read inventory                                                                    |
| POST/GET        | `/conflict-units`                             | manage / read inventory                                                                    |
| POST/GET/DELETE | `/operating-hours[/{id}]`                     | manage / read inventory                                                                    |
| POST/GET        | `/closures`, `/closures/{id}`                 | `scheduling.manage_closures` / read                                                        |
| POST            | `/closures/{id}/apply`, `/closures/{id}/lift` | `scheduling.manage_closures`                                                               |
| POST            | `/closures/{id}/withdraw`                     | `scheduling.manage_closures`; `{ reason, expectedRevision? }` (SCH-01)                     |
| GET             | `/closure-impact`                             | `scheduling.manage_closures`; `facilityId`, `resourceId?`, `start`, `end`; creates nothing |
| GET             | `/events`, `/events/{id}`, `/reservations`    | `read_schedule`; `read_event` allows a committed participant or a guardian with `view`     |
| POST/GET        | `/event-series`, `/event-series/{id}`         | `scheduling.manage_events`                                                                 |
| POST            | `/event-series/{id}/edits`                    | one / this and future / entire series, `preview: true` returns exactly which events change |
| GET             | `/facilities/{id}/schedule-limits`            | `scheduling.read_schedule`; the least rest between a team's games (SPK-SCHED-004)          |
| POST/GET/PATCH  | `/schedule-drafts[/{id}]`                     | `scheduling.manage_drafts`                                                                 |
| POST            | `/schedule-drafts/{id}/validate`, `/discard`  | `scheduling.manage_drafts`                                                                 |
| POST            | `/schedule-drafts/{id}/publish`               | `scheduling.publish_schedule`                                                              |
| POST            | `/events/{id}/move`, `/events/{id}/cancel`    | `scheduling.manage_drafts` + `publish_schedule`; single-change draft published at once     |
| GET             | `/events/{id}/detail`                         | `scheduling.read_event_detail` (staff; protected NOT_FOUND)                                |
| GET             | `/resource-availability`                      | `scheduling.read_schedule`; at most 14 days, 40 resources                                  |

Every POST/PATCH/DELETE is `@Idempotent()` and validated with zod; every write runs in
`UnitOfWork.run` with an audit record and outbox follow-ups. Publication records its outcome as an
operation (`scheduling.publish_schedule`) readable at `GET /v1/operations/{id}`; it is created in
the publication transaction itself, so it never stays `running` (R4-REPLAY-IDEMPOTENCY-02).

## Ports (`ports.ts`, provided by `SchedulingModule`)

- `EVENT_SCHEDULING_PORT` (IF-31) → `EventsService.createEvent/moveEvent/cancelEvent/getEvent` for
  owning records (fixtures, sessions, rentals), plus `createEventSeries`, `cancelEventSeries`
  (`EventSeriesService`) and `importEvent` (`EventImportService`). Every method joins the caller's
  unit of work (IF-28), so an owning record and its events commit or roll back together. Conflicts
  are `RESOURCE_CONFLICT` with `details.conflicts[]` (code, resource/unit, `conflictingEventIds`) and
  `details.conflictingEventIds`. `status: 'draft'` creates a placeholder that holds no space until a
  schedule draft publishes it (SPK-FIX-005).
  - `createEventSeries` (SCH-02, SPK-COND-003): weekly only, `count <= 52` or an `until` that
    produces at most 52 occurrences, expanded in the facility zone with the SPK-SCHED-008
    resolution rules. Detection runs once over every occurrence; any conflict answers
    `RESOURCE_CONFLICT { conflicts: [{ occurrenceIndex, occurrenceStart, conflictingEventIds,
details }] }` and writes nothing. A concurrent winner fails a reservation (exclusion
    constraint) and the same grouped error rolls the whole joined unit back.
  - `cancelEventSeries` (SCH-02): cancels the occurrences starting at or after `fromInstant`
    (default the Clock's now), releases their holds, one `scheduling.event_changed` per published
    occurrence, and ends the series; a replay cancels nothing more.
  - `sourceType 'enrollment.booking'` (`BOOKING_SOURCE_TYPE`) is for kinds `rental` and `party`;
    enrollment calls with `systemPrincipal(org, 'enrollment.booking')`, which schedules booking
    events only; staff need `scheduling.manage_events`.
  - §5.6 (K-11, IF-42): `createEvent`, `createEventSeries`, `moveEvent`, `cancelEvent` and
    `cancelEventSeries` assert `RECORD_AUTHORITY_PORT 'future_schedule'` for the facility inside
    the unit (ACCESS_DENIED `LEGACY_AUTHORITY`); `importEvent` never does.
  - `createEvents` (SPK-CAT-002, SPK-SCHED-001): up to 60 published events at the caller's own dates
    in the same spaces, all or nothing; every conflicting date is named and nothing is written
    (`__tests__/event-scheduling-port.spec.ts`).
  - `importEvent` (SCH-04, IF-40): see "Import" below.
- `AVAILABILITY_PORT` → `findAvailableSlots(resource, interval, duration, buffers)`.
- `CLOSURE_PORT` → `previewImpact`, `createClosure`, `applyClosure`, `liftClosure`,
  `withdrawClosure` (facilities, SPK-FAC-003/004/005). `withdrawClosure` (IF-11) withdraws a pending
  closure of any source, including the `maintenance` closure of a withdrawn restriction, and joins
  the caller's unit of work.
- `ClosureLiftGuards`: a module that backs closures with its own authority registers a guard that
  `liftClosure` runs inside its transaction before the lift; facilities refuses lifting a closure
  that backs an unreleased restriction outside its release (SPK-FAC-004).
- `RESERVATION_QUERY_PORT` → `listReservations` by facility or resource and interval (reporting, facilities).
- `FIXTURE_OBLIGATION_PORT` (step 4 of publication). Competition registers its implementation under
  `FIXTURE_OBLIGATION_IMPL`; without one, no obligations exist. Blocking obligations fail the group,
  the rest are recorded as `remainingObligations` on the publication (SPK-FIX-002).
- `SCHEDULING_POLICY` (`scheduling.policy.ts`): required rest per party kind and series limits.
- `PartyCommitmentSources` (`conflicts/party-commitment-sources.ts`): a module that holds party
  commitments in its own tables registers a source (workforce registers `workforce.assignments`
  for persons, its accepted and completed assignments). Detection and the post-lock re-check in
  `EventWriter.reserve` report overlaps and too-short rest against them as `party_overlap` /
  `insufficient_rest` with `externalCommitments: [{ source, id }]`, so scheduling never commits a
  person another module already holds (SPK-SCHED-004 official and assigned-coach overlap,
  SPK-STAFF-003). The owning module takes the same per-party advisory lock (`lockParty`) before it
  writes; scheduling never reads its tables (§4.2).

Test fixtures for downstream modules: `testing/scheduling-fixtures.ts` (`seedPitchWithHalves`,
`seedResource`, `seedOperatingHours`, `createScheduledEvent`, `createAppliedClosure`, `at`).

## Events (`scheduling.events.ts`)

- `scheduling.event_changed` — one per changed event: `change` (created, published, moved, resized,
  resource_changed, updated, canceled), `before` and `after` practical details (title, kind,
  instants, zone, facility, resources, status), owning record, parties, publication or closure id,
  and the event's `revision` after the change, so consumers order changes exactly (the outbox does
  not order events per aggregate, §4.12).
- `scheduling.events_changed_together` — when one decision changes several events (a published draft
  with more than one change, a series made, edited or canceled, a closure applied with
  `cancel_affected`): the group id, the publication if it
  was one, and every change with its old and new details. Each change is still its own
  `scheduling.event_changed`, which then carries the `groupId`; communications tells people once
  about the group (SPK-COMMS-002).
- `scheduling.schedule_published` — publication group with event ids, changes and remaining obligations.
- `scheduling.closure_applied` / `scheduling.closure_lifted`.
- `scheduling.closure_withdrawn` (IF-12) — closureId, facilityId, resourceId, interval, source,
  reason. No handler: a withdrawn closure never affected availability.

Draft events and drafts themselves never produce customer notices (SPK-SCHED-005).

## Behaviour notes

- Conflict detection (`conflicts/conflict-detector.ts`) gives early feedback: physical overlap on
  shared units including buffers, closures, operating hours, party overlap, required rest,
  compatible formats, resource status and configured arrangements, plus conflicts between changes
  of the same group (overlap and required rest). What holds under concurrent commands (§4.7):
  - physical overlap and party overlap: the exclusion constraints; a constraint failure inside a
    savepoint is converted to the same `RESOURCE_CONFLICT`;
  - closures (SPK-SCHED-009, SPK-FAC-003): closures hold no reservation rows, so
    `EventWriter.reserve` share-locks the event's conflict units and re-checks active closures
    after the lock, and `applyClosure` locks the closed area's units (every unit of the facility
    for a facility-wide closure) `FOR UPDATE` before reading the impact. A booking in flight is
    either in the impact (cancelled or left for resolution) or refused with a `closure` conflict;
  - configured arrangements (SPK-SCHED-002): detection locks the parent resource row of every
    requested subdivision (`FOR NO KEY UPDATE`) before reading sibling reservations, so bookings of
    sibling subdivisions are serialized;
  - required rest (SPK-SCHED-004): `EventWriter.reserve` takes a transaction-scoped advisory lock
    per committed party that needs rest (or that a registered `PartyCommitmentSources` source
    covers) and re-checks the gap, and the source's commitments, after it (`insufficient_rest`,
    `party_overlap`).
    Commands that reserve several events (publication, series edit) take these locks up front in
    one order (`EventWriter.lockHolds`); a deadlock that still occurs (40P01) is retried by
    `UnitOfWork`. Verified by `__tests__/concurrency.spec.ts` under PGlite and `TEST_DATABASE_URL`.
- Buffers (SPK-SCHED-001/003): each resource's default setup and cleanup is its turnover
  requirement. Every write path (create, move, series create and edit, draft changes, availability)
  holds at least the largest requirement among the resources it actually reserves; a larger
  requested value extends it, a smaller one is raised to it. An event keeps its own buffers only
  while it stays on the same resources.
- Inventory (SPK-SCHED-002, §4.7 invariant 4): on `PATCH /resources/{id}`, `conflictUnitIds` names
  the resource's own units; a whole space always keeps every unit of its subdivisions (the response
  lists the effective set). When a resource gains units (a new subdivision, or an update), they are
  added to its active reservations that have not ended, so an earlier whole-pitch booking still
  covers a half created later; if that space is already reserved by another event the inventory
  change is refused with `RESOURCE_CONFLICT`. Units a resource loses stay on its existing holds
  (they over-conflict, which is safe), and ancestors keep units of a former mapping.
- Publication (`ScheduleDraftsService.publish`) performs the seven SPK-SCHED-006 steps inside one
  transaction; a stale base revision (`STALE_REVISION`), any conflict or blocking obligation rolls
  everything back, the draft is marked `failed` with the reasons, and nothing is partially
  published.
- The publication's operation is created inside that same transaction (R4-REPLAY-IDEMPOTENCY-02,
  §4.8, §4.9, §4.12, verified: `__tests__/publication-interruption.spec.ts`). It commits only as
  `succeeded`, with the publication. A refusal after the publication started is recorded in a
  new transaction as one `failed` operation, which the request's idempotency key and its replays
  name (an unexpected error leaves the draft as it was). A process that stops mid-publication
  leaves neither a publication nor an operation stuck `running`, and the key records no committed
  work, so a retry with the same key publishes. An error that surfaces after the publication
  committed (a lost commit acknowledgement) records no failure: the stored error names the
  `succeeded` operation. A refusal by a precondition (draft not found, authorization, the
  draft's `expectedRevision`, a draft state that cannot publish) records nothing.
- Series store local time + zone; nonexistent local times shift forward (or skip) and ambiguous ones
  take the first occurrence (or second) per the series, recorded as `dst_resolution` on the event.
  SPK-SCHED-008 "require resolution": when the rule's local start time falls in a gap or an overlap
  on some date and the matching `nonexistentPolicy` / `ambiguousPolicy` was not sent, the series is
  refused (`VALIDATION_FAILED`, `details.code = dst_resolution_required` with the local dates); the
  defaults are never applied silently (`event-series.spec.ts`).
- Series edits follow the same rule (R3-TRACE-A-08, verified: `event-series.spec.ts`
  "R3-TRACE-A-08 / SPK-SCHED-008"). When a new `localStartTime` falls in a gap or an overlap on an
  in-scope date, `changes.nonexistentPolicy` / `changes.ambiguousPolicy` must name the resolution,
  or the edit and its preview are refused with `dst_resolution_required`. For a new time, the
  policy stored on the series does not count as a choice, because creation stores the defaults
  when it needed none. It does count for the series' own local start time, since creation (or the
  entire-series edit that set that time) required a choice wherever one was needed. Under `skip`,
  an occurrence whose new time does not exist on its date is canceled, never left at its old
  start. An occurrence's local start is the time it was asked for: one shifted out of a gap
  (02:30 published at 03:30, `shifted_forward`) stands for 02:30 (`requestedLocalOf`). A new
  local start records its own resolution even when the instant does not change (02:30 moved to
  03:30 on the spring-forward date is `exact`; 03:30 moved to 02:30 under `shift_forward` is
  `shifted_forward`). When the edit keeps the local start, only the axis it names is re-resolved,
  and only on occurrences that axis concerns: `nonexistentPolicy` on occurrences recorded
  `shifted_forward` (`skip` cancels them, `shift_forward` keeps them), `ambiguousPolicy` on
  occurrences recorded `first` / `second`. Every other occurrence keeps its instant and recorded
  `dst_resolution`, whatever the series' policy for the other axis says. An `entire_series` edit
  stores the chosen policy on the series, so the series and its in-scope occurrences agree
  (verified: `event-series.spec.ts` "R3-TRACE-A-08 / SPK-SCHED-008: an edit re-resolves only the
  axis it names"). The staff schedule draft editor answers this refusal: it names the dates,
  offers the policies in `details.options`, previews again with the choice and shows each
  occurrence's `dstResolution` (verified: staff `ScheduleDraftEditorScreen.test.tsx`
  "SPK-SCHED-008: a series move whose new time happens twice").
- A recurrence rule describes at most `maxSeriesOccurrences` (366) dates over HTTP and 52 through
  the port. `count` is bounded by the schema and `until` is not, so a longer rule is refused with
  `VALIDATION_FAILED` `details.code = SERIES_TOO_LONG` on both paths and is never cut short to its
  first dates while the stored rule names the later ones (R3-TIME-MONEY-04, verified:
  `event-series.spec.ts` and `time/recurrence.spec.ts` "R3-TIME-MONEY-04").
  `describesMoreThan(rule, max)` is exported for other modules that materialize recurrences.
- `GET /v1/reservations` and `GET /v1/resources/{id}/availability` cover an ordered window of at
  most 31 days (`SCHEDULE_QUERY_MAX_SPAN_DAYS`), the bound the customer booking search uses. A
  longer or reversed window is `VALIDATION_FAILED`, over HTTP and for in-process callers of
  `AvailabilityPort` / `ReservationQueryPort` alike, so one search walks and returns a bounded
  number of candidates: at most 8,928 slots at the 5-minute step (R3-PERFORMANCE-04, verified:
  `events.spec.ts` "R3-PERFORMANCE-04").
- Operating hours (SPK-SCHED-001/008) compare the local wall-clock start and end
  (`localMinuteSpan`), never the start plus elapsed minutes: a fall-back event 00:30 PDT to
  01:30 PST fits a 00:00-02:00 window, a spring-forward event 01:30 PST to 03:30 PDT does not fit
  one closing at 03:00. An event may end at 24:00 of its start day; one that runs past local
  midnight never fits (windows never span midnight). Conflict detection and the slot search share
  the rule (`events.spec.ts`).
- A revision-matched event write that matches no row (another command changed the event after it
  was read) answers `STALE_REVISION`, never an internal error (`EventWriter.cancel`, series edit).
- Facility boundaries (§4.3, migration `0301`): resources, events and closures carry
  `unique (organization_id, facility_id, id)`; a subdivision's parent, a closure's resource, an
  operating-hours window's resource, and a reservation's event and resource (reservations carry
  `facility_id`) belong to the row's own facility (`schema-invariants.spec.ts`).
- Concurrent publication (SPK-AT-008): drafts racing for the same pitch and halves commit a
  non-overlapping set (the whole pitch alone, or at most one booking of each half) with one event,
  publication and succeeded operation per committed draft and every other draft `failed`
  (`concurrency.spec.ts`, under PGlite and `TEST_DATABASE_URL`).
  Occurrence indexes are stable, and occurrences that already ended are never changed by an edit.
- Closure application either cancels affected published events (notices carry the closure id) or
  leaves them for staff resolution as an operational exception in the `scheduler` queue
  (`scheduling.closure_resolution_required`, dedupe `closure:<id>`). Once none of the events the
  exception names still holds the closed area, because each was canceled or moved, it is resolved
  with `{ outcome: 'events_settled', closureId }` (handler `scheduling.settle_closure_work` on the
  module's own `scheduling.event_changed`). A lift (the HTTP route, or the
  facilities release through `CLOSURE_PORT`, SPK-AT-021) reopens the area from the lift onward
  only, so in the lift's transaction it settles that exception, if still open or acknowledged, by
  what the closure actually blocked. An event it left for resolution is _displaced_ when it still
  holds the closed area (an active reservation: neither cancelled nor moved out) between the
  closure start and the lift, or the closure end if earlier; a finished event and one still running
  at the lift are both displaced (SPK-AT-009, SPK-SCHED-009):
  - no displaced event (the lift came first, or each was cancelled or moved): the exception is
    resolved with `{ outcome: 'closure_lifted', closureId }`;
  - every event the exception names is displaced: it stays open (or acknowledged) unchanged;
  - some are: it is resolved with `{ outcome: 'narrowed_on_lift', closureId, displacedEventIds }`
    and a narrower exception (same category, dedupe `closure:<id>:displaced`, `details.eventIds`
    the displaced events, `details.supersedes`) keeps them on Today.

  Transitions are audited as the `scheduling.closure_lifted` system actor (the releasing operator
  need not hold the scheduler queue), and the lift audit records `displacedEventIds` and which
  exceptions were resolved, kept open or raised. An exception someone else resolved or closed while
  the lift ran is left as they settled it, and the lift still succeeds (`closures.spec.ts`
  "closure lift after left-for-resolution events started", the concurrent case under PGlite and
  `TEST_DATABASE_URL`). A closure is withdrawn only while pending, before any such exception exists.
  Known gap outside this module (staff client): the closure screen offers its resolution builder
  only while a closure is active, so after a lift the displaced events are named by the Today
  exception only.

### Closure withdrawal and preview (SCH-01: SPK-FAC-003, SPK-SCHED-009) — verified

- `POST /v1/closures/{id}/withdraw` moves a pending closure to `withdrawn` (ClosureMachine
  `withdraw`) with the reason, actor and instant (the injected Clock), audit
  `scheduling.closure_withdrawn` and the `scheduling.closure_withdrawn` event. An active closure is
  `INVALID_TRANSITION` (it is lifted instead); a withdrawn closure is never applied, lifted or
  withdrawn again. A `maintenance` closure answers `RESOURCE_CONFLICT` `OWNED_BY_RESTRICTION` over
  HTTP: facilities withdraws it with its restriction through `CLOSURE_PORT` (§4.2). The route is
  classified `@RecordAuthority('future_schedule', 'unproven')`, like apply and lift.
- Database (migration 0302): a closure is `withdrawn` exactly when `withdrawn_at` is set; a
  withdrawn closure names its actor and a 1..2000-character reason and was never applied; the
  `closures_terminal_guard` trigger refuses any rewrite of a `lifted` or `withdrawn` closure
  (status, interval, area, facts, impact, resolution, revision).
- `GET /v1/closure-impact?facilityId&resourceId&start&end` returns the `ClosureImpact` that
  `POST /closures` stores (affected events, owning records, parties, and the customers, obligations
  and messages the contributors add) and writes nothing (no closure, audit or outbox row).
- Tests: `__tests__/closure-withdrawal.spec.ts` ("SPK-FAC-003: a pending closure is withdrawn and
  can never be applied", "the database rejects a withdrawn closure without withdrawal facts and a
  status change out of withdrawn", the preview and the `OWNED_BY_RESTRICTION` cases), under PGlite
  and `TEST_DATABASE_URL`.

### Port series, cancellation and authority (SCH-02, SCH-03) — verified

`__tests__/event-scheduling-port.spec.ts`: "SPK-COND-003: a series with one conflicting occurrence
writes nothing and lists that occurrence", "SPK-SCHED-008: weekly occurrences keep their local start
time across a daylight-saving change", "§5.6: a port reservation at a facility whose schedule
authority is legacy answers LEGACY_AUTHORITY" (with a deterministic `RECORD_AUTHORITY_IMPL` fake;
the migration module provides the real one), the joined-unit rollback, cancellation, the booking
rules, two racing series (one wins, the other writes nothing; PGlite and `TEST_DATABASE_URL`) and
"reservation and event created_at follow FixedClock". SCH-03: `EventWriter.insertEvent`,
`EventWriter.reserve` and series creation stamp `created_at`/`updated_at` of events, event series,
reservations, reservation units and event commitments from the injected Clock (the column defaults
remain for other writers; later updates still use the `touch_updated_at` trigger's `now()`).

### Import of future schedules (SCH-04: §5.3, §5.4, SPK-AT-024) — verified

`EventSchedulingPort.importEvent` runs only for `systemPrincipal(org, 'migration.import:<batchId>')`
(`assertImportPrincipal`). It creates the event if absent with `id = recordId` as a `draft`, with
`source_type 'import'` and `source_id = batchId` (the owning record type of the legacy row is not
kept on the event), audited `scheduling.event_imported` with the import actor. The same record and
content returns the existing event with no effect; different content is `RESOURCE_CONFLICT`
`IMPORT_CONTENT_MISMATCH`. A draft holds no space, so the import runs conflict detection for its
interval, resources and buffers against current reservations, closures and conflict units and
refuses with `RESOURCE_CONFLICT { code: 'IMPORT_SCHEDULE_CONFLICT', conflicts }`, writing nothing
(the migration module records the import exception, MIG-02). Importing publishes nothing (no
reservation, commitment or notice); the draft is published only through a schedule draft whose
`create` change names it, whose validation and publication re-detect later conflicts. Tests:
`__tests__/event-import.spec.ts` ("SPK-AT-024: importing the same event twice creates one draft
event", "an import that conflicts with an existing reservation or closure answers
IMPORT_SCHEDULE_CONFLICT and writes nothing", "§5.6: importing publishes nothing", "§5.3 future
schedules / SPK-SCHED-004 / SPK-SCHED-006: two imported events that overlap each other both
import; the schedule draft that publishes them is where the conflict surfaces"). The import does
not compare imported events with each other: two that overlap both import, and the conflict is
reported by the schedule draft that publishes them (`intra_draft_overlap`, or a refused
publication against the one published first).

### Closure impact contributors (SPK-SCHED-009, SPK-AT-009) — verified

`ClosureImpactContributors` (exported) lets the modules that own participation, staff, money and
messages complete a closure preview: `impact.customers` (enrollment: participants of the catalog
sessions linked to the affected events; competition: rostered players of committed teams;
committed persons), `impact.staff` (live staff assignments on the affected events: assignment,
person, event, kind, role and status), `impact.obligations` (orders those enrollments were paid
through) and `impact.messages` (unsent notices about the events), with counts in `impact.summary`
(`summary.staff` counts distinct staff members). Contributors read through the preview's executor.
A contribution naming an event outside the closure is dropped. Staff is identified only when the
module owning staff assignments answers: its contributor always returns `staff` (`[]` when no live
assignment is on the events). Until one does, and for an impact stored before `staff` existed,
`impact.staff` and `summary.staff` are `null`, "not identified", which is never "no staff"; a
closure that affects no event reports `staff: []` and `0`. **Verified**:
`apps/api/src/__tests__/journeys/spk-at-009.spec.ts`; the staff section through a registered
contributor and the not-identified case in `__tests__/closures.spec.ts` "SPK-SCHED-009 /
R3-TRACE-A-06". Workforce registers the staff contributor (`workforce.staff_assignments`, live
assignments proposed, offered or accepted on the affected events; **Verified**,
`modules/workforce/__tests__/closure-impact-staff.spec.ts`), so in the assembled application a
preview names the staff and an unstaffed closure reports `[]` and `0`; the staff dashboard shows
`null` as "Not identified", never as 0. Any
financial adjustment of an affected obligation stays a staff resolution (DEC-003, DEC-009).

### Event title bound on every path (R2-TENANCY-INPUT-02, §4.10) — verified

- An event title is 1 to 200 characters on every path that creates an event:
  `EventSchedulingPort.createEvent` (competition fixtures, catalog sessions, enrollment bookings),
  `importEvent`, series (`POST /v1/event-series`, the port's `createEventSeries`) and schedule
  drafts all write through `EventWriter.insertEvent`, which refuses with `VALIDATION_FAILED` naming
  `title`; `createEvent` and `importEvent` check before opening their transaction
  (`__tests__/event-import.spec.ts` "R2-TENANCY-INPUT-02"). There is no direct event-creation
  route: the events controller serves only `GET /v1/events`, `GET /v1/events/{id}`,
  `GET /v1/reservations` and `GET /v1/resources/{id}/availability`.

### Staff timeline gaps (park UI redesign, docs/design/park-ui-redesign.md "Operate") — verified

Verified by `__tests__/timeline-commands.spec.ts`.

- **Sport on events** (migration `0304_scheduling_event_sport.sql`, SPK-SCHED-001 "compatible
  activity formats"): `events.sport` and `event_series.sport` (slug, checked by the database),
  `resources.compatible_sports` (empty supports every sport). The port's `createEvent`, series
  (HTTP and port) and draft changes (`proposed.sport`) accept a sport; a sport outside the
  facility's vocabulary is `VALIDATION_FAILED details.code unknown_sport` (drafts: an
  `unknown_sport` issue), a space that lists other sports reports an `incompatible_sport`
  conflict. **Proposed (engineering placeholder only):** the vocabulary `DEFAULT_SPORTS`
  (`soccer, indoor_soccer, futsal, basketball, other`) in `scheduling.policy.ts`, replaceable per
  facility through `settings.scheduling.sports`, pending the operator's list of offered sports.
- **Direct move and cancel** (`POST /v1/events/{id}/move`, `/cancel`; SPK-SCHED-005/006,
  SPK-COMMS-005): `ScheduleDraftsService.publishDirect` writes a single-change draft and runs the
  same publication steps (`commitPublication`) in one transaction. It needs both
  `scheduling.manage_drafts` and `scheduling.publish_schedule`, the event's `expectedRevision`,
  and a published event; the answer is `{ event, publication }`. A refusal leaves no draft; one
  that reached the publication steps is recorded as a failed `scheduling.publish_schedule`
  operation, like `publish`. Audit: `scheduling.event_moved_directly` / `_canceled_directly`.
- **Event detail** (`GET /v1/events/{id}/detail`, action `scheduling.read_event_detail`, staff
  only, protected NOT_FOUND otherwise): the event, its team commitments named through
  competition's `TEAM_ENTRY_QUERY_PORT` with effective roster sizes (`ROSTER_PORT`), the live staff
  assignments the workforce closure-impact contributor answers, named through identity's
  `PERSON_DIRECTORY_PORT` (names only), attendee counts by source from the contributors (no
  names), the fixture id for readiness, and the `messageAudience` (team entry ids and participant
  ids) for the communications compose command. Ports are resolved lazily by token
  (`ScheduleInsightsService`); competition, workforce and identity depend on scheduling, so their
  services are never imported. **Not composed here:** fixture readiness, which is
  `ReadinessService` (competition depends on scheduling); the staff UI reads
  `GET /v1/fixtures/{id}/readiness` with the returned fixture id.
- **Planning reads** (`SchedulePlanningService`, `scheduling.read_schedule`): `limits` gives the
  least rest between a team's games the conflict check applies at the facility (its own setting,
  else the default of 60 minutes); `draftedIntervals` gives the times the open drafts want on the
  conflict units of a set of spaces, turnover included. A draft still holds nothing; the fixture
  generator plans around both (SPK-SCHED-004, SPK-SCHED-005; **Verified**,
  `__tests__/schedule-planning.spec.ts`).
- **Occupied time** (`SpaceOccupancyService.occupiedIntervals`, `scheduling.read_schedule`): what
  the calendar holds on a set of spaces in a window, by conflict unit: active reservations with
  their turnover and owning record, live slot holds, active closures. For a module that plans many
  games at once (the fixture generator); publication still detects every conflict. **Verified**
  (`__tests__/space-occupancy.spec.ts`).
- **Window counts** (`ScheduleInsightsService.windowSummary`, `scheduling.read_schedule`):
  activities by status, kind and sport and active/pending closures overlapping a window; used by
  facilities' `GET /v1/facilities/{id}/day-summary`.
- **Cross-resource availability** (`GET /v1/resource-availability`, `scheduling.read_schedule`):
  free starts per non-closed resource of a facility (optional `resourceKind`, `sport`), each
  computed by `findAvailableSlots`; at most 14 days and 40 resources, default step 60 minutes.

## Known gaps / pending decisions

- Pending (DEC-001): the roles allowed to create, apply, lift and withdraw closures
  (`scheduling.manage_closures`: scheduler, facilities operator, general manager, system
  administrator) are placeholders until the physical-inventory and approval decision.
- Proposed: a series through the scheduling port holds at most 52 occurrences
  (`PORT_SERIES_MAX_OCCURRENCES`); longer bookings are split by the owning module. The HTTP series
  keeps `maxSeriesOccurrences` (366). Both refuse a longer rule (`SERIES_TOO_LONG`) rather than
  truncating it.
- Proposed: the 31-day window of `GET /v1/reservations` and `GET /v1/resources/{id}/availability`
  (`SCHEDULE_QUERY_MAX_SPAN_DAYS`) follows the booking search's bound; the list is not paged within
  the window.
- Proposed: an imported event keeps only its batch as `source_id`; linking it back to the owning
  module's imported record (fixture, session) is that module's mapping (external mappings, MIG).
- Integration (not this module): the committed `docs/api/openapi.json` and the generated
  `packages/api-client` paths need regeneration for `POST /closures/{id}/withdraw` and
  `GET /closure-impact`, and the migration module's authority classification test must count the
  `@RecordAuthority` decorator on the withdraw route (MIG-00).

- Required rest minutes (team/person 60, equipment 0) and the availability step are proposed
  defaults pending the league-manager and operations decisions (§6.6); facilities override them via
  `facilities.settings.scheduling.requiredRestMinutes`.
- Equipment conflicts are modelled as `equipment` party commitments; `required_equipment` on a
  resource is descriptive until the facilities module owns equipment assets.
- Staffing constraints are stored but not validated here; workforce assignments are checked by
  the workforce module and are not written back as scheduling commitments (workforce README,
  "Known gaps"). A closure impact names them through the workforce staff contributor
  (`impact.staff`), not through `summary.people`, which counts committed persons only.
- SPK-SCHED-009 financial obligations and messages are resolved by finance and communications from
  the `source_records` in the closure impact; this module names the affected events and parties only.
- Operating-hours overlap between windows is not constrained (only duplicate start times are).
- Pending decision: an authorized, audited override that books with less than a resource's
  turnover requirement is not implemented (it would need an action, a contract field and a reason);
  today a smaller requested buffer is always raised to the requirement. Raising a resource's
  default buffer later does not change events already booked on it.

## Stage-3 integration fixes — verified 2026-10-29

- Migration `0303_scheduling_closure_transition_guard.sql`: closures move only pending → active,
  pending → withdrawn and active → lifted, and a lifted closure carries who lifted it and when
  (`closures_lifted_facts`); tested in `__tests__/closure-withdrawal.spec.ts`.
- A closure owned by a facilities restriction cannot be withdrawn directly
  (`ClosureLiftGuards.check(…, 'withdraw')`; facilities answers `RESOURCE_CONFLICT`
  `OWNED_BY_RESTRICTION`); the withdrawal reason is validated before the unit of work.
- A booking principal may not move or cancel an event another source owns (`assertBookingPrincipal`),
  a port series is checked like a single event (`BOOKING_EVENT_KIND`), and cancelling a port series
  from a past instant never cancels an occurrence that already started
  (`__tests__/event-scheduling-port.spec.ts`).
- A re-imported event with changed setup or cleanup minutes is not taken for the same import
  (`__tests__/event-import.spec.ts`, K-13); extended holds are stamped from the injected clock.

## Public and lobby schedule (SPK-SCHED-010, proposed amendment PA-06) — 2026-11-14

Status words follow §6.7. The requirement is **Proposed**
(`docs/package-a/proposed-specification-amendments.md`); it is built behind the capability
`public_schedule`, off unless an organization turns it on (DEC-016, DEC-100); ADR-005.

**Verified** (implementation, by `__tests__/public-schedule.spec.ts`):

- Migration `0305_scheduling_facility_public_views.sql`: `facility_public_views`, the switch and
  the random public code of a facility's public schedule (one view per facility, one view per
  code, a well-formed code, the disabled fact, never another organization's facility).
- Staff (`public/public-schedule.controller.ts`): `GET /facilities/{id}/public-schedule-view`
  (staff who read the schedule), `POST .../enable` (scheduler, general manager, system
  administrator; refused while the capability is off; `newCode` issues a new code so earlier links
  stop working), `POST .../disable` (never gated). The code is not written to the audit record.
- Public read, no sign-in: `GET /public/{organization}/schedule/{code}?date=` answers a facility's
  published events of one facility-local day by field and time, into `PublicDaySchedule`
  (`packages/contracts/src/api/scheduling-public.ts`), a shape with no person, booker, contact or
  internal id (asserted by exhaustive key inspection). A rental or a party reads "Reserved"; a
  title stored on an event is never shown, because a person may have typed it: an event reads its
  kind in words ("Class", "Practice", "League game", "Not available") unless the module that owns
  its source vouches for a title through `PublicScheduleTitles` (competition does, for the games
  of a public competition). Draft and canceled events are not part of the day.
- **The public read answers for a window of days around today only** (security review L-3,
  2026-11-14): from `SCHEDULING_PUBLIC_SCHEDULE_DAYS_BACK` days before today to
  `SCHEDULING_PUBLIC_SCHEDULE_DAYS_AHEAD` days after it, where today is the facility-local day
  (`facilities.timezone`, SPK-SCHED-008), so the window turns at the facility's midnight and not
  at UTC's. A day outside the window answers the same "not available" as an unknown code; the
  answer carries `window: { from, to }` so a page stops its day controls there. An anonymous
  caller can no longer walk the facility's history or its whole forward booking state (the times
  of private bookings included). The two values are technical settings of the module's settings
  section (`scheduling.settings.ts`, K-15: read from the environment and validated at boot, a
  malformed value refuses boot).
- Every public read counts against the rate limit `public_views` per client address
  (`kernel/http/rate-limit.ts`, 120 a minute by default, `RATE_LIMITS=public_views=<n>/<seconds>`);
  a successful answer carries `Cache-Control: public, max-age=30` and `computedAt`; an unknown
  organization, an unknown, malformed or disabled code, a day outside the window and the
  capability turned off all answer the same `NOT_FOUND` "This view is not available." with
  `no-store`.
- Exported for other modules: `PublicScheduleTitles`, `resolvePublicOrganization`,
  `publicViewNotAvailable`, `assertPublicAddress`, `allowPublicCache`, `newPublicCode`.

**Proposed** (defaults this build assumes): the wording "Reserved" for private bookings; a public
schedule exists only where staff enabled it; the cache lifetime and the rate limit are technical
values; the window of days is yesterday to 14 days ahead
(`SCHEDULING_PUBLIC_SCHEDULE_DAYS_BACK=1`, `SCHEDULING_PUBLIC_SCHEDULE_DAYS_AHEAD=14`).

**Pending decision** (DEC-100): what is public, and for how many days back and ahead; the wording
shown for private bookings; the number of lobby screens and what they show. A class reads "Class" unless catalog vouches for its name:
catalog registers the contributor `catalog.public_sessions`, which answers the offering's name for
a session of an offering that is in the public catalog (**Verified**:
`catalog/__tests__/public-session-titles.spec.ts`).

## Slot holds (SPK-SCHED-011, proposed amendment PA-18): proposed, behind `slot_holds`

**Proposed.** Not part of the master specification until accepted
(`docs/package-a/proposed-specification-amendments.md` PA-18, DEC-120). Built ahead of the decision
and off until a system administrator turns the capability `slot_holds` on. What the code does is
**Verified** by `__tests__/slot-holds.spec.ts` (10 tests; PGlite and `TEST_DATABASE_URL`).
`services/slot-holds.service.ts`, `controllers/slot-holds.controller.ts`; contracts in
`packages/contracts/src/api/scheduling-slot-holds.ts`; migration `0310_scheduling_slot_holds.sql`.

A hold is a staff member's short claim on one space and time range while a booking is taken
(staff S 2b "Hold", S 5a, drawn on S 1b).

- **Table `slot_holds`**: space, range (`held`), purpose (1 to 120 characters, the staff member's
  words), who placed it, `expires_at`, `extensions`, status `active`, `released`, `expired` or
  `consumed`, and the record that consumed it. Editable, so it carries `revision`.
- **The guarantee is the reservations' own.** A hold takes one `reservation_units` row per conflict
  unit of its space, under the exclusion constraint of migration 0300
  (`reservation_units_no_overlap`). A held pitch therefore blocks its halves, a booking or event is
  refused while somebody else's hold is live, and two staff holding the same slot at once are
  decided by the database. A unit row belongs to exactly one owner, an event's reservation or a
  hold (`reservation_units_one_owner`).
- **Expiry is the server's.** `expires_at` comes from the injected clock and the policy. A hold
  whose time has passed holds nothing from that instant: reads ignore it, and the next writer on
  its units releases its rows before inserting (`EventWriter.reserve`; the constraint cannot see
  the clock). The periodic job `scheduling.expire_slot_holds` (every 60 seconds) records the
  expiry and frees the rows; nothing waits for it.
- **Endpoints.** `POST /v1/slot-holds` (place), `POST /v1/slot-holds/{id}/extend` ("Keep
  holding": a new expiry from now, with the expected revision), `POST /v1/slot-holds/{id}/release`,
  `GET /v1/slot-holds?facilityId=&start=&end=` (the live holds of a window of at most 31 days).
  The three commands are idempotent and classified `future_schedule` for record authority.
- **Who.** `scheduling.hold_slot` (front desk, program manager, scheduler, general manager, system
  administrator) places a hold and keeps or releases its own; `scheduling.manage_slot_holds`
  releases a colleague's; the list is read with `scheduling.read_schedule`. A hold needs a named
  staff member (`HOLDER_REQUIRED`). The read says whether the hold is the reader's (`mine`) and
  the holder's person id, not a name.
- **A booking consumes its hold.** `SlotHoldsService.consume(trx, principal, id, consumer)` is
  called by enrollment inside the booking's own unit of work when `POST /v1/bookings` names
  `slotHoldId`: the hold's rows are released and the booking's events take the units in the same
  transaction; if the booking fails, the unit rolls back and the hold stands. Only the holder
  consumes, only for the held space (`HOLD_SPACE_MISMATCH`), only for a time inside the held
  range (`HOLD_RANGE_MISMATCH`), only while it is live (`HOLD_EXPIRED`). The consumer must reserve
  the space in the same unit: enrollment refuses `slotHoldId` for a booking request, which
  reserves nothing.
- **A hold whose time has passed** cannot be kept: `extend` answers RESOURCE_CONFLICT
  `HOLD_EXPIRED` ("This hold has expired.") and writes nothing; the expiry is recorded by the next
  writer on its units or by the job, as for a booking made from a lapsed hold. A hold whose expiry
  the job has already recorded gets the same answer.
- **Policy** (`scheduling.policy.ts` `slotHold`, engineering placeholders, every value open under
  DEC-120; a facility overrides any of them in `facilities.settings.scheduling.slotHold`): 15
  minutes, kept once for 15 more, a client warning 120 seconds before the end, a range of at most
  8 hours, 3 live holds per staff member. Refusals: `HOLD_RANGE_TOO_LONG`, `HOLD_IN_THE_PAST`,
  `HOLD_LIMIT_REACHED`, `HOLD_EXTENSION_LIMIT`, `NOT_THE_HOLDER`, and `RESOURCE_CONFLICT` naming
  what is in the way.
- **Switch off.** Placing a hold is refused (ACCESS_DENIED `CAPABILITY_DISABLED`). A hold placed
  earlier still reads, still blocks, and can be kept, released, consumed and expired: turning the
  switch off never frees a slot somebody was promised.
- **Event.** `scheduling.slot_hold_ended` (outcome `released`, `expired` or `consumed`, with the
  consuming record), dispatched with no handler yet. Placing, keeping, releasing and consuming are
  each audited (`scheduling.slot_hold_placed`, `_extended`, `_released`, `_consumed`).

Not built (**Proposed** follow-ups): a hold is not extended to the conflict units a space gains
after it was placed; the arrangement checks of sibling subdivisions do not consider holds; there
is no command to change a facility's hold settings, they are set with the facility's settings.
