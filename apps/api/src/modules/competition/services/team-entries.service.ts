import { Inject, Injectable, Logger } from '@nestjs/common';
import {
  DomainError,
  errors,
  formatMoney,
  money,
  newId,
  staffFacilityScope,
  type ActionId,
  type ApproveTeamEntryInput,
  type AvailabilitySummary,
  type CreateTeamEntryInput,
  type EligibilityEvaluation,
  type ListTeamEntriesQuery,
  type Page,
  type Principal,
  type PlaceTeamEntryInput,
  type RejectTeamEntryInput,
  type RosterMember,
  type RuleSetContent,
  type TeamEntry,
  type TeamEntryCreated,
  type TeamEntryWorkspace,
  type TeamRoleValue,
  type WithdrawTeamEntryInput,
} from '@sportspark/contracts';
import {
  isCheckViolation,
  isUniqueViolation,
  json,
  pgConstraintName,
  type Db,
  type RosterPlayingStatus,
  type TeamEntriesTable,
} from '@sportspark/db';
import { sql, type Selectable } from 'kysely';
import {
  AuditWriter,
  AuthorizationService,
  CapabilityService,
  CLOCK,
  DATABASE,
  FacilityDirectory,
  OperationalExceptions,
  OperationsService,
  Outbox,
  UnitOfWork,
  assertExpectedRevision,
  snapshotActor,
  executorFor,
  type Clock,
  type Trx,
} from '../../../kernel';
import { PeopleService } from '../../identity';
import {
  FINANCIAL_CONDITIONS_PORT,
  FORMS_CHECK_PORT,
  TEAM_PLAYER_COMMITMENTS_PORT,
  type FinancialConditionsPort,
  type FormsCheckPort,
  type TeamEntryFinancialStatus,
  type TeamPlayerCommitmentsPort,
} from '../competition-matches.ports';
import {
  divisionPlaces,
  isFull,
  openOfferOf,
  waitingViewOf,
  type DivisionPlaces,
} from '../competition-waitlist.queries';
import { CompetitionActions } from '../competition.actions';
import { CompetitionEvents } from '../competition.events';
import {
  WAITING_ENTRY_PLAYER_COMMITMENTS,
  WORKSPACE_UPCOMING_FIXTURES,
} from '../competition.policy';
import {
  countRoster,
  effectiveRoles,
  loadEntryContext,
  loadSeasonRow,
  rolesByPerson,
  rosterRowsEffectiveAt,
  statusAt,
  type EntryContext,
  type Reader,
  type RosterRow,
} from '../competition.queries';
import {
  ANSWERED_FOR,
  summarizeAnswers,
  organizationOf,
  staffAuthority,
  toFixture,
  toJoinRequest,
  nameForOthers,
  toRosterMember,
  toTeam,
  toTeamEntry,
  toTeamEntrySummary,
  toTeamInvitation,
  toTeamRole,
  type RosterFacts,
} from '../competition.shared';
import { TeamEntryMachine, TeamEntryPlaceOfferMachine } from '../competition.state-machines';
import type {
  DivisionSummary,
  PersonEntryMembership,
  RecordFinancialStatusRefInput,
  SeasonSummary,
  TeamEntryQueryPort,
  TeamEntrySummary,
} from '../ports';
import { EligibilityService } from './eligibility.service';
import { TeamAuthority } from './team-authority.service';

const CAPACITY_CONSTRAINT = 'team_entries_division_capacity';

/**
 * R2-JOURNEYS-05 (SPK-CAP-002, SPK-PAY-004): the amounts, count and due date of an entry's open
 * balance are shown only to a viewer finance lets read the team obligation. Finance owns that rule:
 * `finance.read_obligation` for a team obligation, which names no debtor person, so self and
 * guardian authority never apply; that leaves the captain (team role `captain`) and the staff who
 * read financial records (never coaches or officials). Competition asks the kernel by the action's
 * id because finance depends on competition, not the reverse; in an application without finance
 * the action is unknown, the decision denies, and nobody sees amounts.
 */
export const READ_TEAM_OBLIGATION_ACTION: ActionId = 'finance.read_obligation';

/** SPK-COMP-004: a team that applied to a season and waits for a decision. */
export interface AwaitingEntry {
  id: string;
  seasonId: string;
  teamName: string;
  seasonName: string;
  /** The facility of the division it is placed in; null when it has none. */
  facilityId: string | null;
  appliedAt: string;
}

export interface EntryViewer {
  /** Staff in scope, or a captain/co-captain: may see pending invitations and requests. */
  canManage: boolean;
}

/**
 * CMP-02 (SPK-UX-002/003): the actions a workspace viewer may be offered, each with the entry
 * states in which its command can succeed. The kernel decides the authority; the state check only
 * hides commands the entry's lifecycle would refuse anyway.
 */
const WORKSPACE_ACTIONS: ReadonlyArray<{
  action: (typeof CompetitionActions)[keyof typeof CompetitionActions];
  when: (context: EntryContext) => boolean;
}> = [
  {
    action: CompetitionActions.approveTeamEntry,
    when: (c) => TeamEntryMachine.can(c.entry.status, 'approve'),
  },
  {
    action: CompetitionActions.withdrawTeamEntry,
    when: (c) => TeamEntryMachine.can(c.entry.status, 'withdraw'),
  },
  { action: CompetitionActions.manageTeam, when: (c) => c.team.status !== 'archived' },
  { action: CompetitionActions.invitePlayer, when: takesPlayers },
  { action: CompetitionActions.revokeTeamInvitation, when: takesPlayers },
  { action: CompetitionActions.decideJoinRequest, when: takesPlayers },
  { action: CompetitionActions.manageRoster, when: rosterOpen },
  { action: CompetitionActions.handoverTeamRole, when: rosterOpen },
  { action: CompetitionActions.requestAvailability, when: takesPlayers },
  { action: CompetitionActions.renewTeamEntry, when: (c) => c.entry.status === 'approved' },
  // SPK-COMP-006: the waiting list commands (the clients also gate them on `team_waitlist`).
  {
    action: CompetitionActions.waitTeamEntry,
    when: (c) => TeamEntryMachine.can(c.entry.status, 'wait') && c.entry.division_id === null,
  },
  { action: CompetitionActions.offerTeamPlace, when: (c) => c.entry.status === 'waiting' },
  { action: CompetitionActions.acceptTeamPlaceOffer, when: (c) => c.entry.status === 'waiting' },
  { action: CompetitionActions.declineTeamPlaceOffer, when: (c) => c.entry.status === 'waiting' },
];

function takesPlayers(context: EntryContext): boolean {
  return context.entry.status === 'applied' || context.entry.status === 'approved';
}

function rosterOpen(context: EntryContext): boolean {
  return (
    takesPlayers(context) &&
    context.season.status !== 'completed' &&
    context.season.status !== 'archived'
  );
}

/**
 * Season team entries (SPK-COMP-004, SPK-CAP-001/005, SPK-AT-002/003). An entry is one team's
 * participation in one season. Creating or renewing never charges: finance creates the entry's
 * obligation and records it through `recordFinancialStatusRef`; the workspace reads the
 * obligation state from finance (R2-JOURNEYS-05). Approval, financial status, roster completion
 * and eligibility stay distinct fields; roster completion is derived on every read.
 */
@Injectable()
export class TeamEntriesService implements TeamEntryQueryPort {
  constructor(
    @Inject(DATABASE) private readonly db: Db,
    @Inject(CLOCK) private readonly clock: Clock,
    private readonly uow: UnitOfWork,
    private readonly authorization: AuthorizationService,
    private readonly audit: AuditWriter,
    private readonly outbox: Outbox,
    private readonly operations: OperationsService,
    private readonly people: PeopleService,
    private readonly eligibility: EligibilityService,
    private readonly teamAuthority: TeamAuthority,
    @Inject(FINANCIAL_CONDITIONS_PORT) private readonly finance: FinancialConditionsPort,
    private readonly facilities: FacilityDirectory,
    private readonly capabilities: CapabilityService,
    private readonly exceptions: OperationalExceptions,
    @Inject(TEAM_PLAYER_COMMITMENTS_PORT)
    private readonly playerCommitments: TeamPlayerCommitmentsPort,
    @Inject(FORMS_CHECK_PORT) private readonly forms: FormsCheckPort,
  ) {}

  private readonly logger = new Logger(TeamEntriesService.name);

