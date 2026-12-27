import type { Trx } from '../../kernel';

/**
 * Ports competition consumes from modules later in the dependency order. Implementations register
 * under the `*_IMPL` tokens and are resolved lazily through the kernel's `lazyPort`: workforce
 * (ASSIGNMENT_CHECK_IMPL), enrollment over catalog's offerings and acknowledgments
 * (FORMS_CHECK_IMPL), finance (FINANCIAL_CONDITIONS_IMPL) and communications
 * (CHANGE_NOTICE_CHECK_IMPL). When an implementing module is not part of the application (for
 * example a competition-only test), a deterministic default answers: assignments are unknown, so
 * only league administration may submit results; forms, financial conditions and change notices
 * report `unknown`, never `satisfied` (SPK-READY-002 "unknown or stale evidence" is never a pass).
 */

/** Workforce: is the person an accepted official for the fixture (SPK-STAFF-002: proposed does not count)? */
export interface AssignmentCheckPort {
  isAcceptedOfficial(
    organizationId: string,
    fixtureId: string,
    personId: string,
    trx?: Trx,
  ): Promise<boolean>;
  /**
   * The accepted officials of each fixture (SPK-RESULT-001: they submit its result), for a
   * reminder of a missing one. Optional: an implementation without it names nobody.
   */
  acceptedOfficials?(
    organizationId: string,
    fixtureIds: readonly string[],
    trx?: Trx,
  ): Promise<Map<string, string[]>>;
  /**
   * Workforce over catalog (S 4d, SPK-DISC-001, SPK-STAFF-002): a program session's facility, and
   * whether the person holds an accepted (or completed) coach assignment for it. Null when the
   * session is not a scheduled session of the offering.
   */
  sessionCoverage(
    organizationId: string,
    offeringId: string,
    sessionId: string,
    personId: string | null,
    trx?: Trx,
  ): Promise<{ facilityId: string; acceptedCoach: boolean } | null>;
}
export const ASSIGNMENT_CHECK_PORT = Symbol('ASSIGNMENT_CHECK_PORT');
export const ASSIGNMENT_CHECK_IMPL = Symbol('ASSIGNMENT_CHECK_IMPL');
/** Default: no assignment facts exist, so no official is accepted (league administration submits). */
export const noAssignments: AssignmentCheckPort = {
  isAcceptedOfficial: async () => false,
  sessionCoverage: async () => null,
};

export type ConditionStatus = 'satisfied' | 'unsatisfied' | 'unknown';

/** A readiness condition reported by another module (SPK-READY-003 fields). */
export interface ConditionFinding {
  status: ConditionStatus;
  /**
   * How an `unsatisfied` condition counts; `blocking` when absent. A required waiver whose
   * approved rule warns and does not block reports `warning` (SPK-REG-011, proposed).
   */
  severity?: 'warning' | 'blocking';
  code: string;
  message: string;
  source: { type: string; id: string | null };
  responsibleRole: string;
  requiredAction: string;
  deadline: string | null;
}

export interface FixtureConditionContext {
  fixtureId: string;
  seasonId: string;
  teamEntryIds: string[];
  personIds: string[];
  at: Date;
  /** The season's catalog registration offering (`seasons.registration_offering_ref`), if any. */
  registrationOfferingRef?: string | null;
}

/** Catalog/enrollment: required forms (acknowledgments) for the people on the rosters. */
export interface FormsCheckPort {
  requiredForms(
    organizationId: string,
    context: FixtureConditionContext,
    trx?: Trx,
  ): Promise<ConditionFinding[]>;
  /**
   * SPK-REG-011: for each person, whether every waiver the registration offering requires is
   * current at the instant. Null when none is required (or nobody can say). An implementation
   * without it is read as "none required"; the findings above still name what is missing.
   */
  waiversSigned?(
    organizationId: string,
    request: { registrationOfferingRef: string | null; personIds: readonly string[]; at: Date },
    trx?: Trx,
  ): Promise<ReadonlyMap<string, boolean> | null>;
}
export const FORMS_CHECK_PORT = Symbol('FORMS_CHECK_PORT');
export const FORMS_CHECK_IMPL = Symbol('FORMS_CHECK_IMPL');
export const formsUnknown: FormsCheckPort = {
  requiredForms: async (_organizationId, context) => [
    {
      status: 'unknown',
      code: 'required_forms_unknown',
      message:
        'No forms check is part of this application; required acknowledgments cannot be confirmed.',
      source: { type: 'fixture', id: context.fixtureId },
      responsibleRole: 'program_manager',
      requiredAction: 'Confirm required forms once the catalog forms check is registered.',
      deadline: null,
    },
  ],
};

/**
 * R2-JOURNEYS-05 (SPK-COMP-004, SPK-CAP-002): finance's answer for one team entry, from the
 * obligations that name it as debtor. `none`: no obligation that is not canceled; `clear`: every
 * such obligation is settled or written off; `outstanding`: at least one is open, with the
 * remaining amount per currency (minor units, SPK-PAY-001) and the earliest open due date;
 * `unknown`: finance cannot answer (`explanation` says why). Never a guess.
 */
