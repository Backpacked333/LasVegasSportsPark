import type {
  EligibilityEvaluation,
  EligibilitySeverity,
  FixtureStatus,
  Principal,
  RosterPlayingStatus,
  SeasonStatus,
  TeamEntryStatus,
  TeamRoleValue,
} from '@sportspark/contracts';
import type { Trx } from '../../kernel';

/**
 * Ports other modules call (README "Ports"). Reads take the organization explicitly and an
 * optional transaction; without one they read through the caller's active transaction when
 * inside a command, else the root database. They return identifiers and readiness facts only;
 * names, dates of birth and contacts come from the identity module when authorized (§4.14).
 */

export interface TeamEntrySummary {
  id: string;
  organizationId: string;
  seasonId: string;
  competitionId: string;
  divisionId: string | null;
  teamId: string;
  teamName: string;
  status: TeamEntryStatus;
  financialStatusRef: string | null;
  eligibilityStatus: string;
  revision: number;
}

/**
 * A season's own facts for a module that already authorized its command (SPK-COMMS-009, proposed
 * amendment PA-05: communications fills message placeholders and counts due times from them).
 * Dates are the season's calendar dates (`YYYY-MM-DD`); the names are the operator's own text.
 */
export interface SeasonSummary {
  id: string;
  organizationId: string;
  competitionId: string;
  competitionName: string;
  name: string;
  startsOn: string;
  endsOn: string;
  registrationOpensAt: Date | null;
  registrationClosesAt: Date | null;
  status: SeasonStatus;
  revision: number;
}

/**
 * A division's own facts (SPK-COMP-006, QA M-7: a notice to a captain names the division a place
 * was offered in). The name is the operator's own text; `facilityId` is null when the division
 * names no facility.
 */
export interface DivisionSummary {
  id: string;
  organizationId: string;
  seasonId: string;
  name: string;
  facilityId: string | null;
}

export interface PersonEntryMembership {
  teamEntryId: string;
  seasonId: string;
  membershipStatus: RosterPlayingStatus | null;
  roles: TeamRoleValue[];
}

/** R2-JOURNEYS-05: finance names the obligation it recorded with the entry as debtor. */
export interface RecordFinancialStatusRefInput {
  organizationId: string;
  teamEntryId: string;
  obligationId: string;
  /** The finance actor whose command created the obligation (audited). */
  actor: Principal;
  correlationId: string | null;
}

/**
 * Team entry reads, plus the one write finance makes here: `recordFinancialStatusRef`, called
 * inside finance's transaction when it creates an obligation whose debtor is a team entry.
 */
export interface TeamEntryQueryPort {
  findTeamEntry(
    organizationId: string,
    teamEntryId: string,
    trx?: Trx,
  ): Promise<TeamEntrySummary | null>;
  listSeasonEntries(
    organizationId: string,
    seasonId: string,
    trx?: Trx,
  ): Promise<TeamEntrySummary[]>;
  /**
   * SPK-COMMS-009 (proposed amendment PA-05): the season's own facts, or null for an unknown or
   * cross-organization id. A read: it writes nothing.
   */
  findSeason(organizationId: string, seasonId: string, trx?: Trx): Promise<SeasonSummary | null>;
  /**
   * SPK-COMP-006 (QA M-7): a division's own facts, or null for an unknown or cross-organization
   * id. A read: it writes nothing.
   */
  findDivision(
    organizationId: string,
    divisionId: string,
    trx?: Trx,
  ): Promise<DivisionSummary | null>;
  /** Entries a person is effectively on (roster or role) at the instant. */
  entriesOfPerson(
    organizationId: string,
    personId: string,
    at: Date,
    trx?: Trx,
  ): Promise<PersonEntryMembership[]>;
  /**
   * CMP-01, IF-15: the season whose registration offering is `offeringId`, or null (the caller then
   * has no season: seasonId null).
   */
  seasonForOffering(
    organizationId: string,
    offeringId: string,
    trx?: Trx,
  ): Promise<{ seasonId: string; competitionId: string } | null>;
  /**
   * CMP-01, IF-15: the people holding any of `roles` on the entry at `at`, with or without a roster
   * row ([] means roster-only audiences).
   */
  roleHolders(
    organizationId: string,
    teamEntryId: string,
    roles: readonly TeamRoleValue[],
    at: Date,
    trx?: Trx,
  ): Promise<Array<{ personId: string; role: TeamRoleValue }>>;
  /**
   * R2-JOURNEYS-05 (SPK-COMP-004): records `obligationId` as the entry's `financialStatusRef`
   * (the latest obligation finance recorded for it), in the caller's transaction, with audit and a
   * revision bump; a repeat with the same obligation changes nothing. NOT_FOUND for an entry
   * outside the organization. The entry's financial status itself is read from finance through
   * `FINANCIAL_CONDITIONS_PORT.entryFinancialStatus`, never from this reference alone.
   */
  recordFinancialStatusRef(trx: Trx, input: RecordFinancialStatusRefInput): Promise<void>;
}
export const TEAM_ENTRY_QUERY_PORT = Symbol('TEAM_ENTRY_QUERY_PORT');