  // -------------------------------------------------------------------------------------------
  // Create or renew (SPK-CAP-001, SPK-CAP-005)
  // -------------------------------------------------------------------------------------------
  async create(
    principal: Principal,
    input: CreateTeamEntryInput,
    correlationId: string | null,
  ): Promise<TeamEntryCreated> {
    const organizationId = organizationOf(principal);
    // R3-TRACE-A-01 (§2.1, SPK-CAP-004/005): staff powers follow a staff role that holds this
    // action, never the principal's kind. A captain who is also an official or a coach renews or
    // creates as a captain: inside the registration window, as their own captain, unplaced.
    // In the facility of the division the entry is placed in, when it names one (§4.3); a
    // season has no facility of its own.
    const placement = input.divisionId
      ? await this.db
          .selectFrom('divisions')
          .select('facility_id')
          .where('organization_id', '=', organizationId)
          .where('season_id', '=', input.seasonId)
          .where('id', '=', input.divisionId)
          .executeTakeFirst()
      : undefined;
    const scope = { organizationId, facilityId: placement?.facility_id ?? null };
    const staff = await staffAuthority(
      this.authorization,
      principal,
      input.renewFromEntryId
        ? CompetitionActions.renewTeamEntry
        : CompetitionActions.createTeamEntry,
      scope,
    );
    if (!staff && (input.teamId || input.captainPersonId || input.divisionId)) {
      throw errors.accessDenied(
        'Only staff may enter an existing team by id, name another captain or place an entry.',
      );
    }
    if (
      input.divisionId &&
      !(await staffAuthority(
        this.authorization,
        principal,
        CompetitionActions.approveTeamEntry,
        scope,
      ))
    ) {
      // Placing an entry in a division is the approval action's power (SPK-COMP-004).
      throw errors.accessDenied('Only league management places an entry in a division.', {
        action: CompetitionActions.approveTeamEntry.id,
      });
    }
    const now = this.clock.now();
    const entryId = newId();
    return this.uow.run(async ({ trx }) => {
      const season = await loadSeasonRow(trx, organizationId, input.seasonId);
      if (!season) throw errors.notFound('season', input.seasonId);
      if (season.status === 'completed' || season.status === 'archived') {
        throw errors.invalidTransition('Season', season.status, 'accept_entry');
      }
      if (!staff) {
        if (season.status !== 'open') {
          throw errors.eligibility('Registration for this season is not open.', {
            seasonStatus: season.status,
          });
        }
        const opens = season.registration_opens_at ? new Date(season.registration_opens_at) : null;
        const closes = season.registration_closes_at
          ? new Date(season.registration_closes_at)
          : null;
        if ((opens && now < opens) || (closes && now >= closes)) {
          throw errors.eligibility('The registration window for this season is closed.', {
            registrationOpensAt: opens?.toISOString() ?? null,
            registrationClosesAt: closes?.toISOString() ?? null,
          });
        }
      }

      let teamId: string;
      let teamCreated = false;
      let priorEntry: Selectable<TeamEntriesTable> | null = null;
      if (input.renewFromEntryId) {
        priorEntry =
          (await trx
            .selectFrom('team_entries')
            .selectAll()
            .where('organization_id', '=', organizationId)
            .where('id', '=', input.renewFromEntryId)
            .executeTakeFirst()) ?? null;
        if (!priorEntry) throw errors.protectedNotFound('team_entry');
        await this.authorization.require(principal, CompetitionActions.renewTeamEntry, {
          type: 'team_entry',
          id: priorEntry.id,
          organizationId,
          teamEntryId: priorEntry.id,
          protected: true,
        });
        teamId = priorEntry.team_id;
      } else if (input.teamId) {
        await this.authorization.require(principal, CompetitionActions.createTeamEntry, {
          type: 'team_entry',
          organizationId,
        });
        teamId = input.teamId;
      } else {
        if (!staff && !principal.personId) {
          throw errors.accessDenied('Link your account to a person before creating a team.');
        }
        await this.authorization.require(principal, CompetitionActions.createTeamEntry, {
          type: 'team_entry',
          organizationId,
          subjectPersonIds: staff ? [] : [principal.personId as string],
        });
        teamId = newId();
        teamCreated = true;
      }

      const captainPersonId = staff
        ? (input.captainPersonId ?? principal.personId)
        : principal.personId;
      if (!captainPersonId) {
        throw errors.validation('captainPersonId is required when the actor has no person.');
      }
      const captain = await this.people.loadPerson(trx, organizationId, captainPersonId);
      if (!captain || captain.status !== 'active') throw errors.notFound('person', captainPersonId);
      if (captain.kind !== 'adult') {
        // Proposed default pending the guardian/child-account policy decision (§6.6).
        throw errors.validation('A team captain must be an adult.');
      }

      if (teamCreated) {
        const team = input.team as NonNullable<CreateTeamEntryInput['team']>;
        await trx
          .insertInto('teams')
          .values({
            id: teamId,
            organization_id: organizationId,
            name: team.name,
            colors: json(team.colors ?? {}),
            created_by: json(snapshotActor(principal)),
            created_by_person_id: captainPersonId,
          })
          .execute();
      } else {
        const team = await trx
          .selectFrom('teams')
          .select(['id', 'status'])
          .where('organization_id', '=', organizationId)
          .where('id', '=', teamId)
          .forUpdate()
          .executeTakeFirst();
        if (!team) throw errors.notFound('team', teamId);
        if (team.status === 'archived')
          throw errors.invalidTransition('Team', 'archived', 'enter_season');
      }

      if (input.divisionId) {
        const division = await trx
          .selectFrom('divisions')
          .select('id')
          .where('organization_id', '=', organizationId)
          .where('season_id', '=', input.seasonId)
          .where('id', '=', input.divisionId)
          .executeTakeFirst();
        if (!division) throw errors.notFound('division', input.divisionId);
      }

      // SPK-COMP-006 (proposed amendment PA-10, capability `team_waitlist`): a staff placement
      // that meets a full division makes the entry wait for it instead of refusing it. With the
      // switch off nothing here runs and the capacity trigger refuses the insert exactly as before.
      let waitingDivisionId: string | null = null;
      if (
        input.divisionId &&
        (await this.capabilities.isEnabled(organizationId, 'team_waitlist', trx))
      ) {
        const places = await divisionPlaces(trx, organizationId, input.seasonId, input.divisionId, {
          forUpdate: true,
        });
        if (places && isFull(places)) waitingDivisionId = input.divisionId;
      }

      try {
        await trx
          .insertInto('team_entries')
          .values({
            id: entryId,
            organization_id: organizationId,
            season_id: input.seasonId,
            division_id: waitingDivisionId ? null : (input.divisionId ?? null),
            team_id: teamId,
            applied_by: json(snapshotActor(principal)),
            applied_by_person_id: principal.personId,
            applied_at: now,
            renewed_from_entry_id: priorEntry?.id ?? null,
            ...(waitingDivisionId
              ? {
                  status: 'waiting' as const,
                  waiting_since: now,
                  waiting_division_id: waitingDivisionId,
                }
              : {}),
          })
          .execute();
      } catch (error) {
        if (isUniqueViolation(error)) {
          throw errors.duplicateEntitlement('This team already has a live entry in the season.', {
            teamId,
            seasonId: input.seasonId,
          });
        }
        if (isCheckViolation(error) && pgConstraintName(error) === CAPACITY_CONSTRAINT) {
          throw errors.capacityUnavailable('The division is full.', {
            divisionId: input.divisionId,
          });
        }
        throw error;
      }
      const roleId = newId();
      await trx
        .insertInto('team_roles')
        .values({
          id: roleId,
          organization_id: organizationId,
          team_entry_id: entryId,
          person_id: captainPersonId,
          role: 'captain',
          effective_from: now,
          effective_to: null,
          assigned_by: json(snapshotActor(principal)),
          ended_by: null,
          ended_reason: null,
        })
        .execute();

      const operationId = await this.operations.create(trx, {
        organizationId,
        kind: priorEntry ? 'competition.renew_team_entry' : 'competition.create_team_entry',
        requestedBy: principal,
        correlationId,
        input: {
          seasonId: input.seasonId,
          teamId,
          renewFromEntryId: priorEntry?.id ?? null,
        },
        status: 'running',
      });
      await this.operations.transition(trx, operationId, 'succeeded', {
        result: { teamEntryId: entryId, teamId, captainPersonId },
      });

      if (teamCreated) {
        await this.audit.record(trx, {
          organizationId,
          actor: principal,
          action: CompetitionActions.createTeamEntry.id,
          targetType: 'team',
          targetId: teamId,
          afterRevision: 1,
          correlationId,
          operationId,
          details: { operation: 'create_team' },
        });
        await this.outbox.enqueue(trx, CompetitionEvents.teamCreated, {
          organizationId,
          aggregateType: 'team',
          aggregateId: teamId,
          payload: { teamId, createdByPersonId: captainPersonId },
          correlationId,
          operationId,
        });
      }
      await this.audit.record(trx, {
        organizationId,
        actor: principal,
        action: priorEntry
          ? CompetitionActions.renewTeamEntry.id
          : CompetitionActions.createTeamEntry.id,
        targetType: 'team_entry',
        targetId: entryId,
        afterRevision: 1,
        correlationId,
        operationId,
        details: {
          seasonId: input.seasonId,
          teamId,
          renewedFromEntryId: priorEntry?.id ?? null,
          divisionId: waitingDivisionId ? null : (input.divisionId ?? null),
          captainRoleId: roleId,
          ...(waitingDivisionId ? { status: 'waiting', waitingDivisionId } : {}),
        },
      });
      await this.outbox.enqueue(trx, CompetitionEvents.teamEntryCreated, {
        organizationId,
        aggregateType: 'team_entry',
        aggregateId: entryId,
        payload: {
          teamEntryId: entryId,
          seasonId: input.seasonId,
          teamId,
          captainPersonId,
          renewedFromEntryId: priorEntry?.id ?? null,
          registrationOfferingRef: season.registration_offering_ref,
          operationId,
        },
        correlationId,
        operationId,
      });
      await this.outbox.enqueue(trx, CompetitionEvents.teamRoleChanged, {
        organizationId,
        aggregateType: 'team_entry',
        aggregateId: entryId,
        payload: {
          teamEntryId: entryId,
          personId: captainPersonId,
          role: 'captain',
          change: 'assigned',
        },
        correlationId,
        operationId,
      });

      const context = await loadEntryContext(trx, organizationId, entryId);
      if (!context) throw errors.internal('team entry vanished after insert');
      return {
        entry: await this.entryView(trx, context, now),
        team: toTeam(context.team),
        operationId,
        renewedFromEntryId: priorEntry?.id ?? null,
        suggestedPlayers: priorEntry
          ? await this.suggestedPlayers(trx, organizationId, priorEntry.id)
          : [],
      };
    });
  }

