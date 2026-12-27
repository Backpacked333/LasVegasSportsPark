import { Inject, Injectable, Logger } from '@nestjs/common';
import {
  decodeCursor,
  DIVISION_SPECIFICATIONS_LIMIT,
  DomainError,
  errors,
  newId,
  systemPrincipal,
  z,
  type CreateFixtureSpecificationInput,
  type DraftChangeInput,
  type FairnessPreference,
  type FixtureSpecification,
  type GenerateFixturesInput,
  type ListSolverRunsQuery,
  type Page,
  type Principal,
  type SolverOutcome,
  type SolverRun,
  type UpdateFixtureSpecificationInput,
} from '@sportspark/contracts';
import { json, type Db } from '@sportspark/db';
import { sql } from 'kysely';
import {
  AuditWriter,
  AuthorizationService,
  CLOCK,
  DATABASE,
  FacilityDirectory,
  OperationsService,
  Outbox,
  UnitOfWork,
  assertExpectedRevision,
  executorFor,
  snapshotActor,
  type Clock,
  type Trx,
  afterKeyset,
  KeysetInstant,
} from '../../../kernel';
import {
  ResourcesService,
  ScheduleDraftsService,
  SchedulePlanningService,
  SpaceOccupancyService,
  resolveLocal,
} from '../../scheduling';
import { MatchActions } from '../competition-matches.actions';
import { MatchEvents } from '../competition-matches.events';
import { solverDraftName, unscheduledFixtureDeadline } from '../competition-matches.policy';
import {
  proposalEntryIds,
  specificationColumns,
  toFixtureSpecification,
  toSolverRun,
  type SpecificationRow,
} from '../competition-matches.shared';
import { CompetitionEvents } from '../competition.events';
import { loadRuleSetRow, loadSeasonRow, teamNamesOf, type Reader } from '../competition.queries';
import {
  criteriaOf,
  fixtureTitle,
  organizationOf,
  ruleSetContentOf,
  type SeasonRow,
} from '../competition.shared';
import {
  addDays,
  generateFixtures,
  type PlannedElsewhere,
  type ProposedGame,
} from '../matches/fixture-generator';
import { nextCursorOf } from './discipline.service';
import { FixturesService } from './fixtures.service';

const RunCursor = z.object({ at: KeysetInstant, id: z.uuid() });

/** Draft states in which a generated proposal still waits in scheduling (CMP-12). */
const OPEN_DRAFT_STATUSES = new Set(['editing', 'validated', 'publishing', 'failed']);

/** Taken times by conflict unit (epoch milliseconds, turnover included). */
type Occupied = Record<string, Array<[number, number]>>;

/** The step a generation reached, so a failure after the solver ran is recorded with it. */
type GenerationStep = 'solve' | 'create_draft' | 'record_run';

interface GenerationProgress {
  /** Set once the solver ran inside the current attempt (the run id it would commit). */
  solved: { runId: string; outcome: SolverOutcome } | null;
  step: GenerationStep;
}

/** The live games a division already has when a new run starts (`earlierGeneration`). */
interface EarlierGeneration {
  /** Games of earlier runs that never had a time. */
  fixtureIds: string[];
  /** Live games a new run must not touch: published, played, or added by hand. */
  keptCount: number;
  replaceable: boolean;
  openDrafts: Array<{ id: string; revision: number }>;
}

/**
 * Fixture generation (SPK-FIX-001..005, SPK-AT-010/011). A specification names the division's
 * teams (its approved entries), games per team, opponent frequency, dates, blackouts, byes,
 * minimum rest, allowed start times, required resources, playoff structure and fairness
 * preferences with hard/soft flags. A run records the input snapshot, rule-set version, search
 * settings and an honest outcome (SPK-FIX-004); the fixtures it creates are the season's
 * obligations, and the scheduled games become a scheduling draft through the scheduling module's
 * draft API (SPK-FIX-005) — publication is the scheduler's normal command, never done here.
 * Start times the calendar already holds (rentals, other divisions, closures) are never proposed,
 * and neither are those the open schedule draft of another division wants (named in the run). The
 * rest between a team's games is the larger of the plan's and the schedule's own (SPK-SCHED-004).
 * Until a game of the division was published, a new run may replace the generated ones
 * (`replaceUnpublished`): their open draft is discarded and they are canceled with the new run.
 * The fixtures, the run, the draft and the operation's outcome commit in one transaction (the
 * scheduling command joins it), so an interrupted generation leaves nothing half done
 * (R4-REPLAY-IDEMPOTENCY-01, §4.12).
 */
@Injectable()
export class FixtureGenerationService {
  private readonly logger = new Logger(FixtureGenerationService.name);

  constructor(
    @Inject(DATABASE) private readonly db: Db,
    @Inject(CLOCK) private readonly clock: Clock,
    private readonly uow: UnitOfWork,
    private readonly authorization: AuthorizationService,
    private readonly audit: AuditWriter,
    private readonly outbox: Outbox,
    private readonly operations: OperationsService,
    private readonly resources: ResourcesService,
    private readonly drafts: ScheduleDraftsService,
    private readonly facilities: FacilityDirectory,
    private readonly occupancy: SpaceOccupancyService,
    private readonly planning: SchedulePlanningService,
    private readonly fixtures: FixturesService,
  ) {}

  /** Solver runs with the proposed games' team names (CMP-01: one join per page). */
  private async runViews(
    db: Reader,
    organizationId: string,
    rows: Parameters<typeof toSolverRun>[0][],
  ): Promise<SolverRun[]> {
    const names = await teamNamesOf(db, organizationId, rows.flatMap(proposalEntryIds));
    return rows.map((row) => toSolverRun(row, names));
  }