export interface EffectiveRosterMember {
  membershipId: string;
  personId: string;
  status: RosterPlayingStatus;
  jerseyNumber: number | null;
  effectiveFrom: Date;
  effectiveTo: Date | null;
  roles: TeamRoleValue[];
}

/** A player of a league game: the team, and whether they may play (never why, SPK-DISC-004). */
export interface GamePlayer {
  personId: string;
  teamName: string;
  jerseyNumber: number | null;
  mayPlay: boolean;
}

/** SPK-COMP-005: the roster as it was at an instant (a player removed today is still on last week's roster). */
export interface RosterPort {
  effectiveRoster(
    organizationId: string,
    teamEntryId: string,
    at: Date,
    trx?: Trx,
  ): Promise<EffectiveRosterMember[]>;
  /**
   * SPK-ENTRY-001: the players of both teams of a game at the instant (its kickoff), home side
   * first, judged by the rule of the referee's match sheet. Empty for an unknown fixture.
   */
  playersOfGame(
    organizationId: string,
    fixtureId: string,
    at: Date,
    trx?: Trx,
  ): Promise<GamePlayer[]>;
  /**
   * SPK-AT-002: places the player of a confirmed `join_team` registration on the roster inside the
   * caller's transaction, re-evaluating eligibility; throws a domain error when the rules refuse.
   */
  addRegisteredMember(
    trx: Trx,
    input: {
      organizationId: string;
      teamEntryId: string;
      personId: string;
      enrollmentId: string;
      correlationId: string | null;
    },
  ): Promise<{ membershipId: string; created: boolean }>;
}
export const ROSTER_PORT = Symbol('ROSTER_PORT');

export interface FixtureSummary {
  id: string;
  organizationId: string;
  seasonId: string;
  divisionId: string | null;
  round: number | null;
  homeEntryId: string;
  awayEntryId: string | null;
  schedulingEventId: string | null;
  scheduledStart: Date | null;
  scheduledEnd: Date | null;
  /** SPK-FIX-002: the first date the game ever had; null while it never had one. */
  firstScheduledStart: Date | null;
  status: FixtureStatus;
  revision: number;
}

export type FixtureOutcome = 'played' | 'forfeit' | 'abandoned';

export interface FixturePort {
  findFixture(organizationId: string, fixtureId: string, trx?: Trx): Promise<FixtureSummary | null>;
  listSeasonFixtures(
    organizationId: string,
    seasonId: string,
    trx?: Trx,
  ): Promise<FixtureSummary[]>;
  fixturesOfEntry(
    organizationId: string,
    teamEntryId: string,
    window?: { from?: Date; to?: Date },
    trx?: Trx,
  ): Promise<FixtureSummary[]>;
  /**
   * SPK-STAFF-002, SPK-FIX-001: how many officials the schedule plan asks for on this game
   * (`officialsPerGame` of the specification whose committed run made it; 0 when it needs none), or
   * null when the plan states no number. A game added by hand, or a replay, takes the number of the
   * latest committed plan of its division, else of its season. Workforce declares the requirement.
   */
  officialsRequired(organizationId: string, fixtureId: string, trx?: Trx): Promise<number | null>;
  /**
   * Results (part 2) move a fixture to played, forfeit or abandoned inside the caller's
   * transaction; the fixture machine guards the source state and an audit record is written.
   */
  recordOutcome(
    trx: Trx,
    principal: Principal,
    fixtureId: string,
    outcome: FixtureOutcome,
    reason: string,
    correlationId: string | null,
  ): Promise<FixtureSummary>;
}
export const FIXTURE_PORT = Symbol('FIXTURE_PORT');