  /** Prior players as suggestions only (SPK-CAP-005): each is re-evaluated when the captain adds them. */
  private async suggestedPlayers(
    db: Reader,
    organizationId: string,
    priorEntryId: string,
  ): Promise<TeamEntryCreated['suggestedPlayers']> {
    const rows = await db
      .selectFrom('roster_memberships')
      .selectAll()
      .where('organization_id', '=', organizationId)
      .where('team_entry_id', '=', priorEntryId)
      .where('status', 'in', ['active', 'guest', 'substitute', 'removed'])
      .orderBy('effective_from', 'desc')
      .execute();
    const seen = new Map<string, RosterRow>();
    for (const row of rows) if (!seen.has(row.person_id)) seen.set(row.person_id, row);
    const out: TeamEntryCreated['suggestedPlayers'] = [];
    for (const row of seen.values()) {
      const status = statusAt(row);
      const person = await this.people.loadPerson(db, organizationId, row.person_id);
      if (!status || !person || person.status !== 'active') continue;
      out.push({
        personId: row.person_id,
        displayName: `${person.given_name} ${person.family_name}`,
        lastStatus: status,
        lastEffectiveTo: row.effective_to ? new Date(row.effective_to).toISOString() : null,
      });
    }
    return out;
  }

  // -------------------------------------------------------------------------------------------
  // Approval lifecycle (SPK-COMP-004)
  // -------------------------------------------------------------------------------------------
  async approve(
    principal: Principal,
    id: string,
    input: ApproveTeamEntryInput,
    correlationId: string | null,
  ): Promise<TeamEntry> {
    const organizationId = organizationOf(principal);
    const now = this.clock.now();
    return this.uow.run(async ({ trx }) => {
      const context = await loadEntryContext(trx, organizationId, id, { forUpdate: true });
      if (!context) throw errors.protectedNotFound('team_entry');
      const { entry } = context;
      await this.authorization.require(principal, CompetitionActions.approveTeamEntry, {
        type: 'team_entry',
        id,
        organizationId,
      });
      assertExpectedRevision(input.expectedRevision, entry.revision);
      const next = TeamEntryMachine.next(entry.status, 'approve');
      const divisionId = input.divisionId ?? entry.division_id;
      if (input.divisionId && input.divisionId !== entry.division_id) {
        await this.assertNotPooled(trx, organizationId, id);
        const places = await this.lockedDivisionPlaces(
          trx,
          organizationId,
          entry,
          input.divisionId,
        );
        if (isFull(places)) {
          // SPK-COMP-006 (capability `team_waitlist`): a placement that meets a full division
          // makes an unplaced entry that owes nothing wait for it. Otherwise, and always with
          // the switch off, the placement is refused as before.
          if (
            entry.division_id === null &&
            entry.financial_status_ref === null &&
            (await this.capabilities.isEnabled(organizationId, 'team_waitlist', trx))
          ) {
            return this.moveToWaiting(
              trx,
              principal,
              context,
              input.divisionId,
              input.reason ?? input.note ?? null,
              correlationId,
              'division_full',
            );
          }
          throw divisionFull(places);
        }
      }
      try {
        await trx
          .updateTable('team_entries')
          .set({
            status: next,
            division_id: divisionId,
            approved_at: now,
            approved_by: json(snapshotActor(principal)),
            approval_note: input.note ?? null,
            revision: entry.revision + 1,
          })
          .where('organization_id', '=', organizationId)
          .where('id', '=', id)
          .where('revision', '=', entry.revision)
          .execute();
      } catch (error) {
        if (isCheckViolation(error) && pgConstraintName(error) === CAPACITY_CONSTRAINT) {
          throw errors.capacityUnavailable('The division is full.', { divisionId });
        }
        throw error;
      }
      await this.recordStatusChange(
        trx,
        principal,
        context,
        next,
        divisionId,
        input.reason ?? input.note ?? null,
        correlationId,
        CompetitionActions.approveTeamEntry.id,
      );
      return this.entryViewById(trx, organizationId, id, now);
    });
  }

  /**
   * SPK-COMP-004: an approved entry gets its division after the approval (it was accepted without
   * one), or moves to another division of its season. The place is taken under the division's lock,
   * like at approval. A team with games in its division stays there until they are called off or
   * replaced: moving it would leave those games, and the table, with a team of another division.
   */
  async place(
    principal: Principal,
    id: string,
    input: PlaceTeamEntryInput,
    correlationId: string | null,
  ): Promise<TeamEntry> {
    const organizationId = organizationOf(principal);
    const now = this.clock.now();
    return this.uow.run(async ({ trx }) => {
      const seen = await loadEntryContext(trx, organizationId, id);
      if (!seen) throw errors.protectedNotFound('team_entry');
      await this.authorization.require(principal, CompetitionActions.approveTeamEntry, {
        type: 'team_entry',
        id,
        organizationId,
      });
      // SPK-FIX-002: a schedule being generated holds its division and then refers to its teams, so
      // both divisions are locked before the entry, in one order: the move waits for the schedule
      // and then sees its games, and two moves between the same divisions never block each other.
      const from = seen.entry.division_id;
      await trx
        .selectFrom('divisions')
        .select('id')
        .where('organization_id', '=', organizationId)
        .where('id', 'in', from ? [from, input.divisionId] : [input.divisionId])
        .orderBy('id')
        .forUpdate()
        .execute();
      const context = await loadEntryContext(trx, organizationId, id, { forUpdate: true });
      if (!context) throw errors.protectedNotFound('team_entry');
      const { entry } = context;
      if (entry.division_id !== from) {
        throw errors.staleRevision(input.expectedRevision, entry.revision);
      }
      assertExpectedRevision(input.expectedRevision, entry.revision);
      if (entry.status !== 'approved') {
        throw errors.invalidTransition('TeamEntry', entry.status, 'place');
      }
      if (from === input.divisionId) {
        throw errors.validation('The team is already in this division.', {
          code: 'ALREADY_IN_DIVISION',
          divisionId: from,
        });
      }
      if (from) {
        if (!input.reason) {
          throw errors.validation('Moving a team to another division requires a reason.', {
            code: 'REASON_REQUIRED',
            divisionId: from,
          });
        }
        await this.assertNotPooled(trx, organizationId, id);
        await this.assertNoGames(trx, organizationId, id, from);
      }
      const places = await this.lockedDivisionPlaces(trx, organizationId, entry, input.divisionId);
      if (isFull(places)) throw divisionFull(places);
      try {
        await trx
          .updateTable('team_entries')
          .set({ division_id: input.divisionId, revision: entry.revision + 1 })
          .where('organization_id', '=', organizationId)
          .where('id', '=', id)
          .where('revision', '=', entry.revision)
          .execute();
      } catch (error) {
        if (isCheckViolation(error) && pgConstraintName(error) === CAPACITY_CONSTRAINT) {
          throw errors.capacityUnavailable('The division is full.', {
            divisionId: input.divisionId,
          });
        }
        throw error;
      }
      await this.audit.record(trx, {
        organizationId,
        actor: principal,
        action: CompetitionActions.approveTeamEntry.id,
        targetType: 'team_entry',
        targetId: id,
        beforeRevision: entry.revision,
        afterRevision: entry.revision + 1,
        reason: input.reason ?? null,
        correlationId,
        details: { divisionId: input.divisionId, previousDivisionId: from },
      });
      await this.outbox.enqueue(trx, CompetitionEvents.teamEntryPlaced, {
        organizationId,
        aggregateType: 'team_entry',
        aggregateId: id,
        payload: {
          teamEntryId: id,
          seasonId: entry.season_id,
          teamId: entry.team_id,
          divisionId: input.divisionId,
          previousDivisionId: from,
        },
        correlationId,
      });
      return this.entryViewById(trx, organizationId, id, now);
    });
  }

  /**
   * CMP-15: a pooled entry belongs to its division's pool (composite key of migration 0459); it
   * leaves the pool before it changes division, never through a raw key violation.
   */
  private async assertNotPooled(trx: Trx, organizationId: string, id: string): Promise<void> {
    const pooled = await trx
      .selectFrom('pool_entries')
      .select('pool_id')
      .where('organization_id', '=', organizationId)
      .where('team_entry_id', '=', id)
      .executeTakeFirst();
    if (!pooled) return;
    throw new DomainError(
      'INVALID_TRANSITION',
      'The entry is in a pool of its division; remove it from the pool before moving it.',
      { details: { code: 'ENTRY_IN_POOL', teamEntryId: id, poolId: pooled.pool_id } },
    );
  }

  /** SPK-COMP-004, SPK-FIX-001: the entry has no game of `divisionId` that is not called off. */
  private async assertNoGames(
    trx: Trx,
    organizationId: string,
    id: string,
    divisionId: string,
  ): Promise<void> {
    const { games } = await trx
      .selectFrom('fixtures')
      .select((eb) => eb.fn.countAll().as('games'))
      .where('organization_id', '=', organizationId)
      .where('division_id', '=', divisionId)
      .where('status', '<>', 'canceled')
      .where((eb) => eb.or([eb('home_entry_id', '=', id), eb('away_entry_id', '=', id)]))
      .executeTakeFirstOrThrow();
    if (Number(games) === 0) return;
    throw new DomainError(
      'INVALID_TRANSITION',
      'The team has games in its division, so it stays there. Games that are not played yet can be called off or replaced first.',
      { details: { code: 'ENTRY_HAS_GAMES', teamEntryId: id, divisionId, games: Number(games) } },
    );
  }

