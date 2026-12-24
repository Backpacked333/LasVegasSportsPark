# Sportspark

Soccer and indoor-soccer facility operating platform: customers, families, teams, programs, fields,
staff, officials, money, communications, and daily operations on one set of authoritative records.

The product and engineering requirements live in **[docs/spec/master-specification.md](docs/spec/master-specification.md)**
(version 2.0). Everything in this repository traces back to a `SPK-*` requirement in that document.

## Five minutes to a running system

Node 22.12 or newer and pnpm 10. No database server is needed: the API and its tests run a real
PostgreSQL inside the process (PGlite).

```bash
pnpm install
pnpm demo                # about a minute: builds the API, fills a sample database; then open http://localhost:5173
```

Pick a role on the sign-in page (front desk, league manager, coach and others) and follow the tour. All
data is made up; "Real and demo modes" below says what is in it.

| You want to                               | Read or run                                                                                                                                                                                                   |
| ----------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Change something                          | [CLAUDE.md](CLAUDE.md) (the rules every change follows), then [docs/architecture/overview.md](docs/architecture/overview.md); `pnpm verify` before you push                                                   |
| Know what a module or a screen does       | `apps/api/src/modules/<module>/README.md`, [apps/staff/README.md](apps/staff/README.md), [apps/mobile/README.md](apps/mobile/README.md)                                                                       |
| Put it on a server for the first time     | [docs/runbooks/launch.md](docs/runbooks/launch.md): every step in order, each with a check. It leads to [production.md](docs/deploy/production.md) and [first-run-setup.md](docs/runbooks/first-run-setup.md) |
| Know what the owner still has to decide   | [docs/package-a/launch-decision-packet.md](docs/package-a/launch-decision-packet.md): what blocks first, and what happens without an answer                                                                   |
| Know what is proven and what is not       | [docs/deploy/production-readiness-checklist.md](docs/deploy/production-readiness-checklist.md) and the [release evidence ledger](docs/package-a/release-evidence-ledger.md)                                   |
| Build and submit the customer app         | [docs/runbooks/app-release.md](docs/runbooks/app-release.md)                                                                                                                                                  |
| React to an alert, an outage or lost data | [alerts.md](docs/runbooks/alerts.md), [outage-and-offline.md](docs/runbooks/outage-and-offline.md), [recovery.md](docs/runbooks/recovery.md)                                                                  |
| Find any other document                   | [docs/README.md](docs/README.md)                                                                                                                                                                              |

## Status

**In one sentence (2026-12-24):** the software for a first pilot is built and tested on development machines, and
nothing has run on a real server, with a hosted service, on a real phone or with a real payment. No production
account is open, no decision of the owner is recorded, and no gate of §6.5 has been signed off.

Status words follow §6.7: **Verified** means implemented and asserted by a test or a rehearsal in this repository;
**Proposed** means an engineering proposal awaiting an operator; **Pending decision** means the answer belongs to
the owner named in [docs/package-a/decision-register.md](docs/package-a/decision-register.md), whose section 13
lists what the product does until the answer comes.

`node scripts/status-counts.mjs` prints how many SQL migrations, registered actions and test files the repository
holds. The actions are listed in
[docs/package-a/permission-matrix.generated.md](docs/package-a/permission-matrix.generated.md), the HTTP operations
in [docs/api/openapi.json](docs/api/openapi.json). How many tests passed on which commit is in the ledger, not here.