  /** `GET /v1/divisions/{id}/fixture-specifications` (CMP-05): bounded, newest first. */
  async listForDivision(
    principal: Principal,
    divisionId: string,
  ): Promise<{ items: FixtureSpecification[] }> {
    const organizationId = organizationOf(principal);
    const db = executorFor(this.db);
    const division = await db
      .selectFrom('divisions')
      .select(['id', 'facility_id'])
      .where('organization_id', '=', organizationId)
      .where('id', '=', divisionId)
      .executeTakeFirst();
    if (!division) throw errors.notFound('division', divisionId);
    // The single read's action, at the division's facility (a facility-scoped manager sees theirs).
    await this.authorization.require(principal, MatchActions.manageFixtureSpecifications, {
      type: 'fixture_specification',
      organizationId,
      facilityId: division.facility_id,
    });
    const rows = (await db
      .selectFrom('fixture_specifications')
      .select([
        ...specificationColumns,
        sql<string>`fixture_specifications.starts_on::text`.as('starts_on'),
        sql<string>`fixture_specifications.ends_on::text`.as('ends_on'),
      ])
      .where('fixture_specifications.organization_id', '=', organizationId)
      .where('fixture_specifications.division_id', '=', divisionId)
      .orderBy('fixture_specifications.created_at', 'desc')
      .orderBy('fixture_specifications.id', 'desc')
      .limit(DIVISION_SPECIFICATIONS_LIMIT)
      .execute()) as SpecificationRow[];
    const teamEntryIds = await this.entryIds(db, organizationId, divisionId);
    return { items: rows.map((row) => toFixtureSpecification(row, teamEntryIds)) };
  }

  /** `GET /v1/fixture-specifications/{id}/solver-runs` (CMP-05): newest first, keyset cursor. */
  async listRuns(
    principal: Principal,
    specificationId: string,
    query: ListSolverRunsQuery,
  ): Promise<Page<SolverRun>> {
    const organizationId = organizationOf(principal);
    const db = executorFor(this.db);
    const spec = await this.loadSpecification(db, organizationId, specificationId);
    if (!spec) throw errors.notFound('fixture_specification', specificationId);
    await this.authorization.require(principal, MatchActions.manageFixtureSpecifications, {
      type: 'solver_run',
      organizationId,
      facilityId: spec.facility_id,
    });
    const cursor = decodeCursor(query.cursor, RunCursor);
    if (query.cursor && !cursor) throw errors.validation('The cursor is not valid.');
    let q = db
      .selectFrom('solver_runs')
      .selectAll()
      .where('organization_id', '=', organizationId)
      .where('specification_id', '=', specificationId);
    if (cursor) {
      q = q.where(afterKeyset('created_at', 'id', cursor.at, cursor.id));
    }
    const rows = await q
      .orderBy('created_at', 'desc')
      .orderBy('id', 'desc')
      .limit(query.limit + 1)
      .execute();
    const page = rows.slice(0, query.limit);
    return {
      items: await this.runViews(db, organizationId, page),
      nextCursor: await nextCursorOf(db, 'solver_runs', rows, page, query.limit),
    };
  }

  /**
   * `PATCH /v1/fixture-specifications/{id}` (CMP-12, SPK-FIX-001): the creation fields, changed
   * from the revision the caller saw, while no generation run of the specification waits in an
   * open scheduling draft (INVALID_TRANSITION SPECIFICATION_IN_USE): a draft already proposes
   * fixtures from the current content, so the scheduler publishes or discards it first.
   */
  async updateSpecification(
    principal: Principal,
    specificationId: string,
    input: UpdateFixtureSpecificationInput,
    correlationId: string | null,
  ): Promise<FixtureSpecification> {
    const organizationId = organizationOf(principal);
    const current = await this.loadSpecification(this.db, organizationId, specificationId);
    if (!current) throw errors.notFound('fixture_specification', specificationId);
    const facilityId = input.facilityId ?? current.facility_id;
    await this.authorization.require(principal, MatchActions.manageFixtureSpecifications, {
      type: 'fixture_specification',
      id: specificationId,
      organizationId,
      facilityId: current.facility_id,
    });
    if (facilityId !== current.facility_id) {
      await this.authorization.require(principal, MatchActions.manageFixtureSpecifications, {
        type: 'fixture_specification',
        organizationId,
        facilityId,
      });
    }
    const requiredResourceIds = input.requiredResourceIds ?? current.required_resource_ids;
    if (input.requiredResourceIds || input.facilityId) {
      // Resources are validated through the scheduling module (outside the transaction, §4.11).
      const resources = await this.resources.listResources(principal, facilityId);
      const unknown = requiredResourceIds.filter((id) => !resources.some((r) => r.id === id));
      if (unknown.length > 0) {
        throw errors.validation('Required resources must belong to the facility.', {
          unknownResourceIds: unknown,
        });
      }
    }
    const drafts = await this.db
      .selectFrom('solver_runs')
      .select('schedule_draft_id')
      .where('organization_id', '=', organizationId)
      .where('specification_id', '=', specificationId)
      .where('schedule_draft_id', 'is not', null)
      .execute();
    const reader = systemPrincipal(organizationId, 'competition.specification_in_use');
    for (const { schedule_draft_id: draftId } of drafts) {
      if (!draftId) continue;
      const draft = await this.drafts.get(reader, draftId);
      if (OPEN_DRAFT_STATUSES.has(draft.status)) {
        throw new DomainError(
          'INVALID_TRANSITION',
          'A schedule draft generated from this specification is still open; publish or discard it first.',
          {
            details: {
              code: 'SPECIFICATION_IN_USE',
              scheduleDraftId: draftId,
              draftStatus: draft.status,
            },
          },
        );
      }
    }
    return this.uow.run(async ({ trx }) => {
      const row = await this.loadSpecification(trx, organizationId, specificationId, {
        forUpdate: true,
      });
      if (!row) throw errors.notFound('fixture_specification', specificationId);
      assertExpectedRevision(input.expectedRevision, row.revision);
      const season = await loadSeasonRow(trx, organizationId, row.season_id);
      if (!season) throw errors.notFound('season', row.season_id);
      const teamEntryIds = await this.entryIds(trx, organizationId, row.division_id);
      const next = {
        name: input.name ?? row.name,
        gamesPerTeam: input.gamesPerTeam ?? row.games_per_team,
        opponentFrequency: input.opponentFrequency ?? row.opponent_frequency,
        startsOn: input.startsOn ?? row.starts_on,
        endsOn: input.endsOn ?? row.ends_on,
        fairnessPreferences:
          input.fairnessPreferences ?? (row.fairness_preferences as FairnessPreference[]),
      };
      if (next.startsOn > next.endsOn) {
        throw errors.validation('startsOn must not be after endsOn.');
      }
      assertSpecificationConsistent(next, season, teamEntryIds, { requireTeams: false });
      const updated = await trx
        .updateTable('fixture_specifications')
        .set({
          name: next.name,
          facility_id: facilityId,
          games_per_team: next.gamesPerTeam,
          opponent_frequency: next.opponentFrequency,
          starts_on: next.startsOn,
          ends_on: next.endsOn,
          blackouts: input.blackouts ? json(input.blackouts) : undefined,
          byes_allowed: input.byesAllowed,
          minimum_rest_minutes: input.minimumRestMinutes,
          allowed_start_times: input.allowedStartTimes ? json(input.allowedStartTimes) : undefined,
          match_duration_minutes: input.matchDurationMinutes,
          required_resource_ids: input.requiredResourceIds,
          playoff_structure:
            input.playoffStructure === undefined
              ? undefined
              : input.playoffStructure === null
                ? null
                : json(input.playoffStructure),
          fairness_preferences: input.fairnessPreferences
            ? json(input.fairnessPreferences)
            : undefined,
          max_games_per_team_per_day: input.maxGamesPerTeamPerDay,
          officials_per_game: input.officialsPerGame,
          revision: row.revision + 1,
        })
        .where('organization_id', '=', organizationId)
        .where('id', '=', specificationId)
        .where('revision', '=', row.revision)
        .executeTakeFirst();
      if (Number(updated.numUpdatedRows) === 0) {
        throw errors.staleRevision(input.expectedRevision, row.revision);
      }
      const { expectedRevision: _expected, reason, policyReferences: _refs, ...changes } = input;
      await this.audit.record(trx, {
        organizationId,
        actor: principal,
        action: MatchActions.manageFixtureSpecifications.id,
        targetType: 'fixture_specification',
        targetId: specificationId,
        beforeRevision: row.revision,
        afterRevision: row.revision + 1,
        reason: reason ?? null,
        correlationId,
        details: { operation: 'update', changedFields: Object.keys(changes).sort() },
      });
      const saved = await this.loadSpecification(trx, organizationId, specificationId);
      if (!saved) throw errors.notFound('fixture_specification', specificationId);
      return toFixtureSpecification(saved, teamEntryIds);
    });
  }