  async reject(
    principal: Principal,
    id: string,
    input: RejectTeamEntryInput,
    correlationId: string | null,
  ): Promise<TeamEntry> {
    const organizationId = organizationOf(principal);
    const now = this.clock.now();
    return this.uow.run(async ({ trx }) => {
      const context = await loadEntryContext(trx, organizationId, id, { forUpdate: true });
      if (!context) throw errors.protectedNotFound('team_entry');
      const { entry } = context;
      await this.authorization.require(principal, CompetitionActions.approveTeamEntry, {
        type: 'team_entry',
        id,
        organizationId,
      });
      assertExpectedRevision(input.expectedRevision, entry.revision);
      const next = TeamEntryMachine.next(entry.status, 'reject');
      await this.settleOpenOffer(trx, principal, entry, 'The entry was rejected.', correlationId);
      await trx
        .updateTable('team_entries')
        .set({
          status: next,
          rejected_at: now,
          rejected_by: json(snapshotActor(principal)),
          rejection_reason: input.reason,
          ...LEAVES_WAITING,
          revision: entry.revision + 1,
        })
        .where('organization_id', '=', organizationId)
        .where('id', '=', id)
        .where('revision', '=', entry.revision)
        .execute();
      await this.recordStatusChange(
        trx,
        principal,
        context,
        next,
        entry.division_id,
        input.reason,
        correlationId,
        CompetitionActions.approveTeamEntry.id,
      );
      return this.entryViewById(trx, organizationId, id, now);
    });
  }

  async withdraw(
    principal: Principal,
    id: string,
    input: WithdrawTeamEntryInput,
    correlationId: string | null,
  ): Promise<TeamEntry> {
    const organizationId = organizationOf(principal);
    const now = this.clock.now();
    return this.uow.run(async ({ trx }) => {
      const context = await loadEntryContext(trx, organizationId, id, { forUpdate: true });
      if (!context) throw errors.protectedNotFound('team_entry');
      const { entry } = context;
      await this.authorization.require(principal, CompetitionActions.withdrawTeamEntry, {
        type: 'team_entry',
        id,
        organizationId,
        teamEntryId: id,
        protected: true,
      });
      assertExpectedRevision(input.expectedRevision, entry.revision);
      const next = TeamEntryMachine.next(entry.status, 'withdraw');
      // SPK-COMP-006: a captain may withdraw a waiting team; its open offer, if any, is closed
      // with it, which frees the place the offer held.
      await this.settleOpenOffer(trx, principal, entry, 'The entry was withdrawn.', correlationId);
      await trx
        .updateTable('team_entries')
        .set({
          status: next,
          withdrawn_at: now,
          withdrawn_by: json(snapshotActor(principal)),
          withdrawal_reason: input.reason,
          ...LEAVES_WAITING,
          revision: entry.revision + 1,
        })
        .where('organization_id', '=', organizationId)
        .where('id', '=', id)
        .where('revision', '=', entry.revision)
        .execute();
      await this.recordStatusChange(
        trx,
        principal,
        context,
        next,
        entry.division_id,
        input.reason,
        correlationId,
        CompetitionActions.withdrawTeamEntry.id,
      );
      return this.entryViewById(trx, organizationId, id, now);
    });
  }

  /** The division's places with its row locked (the lock every placement and offer takes). */
  private async lockedDivisionPlaces(
    trx: Trx,
    organizationId: string,
    entry: Selectable<TeamEntriesTable>,
    divisionId: string,
  ): Promise<DivisionPlaces> {
    const places = await divisionPlaces(trx, organizationId, entry.season_id, divisionId, {
      forUpdate: true,
    });
    if (!places) throw errors.notFound('division', divisionId);
    return places;
  }

  /**
   * SPK-COMP-006 (proposed amendment PA-10): moves an applied entry without a place onto the
   * waiting list of `divisionId` (null: of the season). The caller holds the entry's row lock, has
   * authorized the actor and has checked the capability. A waiting entry keeps its order from this
   * instant, holds no place and owes nothing (checks of migration 0467).
   */
  async moveToWaiting(
    trx: Trx,
    principal: Principal,
    context: EntryContext,
    divisionId: string | null,
    reason: string | null,
    correlationId: string | null,
    cause: 'staff' | 'division_full',
  ): Promise<TeamEntry> {
    const { entry } = context;
    const organizationId = entry.organization_id;
    const now = this.clock.now();
    const next = TeamEntryMachine.next(entry.status, 'wait');
    if (entry.division_id !== null) {
      throw new DomainError(
        'INVALID_TRANSITION',
        'The entry holds a place in a division; a waiting entry holds none.',
        { details: { code: 'ENTRY_HAS_PLACE', teamEntryId: entry.id } },
      );
    }
    if (entry.financial_status_ref !== null) {
      throw new DomainError(
        'INVALID_TRANSITION',
        'An obligation is recorded for this entry; a waiting entry owes nothing.',
        { details: { code: 'ENTRY_HAS_OBLIGATION', teamEntryId: entry.id } },
      );
    }
    await trx
      .updateTable('team_entries')
      .set({
        status: next,
        waiting_since: now,
        waiting_division_id: divisionId,
        revision: entry.revision + 1,
      })
      .where('organization_id', '=', organizationId)
      .where('id', '=', entry.id)
      .where('revision', '=', entry.revision)
      .execute();
    await this.recordStatusChange(
      trx,
      principal,
      context,
      next,
      null,
      reason,
      correlationId,
      CompetitionActions.waitTeamEntry.id,
      { waitingDivisionId: divisionId, cause },
    );
    // QA M-5: the move changes no money. Players who joined while the entry was applied keep
    // their confirmed registrations and uniform orders, so the answer says how many there are and
    // the finance queue gets one exception to decide what happens to them (counts, never names).
    const commitments = await this.playerCommitments.commitmentsOfEntry(
      organizationId,
      entry.id,
      trx,
    );
    if (commitments && commitments.confirmedRegistrations + commitments.uniformOrders > 0) {
      await this.exceptions.raise(trx, {
        organizationId,
        category: WAITING_ENTRY_PLAYER_COMMITMENTS.category,
        severity: WAITING_ENTRY_PLAYER_COMMITMENTS.severity,
        title: `Team moved to the waiting list: ${plural(commitments.confirmedRegistrations, 'confirmed player registration')} and ${plural(commitments.uniformOrders, 'uniform order')} to decide`,
        affectedType: 'team_entry',
        affectedId: entry.id,
        ownerQueue: WAITING_ENTRY_PLAYER_COMMITMENTS.ownerQueue,
        dedupeKey: `waiting_entry_player_commitments:${entry.id}`,
        details: {
          teamEntryId: entry.id,
          seasonId: entry.season_id,
          waitingDivisionId: divisionId,
          cause,
          confirmedRegistrations: commitments.confirmedRegistrations,
          uniformOrders: commitments.uniformOrders,
        },
      });
    }
    return {
      ...(await this.entryViewById(trx, organizationId, entry.id, now)),
      playerCommitments: commitments,
    };
  }

  /**
   * SPK-COMP-006: closes the open place offer of a waiting entry that is leaving the list by
   * withdrawal or rejection (the database refuses the status change otherwise). No-op for an
   * entry that is not waiting or has no open offer.
   */
  private async settleOpenOffer(
    trx: Trx,
    principal: Principal,
    entry: Selectable<TeamEntriesTable>,
    reason: string,
    correlationId: string | null,
  ): Promise<void> {
    if (entry.status !== 'waiting') return;
    const offer = await openOfferOf(trx, entry.organization_id, entry.id, { forUpdate: true });
    if (!offer) return;
    const status = TeamEntryPlaceOfferMachine.next(offer.status, 'withdraw');
    await trx
      .updateTable('team_entry_place_offers')
      .set({
        status,
        resolved_at: this.clock.now(),
        resolved_by: json(snapshotActor(principal)),
        resolution_reason: reason,
        revision: offer.revision + 1,
      })
      .where('organization_id', '=', entry.organization_id)
      .where('id', '=', offer.id)
      .where('revision', '=', offer.revision)
      .execute();
    await this.audit.record(trx, {
      organizationId: entry.organization_id,
      actor: principal,
      action: CompetitionActions.withdrawTeamPlaceOffer.id,
      targetType: 'team_entry_place_offer',
      targetId: offer.id,
      beforeRevision: offer.revision,
      afterRevision: offer.revision + 1,
      reason,
      correlationId,
      details: { status, teamEntryId: entry.id, divisionId: offer.division_id },
    });
    await this.outbox.enqueue(trx, CompetitionEvents.teamPlaceOfferResolved, {
      organizationId: entry.organization_id,
      aggregateType: 'team_entry',
      aggregateId: entry.id,
      payload: {
        offerId: offer.id,
        teamEntryId: entry.id,
        seasonId: entry.season_id,
        divisionId: offer.division_id,
        status: 'withdrawn',
      },
      correlationId,
    });
  }

  private async recordStatusChange(
    trx: Trx,
    principal: Principal,
    context: EntryContext,
    status: TeamEntry['status'],
    divisionId: string | null,
    reason: string | null,
    correlationId: string | null,
    action: string,
    extra: Record<string, unknown> = {},
  ): Promise<void> {
    const { entry } = context;
    await this.audit.record(trx, {
      organizationId: entry.organization_id,
      actor: principal,
      action,
      targetType: 'team_entry',
      targetId: entry.id,
      beforeRevision: entry.revision,
      afterRevision: entry.revision + 1,
      reason,
      correlationId,
      details: { status, previousStatus: entry.status, divisionId, ...extra },
    });
    await this.outbox.enqueue(trx, CompetitionEvents.teamEntryStatusChanged, {
      organizationId: entry.organization_id,
      aggregateType: 'team_entry',
      aggregateId: entry.id,
      payload: {
        teamEntryId: entry.id,
        seasonId: entry.season_id,
        teamId: entry.team_id,
        status,
        previousStatus: entry.status,
        divisionId,
        reason,
      },
      correlationId,
    });
  }

