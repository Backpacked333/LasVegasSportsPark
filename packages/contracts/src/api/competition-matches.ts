import { z } from '../zod';
import { Revision, withCommandMeta } from '../commands';
import { ErrorResponseSchema, openApiRegistry } from '../openapi';
import { PageRequestSchema, pageSchema } from '../pagination';
import { StaffRole } from '../principal';
import { Instant } from '../time';
import {
  EligibilitySeveritySchema,
  FixtureDetailSchema,
  FixtureStatusSchema,
  FixtureVenueSchema,
  RosterPlayingStatusSchema,
  TeamEntrySchema,
  TeamEntryStatusSchema,
  TeamRoleSchema,
  TiebreakerSchema,
} from './competition';
import { ActorSnapshotSchema } from './facilities';
import { DateOnly } from './identity';

/**
 * Competition API contract, part 2: results, standings, brackets, fixture generation, readiness,
 * disputes and discipline (specification §3.8 SPK-FIX-001..005, §3.9 SPK-READY-001..004, §3.11
 * SPK-RESULT-001..005, §3.12 SPK-DISC-001..005, §4.4 Matches and Discipline, §4.6 Result machine,
 * §4.8 `GET /v1/fixtures/{id}/readiness`, `POST /v1/fixtures/{id}/results`,
 * `POST /v1/results/{id}/publish`, SPK-STAFF-005). Organization scope always comes from the principal.
 */

// ---------------------------------------------------------------------------------------------
// Vocabulary (mirrored by the check constraints in migration 0450)
// ---------------------------------------------------------------------------------------------
export const ResultStatusSchema = z
  .enum(['draft', 'submitted', 'official', 'superseded'])
  .openapi('ResultStatus');
export type ResultStatus = z.infer<typeof ResultStatusSchema>;
/** SPK-RESULT-002: ordinary completion, forfeit, cancellation, abandonment, postponement, disputed. */
export const ResultClassificationSchema = z
  .enum(['completed', 'forfeit', 'canceled', 'abandoned', 'postponed', 'disputed'])
  .openapi('ResultClassification');
export type ResultClassification = z.infer<typeof ResultClassificationSchema>;
export const CardKindSchema = z.enum(['yellow', 'second_yellow', 'red']).openapi('CardKind');
export type CardKind = z.infer<typeof CardKindSchema>;
export const SolverOutcomeSchema = z
  .enum(['feasible', 'proven_optimal', 'proven_infeasible', 'no_proposal_within_limit'])
  .openapi('SolverOutcome');
export type SolverOutcome = z.infer<typeof SolverOutcomeSchema>;
export const IncidentKindSchema = z
  .enum(['card', 'misconduct', 'complaint', 'operational', 'injury'])
  .openapi('IncidentKind');
export type IncidentKind = z.infer<typeof IncidentKindSchema>;
export const IncidentSeveritySchema = z
  .enum(['low', 'medium', 'high', 'critical'])
  .openapi('IncidentSeverity');
export const IncidentStatusSchema = z
  .enum(['open', 'under_review', 'closed'])
  .openapi('IncidentStatus');
export const DisciplinaryDecisionKindSchema = z
  .enum(['no_action', 'warning', 'suspension', 'other'])
  .openapi('DisciplinaryDecisionKind');
export const DisciplinaryDecisionStatusSchema = z
  .enum(['issued', 'overturned'])
  .openapi('DisciplinaryDecisionStatus');
export const SuspensionScopeSchema = z.enum(['all', 'competitions']).openapi('SuspensionScope');
export const SuspensionStatusSchema = z
  .enum(['proposed', 'active', 'served', 'overturned'])
  .openapi('SuspensionStatus');
export type SuspensionStatus = z.infer<typeof SuspensionStatusSchema>;
export const AppealStatusSummarySchema = z
  .enum(['none', 'pending', 'granted', 'denied'])
  .openapi('AppealStatusSummary');
export const DisputeStatusSchema = z
  .enum(['submitted', 'under_review', 'decided', 'withdrawn'])
  .openapi('DisputeStatus');
export type DisputeStatus = z.infer<typeof DisputeStatusSchema>;
export const DisputeDecisionSchema = z.enum(['upheld', 'rejected']).openapi('DisputeDecision');
export const PublicationConsequenceSchema = z
  .enum(['none', 'result_stands', 'correction_required', 'replay_ordered'])
  .openapi('PublicationConsequence');
export const AppealStatusSchema = z
  .enum(['submitted', 'under_review', 'granted', 'denied', 'withdrawn'])
  .openapi('AppealStatus');
export type AppealStatus = z.infer<typeof AppealStatusSchema>;
export const ReadinessStatusSchema = z
  .enum(['ready', 'warning', 'unknown', 'blocked'])
  .openapi('ReadinessStatus');
export type ReadinessStatus = z.infer<typeof ReadinessStatusSchema>;

const Reason = z.string().trim().min(1).max(2000);
const Note = z.string().trim().max(4000);
const Score = z.number().int().min(0).max(999);

export const EvidenceRefSchema = z
  .object({
    kind: z.string().trim().min(1).max(50),
    reference: z.string().trim().min(1).max(500),
    description: z.string().trim().max(500).optional(),
  })
  .openapi('EvidenceRef');
export type EvidenceRef = z.infer<typeof EvidenceRefSchema>;

// ---------------------------------------------------------------------------------------------
// Results (SPK-RESULT-001/002/004, SPK-STAFF-005)
// ---------------------------------------------------------------------------------------------
export const ResultCardSchema = z
  .object({
    personId: z.uuid(),
    teamEntryId: z.uuid(),
    kind: CardKindSchema,
    minute: z.number().int().min(0).max(200).nullable().default(null),
  })
  .openapi('ResultCard');
export type ResultCard = z.infer<typeof ResultCardSchema>;

export const AbandonmentDetailsSchema = z
  .object({
    minutePlayed: z.number().int().min(0).max(200),
    reason: Reason,
  })
  .openapi('AbandonmentDetails');
export type AbandonmentDetails = z.infer<typeof AbandonmentDetailsSchema>;

/** An incident reported with the result (SPK-STAFF-005 "match incidents"); the narrative stays restricted. */
export const ResultIncidentInputSchema = z
  .object({
    kind: IncidentKindSchema,
    subjectPersonId: z.uuid().optional(),
    teamEntryId: z.uuid().optional(),
    severity: IncidentSeveritySchema,
    summary: z.string().trim().min(1).max(300),
    narrative: Note.optional(),
    minute: z.number().int().min(0).max(200).optional(),
    cardKind: CardKindSchema.optional(),
    evidence: z.array(EvidenceRefSchema).max(20).optional(),
  })
  .refine((i) => (i.kind === 'card') === (i.cardKind !== undefined), {
    message: 'cardKind is given exactly for card incidents',
    path: ['cardKind'],
  })
  .refine((i) => i.kind !== 'card' || i.subjectPersonId !== undefined, {
    message: 'a card names the carded person',
    path: ['subjectPersonId'],
  })
  .openapi('ResultIncidentInput');
export type ResultIncidentInput = z.infer<typeof ResultIncidentInputSchema>;

export const ResultDetailsSchema = z
  .object({
    cards: z.array(ResultCardSchema),
    abandonment: AbandonmentDetailsSchema.nullable(),
    incidentIds: z.array(z.uuid()),
    notes: z.string().nullable(),
    /** The dispute a correction answers, when any. */
    disputeId: z.uuid().nullable(),
  })
  .openapi('ResultDetails');
export type ResultDetails = z.infer<typeof ResultDetailsSchema>;

/**
 * A result revision. Staff holding `competition.read_results` receive every field. A roster player
 * or a guardian with `view` reads official and superseded revisions only, in the customer view
 * (R3-TRACE-B-03, SPK-DISC-001/004, SPK-CAP-002): `details.incidentIds` is empty,
 * `details.notes`, `details.disputeId` and `returnReason` are null, and `submittedBy`/`publishedBy`
 * carry the actor kind and a generic label with no account or person id. Scores, classification,
 * cards, abandonment and the correction `reason` are the same in both views.
 */
export const ResultRevisionSchema = z
  .object({
    id: z.uuid(),
    fixtureId: z.uuid(),
    revisionNo: z.number().int(),
    status: ResultStatusSchema,
    classification: ResultClassificationSchema,
    homeScore: z.number().int().nullable(),
    awayScore: z.number().int().nullable(),
    forfeitingEntryId: z.uuid().nullable(),
    /** CMP-10: the shootout winner of a drawn playoff game (rule set `tiebreak.playoff` shootout). */
    shootoutWinnerEntryId: z.uuid().nullable(),
    details: ResultDetailsSchema,
    submittedBy: ActorSnapshotSchema,
    submittedAt: Instant.nullable(),
    returnedAt: Instant.nullable(),
    returnReason: z.string().nullable(),
    publishedBy: ActorSnapshotSchema.nullable(),
    publishedAt: Instant.nullable(),
    supersedesRevisionId: z.uuid().nullable(),
    supersededAt: Instant.nullable(),
    supersededByRevisionId: z.uuid().nullable(),
    reason: z.string().nullable(),
    revision: Revision,
    createdAt: Instant,
    updatedAt: Instant,
  })
  .openapi('ResultRevision');