  async createSpecification(
    principal: Principal,
    divisionId: string,
    input: CreateFixtureSpecificationInput,
    correlationId: string | null,
  ): Promise<FixtureSpecification> {
    const organizationId = organizationOf(principal);
    await this.authorization.require(principal, MatchActions.manageFixtureSpecifications, {
      type: 'fixture_specification',
      organizationId,
      facilityId: input.facilityId,
    });
    // Resources are validated through the scheduling module (outside the transaction, §4.11).
    const resources = await this.resources.listResources(principal, input.facilityId);
    const unknown = input.requiredResourceIds.filter((id) => !resources.some((r) => r.id === id));
    if (unknown.length > 0) {
      throw errors.validation('Required resources must belong to the facility.', {
        unknownResourceIds: unknown,
      });
    }
    return this.uow.run(async ({ trx }) => {
      const division = await trx
        .selectFrom('divisions')
        .selectAll()
        .where('organization_id', '=', organizationId)
        .where('id', '=', divisionId)
        .executeTakeFirst();
      if (!division) throw errors.notFound('division', divisionId);
      const season = await loadSeasonRow(trx, organizationId, division.season_id);
      if (!season) throw errors.notFound('season', division.season_id);
      const ruleSet = await loadRuleSetRow(trx, organizationId, season.rule_set_id);
      if (!ruleSet) throw errors.notFound('rule_set', season.rule_set_id);
      const rules = ruleSetContentOf(ruleSet);
      const teamEntryIds = await this.entryIds(trx, organizationId, divisionId);
      assertSpecificationConsistent(
        {
          gamesPerTeam: input.gamesPerTeam,
          opponentFrequency: input.opponentFrequency,
          startsOn: input.startsOn,
          endsOn: input.endsOn,
          fairnessPreferences: input.fairnessPreferences,
        },
        season,
        teamEntryIds,
        { requireTeams: false },
      );
      const id = newId();
      await trx
        .insertInto('fixture_specifications')
        .values({
          id,
          organization_id: organizationId,
          season_id: division.season_id,
          division_id: divisionId,
          facility_id: input.facilityId,
          name: input.name,
          games_per_team: input.gamesPerTeam,
          opponent_frequency: input.opponentFrequency,
          starts_on: input.startsOn,
          ends_on: input.endsOn,
          blackouts: json(input.blackouts),
          byes_allowed: input.byesAllowed,
          minimum_rest_minutes: input.minimumRestMinutes,
          allowed_start_times: json(input.allowedStartTimes),
          match_duration_minutes: input.matchDurationMinutes ?? rules.matchLengthMinutes,
          required_resource_ids: input.requiredResourceIds,
          playoff_structure: input.playoffStructure ? json(input.playoffStructure) : null,
          fairness_preferences: json(input.fairnessPreferences),
          max_games_per_team_per_day: input.maxGamesPerTeamPerDay ?? null,
          officials_per_game: input.officialsPerGame ?? null,
          created_by: json(snapshotActor(principal)),
        })
        .execute();
      const row = await this.loadSpecification(trx, organizationId, id);
      if (!row) throw errors.notFound('fixture_specification', id);
      await this.audit.record(trx, {
        organizationId,
        actor: principal,
        action: MatchActions.manageFixtureSpecifications.id,
        targetType: 'fixture_specification',
        targetId: id,
        afterRevision: 1,
        reason: input.reason ?? null,
        correlationId,
        details: {
          divisionId,
          gamesPerTeam: input.gamesPerTeam,
          opponentFrequency: input.opponentFrequency,
          hardPreferences: input.fairnessPreferences.filter((p) => p.hard).map((p) => p.kind),
        },
      });
      await this.outbox.enqueue(trx, MatchEvents.fixtureSpecificationCreated, {
        organizationId,
        aggregateType: 'fixture_specification',
        aggregateId: id,
        payload: { specificationId: id, seasonId: division.season_id, divisionId },
        correlationId,
      });
      return toFixtureSpecification(row, teamEntryIds);
    });
  }