  // -------------------------------------------------------------------------------------------
  // Reads
  // -------------------------------------------------------------------------------------------
  /**
   * SPK-COMP-004, SPK-UX-006: the applied entries waiting for a decision in seasons that are not
   * over, oldest application first, for the staff who decide them. Someone who decides in some
   * facilities only is not counted a team placed in a division of another one; an entry without a
   * division, or in a division without a facility, waits for every league manager. `facilityIds`
   * narrows the list the same way to some facilities.
   */
  async listAwaitingDecision(
    principal: Principal,
    query: { limit: number; facilityIds?: readonly string[] },
  ): Promise<Page<AwaitingEntry>> {
    const organizationId = organizationOf(principal);
    await this.authorization.require(principal, CompetitionActions.approveTeamEntry, {
      type: 'team_entry',
      organizationId,
    });
    const scope = staffFacilityScope(principal, CompetitionActions.approveTeamEntry.staffRoles);
    let q = executorFor(this.db)
      .selectFrom('team_entries as e')
      .innerJoin('seasons as s', (j) =>
        j.onRef('s.organization_id', '=', 'e.organization_id').onRef('s.id', '=', 'e.season_id'),
      )
      .innerJoin('teams as t', (j) =>
        j.onRef('t.organization_id', '=', 'e.organization_id').onRef('t.id', '=', 'e.team_id'),
      )
      .leftJoin('divisions as d', (j) =>
        j.onRef('d.organization_id', '=', 'e.organization_id').onRef('d.id', '=', 'e.division_id'),
      )
      .select([
        'e.id',
        'e.season_id',
        'e.applied_at',
        't.name as team_name',
        's.name as season_name',
        'd.facility_id',
      ])
      .where('e.organization_id', '=', organizationId)
      .where('e.status', '=', 'applied')
      .where('s.status', 'in', ['draft', 'open', 'active'])
      .orderBy('e.applied_at')
      .orderBy('e.id')
      .limit(query.limit);
    for (const facilities of [scope, query.facilityIds ?? null]) {
      if (facilities === null) continue;
      q = q.where((eb) =>
        eb.or([
          eb('d.facility_id', 'is', null),
          ...(facilities.length > 0 ? [eb('d.facility_id', 'in', [...facilities])] : []),
        ]),
      );
    }
    const rows = await q.execute();
    return {
      items: rows.map((r) => ({
        id: r.id,
        seasonId: r.season_id,
        teamName: r.team_name,
        seasonName: r.season_name,
        facilityId: r.facility_id,
        appliedAt: r.applied_at.toISOString(),
      })),
      nextCursor: null,
    };
  }

  async list(principal: Principal, query: ListTeamEntriesQuery): Promise<TeamEntry[]> {
    const organizationId = organizationOf(principal);
    await this.authorization.require(principal, CompetitionActions.listTeamEntries, {
      type: 'team_entry',
      organizationId,
    });
    const now = this.clock.now();
    let q = this.db
      .selectFrom('team_entries')
      .selectAll()
      .where('organization_id', '=', organizationId)
      .where('season_id', '=', query.seasonId)
      .orderBy('applied_at')
      .orderBy('id');
    if (query.divisionId) q = q.where('division_id', '=', query.divisionId);
    if (query.status) q = q.where('status', '=', query.status);
    const rows = await q.execute();
    const out: TeamEntry[] = [];
    for (const row of rows) {
      const context = await loadEntryContext(this.db, organizationId, row.id);
      if (context) out.push(await this.entryView(this.db, context, now));
    }
    return out;
  }

  /** Captain workspace (SPK-CAP-001/002): readiness indicators, never private family details. */
  async getWorkspace(principal: Principal, id: string): Promise<TeamEntryWorkspace> {
    const organizationId = organizationOf(principal);
    const db = this.db;
    const context = await loadEntryContext(db, organizationId, id);
    if (!context) throw errors.protectedNotFound('team_entry');
    const now = this.clock.now();
    const playing = await rosterRowsEffectiveAt(db, organizationId, id, now);
    const roleRows = await effectiveRoles(db, organizationId, id, now);
    const viewer = await this.viewerOf(principal, context, playing, roleRows, now);

    const pending = await db
      .selectFrom('roster_memberships')
      .selectAll()
      .where('organization_id', '=', organizationId)
      .where('team_entry_id', '=', id)
      .where('status', 'in', ['invited', 'requested'])
      .where('effective_to', 'is', null)
      .orderBy('effective_from')
      .execute();
    const roster = await this.rosterMembers(db, context, [...playing, ...pending], now);
    const counts = countRoster(playing);
    const { rules } = context;
    const eligiblePlayers = roster.filter(
      (m) => statusOf(m) !== null && m.eligibility?.status === 'eligible',
    ).length;
    const ineligible = roster.filter(
      (m) => statusOf(m) !== null && m.eligibility?.status === 'ineligible',
    );
    const unknown = roster.filter(
      (m) => statusOf(m) !== null && m.eligibility?.status === 'unknown',
    );

    const [pendingInvitations, pendingJoinRequests] = await Promise.all([
      db
        .selectFrom('team_invitations')
        .selectAll()
        .where('organization_id', '=', organizationId)
        .where('team_entry_id', '=', id)
        .where('status', '=', 'pending')
        .orderBy('created_at')
        .execute(),
      db
        .selectFrom('join_requests')
        .selectAll()
        .where('organization_id', '=', organizationId)
        .where('team_entry_id', '=', id)
        .where('status', '=', 'pending')
        .orderBy('created_at')
        .execute(),
    ]);

    const issues: TeamEntryWorkspace['readiness']['issues'] = [];
    if (context.entry.status === 'waiting') {
      // SPK-COMP-006: a waiting team is neither refused nor placed; staff offer it a freed place.
      issues.push({
        code: 'entry_waiting',
        severity: 'blocking',
        message: 'The team is waiting for a place.',
        responsibleRole: 'league_manager',
        requiredAction: 'Offer the team a place when one opens.',
      });
    } else if (context.entry.status !== 'approved') {
      issues.push({
        code: context.entry.status === 'applied' ? 'entry_not_approved' : 'entry_not_active',
        severity: 'blocking',
        message: `The entry is ${context.entry.status}.`,
        responsibleRole: 'league_manager',
        requiredAction:
          context.entry.status === 'applied' ? 'Approve the entry.' : 'Create a new entry.',
      });
    }
    // R2-JOURNEYS-05 (SPK-COMP-004): the financial status comes from finance's obligations for the
    // entry, not from whether a reference was recorded; its details only for a viewer who may read
    // the team obligation (SPK-CAP-002).
    const financialIssue = financialIssueOf(
      context.entry.financial_status_ref,
      await this.financialStatusOf(organizationId, id),
      await this.financialAudienceOf(principal, context),
    );
    if (financialIssue) issues.push(financialIssue);
    if (counts.limited < rules.rosterMin) {
      issues.push({
        code: 'roster_below_minimum',
        severity: 'blocking',
        message: `${counts.limited} of the required ${rules.rosterMin} players are on the roster.`,
        responsibleRole: 'captain',
        requiredAction: `Add ${rules.rosterMin - counts.limited} more eligible player(s).`,
      });
    }
    if (ineligible.length > 0) {
      issues.push({
        code: 'ineligible_players',
        severity: 'warning',
        message: `${ineligible.length} roster player(s) are currently ineligible.`,
        responsibleRole: 'captain',
        requiredAction: 'Resolve the listed reasons or remove the players.',
      });
    }
    if (unknown.length > 0) {
      issues.push({
        code: 'eligibility_unknown',
        severity: 'unknown',
        message: `${unknown.length} roster player(s) have incomplete records for eligibility.`,
        responsibleRole: 'front_desk',
        requiredAction: 'Complete the person records (for example the date of birth).',
      });
    }
    if (pendingJoinRequests.length > 0) {
      issues.push({
        code: 'join_requests_pending',
        severity: 'info',
        message: `${pendingJoinRequests.length} join request(s) await a decision.`,
        responsibleRole: 'captain',
        requiredAction: 'Approve or decline the requests.',
      });
    }

    const viewerRoles = principal.personId
      ? roleRows.filter((r) => r.person_id === principal.personId).map((r) => r.role)
      : [];
    return {
      entry: await this.entryView(db, context, now),
      team: toTeam(context.team),
      season: {
        id: context.season.id,
        name: context.season.name,
        status: context.season.status,
        startsOn: context.season.starts_on,
        endsOn: context.season.ends_on,
      },
      division: context.division ? { id: context.division.id, name: context.division.name } : null,
      ruleSet: {
        id: context.ruleSet.id,
        name: context.ruleSet.name,
        version: context.ruleSet.version,
      },
      roles: roleRows.map(toTeamRole),
      roster: viewer.canManage ? roster : await this.asTeammateSees(db, principal, roster),
      readiness: {
        approval: context.entry.status,
        financialStatusRef: context.entry.financial_status_ref,
        rosterCount: counts.limited,
        rosterMin: rules.rosterMin,
        rosterMax: rules.rosterMax,
        rosterComplete: counts.limited >= rules.rosterMin && counts.limited <= rules.rosterMax,
        eligiblePlayers,
        pendingInvitations: pendingInvitations.length,
        pendingJoinRequests: pendingJoinRequests.length,
        issues,
      },
      // CMP-02: null when the viewer may not see them, [] when there are none.
      pendingInvitations: viewer.canManage ? pendingInvitations.map(toTeamInvitation) : null,
      pendingJoinRequests: viewer.canManage ? pendingJoinRequests.map(toJoinRequest) : null,
      upcomingFixtures: await this.upcomingFixtures(db, context, principal, counts.total, now),
      waiting: await waitingViewOf(db, context.entry),
      viewer: {
        roles: viewerRoles,
        actingAsCaptain:
          viewerRoles.includes('captain') ||
          (viewerRoles.includes('co_captain') && rules.roster.coCaptainMayActAsCaptain === true),
        availableActions: await this.availableActions(principal, context),
      },
    };
  }