export type ResultRevision = z.infer<typeof ResultRevisionSchema>;

const resultShape = {
  classification: ResultClassificationSchema,
  /**
   * Required for a completed match. A forfeit takes the season's rule-set score against the
   * forfeiting side: leave the scores out, or send that score; another one is refused with
   * `FORFEIT_SCORE_MISMATCH` (SPK-RESULT-002).
   */
  homeScore: Score.optional(),
  awayScore: Score.optional(),
  /** Required for a forfeit: the entry that forfeited. */
  forfeitingEntryId: z.uuid().optional(),
  /**
   * CMP-10: a drawn playoff game decided by a shootout names the winning side; only when the
   * season's rule set says `tiebreak.playoff: shootout` and the game is in a bracket node.
   */
  shootoutWinnerEntryId: z.uuid().optional(),
  cards: z.array(ResultCardSchema).max(60).optional(),
  incidents: z.array(ResultIncidentInputSchema).max(20).optional(),
  abandonment: AbandonmentDetailsSchema.optional(),
  notes: Note.optional(),
  /** The dispute this revision answers (corrections only). */
  disputeId: z.uuid().optional(),
};

interface ResultShapeOutput {
  classification: ResultClassification;
  homeScore?: number | undefined;
  awayScore?: number | undefined;
  forfeitingEntryId?: string | undefined;
  shootoutWinnerEntryId?: string | undefined;
  abandonment?: AbandonmentDetails | undefined;
}

function refineResult<T extends z.ZodType<ResultShapeOutput>>(schema: T): T {
  return schema
    .refine(
      (b) =>
        b.classification !== 'completed' ||
        (b.homeScore !== undefined && b.awayScore !== undefined),
      { message: 'scores are required for a completed match', path: ['homeScore'] },
    )
    .refine((b) => b.classification !== 'forfeit' || b.forfeitingEntryId !== undefined, {
      message: 'a forfeit names the forfeiting entry',
      path: ['forfeitingEntryId'],
    })
    .refine((b) => b.classification !== 'abandoned' || b.abandonment !== undefined, {
      message: 'an abandonment carries its details',
      path: ['abandonment'],
    })
    .refine(
      (b) =>
        b.shootoutWinnerEntryId === undefined ||
        (b.classification === 'completed' &&
          b.homeScore !== undefined &&
          b.homeScore === b.awayScore),
      {
        message: 'a shootout winner is named only for a completed game with equal scores',
        path: ['shootoutWinnerEntryId'],
      },
    );
}

/**
 * `POST /v1/fixtures/{id}/results`: an assigned official or the league manager submits a result
 * revision (draft → submitted in one command). A fixture that already has an official result
 * receives a correction revision; publishing it supersedes the official one (SPK-RESULT-004).
 * A correction names the official revision it was drafted from (`correctsRevisionId`, and
 * optionally that revision's `expectedRevision`): once another correction has become official it
 * is refused with STALE_REVISION instead of silently undoing it (§4.9, R4-LIFECYCLES-REVISIONS-02).
 */
export const SubmitResultBody = refineResult(
  withCommandMeta(resultShape).extend({
    /**
     * The official result revision this correction is based on. Required when the fixture has an
     * official result; STALE_REVISION when that revision is no longer the official one.
     * `expectedRevision`, when given, is that revision's `revision`.
     */
    correctsRevisionId: z.uuid().optional(),
  }),
)
  .refine((b) => b.expectedRevision === undefined || b.correctsRevisionId !== undefined, {
    message: 'expectedRevision names the revision of the official result in correctsRevisionId',
    path: ['expectedRevision'],
  })
  .openapi('SubmitResultRequest');
export type SubmitResultInput = z.infer<typeof SubmitResultBody>;

/** `POST /v1/results/{id}/submit`: resubmit a revision returned for correction (draft → submitted). */
export const ResubmitResultBody = refineResult(
  withCommandMeta(resultShape).extend({ expectedRevision: Revision }),
).openapi('ResubmitResultRequest');
export type ResubmitResultInput = z.infer<typeof ResubmitResultBody>;

/** `POST /v1/results/{id}/return`: submitted → draft with a reason. */
export const ReturnResultBody = withCommandMeta({})
  .extend({ expectedRevision: Revision, reason: Reason })
  .openapi('ReturnResultRequest');
export type ReturnResultInput = z.infer<typeof ReturnResultBody>;

/**
 * `POST /v1/results/{id}/publish`: submitted → official; a correction requires a reason. A
 * correction that touches published history first raises a management review task; the reviewing
 * league manager publishes it by naming that open task in `reviewExceptionId` (SPK-RESULT-004).
 */
export const PublishResultBody = withCommandMeta({
  reviewExceptionId: z.uuid().optional(),
})
  .extend({ expectedRevision: Revision })
  .openapi('PublishResultRequest');
export type PublishResultInput = z.infer<typeof PublishResultBody>;

export const StandingsRowSchema = z
  .object({
    position: z.number().int(),
    teamEntryId: z.uuid(),
    teamName: z.string(),
    played: z.number().int(),
    won: z.number().int(),
    drawn: z.number().int(),
    lost: z.number().int(),
    goalsFor: z.number().int(),
    goalsAgainst: z.number().int(),
    goalDifference: z.number().int(),
    points: z.number().int(),
    /** Fair-play penalty points (yellow and red cards); lower is better. */
    fairPlayPoints: z.number().int(),
    forfeits: z.number().int(),
  })
  .openapi('StandingsRow');
export type StandingsRow = z.infer<typeof StandingsRowSchema>;

/** SPK-RESULT-003: how a tie between teams on equal points was decided. */
export const TiebreakExplanationSchema = z
  .object({
    teamEntryIds: z.array(z.uuid()),
    points: z.number().int(),
    steps: z.array(
      z.object({
        /** `exhausted` when the rule set names no further tiebreaker for a remaining tie. */
        tiebreaker: z.union([TiebreakerSchema, z.literal('exhausted')]),
        outcome: z.enum(['resolved', 'partially_resolved', 'not_separating', 'unresolved']),
        values: z.array(z.object({ teamEntryId: z.uuid(), value: z.string() })),
        explanation: z.string(),
      }),
    ),
    resolved: z.boolean(),
  })
  .openapi('TiebreakExplanation');
export type TiebreakExplanation = z.infer<typeof TiebreakExplanationSchema>;

export const StandingsSchema = z
  .object({
    id: z.uuid().nullable(),
    seasonId: z.uuid(),
    divisionId: z.uuid().nullable(),
    ruleSetId: z.uuid(),
    ruleSetVersion: z.number().int(),
    computedAt: Instant,
    /** Official result revisions the table derives from (SPK-RESULT-001). */
    sourceResultIds: z.array(z.uuid()),
    rows: z.array(StandingsRowSchema),
    tiebreakExplanations: z.array(TiebreakExplanationSchema),
    /**
     * The playoff line from the division's fixture specification (its playoff structure): the
     * teams at or above `cutPosition` qualify if the table ends as it stands. Null when no
     * specification of the division names a playoff (or the season has no divisions).
     */
    playoffLine: z
      .object({
        specificationId: z.uuid(),
        kind: z.literal('single_elimination'),
        qualifyingTeams: z.number().int(),
        /** The last qualifying position: the playoff team count, at most the table's size. */
        cutPosition: z.number().int(),
      })
      .nullable(),
  })
  .openapi('Standings');
export type Standings = z.infer<typeof StandingsSchema>;

export const StandingsQuery = z.object({ divisionId: z.uuid().optional() });
export type StandingsQuery = z.infer<typeof StandingsQuery>;

export const PublishResultOutcomeSchema = z
  .object({
    revision: ResultRevisionSchema,
    /** False when the correction needs management review (SPK-RESULT-004): nothing was rewritten. */
    published: z.boolean(),
    supersededRevisionId: z.uuid().nullable(),
    /** The review task raised (published false) or decided by this publication (published true). */
    reviewExceptionId: z.uuid().nullable(),
    /** Recomputed league standings; null for a playoff game or when nothing was published. */
    standings: StandingsSchema.nullable(),
    /** Suspensions the rule set proposes from the result's cards, awaiting approval (SPK-DISC-003). */
    proposedSuspensionIds: z.array(z.uuid()),
    /** Bracket nodes that recorded the winner or received an entry (bracket progression). */
    progressedBracketNodeIds: z.array(z.uuid()),
    operationId: z.uuid(),
  })
  .openapi('PublishResultOutcome');
export type PublishResultOutcome = z.infer<typeof PublishResultOutcomeSchema>;

// ---------------------------------------------------------------------------------------------
// Brackets (§4.4 BracketNode, SPK-AT-014)
// ---------------------------------------------------------------------------------------------
export const BracketSourceSchema = z
  .discriminatedUnion('kind', [
    z.object({ kind: z.literal('seed'), seed: z.number().int().min(1) }),
    z.object({ kind: z.literal('winner_of'), nodeId: z.uuid() }),
    z.object({ kind: z.literal('loser_of'), nodeId: z.uuid() }),
    z.object({ kind: z.literal('bye') }),
  ])
  .openapi('BracketSource');
export type BracketSource = z.infer<typeof BracketSourceSchema>;

