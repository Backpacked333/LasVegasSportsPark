import { Inject, Injectable } from '@nestjs/common';
import {
  decodeCursor,
  errors,
  newId,
  z,
  type CreateDisputeInput,
  type DecideDisputeInput,
  type Dispute,
  type ListDisputesQuery,
  type Page,
  type Principal,
  type WithdrawDisputeInput,
  systemPrincipal,
} from '@sportspark/contracts';
import { json, type Db, type DisputesTable, type FixturesTable } from '@sportspark/db';
import type { Selectable } from 'kysely';
import {
  AuditWriter,
  AuthorizationService,
  CLOCK,
  DATABASE,
  OperationalExceptions,
  Outbox,
  UnitOfWork,
  assertExpectedRevision,
  snapshotActor,
  type Clock,
  type Trx,
  afterKeyset,
  KeysetInstant,
} from '../../../kernel';
import { MatchActions } from '../competition-matches.actions';
import { MatchEvents } from '../competition-matches.events';
import {
  DISPUTE_CAPTAIN_ROLE,
  DISPUTE_OPEN,
  REPLAY_TO_SCHEDULE,
} from '../competition-matches.policy';
import { toDispute } from '../competition-matches.shared';
import { DisputeMachine } from '../competition-matches.state-machines';
import {
  fixtureFacilityId,
  fixtureFacilityIdOf,
  loadRuleSetRow,
  loadSeasonRow,
  teamNamesOf,
  type Reader,
} from '../competition.queries';
import {
  hoursFromNow,
  organizationOf,
  ruleSetContentOf,
  staffAuthority,
} from '../competition.shared';
import { DisciplineService, nextCursorOf } from './discipline.service';

const DisputeCursor = z.object({ at: KeysetInstant, id: z.uuid() });

type DisputeRow = Selectable<DisputesTable>;

/**
 * Disputes (SPK-RESULT-005): eligible submitting role (a captain of a competing entry, or league
 * administration), the fixture, a submission window derived from the rule set's protest deadline
 * (counted from the official publication, else the scheduled end), reason, evidence references,
 * reviewer, decision, publication consequence and appeal handling. A dispute never changes the
 * official result itself: a consequence of `correction_required` is carried out by a correction
 * revision that cites the dispute (SPK-RESULT-004).
 *
 * An open dispute is an item of the league manager's queue until it is decided or withdrawn, and
 * a decision that orders a replay leaves one for the game to add (SPK-UX-006); communications
 * tells the captains (`communications.notify_dispute_submitted`, `communications.notify_dispute_decided`).
 */
@Injectable()
export class DisputesService {
  constructor(
    @Inject(DATABASE) private readonly db: Db,
    @Inject(CLOCK) private readonly clock: Clock,
    private readonly uow: UnitOfWork,
    private readonly authorization: AuthorizationService,
    private readonly audit: AuditWriter,
    private readonly outbox: Outbox,
    private readonly discipline: DisciplineService,
    private readonly exceptions: OperationalExceptions,
  ) {}

