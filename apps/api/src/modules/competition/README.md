# competition module

**Owns:** competitions (leagues and tournaments), rule-set versions, seasons, divisions, teams
(continuing identity), team entries (season participation), team roles, roster memberships, team
invitations, join requests, fixtures, availability responses (RSVP) — part 1; result revisions,
standings projections, bracket nodes, fixture specifications, solver runs, incidents,
disciplinary decisions, suspensions, disputes and appeals — part 2. Match readiness is derived on
every read and never stored.

**Specification:** §3.4 (SPK-COMP-001..005), §3.5 (SPK-CAP-001..005), §3.8 (SPK-FIX-001..005),
§3.9 (SPK-READY-001..004), §3.11 (SPK-RESULT-001..005), §3.12 (SPK-DISC-001..005), SPK-STAFF-005,
§4.4 Competition, Matches (Fixture, ResultRevision, StandingsProjection, BracketNode) and
Discipline (Incident, DisciplinaryDecision, Suspension, Appeal), §4.5 "Team must separate
continuing identity from season entry", §4.6 Result machine, §4.7 invariants 8 and 9, §4.8
(`POST /v1/team-entries/{id}/invitations`, `POST /v1/fixtures/{id}/availability`,
`GET /v1/fixtures/{id}/readiness`, `POST /v1/fixtures/{id}/results`, `POST /v1/results/{id}/publish`),
SPK-AT-002/003/010/011/013/014.

**Migration range:** `packages/db/migrations/0400_competition_*.sql` … `0499` (part 1 uses `0400`,
part 2 uses `0450`; `0451` tightens the result history guard; stage 3 adds `0454` … `0460`;
`0461` guards roster and team-role history; `0462` and `0463` tie a close to its removal or end
facts).

**Depends on:** identity (`PeopleService` for minimal person facts, date of birth for age
eligibility, verified contact points for contact invitations), scheduling (`EVENT_SCHEDULING_PORT`
for fixture events with team commitments; `ScheduleDraftsService` to open generated proposals as
drafts; `EventsService`, `ResourcesService`, `ClosuresService` for readiness; consumes
`scheduling.event_changed`). It never writes identity or scheduling tables (§4.2).

**Status: implemented (parts 1 and 2, stage-3 items CMP-01 … CMP-15)** — verified by
`apps/api/src/modules/competition/__tests__`
and the unit specs next to the code (`competition.state-machines.spec.ts`,
`competition-matches.state-machines.spec.ts`, `competition.rules.spec.ts`,
`matches/fixture-generator.spec.ts`, `matches/standings.calculator.spec.ts`), under PGlite and
PostgreSQL (`TEST_DATABASE_URL`). Statements below are verified unless marked proposed or pending.

## Kernel registration — verified

- `TEAM_AUTHORITY_IMPL` → `TeamAuthority.hasTeamRole`: a person holds a role on a season entry
  exactly when a `team_roles` row is effective at the clock. Roles are hierarchical downward
  (captain satisfies co_captain and member checks; co_captain satisfies member checks). A co-captain
  satisfies **captain** checks only when the season's rule set says so
  (`roster.coCaptainMayActAsCaptain`, proposed default `false`, DEC-002). Reads go through the
  caller's transaction, so a role assigned earlier in the same command counts. Registered with
  `useExisting`; the kernel resolves it lazily at call time.
- `FIXTURE_OBLIGATION_IMPL` (scheduling publication step 4, SPK-SCHED-006, SPK-FIX-002) →
  `FixtureObligationsService.verify`: inside the publication transaction, a published game that
  names a fixture must correspond to a live fixture of the organization that is not a bye, not
  closed and not already scheduled elsewhere (blocking); a game without a fixture is a remaining
  obligation for the scheduler; for every season the draft touches, the fixtures still
  unscheduled are reported with owner `league_manager` and a deadline (proposed 7 days, capped at
  the season end). A change that targets a fixture's published game is about that fixture whatever
  its payload names: a `cancel` of a scheduled fixture's game leaves the fixture unscheduled and is
  counted in its season's remaining fixtures (a played, forfeit, abandoned or canceled fixture
  keeps its outcome, so canceling its game only frees the resource and creates no obligation), and
  a change that gives the game another source is blocking (`fixture_game_repurposed`,
  R3-TRACE-A-04). A draft that cancels a fixture's game and creates its replacement publishes (the
  fixture keeps one game); two creates for one fixture in a draft are blocking
  (`fixture_already_scheduled`). In the same transaction an incomplete season opens one
  `competition.incomplete_season` operational exception (league manager queue, that deadline); a
  later publication that leaves nothing unscheduled resolves it (SPK-AT-010 step 5). Competition's
  own commands keep that exception true in their transaction too
  (`FixtureObligationsService.seasonScheduleChanged`): `PATCH /v1/fixtures/{id}` `postpone` and
  `unschedule` open (or keep) it with owner and deadline, `schedule` and `cancel` resolve it when
  nothing is left unscheduled, and a recorded forfeit of an unplaced fixture resolves it the same
  way (`__tests__/fixture-obligations.spec.ts`).
- `SUSPENSION_CHECK_PORT` (part 1's eligibility consults it, SPK-AT-013): answered by this module's
  `DisciplineService` (active, approved suspensions in scope); an implementation registered under
  `SUSPENSION_CHECK_IMPL` elsewhere takes precedence.
- Outbox handler `competition.sync_fixture_schedule` on `scheduling.event_changed`: keeps a
  fixture's copied instants in step when scheduling moves the event, and marks it `postponed` when
  scheduling cancels the event directly. `postpone` and `cancel` take an optional `familyReason`:
  teams and families then read its short sentence, and `reason` stays in the audit record (§4.14);
  without it they read `reason`. A postponement by a cancellation outside a draft (a
  closure, a direct cancel) opens (or keeps) the season's `competition.incomplete_season`
  exception with owner and deadline; a draft's cancellation was already counted by its
  publication and is only reconciled. A sync that places an unplaced fixture's game and leaves the
  season with nothing unscheduled resolves it (R3-TRACE-A-04). A published game that names the
  fixture replaces a linked game that is canceled, so a draft's cancel and replacement converge in
  either delivery order. Idempotent under replay (revision-guarded, no-op when nothing changed;
  the exception is deduplicated per season). The same handler copies the venue read model
  (CMP-04, below).
- Periodic job `competition.expire_team_invitations` (CMP-07, IF-24; interval 60 s, failure owner
  `league_manager`) registered with the kernel `PeriodicJobRegistry`.
- Outbox handler `competition.follow_person_merge` on `identity.persons_merged` (CMP-08, failure
  owner `league_manager`).

## Tables (migration `0400_competition_core.sql`)

| Table                    | Purpose                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| ------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `competitions`           | name (unique per organization), kind `league/tournament`, `sport_format` `outdoor/indoor_boarded/futsal/small_sided_other`, status `draft → active → archived`                                                                                                                                                                                                                                                                                                                                                                   |
| `rule_sets`              | Immutable versions (`forbid_mutation`): `(name, version)` unique, `supersedes_rule_set_id` chains versions (version 1 ⇔ no predecessor), `content` jsonb validated per format by `RuleSetContentSchema` + `ruleSetFormatIssues` (SPK-COMP-002: every listed field; sections irrelevant to the format are null)                                                                                                                                                                                                                   |
| `seasons`                | competition, one rule-set version of the competition's format, `starts_on/ends_on`, `registration_offering_ref` (catalog id as text, no cross-module key), registration window, status `draft → open → active → completed → archived`, revision                                                                                                                                                                                                                                                                                  |
| `divisions`              | season, documented criteria jsonb (age band, level, category, format; DEC-048), `facility_id` (location, composite FK), `capacity_team_entries`; `unique (organization_id, season_id, id)` so entries and fixtures reference a division of their own season                                                                                                                                                                                                                                                                      |
| `teams`                  | Continuing identity (§4.5): name, colors, creator; status `active/inactive/archived`                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `team_entries`           | One team's participation in one season: status `applied → approved \| rejected \| withdrawn` (approved → withdrawn) with the matching facts, `division_id` (null until placed), `financial_status_ref` (see port notes), `eligibility_status`, `renewed_from_entry_id`, revision. Roster completion is derived, never stored                                                                                                                                                                                                     |
| `team_roles`             | Effective-dated `captain/co_captain/member`; partial unique: one open role per person per entry; never deleted, an ended role never changes and an open one may only be ended, with `ended_by` and a reason (`team_roles_guard`, 0461, 0463)                                                                                                                                                                                                                                                                                     |
| `roster_memberships`     | Effective-dated rows `invited/requested/active/guest/substitute/removed`; removal sets `effective_to`, `status_before_removal`, `removed_*`; never deleted, a closed row never changes and an open one may only be closed: a playing row only by a removal recording the status it held, who and why, a pending row as it was (`roster_memberships_guard`, 0461, 0462; SPK-COMP-005); partial unique: one open row per person per entry; jersey numbers unique among open playing rows; `eligibility_snapshot` kept with the row |
| `team_invitations`       | Inviter, recipient (person **or** contact, check-constrained), message, token hash, expiry, acceptance, revocation, placeholder roster row; one pending per recipient per entry                                                                                                                                                                                                                                                                                                                                                  |
| `join_requests`          | Person, requester, decision facts, placeholder roster row; one pending per person per entry                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `fixtures`               | season, division, round, `home_entry_id`, `away_entry_id` (null = bye, check home ≠ away), `scheduling_event_id` (composite FK to scheduling `events`, unique), copied `scheduled_start/end`, status `unscheduled/scheduled/played/forfeit/canceled/abandoned/postponed` (`scheduled` requires an event), revision                                                                                                                                                                                                               |
| `availability_responses` | RSVP `available/unavailable/tentative/no_response` per `(fixture, person)` with the side, response instant and recorder; RSVP is neither attendance nor eligibility (SPK-CAP-003); the time it was about (`answered_for_start`, migration 0476)                                                                                                                                                                                                                                                                                  |

Invariants enforced by the database (tests in `__tests__/competition-schema.spec.ts`): composite
`(organization_id, …)` foreign keys everywhere; one live entry per team per season (partial unique,
§4.7 invariant 2); division capacity on placement (`team_entries_division_capacity` trigger with a
row lock on the division, §4.7 invariant 3); one open role and one open roster row per person per
entry; state check constraints listing exactly the machine states; status/fact agreement on entries;
rule sets append-only.

## Tables, part 2 (migration `0450_competition_matches.sql`)

| Table                    | Purpose                                                                                                                                                                                                                                                                                                                                                                                                       |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `result_revisions`       | Per fixture `revision_no`, status `draft → submitted → official → superseded` (§4.6 `ResultMachine`, check constraint), classification `completed/forfeit/canceled/abandoned/postponed/disputed` (SPK-RESULT-002), scores, forfeiting entry, details (cards, abandonment, incident ids, notes, dispute answered), submitted/returned/published/superseded actor and instant, `supersedes_revision_id`, reason |
| `standings_projections`  | Append-only (`forbid_mutation`): season/division, rule set id **and version**, `computed_at`, the official result ids it derives from, rows (position, played, won, drawn, lost, goals, points, fair play, forfeits) and tiebreak explanations (SPK-RESULT-003)                                                                                                                                               |
| `bracket_nodes`          | Season/division, round, slot (unique), source rule per side (`seed`, `winner_of`, `loser_of`, `bye`), entries, fixture (unique), winner, publication instant and actor                                                                                                                                                                                                                                        |
| `fixture_specifications` | Division, facility, games per team, opponent frequency, dates, blackouts, byes allowed, minimum rest, allowed start times, match duration, required resources, playoff structure, fairness preferences with `hard` flags (SPK-FIX-001/003)                                                                                                                                                                    |
| `solver_runs`            | Specification snapshot, rule-set version, search settings, outcome `feasible/proven_optimal/proven_infeasible/no_proposal_within_limit` (a proven-infeasible run has no proposal), proposal, completeness report, explanation, dry run, schedule draft, fixtures created, operation (SPK-FIX-004)                                                                                                             |
| `incidents`              | Kind `card/misconduct/complaint/operational/injury`, fixture/season/competition/subject/entry/result revision, card kind (exactly for cards), severity, safe `summary`, restricted `narrative` (SPK-DISC-004; operational facts only, SPK-DISC-005), evidence references, reporter, status `open → under_review → closed`                                                                                     |
| `disciplinary_decisions` | Subject, incident, rule-set version applied, basis, decision `no_action/warning/suspension/other`, decider, status `issued → overturned` with actor and reason (SPK-DISC-003)                                                                                                                                                                                                                                 |
| `suspensions`            | Subject, decision, basis, scope `all` or named `competition_ids` (never assumed), effective period and/or match count with `matches_served` and `served_fixture_ids`, completion criteria, status `proposed → active → served`, `overturned`, approval, `appeal_status`, source `manual/red_card/yellow_accumulation` with source fixture and result revision (SPK-DISC-002/003)                              |
| `disputes`               | Fixture, disputed revision, submitting entry and role, submission instant and deadline (rule set `protestDeadlineHours`), reason, evidence, status `submitted → under_review → decided`, `withdrawn`, reviewer, decision `upheld/rejected`, publication consequence (SPK-RESULT-005)                                                                                                                          |
| `appeals`                | Exactly one target (decision, suspension or dispute), subject, grounds, evidence, submitter, status `submitted → under_review → granted/denied`, `withdrawn`, reviewer and reason                                                                                                                                                                                                                             |

Invariants enforced by the database (tests in `__tests__/matches-schema.spec.ts`): exactly one
official result per fixture and one revision in progress (partial unique indexes, §4.7 invariant
8); an official or superseded row names its publisher and publication instant; a trigger lets an
official row change only to `superseded` (scores, classification, details, actors, reason and
publication instant unchanged), makes superseded rows immutable and refuses every delete (§4.7
invariant 9); standings projections are append-only; suspension terms (period or count, named
competitions, approval before `active`, never more served than counted); one rule-set proposal per
person, fixture and rule; one open appeal per target; composite `(organization_id, …)` foreign keys
on every reference. Migration `0451_competition_result_history_guard.sql` (same test file) also
freezes, when an official row is superseded, its actor person ids, return (review) facts, the
pointer to what it superseded, organization and creation time, and requires it to name the
superseding revision; both chain pointers must name a revision of the same fixture (composite
foreign keys on `(organization_id, fixture_id, …)`), never the row itself; only an official row can
become superseded. Publication authority itself is enforced by the publish action, not the database.

## Endpoints (`/v1`, contracts in `packages/contracts/src/api/competition.ts`)

| Method         | Path                                                             | Who (action)                                                                                                                                                                                                                                                |
| -------------- | ---------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| POST/GET/PATCH | `/competitions[/{id}]`                                           | league_manager, general_manager, system_administrator manage (`competition.manage_competitions`); every staff role and customers read                                                                                                                       |
| POST/GET       | `/rule-sets[/{id}]`                                              | manage: posting an existing name creates the next version (never an edit); `latestOnly=true` lists current versions                                                                                                                                         |
| GET            | `/rule-sets/starting-values?format`                              | manage: the values a new rule set of the format starts from (`proposedRuleSetContent`); nothing is stored                                                                                                                                                   |
| POST/GET/PATCH | `/seasons[/{id}]`                                                | manage; PATCH moves status through the machine with `expectedRevision`; the rule set changes only while `draft`                                                                                                                                             |
| GET            | `/seasons/{id}/fixtures`                                         | staff and customers (`competition.read_competitions`); paginated, filters division/entry/status/window; `needsDate` lists unscheduled and postponed games                                                                                                   |
| POST/GET/PATCH | `/divisions[/{id}]`                                              | manage; capacity cannot drop below placed entries                                                                                                                                                                                                           |
| GET/PATCH      | `/teams/{id}`                                                    | staff, role holders and roster players read; captain of a live entry or league administration edit (`competition.manage_team`)                                                                                                                              |
| POST           | `/team-entries`                                                  | captain (season `open`, inside the registration window) creates a new team's entry or renews with `renewFromEntryId` (prior entry's captain); staff holding the action enter a `teamId` and name the captain; only approvers place an entry                 |
| GET            | `/team-entries?seasonId`                                         | staff (`competition.list_team_entries`): what is missing and who resolves it (SPK-COMP-004)                                                                                                                                                                 |
| GET            | `/team-entries/{id}`                                             | captain workspace (SPK-CAP-001): staff in scope, role holders, roster players, guardians with `view`; others NOT_FOUND                                                                                                                                      |
| POST           | `/team-entries/{id}/approve`, `/reject`                          | league administration (`competition.approve_team_entry`); approve may place in a division                                                                                                                                                                   |
| POST           | `/team-entries/{id}/division`                                    | league administration (`competition.approve_team_entry`): places an approved entry in a division, or moves it with a `reason`; refused while the entry is in a pool or has a game of its division that is not canceled (`ENTRY_IN_POOL`, `ENTRY_HAS_GAMES`) |
| POST           | `/team-entries/{id}/withdraw`                                    | captain (team role) or league administration                                                                                                                                                                                                                |
| GET/POST       | `/team-entries/{id}/roster`                                      | GET: effective roster at `at` (history for captains/staff); POST: add/remove with effective dates (`competition.manage_roster`)                                                                                                                             |
| GET            | `/team-entries/{id}/eligibility?personId`                        | captain/co-captain or staff: explainable evaluation (SPK-CAP-004)                                                                                                                                                                                           |
| POST           | `/team-entries/{id}/invitations`                                 | captain or staff (`competition.invite_player`, §4.8); token returned once; eligibility preview as codes only (SPK-CAP-002)                                                                                                                                  |
| POST           | `/team-invitations/{id}/accept`, `/revoke`                       | accept: invited person or a guardian holding `register` (token required; `invitations` rate limit per address, Verified in `invitations-roles.spec.ts`); revoke: captain or staff                                                                           |
| POST           | `/team-entries/{id}/join-requests`, `/join-requests/{id}/decide` | request: the player or a guardian with `register`; decide: captain or league administration                                                                                                                                                                 |
| POST/GET/PATCH | `/fixtures[/{id}]`                                               | league administration (`competition.manage_fixtures`); PATCH actions schedule/reschedule/postpone/unschedule/cancel/edit; GET: staff, roster players, guardians with `view`                                                                                 |
| POST           | `/fixtures/{id}/availability`                                    | the player, a guardian with `register`, or front desk/league manager/support (`competition.respond_availability`, §4.8)                                                                                                                                     |