export const BracketNodeSchema = z
  .object({
    id: z.uuid(),
    seasonId: z.uuid(),
    divisionId: z.uuid().nullable(),
    name: z.string().nullable(),
    round: z.number().int(),
    slot: z.number().int(),
    sourceRule: z.object({ home: BracketSourceSchema, away: BracketSourceSchema }),
    homeEntryId: z.uuid().nullable(),
    awayEntryId: z.uuid().nullable(),
    /** CMP-01: the slot holders' team names (null while the slot is empty). */
    homeTeamName: z.string().nullable(),
    awayTeamName: z.string().nullable(),
    fixtureId: z.uuid().nullable(),
    winnerEntryId: z.uuid().nullable(),
    published: z.boolean(),
    publishedAt: Instant.nullable(),
    revision: Revision,
    createdAt: Instant,
    updatedAt: Instant,
  })
  .openapi('BracketNode');
export type BracketNode = z.infer<typeof BracketNodeSchema>;

export const CreateBracketNodeBody = withCommandMeta({
  divisionId: z.uuid().optional(),
  name: z.string().trim().min(1).max(200).optional(),
  round: z.number().int().min(1),
  slot: z.number().int().min(1),
  home: BracketSourceSchema,
  away: BracketSourceSchema,
  homeEntryId: z.uuid().optional(),
  awayEntryId: z.uuid().optional(),
  /** The fixture that plays this node, when it exists already. */
  fixtureId: z.uuid().optional(),
}).openapi('CreateBracketNodeRequest');
export type CreateBracketNodeInput = z.infer<typeof CreateBracketNodeBody>;

export const PublishBracketNodeBody = withCommandMeta({})
  .extend({ expectedRevision: Revision })
  .openapi('PublishBracketNodeRequest');
export type PublishBracketNodeInput = z.infer<typeof PublishBracketNodeBody>;

export const ListBracketNodesQuery = z.object({ divisionId: z.uuid().optional() });

export const PlayoffStructureSchema = z
  .object({
    kind: z.enum(['single_elimination']),
    /** Entries that qualify (2, 4, 8 …). */
    teams: z.number().int().min(2).max(64),
  })
  .openapi('PlayoffStructure');
export type PlayoffStructure = z.infer<typeof PlayoffStructureSchema>;

/**
 * SPK-COMP-001 bracket progression: create a division's whole playoff bracket from the structure
 * the league manager specifies. Seeds pair 1 v N; the top seeds take any byes straight into the
 * second round. Slots are seeded later from the final standings (seed-from-standings, rank = seed).
 */
export const GenerateBracketBody = withCommandMeta({
  structure: PlayoffStructureSchema,
  /** Put in front of every node name ("Gold playoffs: Final"). */
  namePrefix: z.string().trim().min(1).max(100).optional(),
}).openapi('GenerateBracketRequest');
export type GenerateBracketInput = z.infer<typeof GenerateBracketBody>;

/**
 * CMP-10 / CMP-15 (SPK-COMP-001 bracket progression): seed an unpublished node's slots from the
 * standings of a division, or of a tournament pool, once every fixture of that table has an
 * official result. An unresolved tie at the rank refuses the seeding with the tied entries named.
 */
export const StandingsSeedSourceSchema = z
  .object({
    divisionId: z.uuid().optional(),
    poolId: z.uuid().optional(),
    rank: z.number().int().min(1).max(64),
    slot: z.enum(['home', 'away']),
  })
  .refine((s) => (s.divisionId === undefined) !== (s.poolId === undefined), {
    message: 'give exactly one of divisionId or poolId',
    path: ['divisionId'],
  })
  .openapi('StandingsSeedSource');
export type StandingsSeedSource = z.infer<typeof StandingsSeedSourceSchema>;

export const SeedFromStandingsBody = withCommandMeta({
  sources: z
    .array(StandingsSeedSourceSchema)
    .min(1)
    .max(2)
    .refine((list) => new Set(list.map((s) => s.slot)).size === list.length, {
      message: 'each slot is seeded once',
    }),
})
  .extend({ expectedRevision: Revision })
  .openapi('SeedFromStandingsRequest');
export type SeedFromStandingsInput = z.infer<typeof SeedFromStandingsBody>;

// ---------------------------------------------------------------------------------------------
// Fixture generation (SPK-FIX-001..005)
// ---------------------------------------------------------------------------------------------
export const BlackoutSchema = z
  .object({ start: DateOnly, end: DateOnly })
  .refine((b) => b.start <= b.end, { message: 'start must not be after end' })
  .openapi('Blackout');
export type Blackout = z.infer<typeof BlackoutSchema>;

export const AllowedStartTimeSchema = z
  .object({
    weekday: z.number().int().min(0).max(6),
    time: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'local time must be HH:MM'),
  })
  .openapi('AllowedStartTime');
export type AllowedStartTime = z.infer<typeof AllowedStartTimeSchema>;

/**
 * SPK-FIX-003 fairness preferences; `hard` makes a preference a constraint (DEC-049).
 * `approved_convenience` is coach or family convenience, used only with an approval reference.
 */
export const FairnessPreferenceKindSchema = z
  .enum([
    'home_away_balance',
    'rest_distribution',
    'no_consecutive_games',
    'early_late_distribution',
    'no_repeated_opponents',
    'preferred_availability',
    'approved_convenience',
  ])
  .openapi('FairnessPreferenceKind');
export type FairnessPreferenceKind = z.infer<typeof FairnessPreferenceKindSchema>;

export const FairnessPreferenceSchema = z
  .object({
    kind: FairnessPreferenceKindSchema,
    hard: z.boolean().default(false),
    weight: z.number().int().min(1).max(100).default(1),
    /** preferred_availability / approved_convenience: the entry and the weekday/time pairs it prefers. */
    teamEntryId: z.uuid().optional(),
    startTimes: z.array(AllowedStartTimeSchema).max(50).optional(),
    /** approved_convenience: the approval it rests on (who approved, where it is recorded). */
    approvalReference: z.string().trim().min(1).max(200).optional(),
  })
  .openapi('FairnessPreference');
export type FairnessPreference = z.infer<typeof FairnessPreferenceSchema>;

export const FixtureSpecificationSchema = z
  .object({
    id: z.uuid(),
    seasonId: z.uuid(),
    divisionId: z.uuid(),
    facilityId: z.uuid(),
    name: z.string(),
    teamEntryIds: z.array(z.uuid()),
    gamesPerTeam: z.number().int(),
    opponentFrequency: z.number().int(),
    startsOn: DateOnly,
    endsOn: DateOnly,
    blackouts: z.array(BlackoutSchema),
    byesAllowed: z.boolean(),
    minimumRestMinutes: z.number().int(),
    allowedStartTimes: z.array(AllowedStartTimeSchema),
    matchDurationMinutes: z.number().int(),
    requiredResourceIds: z.array(z.uuid()),
    playoffStructure: PlayoffStructureSchema.nullable(),
    fairnessPreferences: z.array(FairnessPreferenceSchema),
    /** CMP-15 compressed play: games a team may play on one facility-local day (null = no cap). */
    maxGamesPerTeamPerDay: z.number().int().nullable(),
    /** CMP-15: officials each game needs, for the per-day demand report (null = not stated). */
    officialsPerGame: z.number().int().nullable(),
    revision: Revision,
    createdAt: Instant,
    updatedAt: Instant,
  })
  .openapi('FixtureSpecification');
export type FixtureSpecification = z.infer<typeof FixtureSpecificationSchema>;

export const CreateFixtureSpecificationBody = withCommandMeta({
  name: z.string().trim().min(1).max(200),
  facilityId: z.uuid(),
  gamesPerTeam: z.number().int().min(1).max(100),
  opponentFrequency: z.number().int().min(1).max(10).default(1),
  startsOn: DateOnly,
  endsOn: DateOnly,
  blackouts: z.array(BlackoutSchema).max(100).default([]),
  byesAllowed: z.boolean().default(true),
  minimumRestMinutes: z
    .number()
    .int()
    .min(0)
    .max(14 * 24 * 60)
    .default(0),
  allowedStartTimes: z.array(AllowedStartTimeSchema).min(1).max(200),
  /** Defaults to the rule set's match length plus the resource turnover. */
  matchDurationMinutes: z.number().int().min(10).max(300).optional(),
  requiredResourceIds: z.array(z.uuid()).min(1).max(20),
  playoffStructure: PlayoffStructureSchema.optional(),
  fairnessPreferences: z.array(FairnessPreferenceSchema).max(20).default([]),
  /** CMP-15 compressed play (tournaments): optional cap of games per team per day. */
  maxGamesPerTeamPerDay: z.number().int().min(1).max(20).optional(),
  /** CMP-15: officials each game needs (reported per day, assigned in workforce). */
  officialsPerGame: z.number().int().min(0).max(10).optional(),
})
  .refine((b) => b.startsOn <= b.endsOn, { message: 'startsOn must not be after endsOn' })
  .openapi('CreateFixtureSpecificationRequest');
export type CreateFixtureSpecificationInput = z.infer<typeof CreateFixtureSpecificationBody>;