  /**
   * R2-JOURNEYS-05: the entry's financial status from finance (`FINANCIAL_CONDITIONS_PORT`). A
   * finance implementation that does not answer it, or that fails, is reported as `unknown`, never
   * as clear (as a readiness check that throws is reported, SPK-READY-002).
   */
  private async financialStatusOf(
    organizationId: string,
    teamEntryId: string,
  ): Promise<TeamEntryFinancialStatus> {
    const ask = this.finance.entryFinancialStatus;
    if (!ask) {
      return {
        status: 'unknown',
        explanation: 'finance does not report team entry obligations to competition yet',
      };
    }
    try {
      return await ask(organizationId, teamEntryId);
    } catch (error) {
      this.logger.warn(
        `entry financial status failed for team entry ${teamEntryId}: ${(error as Error).message}`,
      );
      return { status: 'unknown', explanation: 'the finance check failed' };
    }
  }

  /**
   * R2-JOURNEYS-05 (SPK-CAP-002): how much of the financial status the viewer sees. Amounts and
   * the due date follow finance's read rule for the team obligation (`READ_TEAM_OBLIGATION_ACTION`),
   * not the workspace's: a rostered member, a guardian of a child player or a coach opens the
   * workspace but not the obligation. The due date is shown in the time zone of the division's
   * facility (SPK-SCHED-008).
   */
  private async financialAudienceOf(
    principal: Principal,
    context: EntryContext,
  ): Promise<FinancialIssueAudience> {
    const organizationId = context.entry.organization_id;
    const decision = await this.authorization.decide(principal, READ_TEAM_OBLIGATION_ACTION, {
      type: 'obligation',
      organizationId,
      teamEntryId: context.entry.id,
      protected: true,
    });
    const facilityId = context.division?.facility_id ?? null;
    const facility = facilityId
      ? (await this.facilities.describe(organizationId, [facilityId], this.db)).get(facilityId)
      : undefined;
    return {
      readsObligation: decision.allowed,
      // R3-TRACE-A-01: staff who read the workspace through a staff role, not every staff kind.
      staff: await staffAuthority(this.authorization, principal, CompetitionActions.readTeamEntry, {
        organizationId,
        facilityId,
      }),
      timezone: facility?.timezone ?? null,
    };
  }

  /** CMP-02: the workspace commands the kernel allows the viewer on this entry in its state. */
  private async availableActions(principal: Principal, context: EntryContext): Promise<string[]> {
    const organizationId = context.entry.organization_id;
    const target = {
      type: 'team_entry',
      id: context.entry.id,
      organizationId,
      teamEntryId: context.entry.id,
    };
    const out: string[] = [];
    for (const { action, when } of WORKSPACE_ACTIONS) {
      if (!when(context)) continue;
      const decision = await this.authorization.decide(principal, action, target);
      if (decision.allowed) out.push(action.id);
    }
    return out;
  }

  /**
   * Who may see an entry: staff in scope, an effective role holder, a current roster player, or a
   * guardian holding `view` over a child on the roster. Anyone else gets not-found (§4.10).
   */
  async viewerOf(
    principal: Principal,
    context: EntryContext,
    playing: RosterRow[],
    roleRows: Awaited<ReturnType<typeof effectiveRoles>>,
    now: Date,
  ): Promise<EntryViewer> {
    const organizationId = context.entry.organization_id;
    const id = context.entry.id;
    const base = { type: 'team_entry', id, organizationId, teamEntryId: id, protected: true };
    const direct = await this.authorization.decide(
      principal,
      CompetitionActions.readTeamEntry,
      base,
    );
    if (direct.allowed) {
      // R3-TRACE-A-01 (SPK-CAP-002): a viewer manages the entry through a staff role that reads
      // it, or as its captain or co-captain; an official or scheduler who is only a roster member
      // is an ordinary member here.
      const canManage =
        (await staffAuthority(this.authorization, principal, CompetitionActions.readTeamEntry, {
          organizationId,
          facilityId: context.division?.facility_id,
        })) ||
        (principal.personId !== null &&
          (await this.teamAuthority.hasTeamRole(
            organizationId,
            principal.personId,
            id,
            'co_captain',
          )));
      return { canManage };
    }
    if (!principal.personId) throw errors.protectedNotFound('team_entry');
    const personId = principal.personId;
    const rosterPersons = new Set<string>([
      ...playing.map((r) => r.person_id),
      ...roleRows.filter((r) => isEffective(r, now)).map((r) => r.person_id),
    ]);
    if (rosterPersons.has(personId)) {
      const self = await this.authorization.decide(principal, CompetitionActions.readTeamEntry, {
        ...base,
        subjectPersonIds: [personId],
      });
      if (self.allowed) return { canManage: false };
    }
    for (const subject of rosterPersons) {
      if (subject === personId) continue;
      const person = await this.people.loadPerson(this.db, organizationId, subject);
      if (!person || person.kind !== 'child') continue;
      const guardian = await this.authorization.decide(
        principal,
        CompetitionActions.readTeamEntry,
        {
          ...base,
          subjectPersonIds: [subject],
        },
      );
      if (guardian.allowed) return { canManage: false };
    }
    throw errors.protectedNotFound('team_entry');
  }

  /**
   * The roster as an ordinary member or a family sees it (`teammateView`). The other children on
   * the team are named by `nameForOthers`; a guardian reads their own child's full name (§4.14).
   */
  async asTeammateSees(
    db: Reader,
    principal: Principal,
    members: readonly RosterMember[],
  ): Promise<RosterMember[]> {
    const organizationId = organizationOf(principal);
    const out: RosterMember[] = [];
    for (const member of members) {
      const seen = teammateView(member, principal.personId);
      if (member.personKind === 'child') {
        const own = await this.authorization.decide(principal, CompetitionActions.readTeamEntry, {
          type: 'person',
          id: member.personId,
          organizationId,
          subjectPersonIds: [member.personId],
          protected: true,
        });
        const person = own.allowed
          ? null
          : await this.people.loadPerson(db, organizationId, member.personId);
        if (person) seen.displayName = nameForOthers(person);
      }
      out.push(seen);
    }
    return out;
  }

  /** Roster rows as members with readiness indicators (codes only, no private details). */
  async rosterMembers(
    db: Reader,
    context: EntryContext,
    rows: RosterRow[],
    at: Date,
    options: { evaluate?: boolean } = {},
  ): Promise<RosterMember[]> {
    const evaluate = options.evaluate ?? true;
    const out: RosterMember[] = [];
    const open = rows.filter((row) => statusAt(row) !== null || row.effective_to === null);
    const waivers =
      evaluate && open.length > 0
        ? await this.forms.waiversSigned?.(
            context.entry.organization_id,
            {
              registrationOfferingRef: context.season.registration_offering_ref,
              personIds: [...new Set(open.map((row) => row.person_id))],
              at,
            },
            db.isTransaction ? (db as Trx) : undefined,
          )
        : null;
    for (const row of rows) {
      const person = await this.people.loadPerson(db, context.entry.organization_id, row.person_id);
      const status = statusAt(row);
      let indicator: RosterMember['eligibility'] = null;
      if (evaluate && status && person) {
        const evaluation = await this.eligibility.evaluateInContext(
          db,
          context,
          row.person_id,
          at,
          {
            membershipStatus: status,
            existingMembership: true,
            actorIsStaff: true,
          },
        );
        // SPK-CAP-001: a season that is over is not something a captain can put right for a player.
        const reasons = evaluation.reasons.filter((r) => r.code !== 'season_closed');
        indicator = indicatorOf({
          ...evaluation,
          reasons,
          eligible: reasons.every((r) => r.severity === 'warning' || r.severity === 'info'),
        });
      }
      out.push(
        toRosterMember(
          row,
          // §4.14: only a record deleted on request is not found here.
          person ?? { given_name: 'Removed', family_name: 'person', kind: 'adult' },
          indicator,
          row.removed_at === null ? (waivers?.get(row.person_id) ?? null) : null,
        ),
      );
    }
    return out;
  }

  private async upcomingFixtures(
    db: Reader,
    context: EntryContext,
    principal: Principal,
    rosterSize: number,
    now: Date,
  ): Promise<TeamEntryWorkspace['upcomingFixtures']> {
    const organizationId = context.entry.organization_id;
    const id = context.entry.id;
    const rows = await db
      .selectFrom('fixtures')
      .selectAll()
      .where('organization_id', '=', organizationId)
      .where((eb) => eb.or([eb('home_entry_id', '=', id), eb('away_entry_id', '=', id)]))
      // A game called off that was still to come stays listed, as canceled, so the family sees
      // what happened to it instead of it vanishing (family walkthrough issue 40; SPK-COMMS-005).
      .where('status', 'in', ['unscheduled', 'scheduled', 'postponed', 'canceled'])
      .where((eb) =>
        eb.or([
          eb.and([eb('scheduled_start', 'is', null), eb('status', '!=', 'canceled')]),
          eb('scheduled_start', '>=', now),
        ]),
      )
      .orderBy(sql`scheduled_start asc nulls last`)
      .orderBy('id')
      .limit(WORKSPACE_UPCOMING_FIXTURES)
      .execute();
    const out: TeamEntryWorkspace['upcomingFixtures'] = [];
    for (const row of rows) {
      const side = row.home_entry_id === id ? 'home' : 'away';
      const opponentId = side === 'home' ? row.away_entry_id : row.home_entry_id;
      let opponent: { entryId: string; teamName: string } | null = null;
      if (opponentId) {
        const team = await db
          .selectFrom('team_entries')
          .innerJoin('teams', (join) =>
            join
              .onRef('teams.organization_id', '=', 'team_entries.organization_id')
              .onRef('teams.id', '=', 'team_entries.team_id'),
          )
          .select('teams.name')
          .where('team_entries.organization_id', '=', organizationId)
          .where('team_entries.id', '=', opponentId)
          .executeTakeFirst();
        opponent = { entryId: opponentId, teamName: team?.name ?? 'Unknown team' };
      }
      const { summary, mine } = await this.availabilityOf(
        db,
        organizationId,
        row,
        id,
        rosterSize,
        principal.personId,
        row.scheduled_start ? new Date(row.scheduled_start) : null,
      );
      out.push({
        fixture: toFixture(row),
        side,
        opponent,
        availability: summary,
        myResponse: mine,
      });
    }
    return out;
  }