Part 2 (contracts in `packages/contracts/src/api/competition-matches.ts`):

| Method   | Path                                                              | Who (action)                                                                                                                                                                                                                                                                                                                                                                         |
| -------- | ----------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| POST     | `/fixtures/{id}/results`                                          | an official holding an accepted assignment (`ASSIGNMENT_CHECK_PORT`) whose role the rule set lists in `submitRoles`, or league administration (`competition.submit_result`, SPK-STAFF-005): draft → submitted with scores, classification, cards, incidents, abandonment details; a fixture with an official result receives a correction (reason and `correctsRevisionId` required) |
| GET      | `/fixtures/{id}/results`, `/results/{id}`                         | staff see every revision; roster players and guardians with `view` see official and superseded ones only, in the customer view (no incident or dispute ids, notes, return reason or staff identifiers); others NOT_FOUND                                                                                                                                                             |
| POST     | `/results/{id}/return`, `/results/{id}/submit`                    | return: league administration (`competition.review_result`, submitted → draft with reason); resubmit: the submitter roles (draft → submitted)                                                                                                                                                                                                                                        |
| POST     | `/results/{id}/publish`                                           | `competition.publish_result`: `league_manager` plus the rule set's `resultApproval.approveRoles` (§4.7 invariant 8, DEC-065); recalculates standings, moves the fixture, serves and proposes suspensions, progresses the bracket; see corrections below                                                                                                                              |
| GET      | `/seasons/{id}/standings?divisionId`                              | staff and customers: the latest projection (official league-phase results only; a replayed game counts once), or a live computation when none is stored                                                                                                                                                                                                                              |
| POST/GET | `/seasons/{id}/bracket-nodes`, POST `/bracket-nodes/{id}/publish` | manage: league administration; read: staff see all nodes, customers published ones                                                                                                                                                                                                                                                                                                   |
| POST     | `/divisions/{id}/fixture-specifications`                          | league administration (`competition.manage_fixture_specifications`); 400 for a specification error (dates outside the season, games per team ≠ (teams − 1) × frequency, a team preference without its approved entry or times, an unapproved convenience preference)                                                                                                                 |
| GET      | `/fixture-specifications/{id}`, `/solver-runs/{id}`               | league administration                                                                                                                                                                                                                                                                                                                                                                |
| POST     | `/fixture-specifications/{id}/generate`                           | league administration (`competition.generate_fixtures`): records a solver run; unless `dryRun`, creates the fixtures (obligations, byes included) and opens the scheduled games as a scheduling draft (SPK-FIX-005); `replaceUnpublished` lets it replace generated games that were never published; fixtures, run, draft and `operation` commit in one transaction                  |
| GET      | `/fixtures/{id}/readiness`                                        | whoever may read the fixture (`competition.read_readiness`)                                                                                                                                                                                                                                                                                                                          |
| POST/GET | `/fixtures/{id}/disputes`, `/disputes/{id}`                       | submit: the captain of a competing entry (team role) or league administration, inside the protest window; read: league administration, support, the submitting captain                                                                                                                                                                                                               |
| POST     | `/disputes/{id}/decide`                                           | league administration: review, decide (decision, publication consequence, reason) or withdraw (reason required, as on the submitter's `/withdraw`; §4.9)                                                                                                                                                                                                                             |
| POST/GET | `/incidents[/{id}]`, PATCH `/incidents/{id}`                      | report: league management, or an official for a fixture they accepted; read and review/close: league management (`competition.read_discipline`, `competition.manage_discipline`); others NOT_FOUND                                                                                                                                                                                   |
| POST/GET | `/disciplinary-decisions[/{id}]`, POST `…/{id}/overturn`          | league management; the subject (or a guardian with `view`) reads decisions about them                                                                                                                                                                                                                                                                                                |
| POST/GET | `/suspensions[/{id}]`, PATCH `/suspensions/{id}`                  | propose, approve (`proposed → active`), overturn: league management; read: league management, the subject or a guardian with `view`                                                                                                                                                                                                                                                  |
| POST/GET | `/appeals[/{id}]`, POST `/appeals/{id}/decide`                    | submit: the subject, a guardian with `register`, the dispute's submitter or a competing captain, or league management; decide: league management (grant, deny and withdraw name their reason; a withdrawal is always league management's, §4.9)                                                                                                                                      |

Every consequential POST/PATCH is `@Idempotent()` and zod-validated; every write runs in
`UnitOfWork.run` with an audit record and outbox follow-ups. Creating or renewing an entry and every
fixture command create an `operation` (`GET /v1/operations/{id}`). A fixture command and its
scheduling event commit in one transaction (the scheduling command joins it; `UnitOfWork.run` is
reentrant): a refused scheduling step (for example a conflict) is recorded, so the fixture stays
`unscheduled` and the operation `failed` with the reason, and any other failure rolls the whole
command back, so no event exists that its fixture does not reference (§4.7 invariant 12, §4.9,
§4.12). The `scheduling.event_changed` follow-up applies the event's current state, read inside its
own transaction, never the payload's change: late or reordered deliveries converge on the latest
state and never relink a canceled event (§4.12, §4.6; **Verified**,
`__tests__/fixture-sync-order.spec.ts`).

## Ports (`ports.ts`, provided by `CompetitionModule`)

- `TEAM_ENTRY_QUERY_PORT` → `findTeamEntry`, `listSeasonEntries`, `entriesOfPerson(at)` (ids and
  readiness facts only), and one write for finance: `recordFinancialStatusRef(trx, …)` sets
  `team_entries.financial_status_ref` to the latest obligation finance created with the entry as
  debtor, in finance's transaction, audited (`competition.record_financial_status`) and idempotent
  (R2-JOURNEYS-05, **Verified** in `__tests__/team-entry-finance.spec.ts`; finance does not call
  it yet).