/**
 * CMP-12 (SPK-FIX-001): change a specification while no generation run from it sits in an open
 * scheduling draft (else INVALID_TRANSITION `SPECIFICATION_IN_USE`). Omitted fields keep their
 * value; nullable fields take null to clear.
 */
export const UpdateFixtureSpecificationBody = withCommandMeta({
  name: z.string().trim().min(1).max(200).optional(),
  facilityId: z.uuid().optional(),
  gamesPerTeam: z.number().int().min(1).max(100).optional(),
  opponentFrequency: z.number().int().min(1).max(10).optional(),
  startsOn: DateOnly.optional(),
  endsOn: DateOnly.optional(),
  blackouts: z.array(BlackoutSchema).max(100).optional(),
  byesAllowed: z.boolean().optional(),
  minimumRestMinutes: z
    .number()
    .int()
    .min(0)
    .max(14 * 24 * 60)
    .optional(),
  allowedStartTimes: z.array(AllowedStartTimeSchema).min(1).max(200).optional(),
  matchDurationMinutes: z.number().int().min(10).max(300).optional(),
  requiredResourceIds: z.array(z.uuid()).min(1).max(20).optional(),
  playoffStructure: PlayoffStructureSchema.nullable().optional(),
  fairnessPreferences: z.array(FairnessPreferenceSchema).max(20).optional(),
  maxGamesPerTeamPerDay: z.number().int().min(1).max(20).nullable().optional(),
  officialsPerGame: z.number().int().min(0).max(10).nullable().optional(),
})
  .extend({ expectedRevision: Revision })
  .refine((b) => !b.startsOn || !b.endsOn || b.startsOn <= b.endsOn, {
    message: 'startsOn must not be after endsOn',
  })
  .openapi('UpdateFixtureSpecificationRequest');
export type UpdateFixtureSpecificationInput = z.infer<typeof UpdateFixtureSpecificationBody>;

export const SearchSettingsSchema = z
  .object({
    /** Candidate orderings tried before the search stops (SPK-FIX-004 search limit). */
    maxCandidates: z.number().int().min(1).max(500).default(40),
    timeLimitMs: z.number().int().min(10).max(60_000).default(2_000),
    seed: z.number().int().min(0).default(1),
  })
  .openapi('SearchSettings');
export type SearchSettings = z.infer<typeof SearchSettingsSchema>;

export const GenerateFixturesBody = withCommandMeta({
  searchSettings: SearchSettingsSchema.default({ maxCandidates: 40, timeLimitMs: 2_000, seed: 1 }),
  /** Compute and record the run without creating fixtures or a schedule draft. */
  dryRun: z.boolean().default(false),
  /**
   * SPK-FIX-002, SPK-FIX-005: replace the division's generated games that were never published.
   * Their open draft is discarded and the games are canceled in the same transaction that creates
   * the new ones. Without it a division that has such games is refused with RESOURCE_CONFLICT
   * `DIVISION_HAS_FIXTURES` and `replaceable: true`; a division with a game that was ever
   * published, played or added by hand is refused either way (`replaceable: false`).
   */
  replaceUnpublished: z.boolean().optional(),
  draftName: z.string().trim().min(1).max(200).optional(),
}).openapi('GenerateFixturesRequest');
export type GenerateFixturesInput = z.infer<typeof GenerateFixturesBody>;

export const ProposedGameSchema = z
  .object({
    key: z.string(),
    round: z.number().int(),
    homeEntryId: z.uuid(),
    /** Null for a bye. */
    awayEntryId: z.uuid().nullable(),
    /** CMP-01: team names, read with the run (null for a bye). */
    homeTeamName: z.string(),
    awayTeamName: z.string().nullable(),
    fixtureId: z.uuid().nullable(),
    scheduledStart: Instant.nullable(),
    scheduledEnd: Instant.nullable(),
    resourceId: z.uuid().nullable(),
  })
  .openapi('ProposedGame');
export type ProposedGame = z.infer<typeof ProposedGameSchema>;

export const ConstraintViolationSchema = z
  .object({
    constraint: z.string(),
    hard: z.boolean(),
    message: z.string(),
    gameKeys: z.array(z.string()),
  })
  .openapi('ConstraintViolation');
export type ConstraintViolation = z.infer<typeof ConstraintViolationSchema>;

export const PreferenceScoreSchema = z
  .object({
    kind: FairnessPreferenceKindSchema,
    hard: z.boolean(),
    weight: z.number().int(),
    penalty: z.number(),
    explanation: z.string(),
  })
  .openapi('PreferenceScore');
export type PreferenceScore = z.infer<typeof PreferenceScoreSchema>;

export const CompletenessIssueSchema = z
  .object({
    code: z.enum([
      'missing_fixture',
      'duplicate_fixture',
      'excess_games',
      'unscheduled_game',
      'opponent_frequency',
      'invalid_bye',
      'playoff_unfulfilled',
      'games_per_team_mismatch',
    ]),
    message: z.string(),
    teamEntryIds: z.array(z.uuid()),
    gameKeys: z.array(z.string()),
  })
  .openapi('CompletenessIssue');
export type CompletenessIssue = z.infer<typeof CompletenessIssueSchema>;

/** SPK-FIX-002: remaining obligations after a partial result, with owner and deadline. */
export const RemainingObligationSchema = z
  .object({
    code: z.string(),
    message: z.string(),
    owner: z.string(),
    deadline: Instant.nullable(),
    gameKeys: z.array(z.string()),
  })
  .openapi('RemainingObligation');
export type RemainingObligation = z.infer<typeof RemainingObligationSchema>;

export const CompletenessReportSchema = z
  .object({
    complete: z.boolean(),
    expectedGames: z.number().int(),
    proposedGames: z.number().int(),
    scheduledGames: z.number().int(),
    byes: z.array(z.object({ teamEntryId: z.uuid(), count: z.number().int() })),
    issues: z.array(CompletenessIssueSchema),
    remainingObligations: z.array(RemainingObligationSchema),
  })
  .openapi('CompletenessReport');
export type CompletenessReport = z.infer<typeof CompletenessReportSchema>;

export const SolverExplanationSchema = z
  .object({
    hardViolations: z.array(ConstraintViolationSchema),
    preferenceScores: z.array(PreferenceScoreSchema),
    totalPenalty: z.number(),
    candidatesTried: z.number().int(),
    stoppedBy: z.enum(['exhausted', 'candidate_limit', 'time_limit', 'proof']),
    /** Why the outcome is what it is, in plain words (SPK-AT-011). */
    summary: z.string(),
    /**
     * SPK-FIX-001, SPK-SCHED-002: start times left out because the calendar already holds the
     * space then (other bookings and divisions, slot holds, closures), one per space and start.
     * Absent on runs recorded before the generator read the calendar.
     */
    occupiedStartTimes: z.number().int().optional(),
    /**
     * SPK-FIX-001, SPK-SCHED-005: start times left out because the unpublished schedule draft of
     * another division wants the space then, one per space and start, by division. Absent when no
     * such draft was in the way.
     */
    plannedElsewhere: z
      .array(
        z.object({
          divisionId: z.uuid(),
          divisionName: z.string(),
          scheduleDraftId: z.uuid(),
          startTimes: z.number().int(),
        }),
      )
      .optional(),
    /**
     * SPK-SCHED-004: the minutes between two games of one team the run planned with: the larger
     * of the specification's own minimum and the least the schedule accepts at the facility.
     * Absent on runs recorded before this was kept.
     */
    teamRest: z
      .object({
        specified: z.number().int(),
        required: z.number().int(),
        applied: z.number().int(),
      })
      .optional(),
    /**
     * CMP-15 (compressed play, SPK-FIX-004): per facility-local day, the games proposed, the most
     * games running at once, and the official assignments they need (null when the specification
     * states no officials per game). Absent on runs recorded before this report existed.
     */
    dailyDemand: z
      .array(
        z.object({
          date: DateOnly,
          games: z.number().int(),
          peakConcurrentGames: z.number().int(),
          officialAssignments: z.number().int().nullable(),
          peakConcurrentOfficials: z.number().int().nullable(),
        }),
      )
      .optional(),
  })
  .openapi('SolverExplanation');
export type SolverExplanation = z.infer<typeof SolverExplanationSchema>;

export const SolverRunSchema = z
  .object({
    id: z.uuid(),
    specificationId: z.uuid(),
    ruleSetId: z.uuid(),
    searchSettings: SearchSettingsSchema,
    outcome: SolverOutcomeSchema,
    proposal: z.object({ games: z.array(ProposedGameSchema) }).nullable(),
    completenessReport: CompletenessReportSchema,
    explanation: SolverExplanationSchema,
    dryRun: z.boolean(),
    /** The scheduling draft holding the proposal; never published here (SPK-FIX-005). */
    scheduleDraftId: z.uuid().nullable(),
    fixtureIds: z.array(z.uuid()),
    operationId: z.uuid().nullable(),
    startedAt: Instant,
    finishedAt: Instant,
    createdAt: Instant,
  })
  .openapi('SolverRun');
export type SolverRun = z.infer<typeof SolverRunSchema>;