  async getSpecification(principal: Principal, id: string): Promise<FixtureSpecification> {
    const organizationId = organizationOf(principal);
    const row = await this.loadSpecification(this.db, organizationId, id);
    if (!row) throw errors.notFound('fixture_specification', id);
    await this.authorization.require(principal, MatchActions.manageFixtureSpecifications, {
      type: 'fixture_specification',
      id,
      organizationId,
      facilityId: row.facility_id,
    });
    return toFixtureSpecification(
      row,
      await this.entryIds(this.db, organizationId, row.division_id),
    );
  }

  /** `POST /v1/fixture-specifications/{id}/generate` */
  async generate(
    principal: Principal,
    specificationId: string,
    input: GenerateFixturesInput,
    correlationId: string | null,
  ): Promise<SolverRun> {
    const organizationId = organizationOf(principal);
    // The resources' setup and cleanup turnover comes from the scheduling module, read before the
    // transaction (§4.11): the generator never places two games on one resource at overlapping
    // occupied times, the same rule publication applies (SPK-FIX-004, SPK-FIX-005).
    const requested = await this.loadSpecification(this.db, organizationId, specificationId);
    if (!requested) throw errors.notFound('fixture_specification', specificationId);
    await this.authorization.require(principal, MatchActions.generateFixtures, {
      type: 'fixture_specification',
      id: specificationId,
      organizationId,
      facilityId: requested.facility_id,
    });
    const resourceBuffers: Record<string, { setupMinutes: number; cleanupMinutes: number }> = {};
    // SPK-SCHED-002: the conflict units each resource occupies, so a pitch and its halves are
    // never proposed at overlapping times (publication would refuse them).
    const resourceConflictUnits: Record<string, string[]> = {};
    for (const resource of await this.resources.listResources(principal, requested.facility_id)) {
      resourceBuffers[resource.id] = {
        setupMinutes: resource.defaultSetupMinutes,
        cleanupMinutes: resource.defaultCleanupMinutes,
      };
      resourceConflictUnits[resource.id] = [...resource.conflictUnitIds];
    }
    const { alreadyOccupied, plannedElsewhere } = await this.calendarOf(principal, requested);
    // SPK-SCHED-004: publication refuses two games of a team closer than the schedule's own least
    // rest, so a plan that asks for less is generated with the schedule's.
    const { teamRestMinutes } = await this.planning.limits(principal, requested.facility_id);
    // R4-REPLAY-IDEMPOTENCY-01 (§4.12, §4.7 invariant 12, SPK-FIX-005): the fixtures, the solver
    // run, the scheduling draft that holds the proposed times and the operation's outcome commit
    // in ONE transaction (the scheduling command joins it; `UnitOfWork.run` is reentrant). An
    // interruption or a failure anywhere before that commit leaves nothing behind: no fixture
    // without its draft, no draft its run does not name, no operation left `running`, and a rerun
    // is not refused for fixtures a half-finished run left in the division.
    const progress: GenerationProgress = { solved: null, step: 'solve' };
    try {
      return await this.uow.run(async ({ trx }): Promise<SolverRun> => {
        // A serialization retry starts again from the specification.
        progress.solved = null;
        progress.step = 'solve';
        const spec = await this.loadSpecification(trx, organizationId, specificationId, {
          forUpdate: true,
        });
        if (!spec) throw errors.notFound('fixture_specification', specificationId);
        await this.authorization.require(principal, MatchActions.generateFixtures, {
          type: 'fixture_specification',
          id: specificationId,
          organizationId,
          facilityId: spec.facility_id,
        });
        const season = await loadSeasonRow(trx, organizationId, spec.season_id);
        if (!season) throw errors.notFound('season', spec.season_id);
        const ruleSet = await loadRuleSetRow(trx, organizationId, season.rule_set_id);
        if (!ruleSet) throw errors.notFound('rule_set', season.rule_set_id);
        let divisionQuery = trx
          .selectFrom('divisions')
          .selectAll()
          .where('organization_id', '=', organizationId)
          .where('id', '=', spec.division_id);
        // SPK-FIX-002 / §4.7: the "division already has fixtures" check below and the fixture
        // inserts must not interleave with a run of another specification of the same division, so
        // a real run holds the division row. FOR NO KEY UPDATE still lets other writers reference it.
        if (!input.dryRun) divisionQuery = divisionQuery.forNoKeyUpdate();
        const division = await divisionQuery.executeTakeFirstOrThrow();
        // CMP-11 (§4.2): the facility's IANA time zone through the kernel's directory (IF-03).
        const facility = (
          await this.facilities.describe(organizationId, [spec.facility_id], trx)
        ).get(spec.facility_id);
        if (!facility) throw errors.notFound('facility', spec.facility_id);
        const entries = await trx
          .selectFrom('team_entries')
          .innerJoin('teams', (join) =>
            join
              .onRef('teams.organization_id', '=', 'team_entries.organization_id')
              .onRef('teams.id', '=', 'team_entries.team_id'),
          )
          .select(['team_entries.id', 'teams.name'])
          .where('team_entries.organization_id', '=', organizationId)
          .where('team_entries.division_id', '=', spec.division_id)
          .where('team_entries.status', '=', 'approved')
          .orderBy('team_entries.id')
          .execute();
        const teamEntryIds = entries.map((e) => e.id);
        const names = new Map(entries.map((e) => [e.id, e.name]));
        // A specification error is a 422 before any run: never reported as "infeasible" (SPK-FIX-004).
        assertSpecificationConsistent(
          {
            gamesPerTeam: spec.games_per_team,
            opponentFrequency: spec.opponent_frequency,
            startsOn: spec.starts_on,
            endsOn: spec.ends_on,
            fairnessPreferences: spec.fairness_preferences as FairnessPreference[],
          },
          season,
          teamEntryIds,
          { requireTeams: true },
        );
        let earlier: EarlierGeneration | null = null;
        if (!input.dryRun) {
          earlier = await this.earlierGeneration(trx, organizationId, spec.division_id);
          if (earlier && !(input.replaceUnpublished && earlier.replaceable)) {
            throw errors.resourceConflict(
              earlier.replaceable
                ? `The division already has ${earlier.fixtureIds.length} generated fixtures that were never published. Replace them, or cancel them first.`
                : 'The division already has games that were published, played or added by hand, so a new schedule cannot replace them. Cancel those games first, or run a check only.',
              {
                code: 'DIVISION_HAS_FIXTURES',
                divisionId: spec.division_id,
                replaceable: earlier.replaceable,
                unpublishedCount: earlier.fixtureIds.length,
                scheduledCount: earlier.keptCount,
              },
            );
          }
        }
        const snapshot = toFixtureSpecification(spec, teamEntryIds);
        const teamRest = {
          specified: spec.minimum_rest_minutes,
          required: teamRestMinutes,
          applied: Math.max(spec.minimum_rest_minutes, teamRestMinutes),
        };
        const startedAt = this.clock.now();
        const result = generateFixtures(
          {
            teamEntryIds,
            gamesPerTeam: spec.games_per_team,
            opponentFrequency: spec.opponent_frequency,
            startsOn: spec.starts_on,
            endsOn: spec.ends_on,
            blackouts: snapshot.blackouts,
            byesAllowed: spec.byes_allowed,
            minimumRestMinutes: teamRest.applied,
            allowedStartTimes: snapshot.allowedStartTimes,
            matchDurationMinutes: spec.match_duration_minutes,
            resourceIds: spec.required_resource_ids,
            resourceBuffers,
            resourceConflictUnits,
            alreadyOccupied,
            plannedElsewhere,
            fairnessPreferences: snapshot.fairnessPreferences,
            playoffStructure: snapshot.playoffStructure,
            maxGamesPerTeamPerDay: spec.max_games_per_team_per_day ?? null,
            officialsPerGame: spec.officials_per_game ?? null,
            resolveInstant: (date, time) =>
              resolveLocal(date, time, facility.timezone)?.instant ?? null,
            obligationDeadline: unscheduledFixtureDeadline(
              this.clock.now(),
              resolveLocal(addDays(season.ends_on, 1), '00:00', facility.timezone)?.instant ?? null,
            ).toISOString(),
          },
          input.searchSettings,
          () => this.clock.now().getTime(),
        );
        const explanation = { ...result.explanation, teamRest };
        const finishedAt = this.clock.now();
        const runId = newId();
        progress.solved = { runId, outcome: result.outcome };
        const operationId = await this.operations.create(trx, {
          organizationId,
          kind: 'competition.generate_fixtures',
          requestedBy: principal,
          correlationId,
          input: { specificationId, dryRun: input.dryRun, searchSettings: input.searchSettings },
          status: 'running',
        });
        const games: ProposedGame[] = result.proposal?.games ?? [];
        const fixtureIds: string[] = [];
        // A proposal that breaks a hard constraint is an explanation only: it never becomes
        // fixtures or a scheduling draft (SPK-FIX-003 hard constraints are visibly distinct,
        // SPK-FIX-004 "no feasible proposal found"). A partial proposal that respects every hard
        // constraint is materialized, its unscheduled games kept as remaining obligations
        // (SPK-FIX-002).
        const materialize =
          !input.dryRun &&
          result.outcome !== 'proven_infeasible' &&
          result.explanation.hardViolations.length === 0 &&
          games.length > 0;
        // SPK-FIX-002: one live set of games per division. The earlier, never-published set goes
        // only when a new one takes its place, in this same transaction.
        const replacedFixtureIds = materialize ? (earlier?.fixtureIds ?? []) : [];
        if (earlier && replacedFixtureIds.length > 0) {
          await this.withdrawEarlier(principal, trx, earlier, runId, correlationId, operationId);
        }
        if (materialize) {
          for (const game of games) {
            const fixtureId = newId();
            game.fixtureId = fixtureId;
            fixtureIds.push(fixtureId);
            await trx
              .insertInto('fixtures')
              .values({
                id: fixtureId,
                organization_id: organizationId,
                season_id: spec.season_id,
                division_id: spec.division_id,
                round: game.round,
                home_entry_id: game.homeEntryId,
                away_entry_id: game.awayEntryId,
                scheduling_event_id: null,
                scheduled_start: null,
                scheduled_end: null,
                notes: null,
                created_by: json(snapshotActor(principal)),
              })
              .execute();
            await this.outbox.enqueue(trx, CompetitionEvents.fixtureCreated, {
              organizationId,
              aggregateType: 'fixture',
              aggregateId: fixtureId,
              payload: {
                fixtureId,
                seasonId: spec.season_id,
                divisionId: spec.division_id,
                homeEntryId: game.homeEntryId,
                awayEntryId: game.awayEntryId,
                operationId,
              },
              correlationId,
              operationId,
            });
          }
        }
        const format = criteriaOf(division).format;
        const draftChanges: DraftChangeInput[] = materialize
          ? games
              .filter(
                (g) => g.awayEntryId !== null && g.scheduledStart && g.scheduledEnd && g.resourceId,
              )
              .map((g) => ({
                kind: 'create' as const,
                proposed: {
                  kind: 'game' as const,
                  // R2-TENANCY-INPUT-02: bounded to scheduling's title limit.
                  title: fixtureTitle(
                    names.get(g.homeEntryId) ?? 'Home',
                    names.get(g.awayEntryId as string) ?? 'Away',
                  ),
                  format,
                  scheduledStart: g.scheduledStart as string,
                  scheduledEnd: g.scheduledEnd as string,
                  sourceType: 'fixture',
                  sourceId: g.fixtureId as string,
                  commitments: [
                    { partyType: 'team' as const, partyId: g.homeEntryId, role: 'home_team' },
                    {
                      partyType: 'team' as const,
                      partyId: g.awayEntryId as string,
                      role: 'away_team',
                    },
                  ],
                },
                resourceIds: [g.resourceId as string],
              }))
          : [];
        // The proposal becomes a scheduling draft, never a publication (SPK-FIX-005), inside this
        // transaction: publication stays the scheduler's own command.
        let scheduleDraftId: string | null = null;
        if (draftChanges.length > 0) {
          progress.step = 'create_draft';
          const earlierRuns = await trx
            .selectFrom('solver_runs')
            .select((eb) => eb.fn.countAll<number>().as('n'))
            .where('organization_id', '=', organizationId)
            .where('specification_id', '=', specificationId)
            .executeTakeFirstOrThrow();
          const draft = await this.drafts.create(
            principal,
            {
              facilityId: spec.facility_id,
              name: input.draftName ?? solverDraftName(spec.name, Number(earlierRuns.n) + 1),
              changes: draftChanges,
              reason: `fixture generation run ${runId}`,
            },
            correlationId ?? undefined,
          );
          scheduleDraftId = draft.id;
        }
        progress.step = 'record_run';
        const run = await trx
          .insertInto('solver_runs')
          .values({
            id: runId,
            organization_id: organizationId,
            specification_id: specificationId,
            specification_snapshot: json(snapshot),
            rule_set_id: ruleSet.id,
            search_settings: json(input.searchSettings),
            outcome: result.outcome,
            proposal: result.proposal ? json({ games }) : null,
            completeness_report: json(result.completeness),
            explanation: json(explanation),
            dry_run: input.dryRun,
            schedule_draft_id: scheduleDraftId,
            fixture_ids: fixtureIds,
            operation_id: operationId,
            started_at: startedAt,
            finished_at: finishedAt,
            created_by: json(snapshotActor(principal)),
          })
          .returningAll()
          .executeTakeFirstOrThrow();
        await this.audit.record(trx, {
          organizationId,
          actor: principal,
          action: MatchActions.generateFixtures.id,
          targetType: 'solver_run',
          targetId: runId,
          afterRevision: 1,
          reason: input.reason ?? null,
          correlationId,
          operationId,
          details: {
            specificationId,
            outcome: result.outcome,
            dryRun: input.dryRun,
            complete: result.completeness.complete,
            fixtureCount: fixtureIds.length,
            replacedFixtureCount: replacedFixtureIds.length,
            candidatesTried: result.explanation.candidatesTried,
            scheduleDraftId,
          },
        });
        await this.operations.transition(trx, operationId, 'succeeded', {
          result: { solverRunId: runId, outcome: result.outcome, scheduleDraftId, fixtureIds },
        });
        await this.outbox.enqueue(trx, MatchEvents.fixturesGenerated, {
          organizationId,
          aggregateType: 'solver_run',
          aggregateId: runId,
          payload: {
            solverRunId: runId,
            specificationId,
            seasonId: spec.season_id,
            divisionId: spec.division_id,
            outcome: result.outcome,
            fixtureIds,
            scheduleDraftId,
            complete: result.completeness.complete,
            operationId,
          },
          correlationId,
          operationId,
        });
        const [view] = await this.runViews(trx, organizationId, [run]);
        return view as SolverRun;
      });
    } catch (error) {
      if (progress.solved) {
        await this.recordFailedRun(
          principal,
          specificationId,
          input,
          progress.solved,
          progress.step,
          error,
          correlationId,
        );
      }
      throw error;
    }
  }