  /** RSVP summary for one side of a fixture (SPK-CAP-003): responses plus the players who have not answered. */
  async availabilityOf(
    db: Reader,
    organizationId: string,
    fixture: { id: string; scheduled_start: Date | string | null },
    teamEntryId: string,
    rosterSize: number,
    personId: string | null,
    startsAt: Date | null,
  ): Promise<{
    summary: AvailabilitySummary;
    mine: TeamEntryWorkspace['upcomingFixtures'][number]['myResponse'];
  }> {
    const answers = await db
      .selectFrom('availability_responses')
      .select(['person_id', 'state', ...ANSWERED_FOR])
      .where('organization_id', '=', organizationId)
      .where('fixture_id', '=', fixture.id)
      .where('team_entry_id', '=', teamEntryId)
      .execute();
    // SPK-AT-013: a suspended player counts as not available, whatever they answered.
    const suspended = startsAt
      ? await this.eligibility.suspendedFrom(
          organizationId,
          teamEntryId,
          startsAt,
          answers.filter((r) => r.state !== 'no_response').map((r) => r.person_id),
        )
      : new Set<string>();
    return summarizeAnswers(answers, fixture.scheduled_start, rosterSize, personId, suspended);
  }

  async entryView(db: Reader, context: EntryContext, at: Date): Promise<TeamEntry> {
    return toTeamEntry(context.entry, await this.rosterFacts(db, context, at), context.team.name);
  }

  async entryViewById(
    db: Reader,
    organizationId: string,
    id: string,
    at: Date,
  ): Promise<TeamEntry> {
    const context = await loadEntryContext(db, organizationId, id);
    if (!context) throw errors.protectedNotFound('team_entry');
    return this.entryView(db, context, at);
  }

  async rosterFacts(db: Reader, context: EntryContext, at: Date): Promise<RosterFacts> {
    const rows = await rosterRowsEffectiveAt(
      db,
      context.entry.organization_id,
      context.entry.id,
      at,
    );
    const counts = countRoster(rows);
    return rosterFactsOf(counts.limited, context.rules);
  }

  // -------------------------------------------------------------------------------------------
  // Finance hook (TeamEntryQueryPort): finance records the obligation reference in its own
  // transaction (SPK-COMP-004 "financial status", R2-JOURNEYS-05).
  // -------------------------------------------------------------------------------------------
  async recordFinancialStatusRef(trx: Trx, input: RecordFinancialStatusRefInput): Promise<void> {
    const { organizationId, teamEntryId, correlationId } = input;
    const financialStatusRef = input.obligationId;
    const entry = await trx
      .selectFrom('team_entries')
      .select(['id', 'revision', 'financial_status_ref', 'status'])
      .where('organization_id', '=', organizationId)
      .where('id', '=', teamEntryId)
      .forUpdate()
      .executeTakeFirst();
    if (!entry) throw errors.notFound('team_entry', teamEntryId);
    if (entry.financial_status_ref === financialStatusRef) return;
    if (entry.status === 'waiting') {
      // SPK-COMP-006: a waiting entry owes nothing (check `team_entries_waiting_owes_nothing`).
      throw new DomainError(
        'INVALID_TRANSITION',
        'The team entry is waiting for a place and owes nothing until it accepts one.',
        { details: { code: 'ENTRY_WAITING', teamEntryId } },
      );
    }
    await trx
      .updateTable('team_entries')
      .set({ financial_status_ref: financialStatusRef, revision: entry.revision + 1 })
      .where('organization_id', '=', organizationId)
      .where('id', '=', teamEntryId)
      .where('revision', '=', entry.revision)
      .execute();
    await this.audit.record(trx, {
      organizationId,
      actor: input.actor,
      action: 'competition.record_financial_status',
      targetType: 'team_entry',
      targetId: teamEntryId,
      beforeRevision: entry.revision,
      afterRevision: entry.revision + 1,
      correlationId,
      details: { financialStatusRef, previousFinancialStatusRef: entry.financial_status_ref },
    });
  }

  // -------------------------------------------------------------------------------------------
  // TeamEntryQueryPort
  // -------------------------------------------------------------------------------------------
  /**
   * CMP-01, IF-15 (SPK-PLACE-001): the season whose `registration_offering_ref` names the catalog
   * offering, or null. When several seasons name it (a reused offering), the most recently created
   * one that is not archived answers.
   */
  async seasonForOffering(
    organizationId: string,
    offeringId: string,
    trx?: Trx,
  ): Promise<{ seasonId: string; competitionId: string } | null> {
    const row = await (trx ?? executorFor(this.db))
      .selectFrom('seasons')
      .select(['id', 'competition_id'])
      .where('organization_id', '=', organizationId)
      .where('registration_offering_ref', '=', offeringId)
      .orderBy(sql`case when status = 'archived' then 1 else 0 end`)
      .orderBy('created_at', 'desc')
      .orderBy('id', 'desc')
      .limit(1)
      .executeTakeFirst();
    return row ? { seasonId: row.id, competitionId: row.competition_id } : null;
  }

  /**
   * SPK-COMMS-009 (proposed amendment PA-05): the season's own facts with its competition's name,
   * or null for an unknown or cross-organization id. A read for modules that authorized their own
   * command (communications fills message placeholders and counts due times from it).
   */
  async findSeason(
    organizationId: string,
    seasonId: string,
    trx?: Trx,
  ): Promise<SeasonSummary | null> {
    const row = await (trx ?? executorFor(this.db))
      .selectFrom('seasons')
      .innerJoin('competitions', (join) =>
        join
          .onRef('competitions.organization_id', '=', 'seasons.organization_id')
          .onRef('competitions.id', '=', 'seasons.competition_id'),
      )
      .select([
        'seasons.id',
        'seasons.competition_id',
        'competitions.name as competition_name',
        'seasons.name',
        sql<string>`seasons.starts_on::text`.as('starts_on'),
        sql<string>`seasons.ends_on::text`.as('ends_on'),
        'seasons.registration_opens_at',
        'seasons.registration_closes_at',
        'seasons.status',
        'seasons.revision',
      ])
      .where('seasons.organization_id', '=', organizationId)
      .where('seasons.id', '=', seasonId)
      .executeTakeFirst();
    if (!row) return null;
    return {
      id: row.id,
      organizationId,
      competitionId: row.competition_id,
      competitionName: row.competition_name,
      name: row.name,
      startsOn: row.starts_on,
      endsOn: row.ends_on,
      registrationOpensAt: row.registration_opens_at ? new Date(row.registration_opens_at) : null,
      registrationClosesAt: row.registration_closes_at
        ? new Date(row.registration_closes_at)
        : null,
      status: row.status,
      revision: row.revision,
    };
  }

  /**
   * CMP-01, IF-15: the people holding any of `roles` on the entry at `at` (half-open effectivity),
   * whether or not they also hold a roster row. Ordered by role, then person.
   */
  async roleHolders(
    organizationId: string,
    teamEntryId: string,
    roles: readonly TeamRoleValue[],
    at: Date,
    trx?: Trx,
  ): Promise<Array<{ personId: string; role: TeamRoleValue }>> {
    if (roles.length === 0) return [];
    const rows = await (trx ?? executorFor(this.db))
      .selectFrom('team_roles')
      .select(['person_id', 'role'])
      .where('organization_id', '=', organizationId)
      .where('team_entry_id', '=', teamEntryId)
      .where('role', 'in', [...roles])
      .where('effective_from', '<=', at)
      .where((eb) => eb.or([eb('effective_to', 'is', null), eb('effective_to', '>', at)]))
      .orderBy('role')
      .orderBy('person_id')
      .execute();
    return rows.map((r) => ({ personId: r.person_id, role: r.role }));
  }

  async findTeamEntry(
    organizationId: string,
    teamEntryId: string,
    trx?: Trx,
  ): Promise<TeamEntrySummary | null> {
    const context = await loadEntryContext(
      trx ?? executorFor(this.db),
      organizationId,
      teamEntryId,
    );
    if (!context) return null;
    return toTeamEntrySummary(context.entry, context.team, context.season.competition_id);
  }

  /**
   * SPK-COMP-006 (QA M-7): a division's own facts (its name is the operator's own text), or null
   * for an unknown or cross-organization id. A read: it writes nothing.
   */
  async findDivision(
    organizationId: string,
    divisionId: string,
    trx?: Trx,
  ): Promise<DivisionSummary | null> {
    const row = await (trx ?? executorFor(this.db))
      .selectFrom('divisions')
      .select(['id', 'season_id', 'name', 'facility_id'])
      .where('organization_id', '=', organizationId)
      .where('id', '=', divisionId)
      .executeTakeFirst();
    if (!row) return null;
    return {
      id: row.id,
      organizationId,
      seasonId: row.season_id,
      name: row.name,
      facilityId: row.facility_id,
    };
  }

  async listSeasonEntries(
    organizationId: string,
    seasonId: string,
    trx?: Trx,
  ): Promise<TeamEntrySummary[]> {
    const db = trx ?? executorFor(this.db);
    const rows = await db
      .selectFrom('team_entries')
      .innerJoin('teams', (join) =>
        join
          .onRef('teams.organization_id', '=', 'team_entries.organization_id')
          .onRef('teams.id', '=', 'team_entries.team_id'),
      )
      .innerJoin('seasons', (join) =>
        join
          .onRef('seasons.organization_id', '=', 'team_entries.organization_id')
          .onRef('seasons.id', '=', 'team_entries.season_id'),
      )
      .selectAll('team_entries')
      .select(['teams.name as team_name', 'seasons.competition_id as competition_id'])
      .where('team_entries.organization_id', '=', organizationId)
      .where('team_entries.season_id', '=', seasonId)
      .orderBy('team_entries.applied_at')
      .execute();
    return rows.map((r) => toTeamEntrySummary(r, { name: r.team_name }, r.competition_id));
  }