  async create(
    principal: Principal,
    fixtureId: string,
    input: CreateDisputeInput,
    correlationId: string | null,
  ): Promise<Dispute> {
    const organizationId = organizationOf(principal);
    const now = this.clock.now();
    return this.uow.run(async ({ trx }) => {
      const fixture = await trx
        .selectFrom('fixtures')
        .selectAll()
        .where('organization_id', '=', organizationId)
        .where('id', '=', fixtureId)
        .executeTakeFirst();
      if (!fixture) throw errors.protectedNotFound('fixture');
      const season = await loadSeasonRow(trx, organizationId, fixture.season_id);
      if (!season) throw errors.notFound('season', fixture.season_id);
      const ruleSet = await loadRuleSetRow(trx, organizationId, season.rule_set_id);
      if (!ruleSet) throw errors.notFound('rule_set', season.rule_set_id);
      const rules = ruleSetContentOf(ruleSet);

      // Eligible submitting role
      let submittingRole: string;
      const teamEntryId: string | null = input.teamEntryId ?? null;
      // R3-TRACE-A-01: league administration by a staff role that submits disputes; a captain who
      // also holds another staff role submits as the captain of the entry they name.
      if (
        await staffAuthority(this.authorization, principal, MatchActions.submitDispute, {
          organizationId,
          facilityId: await fixtureFacilityId(trx, organizationId, fixture),
        })
      ) {
        await this.authorization.require(principal, MatchActions.submitDispute, {
          type: 'fixture',
          id: fixtureId,
          organizationId,
        });
        submittingRole =
          principal.kind === 'system' ? 'system' : (principal.staffRoles[0] ?? 'staff');
      } else {
        if (!teamEntryId) {
          // A staff member whose roles do not submit disputes, naming no entry, has no authority
          // to act on at all: refused as staff would be (ACCESS_DENIED), never granted by kind.
          if (principal.kind === 'staff') {
            await this.authorization.require(principal, MatchActions.submitDispute, {
              type: 'fixture',
              id: fixtureId,
              organizationId,
            });
          }
          throw errors.validation('A captain names the entry the dispute is submitted for.');
        }
        if (teamEntryId !== fixture.home_entry_id && teamEntryId !== fixture.away_entry_id) {
          throw errors.protectedNotFound('fixture');
        }
        await this.authorization.require(principal, MatchActions.submitDispute, {
          type: 'fixture',
          id: fixtureId,
          organizationId,
          teamEntryId,
          protected: true,
        });
        submittingRole = DISPUTE_CAPTAIN_ROLE;
      }
      if (
        teamEntryId &&
        teamEntryId !== fixture.home_entry_id &&
        teamEntryId !== fixture.away_entry_id
      ) {
        throw errors.validation('The entry does not play this fixture.', { teamEntryId });
      }

      // The disputed revision defaults to the official one.
      let revision = input.resultRevisionId
        ? await trx
            .selectFrom('result_revisions')
            .selectAll()
            .where('organization_id', '=', organizationId)
            .where('id', '=', input.resultRevisionId)
            .where('fixture_id', '=', fixtureId)
            .executeTakeFirst()
        : undefined;
      if (input.resultRevisionId && !revision) {
        throw errors.notFound('result_revision', input.resultRevisionId);
      }
      revision ??= await trx
        .selectFrom('result_revisions')
        .selectAll()
        .where('organization_id', '=', organizationId)
        .where('fixture_id', '=', fixtureId)
        .where('status', '=', 'official')
        .executeTakeFirst();

      // Submission window from the rule set's protest deadline (SPK-COMP-002 "protest deadlines").
      const base = revision?.published_at
        ? new Date(revision.published_at)
        : fixture.scheduled_end
          ? new Date(fixture.scheduled_end)
          : now;
      const deadline = hoursFromNow(base, rules.protestDeadlineHours);
      if (now > deadline) {
        throw errors.validation(`The protest window closed at ${deadline.toISOString()}.`, {
          code: 'protest_window_closed',
          submissionDeadlineAt: deadline.toISOString(),
          protestDeadlineHours: rules.protestDeadlineHours,
        });
      }
      const id = newId();
      const row = await trx
        .insertInto('disputes')
        .values({
          id,
          organization_id: organizationId,
          fixture_id: fixtureId,
          result_revision_id: revision?.id ?? null,
          submitting_team_entry_id: teamEntryId,
          submitting_role: submittingRole,
          submitted_by: json(snapshotActor(principal)),
          submitted_by_person_id: principal.personId,
          submitted_at: now,
          submission_deadline_at: deadline,
          reason: input.reason,
          evidence_refs: json(input.evidence),
          reviewer: null,
          reviewer_person_id: null,
          decision: null,
          decided_at: null,
          decision_reason: null,
          publication_consequence: null,
        })
        .returningAll()
        .executeTakeFirstOrThrow();
      await this.audit.record(trx, {
        organizationId,
        actor: principal,
        action: MatchActions.submitDispute.id,
        targetType: 'dispute',
        targetId: id,
        afterRevision: 1,
        reason: input.reason,
        correlationId,
        details: {
          fixtureId,
          resultRevisionId: revision?.id ?? null,
          submittingRole,
          submittingTeamEntryId: teamEntryId,
          submissionDeadlineAt: deadline.toISOString(),
        },
      });
      await this.outbox.enqueue(trx, MatchEvents.disputeSubmitted, {
        organizationId,
        aggregateType: 'dispute',
        aggregateId: id,
        payload: {
          disputeId: id,
          fixtureId,
          resultRevisionId: revision?.id ?? null,
          submittingTeamEntryId: teamEntryId,
        },
        correlationId,
      });
      await this.exceptions.raise(trx, {
        organizationId,
        facilityId: await fixtureFacilityId(trx, organizationId, fixture),
        category: DISPUTE_OPEN.category,
        severity: DISPUTE_OPEN.severity,
        title: `Decide the dispute about ${await this.matchup(trx, fixture)}`,
        affectedType: 'dispute',
        affectedId: id,
        ownerQueue: DISPUTE_OPEN.ownerQueue,
        dedupeKey: `competition:dispute_open:${id}`,
        details: { disputeId: id, fixtureId, seasonId: fixture.season_id },
      });
      return toDispute(row, 'none');
    });
  }