  /**
   * SPK-FIX-001, SPK-SCHED-002, SPK-SCHED-009: what the calendar already holds on the
   * specification's spaces over its dates, by conflict unit, read before the transaction like the
   * buffers (§4.11). Games of the division itself are left out: a check of a published division
   * asks how it would look afresh. A booking made after this read is caught by the draft's own
   * conflict check, as for any scheduler.
   *
   * SPK-SCHED-005: the open schedule drafts of other divisions hold nothing yet, but whichever of
   * two overlapping drafts is published second is refused, so their games are planned around too,
   * kept apart by division so the run can name them.
   */
  private async calendarOf(
    principal: Principal,
    spec: SpecificationRow,
  ): Promise<{
    alreadyOccupied: Occupied;
    plannedElsewhere: PlannedElsewhere[];
  }> {
    const organizationId = organizationOf(principal);
    const zone = (await this.facilities.describe(organizationId, [spec.facility_id], this.db)).get(
      spec.facility_id,
    )?.timezone;
    if (!zone) throw errors.notFound('facility', spec.facility_id);
    // One day of margin on both sides: turnover before the first and after the last game.
    const start = resolveLocal(addDays(spec.starts_on, -1), '00:00', zone)?.instant;
    const end = resolveLocal(addDays(spec.ends_on, 2), '00:00', zone)?.instant;
    const occupied: Occupied = {};
    if (!start || !end) return { alreadyOccupied: occupied, plannedElsewhere: [] };
    const own = new Set(
      (
        await this.db
          .selectFrom('fixtures')
          .select('id')
          .where('organization_id', '=', organizationId)
          .where('division_id', '=', spec.division_id)
          .execute()
      ).map((row) => row.id),
    );
    const query = {
      facilityId: spec.facility_id,
      resourceIds: spec.required_resource_ids,
      interval: { start: start.toISOString(), end: end.toISOString() },
    };
    const held = await this.occupancy.occupiedIntervals(principal, query);
    for (const interval of held) {
      if (interval.sourceType === 'fixture' && interval.sourceId && own.has(interval.sourceId)) {
        continue;
      }
      (occupied[interval.conflictUnitId] ??= []).push([
        interval.start.getTime(),
        interval.end.getTime(),
      ]);
    }
    return {
      alreadyOccupied: occupied,
      plannedElsewhere: await this.plannedByOtherDivisions(principal, spec.division_id, query),
    };
  }