export type TeamEntryFinancialStatus =
  | { status: 'none' }
  | { status: 'clear' }
  | {
      status: 'outstanding';
      openObligations: number;
      outstanding: Array<{ amountMinor: number; currency: string }>;
      nextDueAt: string | null;
    }
  | { status: 'unknown'; explanation: string };

/** Finance: applicable financial conditions (team fees, holds) for the competing entries. */
export interface FinancialConditionsPort {
  fixtureConditions(
    organizationId: string,
    context: FixtureConditionContext,
    trx?: Trx,
  ): Promise<ConditionFinding[]>;
  /**
   * R2-JOURNEYS-05: the entry's financial status, reported as a readiness issue of the team entry
   * workspace (`GET /v1/team-entries/{id}`), with amounts and the due date only for a viewer who may
   * read the team obligation (`finance.read_obligation`). The staff entry list
   * (`GET /v1/team-entries`) does not carry it; the staff dashboard's entry review reads it from
   * the workspace of each entry. Finance implements it (`ParticipationStandingService`); without an
   * implementation (competition-only tests) competition reports the status as `unknown`, never as
   * clear.
   */
  entryFinancialStatus?(
    organizationId: string,
    teamEntryId: string,
    trx?: Trx,
  ): Promise<TeamEntryFinancialStatus>;
}
export const FINANCIAL_CONDITIONS_PORT = Symbol('FINANCIAL_CONDITIONS_PORT');
export const FINANCIAL_CONDITIONS_IMPL = Symbol('FINANCIAL_CONDITIONS_IMPL');
export const financialConditionsUnknown: FinancialConditionsPort = {
  entryFinancialStatus: async () => ({
    status: 'unknown',
    explanation: 'no finance check is part of this application',
  }),
  fixtureConditions: async (_organizationId, context) => [
    {
      status: 'unknown',
      code: 'financial_conditions_unknown',
      message:
        'No finance check is part of this application; financial conditions cannot be confirmed.',
      source: { type: 'fixture', id: context.fixtureId },
      responsibleRole: 'finance_operator',
      requiredAction: 'Confirm team obligations once the finance conditions check is registered.',
      deadline: null,
    },
  ],
};

/**
 * Communications: whether the notice of a material fixture change reached both teams
 * (SPK-READY-001 "material change notifications"). Delivery evidence is the communications
 * module's; until it registers, the notice is reported as unknown, never as delivered.
 */
export interface ChangeNoticeCheckPort {
  changeNotices(
    organizationId: string,
    context: FixtureConditionContext & {
      changedAt: Date;
      schedulingEventId: string | null;
      /** The fixture's current published time, which the change notice must describe. */
      scheduledStart?: string | null;
      scheduledEnd?: string | null;
    },
    trx?: Trx,
  ): Promise<ConditionFinding[]>;
}
export const CHANGE_NOTICE_CHECK_PORT = Symbol('CHANGE_NOTICE_CHECK_PORT');
export const CHANGE_NOTICE_CHECK_IMPL = Symbol('CHANGE_NOTICE_CHECK_IMPL');
export const changeNoticesUnknown: ChangeNoticeCheckPort = {
  changeNotices: async (_organizationId, context) => [
    {
      status: 'unknown',
      code: 'change_notification_unknown',
      message: 'The game was changed; delivery of the change notice is not confirmed.',
      source: { type: 'fixture', id: context.fixtureId },
      responsibleRole: 'league_manager',
      requiredAction: 'Confirm both teams received the change notice.',
      deadline: null,
    },
  ],
};

/**
 * SPK-COMP-006 (QA M-5): what the players of a team entry hold with enrollment when the entry is
 * moved onto the waiting list. Counts only: no person is named (§4.14).
 */
export interface TeamPlayerCommitments {
  /** Confirmed (charged) registrations of players who joined this entry. */
  confirmedRegistrations: number;
  /** Uniform orders of this entry that are not canceled (ordered, paid or handed over). */
  uniformOrders: number;
}

/**
 * Enrollment: the registrations and uniform orders made for a team entry. Enrollment owns both
 * tables (§4.2); competition reads the counts through this port and never the tables. Until the
 * implementing module registers, the answer is `null` (unknown), never zero.
 */
export interface TeamPlayerCommitmentsPort {
  commitmentsOfEntry(
    organizationId: string,
    teamEntryId: string,
    trx?: Trx,
  ): Promise<TeamPlayerCommitments | null>;
}
export const TEAM_PLAYER_COMMITMENTS_PORT = Symbol('TEAM_PLAYER_COMMITMENTS_PORT');
export const TEAM_PLAYER_COMMITMENTS_IMPL = Symbol('TEAM_PLAYER_COMMITMENTS_IMPL');
export const playerCommitmentsUnknown: TeamPlayerCommitmentsPort = {
  commitmentsOfEntry: async () => null,
};