  async decide(
    principal: Principal,
    disputeId: string,
    input: DecideDisputeInput,
    correlationId: string | null,
  ): Promise<Dispute> {
    const organizationId = organizationOf(principal);
    return this.uow.run(async ({ trx }) => {
      const row = await this.load(trx, organizationId, disputeId, { forUpdate: true });
      if (!row) throw errors.notFound('dispute', disputeId);
      await this.authorization.require(principal, MatchActions.reviewDispute, {
        type: 'dispute',
        id: disputeId,
        organizationId,
      });
      assertExpectedRevision(input.expectedRevision, row.revision);
      const next = DisputeMachine.next(row.status, input.action);
      const now = this.clock.now();
      const updated = await trx
        .updateTable('disputes')
        .set({
          status: next,
          reviewer: json(snapshotActor(principal)),
          reviewer_person_id: principal.personId,
          decision: next === 'decided' ? (input.decision ?? null) : null,
          decided_at: next === 'decided' ? now : null,
          decision_reason: next === 'decided' ? (input.reason ?? null) : null,
          publication_consequence:
            next === 'decided' ? (input.publicationConsequence ?? null) : null,
          revision: row.revision + 1,
        })
        .where('organization_id', '=', organizationId)
        .where('id', '=', disputeId)
        .where('revision', '=', row.revision)
        .returningAll()
        .executeTakeFirstOrThrow();
      await this.audit.record(trx, {
        organizationId,
        actor: principal,
        action: MatchActions.reviewDispute.id,
        targetType: 'dispute',
        targetId: disputeId,
        beforeRevision: row.revision,
        afterRevision: updated.revision,
        reason: input.reason ?? null,
        correlationId,
        details: {
          operation: input.action,
          status: next,
          decision: updated.decision,
          publicationConsequence: updated.publication_consequence,
        },
      });
      await this.outbox.enqueue(trx, MatchEvents.disputeChanged, {
        organizationId,
        aggregateType: 'dispute',
        aggregateId: disputeId,
        payload: {
          disputeId,
          fixtureId: row.fixture_id,
          status: next,
          decision: updated.decision,
          publicationConsequence: updated.publication_consequence,
        },
        correlationId,
      });
      if (next === 'decided') {
        await this.settle(trx, organizationId, disputeId, 'The dispute was decided.');
      }
      if (updated.publication_consequence === 'replay_ordered') {
        const fixture = await trx
          .selectFrom('fixtures')
          .selectAll()
          .where('organization_id', '=', organizationId)
          .where('id', '=', row.fixture_id)
          .executeTakeFirstOrThrow();
        await this.exceptions.raise(trx, {
          organizationId,
          facilityId: await fixtureFacilityId(trx, organizationId, fixture),
          category: REPLAY_TO_SCHEDULE.category,
          severity: REPLAY_TO_SCHEDULE.severity,
          title: `Add the replay of ${await this.matchup(trx, fixture)}`,
          affectedType: 'fixture',
          affectedId: fixture.id,
          ownerQueue: REPLAY_TO_SCHEDULE.ownerQueue,
          dedupeKey: `competition:replay_to_schedule:${disputeId}`,
          details: { disputeId, fixtureId: fixture.id, seasonId: fixture.season_id },
        });
      }
      return toDispute(updated, await this.appealStatus(trx, organizationId, disputeId));
    });
  }