  /** Games other divisions' open schedule drafts want on the same spaces, one entry per draft. */
  private async plannedByOtherDivisions(
    principal: Principal,
    divisionId: string,
    query: Parameters<SchedulePlanningService['draftedIntervals']>[1],
  ): Promise<PlannedElsewhere[]> {
    const games = (await this.planning.draftedIntervals(principal, query)).filter(
      (d): d is typeof d & { sourceId: string } => d.sourceType === 'fixture' && !!d.sourceId,
    );
    if (games.length === 0) return [];
    const divisions = new Map(
      (
        await this.db
          .selectFrom('fixtures as f')
          .innerJoin('divisions as d', (join) =>
            join
              .onRef('d.organization_id', '=', 'f.organization_id')
              .onRef('d.id', '=', 'f.division_id'),
          )
          .select(['f.id', 'd.id as division_id', 'd.name'])
          .where('f.organization_id', '=', organizationOf(principal))
          .where('f.id', 'in', [...new Set(games.map((g) => g.sourceId))])
          .where('f.status', '<>', 'canceled')
          .where('f.division_id', '<>', divisionId)
          .execute()
      ).map((row) => [row.id, row]),
    );
    const byDraft = new Map<string, PlannedElsewhere & { occupied: Occupied }>();
    for (const game of games) {
      const division = divisions.get(game.sourceId);
      if (!division) continue;
      const key = `${game.draftId}:${division.division_id}`;
      const entry = byDraft.get(key) ?? {
        divisionId: division.division_id,
        divisionName: division.name,
        scheduleDraftId: game.draftId,
        occupied: {} as Occupied,
      };
      (entry.occupied[game.conflictUnitId] ??= []).push([game.start.getTime(), game.end.getTime()]);
      byDraft.set(key, entry);
    }
    return [...byDraft.values()];
  }