// ---------------------------------------------------------------------------------------------
// Readiness (SPK-READY-001..004, §4.8 GET /v1/fixtures/{id}/readiness)
// ---------------------------------------------------------------------------------------------
export const FixtureReadinessIssueSchema = z
  .object({
    code: z.string(),
    severity: EligibilitySeveritySchema,
    message: z.string(),
    source: z.object({ type: z.string(), id: z.string().nullable() }),
    responsibleRole: z.string(),
    requiredAction: z.string(),
    lastEvaluatedAt: Instant,
    deadline: Instant.nullable(),
  })
  .openapi('FixtureReadinessIssue');
export type FixtureReadinessIssue = z.infer<typeof FixtureReadinessIssueSchema>;

export const ReadinessCheckOutcomeSchema = z
  .object({
    name: z.string(),
    status: ReadinessStatusSchema,
    issueCount: z.number().int(),
  })
  .openapi('ReadinessCheckOutcome');

export const FixtureReadinessSchema = z
  .object({
    fixtureId: z.uuid(),
    fixtureStatus: FixtureStatusSchema,
    status: ReadinessStatusSchema,
    evaluatedAt: Instant,
    scheduledStart: Instant.nullable(),
    checks: z.array(ReadinessCheckOutcomeSchema),
    issues: z.array(FixtureReadinessIssueSchema),
    sides: z.array(
      z.object({
        teamEntryId: z.uuid(),
        teamName: z.string(),
        entryStatus: TeamEntryStatusSchema,
        rosterSize: z.number().int(),
        eligiblePlayers: z.number().int(),
        unknownPlayers: z.number().int(),
        minimumPlayers: z.number().int(),
      }),
    ),
  })
  .openapi('FixtureReadiness');
export type FixtureReadiness = z.infer<typeof FixtureReadinessSchema>;

/** CMP-01 (SPK-READY-001): at most this many fixtures are evaluated by one season readiness read. */
export const SEASON_READINESS_MAX_FIXTURES = 100;

export const SeasonReadinessQuery = z.object({
  /** Fixtures whose scheduled end is after `from`. */
  from: Instant.optional(),
  /** Fixtures whose scheduled start is before `to`. */
  to: Instant.optional(),
});
export type SeasonReadinessQuery = z.infer<typeof SeasonReadinessQuery>;

/** Counts only: unknown evidence stays unknown, never ready (SPK-READY-002). */
export const ReadinessCountsSchema = z
  .object({
    status: ReadinessStatusSchema,
    blockingCount: z.number().int(),
    unknownCount: z.number().int(),
  })
  .openapi('ReadinessCounts');
export type ReadinessCounts = z.infer<typeof ReadinessCountsSchema>;

export const SeasonReadinessSchema = z
  .object({
    seasonId: z.uuid(),
    evaluatedAt: Instant,
    items: z.array(
      ReadinessCountsSchema.extend({
        fixtureId: z.uuid(),
        warningCount: z.number().int(),
        /** Each check's outcome, as the fixture readiness read gives it (names and counts only). */
        checks: z.array(ReadinessCheckOutcomeSchema),
      }),
    ),
  })
  .openapi('SeasonReadiness');
export type SeasonReadiness = z.infer<typeof SeasonReadinessSchema>;

// ---------------------------------------------------------------------------------------------
// My teams and my fixtures (CMP-02, SPK-CAP-001, SCR-C-04, SCR-C-21)
// ---------------------------------------------------------------------------------------------
export const MyTeamEntriesQuery = z.object({ status: TeamEntryStatusSchema.optional() });
export type MyTeamEntriesQuery = z.infer<typeof MyTeamEntriesQuery>;

export const MyTeamEntrySchema = z
  .object({
    teamEntry: TeamEntrySchema,
    teamName: z.string(),
    seasonId: z.uuid(),
    seasonName: z.string(),
    divisionName: z.string().nullable(),
    /** The viewer and the people they hold `view` over who are on the entry. */
    members: z.array(
      z.object({
        personId: z.uuid(),
        roles: z.array(TeamRoleSchema),
        rosterStatus: RosterPlayingStatusSchema.nullable(),
      }),
    ),
    nextFixture: z
      .object({
        fixtureId: z.uuid(),
        scheduledStart: Instant.nullable(),
        opponentTeamName: z.string().nullable(),
        venue: FixtureVenueSchema.nullable(),
        readiness: ReadinessCountsSchema,
      })
      .nullable(),
  })
  .openapi('MyTeamEntry');
export type MyTeamEntry = z.infer<typeof MyTeamEntrySchema>;

/** At most this many days of fixtures are read by one `GET /v1/me/fixtures`. */
export const MY_FIXTURES_MAX_DAYS = 120;

export const MyFixturesQuery = z.object({ from: Instant.optional(), to: Instant.optional() });
export type MyFixturesQuery = z.infer<typeof MyFixturesQuery>;

// ---------------------------------------------------------------------------------------------
// Match sheet (CMP-06, SPK-UX-007, SPK-STAFF-002/005, §4.14)
// ---------------------------------------------------------------------------------------------
/**
 * The field-limited player list an accepted official, league staff or a captain reads: names,
 * jersey numbers, playing status and team roles from the effective roster at kickoff, never dates
 * of birth, contacts, eligibility reasons, suspension details or guardian data. A captain's view
 * carries names and numbers only (no person ids, playing status or roles).
 */
export const MatchSheetSchema = z
  .object({
    fixtureId: z.uuid(),
    scheduledStart: Instant.nullable(),
    status: FixtureStatusSchema,
    venue: FixtureVenueSchema.nullable(),
    view: z.enum(['full', 'captain']),
    sides: z.array(
      z.object({
        entryId: z.uuid(),
        teamName: z.string(),
        players: z.array(
          z.object({
            personId: z.uuid().nullable(),
            displayName: z.string(),
            jerseyNumber: z.number().int().nullable(),
            playingStatus: RosterPlayingStatusSchema.nullable(),
            roles: z.array(TeamRoleSchema),
            /** The player's latest check-in mark (fixture attendance); null when unmarked or in the captain view. */
            attendance: z.enum(['present', 'absent']).nullable(),
            /**
             * False when the league's rules keep the player out of this game (a suspension, an age
             * limit), so the official knows whom not to let play; the reason stays with the league.
             * Null in the captain view, whose roster shows it already.
             */
            mayPlay: z.boolean().nullable(),
          }),
        ),
        /** Players of the side marked present. */
        presentCount: z.number().int(),
      }),
    ),
    /** Whether the viewer may mark players present or absent (POST /v1/fixtures/{id}/attendance). */
    canRecordAttendance: z.boolean(),
  })
  .openapi('MatchSheet');
export type MatchSheet = z.infer<typeof MatchSheetSchema>;

// ---------------------------------------------------------------------------------------------
// Disputes (SPK-RESULT-005)
// ---------------------------------------------------------------------------------------------
export const DisputeSchema = z
  .object({
    id: z.uuid(),
    fixtureId: z.uuid(),
    resultRevisionId: z.uuid().nullable(),
    submittingTeamEntryId: z.uuid().nullable(),
    submittingRole: z.string(),
    submittedBy: ActorSnapshotSchema,
    submittedAt: Instant,
    submissionDeadlineAt: Instant,
    reason: z.string(),
    evidence: z.array(EvidenceRefSchema),
    status: DisputeStatusSchema,
    reviewer: ActorSnapshotSchema.nullable(),
    decision: DisputeDecisionSchema.nullable(),
    decidedAt: Instant.nullable(),
    decisionReason: z.string().nullable(),
    publicationConsequence: PublicationConsequenceSchema.nullable(),
    appealStatus: AppealStatusSummarySchema,
    revision: Revision,
    createdAt: Instant,
    updatedAt: Instant,
  })
  .openapi('Dispute');
export type Dispute = z.infer<typeof DisputeSchema>;

export const CreateDisputeBody = withCommandMeta({
  /** Captains name the entry they dispute for; staff may omit it. */
  teamEntryId: z.uuid().optional(),
  resultRevisionId: z.uuid().optional(),
  evidence: z.array(EvidenceRefSchema).max(20).default([]),
})
  .extend({ reason: Reason })
  .openapi('CreateDisputeRequest');
export type CreateDisputeInput = z.infer<typeof CreateDisputeBody>;

export const DecideDisputeBody = withCommandMeta({
  action: z.enum(['review', 'decide', 'withdraw']),
  decision: DisputeDecisionSchema.optional(),
  publicationConsequence: PublicationConsequenceSchema.optional(),
})
  // the reason is trimmed like the dedicated withdraw path's, so a blank one is no reason
  .extend({ expectedRevision: Revision, reason: Reason.optional() })
  .refine(
    (b) =>
      b.action !== 'decide' ||
      (b.decision !== undefined && b.publicationConsequence !== undefined && !!b.reason),
    {
      message: 'a decision names its outcome, publication consequence and reason',
      path: ['decision'],
    },
  )
  // §4.9, SPK-RESULT-005: league administration withdrawing another party's dispute is an
  // override and names its reason, as the submitter's own POST /disputes/{id}/withdraw does.
  .refine((b) => b.action !== 'withdraw' || !!b.reason, {
    message: 'a withdrawal recorded by league administration requires a reason',
    path: ['reason'],
  })
  .openapi('DecideDisputeRequest');
export type DecideDisputeInput = z.infer<typeof DecideDisputeBody>;