| Package (spec §6.5)                           | State                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| --------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A: operating model and specification baseline | The registers, matrices and journeys exist as drafts in [docs/package-a](docs/package-a). Every decision in the register is still **Pending decision**                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| B: production foundation                      | **Verified**: records scoped to one organization by the database, checksum-verified migrations, commands with idempotency keys and revisions, one place that decides who may do what, the audit trail, outbox and inbox, operations and exceptions, alerts, encrypted daily backups with a tested restore. Sign-in: an adapter for any OpenID Connect service, an own sign-in page, a second step the API enforces for three roles, self-registration, staff invitations, one command that sets up an empty database. The server stack was rehearsed on one local machine (`deploy/rehearse.sh`). **Pending decision**: accounts, hosting and the sign-in service (DEC-069, DEC-021, DEC-018)                                                                          |
| C: scheduling and competition                 | **Verified**: spaces and halves that cannot be booked twice, series, the schedule planner, seasons, divisions, teams, rosters, fixtures and their generation, results and corrections, tables, brackets, replays linked to their game, discipline, referees and coaches, maintenance. Rule sets start from starting values that are not the league's rules. Not built: an exact fixture solver (the generator is a greedy search), and forms for a disciplinary decision and an appeal. **Pending decision**: DEC-001, DEC-002, DEC-010, DEC-011, DEC-065                                                                                                                                                                                                              |
| D: registration and money                     | **Verified**: programs, prices and policies, family baskets, holds, waiting lists, places reserved to be paid at the desk, waivers, makeups, trials; quotes, checkout, team balances and shares, installments, refunds, credits; cash, checks and card terminal payments at the desk with their corrections, refunds and the daily count; disputed card payments. Card payments in the app and messages by email and to phones have an adapter each, off by default and tried against a local stub only. Not built: SMS, recognition of revenue over time, an adapter for an accounting program. **Pending decision**: DEC-006 to DEC-009, DEC-019, DEC-020, DEC-022                                                                                                   |
| E: customer app and daily operations          | The customer app (`apps/mobile`, SCR-C-01 to SCR-C-40) and the staff site with the coach and referee workspace (`apps/staff`, SCR-S-01 to SCR-S-57, SCR-W-01 to SCR-W-10) run against the real API. 13 of 40 customer screens and 21 of 67 staff and workspace screens have every part of their inventory row built and tested; the others lack a part that a decision or a named gap holds back, and one (SCR-W-06, messages from the workspace) waits for a decision. Marks and arrivals survive a lost connection and a closed page (`apps/staff/e2e`). Copies and deletions of personal data are built. Checking who collects a child is built and switched off. **Verified** by automated tests only; no signed build, no real phone, no desk device (§6.2, §6.3) |
| F: controlled live pilot                      | Not started. The list of steps is [docs/runbooks/launch.md](docs/runbooks/launch.md). **Pending decision**: who says "go" (DEC-017), what is in the pilot (DEC-046), whether anything comes over from the present system (DEC-014)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| G: full facility operation                    | **Verified** behind switches that start off and that only a system administrator changes, naming the decision (audited): memberships, session packages, rentals, parties, tournaments, point of sale, access hardware, accounting export, pickup sessions, youth progression, the assistant, and the proposed additions of DEC-095 to DEC-127. Access hardware, accounting and the assistant reach fakes only. What stops and what continues when a switch goes off again is in [docs/architecture/overview.md](docs/architecture/overview.md) section 11. **Pending decision**: DEC-016 and each part's own record                                                                                                                                                    |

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

## Running the parts yourself

```bash
pnpm verify                 # format check, lint, typecheck, tests (what CI runs first)
NODE_ENV=development AUTH_LOCAL_SECRET=$(openssl rand -hex 32) pnpm --filter @sportspark/api dev
curl localhost:3000/v1/health
```

Run against a PostgreSQL server by setting `DATABASE_URL`; migrations apply with `pnpm db:migrate`.
Run the test suite against a PostgreSQL server (true concurrency) with `TEST_DATABASE_URL`. A few more
checks need a browser or containers: `pnpm --filter @sportspark/staff e2e` (the staff site in a browser),
`pnpm --filter @sportspark/staff e2e:sign-in` (sign-in and the second step against containers of the proposed
service's public image) and `./deploy/rehearse.sh` (the whole server stack; it needs Docker).
`node scripts/check-sign-in-provider.mjs` checks a real sign-in service once there is one
([production.md](docs/deploy/production.md) section 3d).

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
  (`VITE_API_SAME_ORIGIN=true` or `VITE_API_BASE_URL`) and sign-in settings: `VITE_AUTH_ISSUER` with
  `VITE_AUTH_CLIENT_ID`, or, for the site's own sign-in page, `VITE_SIGN_IN_PAGE=own` with
  `VITE_AUTH_PUBLIC_KEY` and `VITE_AUTH_APP_CLIENT_IDS` ([production.md](docs/deploy/production.md)
  sections 3a and 3d). A trial build without sign-in sets `VITE_ALLOW_NO_SIGN_IN=true`.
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
| The demo dataset: built through services, idempotent, development with local identity only | **Verified**: `apps/api/src/dev/__tests__/seed-demo.spec.ts` on PGlite (a second run changes no table; each part read back through its module's read service or route; a run late in the evening). On PostgreSQL the same file runs in the CI job "Test against PostgreSQL"                                                                                       |
| `pnpm demo --fresh` seeds, starts the API with the worker loops and the dashboard          | **Verified** by running it once: each of the six staff roles and the parent signed in through `POST /v1/dev/tokens` and the main read of every tour step answered 200 with rows (88 reads); 24 checks of the tours' "try this" items were made through the API, including a published score moving the standings and a confirmed message being sent by the worker |
| The screens themselves in a browser or on a phone, in either theme                         | **Verified** for a few paths of the staff site only (`apps/staff/e2e`: sign-in, one command, a coach's attendance, no connection), on the development seed. **Not verified**: every other screen, and the customer app on a phone                                                                                                                                 |
| The values the sample data uses (prices, limits, waiver wording, message texts)            | **Pending decision**: they are sample values; the real ones are DEC-095 to DEC-104 and the policies the operator approves                                                                                                                                                                                                                                         |
| A coach's uniform list; fee records for the official; passes; tournaments                  | **Proposed**: not in the dataset (see `.10x/decisions/sde/track-g.md` for each and why)                                                                                                                                                                                                                                                                           |

## Working in this repository

Read [CLAUDE.md](CLAUDE.md) for the engineering conventions every change must follow and
[docs/architecture/overview.md](docs/architecture/overview.md) for how the pieces fit together.