export interface EvaluatePlayerOptions {
  /** The membership being considered (default active). Guests never bypass eligibility (SPK-CAP-004). */
  membershipStatus?: RosterPlayingStatus;
  /** Checks conflicting participation and the opposing roster for this fixture. */
  fixtureId?: string | null;
  /** Staff may satisfy "required approvals"; captains cannot. */
  actorIsStaff?: boolean;
  /** Evaluate a player who already is on the roster (readiness) rather than a new addition. */
  existingMembership?: boolean;
  /**
   * The reasons reach a caller who is not staff (a captain, co-captain, player or guardian): no
   * restricted record ids and no person-derived detail such as a computed age or other-team
   * counts (SPK-CAP-002, SPK-DISC-004). Codes, limits and reference dates stay.
   */
  restricted?: boolean;
  /**
   * R3-TIME-MONEY-03 (SPK-SCHED-008): the IANA zone of the facility whose local calendar date an
   * instant-based reference date (`match_date`, `calendar_year_start`) is read in. When absent,
   * the fixture's venue facility (with `fixtureId`) or else the division's facility is used.
   */
  timezone?: string | null;
}

/** SPK-CAP-004, SPK-COMP-005: explainable eligibility with reason, source, responsible role and action. */
export interface EligibilityPort {
  evaluatePlayer(
    organizationId: string,
    teamEntryId: string,
    personId: string,
    at: Date,
    options?: EvaluatePlayerOptions,
    trx?: Trx,
  ): Promise<EligibilityEvaluation>;
}
export const ELIGIBILITY_PORT = Symbol('ELIGIBILITY_PORT');

export interface ActiveSuspension {
  id: string;
  reason: string;
  /** e.g. 'competition', 'season', 'organization' */
  scope: string;
  until: string | null;
  /** Games still to serve; null when the suspension is not a number of games. */
  matchesLeft?: number | null;
  /** The first kickoff that can serve one of them: a game before the approval serves none. */
  servesFrom?: string | null;
}

export interface SuspensionScope {
  competitionId: string;
  seasonId: string;
  teamEntryId: string;
}

/**
 * Suspension status (SPK-CAP-004, SPK-AT-013). The module's discipline records (part 2,
 * `DisciplineService`) answer by default; an implementation registered under
 * SUSPENSION_CHECK_IMPL elsewhere takes precedence. `noSuspensions` is a test convenience.
 */
export interface SuspensionCheckPort {
  activeSuspensions(
    organizationId: string,
    personId: string,
    at: Date,
    scope: SuspensionScope,
    trx?: Trx,
  ): Promise<ActiveSuspension[]>;
  /**
   * R4-CARRY-01 (§4.12): the same answer for many people at once, keyed by person id (every
   * subject present, [] when none applies), read in a bounded number of queries. Each subject
   * names the ids its records may be held under (the person and everyone merged into them, as
   * identity's `personIdsResolvingTo` answers), so a suspension recorded against a merged person
   * binds the survivor exactly as `activeSuspensions` does. Optional for an external
   * implementation: without it the eligibility engine asks person by person.
   */
  activeSuspensionsOfMany?(
    organizationId: string,
    subjects: ReadonlyArray<SuspensionSubject>,
    at: Date,
    scope: SuspensionScope,
    trx?: Trx,
  ): Promise<Map<string, ActiveSuspension[]>>;
}

/** A person whose suspensions are read, with the ids their records may be held under. */
export interface SuspensionSubject {
  personId: string;
  personIds: readonly string[];
}
export const SUSPENSION_CHECK_PORT = Symbol('SUSPENSION_CHECK_PORT');
export const SUSPENSION_CHECK_IMPL = Symbol('SUSPENSION_CHECK_IMPL');
export const noSuspensions: SuspensionCheckPort = {
  activeSuspensions: async () => [],
};

export interface ReadinessIssue {
  code: string;
  severity: EligibilitySeverity;
  message: string;
  source: { type: string; id: string | null };
  responsibleRole: string;
  requiredAction: string;
  deadline: string | null;
}

export interface ReadinessCheckContext {
  organizationId: string;
  fixtureId: string;
  at: Date;
  trx?: Trx;
}

export type ReadinessCheck = (context: ReadinessCheckContext) => Promise<ReadinessIssue[]>;

/**
 * SPK-READY-001: workforce (officials), finance (financial conditions), facilities (field status)
 * and others register checks by stable name; the readiness evaluator (part 2) runs them all.
 */
export interface ReadinessCheckRegistry {
  registerCheck(name: string, check: ReadinessCheck): void;
  checks(): Array<{ name: string; check: ReadinessCheck }>;
}
export const READINESS_CHECK_REGISTRY = Symbol('READINESS_CHECK_REGISTRY');
