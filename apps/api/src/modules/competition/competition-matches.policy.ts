import type { CardKind, SearchSettings, StaffRole } from '@sportspark/contracts';

/**
 * Policy values part 2 leaves to operators (specification §6.6). Each is configuration with the
 * proposed default and the decision it waits for; nothing here is hard-coded into evaluation
 * beyond being the fallback the services read.
 */

/**
 * Fair-play penalty points per card used by the `fair_play` tiebreaker (SPK-RESULT-003). Proposed
 * default pending DEC-002 (competition rules); the rule set's `cards` section governs suspensions,
 * not this ranking weight.
 */
export const FAIR_PLAY_POINTS: Readonly<Record<CardKind, number>> = {
  yellow: 1,
  second_yellow: 3,
  red: 3,
};

/** Default search limits for the fixture generator (SPK-FIX-004); the request may override them. */
export const DEFAULT_SEARCH_SETTINGS: SearchSettings = {
  maxCandidates: 40,
  timeLimitMs: 2_000,
  seed: 1,
};

/**
 * Operational exception raised when a correction would rewrite a published bracket or a game
 * already played (SPK-RESULT-004, SPK-AT-014). Owned by the league manager queue (SPK-UX-006).
 */
export const RESULT_CORRECTION_REVIEW: {
  category: string;
  ownerQueue: string;
  severity: 'high';
  /** Who decides the review (publishing the correction against the open task); DEC-065 pending. */
  reviewerRoles: readonly StaffRole[];
} = {
  category: 'competition.result_correction_review',
  ownerQueue: 'league_manager',
  severity: 'high',
  reviewerRoles: ['league_manager', 'general_manager'],
};

/** Proposed default (DEC-010 pending): a captain of a competing entry may dispute; staff as league administration. */
export const DISPUTE_CAPTAIN_ROLE = 'captain';

/** Name given to the scheduling draft a solver run opens when the request names none. */
export const solverDraftName = (specificationName: string, runNo: number): string =>
  `${specificationName} — proposal ${runNo}`;

/**
 * Staff who read and manage restricted discipline records (SPK-DISC-001/004). Proposed default:
 * league management (league manager, general manager); pending DEC-010 (discipline and appeals).
 */
export const DISCIPLINE_MANAGER_ROLES: readonly StaffRole[] = ['league_manager', 'general_manager'];

/**
 * Remaining-obligation deadline for fixtures left unscheduled by a publication (SPK-FIX-002
 * "owner and deadline"): this many days after the publication, never later than the season's
 * last day. Proposed default from the SPK-AT-010 acceptance fixture (example: 7 days); pending
 * the league manager's decision (DEC-002).
 */
export const UNSCHEDULED_FIXTURE_DEADLINE_DAYS = 7;

/**
 * Operational exception raised when a publication leaves fixtures of a season unscheduled
 * (SPK-AT-010 step 5, SPK-FIX-002). Owned by the league manager queue.
 */
export const INCOMPLETE_SEASON = {
  category: 'competition.incomplete_season',
  ownerQueue: 'league_manager',
  severity: 'warning',
} as const;

/**
 * The deadline of a remaining fixture obligation: UNSCHEDULED_FIXTURE_DEADLINE_DAYS after `now`,
 * capped at the start of the day after the season's last day (`seasonEndsBefore`, facility-local).
 */
export function unscheduledFixtureDeadline(now: Date, seasonEndsBefore: Date | null): Date {
  const proposed = new Date(now.getTime() + UNSCHEDULED_FIXTURE_DEADLINE_DAYS * 86_400_000);
  return seasonEndsBefore && seasonEndsBefore < proposed ? seasonEndsBefore : proposed;
}

/**
 * CMP-12 (SPK-DISC-001, SPK-RESULT-004): an official correction removed the card an approved
 * (active) suspension rests on. The suspension is not lifted automatically; the league manager
 * decides (overturn with history, or keep it on another basis). One exception per suspension.
 */
export const SUSPENSION_CARD_REMOVED = {
  category: 'competition.suspension_card_removed',
  ownerQueue: 'league_manager',
  severity: 'warning',
} as const;

/**
 * S 4d (SPK-DISC-001, SPK-UX-006): a reported injury is an issue on Today until a manager reviews
 * it. A fixture's goes to league management; a program session's to the program managers (the
 * service names that queue). The title carries the reporter's safe summary, never the narrative.
 */
export const INJURY_REPORTED = {
  category: 'competition.injury_incident',
  ownerQueue: 'league_manager',
} as const;

/**
 * SPK-DISC-001, SPK-COMMS-004: a message in the app does not mean that the family knows. A reported
 * injury of a named person is also work for the front desk, "Phone the family", until a recorded
 * call was answered (`incident_family_contacts`). The manager's review above is separate and stays.
 */
export const INJURY_FAMILY_CONTACT = {
  category: 'competition.incident_family_contact',
  ownerQueue: 'front_desk',
} as const;

/**
 * SPK-RESULT-005, SPK-UX-006: a submitted dispute is work for the league manager until it is
 * decided or withdrawn; a decision that orders a replay leaves them the game to add. The first
 * closes with the dispute, the second when the replay is added (`replayOfFixtureId`) or, for an
 * abandoned game, when it gets a new date. One of each per dispute.
 */
export const DISPUTE_OPEN = {
  category: 'competition.dispute_open',
  ownerQueue: 'league_manager',
  severity: 'warning',
} as const;
export const REPLAY_TO_SCHEDULE = {
  category: 'competition.replay_to_schedule',
  ownerQueue: 'league_manager',
  severity: 'warning',
} as const;

/**
 * SPK-UX-006, SPK-COMP-004: a team left the season with games still ahead. What happens to each
 * game is decided by a person; the item ends when none is ahead. One per team entry.
 */
export const WITHDRAWN_TEAM_GAMES = {
  category: 'competition.withdrawn_team_games',
  ownerQueue: 'league_manager',
  severity: 'warning',
} as const;

/** CMP-12: the reason recorded when a correction overturns a proposed card suspension. */
export const CARD_REMOVED_OVERTURN_REASON = 'card removed by correction';

/**
 * CMP-08 (SPK-IAM-007, §4.7 invariant 2): a person merge left the survivor and the merged person
 * both on one team entry (roster rows or team roles). Nothing is rewritten; the league manager
 * resolves it (for example by ending one of the rows). One exception per merge.
 */
export const MERGED_ROSTER_DUPLICATE = {
  category: 'competition.merged_roster_duplicate',
  ownerQueue: 'league_manager',
  severity: 'warning',
} as const;