  /**
   * `POST /v1/disputes/{id}/withdraw` (CMP-12, SPK-RESULT-005): the person who submitted the
   * dispute, or a captain of the submitting entry, withdraws it while it is submitted or under
   * review (DisputeMachine 'withdraw'). Anyone else gets protected NOT_FOUND (§4.10).
   */
  async withdraw(
    principal: Principal,
    disputeId: string,
    input: WithdrawDisputeInput,
    correlationId: string | null,
  ): Promise<Dispute> {
    const organizationId = organizationOf(principal);
    return this.uow.run(async ({ trx }) => {
      const row = await this.load(trx, organizationId, disputeId, { forUpdate: true });
      if (!row) throw errors.protectedNotFound('dispute');
      await this.authorization.require(principal, MatchActions.withdrawDispute, {
        type: 'dispute',
        id: disputeId,
        organizationId,
        subjectPersonIds: row.submitted_by_person_id ? [row.submitted_by_person_id] : [],
        teamEntryId: row.submitting_team_entry_id,
        protected: true,
      });
      assertExpectedRevision(input.expectedRevision, row.revision);
      const next = DisputeMachine.next(row.status, 'withdraw');
      const updated = await trx
        .updateTable('disputes')
        .set({ status: next, revision: row.revision + 1 })
        .where('organization_id', '=', organizationId)
        .where('id', '=', disputeId)
        .where('revision', '=', row.revision)
        .returningAll()
        .executeTakeFirstOrThrow();
      await this.audit.record(trx, {
        organizationId,
        actor: principal,
        action: MatchActions.withdrawDispute.id,
        targetType: 'dispute',
        targetId: disputeId,
        beforeRevision: row.revision,
        afterRevision: updated.revision,
        reason: input.reason,
        correlationId,
        details: { operation: 'withdraw', status: next, previousStatus: row.status },
      });
      await this.outbox.enqueue(trx, MatchEvents.disputeChanged, {
        organizationId,
        aggregateType: 'dispute',
        aggregateId: disputeId,
        payload: {
          disputeId,
          fixtureId: row.fixture_id,
          status: next,
          decision: null,
          publicationConsequence: null,
        },
        correlationId,
      });
      await this.settle(trx, organizationId, disputeId, 'The dispute was withdrawn.');
      return toDispute(updated, await this.appealStatus(trx, organizationId, disputeId));
    });
  }

  /** "Red vs Blue": the game a dispute is about, for the league manager's queue. */
  private async matchup(trx: Trx, fixture: Selectable<FixturesTable>): Promise<string> {
    const ids = [fixture.home_entry_id, fixture.away_entry_id].filter(
      (id): id is string => id !== null,
    );
    const names = await teamNamesOf(trx, fixture.organization_id, ids);
    return ids.map((id) => names.get(id) ?? 'a team').join(' vs ');
  }

  /** Closes the queue item of a dispute that needs no decision any more. */
  private async settle(
    trx: Trx,
    organizationId: string,
    disputeId: string,
    reason: string,
  ): Promise<void> {
    const open = await this.exceptions.list(
      organizationId,
      {
        statuses: ['open', 'acknowledged'],
        category: DISPUTE_OPEN.category,
        affectedType: 'dispute',
        affectedId: disputeId,
      },
      trx,
    );
    for (const item of open.items) {
      await this.exceptions.transition(
        trx,
        systemPrincipal(organizationId, 'competition.disputes'),
        item.id,
        'resolved',
        { reason, resolution: { disputeId } },
      );
    }
  }

  /**
   * `GET /v1/disputes` (CMP-05, SPK-RESULT-005): staff holding the dispute read action (the same
   * action a single read uses), by season, fixture and status, newest first.
   */
  async list(principal: Principal, query: ListDisputesQuery): Promise<Page<Dispute>> {
    const organizationId = organizationOf(principal);
    await this.authorization.require(principal, MatchActions.readDispute, {
      type: 'dispute',
      organizationId,
    });
    const cursor = decodeCursor(query.cursor, DisputeCursor);
    if (query.cursor && !cursor) throw errors.validation('The cursor is not valid.');
    let q = this.db
      .selectFrom('disputes as d')
      .selectAll('d')
      .where('d.organization_id', '=', organizationId);
    if (query.fixtureId) q = q.where('d.fixture_id', '=', query.fixtureId);
    if (query.status) q = q.where('d.status', '=', query.status);
    if (query.seasonId) {
      const seasonId = query.seasonId;
      q = q.where(({ exists, selectFrom }) =>
        exists(
          selectFrom('fixtures as f')
            .select('f.id')
            .whereRef('f.organization_id', '=', 'd.organization_id')
            .whereRef('f.id', '=', 'd.fixture_id')
            .where('f.season_id', '=', seasonId),
        ),
      );
    }
    if (cursor) {
      q = q.where(afterKeyset('d.created_at', 'd.id', cursor.at, cursor.id));
    }
    const rows = await q
      .orderBy('d.created_at', 'desc')
      .orderBy('d.id', 'desc')
      .limit(query.limit + 1)
      .execute();
    const page = rows.slice(0, query.limit);
    const items: Dispute[] = [];
    for (const row of page) {
      items.push(toDispute(row, await this.appealStatus(this.db, organizationId, row.id)));
    }
    return {
      items,
      nextCursor: await nextCursorOf(this.db, 'disputes', rows, page, query.limit),
    };
  }