/** CMP-12 (SPK-RESULT-005): the submitter or a captain of the submitting entry withdraws a dispute. */
export const WithdrawDisputeBody = withCommandMeta({})
  .extend({ reason: Reason })
  .openapi('WithdrawDisputeRequest');
export type WithdrawDisputeInput = z.infer<typeof WithdrawDisputeBody>;

/** CMP-05: staff lists, newest first (created_at desc, id desc), keyset cursor. */
export const ListDisputesQuery = PageRequestSchema.extend({
  seasonId: z.uuid().optional(),
  fixtureId: z.uuid().optional(),
  status: DisputeStatusSchema.optional(),
});
export type ListDisputesQuery = z.infer<typeof ListDisputesQuery>;

// ---------------------------------------------------------------------------------------------
// Discipline (SPK-DISC-001..005)
// ---------------------------------------------------------------------------------------------
/** Restricted view (league management): includes the narrative (SPK-DISC-004). */
export const IncidentSchema = z
  .object({
    id: z.uuid(),
    kind: IncidentKindSchema,
    fixtureId: z.uuid().nullable(),
    seasonId: z.uuid().nullable(),
    competitionId: z.uuid().nullable(),
    /** S 4d: the program session an injury or operational incident happened in, and its facility. */
    sessionId: z.uuid().nullable(),
    facilityId: z.uuid().nullable(),
    subjectPersonId: z.uuid().nullable(),
    teamEntryId: z.uuid().nullable(),
    resultRevisionId: z.uuid().nullable(),
    occurredAt: Instant,
    minute: z.number().int().nullable(),
    cardKind: CardKindSchema.nullable(),
    severity: IncidentSeveritySchema,
    summary: z.string(),
    narrative: z.string().nullable(),
    evidence: z.array(EvidenceRefSchema),
    reportedBy: ActorSnapshotSchema,
    status: IncidentStatusSchema,
    closedAt: Instant.nullable(),
    closureNote: z.string().nullable(),
    revision: Revision,
    createdAt: Instant,
    updatedAt: Instant,
  })
  .openapi('Incident');
export type Incident = z.infer<typeof IncidentSchema>;

export const CreateIncidentBody = withCommandMeta({
  kind: IncidentKindSchema,
  fixtureId: z.uuid().optional(),
  seasonId: z.uuid().optional(),
  competitionId: z.uuid().optional(),
  /**
   * S 4d: a program session the incident happened in (with its offering); its assigned coach may
   * report an injury or an operational incident there. Never with a fixture.
   */
  offeringId: z.uuid().optional(),
  sessionId: z.uuid().optional(),
  subjectPersonId: z.uuid().optional(),
  teamEntryId: z.uuid().optional(),
  occurredAt: Instant.optional(),
  minute: z.number().int().min(0).max(200).optional(),
  cardKind: CardKindSchema.optional(),
  severity: IncidentSeveritySchema,
  summary: z.string().trim().min(1).max(300),
  /** Restricted narrative: operational facts only, never diagnosis (SPK-DISC-005). */
  narrative: Note.optional(),
  evidence: z.array(EvidenceRefSchema).max(20).default([]),
})
  .refine((i) => (i.kind === 'card') === (i.cardKind !== undefined), {
    message: 'cardKind is given exactly for card incidents',
    path: ['cardKind'],
  })
  .refine((i) => i.kind !== 'card' || i.subjectPersonId !== undefined, {
    message: 'a card names the carded person',
    path: ['subjectPersonId'],
  })
  .refine((i) => (i.sessionId === undefined) === (i.offeringId === undefined), {
    message: 'a session is named with its offering',
    path: ['offeringId'],
  })
  .refine(
    (i) =>
      i.sessionId === undefined ||
      ((i.kind === 'injury' || i.kind === 'operational') && i.fixtureId === undefined),
    {
      message: 'a session incident is an injury or an operational incident, without a fixture',
      path: ['sessionId'],
    },
  )
  .openapi('CreateIncidentRequest');
export type CreateIncidentInput = z.infer<typeof CreateIncidentBody>;

export const UpdateIncidentBody = withCommandMeta({
  action: z.enum(['review', 'close']),
  closureNote: Note.optional(),
})
  .extend({ expectedRevision: Revision })
  .openapi('UpdateIncidentRequest');
export type UpdateIncidentInput = z.infer<typeof UpdateIncidentBody>;

export const ListIncidentsQuery = z.object({
  fixtureId: z.uuid().optional(),
  sessionId: z.uuid().optional(),
  seasonId: z.uuid().optional(),
  subjectPersonId: z.uuid().optional(),
  status: IncidentStatusSchema.optional(),
});
export type ListIncidentsQuery = z.infer<typeof ListIncidentsQuery>;

export const DisciplinaryDecisionSchema = z
  .object({
    id: z.uuid(),
    incidentId: z.uuid().nullable(),
    subjectPersonId: z.uuid(),
    ruleSetId: z.uuid().nullable(),
    basis: z.string(),
    decision: DisciplinaryDecisionKindSchema,
    details: z.record(z.string(), z.unknown()),
    decidedBy: ActorSnapshotSchema,
    decidedAt: Instant,
    status: DisciplinaryDecisionStatusSchema,
    overturnedAt: Instant.nullable(),
    overturnReason: z.string().nullable(),
    /** The suspension the decision created, when it is a suspension. */
    suspensionId: z.uuid().nullable(),
    revision: Revision,
    createdAt: Instant,
    updatedAt: Instant,
  })
  .openapi('DisciplinaryDecision');
export type DisciplinaryDecision = z.infer<typeof DisciplinaryDecisionSchema>;

export const SuspensionTermsSchema = z
  .object({
    scope: SuspensionScopeSchema,
    competitionIds: z.array(z.uuid()).max(50).default([]),
    effectiveFrom: Instant.optional(),
    effectiveTo: Instant.optional(),
    matchCount: z.number().int().min(1).max(100).optional(),
    completionCriteria: z.string().trim().min(1).max(2000),
  })
  .refine((s) => s.matchCount !== undefined || s.effectiveFrom !== undefined, {
    message: 'a suspension states an effective period or a match count',
    path: ['matchCount'],
  })
  .refine((s) => s.scope !== 'competitions' || s.competitionIds.length > 0, {
    message: 'a competition-scoped suspension names its competitions',
    path: ['competitionIds'],
  })
  .refine(
    (s) =>
      s.effectiveFrom === undefined ||
      s.effectiveTo === undefined ||
      new Date(s.effectiveFrom) < new Date(s.effectiveTo),
    { message: 'effectiveFrom must be before effectiveTo', path: ['effectiveTo'] },
  )
  .openapi('SuspensionTerms');
export type SuspensionTerms = z.infer<typeof SuspensionTermsSchema>;

export const CreateDisciplinaryDecisionBody = withCommandMeta({
  incidentId: z.uuid().optional(),
  subjectPersonId: z.uuid(),
  /** The approved rule-set version the decision applies (SPK-DISC-003). */
  ruleSetId: z.uuid().optional(),
  basis: Reason,
  decision: DisciplinaryDecisionKindSchema,
  details: z.record(z.string(), z.unknown()).optional(),
  /** Required when the decision is a suspension: creates it in `proposed` state. */
  suspension: SuspensionTermsSchema.optional(),
})
  .refine((b) => (b.decision === 'suspension') === (b.suspension !== undefined), {
    message: 'suspension terms are given exactly for a suspension decision',
    path: ['suspension'],
  })
  .openapi('CreateDisciplinaryDecisionRequest');
export type CreateDisciplinaryDecisionInput = z.infer<typeof CreateDisciplinaryDecisionBody>;

export const OverturnDecisionBody = withCommandMeta({})
  .extend({ expectedRevision: Revision, reason: Reason })
  .openapi('OverturnDecisionRequest');
export type OverturnDecisionInput = z.infer<typeof OverturnDecisionBody>;

export const SuspensionSchema = z
  .object({
    id: z.uuid(),
    subjectPersonId: z.uuid(),
    decisionId: z.uuid().nullable(),
    basis: z.string(),
    scope: SuspensionScopeSchema,
    competitionIds: z.array(z.uuid()),
    effectiveFrom: Instant.nullable(),
    effectiveTo: Instant.nullable(),
    matchCount: z.number().int().nullable(),
    matchesServed: z.number().int(),
    servedFixtureIds: z.array(z.uuid()),
    completionCriteria: z.string(),
    /** `manual`, or proposed by the approved rule set from a result's cards (SPK-DISC-003). */
    sourceKind: z.enum(['manual', 'red_card', 'yellow_accumulation']),
    sourceFixtureId: z.uuid().nullable(),
    sourceResultRevisionId: z.uuid().nullable(),
    status: SuspensionStatusSchema,
    approvedBy: ActorSnapshotSchema.nullable(),
    approvedAt: Instant.nullable(),
    appealStatus: AppealStatusSummarySchema,
    overturnedAt: Instant.nullable(),
    overturnReason: z.string().nullable(),
    revision: Revision,
    createdAt: Instant,
    updatedAt: Instant,
  })
  .openapi('Suspension');
export type Suspension = z.infer<typeof SuspensionSchema>;