- `ROSTER_PORT` → `effectiveRoster(organizationId, teamEntryId, at)` (SPK-COMP-005: the roster as
  it was at an instant), `playersOfGame(organizationId, fixtureId, at)` (SPK-ENTRY-001: both teams'
  players and whether each may play, never why, for the desk's lists; **Verified**
  `../entry/__tests__/game-arrivals.spec.ts`) and `addRegisteredMember(trx, …)` (SPK-AT-002: enrollment's confirmation of
  a paid `join_team` registration adds the active membership, source `registration` from migration
  `0453`, in the caller's transaction after re-evaluating eligibility; idempotent; **Verified**
  `apps/api/src/__tests__/journeys/spk-at-002.spec.ts`).
- Closure impact contributor `competition.rostered_players` (SPK-SCHED-009, SPK-AT-009): rostered
  players of committed teams, effective at the event start, are the preview's customers.
- `FIXTURE_PORT` → `findFixture`, `listSeasonFixtures`, `fixturesOfEntry`, `officialsRequired`
  (the schedule plan's officials per game, also for a game added by hand or a replay; workforce
  declares the requirement), `recordOutcome`
  (results in part 2 move a fixture to played/forfeit/abandoned inside the caller's transaction).
- `ELIGIBILITY_PORT` → `evaluatePlayer(organizationId, teamEntryId, personId, at, options)`
  (within the module, `EligibilityService.evaluateRoster` answers the same for a whole roster,
  R4-CARRY-01):
  explainable reasons (code, severity blocking/warning/info/unknown, source record, responsible
  role, required action — SPK-READY-003). Unknown evidence is never a pass (SPK-READY-002).
  A suspension reason never embeds the suspension's basis text; with `options.restricted` (every
  roster path whose reasons reach a captain, player or guardian) restricted source ids
  (suspension, dispute, incident, audit record) are null and age and multi-team reasons carry
  the limit and reference date, never the computed age or other-team count (SPK-CAP-002,
  SPK-DISC-004).
- `SUSPENSION_CHECK_PORT` (interface + `SUSPENSION_CHECK_IMPL` token): answered by this module's
  own `DisciplineService` (part 2); an implementation registered elsewhere under
  `SUSPENSION_CHECK_IMPL` takes precedence (none is registered today). Resolved by the small
  resolver in `competition.module.ts`, not through `lazyPort`, so the normal case logs no warning.
  The optional `activeSuspensionsOfMany(organizationId, subjects, at, scope)` answers many people
  in one query (each subject with the ids identity resolves for it); an implementation without it
  is asked person by person (R4-CARRY-01).
- `READINESS_CHECK_REGISTRY` → `registerCheck(name, fn)` / `checks()`: other modules register
  fixture readiness checks (today only workforce, with `workforce.required_officials`; finance and
  facilities register none); `ReadinessService` runs them on every read. A
  check named `workforce.*` replaces the "officials unknown" verdict; a check that throws is
  reported as `unknown` evidence, never as a pass.