  async get(principal: Principal, disputeId: string): Promise<Dispute> {
    const organizationId = organizationOf(principal);
    const row = await this.load(this.db, organizationId, disputeId);
    if (!row) throw errors.protectedNotFound('dispute');
    await this.authorizeRead(principal, row);
    return toDispute(row, await this.appealStatus(this.db, organizationId, disputeId));
  }

  async listForFixture(principal: Principal, fixtureId: string): Promise<Dispute[]> {
    const organizationId = organizationOf(principal);
    const rows = await this.db
      .selectFrom('disputes')
      .selectAll()
      .where('organization_id', '=', organizationId)
      .where('fixture_id', '=', fixtureId)
      .orderBy('submitted_at')
      .execute();
    const out: Dispute[] = [];
    for (const row of rows) {
      const decision = await this.authorization.decide(principal, MatchActions.readDispute, {
        type: 'dispute',
        id: row.id,
        organizationId,
        teamEntryId: row.submitting_team_entry_id,
        protected: true,
      });
      if (decision.allowed) {
        out.push(toDispute(row, await this.appealStatus(this.db, organizationId, row.id)));
      }
    }
    if (
      out.length === 0 &&
      !(await staffAuthority(this.authorization, principal, MatchActions.readDispute, {
        organizationId,
        facilityId: await fixtureFacilityIdOf(this.db, organizationId, fixtureId),
      }))
    ) {
      // Customers without authority over any dispute of the fixture learn nothing (§4.10).
      const fixture = await this.db
        .selectFrom('fixtures')
        .select('id')
        .where('organization_id', '=', organizationId)
        .where('id', '=', fixtureId)
        .executeTakeFirst();
      if (!fixture) throw errors.protectedNotFound('fixture');
    }
    return out;
  }

  /** Pending disputes of a fixture for the readiness evaluator. */
  async pendingForFixture(
    db: Reader,
    organizationId: string,
    fixtureId: string,
  ): Promise<Array<{ id: string; status: DisputeRow['status']; submissionDeadlineAt: Date }>> {
    const rows = await db
      .selectFrom('disputes')
      .select(['id', 'status', 'submission_deadline_at'])
      .where('organization_id', '=', organizationId)
      .where('fixture_id', '=', fixtureId)
      .where('status', 'in', ['submitted', 'under_review'])
      .execute();
    return rows.map((r) => ({
      id: r.id,
      status: r.status,
      submissionDeadlineAt: new Date(r.submission_deadline_at),
    }));
  }

  private async authorizeRead(principal: Principal, row: DisputeRow): Promise<void> {
    await this.authorization.require(principal, MatchActions.readDispute, {
      type: 'dispute',
      id: row.id,
      organizationId: row.organization_id,
      teamEntryId: row.submitting_team_entry_id,
      protected: true,
    });
  }

  private async appealStatus(
    db: Reader,
    organizationId: string,
    disputeId: string,
  ): Promise<Dispute['appealStatus']> {
    const status = await this.discipline.appealStatusOfDispute(db, organizationId, disputeId);
    switch (status) {
      case null:
      case 'withdrawn':
        return 'none';
      case 'submitted':
      case 'under_review':
        return 'pending';
      case 'granted':
        return 'granted';
      case 'denied':
        return 'denied';
    }
  }

  private async load(
    db: Reader,
    organizationId: string,
    id: string,
    options: { forUpdate?: boolean } = {},
  ): Promise<DisputeRow | null> {
    let q = db
      .selectFrom('disputes')
      .selectAll()
      .where('organization_id', '=', organizationId)
      .where('id', '=', id);
    if (options.forUpdate) q = q.forUpdate();
    return (await q.executeTakeFirst()) ?? null;
  }
}