export const CreateSuspensionBody = withCommandMeta({
  subjectPersonId: z.uuid(),
  decisionId: z.uuid().optional(),
  basis: Reason,
  terms: SuspensionTermsSchema,
}).openapi('CreateSuspensionRequest');
export type CreateSuspensionInput = z.infer<typeof CreateSuspensionBody>;

export const UpdateSuspensionBody = withCommandMeta({
  action: z.enum(['approve', 'overturn']),
})
  .extend({ expectedRevision: Revision })
  .refine((b) => b.action !== 'overturn' || !!b.reason, {
    message: 'overturning requires a reason',
    path: ['reason'],
  })
  .openapi('UpdateSuspensionRequest');
export type UpdateSuspensionInput = z.infer<typeof UpdateSuspensionBody>;

export const ListSuspensionsQuery = z.object({
  subjectPersonId: z.uuid().optional(),
  status: SuspensionStatusSchema.optional(),
});
export type ListSuspensionsQuery = z.infer<typeof ListSuspensionsQuery>;

export const AppealSchema = z
  .object({
    id: z.uuid(),
    subjectPersonId: z.uuid(),
    decisionId: z.uuid().nullable(),
    suspensionId: z.uuid().nullable(),
    disputeId: z.uuid().nullable(),
    grounds: z.string(),
    evidence: z.array(EvidenceRefSchema),
    submittedBy: ActorSnapshotSchema,
    submittedAt: Instant,
    status: AppealStatusSchema,
    reviewer: ActorSnapshotSchema.nullable(),
    decidedAt: Instant.nullable(),
    decisionReason: z.string().nullable(),
    revision: Revision,
    createdAt: Instant,
    updatedAt: Instant,
  })
  .openapi('Appeal');
export type Appeal = z.infer<typeof AppealSchema>;

export const CreateAppealBody = withCommandMeta({
  decisionId: z.uuid().optional(),
  suspensionId: z.uuid().optional(),
  disputeId: z.uuid().optional(),
  /** The person the appeal is made for; a guardian or captain may appeal for them. Staff name them. */
  subjectPersonId: z.uuid().optional(),
  grounds: Reason,
  evidence: z.array(EvidenceRefSchema).max(20).default([]),
})
  .refine(
    (b) => [b.decisionId, b.suspensionId, b.disputeId].filter((v) => v !== undefined).length === 1,
    { message: 'give exactly one of decisionId, suspensionId or disputeId', path: ['decisionId'] },
  )
  .openapi('CreateAppealRequest');
export type CreateAppealInput = z.infer<typeof CreateAppealBody>;

export const DecideAppealBody = withCommandMeta({
  action: z.enum(['review', 'grant', 'deny', 'withdraw']),
})
  // the reason is trimmed, so a blank one is no reason
  .extend({ expectedRevision: Revision, reason: Reason.optional() })
  .refine((b) => !(b.action === 'grant' || b.action === 'deny') || !!b.reason, {
    message: 'an appeal decision requires a reason',
    path: ['reason'],
  })
  // §4.9 (SPK-DISC-001/002): appeals have no submitter withdraw path, so a withdrawal is always
  // league management ending the subject's appeal and resetting the appeal status it set; like
  // a dispute withdrawal on POST /disputes/{id}/decide it names its reason.
  .refine((b) => b.action !== 'withdraw' || !!b.reason, {
    message: 'a withdrawal recorded by league management requires a reason',
    path: ['reason'],
  })
  .openapi('DecideAppealRequest');
export type DecideAppealInput = z.infer<typeof DecideAppealBody>;

export const ListAppealsQuery = PageRequestSchema.extend({
  status: AppealStatusSchema.optional(),
  decisionId: z.uuid().optional(),
});
export type ListAppealsQuery = z.infer<typeof ListAppealsQuery>;

export const ListDisciplinaryDecisionsQuery = PageRequestSchema.extend({
  personId: z.uuid().optional(),
  competitionId: z.uuid().optional(),
  status: DisciplinaryDecisionStatusSchema.optional(),
});
export type ListDisciplinaryDecisionsQuery = z.infer<typeof ListDisciplinaryDecisionsQuery>;

export const ListSolverRunsQuery = PageRequestSchema;
export type ListSolverRunsQuery = z.infer<typeof ListSolverRunsQuery>;

export const ListResultRevisionsQuery = PageRequestSchema.extend({
  status: ResultStatusSchema.optional(),
});
export type ListResultRevisionsQuery = z.infer<typeof ListResultRevisionsQuery>;

/** At most this many specifications are listed for one division (bounded, not paged). */
export const DIVISION_SPECIFICATIONS_LIMIT = 200;

export const FixtureSpecificationListSchema = z
  .object({ items: z.array(FixtureSpecificationSchema) })
  .openapi('FixtureSpecificationList');

// ---------------------------------------------------------------------------------------------
// Tournament pools (CMP-15, §3.16 Tournaments; capability `tournaments`, DEC-016, DEC-078)
// ---------------------------------------------------------------------------------------------
export const PoolSchema = z
  .object({
    id: z.uuid(),
    seasonId: z.uuid(),
    divisionId: z.uuid(),
    name: z.string(),
    entries: z.array(
      z.object({ teamEntryId: z.uuid(), teamName: z.string(), seed: z.number().int().nullable() }),
    ),
    revision: Revision,
    createdAt: Instant,
    updatedAt: Instant,
  })
  .openapi('Pool');
export type Pool = z.infer<typeof PoolSchema>;

export const CreatePoolBody = withCommandMeta({
  name: z.string().trim().min(1).max(200),
}).openapi('CreatePoolRequest');
export type CreatePoolInput = z.infer<typeof CreatePoolBody>;

export const AddPoolEntryBody = withCommandMeta({
  teamEntryId: z.uuid(),
  seed: z.number().int().min(1).max(64).optional(),
}).openapi('AddPoolEntryRequest');
export type AddPoolEntryInput = z.infer<typeof AddPoolEntryBody>;

export const RemovePoolEntryBody = withCommandMeta({})
  .extend({ reason: Reason })
  .openapi('RemovePoolEntryRequest');
export type RemovePoolEntryInput = z.infer<typeof RemovePoolEntryBody>;

/** Pool standings: the pool's official results among its entries, ordered by the rule set. */
export const PoolStandingsSchema = z
  .object({
    poolId: z.uuid(),
    seasonId: z.uuid(),
    divisionId: z.uuid(),
    ruleSetId: z.uuid(),
    ruleSetVersion: z.number().int(),
    computedAt: Instant,
    sourceResultIds: z.array(z.uuid()),
    /** Fixtures between pool entries without an official result yet (seeding waits for none). */
    pendingFixtureIds: z.array(z.uuid()),
    rows: z.array(StandingsRowSchema),
    tiebreakExplanations: z.array(TiebreakExplanationSchema),
  })
  .openapi('PoolStandings');
export type PoolStandings = z.infer<typeof PoolStandingsSchema>;

/** Roles the proposed defaults let publish; the rule set's `resultApproval.approveRoles` adds to them (DEC-065). */
export const ResultPublicationRolesSchema = z.array(StaffRole);

// ---------------------------------------------------------------------------------------------
// OpenAPI registration
// ---------------------------------------------------------------------------------------------
const IdParams = z.object({ id: z.uuid() });
const TAG = 'Competition';
const err = (description: string) => ({
  description,
  content: { 'application/json': { schema: ErrorResponseSchema } },
});
const ok = (description: string, schema: z.ZodType) => ({
  description,
  content: { 'application/json': { schema } },
});
const idempotencyHeader = z.object({ 'Idempotency-Key': z.string().min(8).max(128) });

function command(
  method: 'post' | 'patch',
  path: string,
  summary: string,
  body: z.ZodType | null,
  response: z.ZodType,
  status = 201,
) {
  openApiRegistry.registerPath({
    method,
    path,
    summary,
    tags: [TAG],
    request: {
      params: path.includes('{id}') ? IdParams : undefined,
      headers: idempotencyHeader,
      body: body ? { content: { 'application/json': { schema: body } } } : undefined,
    },
    responses: {
      [status]: ok('Command outcome', response),
      400: err('Validation failed'),
      403: err('Access denied'),
      404: err('Not found or not visible'),
      409: err('Conflict (RESOURCE_CONFLICT, STALE_REVISION, INVALID_TRANSITION, IDEMPOTENCY_*)'),
      422: err('Eligibility failed'),
    },
  });
}

function query(
  path: string,
  summary: string,
  request: z.ZodObject<z.ZodRawShape> | null,
  response: z.ZodType,
) {
  openApiRegistry.registerPath({
    method: 'get',
    path,
    summary,
    tags: [TAG],
    request: {
      params: path.includes('{id}') ? IdParams : undefined,
      query: request ?? undefined,
    },
    responses: {
      200: ok('Result', response),
      403: err('Access denied'),
      404: err('Not found or not visible'),
    },
  });
}