  /**
   * The division's live games and whether a new run may replace them (SPK-FIX-002, SPK-FIX-005):
   * only when every one of them came from an earlier run, never had a time and is in no published
   * draft (a publication reaches the fixtures a moment later, §4.12). A game that was published,
   * played or added by hand keeps the whole division as it is. Null without a live game.
   */
  private async earlierGeneration(
    trx: Trx,
    organizationId: string,
    divisionId: string,
  ): Promise<EarlierGeneration | null> {
    const live = await trx
      .selectFrom('fixtures')
      .select(['id', 'status', 'scheduling_event_id', 'first_scheduled_start'])
      .where('organization_id', '=', organizationId)
      .where('division_id', '=', divisionId)
      .where('status', '<>', 'canceled')
      .orderBy('id')
      .execute();
    if (live.length === 0) return null;
    const runs = await trx
      .selectFrom('solver_runs')
      .innerJoin('fixture_specifications', (join) =>
        join
          .onRef('fixture_specifications.organization_id', '=', 'solver_runs.organization_id')
          .onRef('fixture_specifications.id', '=', 'solver_runs.specification_id'),
      )
      .select(['solver_runs.fixture_ids', 'solver_runs.schedule_draft_id'])
      .where('solver_runs.organization_id', '=', organizationId)
      .where('fixture_specifications.division_id', '=', divisionId)
      .where('solver_runs.dry_run', '=', false)
      .execute();
    const liveIds = new Set(live.map((f) => f.id));
    const generated = new Set<string>();
    const openDrafts: EarlierGeneration['openDrafts'] = [];
    const reader = systemPrincipal(organizationId, 'competition.earlier_generation');
    for (const run of runs) {
      if (!run.fixture_ids.some((id) => liveIds.has(id))) continue;
      if (run.schedule_draft_id) {
        const draft = await this.drafts.get(reader, run.schedule_draft_id);
        if (draft.status === 'published') continue;
        if (OPEN_DRAFT_STATUSES.has(draft.status)) {
          openDrafts.push({ id: draft.id, revision: draft.revision });
        }
      }
      for (const id of run.fixture_ids) generated.add(id);
    }
    const replaceable = live.filter(
      (f) =>
        generated.has(f.id) &&
        f.status === 'unscheduled' &&
        f.scheduling_event_id === null &&
        f.first_scheduled_start === null,
    );
    return {
      fixtureIds: replaceable.map((f) => f.id),
      keptCount: live.length - replaceable.length,
      replaceable: replaceable.length === live.length,
      openDrafts,
    };
  }

  /** Discards the earlier run's open drafts and cancels its never-published games (SPK-FIX-002). */
  private async withdrawEarlier(
    principal: Principal,
    trx: Trx,
    earlier: EarlierGeneration,
    runId: string,
    correlationId: string | null,
    operationId: string,
  ): Promise<void> {
    for (const draft of earlier.openDrafts) {
      await this.drafts.discard(
        principal,
        draft.id,
        { expectedRevision: draft.revision, reason: `replaced by fixture generation run ${runId}` },
        correlationId ?? undefined,
      );
    }
    await this.fixtures.cancelNeverScheduled(
      trx,
      principal,
      earlier.fixtureIds,
      'Replaced by a new generated schedule before it was published.',
      correlationId,
      operationId,
    );
  }