- Part 2 consumer ports (`competition-matches.ports.ts`), resolved lazily; each owning module
  registers under the `*_IMPL` token, and a deterministic default answers only when that module is
  not part of the application (competition-only tests): `ASSIGNMENT_CHECK_PORT` (workforce: is the
  person an accepted official for the fixture — default no, so only league administration submits
  results), `FORMS_CHECK_PORT` (enrollment over catalog: the season's registration offering's
  required forms against the rostered participants' acknowledgments — default `unknown`),
  `FINANCIAL_CONDITIONS_PORT` (finance: open obligations of the competing team entries, reported
  `unknown` while POL-017/DEC-056 are pending — default `unknown`; and, optionally,
  `entryFinancialStatus` for one entry — `none`, `clear`, `outstanding` or `unknown` — which the
  captain workspace reports; an implementation without it, or that fails, is reported `unknown`,
  never clear; finance implements it from the entry's obligations, R2-JOURNEYS-05), `CHANGE_NOTICE_CHECK_PORT`
  (communications: delivery of the notice that describes the fixture's current time — default
  `unknown`). **Verified** in the assembled application
  (`apps/api/src/__tests__/cross-module-ports.spec.ts`).
- Exported services for other modules: `ResultsService`, `StandingsService`, `BracketsService`,
  `DisciplineService`, `DisputesService`, `FixtureGenerationService`, `ReadinessService`,
  `FixtureObligationsService`, plus the pure `computeStandings`, `generateFixtures`, `roundRobin`
  and `validateCompleteness`.
- Part 2 fixtures: `testing/competition-matches-fixtures.ts` (`createResultRevisionFixture`,
  `createSuspensionFixture`, `createBracketNodeFixture`), written directly; the constraints apply.
- Fixtures for downstream tests: `testing/competition-fixtures.ts` (`createRuleSetFixture`,
  `createCompetitionFixture`, `createSeasonFixture`, `createDivisionFixture`,
  `createTeamEntryFixture`, `assignTeamRoleFixture`, `addRosterMemberFixture`,
  `createFixtureFixture`); use with `createTestApp({ imports: [CompetitionModule], principalResolver: 'module' })`
  and the identity fixtures for people.

## Events (`competition.events.ts`)

`competition.competition_created/updated`, `competition.rule_set_created`,
`competition.season_created/updated`, `competition.division_created/updated`,
`competition.team_created/updated`, `competition.team_entry_created` (no module consumes it
today; nothing is charged here, SPK-CAP-005), `competition.team_entry_status_changed`, `competition.team_entry_placed`,
`competition.team_role_changed`, `competition.roster_changed` (one per row opened or closed),
`competition.team_invitation_created/resolved` (communications delivers; recipients are resolved by
id or contact, never carried in the payload), `competition.join_request_created/decided`,
`competition.fixture_created`, `competition.fixture_changed` (status or time change; readiness and
communications re-evaluate), `competition.availability_responded`. Part 2
(`competition-matches.events.ts`): `competition.result_submitted`, `competition.result_returned`,
`competition.result_published` (with the superseded revision, the standings projection, and for a
reviewed correction the review task and the affected bracket nodes and games),
`competition.result_correction_review_required`, `competition.standings_recomputed`,
`competition.bracket_node_created/published`, `competition.fixture_specification_created`,
`competition.fixtures_generated`, `competition.dispute_submitted/changed`,
`competition.incident_reported/changed` (never the narrative),
`competition.disciplinary_decision_issued/overturned`, `competition.suspension_changed`
(eligibility and readiness re-evaluate), `competition.appeal_submitted/changed`. Payloads carry
identifiers only.

## Behaviour notes — verified

- Eligibility (`services/eligibility.service.ts`) evaluates, for the membership being considered
  (active, guest or substitute — a guest label bypasses nothing, SPK-CAP-004): person status, entry
  and season state, the division age band at the rule set's reference date computed from the
  identity date of birth (§4.5), roster limits (regular places; guests have their own concurrent
  limit), substitutes/guests allowed, required league approval, multi-team restrictions
  (entries per season, same division, cross division), suspensions through the port
  (SPK-AT-013) and, for a fixture, the opposing roster and overlapping scheduled fixtures. Every
  read happens first (`loadFacts`) and the rules are then applied to those facts alone
  (`decide`), for one player or a whole roster: `evaluateRoster` reads the entry context once and
  the open roster rows, season memberships, suspensions and fixture conflicts of all its players
  in a fixed number of queries, and decides exactly as `evaluatePlayer` (R4-CARRY-01, §4.12;
  **Verified**, `__tests__/eligibility-roster.spec.ts`: every rule compared player by player, and
  the competition reads of a 3- and a 12-player roster are the same number). Identity's reads
  are batched too (`personIdsResolvingToMany`, `loadPersons`), so the identity reads of both
  rosters are also the same number (**Verified**, the same test).
- Rosters (SPK-COMP-005, `services/roster.service.ts`): an addition or removal takes effect now or
  at a later instant. A change dated before now rewrites the roster of matches already played, so
  a captain cannot make one (`VALIDATION_FAILED`, `retroactive_roster_change`); league staff can,
  only with the command `reason`, and the audit records it as a correction (`retroactive: true`,
  `recordedAt`, `correctionReason`). A completed or archived season takes no roster change at all
  (`INVALID_TRANSITION`): its rosters are history. An addition is evaluated over the whole interval
  its open-ended row covers: the roster and guest limits at the busiest instant from its effective
  instant on (future-dated rows count), the multi-team restrictions against every other membership
  effective at any instant from then on, and suspensions at its effective instant and, when that is
  in the past, now. Additions of one person within a season are serialized by a transaction-scoped
  advisory lock, so two captains adding the same player to two entries at once cannot both pass the
  multi-team restrictions (tested on PostgreSQL). Removing a player from a withdrawn entry, effective
  now or later, stays allowed.
- Renewal (SPK-AT-003, SPK-CAP-005) creates a new entry for the same continuing team, prefilled from
  the prior entry and returning prior players as suggestions; the prior season's rows are not
  touched (tested byte-identical) and nothing is charged.
- Captains see display names and readiness codes only; dates of birth, contacts, payment
  instruments and notes never appear in competition responses (SPK-CAP-002). Customer-facing
  eligibility reasons (explain, invitation and roster 422 details, join requests) carry codes,
  limits and reference dates, never suspension bases, restricted record ids or computed ages.
  Ordinary teammates and guardians (viewers who cannot manage the entry) read the roster in the
  workspace and `GET /team-entries/{id}/roster` (also at a past `at`) without removal reasons and
  with eligibility indicators only on their own membership (SPK-CAP-002, SPK-DISC-004,
  `rosters.spec.ts`); captains, co-captains and staff keep the full member.
- Pending invitations expire lazily on an acceptance attempt by the token holder.

## Behaviour notes, part 2 — verified

- **Results** (`services/results.service.ts`): one revision in progress per fixture; a bye has no
  result. Publication runs in one transaction with an `operation`: supersede the official revision
  (if any), make the revision official, move the fixture through its machine
  (played/forfeit/abandoned), serve match-count suspensions (only for a match that took place, and
  only suspensions approved before kickoff), propose the rule set's card suspensions, progress the
  bracket (the first result of a playoff game with a winner, or the correction that decides a game
  whose official result had none: winner recorded, empty fed slots filled), recompute the league
  standings (playoff games never count), audit and outbox. A bracket node links only a fixture
  without a published result: a published league result counts in the standings, so linking it is
  refused (`fixture_result_published`); create the playoff fixture for the node. A canceled
  fixture takes no result, and a `completed`, `forfeit` or `abandoned` result is accepted (submit,
  resubmit and again at publication, under the fixture lock) only when the fixture machine can
  move the fixture to that outcome or the fixture already holds one (a correction): an
  unscheduled or postponed fixture never takes a played or abandoned result
  (`INVALID_TRANSITION`, `machine: Fixture`; R2-LIFECYCLES-04).
- **Corrections** (SPK-RESULT-004, SPK-AT-014): a correction is a new revision; the superseded row
  keeps its scores, actor, reason and publication instant. A correction names the official
  revision it was drafted from (`correctsRevisionId`, optionally with that revision's
  `expectedRevision`); without it a correction is refused (400 `correction_base_required`), and
  when another correction has become official since, it is refused with `STALE_REVISION`
  (`CORRECTION_BASE_STALE`) instead of silently undoing that correction; publication refuses a
  revision whose base is no longer the official result the same way (§4.9,
  R4-LIFECYCLES-REVISIONS-02; **Verified**, `results.spec.ts`). When it would touch published
  history — a playoff game whose node or downstream nodes are published, or a league game whose
  corrected standings would change a seed a published node draws from — nothing is rewritten: a
  `competition.result_correction_review` exception (league manager queue) is raised and the
  correction stays submitted. League management decides: publishing with `reviewExceptionId` (the
  open task of that correction) applies the correction and resolves the task, leaving the published
  bracket as history and naming the affected nodes and games in the event; returning the correction
  resolves the task too. A correction that changes the winner or loser of a playoff game also waits
  for review when a node fed by the game has recorded a winner or has its fixture (its sides were set
  from the old outcome). Otherwise — the game's node and the nodes it feeds are unpublished and
  nobody acts on them yet — the correction is published and revises the progression: the node's
  winner and each fed slot that still holds the previous entry take the new outcome, audited as
  `progress_revised` with the previous and next outcome.
- **Forfeit score** (`matches/forfeit-score.ts`, SPK-RESULT-002): a forfeit is recorded with the
  rule set's score against the side that forfeited (submission, resubmission and correction), so the
  sender may leave the score out; another score is refused (`VALIDATION_FAILED`,
  `FORFEIT_SCORE_MISMATCH`, with the expected score). Standings and the suggested forfeit use the
  same function; `GET /fixtures/{id}` says it as `forfeitScore`. `league-operations.spec.ts`.
- **Standings** (`matches/standings.calculator.ts`): points, forfeit scores and points from the
  season's rule-set version; cancellations, postponements, disputes and abandonments below the
  rule set's minimum do not count; tiebreakers in rule-set order, each step explained
  (`resolved`, `partially_resolved`, `not_separating`, `unresolved`); a draw of lots or play-off is
  reported unresolved, never simulated.
- **Fixture generation** (`matches/fixture-generator.ts`): circle-method round robin repeated per
  opponent frequency with alternating venues, one bye per team per cycle for odd counts; greedy
  placement over seeded candidate orderings into slots (allowed start times × dates outside
  blackouts × required resources) under hard constraints (a resource holds one game at a time,
  its setup and cleanup turnover included — the resources' scheduling defaults, as publication
  counts them; no team overlap, minimum rest, round order, every preference marked `hard`); soft
  preferences are scored and reported separately (SPK-FIX-003). Outcomes are honest (SPK-FIX-004):
  `proven_optimal` only when the penalty is zero, `proven_infeasible` only for a counting proof
  (capacity — non-overlapping occupied intervals per resource, so start times closer than a match
  are flexibility, not capacity — playable days, hard availability), otherwise `feasible` or
  `no_proposal_within_limit` ("infeasibility is not proven"). A proposal that breaks a hard
  constraint is kept on the run for explanation only: it creates no fixtures and opens no draft. A
  real (non-dry) run holds the division row while it checks for existing fixtures and creates its
  own, so two specifications of one division generated at once never create two fixture sets
  (tested on PostgreSQL). The fixtures, the solver run, the scheduling draft of its placed games
  (the scheduling command joins the transaction) and the operation's outcome commit together: an
  interruption or failure before that commit leaves no fixture without its draft, no draft its run
  does not name and no operation `running`, so a rerun is never refused for a half-finished run;
  a failure after the solver ran is recorded afterwards on a `failed` operation
  (R4-REPLAY-IDEMPOTENCY-01, §4.12; **Verified**, `__tests__/fixture-generation.spec.ts`). The
  completeness validator reports missing, duplicate and excess games, unscheduled games, opponent
  frequency, invalid byes and playoff requirements with remaining obligations (SPK-FIX-002).
  A division that already has live games is refused (`RESOURCE_CONFLICT`, details code
  `DIVISION_HAS_FIXTURES` with `replaceable`, `unpublishedCount`, `scheduledCount`). When all of
  them came from earlier runs, never had a time (`fixtures.first_scheduled_start`, migration 0468,
  kept by a trigger) and are in no published draft, a run with `replaceUnpublished` that found a
  schedule discards their open draft and cancels them in its own transaction, so the division keeps
  one live set; a run that finds nothing replaces nothing. A canceled game that never had a time is
  left out of the season list (unless canceled games are asked for) and of the public page. Start
  times the calendar already holds are no candidates: before the transaction the run reads
  scheduling's `SpaceOccupancyService` (events of any kind with their turnover, live slot holds,
  active closures, by conflict unit; the division's own games left out) and reports the number as
  `explanation.occupiedStartTimes`. A booking made after that read is caught by the draft's own
  conflict check. The open schedule drafts of other divisions are planned around too
  (`SchedulePlanningService.draftedIntervals`), because whichever of two overlapping drafts is
  published second is refused: `explanation.plannedElsewhere` names each division, its draft and
  the start times left out for it, and a run without room says whose draft is in the way. The rest
  between a team's games is the larger of the specification's and the least the schedule accepts at
  the facility (`explanation.teamRest`), so a plan with less rest no longer makes a draft that
  publication refuses. Opening hours are not read: the allowed start times are the manager's
  (**Verified**, `__tests__/fixture-regeneration.spec.ts`, also on PostgreSQL).
  SPK-AT-010 is verified with five teams in a double round robin: 20 games, 10 bye records (two
  per team, one per cycle), complete.
- **Readiness** (`services/readiness.service.ts`, SPK-READY-001..004): derived on every read from
  scheduling (published event, resource status, active closures), part 1 (entry approval, effective
  rosters, eligibility with suspensions), the registered checks (officials), the forms, finance and
  change-notice ports, proposed suspensions and pending disputes. Each issue carries severity
  `blocking/warning/info/unknown`, reason, source record, responsible role, required action, last
  evaluation and deadline; the verdict is `blocked` > `unknown` > `warning` > `ready`. A missing
  RSVP is `info`; unknown evidence is never a pass. Customers see suspension, dispute, incident and
  audit sources without their record ids (SPK-DISC-004). Scheduling is the authority for the time:
  when the event's instants differ from the fixture's copy (the `scheduling.event_changed`
  follow-up has not run yet), readiness raises `schedule_out_of_sync` (unknown) and evaluates
  rosters, eligibility, deadlines and change notices at the event's time (SPK-READY-002/004,
  `readiness.spec.ts`). Each side's roster is evaluated in one `evaluateRoster` call, never player
  by player (R4-CARRY-01).
- **Discipline** (SPK-DISC-001..005): incidents and narratives are readable by league management
  only (never in result views, events or audit details); a suspension restricts eligibility only
  once approved and only within its scope; the rule set's card rules propose suspensions (red card:
  `redCardSuspensionMatches`; reaching a multiple of `yellowAccumulationThreshold` in the season:
  `yellowAccumulationSuspensionMatches`, once per threshold crossing in the season, so a correction
  of an earlier fixture never proposes a crossing again), once per person, fixture and rule;
  overturning a decision ends the suspensions it created; appeals mark the appealed suspension (or
  the decision's suspensions) pending, granted or denied.
- **A suspended player around the game** (SPK-AT-013, SPK-CAP-003; `suspended-player.spec.ts`): the
  match sheet of league staff and the accepted official says who may not play (`mayPlay`), never
  why. The player, or their guardian, can still answer for a game; the answer carries
  `warning: 'suspended'`, `FixtureResponse.suspended` marks it for whoever may give it, and it
  counts as not available in every count and on the coach's team sheet
  (`EligibilityService.suspendedFrom`). A suspension of N games covers the entry's next N games
  that kick off once it is in force; a game played before it was approved serves none of it. `competition.suspension_changed` carries the terms (games, period,
  competitions), never the basis, for communications' notice to the player and the captains.
- **Disputes** (SPK-RESULT-005): the window is the rule set's `protestDeadlineHours` from the
  official publication (else the scheduled end); a dispute never changes a result by itself — a
  `correction_required` consequence is carried out by a correction revision citing the dispute. An
  open dispute is an item of the league manager's queue (`competition.dispute_open`) until it is
  decided or withdrawn; `replay_ordered` leaves an item (`competition.replay_to_schedule`) that
  closes when the replay is added.
- **Replays** (SPK-RESULT-001, SPK-RESULT-005; `__tests__/replays.spec.ts`): a new game names the
  played or forfeited game it replays (`replayOfFixtureId`; same season, division and teams, one
  live replay per game, never re-linked: migration `0491`). The standings count exactly one game of
  the chain: the first game until its replay has an official result that counts, the replay from
  then on; both results and their history stay. A replay that is called off leaves the first result.
  A replayed playoff game hands its bracket node to the replay and forgets the first outcome,
  unless the next round already acts on it (`BRACKET_WENT_ON`: correct the result instead); a called
  off replay hands it back. An abandoned game needs no second game: it is given a new date.

## Stage 3 (CMP-01 … CMP-15)

Labels follow §6.7: **verified** = implemented and covered by the named tests (PGlite and
PostgreSQL); **proposed** = a default chosen here pending an operator decision; **pending** = not
built, waiting on a decision or another module.

### Migrations (verified, `__tests__/stage3-schema.spec.ts` proves each rejection in the database)

| Migration                                | What it adds                                                                                                                                                                                                                                                                                                                                                                              |
| ---------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `0454_competition_team_invitation_reads` | `team_invitations_declined_fact` (`declined` ⇔ `declined_at`); recipient, contact and pending-expiry indexes (CMP-03, CMP-07)                                                                                                                                                                                                                                                             |
| `0455_competition_fixture_venue`         | `fixtures.venue_facility_id` (composite FK to facilities), `venue` jsonb, `venue_event_revision`; checks: venue and facility present together, the JSON names the same facility, revision ≥ 1 (CMP-04)                                                                                                                                                                                    |
| `0456_competition_import_source`         | `source in ('staff','import')` on seasons, teams and team entries (default `staff`); roster `source` gains `import` (CMP-09)                                                                                                                                                                                                                                                              |
| `0457_competition_shootout_winner`       | `result_revisions.shootout_winner_entry_id` (composite FK), check: only a completed draw names one; trigger `result_revisions_shootout_side_guard`: the winner is a fixture side; the history guard also freezes it once official (CMP-10)                                                                                                                                                |
| `0458_competition_availability_requests` | `availability_requests` (append-only, `forbid_mutation`; message ≤ 500; recipient count ≥ 0; composite FKs); trigger: the entry is a side of the fixture (CMP-14)                                                                                                                                                                                                                         |
| `0459_competition_tournament_pools`      | `team_entries (organization_id, id, season_id, division_id)` key; `pools` (unique name per division) and `pool_entries` (composite FKs to the pool's season and division and to an entry of that same season and division; one pool per entry per division; seed > 0); compressed-play specification columns (CMP-15)                                                                     |
| `0460_competition_staff_list_indexes`    | `(organization_id, created_at desc, id desc)` indexes for the dispute, appeal and disciplinary decision lists (CMP-05)                                                                                                                                                                                                                                                                    |
| `0461_competition_roster_history_guard`  | Triggers `roster_memberships_guard` and `team_roles_guard` (R4-DB-INVARIANTS-10, SPK-COMP-005, SPK-IAM-001): no row is deleted; a closed row (`effective_to` set) never changes; an open row keeps its entry, person, start, role or source and who added it and may only be closed with its end facts (a roster row's jersey may change). Proved in `competition-schema.spec.ts`         |
| `0462_competition_roster_removal_facts`  | Replaces `roster_memberships_guard_history` (R4-DB-INVARIANTS-10, SPK-COMP-005): an open playing row (`active`, `guest`, `substitute`) closes only as a removal whose `status_before_removal` is the status it held, with `removed_at`, `removed_by` and a reason; a pending row (`invited`, `requested`) closes as it was, with no removal facts. Proved in `competition-schema.spec.ts` |
| `0463_competition_team_role_end_facts`   | Replaces `team_roles_guard_history` (R4-DB-INVARIANTS-10, SPK-IAM-001): an open team role ends only with `ended_by` and a non-blank `ended_reason`. Proved in `competition-schema.spec.ts`                                                                                                                                                                                                |

### Endpoints added or changed (verified)

| Method   | Path                                                                                                                                                                       | Who (action)                                                                                                                                                                                                                                                  | Tests                                                 |
| -------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------- |
| GET      | `/seasons/{id}/readiness?from&to`                                                                                                                                          | league staff (`competition.read_readiness`); ≤ 100 fixtures else `VALIDATION_FAILED TOO_MANY_FIXTURES`; counts only, unknown stays unknown                                                                                                                    | `team-workspace.spec.ts` (CMP-01)                     |
| GET      | `/seasons/{id}/fixtures`, `/team-entries`, `/team-entries/{id}`, bracket nodes, solver runs                                                                                | rows carry team names (null for a bye), one name query per page                                                                                                                                                                                               | `team-workspace.spec.ts`, `brackets-pools.spec.ts`    |
| GET      | `/me/team-entries?status`, `/me/fixtures?from&to` (≤ 120 days)                                                                                                             | customers: themselves and the people they hold `view` over (`customerSubjects`, expanded with `personIdsResolvingTo`)                                                                                                                                         | `team-workspace.spec.ts` (CMP-02)                     |
| GET      | `/team-entries/{id}`                                                                                                                                                       | gains `viewer { roles, actingAsCaptain, availableActions }`; pending invitation/join-request lists are `null` when hidden, `[]` when empty                                                                                                                    | `team-workspace.spec.ts` (CMP-02)                     |
| GET      | `/me/team-invitations?status&cursor`, `/team-invitations/{id}`                                                                                                             | recipient (by person or verified contact), a guardian with `register`, captains, co-captains, league staff; else protected NOT_FOUND; never the token; `status` filters on the effective status (an unswept expired invitation is `expired`, never `pending`) | `invitations-roles.spec.ts` (CMP-03)                  |
| POST     | `/team-invitations/{id}/decline`                                                                                                                                           | recipient or a guardian with `register` (`competition.decline_team_invitation`); `@RecordAuthority('roster')`; a stale `expectedRevision` answers STALE_REVISION                                                                                              | `invitations-roles.spec.ts` (CMP-03)                  |
| GET      | `/fixtures/{id}`                                                                                                                                                           | gains `venue`, `rosterStatus`, `responses` (viewer and people they hold `register` over); `myResponse` deprecated                                                                                                                                             | `team-workspace.spec.ts` (CMP-04)                     |
| POST     | `/fixtures/{id}/availability`                                                                                                                                              | enforces `expectedRevision` (STALE_REVISION); refused from kickoff (`INVALID_TRANSITION AVAILABILITY_CLOSED`)                                                                                                                                                 | `team-workspace.spec.ts` (CMP-04)                     |
| GET      | `/disputes`, `/appeals`, `/disciplinary-decisions`, `/divisions/{id}/fixture-specifications`, `/fixture-specifications/{id}/solver-runs`, `/seasons/{id}/result-revisions` | staff holding the single read's action; keyset `created_at desc, id desc`                                                                                                                                                                                     | `league-operations.spec.ts` (CMP-05)                  |
| GET      | `/fixtures/{id}/match-sheet`                                                                                                                                               | league staff; an official only with an accepted assignment (`ASSIGNMENT_CHECK_PORT`): who may not play (`mayPlay`, the readiness evaluation), never why; a captain of either side sees names and numbers only; else protected NOT_FOUND                       | `team-workspace.spec.ts` (CMP-06)                     |
| POST     | `/bracket-nodes/{id}/seed-from-standings`                                                                                                                                  | league administration (`competition.manage_brackets`), `@RecordAuthority('season')`; only final standings (`STANDINGS_NOT_FINAL`), an unresolved tie names the tied entries (`UNRESOLVED_TIE`); division or pool sources                                      | `brackets-pools.spec.ts` (CMP-10, CMP-15)             |
| POST     | `/fixtures/{id}/results`                                                                                                                                                   | `shootoutWinnerEntryId` for a drawn bracket game under rule set `tiebreak.playoff: shootout` (else `SHOOTOUT_NOT_ALLOWED`); a played result before kickoff is `INVALID_TRANSITION FIXTURE_NOT_STARTED` (forfeit, canceled and postponed are recorded)         | `brackets-pools.spec.ts`, `league-operations.spec.ts` |
| POST     | `/disputes/{id}/withdraw`                                                                                                                                                  | the submitter or a captain of the submitting entry (`competition.withdraw_dispute`), `@RecordAuthority('result')`                                                                                                                                             | `league-operations.spec.ts` (CMP-12)                  |
| GET      | `/seasons/{id}/standings`                                                                                                                                                  | a divided season without `divisionId` is `VALIDATION_FAILED DIVISION_REQUIRED` with the division ids                                                                                                                                                          | `league-operations.spec.ts` (CMP-12)                  |
| PATCH    | `/fixture-specifications/{id}`                                                                                                                                             | league administration, `@RecordAuthority('season')`, `expectedRevision`; refused while a generation from it sits in an open scheduling draft (`SPECIFICATION_IN_USE`)                                                                                         | `league-operations.spec.ts` (CMP-12)                  |
| POST     | `/team-entries/{id}/roles/handover`                                                                                                                                        | the current captain or league staff (`competition.handover_team_role`), `@RecordAuthority('roster')`; the two role rows end and start at one instant                                                                                                          | `invitations-roles.spec.ts` (CMP-13)                  |
| POST/GET | `/fixtures/{id}/availability-requests`                                                                                                                                     | a captain of the entry (a co-captain only when the rule set lets one act as captain) or league staff; before kickoff; `@NoRecordAuthority('Not a §5.3 record category')`                                                                                      | `team-workspace.spec.ts` (CMP-14)                     |
| POST/GET | `/divisions/{id}/pools`, `/pools/{id}`, `/pools/{id}/entries`, `/pools/{id}/entries/{teamEntryId}/remove`, `/pools/{id}/standings`                                         | league administration (`competition.manage_pools`), `@RecordAuthority('season')`; creation and placement need the `tournaments` capability; removal and reads never do (the contract summary says so)                                                         | `brackets-pools.spec.ts` (CMP-15)                     |

### Behaviour (verified)

- **CMP-01** `TEAM_ENTRY_QUERY_PORT` (IF-15) gains `seasonForOffering` and `roleHolders` (roles
  effective at an instant, with or without a roster row; reflects a handover at once).
- **CMP-03 / CMP-07** A declined invitation can no longer be accepted. The expiry sweep claims due
  invitations with `SKIP LOCKED`, one transaction each, through `TeamInvitationMachine 'expire'`,
  audited with the system-only action `competition.expire_team_invitation` and announced as
  `competition.team_invitation_resolved` (`expired`, `personId: null`); the lazy expiry on
  acceptance announces the same fact; a replayed run changes nothing. Expiry durations unchanged.
- **CMP-04** The venue copy follows the fixture's current scheduling event and is replaced only by
  a newer event revision; an unlinked event's venue is dropped; the copy never bumps the fixture
  revision. Fixtures created before `0455` read `venue: null` until their event changes.
- **CMP-08** `competition.follow_person_merge` rewrites nothing; when the survivor and the merged
  person both hold an effective roster row or open role on one entry it raises
  `competition.merged_roster_duplicate` once per merge (league manager queue). Eligibility and
  `SUSPENSION_CHECK_PORT` evaluate a person through `personIdsResolvingTo`, so a suspension of the
  merged person binds the survivor (`person-merge.spec.ts`).
- **CMP-09** `CompetitionImportService` (exported, IF-40, in-process only): `importSeason`,
  `importTeam`, `importTeamEntry`, `importRosterMembership` for the import principal of one batch
  (`assertImportPrincipal`), joining the caller's unit of work; create-if-absent with
  `id = recordId`, `source = 'import'`, audited with the import actor; different content is
  `RESOURCE_CONFLICT IMPORT_CONTENT_MISMATCH`. An approved entry goes `applied → approved` with the
  snapshot's approval date; withdrawn and rejected entries are refused
  (`IMPORT_STATUS_NOT_IMPORTABLE`, they stay staged history); roster rows keep their effective
  dates (an ended one is imported removed). Imports publish no domain events
  (`competition-import.spec.ts`).
- **CMP-11** Competition no longer selects kernel tables: `OperationalExceptions.get/list` (IF-29)
  replace `operational_exceptions` reads and the reviewing league manager resolves the review task
  as the audited actor (`exceptions.manage_own_queue`); `FacilityDirectory` (IF-03) replaces
  `facilities` reads; `AuditReader.forTarget` (IF-44) replaces `audit_records` reads
  (`kernel-reads.spec.ts`, `result-corrections.spec.ts`).
- **CMP-12** An official correction that removes the card behind a `proposed` rule-set suspension
  overturns it in the same transaction (reason `card removed by correction`); an `active` one stays
  and raises `competition.suspension_card_removed` (league manager queue) once.
- **CMP-13** With rule set `roster.jerseyNumbers { min, max }` roster additions (and imports)
  outside it are `VALIDATION_FAILED JERSEY_OUT_OF_RANGE`; without it only per-entry uniqueness
  applies. A handover needs the new holder on the active roster (`NOT_ON_ROSTER`), adult for the
  captaincy (proposed default, `CAPTAIN_MUST_BE_ADULT`) and eligible; outbox
  `competition.team_role_changed` carries `fromPersonId`, `toPersonId`, `effectiveAt`.
- **CMP-14** Recipients are the entry's roster players at kickoff without an answer; a later
  request is the reminder (audit `reminder: true`) and reaches only those still without one;
  `competition.availability_requested` (IF-45) names them. Without communications nothing is sent;
  the request is recorded.
- **CMP-15** Compressed play: `maxGamesPerTeamPerDay` and `officialsPerGame` are optional on
  specifications (existing ones unchanged); when set the generator keeps each team within the
  daily cap and the minimum rest and reports per facility-local day the games, peak concurrent
  games and the official assignments they need (`explanation.dailyDemand`). Once a game is
  scheduled, workforce asks for that many referees (`workforce.declare_fixture_officials`).
  Official turnaround and
  daily limits apply at assignment in workforce (WRK-06).

### Behind a capability switch

- `tournaments` (DEC-016 applicability, DEC-078): creating a pool and placing an entry in a pool
  are refused with `ACCESS_DENIED details.code CAPABILITY_DISABLED` while the organization has not
  enabled it (default off; changed only by an authorized administrator through the kernel
  capability commands, audited). Removing an entry, reading pools and pool standings, and seeding
  brackets from existing pools are never gated (unwinding and reads). **Verified**
  (`brackets-pools.spec.ts`). Seeding from division standings and shootout winners (CMP-10) are
  for every competition and not gated.

## Policy defaults (proposed, pending operator decisions §6.6)

- Rule-set defaults per format (`proposedRuleSetContent`): DEC-002 / POL-026 / POL-032. They are
  configuration a league manager starts from (`GET /rule-sets/starting-values`); evaluation always reads the season's rule-set version.
- A co-captain does not satisfy captain checks (`coCaptainMayActAsCaptain: false`).
- A team captain must be an adult (pending the guardian/child-account policy).
- Only league staff (league manager, general manager, system administrator) may date a roster
  change before now, with a reason (SPK-COMP-005 keeps effective dates; who may correct a past
  roster is not specified).
- Invitation lifetime 7 days (`TEAM_INVITATION_DEFAULT_HOURS`); the raw token is returned once to
  the inviter because no messaging provider is selected (§5.2).
- **An answer is about one time** (SPK-CAP-003, SPK-SCHED-010, migration 0476): it is kept when the
  game moves, but counts as `no_response` everywhere (fixture detail, workspace counts, team sheet,
  who a request reaches) while the game starts at another time than the answer was given for, or
  has no date; `outdated` says so. Another field alone, or the old time again, leaves it current;
  answers from before the migration stay current. One helper decides (`isOutdatedAnswer` in
  `competition.shared.ts`); `__tests__/game-answers.spec.ts`.
- The `tentative` RSVP state is accepted only while the organization's switch `tentative_rsvp` is
  on (PA-14; DEC-064 pending). See "Game answers behind capability switches" at the end.
- Result publication authority: `league_manager` plus the rule set's `approveRoles`; review of a
  correction against published history: league manager or general manager (DEC-065).
- Discipline managers: league manager and general manager; rule-set card suspensions are scoped
  to the competition of the card (DEC-010).
- Fair-play tiebreak weights (`FAIR_PLAY_POINTS`: yellow 1, second yellow 3, red 3; DEC-002).
- Remaining fixture obligations are due 7 days after the publication, capped at the season end
  (`UNSCHEDULED_FIXTURE_DEADLINE_DAYS`; SPK-AT-010 example, DEC-002).
- Solver search defaults (`DEFAULT_SEARCH_SETTINGS`: 40 candidates, 2 s, seed 1); the request may
  override them and the run records what was used.
- Coach or family convenience (`approved_convenience`) is accepted only with an approval
  reference; which preferences are hard is the specification's choice (DEC-049).
- Stage 3: availability answers and availability requests close at kickoff until a rule set
  defines a cutoff (DEC-002); a co-captain requests availability only under
  `coCaptainMayActAsCaptain`; a drawn playoff game names a shootout winner only under rule set
  `tiebreak.playoff: shootout` (absent: no winner, the bracket waits, DEC-002); no jersey range is
  assumed (DEC-002); the invitation sweep's interval (60 s) and failure owner are technical values,
  not policy.

## Known gaps

- **Pending (other modules):** CMP-02 lists and CMP-08 merge resolution call identity's
  `PERSON_DIRECTORY_PORT.personIdsResolvingTo` and `subjectsWithPermission` (ID-01/ID-04). On a
  branch without them the port's declared default refuses (`declaredNotImplemented`), so the
  eligibility, suspension and "my teams" paths need the identity work merged; the competition
  suite passes with it (PGlite and PostgreSQL). CMP-06 officials depend on workforce's
  `ASSIGNMENT_CHECK_IMPL` (DEC-011 governs assignment rules). CMP-14 delivery depends on
  communications consuming `competition.availability_requested`.
- R4-LIFECYCLES-REVISIONS-02 in the staff dashboard: the Results review correction form sends
  `correctsRevisionId` and `expectedRevision` of the official revision it starts from and, on
  `CORRECTION_BASE_STALE` or `correction_base_required`, says the official result changed and
  reloads it; the Match report screen offers no new report once a result is official and points to
  Results review (**Verified**: staff `ResultsReviewScreen.test.tsx`,
  `WorkspaceActivityScreens.test.tsx`).
- **Pending (decisions):** DEC-078 (tournament applicability) and DEC-016 decide whether the
  `tournaments` switch is turned on; DEC-002 rule-set content (tiebreaks, compressed play, jersey
  ranges, availability cutoff); DEC-011 official limits.
- `team_entries.eligibility_status` is recorded (`pending` by default) but no command moves it yet;
  the entry-level evaluation belongs with placement (§3.6).
- No transfer command (a transfer is a removal plus an addition with effective dates). Jersey
  numbers are validated on additions; there is no roster "update" command.
- Brackets: **Verified 2026-11-09 (correction)**: `POST /v1/divisions/{id}/bracket-nodes/generate`
  creates a division's single-elimination bracket from a playoff structure the league manager
  gives (seeds paired 1 v N, the top seeds' byes going straight to the second round, refused when
  the division already has a bracket; `__tests__/bracket-generation.spec.ts`,
  `matches/bracket-plan.spec.ts`). Generation is a separate command, not part of fixture
  generation, which still reports the playoff structure as a remaining obligation. A published
  node cannot be edited or reseeded, so after a reviewed correction the league manager adjusts
  the bracket by new nodes.
- A correction that changes the classification leaves the fixture in its first outcome state (the
  fixture machine's outcomes are terminal); the result revision is authoritative. A `canceled` or
  `postponed` classification records the fact; cancelling or postponing the game itself remains a
  fixture command.
- An open team obligation keeps the finance check `unknown` (never a pass or a block) until the
  participation policy for team balances is approved (POL-017, DEC-056). Finance reports it per
  team entry, and readiness scopes it by viewer (**Verified**, R3-TRACE-B-01b, §4.14,
  SPK-READY-003): a viewer `finance.read_obligation` admits for that entry (finance readers, the
  entry's captain or responsible payer) gets it with the formatted amount and the next due date,
  in the division facility's time zone, as its deadline; every other viewer gets one fixture-level
  `team_balance_policy_pending` finding that names no entry and is the same whether or not an
  entry has a balance (`__tests__/readiness-finance-viewer.spec.ts`, finance
  `__tests__/fixture-conditions.spec.ts`). A fixture whose event was
  canceled (postponed, unlinked) reports the change notice as `unknown`.
- A decided dispute's consequence is not executed automatically (a correction revision carries it
  out).
- The generator is a seeded greedy search, not an exact solver, so `proven_optimal` is claimed only
  at zero penalty. **Verified 2026-11-09 (correction):** it no longer treats each required
  resource independently: it holds the conflict units each resource occupies (from scheduling's
  resource list), so a pitch and one of its halves are never proposed at overlapping times
  (`matches/fixture-generator.spec.ts` "SPK-SCHED-002 / SPK-FIX-005"). Its capacity bound still
  counts resources independently, so it can only fail to prove infeasibility, never claim it
  wrongly.
- Evidence is a list of references; uploads are not stored here.
- Facility scope of commands (R3-TRACE-A-01 follow-up, **proposed**, not built): the module's own
  `authorization.require` targets for entry, roster, fixture, result, dispute and discipline
  commands name no facility (pools do), so a facility-scoped staff role passes those checks
  organization-wide. Only the staff-only powers decided through `staffAuthority` (window bypass,
  placement, captain naming, retroactive roster changes, full views, restricted detail) are
  facility-scoped (stage-7 fixes below). Proposed: pass the same division or venue facility on
  those targets.
- Integration notes: `docs/api/openapi.json` is regenerated by the integrator (`pnpm openapi`)
  after the stage-3 branches merge; the workforce replacement-readiness journey submits a result
  and must advance its clock to kickoff (CMP-12).

## Stage-3 integration fixes — verified 2026-10-29

- Correcting an earlier result reconciles yellow-card accumulation suspensions whose source fixture
  is in the season, including those that the removed cards had produced
  (`__tests__/result-corrections.spec.ts`).
- Approving a pooled entry into another division is refused as `INVALID_TRANSITION`
  `ENTRY_IN_POOL`, never a raw key violation (`__tests__/brackets-pools.spec.ts`).
- A fixture whose scheduling step is refused stays committed as unscheduled with a failed
  operation (§4.9, as before); the refusal now names `fixtureId`, `operationId` and
  `fixtureStatus`, so the caller schedules that fixture elsewhere instead of creating a second one
  (`__tests__/fixtures.spec.ts`; found by `apps/api/src/__tests__/journeys/tournaments.spec.ts`,
  where the duplicate kept pool standings pending).

## Stage-6 review fixes — verified 2026-10-31

- Keyset lists (result revisions, team invitations, disciplinary decisions, appeals, disputes,
  solver runs) carry the boundary row's `created_at` at the database's precision and compare it as
  text (kernel `exactInstantOf` / `afterKeyset`, R2-API-CONTRACT-01b, §4.5), so rows written at one
  microsecond instant are paged once each; a cursor PostgreSQL cannot represent answers 400
  `VALIDATION_FAILED`, not 500 (`__tests__/league-operations.spec.ts` "R2-API-CONTRACT-01b").

- A fixture's scheduling event title (`"{home} v {away}"`, from the fixture command and from the
  generated draft) is bounded to scheduling's 200-character title limit: when two team names
  (each up to 200 characters, chosen by captains) do not fit, the longer one gives way and a cut
  name ends in `…` (`fixtureTitle` in `competition.shared.ts`, `competition.shared.spec.ts`,
  `__tests__/fixtures.spec.ts`, `__tests__/fixture-generation.spec.ts`; R2-TENANCY-INPUT-02). Before
  this, the event took a 403-character title and generation failed with `INTERNAL_ERROR`.
  The notice titles communications composes from the event title (a prefix plus the title) are
  bounded there (`noticeTitle`, communications `__tests__/notice-titles.spec.ts`), and scheduling
  refuses an event title over 200 characters on every creating path (stage-6 integration).
- A result is checked against its fixture's state at submission, resubmission and publication
  (R2-LIFECYCLES-04, §4.6, SPK-RESULT-001, SPK-DISC-002): before this, a `completed` result was
  accepted for an unscheduled or postponed fixture (no start, so no kickoff check) and a result
  submitted before the fixture was canceled could still be published, counting in the standings
  and serving suspensions for a game that never took place (`__tests__/results.spec.ts`
  "R2-LIFECYCLES-04"). A draft or submitted revision of a fixture canceled afterwards stays as it
  is (the result machine has no withdrawal state); publishing or resubmitting it is refused. A
  correction of an official result keeps the fixture in its outcome state; a forfeit recorded for
  a fixture with no start (unscheduled or postponed) is corrected only to another forfeit, never
  to a played or abandoned game (same test).
- The captain workspace's financial issue comes from finance's obligations for the entry
  (`FINANCIAL_CONDITIONS_PORT.entryFinancialStatus`), not from whether `financial_status_ref` is
  set (R2-JOURNEYS-05, SPK-COMP-004, SPK-CAP-002): `none` gives `financial_status_unknown` ("No
  financial obligation has been recorded for this entry yet", owner `finance_operator`);
  `outstanding` gives `team_obligation_outstanding` (warning, owner `captain`, the number of open
  obligations, the remaining amounts formatted by the Money helpers, and the next due date and time
  in the division facility's time zone, or UTC named as such without one); `clear` gives no
  financial issue; `unknown` (no implementation, or it fails) gives `financial_status_unknown`
  naming whether an obligation is recorded, with finance's explanation for staff only. The
  issue is a warning, not a block: whether an open team balance affects play awaits POL-017 /
  DEC-056, and the message makes no claim either way.
- Who sees the details follows finance's read rule for the team obligation, not the workspace's
  (SPK-CAP-002): the kernel decides `finance.read_obligation` on the entry
  (`READ_TEAM_OBLIGATION_ACTION`), which for a team obligation admits the captain (and a
  co-captain only where the rule set lets them act as captain) and the staff who read financial
  records, never coaches or officials. Every other workspace viewer (a rostered member, a guardian
  of a child player, a coach) gets the same code, severity and owner with a message that names no
  amount, count, date or explanation ("The team has an open balance. The captain can see the
  amount and the due date."; "The team's financial status is not confirmed yet."). In an
  application without finance the action is unknown and nobody sees details.
- Finance records the obligation reference through `TEAM_ENTRY_QUERY_PORT.recordFinancialStatusRef`
  (`__tests__/team-entry-finance.spec.ts`, with a deterministic finance double and finance's real
  action definitions). **Verified** in the assembled application (R2-JOURNEYS-05, finance's part):
  `POST /v1/obligations` for a team entry records the reference in finance's transaction, and
  finance's `entryFinancialStatus` answers from the entry's obligations, so the workspace shows
  `team_obligation_outstanding` until the contributions settle the obligation and no financial
  issue after (`finance/__tests__/obligations.spec.ts` "R2-JOURNEYS-05 / SPK-COMP-004 /
  SPK-CAP-002"). The staff dashboard's entry review
  (SCR-S-16) shows the workspace's financial issue (open balance, not confirmed, or settled), never
  the bare reference (`apps/staff/src/screens/teams/__tests__/TeamEntryReviewScreen.test.tsx`).

## Stage-7 review fixes — verified 2026-11-01

- **Staff powers follow the action's staff roles, never the principal kind** (R3-TRACE-A-01, §2.1,
  SPK-IAM-001/003, §3.1 "a coach who is also a parent receives each permission only in its proper
  scope"). Identity marks anyone holding any staff role as kind `staff`; competition used to treat
  every such principal as league staff. Every staff decision now goes through `staffAuthority`
  (`competition.shared.ts`): a system principal of the organization, or a staff principal holding
  one of the action's staff roles whose facility scope covers the record's facility (a kernel
  decision with no subject and no team entry). The facility passed is the division's facility for
  entries, rosters, invitations and join requests, and the fixture's venue (else its division's
  facility) for fixtures, results, readiness and disputes; bracket nodes are decided per division.
  Records with no facility of their own (teams, discipline records, season-wide lists, divisions
  without a facility) are decided organization-wide. So a captain who is also a referee or a coach
  renews and creates entries only inside the registration window, as their own captain and
  unplaced; adds guests and substitutes only with league approval where the rule set requires it,
  as a `captain` addition, and never backdates a roster; may not hand the captaincy over as a
  co-captain, archive a team or appeal a dispute outcome they neither submitted nor competed in. A
  rostered scheduler or official is an ordinary member (no history, no explanations). The other
  direction holds too: a coach who captains a team edits it as its captain, and a coach who is a
  parent lists their child's suspensions as the parent. Placing an entry in a division when it is
  created needs the approval action (`competition.approve_team_entry`, league administration), not
  front desk's create action. A league manager whose role is scoped to another facility places,
  explains and reads this facility's entries and fixtures as nobody special
  (`__tests__/staff-role-scope.spec.ts`).
- **Restricted detail belongs to discipline staff** (R3-TRACE-A-01, SPK-DISC-004, SPK-CAP-002):
  exact ages, other-team counts and restricted record ids (suspensions, disputes, incidents, audit
  records) in explain-eligibility, invitation and join previews, handover and roster refusals, and
  fixture readiness reach only a staff role that reads discipline (`competition.read_discipline`,
  league manager and general manager) in the record's facility (`readsRestrictedDetail`). Everyone
  else reads codes, limits, dates and source types without ids: a captain, player or guardian, and
  a coach, official, scheduler, front desk, finance or support member whether or not they captain
  the entry. Who may read readiness or open the explanation is unchanged (`competition.read_readiness`
  lists the official among COMPETITION_READERS); only the restricted ids are withheld
  (`__tests__/staff-role-scope.spec.ts`, `__tests__/readiness.spec.ts` "R3-TRACE-A-01").
- **Canceled fixture games are remaining obligations** (R3-TRACE-A-04, SPK-FIX-002, SPK-AT-010
  step 5): see `FIXTURE_OBLIGATION_IMPL` and `competition.sync_fixture_schedule` above. Before this,
  a draft that canceled a fixture's game reported nothing (a cancel carries no proposed fields) and,
  with a create for another fixture of the season in the same draft, resolved the season's open
  exception with "Every fixture of the season is scheduled."; a direct cancellation or a closure
  left the postponed fixture with no owner and no deadline. The league manager's own fixture
  commands now keep the exception true in their transaction (postpone and unschedule open it,
  schedule and cancel resolve it when nothing is left; a forfeit of the last unplaced fixture
  resolves it); canceling the game of a played, forfeit, abandoned or canceled fixture creates no
  obligation; and a draft that cancels a fixture's game and creates its replacement publishes and
  converges in either delivery order (`__tests__/fixture-obligations.spec.ts`).
- **A canceled game keeps its time** (family walkthrough issues 37 and 40, SPK-COMMS-005): the
  league manager's `cancel` keeps the fixture's `scheduledStart`/`scheduledEnd` (the game's event
  is still canceled and `schedulingEventId` cleared; a postponed fixture still has no time), and
  the team workspace's `upcomingFixtures` lists a canceled game still to come with its status, so
  families see which game was called off instead of it vanishing; `GET /me/fixtures` lists it in
  its day (`__tests__/fixtures.spec.ts` "family walkthrough issues 37 and 40").
- **Result views for customers** (R3-TRACE-B-03, SPK-DISC-001/004, SPK-CAP-002, §4.10): roster
  players and guardians read official and superseded revisions through `customerResultView`
  (`competition-matches.shared.ts`): scores, classification, cards, abandonment and the correction
  reason stay; `details.incidentIds` is empty, `details.notes`, `details.disputeId` and
  `returnReason` are null, and `submittedBy`/`publishedBy` carry the kind and a generic label with
  no account or person id. Staff holding `competition.read_results` keep the full revision
  (`__tests__/results.spec.ts` "R3-TRACE-B-03"). The official's notes are staff-only; a
  family-visible note field is not built (none is specified).
- **Age reference dates are facility-local** (R3-TIME-MONEY-03, SPK-COMP-002, §4.5, SPK-SCHED-008):
  `match_date` and `calendar_year_start` read the local calendar date (and its year) of the instant
  in the zone of the fixture's venue (readiness passes the scheduling event's zone) or else the
  division's facility, so a 17:30 kickoff in Las Vegas is not evaluated on the next UTC day and an
  evening roster change on 31 December does not age every player a year. Without any known
  facility the UTC date is used and the age reason says so ("UTC date: no facility time zone is
  known") (`competition.rules.spec.ts`, `__tests__/readiness.spec.ts` "R3-TIME-MONEY-03").

## Placement and field-side work (migrations 0464 to 0466) — verified 2026-11-06

Verified in `__tests__/placement-field.spec.ts` and `__tests__/team-workspace.spec.ts`:

- `GET`/`POST /v1/seasons/{id}/player-profiles` (`competition.read_player_profiles`,
  `competition.record_player_profile`, staff only, SPK-PLACE-002/005): a staff position
  (`goalkeeper`, `defender`, `midfielder`, `forward`, `outfield`) and skill rating per season and
  person (`season_player_profiles`, revisioned, audited, never deleted); the read gives each live
  entry its playing roster now, goalkeepers, rated players and skill average. The 1 to 5 scale is
  an engineering placeholder (`SKILL_RATING_SCALE`); the placement model is pending DEC-031 and
  DEC-051. What a registrant declares (level, position preferences, requested teammates) stays on
  enrollment's placement request.
- Standings carry `playoffLine` from the division's most recently changed fixture specification
  that names a playoff structure (null otherwise), derived on every read.
- `GET /v1/seasons/{id}/readiness` items add `warningCount` and the per-check `checks` (names,
  status, counts only).
- `GET`/`POST /v1/fixtures/{id}/attendance` (`competition.read_fixture_attendance`,
  `competition.record_fixture_attendance`): league staff, an accepted official (ASSIGNMENT_CHECK_PORT)
  or a captain for their own side marks a player on the roster at kickoff present or absent, or
  clears the mark, while the fixture is scheduled. Marks are append-only and chained
  (`supersedes_mark_id`; one first mark per player and side, each mark superseded at most once, all
  enforced by the database). The match sheet carries each player's `attendance`, the side's
  `presentCount` and `canRecordAttendance`.
- `GET /v1/seasons/{id}/results-awaiting` (`competition.read_results_awaiting`): scheduled fixtures
  past their end with no result revision in progress or official, with players present per side,
  the rule set's minimum to start, a `suggestedForfeit` when exactly one side was marked below it,
  and reminder counts. The suggestion decides nothing; the forfeit goes through the ordinary
  submission and publication.
- `POST /v1/fixtures/{id}/result-reminders` (`competition.remind_result`): an append-only reminder
  with `competition.result_reminder_requested`, in two groups: the accepted officials
  (`AssignmentCheckPort.acceptedOfficials`), who submit the result, and both sides' captains and
  co-captains, who cannot and are asked to send the score to the league office. The response counts
  both (`recipientCount`, `officialCount`), and `GET /v1/seasons/{id}/results-awaiting` says how
  many officials accepted each game (`acceptedOfficials`).

**Pending:** communications does not subscribe to `competition.result_reminder_requested` yet, so a
reminder is recorded and nothing is delivered (communications imports competition, so competition
cannot call `NotificationsService` without a module cycle). Player profiles follow no person merge.

## Required waivers in fixture readiness (SPK-REG-011, proposed amendment PA-01)

**Proposed**, behind `liability_waivers` (DEC-095). `ConditionFinding` gained an optional
`severity` (`warning` | `blocking`, blocking when absent) so the forms check, which enrollment
implements (`enrollment/services/competition-forms-check.ts`), can report a required waiver whose
approved rule warns as a readiness warning instead of a block. Nothing else in this module changed;
with the capability off the forms check reports exactly what it did before.

## Team waiting list (SPK-COMP-006, proposed amendment PA-10) — 2026-11-14

Status words follow §6.7. The requirement is **Proposed** (it is not in the master specification
until it is accepted, `docs/package-a/proposed-specification-amendments.md`); it is built behind
the capability `team_waitlist`, which is off unless an organization turns it on (DEC-016, DEC-104).

**Verified** (implementation, by the tests named):

- Migration `0467_competition_team_waiting.sql`: `team_entries.status` gains `waiting` with
  `waiting_since` and `waiting_division_id`; a waiting entry holds no division place and has no
  obligation recorded (checks); it is still the team's one live entry in the season (the live
  unique index covers `applied`, `waiting`, `approved`); `team_entry_place_offers` with one open
  offer per entry, an expiry, immutable terms and one resolution; the division capacity trigger
  counts `applied` and `approved` entries and open offers, and never a waiting entry; an entry
  cannot leave the list while its offer is open. Each rule is proven at the database in
  `__tests__/team-waitlist-schema.spec.ts`.
- Commands (`controllers/team-waitlist.controller.ts`, `services/team-waitlist.service.ts`):
  `POST /team-entries/{id}/wait` (league staff), `POST /team-entries/{id}/place-offers` (league
  staff choose the entry; the offer records the entry's place in the order and the audit record
  says whether the order was followed), `POST /team-entry-place-offers/{id}/accept` and
  `/decline` (captain or league staff), `/withdraw` (league staff). Accepting returns the entry to
  `applied` in the offered division, for the ordinary approval path (SPK-COMP-004). A captain
  withdraws a waiting team with the existing `POST /team-entries/{id}/withdraw`; an open offer is
  closed with it. A placement (`approve` with a division, or a staff `POST /team-entries` with a
  division) that meets a full division makes the entry wait when the capability is on.
- Reads: `GET /seasons/{id}/waiting-list` (per division and for the season, in order, with the
  places of each division), `GET /team-entries/{id}/place-offers`, and `waiting` on the team
  workspace (`GET /team-entries/{id}`: division, position, list length, open offer).
  `GET /me/team-entries` lists a waiting entry so its captain can open it.
  `GET /team-entries/{id}/place-offers` is read by league staff and the entry's captain and
  co-captains; to anybody else an existing entry answers exactly like an unknown one
  (`errors.protectedNotFound`, §4.10; security review L-5; **Verified** in
  `__tests__/team-waitlist.spec.ts`).
- Offer expiry: outbox event `competition.team_place_offer_expiry_due`, due at the expiry, handled
  by `competition.expire_team_place_offer` (in the event handler manifest); idempotent under
  replay (`__tests__/team-waitlist.spec.ts`).
- Waiting entries are excluded from fixtures, fixture generation, standings, division counts and
  rosters: every query that enumerates `applied`, `approved` keeps doing so
  (`__tests__/team-waitlist.spec.ts` "excluded from schedules ...").
- With the capability off a full division refuses a placement exactly as before
  (`CAPACITY_UNAVAILABLE` with the capacity and the number occupied), and waiting, offering and
  accepting answer `CAPABILITY_DISABLED`; declining, withdrawing and expiring are never gated
  (`__tests__/team-waitlist.spec.ts`, `src/__tests__/journeys/facility-league.spec.ts`).
- The last place under concurrent commands (two offers at once, an approval racing an offer, an
  acceptance racing a withdrawal): `__tests__/team-waitlist-concurrency.spec.ts`, run under PGlite
  and under PostgreSQL 16 (`TEST_DATABASE_URL`).

**Proposed** (defaults this build assumes; each is the operator's to change):

- Staff choose which waiting entry is offered a place; the order is shown and recorded, not
  enforced.
- An offer stands 48 hours: `COMPETITION_TEAM_PLACE_OFFER_HOURS` (`competition.settings.ts`),
  default `TEAM_PLACE_OFFER_DEFAULT_HOURS`.
- A team waits only where no place is free; an entry that holds a place or has an obligation
  recorded does not wait; the roster of a waiting team is closed until it has a place.
- Waiting does not carry over to another season.

**Pending decision** (DEC-104): whether this is how waiting teams are tracked; whether offers
must follow the order; how long an offer stands; whether waiting carries over to the next season.

### What the captain is told, and what a waiting team's players hold (QA M-5, M-7) — 2026-11-15

**Verified**:

- The events `competition.team_place_offered`, `competition.team_place_offer_resolved` and
  `competition.team_entry_status_changed` are consumed by communications
  (`communications/services/team-waiting-notices.ts`, in the event handler manifest): the team's
  captain and co-captains are told of an offer with its expiry, of what became of it, and when
  the team joins or leaves the waiting list (`communications/__tests__/team-waiting-notices.spec.ts`).
  Communications reads the division's name through `TeamEntryQueryPort.findDivision`
  (`__tests__/season-port.spec.ts`).
- Moving an entry onto the waiting list (`POST /team-entries/{id}/wait`, and the automatic wait
  of a placement into a full division) changes no money and cancels nothing. The command's answer
  carries `playerCommitments`: how many confirmed registrations and live uniform orders the
  team's players hold (counts, no names; `null` when it could not be read). When either count is
  above zero one operational exception `competition.waiting_entry_player_commitments` is raised
  for the `finance_operator` queue (the queue that owns the money side of a registration), one
  open exception per entry. The counts come from enrollment through
  `TEAM_PLAYER_COMMITMENTS_PORT` (`competition-matches.ports.ts`; implementation registered by
  enrollment under `TEAM_PLAYER_COMMITMENTS_IMPL`); competition reads none of enrollment's
  tables. Tests: `__tests__/team-waiting-commitments.spec.ts` (answer, exception, automatic wait,
  nothing for a team without registrations, nothing on a refused move),
  `enrollment/__tests__/team-player-commitments.spec.ts` (the counts and the assembled command).
- The staff entry screen shows the counts in a sentence after the move
  (`apps/staff/src/screens/teams/__tests__/TeamWaitingList.test.tsx`).

**Proposed**: the finance queue owns the exception; the exception is not closed by itself when
the team is later placed, withdrawn or rejected (a person closes it with what was decided).

**Pending decision** (DEC-104, DEC-009): what happens to the players' registrations and uniform
orders of a team that waits, is not placed, or is withdrawn from the list (refund, credit, keep);
nothing is refunded automatically. The uniform list of a team that is not placed still offers
"Hand over" (QA M-5, not changed here).

## The games of a team that left (SPK-UX-006, SPK-COMP-004, SPK-SCHED-009)

**Verified** (implementation, by `__tests__/withdrawn-team-games.spec.ts`;
`services/withdrawn-team-games.service.ts`):

- When a team is withdrawn, or not accepted, while games of it are still ahead, the league
  manager's queue gets one `competition.withdrawn_team_games` exception: the team, the league, how
  many games were ahead when it left and the first one, and that they stay until somebody decides
  about each. One per team entry, ever: a repeated delivery adds nothing, not even after somebody
  closed the item. Its action on Today opens the team's games in the season's fixture list.
- A game is ahead while it is scheduled and not over, or has no date (postponed or not yet
  scheduled) in a season that is not completed or archived. A bye is no game.
- The item ends by itself when no game of the team is ahead: the last one was canceled, decided
  (a forfeit), given to another team (`competition.fixture_changed`), is over without a result
  (`competition.withdrawn_team_games_over_due`, a timer set to the end of the last dated game and
  set again when that game moves), or its season ended (`competition.season_updated`). A withdrawn
  entry cannot be reinstated, so there is no such end.
- No game is changed by any of this.

**Pending decision**: what the league does with such games as a rule (cancel, forfeit, another
team). Until then a person decides about each game.

## Public competition views (SPK-SCHED-010, proposed amendment PA-06) — 2026-11-14

**Proposed** requirement, behind the capability `public_schedule` (DEC-016, DEC-100); ADR-005.

**Verified** (implementation, by `__tests__/public-competition.spec.ts` and the league journey):

- Migration `0470_competition_public_visibility.sql`: `competitions.public_visibility`
  (`private` by default), `public_code`, who changed it and when; `seasons.public_code`. A public
  competition has a code and the fact of the change; codes are well formed and name one record.
- Staff: `GET /competitions/{id}/publication`, `POST /competitions/{id}/publish` (league staff;
  refused while the capability is off and unless every division is known to be an adult division,
  see the rule below), `POST /competitions/{id}/unpublish` (never gated).
- **The under-18 rule fails closed** (`public/publication-rule.ts`; security review M-2,
  2026-11-14). A competition is made public only when every division of its seasons is positively
  known to be an adult division. The only fact that says so is structured: the division's age
  band with a minimum age of 18 or more (`criteria.ageBand.minAge`; the criteria carry no
  birth-year bound and no other adult marker). A division with no age band, a band open at the
  bottom, or criteria that cannot be read is not known to be adult; a competition with no
  division is not either. Wording never gives permission and is only a further refusal: a
  competition, season or division name (or a division's level or category) that suggests players
  under 18 refuses publication even when every age band says adult ("12U", "U12s", "Under 12",
  "U-12", "12 and under", "ages 8-10", a birth year such as "2015 Coed", "youth", "junior",
  "teen", "high school", "kids", "boys", "girls", "academy", "grade 5" and similar; labels up to
  "U19" count, "U21" and "U23" do not). The refusal is `VALIDATION_FAILED`
  `COMPETITION_NOT_KNOWN_ADULT` with `details.blockers`, each with a message that says what to
  set; `GET /competitions/{id}/publication` lists the same blockers.
- The rule is judged again on every public read, season by season (`shownSeasonIds`): a season
  whose divisions later change to youth or unknown, or whose names change, is hidden in full on
  the competition view, its own view and the facility schedule's game titles until staff resolve
  it, and the other seasons stay, so preparing the next season never takes the running one
  offline. A reason about the competition itself (its name), or no season left to show, hides the
  competition everywhere, the directory included. A season that has no division is not shown.
  `GET /competitions/{id}/publication` says per season whether it is `shown`, and each blocker
  carries the ids of the season and division to correct.
- Migration `0471_competition_public_adult_divisions.sql`: the database refuses to make a
  competition public while it has no division, or a division that does not state a numeric
  minimum age of 18 or more (the structured part of the rule; the wording checks stay in the
  service). A division changed after publication is not refused there: the read re-check hides
  its season instead, so staff can still record the division.
- Public reads (`public/public-competition.controller.ts`, no sign-in, rate limit `public_views`,
  `Cache-Control: public, max-age=30` on success, `computedAt` in the body):
  `GET /public/{organization}/directory`, `/competitions/{code}`, `/seasons/{code}` (fixtures,
  results, standings and, in a tournament, the published bracket). Addressed by organization slug
  and public codes; the shapes (`packages/contracts/src/api/competition-public.ts`) have team
  names, scores, times and field names and no person, contact or internal id (asserted by
  exhaustive key inspection). An unknown organization or code, a record id used as a code, a
  private competition, one that is not known to be for adults (see the rule above) and the
  capability turned off all answer the same `NOT_FOUND` "This view is not available.".
- The public facility schedule (scheduling) shows a game's team names and score only when
  competition vouches for them (`PublicScheduleTitles` contributor `competition.public_fixtures`).
- The staff standings route still needs sign-in (401).

**Proposed** (defaults this build assumes): a competition is private until staff publish it; the
under-18 rule above (adult means a stated minimum age of 18 or more; the list of words and
labels that refuse; "U19" and below read as youth) is an engineering default; team, division,
season and competition names are shown as staff and captains entered them; the directory lists
what an organization has made public to anyone who knows its slug.

**Known limits of the wording check** (it is a refusal on top of the structured rule, never the
permission): two-digit birth years ("B12", "'15s") and words in other languages are not
recognised; a four-digit year is read as a birth year only when it is 1 to 18 years before the
season (or the current year, for a competition name) and is not one of the season's own years;
an adult competition whose name contains a listed word ("Old Boys") has to be renamed or stay
private.

**Pending decision** (DEC-100): what is public and whether youth competitions differ; live
tournament views. The fixture venue shown publicly is the copied venue (`fixtures.venue`), which
follows the scheduling event through the outbox, so a field change appears after the next
dispatch.

## Session incidents: a coach reports an injury (staff S 4d, migration 0472) — verified 2026-11-21

- An incident may name a program session (`offeringId` + `sessionId`): `incidents` gains
  `offering_session_id` and `facility_id` (composite references to `offering_sessions` and
  `facilities`; a check keeps a session incident an injury or an operational incident, with its
  facility and no fixture). The session's facility, and whether the reporter holds an accepted
  coach assignment for it, come from the workforce port `AssignmentCheckPort.sessionCoverage`
  (read outside the transaction). Coaches report injuries and operational incidents of their own
  session (`competition.report_incident` now lists `coach`); officials keep the fixture rule.
- Every injury raises a `competition.injury_incident` operational exception (Today group
  `incident`; the program managers' queue for a session, league management otherwise) titled with
  the safe summary; the narrative is never copied (SPK-DISC-004).
- `competition.incident_reported` carries `sessionId` and `facilityId` (optional for older events);
  communications composes the guardians' `injury_report` notice from it.
  `__tests__/session-incidents.spec.ts`.

## Phoning the family after an injury (SPK-DISC-001, SPK-COMMS-004, §4.14; migration 0486) — verified

A message in an app is not proof that a family knows. Every injury of a child raises a second item,
`competition.incident_family_contact`, for the front desk ("Phone the family"), next to the manager's
review. An adult's injury raises only the review: there is no family of theirs on file to phone.

- `POST /v1/incidents/{id}/family-contact` records one call: who was phoned and whether they
  answered (`incident_family_contacts`, append-only). Only an answered call closes the item. The
  reporter of the injury may record it, and the desk.
- `GET /v1/injury-notices[/{id}]` is the desk's limited view: who, when, how serious, the safe
  summary and the calls; never the narrative or evidence. The list holds children's injuries of 7
  days (at most 31).
- `GET /v1/incidents/{id}/family-notice` is communications': how far the message got, by channel.
- No audit record, event or operational item carries the name that was phoned.
  `__tests__/injury-family-contact.spec.ts`.

## Lineups and game logs (migration 0475, staff redesign Phase 8 "Coach · Lineup", "Live game day") — verified

- **Tables:** `fixture_lineups` (one per fixture side; formation such as `2-3-1`; shared facts
  with the shared revision, so a later save reads "changed since shared"), `fixture_lineup_slots`
  (slot 1 is the goalkeeper; a player holds one place: `fixture_lineup_slots_one_place`),
  `fixture_game_logs` (one per side: the side's score, a timeline of goal / opponent_goal /
  substitution / half_time with identifiers only, a revision for corrections) and
  `fixture_player_minutes` (minutes 0 to 150 per player of the game log's side). Triggers keep the
  side one of the fixture's sides and the minutes on the game log's side.
- **Endpoints** (`packages/contracts/src/api/competition-lineups.ts`, `LineupsService`):
  `GET /v1/fixtures/{id}/lineup?teamEntryId=` (the team sheet: players at kickoff with their own
  availability answer and minutes in the side's earlier game logs, the team average, the lineup,
  the game log, the official result once published and the viewer's `availableActions`);
  `POST /v1/fixtures/{id}/lineup` (save, `expectedRevision` once saved; places within the
  formation, players on the roster at kickoff); `POST /v1/fixtures/{id}/lineup/share` (records
  the share, enqueues `competition.lineup_shared`); `POST /v1/fixtures/{id}/game-log` (after
  kickoff, while the fixture is scheduled or played); `GET /v1/fixtures/{id}/game-logs` (the sides'
  scores for the official's match check).
- **Authority:** the side's captain (a youth team's coach holds the captain role) or league staff
  (`competition.read_team_sheet`, `manage_lineup`, `record_game_log`); `competition.read_game_logs`
  also for an official with an accepted assignment (ASSIGNMENT_CHECK_PORT through
  `FixtureAttendanceService.sidesFor`). Anyone else: protected NOT_FOUND.
- The game log is never the result (SPK-RESULT-001/002): no result revision is written; the
  official's report is checked against it on the referee's screen, and publication stays with the
  league.
- **Pending decision 8 (messaging):** nothing delivers `competition.lineup_shared` to families
  yet; the share is recorded. **Verified:** `__tests__/lineups.spec.ts`.

## Game answers behind capability switches (proposed amendments PA-14 and PA-15) — 2026-12-12

Two rules the game-day redesign draws (parent app M 1b, M 1i; staff coach week and lineup). Both
are **Proposed** and off by default (core migration `0022_core_game_answer_capabilities.sql` adds
the two capability ids; ADR-002). No table of this module changed.

- **`tentative_rsvp`** (SPK-CAP-003 "Tentative, if enabled"; **Pending decision** DEC-064).
  `POST /v1/fixtures/{id}/availability` calls `CapabilityService.require` only for a _new_
  tentative answer: off, it is refused with ACCESS_DENIED and `details.code: CAPABILITY_DISABLED`,
  and nothing is recorded. An answer that is already tentative may be saved again and changed to
  either other answer, and every read keeps counting and showing it. Who may answer is unchanged
  (DEC-090). An organization that relied on "maybe" before migration 0022 turns the switch on to
  keep offering it.
- **`enough_to_play`** (new SPK-CAP-006; **Pending decision** DEC-112). `FixtureDetail.playersNeeded`
  (`GET /v1/fixtures/{id}`, `GET /v1/me/fixtures`) and `TeamSheet.playersNeeded`
  (`GET /v1/fixtures/{id}/lineup`) carry the season rule set's `forfeit.minimumPlayersToStart`
  while the switch is on, and null while it is off (`FixturesService.playersNeeded`). Advice only:
  no command reads it, readiness and forfeits are untouched. The number is edited where rule sets
  are (a new immutable version by the league manager); no number is stored per fixture, which is
  an open value of DEC-112.

**Verified:** `__tests__/game-answers.spec.ts` (4 tests). The existing suites that record a
tentative answer (`fixtures.spec.ts`, `team-workspace.spec.ts`, the journey
`spk-cap-001-availability-request.spec.ts`) turn the switch on first.
