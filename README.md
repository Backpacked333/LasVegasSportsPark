# Sportspark

Soccer and indoor-soccer facility operating platform: customers, families, teams, programs, fields,
staff, officials, money, communications, and daily operations on one set of authoritative records.

The product and engineering requirements live in **[docs/spec/master-specification.md](docs/spec/master-specification.md)**
(version 2.0). Everything in this repository traces back to a `SPK-*` requirement in that document.

## Status

Test counts are those of the last build recorded in the release evidence ledger, commit `a856709`
(`main`, the merge of pull request #4) on 2026-11-09, measured by CI (rows L-025 and L-026); the work
merged since adds tests that no ledger row counts yet. On that build `vitest run` (the root
`pnpm test`, first half) ran 3984 tests in 496 files, 3982 passing and 2 skipped on PGlite (the two
run only with `TEST_DATABASE_URL`) and all 3984 passing on PostgreSQL 18 in the `test-postgres` job;
the customer app's jest suite (`pnpm test:mobile`, second half) ran 1293 tests in 100 suites, all
passing. The per-module and per-app counts in the table below are from the 2026-11-05 run on the
integration branch (stage 8: 3716 vitest tests in 451 files, 1243 jest tests in 91 suites), the
tests `vitest` ran in each area (counted with `vitest list --staticParse=false`, which expands
`it.each` and tests declared in loops exactly as a run does; the static `vitest list` default
counts each such declaration once) and, with the 57 tests of the 31 cross-module journeys, add up
to that run's 3716; they have not been re-tallied since. All fourteen domain modules under
`apps/api/src/modules/` are implemented as backend code. `node scripts/status-counts.mjs` prints how
many SQL migrations, registered actions and test files the repository holds; the actions are listed in
[docs/package-a/permission-matrix.generated.md](docs/package-a/permission-matrix.generated.md) and the
HTTP operations in [docs/api/openapi.json](docs/api/openapi.json). The
cross-module journeys drive the assembled application through HTTP
(`apps/api/src/__tests__/journeys/`, see
[docs/architecture/overview.md](docs/architecture/overview.md) section 11). Status words follow
§6.7: **Verified** means implemented and asserted by a test in this repository; **Proposed** means an
engineering proposal awaiting an operator; **Pending decision** means the answer belongs to the
owner named in [docs/package-a/decision-register.md](docs/package-a/decision-register.md). Nothing
here has been accepted by an operator, and no package gate of §6.5 has been signed off.

| Package (spec §6.5)                             | State                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| ----------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A — Operating model and specification baseline  | In progress: see [docs/package-a](docs/package-a). The registers, matrices and journeys are drafts; every operator decision in the decision register is still **Pending decision**                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| B — Production foundation                       | **Verified**: organization-scoped model with composite organization foreign keys; checksum-verified versioned migrations; zod command contracts with idempotency keys, revisions and reasons; `AuthorizationService` with the action registry; audit and audit reads; transactional outbox and inbox with dead-lettering; durable operations, operational exceptions, periodic jobs and a worker entrypoint; not-found for protected records; record authority (§5.6); per-organization capability switches (DEC-016); the client-version gate (426 `CLIENT_UPDATE_REQUIRED`) and CORS for configured origins; module settings; identity (accounts, people, relationships and grants, households, invitations, claims, access reviews, merges). Tests: kernel 201, identity 196, contracts 30, db 13, other API 30. **Verified** since 2026-11-09: a vendor-neutral managed identity adapter (OpenID Connect key set, `kernel/auth/oidc-jwks.identity-provider.ts`) admitted only under a recorded decision, a production boot with every provider gate set explicitly (`__tests__/production-boot.spec.ts`), JSON logs, readiness against the schema, signal metrics, rate limits, security headers, migration locking and status, and backup with verified restore (rehearsed on PostgreSQL 16). **Verified** since the follow-up to pull request #4: the build commit reported as `version` by `GET /v1/health` and `GET /v1/ready` (`config.ts` `buildVersion`, set from the image's `SOURCE_COMMIT`), readiness asserted for every branch it reports (`kernel/__tests__/health-ready.spec.ts`), the restore ledger `database_restores` written by `db:restore --operator` and read by recovery mode (migration 0026, `packages/db/src/backup.ts`), and per-host webhook secrets for the fake providers (`*_FAKE_WEBHOOK_SECRET`). **Pending decision**: which identity provider (DEC-018), hosting, backups and the recovery environment (DEC-021); a restore on the production provider is not rehearsed                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| C — Soccer scheduling and competition           | **Verified**: scheduling (resources and conflict units, a database exclusion constraint, closures with withdrawal and lift guards, schedule drafts, series, imports; 117 tests); competition (seasons, divisions, rule sets, team entries, rosters, fixtures and generation, results with reviewed corrections, standings, brackets seeded from division or pool standings, shootout winners, discipline, disputes, appeals, match readiness, availability requests; 231 tests); workforce (requirements, assignments, replacements, qualifications, fees, booking staffing; 133 tests); facilities (restrictions through scheduling, maintenance, preventive schedules, the asset directory; 71 tests). Since 2026-11-09 **Verified**: a single-elimination bracket generated from a division's playoff structure, and fixture generation that never places a pitch and its half at overlapping times. Not implemented: an exact fixture solver (the generator is a greedy search). **Pending decision**: DEC-002, DEC-010, DEC-011, DEC-049, DEC-065 (the values in code are engineering placeholders)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| D — Registration and money                      | **Verified**: catalog (programs, offerings, publication checks, policies, price rules, discounts with database per-person limits, acknowledgments; 127 tests); enrollment (applications, family baskets, capacity holds, waitlists and offers, transfers and cancellations with previews, placement, session bookings, makeups, trials, youth progression behind `youth_progression`; 232 tests); finance (quotes, checkout with outcomes kept `unknown` until reconciled, obligations and contributions, installments and booking deposits from approved terms, refunds, credits, cash tenders, reconciliation, money reads; 227 tests); communications (notices, audiences, preferences, inbox, delivery attempts; 152 tests). Behind the deterministic `FakePaymentProvider` and `FakeMessagingProvider` only. Not implemented: disputes and chargebacks, revenue recognition, refunds of cash tenders, automatic money movement on transfers and cancellations. **Pending decision**: DEC-006 to DEC-009, DEC-019, DEC-020, DEC-022                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| E — Customer and daily operations (native apps) | In progress, client side: the customer app (`apps/mobile`, Expo; SCR-C-01 to SCR-C-40) and the staff dashboard with the coach and referee workspace (`apps/staff`, React; SCR-S-01 to SCR-S-57, SCR-W-01 to SCR-W-10) on the typed API client (`packages/api-client`, regenerated from the OpenAPI document); entry (arrivals, check-ins, supervised release, offline sync; 142 tests) and support (cases, timelines, Today; 95 tests) serve them. Stage 4 moved both clients onto the stage-3 API (customer lists and previews, revisions, facility time zones, `GET /v1/me/permissions` and the capability switches): of the 40 customer screens 13 are implemented and tested and 27 partial; of the 67 staff and workspace screens 21 are implemented and tested, 45 partial and 1 shown as a pending decision (SCR-W-06 workspace messaging); partial means the part a named pending decision or remaining API gap blocks is shown as pending or not available. **Verified** only by automated tests (jest 1243 mobile tests; vitest 1370 staff and api-client tests: 1291 staff, 79 api-client) and the release bundle checks (Expo iOS export, staff production build). Per-screen status is in [apps/mobile/README.md](apps/mobile/README.md) and [apps/staff/README.md](apps/staff/README.md). **Pending decision**, shown as such in the screens: managed sign-in, verification and self-service recovery (DEC-018), in-app and desk card payment (DEC-019), messaging-delivered invitation tokens and push (DEC-020, DEC-061), other adults' grants (DEC-004, DEC-089), supervised pickup (DEC-075, DEC-005), account deletion and data requests (DEC-059), channels (DEC-062), arrival guidance (POL-046), the stale-data threshold (DEC-032, DEC-033). **Pending**: native acceptance on signed builds and devices (§6.2) and staff acceptance on the actual workstations, tablets and scanners (§6.3)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| F — Controlled live pilot                       | Not started. The mechanisms a pilot needs exist and are **Verified** in process (migration imports with stable identities and the authority matrix, 88 tests; reporting with agreed cost inputs, 115 tests; the recovery gate, journey SPK-AT-028), but no pilot has run: **Pending decision** on the pilot scope (DEC-046), the legacy authority transfer (DEC-014), every provider (DEC-018 to DEC-023) and the restoration rehearsal (DEC-021)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| G — Full facility operation and differentiation | **Verified** behind per-organization capability switches that start off and change only by a system administrator naming DEC-016 or the capability's own record (audited): memberships (DEC-072), session packages (DEC-074), rentals (DEC-076), parties (DEC-077), tournaments (DEC-078), point of sale (DEC-079), access hardware (DEC-080, `FakeAccessControlProvider`), accounting export (DEC-081, `FakeAccountingProvider`), pickup sessions (DEC-082), youth progression and the assistant (DEC-016; automation 89 tests, `FakeAssistantProvider`). Cross-module journeys drive each one on the assembled application (pickup sessions in `capabilities-03-waitlist-gates`), and most show the refusal while the switch is off; four journeys switch a capability off again and prove that new commitments stop while what already exists continues: memberships (`capability-switches`: no new line and no checkout of a line held before the switch, while reads, the held basket's release, a refund, a cancellation, expiry at term end and a provider outcome for a payment started before the switch continue), pickup sessions (`capabilities-03-waitlist-gates`: waitlist join, staff offer and offer acceptance stop while a cancellation and the reads continue; the refusal of a direct pickup booking is asserted only by the module test `package-g-foundation.spec.ts`), tournaments (`tournaments`: standings still seed the final after the switch goes off) and the assistant (`spk-auto-005-assistant`: approvals stop, core work continues). For rentals, session packages, point of sale, access hardware, accounting export and youth progression the switch-off cases are asserted by module tests only, and parties has no switch-off test beyond its default-off refusal ([docs/architecture/overview.md](docs/architecture/overview.md) section 11). **Pending decision**: DEC-016 and each capability's own record; no capability is enabled for any real organization, and every rate, price, term and deposit plan is configuration with no default. Clients (stage 4, **Verified** by jest and jsdom only): the staff screens SCR-S-51 to SCR-S-57 (rentals, parties, memberships, session packages, point of sale, access hardware, accounting export batches) and the customer flows (rental and party bookings, memberships and renewal, session packages and booking with them, point-of-sale receipts, pickup sessions, youth feedback) are built behind `CapabilityGate`: while a switch is off they say "turned off" and who decides (staff screens keep DEC-016 and the capability's record on the element, never in their words, as the customer app does), keep what already exists readable and keep never-gated commands (cancellations, reversals, retirements) offered, and a CAPABILITY_DISABLED answer shows the same state. Card tenders, access devices and accounting connections reach only the fakes (DEC-019, DEC-023, DEC-022) |

## Production readiness

The path from verified code to a controlled pilot is in
[docs/deploy/production-readiness-checklist.md](docs/deploy/production-readiness-checklist.md)
(the twelve §6.8 items with today's evidence), [docs/deploy/production.md](docs/deploy/production.md)
(topology, environment, release, observability, backups) and
[docs/package-a/launch-decision-packet.md](docs/package-a/launch-decision-packet.md) (the decisions
the pilot waits on, their owners and where each answer takes effect). The protected staging
environment is in [docs/deploy/staging.md](docs/deploy/staging.md). The phased plan from this
state to an accepted pilot, with every operator decision it waits on, is
[docs/package-a/delivery-plan.md](docs/package-a/delivery-plan.md).

## Layout

```
apps/api            NestJS modular monolith (HTTP API) and durable worker entrypoint
apps/mobile         Customer app (Expo, iOS and Android)
apps/staff          Staff dashboard and coach and referee workspace (React)
packages/api-client Typed API client generated from docs/api/openapi.json
packages/contracts  Shared contracts: ids, money, errors, commands, state machines, events, OpenAPI
packages/db         PostgreSQL SQL migrations, Kysely types, PGlite/pg clients, test harness
docs/spec           Master specification (source of truth)
docs/architecture   Engineering architecture and conventions
docs/package-a      Package A artifacts (cross-reference, matrices, registers, journeys, fixtures)
docs/api            Generated OpenAPI document
docs/runbooks       Operational runbooks
```

## Quick start

Requirements: Node 22.12+, pnpm 10. No database server is needed for development or tests:
the API and the test suite run real PostgreSQL in-process through PGlite.

```bash
pnpm install
pnpm verify                 # format check, lint, typecheck, tests
NODE_ENV=development AUTH_LOCAL_SECRET=$(openssl rand -hex 32) pnpm --filter @sportspark/api dev
curl localhost:3000/v1/health
```

Run against a PostgreSQL server by setting `DATABASE_URL`; migrations apply with `pnpm db:migrate`.
Run the test suite against a PostgreSQL server (true concurrency) with `TEST_DATABASE_URL`.

### Follow-ups need the worker

The API process serves requests and finishes in the request what the request itself settles. A
checkout whose payment succeeds at once (the fake provider's `pm_fake_visa`, "Succeeds at once" in
the customer app's development payment picker) is finalized inline: the response is `completed`
and the enrollments are confirmed (`apps/api/src/modules/finance/services/checkout.service.ts`;
`modules/finance/__tests__/checkout.spec.ts`). A refund the provider settles at once is recorded in
the request as well, and a pending invitation past its expiry reads as expired and is recorded as
expired when someone accepts or declines it.

What follows a commit runs only in the separate worker process (`apps/api/src/worker.ts`, started
with `pnpm --filter @sportspark/api start:worker` after a build; `main.ts` starts none of it):

- the outbox dispatcher: every notice, the cross-module reactions to events (for example the
  membership start and package issue that follow `enrollment.enrollment_confirmed`), hold and
  checkout expiry, and `finance.finalize_checkout`, the durable backstop that finalizes a checkout
  the request did not finish;
- the provider inbox, which applies payment webhooks: the outcome of a payment that is processing
  or needs a customer action arrives that way (or through `POST /v1/payments/{id}/reconcile`, a
  provider lookup in the request), and the checkout it pays is then finalized by
  `finance.finalize_checkout` in the outbox, so without the worker it stays unfinalized;
- the finance provider worker: refunds left requested, abandoned payment challenges, the provider
  lookup of payments and refunds whose outcome is unknown (a timeout), and installment collection;
- the periodic jobs (the invitation and claim sweep, package expiry and the others listed in
  [docs/architecture/overview.md](docs/architecture/overview.md) section 7.1);
- message delivery (`communications.delivery_worker`).

The fake payment provider keeps its charges in the memory of the process that made them
(`FakePaymentProvider`), so a worker's provider lookup finds nothing the API process charged; with
the fake provider, delayed payment outcomes are exercised by the tests, which run the API, the
inbox and the provider worker in one process.

The in-process PGlite database cannot be shared by two processes. Without `PGLITE_DATA_DIR` each
process has its own in-memory database, so a worker started next to a PGlite API works on a
different, empty database. With `PGLITE_DATA_DIR`, a second process (the worker, a `seed:dev` run,
another API) that tries to open a directory one process holds is refused at startup naming the
holder (**Verified**: `createPgliteDatabase` takes a lock file, `packages/db/src/client.spec.ts`;
a lock left by a process that no longer runs is taken over). PGlite itself takes no lock: verified
2026-11-01 with `@electric-sql/pglite` 0.5.11, a second process opened a held directory and its
committed rows were lost when both closed, which is why the lock exists.

To exercise follow-ups on one machine with PGlite, run the API and the worker's loops in one
process (**Verified**: `apps/api/src/dev-all.ts`, loops in `kernel/workers/inline-worker.ts`,
`kernel/__tests__/inline-worker.spec.ts`):

```bash
export NODE_ENV=development AUTH_LOCAL_SECRET=$(openssl rand -hex 32) PGLITE_DATA_DIR=.pglite
pnpm dev:all -- --seed      # migrates, creates the development seed, serves :3000 with the worker loops
pnpm dev:all -- --lan       # also answers other machines on the network (a phone running the customer app)
```

To run them as separate processes, as production does, use one PostgreSQL database:

```bash
export NODE_ENV=development AUTH_LOCAL_SECRET=$(openssl rand -hex 32) \
  DATABASE_URL=postgres://<user>:<password>@localhost:5432/<database>
pnpm --filter @sportspark/api dev            # builds dist/, migrates (development) and serves :3000
pnpm --filter @sportspark/api start:worker   # second shell, same environment
```

### Local sign-in (development seed)

`seed:dev` creates synthetic data to sign in with (K-14; the real organization, facilities and
accounts are pending DEC-001 and DEC-018). It refuses unless `NODE_ENV` is `development` or `test`
and `AUTH_MODE=local`, and it is idempotent: a second run finds the same records.

```bash
export NODE_ENV=development AUTH_LOCAL_SECRET=$(openssl rand -hex 32) PGLITE_DATA_DIR=.pglite
pnpm --filter @sportspark/api seed:dev -- --timezone America/Los_Angeles   # add --enable <capability> to switch one on
pnpm --filter @sportspark/api dev
curl -X POST localhost:3000/v1/dev/tokens -H 'Content-Type: application/json' \
  -d '{"accountId":"<an accountId printed by the seed>"}'
```

It creates the organization `dev`, the facility `dev-facility` (time zone `--timezone`, default
UTC) and six local accounts: `dev-admin` (system administrator), `dev-desk` (front desk),
`dev-league` (league manager), `dev-coach` (coach), `dev-official` (official) and `dev-parent`
(a guardian holding the six permissions over a child). No capability is enabled unless named with
`--enable`, which records the change with DEC-016 and the reason `local development`. Keep the same
`AUTH_LOCAL_SECRET` and `PGLITE_DATA_DIR` (or `DATABASE_URL`) for the seed and the API. With
`PGLITE_DATA_DIR`, run the seed before the API starts, never while it runs, and never start a
worker on the same directory (previous section); use `DATABASE_URL` for the seed, the API and the
worker when follow-ups matter.

### Real and demo modes

The staff dashboard and the customer app run in one of two modes.

- **Real mode** (default) is the software as it ships: the real sign-in and whatever data the API
  holds. Use it for testing against a real or staging API. `pnpm --filter @sportspark/staff build`
  and the mobile `export:*` scripts produce real-mode bundles only, and their release-bundle checks
  fail if any demo code is present. The staff check also refuses a build without its API address
  (`VITE_API_SAME_ORIGIN=true` or `VITE_API_BASE_URL`) and sign-in settings (`VITE_AUTH_ISSUER`,
  `VITE_AUTH_CLIENT_ID`); a trial build without sign-in sets `VITE_ALLOW_NO_SIGN_IN=true`.
- **Demo mode** is for walking people through the software. `pnpm demo` seeds a separate demo
  database (`.pglite-demo/`), starts the API with its local identity provider and the worker's
  loops in the same process, and starts the staff dashboard in demo mode at http://localhost:5173.
  The sign-in screen becomes a role picker (front desk, league manager, administrator, general
  manager, coach, referee). Each role signs in to the real screens, a banner says the data is sample
  data, and a tour panel walks through that role's screens with Back and Next and things to try.
  `pnpm demo --mobile` also starts the customer app's development server in demo mode, with a
  parent sign-in and a family tour. `pnpm demo --fresh` starts from an empty demo database.
  Mobile demo mode exists in development builds only.

**What the demo contains.** The demo dataset (ADR-007, `apps/api/src/dev/seed-demo.ts`) is built by
calling the modules' own services as the staff member or customer who would, never by writing
their tables, and turns every capability on. Everything in it is synthetic (invented names,
`example.test` addresses, 555-01xx numbers) and dated from the day it is seeded, in the
facility's time zone (America/Los_Angeles):

- **Spaces:** three fields (Field 1 rentable whole or by half), a court and a party room, opening
  hours, one maintenance task and one planned closure.
- **Programs:** a class named for an age range sits in a program with that age band, so
  eligibility holds what the name says; a weekly class with a term price and a session today; a
  class priced per class,
  three sessions into its term; a class with a member price and the membership that grants it; a
  full class with a waitlist; a class that needs a coach's approval; a holiday camp sold by the
  week or the day with three add-ons and a jersey; a field rental; one draft.
- **People:** twelve families (the seeded parent's included) with registrations that are
  confirmed, awaiting approval, waitlisted and canceled; two children hold the membership.
- **Waivers:** an approved waiver required on the offerings; accepted digitally by most, entered
  from paper for one child, missing for two.
- **League:** a public competition with an active season, two divisions, eight teams with rosters,
  24 generated fixtures, ten published results, two reported scores waiting, one dispute; a full
  division with one team waiting and one open place offer; a second competition not yet set up.
- **Rentals:** three bookings this week, one unpaid, one with a group roster (two members, one
  without a waiver, two open invitations).
- **Parties:** a birthday party package for the party room; every party on the day timeline is a
  booked and paid party (this afternoon's, the busy hour's and the weekends' ahead), so
  Bookings & parties › Parties lists what the timeline shows.
- **Register:** products, an open session, two ordinary sales and three open-amount lines (below
  the desk's limit, approved above it, waiting for approval).
- **Messages:** four templates and a sequence for seasons; the season's schedule has one message
  sent, one skipped and two waiting for confirmation.
- **Money:** paid orders by card and cash, a declined card, a payment with an unknown outcome, a
  cancellation waiting for finance and a refund still with the fake provider.
- **Staff:** assignments this week for the coach and the official; three stored report runs.
- **The seeded parent:** a child in a class today, a team, an amount owed, a waiver to accept,
  notices in the inbox, a rental roster invitation and a register receipt.

**At night.** The spaces open 07:00 to 23:00 at the facility. Seeded outside those hours, the demo
leaves out what would run "now" (the busy hour on Today and the desk family's sessions today), and
the coach's class is at 8:00 the next time the park opens: no space can be reserved then, so Today
and the arrival desk are quiet, as a park is at night. Seed during opening hours for the busy
screens, or choose the time of day: `pnpm demo --fresh --at 10:30` runs the demo's clock at 10:30
AM facility time (24-hour `HH:MM`, America/Los_Angeles, today). The launcher computes the offset
from now once and passes it to the seed and the API as `SPORTSPARK_DEMO_TIME_SHIFT_MS` (development
only: the API refuses to boot with it in production, like the fake providers); the clock keeps
moving from there, and the seed, the workers and every read agree on it, the records' creation
stamps included (with the shift the database's `created_at` default is written from the same clock;
`updated_at` stays database time). The banner prints the demo time. The API's `Date` header is its
clock, and the staff dashboard follows it for "now" whenever the device clock is more than two
minutes away, so the staff screens agree with the API without setting the browser clock. The mobile
app keeps the device clock for "now" in places (countdowns, "Next up"): a recording tool should set
the browser clock to the instant the banner prints, with Playwright `page.clock.install({ time })`
or `page.clock.setSystemTime(time)`. Without `--at`, real time. The demo also turns the assistant's
deployment flag on (`AUTOMATION_ENABLED`, with the fake provider) and keeps report exports
downloadable for a day (`REPORTING_EXPORT_LIFETIME_MINUTES`, a demo value; the retention decision
is pending).

**Starting it.** `pnpm demo` (about a minute: it builds the API and seeds). It prints the address
of the dashboard and three pages that need no sign-in: the lobby display, the public schedule of
the day and the public standings. Ports 3000 (API) and 5173 (dashboard) must be free. The dataset
is dated from the day it was seeded; after a few days start again with `--fresh`.

| Item                                                                                       | Status                                                                                                                                                                                                                                                                                                                                                            |
| ------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Staff role picker, demo banner and tours; real builds contain no demo code                 | **Verified**: `apps/staff/src/demo/__tests__` (every tour step and every seeded link is a route of the dashboard), release-bundle check                                                                                                                                                                                                                           |
| Mobile parent sign-in and family tour, development builds only                             | **Verified**: `apps/mobile/src/demo/__tests__` (every step is a route of the app), release-bundle check                                                                                                                                                                                                                                                           |
| The demo dataset: built through services, idempotent, development with local identity only | **Verified**: `apps/api/src/dev/__tests__/seed-demo.spec.ts` on PGlite (a second run changes no table; each part read back through its module's read service or route; a run late in the evening). **Not verified** on PostgreSQL (`TEST_DATABASE_URL`)                                                                                                           |
| `pnpm demo --fresh` seeds, starts the API with the worker loops and the dashboard          | **Verified** by running it once: each of the six staff roles and the parent signed in through `POST /v1/dev/tokens` and the main read of every tour step answered 200 with rows (88 reads); 24 checks of the tours' "try this" items were made through the API, including a published score moving the standings and a confirmed message being sent by the worker |
| The screens themselves in a browser or on a phone, in either theme                         | **Not verified**: the run above checked the API reads behind each screen, not the rendered screens; `pnpm demo --mobile` was not started                                                                                                                                                                                                                          |
| The values the sample data uses (prices, limits, waiver wording, message texts)            | **Pending decision**: they are sample values; the real ones are DEC-095 to DEC-104 and the policies the operator approves                                                                                                                                                                                                                                         |
| A coach's uniform list; fee records for the official; passes; tournaments                  | **Proposed**: not in the dataset (see `.10x/decisions/sde/track-g.md` for each and why)                                                                                                                                                                                                                                                                           |

## Working in this repository

Read [CLAUDE.md](CLAUDE.md) for the engineering conventions every change must follow and
[docs/architecture/overview.md](docs/architecture/overview.md) for how the pieces fit together.