  /**
   * R4-REPLAY-IDEMPOTENCY-01 (§4.8, §4.12): a generation that failed after the solver ran rolled
   * back whole (no fixtures, no run, no draft), so a rerun is allowed; its failure stays readable
   * as a `failed` operation, recorded in a transaction of its own after the rollback, as
   * scheduling records a refused publication. When the run did commit (only its acknowledgement
   * was lost) nothing is recorded. A failure to record is logged and never hides the original error.
   */
  private async recordFailedRun(
    principal: Principal,
    specificationId: string,
    input: GenerateFixturesInput,
    solved: { runId: string; outcome: SolverOutcome },
    step: GenerationStep,
    error: unknown,
    correlationId: string | null,
  ): Promise<void> {
    const organizationId = organizationOf(principal);
    try {
      await this.uow.run(async ({ trx }) => {
        const committed = await trx
          .selectFrom('solver_runs')
          .select('id')
          .where('organization_id', '=', organizationId)
          .where('id', '=', solved.runId)
          .executeTakeFirst();
        if (committed) return;
        const operationId = await this.operations.create(trx, {
          organizationId,
          kind: 'competition.generate_fixtures',
          requestedBy: principal,
          correlationId,
          input: { specificationId, dryRun: input.dryRun, searchSettings: input.searchSettings },
          status: 'running',
        });
        await this.operations.transition(trx, operationId, 'failed', {
          error: DomainError.is(error)
            ? { code: error.code, message: error.message, details: error.details }
            : {
                code: 'INTERNAL_ERROR',
                message: `fixture generation failed at ${step}: ${String(error)}`,
              },
        });
        await this.audit.record(trx, {
          organizationId,
          actor: principal,
          action: MatchActions.generateFixtures.id,
          targetType: 'fixture_specification',
          targetId: specificationId,
          reason: input.reason ?? null,
          correlationId,
          operationId,
          details: {
            step,
            outcome: 'failed',
            solverOutcome: solved.outcome,
            dryRun: input.dryRun,
            rolledBack: true,
          },
        });
      });
    } catch (recordError) {
      this.logger.error(
        `could not record the failed generation of specification ${specificationId}: ${String(recordError)}`,
      );
    }
  }

  async getRun(principal: Principal, id: string): Promise<SolverRun> {
    const organizationId = organizationOf(principal);
    const row = await this.db
      .selectFrom('solver_runs')
      .selectAll()
      .where('organization_id', '=', organizationId)
      .where('id', '=', id)
      .executeTakeFirst();
    if (!row) throw errors.notFound('solver_run', id);
    const spec = await this.loadSpecification(this.db, organizationId, row.specification_id);
    await this.authorization.require(principal, MatchActions.manageFixtureSpecifications, {
      type: 'solver_run',
      id,
      organizationId,
      facilityId: spec?.facility_id ?? null,
    });
    const [view] = await this.runViews(this.db, organizationId, [row]);
    return view as SolverRun;
  }

  private async loadSpecification(
    db: Reader,
    organizationId: string,
    id: string,
    options: { forUpdate?: boolean } = {},
  ): Promise<SpecificationRow | null> {
    let q = db
      .selectFrom('fixture_specifications')
      .select([
        ...specificationColumns,
        sql<string>`fixture_specifications.starts_on::text`.as('starts_on'),
        sql<string>`fixture_specifications.ends_on::text`.as('ends_on'),
      ])
      .where('fixture_specifications.organization_id', '=', organizationId)
      .where('fixture_specifications.id', '=', id);
    if (options.forUpdate) q = q.forUpdate();
    const row = await q.executeTakeFirst();
    return (row as SpecificationRow | undefined) ?? null;
  }

  private async entryIds(
    db: Reader,
    organizationId: string,
    divisionId: string,
  ): Promise<string[]> {
    const rows = await db
      .selectFrom('team_entries')
      .select('id')
      .where('organization_id', '=', organizationId)
      .where('division_id', '=', divisionId)
      .where('status', '=', 'approved')
      .orderBy('id')
      .execute();
    return rows.map((r) => r.id);
  }
}

/**
 * SPK-FIX-001/002 specification consistency, checked before any solver run (a specification error
 * is never reported as an infeasible run, SPK-FIX-004): the competition dates lie inside the
 * season, a team-specific preference names an approved entry of the division, an approved
 * convenience preference cites its approval (SPK-FIX-003, DEC-049), and once the division's teams
 * are known, games per team equal (teams − 1) × opponent frequency for the round robin.
 */
export function assertSpecificationConsistent(
  spec: {
    gamesPerTeam: number;
    opponentFrequency: number;
    startsOn: string;
    endsOn: string;
    fairnessPreferences: FairnessPreference[];
  },
  season: Pick<SeasonRow, 'starts_on' | 'ends_on'>,
  teamEntryIds: string[],
  options: { requireTeams: boolean },
): void {
  if (spec.startsOn < season.starts_on || spec.endsOn > season.ends_on) {
    throw errors.validation('The competition dates must lie within the season.', {
      code: 'dates_outside_season',
      season: { startsOn: season.starts_on, endsOn: season.ends_on },
    });
  }
  for (const preference of spec.fairnessPreferences) {
    const teamSpecific =
      preference.kind === 'preferred_availability' || preference.kind === 'approved_convenience';
    if (teamSpecific && (!preference.teamEntryId || !(preference.startTimes ?? []).length)) {
      throw errors.validation('A team preference names the entry and its preferred times.', {
        code: 'preference_incomplete',
        kind: preference.kind,
      });
    }
    if (
      teamSpecific &&
      preference.teamEntryId &&
      teamEntryIds.length > 0 &&
      !teamEntryIds.includes(preference.teamEntryId)
    ) {
      throw errors.validation('A team preference names an approved entry of the division.', {
        code: 'preference_unknown_entry',
        teamEntryId: preference.teamEntryId,
      });
    }
    if (preference.kind === 'approved_convenience' && !preference.approvalReference) {
      throw errors.validation('Coach or family convenience is used only when approved.', {
        code: 'convenience_not_approved',
        teamEntryId: preference.teamEntryId ?? null,
      });
    }
  }
  const teams = teamEntryIds.length;
  if (teams < 2) {
    if (!options.requireTeams) return;
    throw errors.validation('At least two approved entries are needed to generate fixtures.', {
      code: 'not_enough_teams',
      teams,
    });
  }
  const expected = (teams - 1) * spec.opponentFrequency;
  if (spec.gamesPerTeam !== expected) {
    throw errors.validation(
      `${teams} teams meeting ${spec.opponentFrequency} ${spec.opponentFrequency === 1 ? 'time' : 'times'} play ${expected} games each, not ${spec.gamesPerTeam}.`,
      {
        code: 'games_per_team_inconsistent',
        teams,
        opponentFrequency: spec.opponentFrequency,
        gamesPerTeam: spec.gamesPerTeam,
        expectedGamesPerTeam: expected,
      },
    );
  }
}