  async entriesOfPerson(
    organizationId: string,
    personId: string,
    at: Date,
    trx?: Trx,
  ): Promise<PersonEntryMembership[]> {
    const db = trx ?? executorFor(this.db);
    const memberships = await db
      .selectFrom('roster_memberships as rm')
      .innerJoin('team_entries as te', (join) =>
        join
          .onRef('te.organization_id', '=', 'rm.organization_id')
          .onRef('te.id', '=', 'rm.team_entry_id'),
      )
      .select(['rm.team_entry_id', 'te.season_id', 'rm.status', 'rm.status_before_removal'])
      .where('rm.organization_id', '=', organizationId)
      .where('rm.person_id', '=', personId)
      .where('rm.status', 'in', ['active', 'guest', 'substitute', 'removed'])
      .where('rm.effective_from', '<=', at)
      .where((eb) => eb.or([eb('rm.effective_to', 'is', null), eb('rm.effective_to', '>', at)]))
      .execute();
    const roles = await db
      .selectFrom('team_roles as tr')
      .innerJoin('team_entries as te', (join) =>
        join
          .onRef('te.organization_id', '=', 'tr.organization_id')
          .onRef('te.id', '=', 'tr.team_entry_id'),
      )
      .select(['tr.team_entry_id', 'te.season_id', 'tr.role'])
      .where('tr.organization_id', '=', organizationId)
      .where('tr.person_id', '=', personId)
      .where('tr.effective_from', '<=', at)
      .where((eb) => eb.or([eb('tr.effective_to', 'is', null), eb('tr.effective_to', '>', at)]))
      .execute();
    const byEntry = new Map<string, PersonEntryMembership>();
    for (const m of memberships) {
      const status =
        m.status === 'removed' ? m.status_before_removal : (m.status as RosterPlayingStatus);
      byEntry.set(m.team_entry_id, {
        teamEntryId: m.team_entry_id,
        seasonId: m.season_id,
        membershipStatus: status,
        roles: [],
      });
    }
    for (const r of roles) {
      const existing = byEntry.get(r.team_entry_id) ?? {
        teamEntryId: r.team_entry_id,
        seasonId: r.season_id,
        membershipStatus: null,
        roles: [],
      };
      existing.roles.push(r.role);
      byEntry.set(r.team_entry_id, existing);
    }
    return [...byEntry.values()];
  }
}

/** Columns cleared when an entry leaves the waiting list (check `team_entries_waiting_fact`). */
const LEAVES_WAITING = { waiting_since: null, waiting_division_id: null } as const;

/**
 * The refusal of a placement into a full division (§4.7 invariant 3). `occupied` counts the
 * applied and approved entries and the places held by open offers (SPK-COMP-006); the latter are
 * named only when there are any, so the answer without the waiting list is what it always was.
 */
export function divisionFull(places: DivisionPlaces): DomainError {
  return errors.capacityUnavailable('The division is full.', {
    divisionId: places.divisionId,
    capacity: places.capacity,
    occupied: places.placed + places.openOffers,
    ...(places.openOffers > 0 ? { heldByOffers: places.openOffers } : {}),
  });
}

export function rosterFactsOf(count: number, rules: RuleSetContent): RosterFacts {
  return { rosterCount: count, rosterMin: rules.rosterMin, rosterMax: rules.rosterMax };
}

/**
 * SPK-CAP-002 / SPK-DISC-004: what an ordinary teammate or guardian sees of a roster member. The
 * free-text removal reason (written by staff or captains) is never shown, and eligibility codes
 * such as `suspended` appear only on the viewer's own membership; whether a waiver is signed is
 * for whoever manages the roster. Staff and captains, who do, keep the full member.
 */
function teammateView(member: RosterMember, viewerPersonId: string | null): RosterMember {
  return {
    ...member,
    removalReason: null,
    eligibility:
      viewerPersonId !== null && member.personId === viewerPersonId ? member.eligibility : null,
    waiversSigned: null,
  };
}

/** Who reads the workspace's financial issue, and how much of it (R2-JOURNEYS-05). */
export interface FinancialIssueAudience {
  /** Finance lets the viewer read the team obligation: the count, amounts and due date are shown. */
  readsObligation: boolean;
  /** Staff: finance's explanation of an unknown status (an implementation detail) is shown. */
  staff: boolean;
  /** The facility time zone the due date is shown in; null when the entry has no facility. */
  timezone: string | null;
}

type WorkspaceIssue = TeamEntryWorkspace['readiness']['issues'][number];

/** An amount for people (SPK-PAY-001: minor units and currency, formatted by the Money helpers). */
export function moneyText(amountMinor: number, currency: string): string {
  try {
    return formatMoney(money(amountMinor, currency));
  } catch {
    return `${amountMinor} ${currency} (minor units)`;
  }
}

/** An instant as a facility-local date and time with the zone named (SPK-SCHED-008). */
export function localDateTime(iso: string, timezone: string | null): string {
  const instant = new Date(iso);
  if (!timezone) return `${instant.toISOString().slice(0, 16).replace('T', ' ')} UTC`;
  return new Intl.DateTimeFormat('en-US', {
    timeZone: timezone,
    month: 'short',
    day: 'numeric',
    year: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
    timeZoneName: 'short',
  }).format(instant);
}

/**
 * R2-JOURNEYS-05 (SPK-COMP-004, SPK-CAP-002, SPK-PAY-004): the workspace issue for the entry's
 * financial status, or null when finance reports every obligation settled. An open balance is a
 * warning, not a block: whether it affects play awaits the approved participation policy
 * (POL-017, DEC-056), which the message does not claim either way.
 *
 * The count, amounts and due date go only to a viewer who may read the team obligation
 * (`audience.readsObligation`); every other workspace viewer (a rostered member, a guardian, a
 * coach) gets the code, severity and owner with a message that names no amount, date or record.
 * Finance's explanation of an unknown status is shown to staff only.
 */
export function financialIssueOf(
  financialStatusRef: string | null,
  financial: TeamEntryFinancialStatus,
  audience: FinancialIssueAudience,
): WorkspaceIssue | null {
  if (financial.status === 'clear') return null;
  if (financial.status === 'outstanding') {
    if (!audience.readsObligation) {
      return {
        code: 'team_obligation_outstanding',
        severity: 'warning',
        message: 'The team has an open balance. The captain can see the amount and the due date.',
        responsibleRole: 'captain',
        requiredAction: 'The captain collects the remaining contributions or pays the balance.',
      };
    }
    const count = financial.openObligations;
    const amounts = financial.outstanding
      .map((o) => moneyText(o.amountMinor, o.currency))
      .join(' and ');
    const due = financial.nextDueAt
      ? `; the next payment is due ${localDateTime(financial.nextDueAt, audience.timezone)}`
      : '';
    return {
      code: 'team_obligation_outstanding',
      severity: 'warning',
      message: `${count} open team obligation${count === 1 ? '' : 's'} with ${amounts} outstanding${due}.`,
      responsibleRole: 'captain',
      requiredAction: 'Collect the remaining contributions or pay the balance.',
    };
  }
  const unknownIssue = (message: string, requiredAction: string): WorkspaceIssue => ({
    code: 'financial_status_unknown',
    severity: 'unknown',
    message,
    responsibleRole: 'finance_operator',
    requiredAction,
  });
  if (!audience.readsObligation) {
    return unknownIssue(
      "The team's financial status is not confirmed yet.",
      'Finance confirms the entry obligation.',
    );
  }
  if (financial.status === 'none') {
    return unknownIssue(
      financialStatusRef
        ? 'The obligation recorded for this entry was canceled; no other obligation is recorded.'
        : 'No financial obligation has been recorded for this entry yet.',
      'Finance records the entry obligation.',
    );
  }
  const base = financialStatusRef
    ? 'An obligation is recorded for this entry, but finance could not confirm whether it is settled'
    : 'No financial obligation is recorded for this entry, and finance could not confirm its obligations';
  return unknownIssue(
    audience.staff ? `${base} (${financial.explanation}).` : `${base}.`,
    'Finance confirms the entry obligation.',
  );
}

export function indicatorOf(
  evaluation: EligibilityEvaluation,
): NonNullable<RosterMember['eligibility']> {
  const blocking = evaluation.reasons.filter((r) => r.severity === 'blocking').length;
  const unknown = evaluation.reasons.filter((r) => r.severity === 'unknown').length;
  const warnings = evaluation.reasons.filter((r) => r.severity === 'warning').length;
  return {
    status: evaluation.eligible
      ? 'eligible'
      : blocking === 0 && unknown > 0
        ? 'unknown'
        : 'ineligible',
    blocking,
    warnings,
    codes: evaluation.reasons.map((r) => r.code),
  };
}

function statusOf(member: RosterMember): RosterPlayingStatus | null {
  if (member.status === 'removed') return member.statusBeforeRemoval;
  if (member.status === 'active' || member.status === 'guest' || member.status === 'substitute') {
    return member.status;
  }
  return null;
}

function isEffective(
  row: { effective_from: Date | string; effective_to: Date | string | null },
  at: Date,
): boolean {
  const from = new Date(row.effective_from).getTime();
  const to =
    row.effective_to === null ? Number.POSITIVE_INFINITY : new Date(row.effective_to).getTime();
  return from <= at.getTime() && at.getTime() < to;
}

function plural(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? '' : 's'}`;
}

export { rolesByPerson };