command(
  'post',
  '/fixtures/{id}/results',
  'Submit a result revision (§4.8, SPK-STAFF-005, SPK-RESULT-001)',
  SubmitResultBody,
  ResultRevisionSchema,
);
query(
  '/fixtures/{id}/results',
  'List the result revisions of a fixture',
  null,
  z.array(ResultRevisionSchema),
);
query('/results/{id}', 'Read a result revision', null, ResultRevisionSchema);
command(
  'post',
  '/results/{id}/submit',
  'Resubmit a returned result revision',
  ResubmitResultBody,
  ResultRevisionSchema,
  200,
);
command(
  'post',
  '/results/{id}/return',
  'Return a submitted result for correction',
  ReturnResultBody,
  ResultRevisionSchema,
  200,
);
command(
  'post',
  '/results/{id}/publish',
  'Make an approved result official and recalculate standings (§4.8, SPK-RESULT-004)',
  PublishResultBody,
  PublishResultOutcomeSchema,
  200,
);
query(
  '/seasons/{id}/standings',
  'Official standings with tiebreak explanations; a divided season needs divisionId (SPK-RESULT-003, CMP-12)',
  StandingsQuery,
  StandingsSchema,
);
query(
  '/seasons/{id}/result-revisions',
  'Result revisions of a season, newest first (CMP-05, SPK-RESULT-004)',
  ListResultRevisionsQuery,
  pageSchema(ResultRevisionSchema),
);
query(
  '/seasons/{id}/readiness',
  'Readiness counts of each fixture of a season in one read (CMP-01, SPK-READY-001)',
  SeasonReadinessQuery,
  SeasonReadinessSchema,
);
query(
  '/me/team-entries',
  'The teams I and the people I may view are on, with the next fixture (CMP-02, SPK-CAP-001)',
  MyTeamEntriesQuery,
  z.array(MyTeamEntrySchema),
);
query(
  '/me/fixtures',
  'Fixtures of my and my children’s teams in a window of at most 120 days (CMP-02)',
  MyFixturesQuery,
  z.array(FixtureDetailSchema),
);
query(
  '/fixtures/{id}/match-sheet',
  'Field-limited match sheet for accepted officials, captains and league staff (CMP-06, SPK-UX-007)',
  null,
  MatchSheetSchema,
);

command(
  'post',
  '/seasons/{id}/bracket-nodes',
  'Create a bracket node',
  CreateBracketNodeBody,
  BracketNodeSchema,
);
query(
  '/seasons/{id}/bracket-nodes',
  'List bracket nodes',
  ListBracketNodesQuery,
  z.array(BracketNodeSchema),
);
command(
  'post',
  '/divisions/{id}/bracket-nodes/generate',
  "Create a division's single-elimination bracket from its playoff structure (SPK-COMP-001)",
  GenerateBracketBody,
  z.array(BracketNodeSchema),
);
command(
  'post',
  '/bracket-nodes/{id}/publish',
  'Publish a bracket node',
  PublishBracketNodeBody,
  BracketNodeSchema,
  200,
);
command(
  'post',
  '/bracket-nodes/{id}/seed-from-standings',
  'Seed an unpublished bracket node from final division or pool standings (CMP-10, CMP-15)',
  SeedFromStandingsBody,
  BracketNodeSchema,
  200,
);

command(
  'post',
  '/divisions/{id}/fixture-specifications',
  'Define a fixture specification (SPK-FIX-001)',
  CreateFixtureSpecificationBody,
  FixtureSpecificationSchema,
);
query(
  '/fixture-specifications/{id}',
  'Read a fixture specification',
  null,
  FixtureSpecificationSchema,
);
command(
  'patch',
  '/fixture-specifications/{id}',
  'Change a fixture specification not in use by an open schedule draft (CMP-12, SPK-FIX-001)',
  UpdateFixtureSpecificationBody,
  FixtureSpecificationSchema,
  200,
);
query(
  '/divisions/{id}/fixture-specifications',
  'The fixture specifications of a division (CMP-05)',
  null,
  FixtureSpecificationListSchema,
);
query(
  '/fixture-specifications/{id}/solver-runs',
  'Solver runs of a specification, newest first (CMP-05, SPK-FIX-004)',
  ListSolverRunsQuery,
  pageSchema(SolverRunSchema),
);
command(
  'post',
  '/fixture-specifications/{id}/generate',
  'Generate a fixture proposal as a scheduling draft (SPK-FIX-002..005)',
  GenerateFixturesBody,
  SolverRunSchema,
);
query('/solver-runs/{id}', 'Read a solver run', null, SolverRunSchema);

query(
  '/fixtures/{id}/readiness',
  'Explain current readiness (§4.8, SPK-READY-001..004)',
  null,
  FixtureReadinessSchema,
);

command(
  'post',
  '/fixtures/{id}/disputes',
  'Submit a dispute (SPK-RESULT-005)',
  CreateDisputeBody,
  DisputeSchema,
);
query('/fixtures/{id}/disputes', 'List the disputes of a fixture', null, z.array(DisputeSchema));
query(
  '/disputes',
  'Disputes by season, fixture and status (CMP-05, SPK-RESULT-005)',
  ListDisputesQuery,
  pageSchema(DisputeSchema),
);
query('/disputes/{id}', 'Read a dispute', null, DisputeSchema);
command(
  'post',
  '/disputes/{id}/withdraw',
  'Withdraw a dispute (submitter or a captain of the submitting entry; CMP-12)',
  WithdrawDisputeBody,
  DisputeSchema,
  200,
);
command(
  'post',
  '/disputes/{id}/decide',
  'Review, decide or withdraw a dispute (a decision or a withdrawal names its reason)',
  DecideDisputeBody,
  DisputeSchema,
  200,
);

command(
  'post',
  '/incidents',
  'Record a restricted incident (SPK-DISC-001/004/005)',
  CreateIncidentBody,
  IncidentSchema,
);
query(
  '/incidents',
  'List incidents (league management)',
  ListIncidentsQuery,
  z.array(IncidentSchema),
);
query('/incidents/{id}', 'Read an incident', null, IncidentSchema);
command(
  'patch',
  '/incidents/{id}',
  'Review or close an incident',
  UpdateIncidentBody,
  IncidentSchema,
  200,
);
command(
  'post',
  '/disciplinary-decisions',
  'Issue a disciplinary decision (SPK-DISC-003)',
  CreateDisciplinaryDecisionBody,
  DisciplinaryDecisionSchema,
);
query(
  '/disciplinary-decisions',
  'Disciplinary decisions by person, competition and status (CMP-05, SPK-DISC-003)',
  ListDisciplinaryDecisionsQuery,
  pageSchema(DisciplinaryDecisionSchema),
);
query('/disciplinary-decisions/{id}', 'Read a decision', null, DisciplinaryDecisionSchema);
command(
  'post',
  '/disciplinary-decisions/{id}/overturn',
  'Overturn a decision after authorized review',
  OverturnDecisionBody,
  DisciplinaryDecisionSchema,
  200,
);
command(
  'post',
  '/suspensions',
  'Propose a suspension (SPK-DISC-002)',
  CreateSuspensionBody,
  SuspensionSchema,
);
query('/suspensions', 'List suspensions', ListSuspensionsQuery, z.array(SuspensionSchema));
query('/suspensions/{id}', 'Read a suspension', null, SuspensionSchema);
command(
  'patch',
  '/suspensions/{id}',
  'Approve or overturn a suspension',
  UpdateSuspensionBody,
  SuspensionSchema,
  200,
);
command('post', '/appeals', 'Submit an appeal', CreateAppealBody, AppealSchema);
query(
  '/appeals',
  'Appeals by status and decision (CMP-05, SPK-DISC-005)',
  ListAppealsQuery,
  pageSchema(AppealSchema),
);
query('/appeals/{id}', 'Read an appeal', null, AppealSchema);
command(
  'post',
  '/appeals/{id}/decide',
  'Review, grant, deny or withdraw an appeal (a decision or a withdrawal names its reason)',
  DecideAppealBody,
  AppealSchema,
  200,
);

command(
  'post',
  '/divisions/{id}/pools',
  'Create a tournament pool in a division (CMP-15; capability tournaments)',
  CreatePoolBody,
  PoolSchema,
);
query(
  '/divisions/{id}/pools',
  "A division's tournament pools, by name (CMP-15; readable while the capability is off)",
  null,
  z.array(PoolSchema),
);
query('/pools/{id}', 'Read a tournament pool', null, PoolSchema);
command(
  'post',
  '/pools/{id}/entries',
  'Place a division entry in a pool (CMP-15; capability tournaments)',
  AddPoolEntryBody,
  PoolSchema,
  200,
);
openApiRegistry.registerPath({
  method: 'post',
  path: '/pools/{id}/entries/{teamEntryId}/remove',
  summary: 'Remove an entry from a pool (CMP-15; never gated by capability tournaments)',
  tags: [TAG],
  request: {
    params: z.object({ id: z.uuid(), teamEntryId: z.uuid() }),
    headers: idempotencyHeader,
    body: { content: { 'application/json': { schema: RemovePoolEntryBody } } },
  },
  responses: {
    200: ok('Command outcome', PoolSchema),
    400: err('Validation failed'),
    403: err('Access denied'),
    404: err('Not found or not visible'),
    409: err('Conflict (STALE_REVISION, IDEMPOTENCY_*)'),
  },
});
query(
  '/pools/{id}/standings',
  'Pool standings with the rule set tiebreakers (CMP-15)',
  null,
  PoolStandingsSchema,
);
