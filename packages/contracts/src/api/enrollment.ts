import { z } from '../zod';
import { CapabilityIdSchema } from '../capabilities';
import { Revision, withCommandMeta } from '../commands';
import { CurrencyCode } from '../money';
import { ErrorResponseSchema, openApiRegistry } from '../openapi';
import { PageRequestSchema, pageSchema } from '../pagination';
import { Instant } from '../time';
import {
  AddonSelectionSchema,
  CapacityUnitKindSchema,
  ChargeLineSchema,
  OfferingKindSchema,
  PricingBasisSchema,
} from './catalog';
import { EligibilitySeveritySchema } from './competition';

/**
 * Enrollment module API contract (specification §3.3 SPK-REG-001..010, §3.6 SPK-PLACE-001..005,
 * §3.13 SPK-YOUTH-001..007, §4.4 Participation + Capacity, §4.6, §4.7 invariants 2, 3, 7, §4.8
 * `POST /v1/enrollments/{id}/transfer` and `POST /v1/waitlist-offers/{id}/accept`).
 * Organization scope always comes from the authenticated principal.
 */

// ---------------------------------------------------------------------------------------------
// Vocabulary (mirrored by the database check constraints in migration 0500 and the §4.6 machines)
// ---------------------------------------------------------------------------------------------

/**
 * SPK-REG-001 registration intents, and the Package G purchases a basket line can carry (ENR-10,
 * §3.16): a membership, a session package, a party request. A rental or party request is created
 * only with its reservation and staffing (POST /bookings, SPK-COND-003), never as a bare line.
 */
export const RegistrationIntentSchema = z
  .enum([
    'individual_league',
    'join_team',
    'create_team_entry',
    'youth',
    'trial',
    'makeup',
    'pickup',
    'rental_request',
    'membership',
    'package_purchase',
    'party_request',
  ])
  .openapi('RegistrationIntent');
export type RegistrationIntent = z.infer<typeof RegistrationIntentSchema>;

export const ApplicationStatusSchema = z
  .enum(['draft', 'submitted', 'awaiting_review', 'accepted', 'declined', 'withdrawn'])
  .openapi('ApplicationStatus');
export const EnrollmentStatusSchema = z
  .enum(['pending', 'confirmed', 'canceled', 'transferred', 'completed'])
  .openapi('EnrollmentStatus');
export const PlacementStatusSchema = z
  .enum(['unassigned', 'proposed', 'assigned', 'released'])
  .openapi('PlacementStatus');
export const HoldStatusSchema = z
  .enum(['active', 'committed', 'released', 'expired'])
  .openapi('HoldStatus');
export const SessionBookingStatusSchema = z
  .enum(['pending', 'confirmed', 'canceled', 'expired'])
  .openapi('SessionBookingStatus');
export const BasketStatusSchema = z
  .enum([
    'open',
    'held',
    'checking_out',
    'fulfilled',
    'partially_fulfilled',
    'expired',
    'released',
    'abandoned',
  ])
  .openapi('BasketStatus');
export const FulfillmentModeSchema = z
  .enum(['all_or_nothing', 'partial'])
  .openapi('FulfillmentMode');
export const BasketLineOutcomeSchema = z
  .enum(['pending', 'held', 'confirmed', 'failed', 'released'])
  .openapi('BasketLineOutcome');
export const CapacityPoolScopeTypeSchema = z
  .enum(['offering', 'session', 'division', 'team_entry', 'camp_group', 'rental', 'addon'])
  .openapi('CapacityPoolScopeType');
export const CapacityConstraintKindSchema = z
  .enum(['commercial', 'staffing', 'space'])
  .openapi('CapacityConstraintKind');
export const WaitlistEntryStatusSchema = z
  .enum(['waiting', 'offered', 'accepted', 'expired', 'withdrawn', 'removed'])
  .openapi('WaitlistEntryStatus');
export const WaitlistOfferStatusSchema = z
  .enum(['offered', 'accepted', 'expired', 'declined'])
  .openapi('WaitlistOfferStatus');
export const WaitlistPriorityBasisSchema = z
  .enum(['joined_at', 'priority_tier', 'returning', 'manual'])
  .openapi('WaitlistPriorityBasis');
export const MakeupEntitlementStatusSchema = z
  .enum(['active', 'exhausted', 'expired', 'revoked'])
  .openapi('MakeupEntitlementStatus');
export const MakeupOriginKindSchema = z
  .enum(['session_canceled', 'absence', 'policy_event', 'manual'])
  .openapi('MakeupOriginKind');
export const SessionBookingKindSchema = z
  .enum(['pickup', 'trial', 'makeup', 'session'])
  .openapi('SessionBookingKind');
export const TrialParticipationStatusSchema = z
  .enum(['scheduled', 'attended', 'no_show', 'canceled', 'converted'])
  .openapi('TrialParticipationStatus');

const Reason = z.string().trim().min(1).max(2000);
const Note = z.string().trim().max(2000);
const Quantity = z.number().int().min(1).max(1000);

// ---------------------------------------------------------------------------------------------
// Shared value objects
// ---------------------------------------------------------------------------------------------

/** SPK-REG-002: an understandable reason with its source and the permitted next action. */
export const RegistrationEligibilityReasonSchema = z
  .object({
    code: z.string(),
    severity: EligibilitySeveritySchema,
    message: z.string(),
    source: z.object({ type: z.string(), id: z.string().nullable() }),
    requiredAction: z.string(),
  })
  .openapi('RegistrationEligibilityReason');
export type RegistrationEligibilityReason = z.infer<typeof RegistrationEligibilityReasonSchema>;

/** SPK-REG-002 permitted alternatives offered when eligibility fails. */
export const EligibilityAlternativeSchema = z
  .object({
    kind: z.enum([
      'join_waitlist',
      'trial',
      'other_offering',
      'request_placement',
      'complete_acknowledgment',
      'contact_staff',
    ]),
    message: z.string(),
    offeringId: z.uuid().nullable().default(null),
  })
  .openapi('EligibilityAlternative');
export type EligibilityAlternative = z.infer<typeof EligibilityAlternativeSchema>;

export const EligibilityResultSchema = z
  .object({
    eligible: z.boolean(),
    policyVersionId: z.uuid().nullable(),
    referenceDate: z.iso.date().nullable(),
    evaluatedAt: Instant,
    reasons: z.array(RegistrationEligibilityReasonSchema),
    alternatives: z.array(EligibilityAlternativeSchema),
    /** True when a staff override replaced a failed evaluation (SPK-REG-002). */
    overridden: z.boolean().default(false),
  })
  .openapi('EligibilityResult');
export type EligibilityResult = z.infer<typeof EligibilityResultSchema>;

export const EligibilityOverrideSchema = z
  .object({
    actorPersonId: z.uuid().nullable(),
    actorLabel: z.string(),
    reason: z.string(),
    overriddenAt: Instant,
    originalReasons: z.array(RegistrationEligibilityReasonSchema),
  })
  .openapi('EligibilityOverride');
export type EligibilityOverride = z.infer<typeof EligibilityOverrideSchema>;

/**
 * Price basis copied from the catalog price rule effective when the line was added, refreshed from
 * the rule effective when it is held (SPK-PAY-001/002).
 */
export const PriceSnapshotSchema = z
  .object({
    priceRuleId: z.uuid(),
    basePriceMinor: z.number().int(),
    currency: CurrencyCode,
    chargeLines: z.array(ChargeLineSchema),
    /**
     * Present when the line is not a plain term price (SPK-PAY-013 per session, SPK-PAY-014 a
     * price tier, SPK-PAY-015 a member price): what the line is estimated to cost each, worked
     * out from the same facts a quote uses (the tier, the participant's membership, the sessions
     * still to attend) at `estimatedAt`. It is an estimate: the quote decides, at its own instant.
     * Absent for a plain term price, where `basePriceMinor` is the price each, as before.
     */
    estimate: z
      .object({
        pricingBasis: PricingBasisSchema,
        tier: z.object({ id: z.uuid(), code: z.string(), name: z.string() }).nullable(),
        appliedPrice: z.enum(['standard', 'member']),
        /** The price chosen before any multiplication (the tier's, the member's or the base). */
        appliedPriceMinor: z.number().int(),
        /** The sessions counted for a `per_session` price; null for a `term` price. */
        sessionCount: z.number().int().nullable(),
        unitPriceMinor: z.number().int(),
        estimatedAt: Instant,
      })
      .optional(),
  })
  .openapi('PriceSnapshot');
export type PriceSnapshot = z.infer<typeof PriceSnapshotSchema>;

// ---------------------------------------------------------------------------------------------
// Tier, day, add-on and uniform choices of a registration (proposed amendments PA-03, PA-07)
// ---------------------------------------------------------------------------------------------

/**
 * An add-on selected for a basket line (SPK-PAY-014, PA-03): once for the registration
 * (`sessionIds` empty) or for the listed sessions, each of which the participant attends.
 * `priceMinor` is the add-on's price each, as catalog states it when the basket is read.
 */
export const BasketLineAddonSchema = z
  .object({
    addonId: z.uuid(),
    code: z.string(),
    name: z.string(),
    selection: AddonSelectionSchema,
    sessionIds: z.array(z.uuid()),
    priceMinor: z.number().int(),
    currency: CurrencyCode,
    /** The number of times the price is charged: the sessions selected, or 1. */
    quantity: z.number().int(),
  })
  .openapi('BasketLineAddon');
export type BasketLineAddon = z.infer<typeof BasketLineAddonSchema>;

/**
 * The uniform chosen for a basket line (SPK-REG-012, PA-07). `heldUniformOrderId` names the
 * handed-over uniform with the same item key the participant already holds, when there is one
 * (the fact the returning-participant rule of the offering reads).
 */
export const BasketLineUniformSchema = z
  .object({
    offeringUniformId: z.uuid(),
    itemKey: z.string(),
    name: z.string(),
    size: z.string(),
    priceMinor: z.number().int().nullable(),
    currency: CurrencyCode.nullable(),
    returningHolderFree: z.boolean(),
    heldUniformOrderId: z.uuid().nullable(),
  })
  .openapi('BasketLineUniform');
export type BasketLineUniform = z.infer<typeof BasketLineUniformSchema>;

export const AddBasketLineAddonSchema = z
  .object({
    addonId: z.uuid(),
    /** The sessions the add-on is wanted for (an add-on selected per session); else omitted. */
    sessionIds: z.array(z.uuid()).min(1).max(120).optional(),
  })
  .openapi('AddBasketLineAddon');

export const AddBasketLineUniformSchema = z
  .object({ offeringUniformId: z.uuid(), size: z.string().trim().min(1).max(30) })
  .openapi('AddBasketLineUniform');

/** The lifecycle of a uniform order (UniformOrderMachine, SPK-REG-012). */
export const UniformOrderStatusSchema = z
  .enum(['ordered', 'paid', 'handed_over', 'canceled'])
  .openapi('UniformOrderStatus');
export type UniformOrderStatus = z.infer<typeof UniformOrderStatusSchema>;

/**
 * A uniform ordered with a registration (SPK-REG-012, PA-07): what was chosen, whether it is
 * paid, and whether it was handed over, by whom and when. `ordered` while the registration is
 * pending, `paid` once it is confirmed (a uniform that is not charged is `paid` with nothing
 * owed), `handed_over` by the hand-over command, `canceled` with a registration that ended before
 * the hand-over.
 */
export const UniformOrderSchema = z
  .object({
    id: z.uuid(),
    enrollmentId: z.uuid(),
    offeringId: z.uuid(),
    offeringUniformId: z.uuid(),
    teamEntryId: z.uuid().nullable(),
    participantPersonId: z.uuid(),
    /** The participant's name, read after the list was authorized; null if identity lost them. */
    participantDisplayName: z.string().nullable(),
    itemKey: z.string(),
    name: z.string(),
    size: z.string(),
    priceMinor: z.number().int().nullable(),
    currency: CurrencyCode.nullable(),
    status: UniformOrderStatusSchema,
    orderedAt: Instant,
    paidAt: Instant.nullable(),
    handedOverAt: Instant.nullable(),
    /** The staff member who handed it over (their name as recorded with the hand-over). */
    handedOverBy: z.string().nullable(),
    canceledAt: Instant.nullable(),
    revision: Revision,
  })
  .openapi('UniformOrder');
export type UniformOrder = z.infer<typeof UniformOrderSchema>;

export const ListUniformOrdersQuery = z
  .object({ offeringId: z.uuid().optional(), teamEntryId: z.uuid().optional() })
  .refine((v) => v.offeringId !== undefined || v.teamEntryId !== undefined, {
    message: 'name the offering or the team entry',
    path: ['offeringId'],
  });
export type ListUniformOrdersQuery = z.infer<typeof ListUniformOrdersQuery>;

export const HandOverUniformBody = withCommandMeta({}).openapi('HandOverUniformRequest');
export type HandOverUniformInput = z.infer<typeof HandOverUniformBody>;

/** Undoing a hand-over is a recorded correction with its reason (never a rewrite). */
export const CorrectUniformHandOverBody = withCommandMeta({})
  .extend({ reason: z.string().trim().min(3).max(500) })
  .openapi('CorrectUniformHandOverRequest');
export type CorrectUniformHandOverInput = z.infer<typeof CorrectUniformHandOverBody>;

export const PolicyReferencesSchema = z
  .object({
    eligibilityPolicyVersionId: z.uuid().nullable(),
    cancellationPolicyVersionId: z.uuid().nullable(),
    requiredFormPolicyVersionIds: z.array(z.uuid()),
    approvalPolicyVersionId: z.uuid().nullable().default(null),
    /** ENR-13: the approved booking terms version a rental or party line was booked under. */
    bookingTermsPolicyVersionId: z.uuid().nullable().default(null),
  })
  .openapi('PolicyReferences');
export type PolicyReferences = z.infer<typeof PolicyReferencesSchema>;

/** Actor snapshot kept on records so the staff actor is distinct from participant and payer (SPK-REG-009). */
export const RegistrationActorSnapshotSchema = z
  .object({
    kind: z.enum(['anonymous', 'customer', 'staff', 'system']),
    accountId: z.uuid().nullable(),
    personId: z.uuid().nullable(),
    staffRoles: z.array(z.string()),
    actorLabel: z.string(),
  })
  .openapi('RegistrationActorSnapshot');
export type RegistrationActorSnapshot = z.infer<typeof RegistrationActorSnapshotSchema>;

// ---------------------------------------------------------------------------------------------
// Applications (§4.4 Application)
// ---------------------------------------------------------------------------------------------

export const ApplicationSchema = z
  .object({
    id: z.uuid(),
    offeringId: z.uuid(),
    participantPersonId: z.uuid(),
    intent: RegistrationIntentSchema,
    status: ApplicationStatusSchema,
    submittedBy: RegistrationActorSnapshotSchema,
    submittedByPersonId: z.uuid().nullable(),
    payerPersonId: z.uuid().nullable(),
    eligibility: EligibilityResultSchema.nullable(),
    override: EligibilityOverrideSchema.nullable(),
    requiresApproval: z.boolean(),
    teamEntryId: z.uuid().nullable(),
    sessionId: z.uuid().nullable(),
    notes: z.string().nullable(),
    submittedAt: Instant.nullable(),
    decidedAt: Instant.nullable(),
    decidedByPersonId: z.uuid().nullable(),
    decisionReason: z.string().nullable(),
    withdrawnAt: Instant.nullable(),
    revision: Revision,
    createdAt: Instant,
    updatedAt: Instant,
  })
  .openapi('Application');
export type Application = z.infer<typeof ApplicationSchema>;

export const CreateApplicationBody = withCommandMeta({
  offeringId: z.uuid(),
  participantPersonId: z.uuid(),
  intent: RegistrationIntentSchema,
  payerPersonId: z.uuid().optional(),
  teamEntryId: z.uuid().optional(),
  sessionId: z.uuid().optional(),
  notes: Note.optional(),
})
  .refine((v) => v.intent !== 'join_team' || v.teamEntryId !== undefined, {
    message: 'join_team requires teamEntryId',
    path: ['teamEntryId'],
  })
  .openapi('CreateApplicationRequest');
export type CreateApplicationInput = z.infer<typeof CreateApplicationBody>;

export const OverrideEligibilityBody = withCommandMeta({})
  .extend({ reason: Reason, expectedRevision: Revision })
  .openapi('OverrideEligibilityRequest');
export type OverrideEligibilityInput = z.infer<typeof OverrideEligibilityBody>;

export const DecideApplicationBody = withCommandMeta({})
  .extend({ expectedRevision: Revision })
  .openapi('DecideApplicationRequest');
export type DecideApplicationInput = z.infer<typeof DecideApplicationBody>;

export const DeclineApplicationBody = withCommandMeta({})
  .extend({ reason: Reason, expectedRevision: Revision })
  .openapi('DeclineApplicationRequest');
export type DeclineApplicationInput = z.infer<typeof DeclineApplicationBody>;

export const WithdrawApplicationBody = withCommandMeta({}).openapi('WithdrawApplicationRequest');
export type WithdrawApplicationInput = z.infer<typeof WithdrawApplicationBody>;

/** ENR-02 (§4.5): keyset pages, newest first (created_at desc, id desc). */
export const ListApplicationsQuery = PageRequestSchema.extend({
  offeringId: z.uuid().optional(),
  participantPersonId: z.uuid().optional(),
  status: ApplicationStatusSchema.optional(),
});
export type ListApplicationsQuery = z.infer<typeof ListApplicationsQuery>;

// ---------------------------------------------------------------------------------------------
// Capacity pools and holds (§4.4 CapacityPool, Hold; SPK-REG-005/006; SPK-YOUTH-002)
// ---------------------------------------------------------------------------------------------

export const CapacityPoolSchema = z
  .object({
    id: z.uuid(),
    offeringId: z.uuid().nullable(),
    scopeType: CapacityPoolScopeTypeSchema,
    scopeId: z.uuid(),
    unit: CapacityUnitKindSchema,
    constraintKind: CapacityConstraintKindSchema,
    capacity: z.number().int(),
    committed: z.number().int(),
    held: z.number().int(),
    /** capacity - committed - held: what one more hold could take right now. */
    available: z.number().int(),
    participantsPerStaff: z.number().int().nullable(),
    staffCount: z.number().int().nullable(),
    status: z.enum(['active', 'closed']),
    revision: Revision,
    createdAt: Instant,
    updatedAt: Instant,
  })
  .openapi('CapacityPool');
export type CapacityPool = z.infer<typeof CapacityPoolSchema>;

export const CreateCapacityPoolBody = withCommandMeta({
  offeringId: z.uuid().optional(),
  scopeType: CapacityPoolScopeTypeSchema,
  scopeId: z.uuid(),
  unit: CapacityUnitKindSchema,
  constraintKind: CapacityConstraintKindSchema.default('commercial'),
  capacity: z.number().int().min(0).max(1_000_000),
  participantsPerStaff: z.number().int().min(1).optional(),
  staffCount: z.number().int().min(0).optional(),
})
  .refine(
    (v) =>
      v.constraintKind !== 'staffing' ||
      (v.participantsPerStaff !== undefined && v.staffCount !== undefined),
    { message: 'a staffing pool needs participantsPerStaff and staffCount', path: ['staffCount'] },
  )
  .openapi('CreateCapacityPoolRequest');
export type CreateCapacityPoolInput = z.infer<typeof CreateCapacityPoolBody>;

/** SPK-YOUTH-002: raising a staffing pool is explicit (staff count) and needs a reason. */
export const AdjustCapacityPoolBody = withCommandMeta({
  capacity: z.number().int().min(0).max(1_000_000).optional(),
  staffCount: z.number().int().min(0).optional(),
})
  .extend({ reason: Reason, expectedRevision: Revision })
  .openapi('AdjustCapacityPoolRequest');
export type AdjustCapacityPoolInput = z.infer<typeof AdjustCapacityPoolBody>;

export const SyncOfferingPoolsBody = withCommandMeta({}).openapi('SyncOfferingPoolsRequest');
export type SyncOfferingPoolsInput = z.infer<typeof SyncOfferingPoolsBody>;

export const ListCapacityPoolsQuery = z.object({
  offeringId: z.uuid().optional(),
  scopeType: CapacityPoolScopeTypeSchema.optional(),
  scopeId: z.uuid().optional(),
});
export type ListCapacityPoolsQuery = z.infer<typeof ListCapacityPoolsQuery>;

export const HoldSchema = z
  .object({
    id: z.uuid(),
    poolId: z.uuid(),
    quantity: z.number().int(),
    ownerKind: z.enum(['basket', 'waitlist_offer', 'session_booking', 'placement', 'staff']),
    ownerId: z.uuid().nullable(),
    basketId: z.uuid().nullable(),
    status: HoldStatusSchema,
    acquiredAt: Instant,
    /** Server-owned expiry; a client countdown is informational (SPK-REG-006). */
    expiresAt: Instant,
    committedAt: Instant.nullable(),
    releasedAt: Instant.nullable(),
    expiredAt: Instant.nullable(),
    releaseReason: z.string().nullable(),
    revision: Revision,
  })
  .openapi('Hold');
export type Hold = z.infer<typeof HoldSchema>;

// ---------------------------------------------------------------------------------------------
// Baskets (SPK-REG-004, SPK-REG-009)
// ---------------------------------------------------------------------------------------------

export const BasketLineSchema = z
  .object({
    id: z.uuid(),
    basketId: z.uuid(),
    sequence: z.number().int(),
    participantPersonId: z.uuid(),
    offeringId: z.uuid(),
    offeringKind: OfferingKindSchema.nullable(),
    sessionId: z.uuid().nullable(),
    teamEntryId: z.uuid().nullable(),
    intent: RegistrationIntentSchema,
    quantity: z.number().int(),
    applicationId: z.uuid().nullable(),
    applicationStatus: ApplicationStatusSchema.nullable(),
    /** SPK-AT-019: the trial this follow-up line was opened from. */
    trialParticipationId: z.uuid().nullable(),
    entitlementDefinitionId: z.uuid().nullable(),
    equivalenceKey: z.string().nullable(),
    eligibility: EligibilityResultSchema.nullable(),
    price: PriceSnapshotSchema.nullable(),
    policies: PolicyReferencesSchema,
    requiresApproval: z.boolean(),
    enrollmentId: z.uuid().nullable(),
    outcome: BasketLineOutcomeSchema,
    outcomeReason: z.string().nullable(),
    /** SPK-PAY-014 (PA-03): the price tier the line names; null when it names none. */
    priceTierId: z.uuid().nullable(),
    /**
     * SPK-PAY-014 (PA-03): the sessions the participant attends, when the line's tier says which
     * (all of them, or the ones the customer chose); null for a line without a tier, which
     * attends the offering as before.
     */
    selectedSessionIds: z.array(z.uuid()).nullable(),
    /** SPK-PAY-014 (PA-03): the add-ons selected for the line. */
    addons: z.array(BasketLineAddonSchema),
    /** SPK-REG-012 (PA-07): the uniform chosen for the participant; null when none. */
    uniform: BasketLineUniformSchema.nullable(),
    revision: Revision,
  })
  .openapi('BasketLine');
export type BasketLine = z.infer<typeof BasketLineSchema>;

// ---------------------------------------------------------------------------------------------
// Reserve and pay at the front desk (SPK-REG-006, SPK-PAY-002, SPK-PAY-012)
// ---------------------------------------------------------------------------------------------

/** `waiting` until paid at the desk, released (by the family or staff) or past its deadline. */
export const DeskReservationStatusSchema = z
  .enum(['waiting', 'paid', 'released', 'expired'])
  .openapi('DeskReservationStatus');
export type DeskReservationStatus = z.infer<typeof DeskReservationStatusSchema>;

/** The front desk a reservation is paid at, with its zone (SPK-SCHED-008). */
export const DeskReservationFacilitySchema = z
  .object({ id: z.uuid(), name: z.string(), timezone: z.string() })
  .openapi('DeskReservationFacility');

/**
 * A held basket the family pays for at the front desk: the places stay held until `payBy`, then
 * they are released. `code` is what the family says at the desk (six letters and digits, without
 * the ones that are easily misread).
 */
export const DeskReservationSchema = z
  .object({
    id: z.uuid(),
    basketId: z.uuid(),
    code: z.string(),
    status: DeskReservationStatusSchema,
    reservedAt: Instant,
    payBy: Instant,
    facility: DeskReservationFacilitySchema,
    closedAt: Instant.nullable(),
  })
  .openapi('DeskReservation');
export type DeskReservation = z.infer<typeof DeskReservationSchema>;

export const BasketSchema = z
  .object({
    id: z.uuid(),
    ownerPersonId: z.uuid(),
    payerPersonId: z.uuid().nullable(),
    createdBy: RegistrationActorSnapshotSchema,
    /** Present when a staff actor assisted (SPK-REG-009); never the participant, payer or signer. */
    assistedByPersonId: z.uuid().nullable(),
    fulfillmentMode: FulfillmentModeSchema,
    partialAcceptedAt: Instant.nullable(),
    status: BasketStatusSchema,
    holdExpiresAt: Instant.nullable(),
    currency: CurrencyCode.nullable(),
    /**
     * Sum of the line prices before taxes, fees and discounts (minor units): each line's base
     * price, or its estimate where it has one, plus its add-ons and its priced uniform. Finance's
     * quote is what is charged.
     */
    subtotalMinor: z.number().int(),
    /** True when any line awaits human approval (SPK-REG-007: approval before payment capture). */
    approvalPending: z.boolean(),
    orderRef: z.string().nullable(),
    lastOperationId: z.uuid().nullable(),
    lines: z.array(BasketLineSchema),
    holds: z.array(HoldSchema),
    /**
     * SPK-REG-006, SPK-PAY-012: the latest reservation to pay at the front desk; null when the
     * basket was never reserved that way. While it is `waiting`, `holdExpiresAt` is its `payBy`.
     * Always sent; optional only so clients built on the earlier contract keep compiling.
     */
    deskReservation: DeskReservationSchema.nullable().optional(),
    revision: Revision,
    createdAt: Instant,
    updatedAt: Instant,
  })
  .openapi('Basket');
export type Basket = z.infer<typeof BasketSchema>;

export const CreateBasketBody = withCommandMeta({
  /** The household adult the basket belongs to; defaults to the acting customer. Staff must name it. */
  ownerPersonId: z.uuid().optional(),
  payerPersonId: z.uuid().optional(),
  fulfillmentMode: FulfillmentModeSchema.default('all_or_nothing'),
  /** SPK-REG-004: partial fulfillment requires the customer's explicit acceptance. */
  acceptPartialFulfillment: z.boolean().default(false),
})
  .refine((v) => v.fulfillmentMode !== 'partial' || v.acceptPartialFulfillment, {
    message: 'partial fulfillment must be explicitly accepted by the customer',
    path: ['acceptPartialFulfillment'],
  })
  .openapi('CreateBasketRequest');
export type CreateBasketInput = z.infer<typeof CreateBasketBody>;

export const AddBasketLineBody = withCommandMeta({
  participantPersonId: z.uuid(),
  offeringId: z.uuid(),
  intent: RegistrationIntentSchema,
  sessionId: z.uuid().optional(),
  teamEntryId: z.uuid().optional(),
  quantity: Quantity.default(1),
  /**
   * SPK-PAY-014 (PA-03; capability `price_tiers_addons`): the price tier, the sessions chosen
   * where the tier lets the customer choose, and the add-ons. Refused (CAPABILITY_DISABLED) while
   * the capability is off.
   */
  priceTierId: z.uuid().optional(),
  selectedSessionIds: z.array(z.uuid()).min(1).max(366).optional(),
  addons: z.array(AddBasketLineAddonSchema).max(20).optional(),
  /** SPK-REG-012 (PA-07; capability `uniforms`): the uniform and the size chosen. */
  uniform: AddBasketLineUniformSchema.optional(),
})
  .refine(
    (v) => new Set((v.addons ?? []).map((addon) => addon.addonId)).size === (v.addons ?? []).length,
    { message: 'An add-on is listed once, with every session it is wanted for.', path: ['addons'] },
  )
  .openapi('AddBasketLineRequest');
export type AddBasketLineInput = z.infer<typeof AddBasketLineBody>;

export const RemoveBasketLineBody = withCommandMeta({}).openapi('RemoveBasketLineRequest');
export type RemoveBasketLineInput = z.infer<typeof RemoveBasketLineBody>;

export const HoldBasketBody = withCommandMeta({}).openapi('HoldBasketRequest');
export type HoldBasketInput = z.infer<typeof HoldBasketBody>;

export const ReleaseBasketBody = withCommandMeta({})
  .extend({ reason: Reason })
  .openapi('ReleaseBasketRequest');
export type ReleaseBasketInput = z.infer<typeof ReleaseBasketBody>;

/** Reserves a held basket to be paid at the front desk (SPK-REG-006, SPK-PAY-012). */
export const ReserveBasketForDeskBody = withCommandMeta({}).openapi('ReserveBasketForDeskRequest');
export type ReserveBasketForDeskInput = z.infer<typeof ReserveBasketForDeskBody>;

/** Why a basket cannot be reserved for the front desk now. */
export const DeskReservationRefusalSchema = z
  .enum([
    /** The facility does not take reservations without payment. */
    'turned_off',
    /** The basket is not held (hold it first), or its hold ran out. */
    'not_held',
    /** Nothing is owed: complete the basket instead. */
    'nothing_due',
    /** A line waits for staff approval, which comes before payment. */
    'approval_pending',
    /** A rental or party keeps its own time slot and deposit rules. */
    'booking',
    /** The account already has as many unpaid places reserved as allowed. */
    'too_many_unpaid',
    /** The basket is reserved already; `reservation` has its code. */
    'already_reserved',
  ])
  .openapi('DeskReservationRefusal');
export type DeskReservationRefusal = z.infer<typeof DeskReservationRefusalSchema>;

/**
 * What reserving this basket now would mean, read before the family decides. Nothing is written;
 * the command decides again.
 */
export const DeskReservationOptionSchema = z
  .object({
    available: z.boolean(),
    refusal: DeskReservationRefusalSchema.nullable(),
    /** A plain sentence for the person, when it is refused. */
    message: z.string().nullable(),
    /** Until when the places would be kept. */
    payBy: Instant.nullable(),
    facility: DeskReservationFacilitySchema.nullable(),
    reservation: DeskReservationSchema.nullable(),
    /** Whether this installation can take a card payment online at all (§5.2). */
    cardPaymentAvailable: z.boolean(),
  })
  .openapi('DeskReservationOption');
export type DeskReservationOption = z.infer<typeof DeskReservationOptionSchema>;

/** The desk's list: families waiting to pay, soonest deadline first (SPK-PAY-012). */
export const ListDeskReservationsQuery = PageRequestSchema.extend({
  facilityId: z.uuid().optional(),
  /** Part of a family member's name, or the code (spaces and dashes are ignored). */
  q: z.string().trim().min(1).max(80).optional(),
});
export type ListDeskReservationsQuery = z.infer<typeof ListDeskReservationsQuery>;

export const DeskReservationListItemSchema = DeskReservationSchema.extend({
  /** `checking_out` while a payment for it is being taken. */
  basketStatus: BasketStatusSchema,
  payer: z.object({ personId: z.uuid(), displayName: z.string() }).nullable(),
  participants: z.array(
    z.object({
      personId: z.uuid(),
      displayName: z.string(),
      offeringId: z.uuid(),
      offeringName: z.string(),
    }),
  ),
  /** Sum of the line prices before taxes, fees, discounts and credit (minor units). */
  subtotalMinor: z.number().int(),
  currency: CurrencyCode.nullable(),
}).openapi('DeskReservationListItem');
export type DeskReservationListItem = z.infer<typeof DeskReservationListItemSchema>;

export const DeskReservationPageSchema = pageSchema(DeskReservationListItemSchema).extend({
  /** Everyone waiting at the facilities the reader covers, whatever the search. */
  waitingCount: z.number().int(),
});
export type DeskReservationPage = z.infer<typeof DeskReservationPageSchema>;

/** Completes a basket that owes nothing (every line priced at zero or unpriced). */
export const CompleteBasketBody = withCommandMeta({}).openapi('CompleteBasketRequest');
export type CompleteBasketInput = z.infer<typeof CompleteBasketBody>;

// ---------------------------------------------------------------------------------------------
// Enrollments (§4.4 Enrollment, SPK-REG-003/010)
// ---------------------------------------------------------------------------------------------

/**
 * What a cancellation's share was taken of (SPK-PAY-014, SPK-REG-010, SPK-REG-012): the place as
 * charged and the add-ons bought with it (the policy share applies to both together); the uniform
 * is named apart, never part of the share. Minor units in the consequence's currency. Lets staff
 * and the family see the add-ons in what is given back and what is kept (tour issue 2-11).
 */
export const ConsequenceBasisSchema = z
  .object({
    placeMinor: z.number().int(),
    addonsMinor: z.number().int(),
    uniformMinor: z.number().int(),
  })
  .openapi('ConsequenceBasis');
export type ConsequenceBasis = z.infer<typeof ConsequenceBasisSchema>;

export const FinancialConsequenceSchema = z
  .object({
    kind: z.enum(['none', 'refund', 'credit', 'charge', 'review_required']),
    amountMinor: z.number().int().nullable(),
    currency: CurrencyCode.nullable(),
    explanation: z.string(),
    policyVersionId: z.uuid().nullable(),
    /**
     * A cancellation's basis, when finance worked one out from the lines charged; absent for a
     * transfer, for a consequence recorded before it was stated, and when nothing was charged.
     */
    basis: ConsequenceBasisSchema.optional(),
  })
  .openapi('FinancialConsequence');
export type FinancialConsequence = z.infer<typeof FinancialConsequenceSchema>;

/**
 * ENR-02 (SPK-UX-004, SPK-SCHED-008): what the enrollment is for, read through catalog's offering
 * port also for closed and archived offerings, with the facility time zone its dates are local to.
 */
export const EnrollmentOfferingSchema = z
  .object({
    id: z.uuid(),
    name: z.string(),
    kind: OfferingKindSchema,
    startsOn: z.iso.date(),
    endsOn: z.iso.date(),
    facilityId: z.uuid(),
    /** IANA time zone of the facility (SPK-SCHED-008). */
    timezone: z.string(),
  })
  .openapi('EnrollmentOffering');
export type EnrollmentOffering = z.infer<typeof EnrollmentOfferingSchema>;

/**
 * ENR-02 (SPK-UX-004): what a pending enrollment still waits for, from enrollment's records:
 * `approval` (its application is submitted or awaiting review), `forms` (a required form is not
 * acknowledged), `payment` (its basket is held or checking out), `placement` (its placement request
 * is unassigned or proposed). Null when the enrollment is not pending or nothing is known.
 */
/**
 * SPK-UX-004 (ENR-02): what a pending enrollment still waits for. ENR-16: `payment` is a held
 * basket not yet paid; `payment_processing` is one whose checkout is running, so a client never
 * invites a second payment while one is in flight (§4.11, SPK-PAY-007).
 */
export const EnrollmentPendingReasonSchema = z
  .enum(['approval', 'payment', 'payment_processing', 'forms', 'placement'])
  .openapi('EnrollmentPendingReason');
export type EnrollmentPendingReason = z.infer<typeof EnrollmentPendingReasonSchema>;

export const EnrollmentSchema = z
  .object({
    id: z.uuid(),
    offeringId: z.uuid(),
    participantPersonId: z.uuid(),
    intent: RegistrationIntentSchema,
    entitlementDefinitionId: z.uuid().nullable(),
    equivalenceKey: z.string().nullable(),
    status: EnrollmentStatusSchema,
    payerPersonId: z.uuid().nullable(),
    registeredBy: RegistrationActorSnapshotSchema,
    assistedByPersonId: z.uuid().nullable(),
    sourceApplicationId: z.uuid().nullable(),
    basketId: z.uuid().nullable(),
    basketLineId: z.uuid().nullable(),
    placementRequestId: z.uuid().nullable(),
    trialParticipationId: z.uuid().nullable(),
    orderRef: z.string().nullable(),
    lastOperationId: z.uuid().nullable(),
    price: PriceSnapshotSchema.nullable(),
    policies: PolicyReferencesSchema,
    confirmedAt: Instant.nullable(),
    canceledAt: Instant.nullable(),
    cancellationReason: z.string().nullable(),
    cancellationPolicyVersionId: z.uuid().nullable(),
    cancellationConsequence: FinancialConsequenceSchema.nullable(),
    transferredAt: Instant.nullable(),
    transferredToEnrollmentId: z.uuid().nullable(),
    transferredFromEnrollmentId: z.uuid().nullable(),
    /**
     * SPK-REG-010: the refund, credit or charge accepted with the transfer, on the transferred-from
     * enrollment (null otherwise, and for a viewer who may not see payer facts). Its execution is
     * pending DEC-009; a finance follow-up records it until then.
     */
    transferConsequence: FinancialConsequenceSchema.nullable(),
    completedAt: Instant.nullable(),
    /** SPK-PAY-014 (PA-03): the price tier the place was bought under; null when it names none. */
    priceTierId: z.uuid().nullable(),
    /**
     * SPK-PAY-014 (PA-03): the sessions this enrollment attends when the participant chose days;
     * null means every session of the offering (every enrollment without a day selection). Every
     * reader of "the sessions of an enrollment" (arrival, the family calendar, attendance,
     * notices, session capacity) uses this one fact.
     */
    selectedSessionIds: z.array(z.uuid()).nullable(),
    /** ENR-02: the offering (also closed or archived) and its facility zone; null if unreadable. */
    offering: EnrollmentOfferingSchema.nullable(),
    /** ENR-02: what a pending enrollment waits for; null otherwise. */
    pendingReason: EnrollmentPendingReasonSchema.nullable(),
    revision: Revision,
    createdAt: Instant,
    updatedAt: Instant,
  })
  .openapi('Enrollment');
export type Enrollment = z.infer<typeof EnrollmentSchema>;

/** ENR-02 (§4.5): keyset pages, newest first (created_at desc, id desc). */
export const ListEnrollmentsQuery = PageRequestSchema.extend({
  participantPersonId: z.uuid().optional(),
  offeringId: z.uuid().optional(),
  status: EnrollmentStatusSchema.optional(),
});
export type ListEnrollmentsQuery = z.infer<typeof ListEnrollmentsQuery>;

/**
 * ENR-03 (SPK-REG-010, §4.9, §4.11): the consequence the customer accepted, as previewed. A command
 * recomputes the consequence in its transaction; when it is not `none` and this is missing or
 * differs in kind, amount or currency, nothing is committed (RESOURCE_CONFLICT
 * `CONSEQUENCE_ACCEPTANCE_REQUIRED` or `CONSEQUENCE_CHANGED`, with the current consequence).
 */
export const AcceptedConsequenceSchema = z
  .object({
    kind: z.enum(['none', 'refund', 'credit', 'charge', 'review_required']),
    amountMinor: z.number().int().nullable(),
    currency: CurrencyCode.nullable(),
  })
  .openapi('AcceptedConsequence');
export type AcceptedConsequence = z.infer<typeof AcceptedConsequenceSchema>;

export const CancelEnrollmentBody = withCommandMeta({
  acceptedConsequence: AcceptedConsequenceSchema.optional(),
})
  .extend({ reason: Reason, expectedRevision: Revision })
  .openapi('CancelEnrollmentRequest');
export type CancelEnrollmentInput = z.infer<typeof CancelEnrollmentBody>;

/** EnrollmentMachine `complete`: the participation ended as planned (staff). */
export const CompleteEnrollmentBody = withCommandMeta({})
  .extend({ expectedRevision: Revision })
  .openapi('CompleteEnrollmentRequest');
export type CompleteEnrollmentInput = z.infer<typeof CompleteEnrollmentBody>;

/**
 * §4.8 transfer. `commit: true` commits; `commit: false` (the default, deprecated by ENR-03) still
 * previews, but `GET /enrollments/{id}/transfer-preview` is the read-only preview a client should
 * use (an idempotent POST can replay a stale preview).
 */
export const TransferEnrollmentBody = withCommandMeta({
  targetOfferingId: z.uuid(),
  commit: z.boolean().default(false),
  /** Deprecated (ENR-03): read but never binding; send `acceptedConsequence` instead. */
  acceptConsequence: z.boolean().default(false),
  /** ENR-03: the previewed consequence the customer accepted (required when it is not `none`). */
  acceptedConsequence: AcceptedConsequenceSchema.optional(),
  /**
   * SPK-PAY-014 (PA-03; capability `price_tiers_addons`): the price tier of the target offering,
   * and the days where the tier lets the customer choose. Required when the target is sold by
   * tier (VALIDATION_FAILED `TIER_REQUIRED` names the tiers); refused while the capability is off.
   */
  priceTierId: z.uuid().optional(),
  selectedSessionIds: z.array(z.uuid()).min(1).max(366).optional(),
})
  .extend({ expectedRevision: Revision })
  .openapi('TransferEnrollmentRequest');
export type TransferEnrollmentInput = z.infer<typeof TransferEnrollmentBody>;

/** ENR-03: the read-only transfer preview (same authorization as the transfer). */
export const TransferPreviewQuery = z.object({
  targetOfferingId: z.uuid(),
  /** SPK-PAY-014 (PA-03): the tier of the target, and the days of a tier of chosen days. */
  priceTierId: z.uuid().optional(),
  /** Comma-separated session ids. */
  selectedSessionIds: z
    .preprocess(
      (value) =>
        typeof value === 'string'
          ? value
              .split(',')
              .map((v) => v.trim())
              .filter((v) => v.length > 0)
          : value,
      z.array(z.uuid()).min(1).max(366),
    )
    .optional(),
});
export type TransferPreviewQuery = z.infer<typeof TransferPreviewQuery>;

export const ParticipationSummarySchema = z
  .object({
    offeringId: z.uuid(),
    offeringName: z.string(),
    startsOn: z.iso.date(),
    endsOn: z.iso.date(),
    entitlementDefinitionId: z.uuid().nullable(),
    price: PriceSnapshotSchema.nullable(),
  })
  .openapi('ParticipationSummary');

export const TransferPreviewSchema = z
  .object({
    enrollmentId: z.uuid(),
    existing: ParticipationSummarySchema,
    proposed: ParticipationSummarySchema,
    affectedDates: z.object({
      existingRange: z.object({ startsOn: z.iso.date(), endsOn: z.iso.date() }),
      proposedRange: z.object({ startsOn: z.iso.date(), endsOn: z.iso.date() }),
      overlapping: z.boolean(),
    }),
    capacity: z.object({
      released: z.array(z.object({ poolId: z.uuid(), unit: CapacityUnitKindSchema })),
      required: z.array(
        z.object({
          /** Null when the pool does not exist yet: it is created from the catalog limit at commit. */
          poolId: z.uuid().nullable(),
          unit: CapacityUnitKindSchema,
          constraintKind: CapacityConstraintKindSchema,
          available: z.number().int(),
        }),
      ),
      /** Others waiting for the target offering; a transfer never skips them (DEC-006 waitlistFirst). */
      waitlistAhead: z.number().int().min(0),
      sufficient: z.boolean(),
    }),
    eligibility: EligibilityResultSchema,
    financialConsequence: FinancialConsequenceSchema,
    requiredApproval: z.boolean(),
    committed: z.boolean(),
    newEnrollment: EnrollmentSchema.nullable(),
    previousEnrollment: EnrollmentSchema.nullable(),
  })
  .openapi('TransferPreview');
export type TransferPreview = z.infer<typeof TransferPreviewSchema>;

/** SPK-REG-010: what a cancellation would mean, shown before it is committed. Changes nothing. */
export const CancellationPreviewSchema = z
  .object({
    enrollmentId: z.uuid(),
    status: EnrollmentStatusSchema,
    existing: ParticipationSummarySchema,
    affectedDates: z.object({ startsOn: z.iso.date(), endsOn: z.iso.date() }),
    capacity: z.object({
      released: z.array(
        z.object({ poolId: z.uuid(), unit: CapacityUnitKindSchema, quantity: z.number().int() }),
      ),
    }),
    cancellationPolicyVersionId: z.uuid().nullable(),
    financialConsequence: FinancialConsequenceSchema,
    requiredApproval: z.boolean(),
    permitted: z.boolean(),
  })
  .openapi('CancellationPreview');
export type CancellationPreview = z.infer<typeof CancellationPreviewSchema>;

// ---------------------------------------------------------------------------------------------
// Waitlists (§4.4 WaitlistEntry/WaitlistOffer, SPK-REG-008)
// ---------------------------------------------------------------------------------------------

export const WaitlistOfferSchema = z
  .object({
    id: z.uuid(),
    waitlistEntryId: z.uuid(),
    poolId: z.uuid(),
    holdId: z.uuid(),
    quantity: z.number().int(),
    offeredAt: Instant,
    expiresAt: Instant,
    status: WaitlistOfferStatusSchema,
    acceptedAt: Instant.nullable(),
    acceptedBasketId: z.uuid().nullable(),
    acceptedEnrollmentId: z.uuid().nullable(),
    acceptedSessionBookingId: z.uuid().nullable(),
    declinedAt: Instant.nullable(),
    expiredAt: Instant.nullable(),
    /** PA-19 (SPK-REG-013): times staff gave the offer more time, and the minutes added in all. */
    extensionCount: z.number().int(),
    extendedMinutes: z.number().int(),
    revision: Revision,
  })
  .openapi('WaitlistOffer');
export type WaitlistOffer = z.infer<typeof WaitlistOfferSchema>;

/** An add-on a waitlist entry asked for: once, or for the listed sessions (SPK-PAY-014). */
export const WaitlistEntryAddonSchema = z
  .object({ addonId: z.uuid(), sessionIds: z.array(z.uuid()) })
  .openapi('WaitlistEntryAddon');

export const WaitlistEntrySchema = z
  .object({
    id: z.uuid(),
    offeringId: z.uuid(),
    poolId: z.uuid(),
    sessionId: z.uuid().nullable(),
    participantPersonId: z.uuid(),
    intent: RegistrationIntentSchema,
    priorityBasis: WaitlistPriorityBasisSchema,
    priorityRank: z.number().int(),
    joinedAt: Instant,
    queuedAt: Instant,
    preferences: z.record(z.string(), z.unknown()),
    payerPersonId: z.uuid().nullable(),
    status: WaitlistEntryStatusSchema,
    /** 1-based position among waiting entries of the pool (null when not waiting). */
    position: z.number().int().nullable(),
    offerCount: z.number().int(),
    /** Offer history (SPK-REG-008). */
    offers: z.array(WaitlistOfferSchema),
    acceptedEnrollmentId: z.uuid().nullable(),
    withdrawnAt: Instant.nullable(),
    removedAt: Instant.nullable(),
    /**
     * SPK-PAY-014 (PA-03), SPK-REG-012 (PA-07): what the entry waits for beyond a place of the
     * offering: the price tier, the days of a tier of chosen days (null: every session), the
     * add-ons and the uniform asked for. An accepted offer opens a basket line with them.
     */
    priceTierId: z.uuid().nullable(),
    selectedSessionIds: z.array(z.uuid()).nullable(),
    addons: z.array(WaitlistEntryAddonSchema),
    uniform: AddBasketLineUniformSchema.nullable(),
    revision: Revision,
    createdAt: Instant,
  })
  .openapi('WaitlistEntry');
export type WaitlistEntry = z.infer<typeof WaitlistEntrySchema>;

export const JoinWaitlistBody = withCommandMeta({
  offeringId: z.uuid(),
  participantPersonId: z.uuid(),
  intent: RegistrationIntentSchema,
  sessionId: z.uuid().optional(),
  payerPersonId: z.uuid().optional(),
  preferences: z.record(z.string(), z.unknown()).default({}),
  /** Staff only: priority basis and rank (customers always join by joined_at). */
  priorityBasis: WaitlistPriorityBasisSchema.optional(),
  priorityRank: z.number().int().min(0).max(10_000).optional(),
  /**
   * SPK-PAY-014 (PA-03; capability `price_tiers_addons`) and SPK-REG-012 (PA-07; capability
   * `uniforms`): what is waited for, with the rules of a basket line. An offering sold by tier
   * is waited for under a tier (and its days); the entry waits on the places that selection
   * needs, and joining is refused (`CAPACITY_AVAILABLE`) only when all of them are free.
   */
  priceTierId: z.uuid().optional(),
  selectedSessionIds: z.array(z.uuid()).min(1).max(366).optional(),
  addons: z.array(AddBasketLineAddonSchema).max(20).optional(),
  uniform: AddBasketLineUniformSchema.optional(),
})
  .refine(
    (v) => new Set((v.addons ?? []).map((addon) => addon.addonId)).size === (v.addons ?? []).length,
    { message: 'An add-on is listed once, with every session it is wanted for.', path: ['addons'] },
  )
  .openapi('JoinWaitlistRequest');
export type JoinWaitlistInput = z.infer<typeof JoinWaitlistBody>;

export const WithdrawWaitlistBody = withCommandMeta({}).openapi('WithdrawWaitlistRequest');
export type WithdrawWaitlistInput = z.infer<typeof WithdrawWaitlistBody>;

/** Staff removal from a waitlist (SPK-REG-008 status `removed`): the reason is required and audited. */
export const RemoveWaitlistEntryBody = withCommandMeta({})
  .extend({ reason: Reason })
  .openapi('RemoveWaitlistEntryRequest');
export type RemoveWaitlistEntryInput = z.infer<typeof RemoveWaitlistEntryBody>;

/** ENR-04 (SPK-REG-008, DEC-006): staff offer the place to the next waiting entry. */
export const OfferWaitlistEntryBody = withCommandMeta({})
  .extend({ reason: Reason })
  .openapi('OfferWaitlistEntryRequest');
export type OfferWaitlistEntryInput = z.infer<typeof OfferWaitlistEntryBody>;

/**
 * PA-19 (SPK-REG-013, DEC-121): staff give an offer in flight more time. `hours` must be one of the
 * steps the policy allows (`GET /v1/waitlist-settings`), within its total and count limits.
 */
export const ExtendWaitlistOfferBody = withCommandMeta({ hours: z.number().int().min(1).max(168) })
  .extend({ reason: Reason.optional() })
  .openapi('ExtendWaitlistOfferRequest');
export type ExtendWaitlistOfferInput = z.infer<typeof ExtendWaitlistOfferBody>;

/**
 * PA-19 (SPK-REG-013, DEC-121): how the organization's waitlist offers behave. `autoOfferNext`
 * is what applies now: true unless the rule is switched on and the named role turned it off.
 */
export const WaitlistSettingsSchema = z
  .object({
    autoOfferNext: z.boolean(),
    /** The stored choice (true when none was ever made). It applies only while `rulesEnabled`. */
    storedAutoOfferNext: z.boolean(),
    /** Whether the `waitlist_offer_rules` capability is on for the organization. */
    rulesEnabled: z.boolean(),
    /** Whether the caller may change the setting (general manager, system administrator). */
    canChange: z.boolean(),
    /** How long a new offer lasts (policy, DEC-006). */
    offerHours: z.number().int(),
    extension: z.object({
      stepsHours: z.array(z.number().int()),
      maxExtensions: z.number().int(),
      maxTotalHours: z.number().int(),
    }),
    changedAt: Instant.nullable(),
    revision: z.number().int(),
  })
  .openapi('WaitlistSettings');
export type WaitlistSettings = z.infer<typeof WaitlistSettingsSchema>;

export const UpdateWaitlistSettingsBody = withCommandMeta({ autoOfferNext: z.boolean() })
  .extend({ reason: Reason })
  .openapi('UpdateWaitlistSettingsRequest');
export type UpdateWaitlistSettingsInput = z.infer<typeof UpdateWaitlistSettingsBody>;

export const ListWaitlistQuery = z.object({
  offeringId: z.uuid(),
  poolId: z.uuid().optional(),
  status: WaitlistEntryStatusSchema.optional(),
});
export type ListWaitlistQuery = z.infer<typeof ListWaitlistQuery>;

/**
 * ENR-01 (SPK-REG-008): one of the caller's waitlist entries (themselves and everyone they may
 * view), with the offering's name and the open offer to act on before it expires.
 */
export const MyWaitlistEntrySchema = WaitlistEntrySchema.extend({
  offeringName: z.string().nullable(),
  openOffer: z
    .object({ id: z.uuid(), status: WaitlistOfferStatusSchema, expiresAt: Instant })
    .nullable(),
}).openapi('MyWaitlistEntry');
export type MyWaitlistEntry = z.infer<typeof MyWaitlistEntrySchema>;

/** ENR-01: the caller's own lists are keyset pages, newest first (created_at desc, id desc). */
export const ListMyBasketsQuery = PageRequestSchema.extend({
  status: BasketStatusSchema.optional(),
});
export type ListMyBasketsQuery = z.infer<typeof ListMyBasketsQuery>;
export const ListMyWaitlistEntriesQuery = PageRequestSchema.extend({
  status: WaitlistEntryStatusSchema.optional(),
});
export type ListMyWaitlistEntriesQuery = z.infer<typeof ListMyWaitlistEntriesQuery>;
export const ListMyApplicationsQuery = PageRequestSchema.extend({
  status: ApplicationStatusSchema.optional(),
});
export type ListMyApplicationsQuery = z.infer<typeof ListMyApplicationsQuery>;
export const ListMyTrialParticipationsQuery = PageRequestSchema.extend({
  status: TrialParticipationStatusSchema.optional(),
});
export type ListMyTrialParticipationsQuery = z.infer<typeof ListMyTrialParticipationsQuery>;

export const AcceptWaitlistOfferBody = withCommandMeta({
  /** Household adult the follow-up basket belongs to; defaults to the acting customer (staff must name it). */
  ownerPersonId: z.uuid().optional(),
  payerPersonId: z.uuid().optional(),
  /**
   * SPK-REG-012 (PA-07): the uniform and size, for an entry that recorded none (it joined before
   * the offering required one). An entry that recorded a uniform keeps it.
   */
  uniform: AddBasketLineUniformSchema.optional(),
}).openapi('AcceptWaitlistOfferRequest');
export type AcceptWaitlistOfferInput = z.infer<typeof AcceptWaitlistOfferBody>;

export const DeclineWaitlistOfferBody = withCommandMeta({}).openapi('DeclineWaitlistOfferRequest');
export type DeclineWaitlistOfferInput = z.infer<typeof DeclineWaitlistOfferBody>;

// ---------------------------------------------------------------------------------------------
// Placement (§4.4 PlacementRequest, SPK-PLACE-001..005)
// ---------------------------------------------------------------------------------------------

export const AvailabilityWindowSchema = z
  .object({
    weekday: z.number().int().min(0).max(6),
    from: z.string().regex(/^\d{2}:\d{2}$/),
    to: z.string().regex(/^\d{2}:\d{2}$/),
  })
  .openapi('AvailabilityWindow');

export const PlacementReasonSchema = z
  .object({
    code: z.string(),
    severity: EligibilitySeveritySchema,
    message: z.string(),
    source: z.object({ type: z.string(), id: z.string().nullable() }),
  })
  .openapi('PlacementReason');
export type PlacementReason = z.infer<typeof PlacementReasonSchema>;

export const PlacementRequestSchema = z
  .object({
    id: z.uuid(),
    participantPersonId: z.uuid(),
    applicationId: z.uuid().nullable(),
    enrollmentId: z.uuid().nullable(),
    offeringId: z.uuid().nullable(),
    seasonId: z.uuid(),
    status: PlacementStatusSchema,
    availability: z.array(AvailabilityWindowSchema),
    preferredCompetitionId: z.uuid().nullable(),
    preferredDivisionId: z.uuid().nullable(),
    declaredLevel: z.string().nullable(),
    positionPreferences: z.array(z.string()),
    requestedTeammatePersonIds: z.array(z.uuid()),
    notes: z.string().nullable(),
    proposedTeamEntryId: z.uuid().nullable(),
    proposedAt: Instant.nullable(),
    proposalReasons: z.array(PlacementReasonSchema),
    assignedTeamEntryId: z.uuid().nullable(),
    /** ENR-02 (SPK-PLACE-003): the assigned team's name (competition's team entry). */
    assignedTeamName: z.string().nullable(),
    assignedAt: Instant.nullable(),
    decidedByPersonId: z.uuid().nullable(),
    decisionReasons: z.array(PlacementReasonSchema),
    rosterMembershipRef: z.uuid().nullable(),
    lastOperationId: z.uuid().nullable(),
    releasedAt: Instant.nullable(),
    releaseReason: z.string().nullable(),
    revision: Revision,
    createdAt: Instant,
    updatedAt: Instant,
  })
  .openapi('PlacementRequest');
export type PlacementRequest = z.infer<typeof PlacementRequestSchema>;

export const CreatePlacementRequestBody = withCommandMeta({
  participantPersonId: z.uuid(),
  seasonId: z.uuid(),
  applicationId: z.uuid().optional(),
  offeringId: z.uuid().optional(),
  availability: z.array(AvailabilityWindowSchema).max(21).default([]),
  preferredCompetitionId: z.uuid().optional(),
  preferredDivisionId: z.uuid().optional(),
  declaredLevel: z.string().trim().min(1).max(100).optional(),
  positionPreferences: z.array(z.string().trim().min(1).max(50)).max(10).default([]),
  requestedTeammatePersonIds: z.array(z.uuid()).max(10).default([]),
  notes: Note.optional(),
}).openapi('CreatePlacementRequestRequest');
export type CreatePlacementRequestInput = z.infer<typeof CreatePlacementRequestBody>;

/** SPK-PLACE-002: a candidate team entry with explainable reasons; a recommendation reserves nothing. */
export const PlacementCandidateSchema = z
  .object({
    teamEntryId: z.uuid(),
    teamName: z.string(),
    divisionId: z.uuid().nullable(),
    eligible: z.boolean(),
    reasons: z.array(PlacementReasonSchema),
    capacity: z
      .object({ poolId: z.uuid(), available: z.number().int(), capacity: z.number().int() })
      .nullable(),
    requestedTeammatesOnRoster: z.number().int(),
    recommended: z.boolean(),
  })
  .openapi('PlacementCandidate');
export type PlacementCandidate = z.infer<typeof PlacementCandidateSchema>;

export const ProposePlacementBody = withCommandMeta({ teamEntryId: z.uuid() })
  .extend({ expectedRevision: Revision })
  .openapi('ProposePlacementRequest');
export type ProposePlacementInput = z.infer<typeof ProposePlacementBody>;

export const AssignPlacementBody = withCommandMeta({
  /** Defaults to the proposed team entry. */
  teamEntryId: z.uuid().optional(),
})
  .extend({ expectedRevision: Revision })
  .openapi('AssignPlacementRequest');
export type AssignPlacementInput = z.infer<typeof AssignPlacementBody>;

export const RejectPlacementProposalBody = withCommandMeta({})
  .extend({ reason: Reason, expectedRevision: Revision })
  .openapi('RejectPlacementProposalRequest');
export type RejectPlacementProposalInput = z.infer<typeof RejectPlacementProposalBody>;

export const ReleasePlacementBody = withCommandMeta({})
  .extend({ reason: Reason, expectedRevision: Revision })
  .openapi('ReleasePlacementRequest');
export type ReleasePlacementInput = z.infer<typeof ReleasePlacementBody>;

/** ENR-02 (§4.5): keyset pages, newest first (created_at desc, id desc). */
export const ListPlacementRequestsQuery = PageRequestSchema.extend({
  seasonId: z.uuid(),
  status: PlacementStatusSchema.optional(),
});
export type ListPlacementRequestsQuery = z.infer<typeof ListPlacementRequestsQuery>;

// ---------------------------------------------------------------------------------------------
// Session bookings (§4.4 SessionBooking, SPK-PLACE-004 pickup, SPK-YOUTH-003/004)
// ---------------------------------------------------------------------------------------------

/** ENR-11, ENR-12 (§3.16): the entitlement a session booking uses. */
export const SessionBookingEntitlementBasisSchema = z
  .enum(['purchase', 'makeup', 'package', 'membership'])
  .openapi('SessionBookingEntitlementBasis');
/**
 * What happened to a package credit or membership session when the booking was canceled:
 * returned, kept under the approved cancellation policy, kept because no policy decides
 * (POL-007, POL-039: no automatic return without one), or kept because the package or membership
 * it came from has ended (revoked, expired or past its expiry; a membership canceled, completed or
 * transferred: nothing can be returned to it, §4.6; migration 0518).
 */
export const SessionBookingCreditDispositionSchema = z
  .enum(['returned', 'retained_by_policy', 'retained_pending_policy', 'retained_entitlement_ended'])
  .openapi('SessionBookingCreditDisposition');

export const SessionBookingSchema = z
  .object({
    id: z.uuid(),
    offeringId: z.uuid(),
    sessionId: z.uuid(),
    participantPersonId: z.uuid(),
    kind: SessionBookingKindSchema,
    status: SessionBookingStatusSchema,
    poolId: z.uuid().nullable(),
    holdId: z.uuid().nullable(),
    makeupEntitlementId: z.uuid().nullable(),
    /** ENR-11, ENR-12: what entitles the booking (its own price, a makeup, a package, a membership). */
    entitlementBasis: SessionBookingEntitlementBasisSchema,
    packageEntitlementId: z.uuid().nullable(),
    membershipEnrollmentId: z.uuid().nullable(),
    /** Set when a package or membership booking is canceled: what happened to its credit. */
    creditDisposition: SessionBookingCreditDispositionSchema.nullable(),
    scheduledStart: Instant,
    scheduledEnd: Instant,
    bookedBy: RegistrationActorSnapshotSchema,
    assistedByPersonId: z.uuid().nullable(),
    payerPersonId: z.uuid().nullable(),
    price: PriceSnapshotSchema.nullable(),
    policies: PolicyReferencesSchema,
    eligibility: EligibilityResultSchema.nullable(),
    expiresAt: Instant.nullable(),
    confirmedAt: Instant.nullable(),
    canceledAt: Instant.nullable(),
    cancelReason: z.string().nullable(),
    expiredAt: Instant.nullable(),
    revision: Revision,
    createdAt: Instant,
    updatedAt: Instant,
  })
  .openapi('SessionBooking');
export type SessionBooking = z.infer<typeof SessionBookingSchema>;

/**
 * Accepting an offer moves its reserved place into a held basket (offering waitlists) or a pending
 * session booking (session waitlists) that the customer completes (free) or pays (finance).
 */
export const WaitlistAcceptanceSchema = z
  .object({
    offer: WaitlistOfferSchema,
    entry: WaitlistEntrySchema,
    basket: BasketSchema.nullable(),
    sessionBooking: SessionBookingSchema.nullable(),
  })
  .openapi('WaitlistAcceptance');
export type WaitlistAcceptance = z.infer<typeof WaitlistAcceptanceSchema>;

/**
 * Books a seat in one session of a pickup offering (SPK-PLACE-004). Trials book through
 * `/trial-participations` (SPK-YOUTH-003) and makeups through `/makeup-entitlements/{id}/redeem`
 * (SPK-YOUTH-004), so each keeps its own record.
 */
export const CreateSessionBookingBody = withCommandMeta({
  offeringId: z.uuid(),
  sessionId: z.uuid(),
  participantPersonId: z.uuid(),
  payerPersonId: z.uuid().optional(),
  /** ENR-11: redeem one credit of this session package (capability session_packages). */
  packageEntitlementId: z.uuid().optional(),
  /** ENR-12: use this membership's included sessions (capability memberships). */
  membershipEnrollmentId: z.uuid().optional(),
})
  .refine((v) => !(v.packageEntitlementId && v.membershipEnrollmentId), {
    message: 'name a package entitlement or a membership, not both',
    path: ['membershipEnrollmentId'],
  })
  .openapi('CreateSessionBookingRequest');
export type CreateSessionBookingInput = z.infer<typeof CreateSessionBookingBody>;

export const ConfirmSessionBookingBody = withCommandMeta({})
  .extend({ expectedRevision: Revision })
  .openapi('ConfirmSessionBookingRequest');
export type ConfirmSessionBookingInput = z.infer<typeof ConfirmSessionBookingBody>;

export const CancelSessionBookingBody = withCommandMeta({})
  .extend({ reason: Reason, expectedRevision: Revision })
  .openapi('CancelSessionBookingRequest');
export type CancelSessionBookingInput = z.infer<typeof CancelSessionBookingBody>;

export const ListSessionBookingsQuery = z.object({
  sessionId: z.uuid().optional(),
  participantPersonId: z.uuid().optional(),
  status: SessionBookingStatusSchema.optional(),
});

export const ListMakeupEntitlementsQuery = z.object({ participantPersonId: z.uuid() });
export type ListMakeupEntitlementsQuery = z.infer<typeof ListMakeupEntitlementsQuery>;
export type ListSessionBookingsQuery = z.infer<typeof ListSessionBookingsQuery>;

// ---------------------------------------------------------------------------------------------
// Makeup entitlements (SPK-YOUTH-004, SPK-AT-020)
// ---------------------------------------------------------------------------------------------

export const MakeupRedemptionSchema = z
  .object({
    id: z.uuid(),
    sessionBookingId: z.uuid(),
    kind: z.enum(['redeem', 'reversal']),
    reversesRedemptionId: z.uuid().nullable(),
    redeemedAt: Instant,
  })
  .openapi('MakeupRedemption');

export const MakeupEntitlementSchema = z
  .object({
    id: z.uuid(),
    participantPersonId: z.uuid(),
    originatingEnrollmentId: z.uuid().nullable(),
    originatingSessionId: z.uuid().nullable(),
    originKind: MakeupOriginKindSchema,
    originReference: z.string().nullable(),
    eligibleOfferingIds: z.array(z.uuid()),
    eligibleProgramIds: z.array(z.uuid()),
    /** The staff member's own words, for staff only (§4.14): null for the family. */
    reason: z.string().nullable(),
    expiresAt: Instant,
    redemptionLimit: z.number().int(),
    redeemedCount: z.number().int(),
    status: MakeupEntitlementStatusSchema,
    redemptions: z.array(MakeupRedemptionSchema),
    revokedAt: Instant.nullable(),
    revision: Revision,
    createdAt: Instant,
  })
  .openapi('MakeupEntitlement');
export type MakeupEntitlement = z.infer<typeof MakeupEntitlementSchema>;

export const IssueMakeupBody = withCommandMeta({
  participantPersonId: z.uuid(),
  originKind: MakeupOriginKindSchema,
  originatingEnrollmentId: z.uuid().optional(),
  originatingSessionId: z.uuid().optional(),
  originReference: z.string().trim().max(200).optional(),
  eligibleOfferingIds: z.array(z.uuid()).max(50).default([]),
  eligibleProgramIds: z.array(z.uuid()).max(50).default([]),
  expiresAt: Instant,
  redemptionLimit: z.number().int().min(1).max(100).default(1),
})
  .extend({ reason: Reason })
  .refine((v) => v.eligibleOfferingIds.length + v.eligibleProgramIds.length > 0, {
    message: 'name at least one eligible replacement offering or program',
    path: ['eligibleOfferingIds'],
  })
  // R3-TRACE-B-02 (SPK-YOUTH-004): an entitlement references its originating session or policy
  // event; only a `manual` makeup may name neither. The database checks the same rule (0520).
  .refine(
    (v) =>
      (v.originKind !== 'session_canceled' && v.originKind !== 'absence') ||
      !!v.originatingSessionId,
    {
      message: 'a session_canceled or absence makeup names its originating session',
      path: ['originatingSessionId'],
    },
  )
  .refine((v) => v.originKind !== 'policy_event' || !!v.originReference, {
    message: 'a policy_event makeup names the policy event it comes from (originReference)',
    path: ['originReference'],
  })
  .openapi('IssueMakeupRequest', {
    description:
      "SPK-YOUTH-004: `session_canceled` and `absence` require `originatingSessionId`: a session of the originating enrollment's offering when `originatingEnrollmentId` is given, otherwise a session the participant took part in (a confirmed enrollment in its offering, or a session booking or trial for it); `policy_event` requires `originReference`; `manual` may name neither.",
  });
export type IssueMakeupInput = z.infer<typeof IssueMakeupBody>;

export const RedeemMakeupBody = withCommandMeta({
  offeringId: z.uuid(),
  sessionId: z.uuid(),
}).openapi('RedeemMakeupRequest');
export type RedeemMakeupInput = z.infer<typeof RedeemMakeupBody>;

export const RevokeMakeupBody = withCommandMeta({})
  .extend({ reason: Reason, expectedRevision: Revision })
  .openapi('RevokeMakeupRequest');
export type RevokeMakeupInput = z.infer<typeof RevokeMakeupBody>;

// ---------------------------------------------------------------------------------------------
// Trials (SPK-YOUTH-003, SPK-AT-019)
// ---------------------------------------------------------------------------------------------

export const TrialParticipationSchema = z
  .object({
    id: z.uuid(),
    offeringId: z.uuid(),
    sessionId: z.uuid().nullable(),
    sessionBookingId: z.uuid().nullable(),
    participantPersonId: z.uuid(),
    applicationId: z.uuid().nullable(),
    status: TrialParticipationStatusSchema,
    scheduledFor: Instant.nullable(),
    attendedAt: Instant.nullable(),
    /** SPK-AT-019: the no-show outcome, kept after conversion (as `attendedAt` is). */
    noShowAt: Instant.nullable(),
    canceledAt: Instant.nullable(),
    followUpConsent: z.boolean(),
    followUp: z.record(z.string(), z.unknown()),
    convertedEnrollmentId: z.uuid().nullable(),
    convertedBasketId: z.uuid().nullable(),
    convertedAt: Instant.nullable(),
    registeredBy: RegistrationActorSnapshotSchema,
    assistedByPersonId: z.uuid().nullable(),
    revision: Revision,
    createdAt: Instant,
  })
  .openapi('TrialParticipation');
export type TrialParticipation = z.infer<typeof TrialParticipationSchema>;

export const CreateTrialBody = withCommandMeta({
  offeringId: z.uuid(),
  participantPersonId: z.uuid(),
  /** The trial session; its seat is held in that session's own pool. */
  sessionId: z.uuid().optional(),
  /** SPK-YOUTH-003: may staff reuse this trial's information for a follow-up offer? */
  followUpConsent: z.boolean().default(false),
  payerPersonId: z.uuid().optional(),
}).openapi('CreateTrialRequest');
export type CreateTrialInput = z.infer<typeof CreateTrialBody>;

export const RecordTrialOutcomeBody = withCommandMeta({
  outcome: z.enum(['attended', 'no_show', 'canceled']),
})
  .extend({ expectedRevision: Revision })
  .openapi('RecordTrialOutcomeRequest');
export type RecordTrialOutcomeInput = z.infer<typeof RecordTrialOutcomeBody>;

/** SPK-YOUTH-003: a follow-up offer reuses permitted information; nothing is charged or enrolled here. */
export const ConvertTrialBody = withCommandMeta({
  targetOfferingId: z.uuid(),
  intent: RegistrationIntentSchema.default('youth'),
  payerPersonId: z.uuid().optional(),
  /**
   * SPK-PAY-014 (PA-03) and SPK-REG-012 (PA-07): the tier, days, add-ons and uniform of the
   * follow-up line, with the rules of a basket line. Required where the target offering is sold
   * by tier or requires a uniform (VALIDATION_FAILED `TIER_REQUIRED`, `UNIFORM_REQUIRED`).
   */
  priceTierId: z.uuid().optional(),
  selectedSessionIds: z.array(z.uuid()).min(1).max(366).optional(),
  addons: z.array(AddBasketLineAddonSchema).max(20).optional(),
  uniform: AddBasketLineUniformSchema.optional(),
})
  .extend({ expectedRevision: Revision })
  .refine(
    (v) => new Set((v.addons ?? []).map((addon) => addon.addonId)).size === (v.addons ?? []).length,
    { message: 'An add-on is listed once, with every session it is wanted for.', path: ['addons'] },
  )
  .openapi('ConvertTrialRequest');
export type ConvertTrialInput = z.infer<typeof ConvertTrialBody>;

export const TrialConversionSchema = z
  .object({ trial: TrialParticipationSchema, basket: BasketSchema })
  .openapi('TrialConversion');
export type TrialConversion = z.infer<typeof TrialConversionSchema>;

// ---------------------------------------------------------------------------------------------
// Registration options (ENR-05; SPK-REG-001, SPK-REG-002, SPK-PLACE-001, SCR-C-08, SCR-C-10)
// ---------------------------------------------------------------------------------------------

/** `participantPersonIds` is a comma-separated list (at most 20 people). */
const UUID_LIST =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(,[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}){0,19}$/i;
export const RegistrationOptionsQuery = z.object({
  participantPersonIds: z
    .string()
    .regex(UUID_LIST, 'a comma-separated list of at most 20 person ids')
    .optional()
    .transform((v) => (v ? [...new Set(v.toLowerCase().split(','))] : [])),
});
export type RegistrationOptionsQuery = z.infer<typeof RegistrationOptionsQuery>;

/**
 * CAPABILITIES-07 (DEC-016): an intent the offering takes that cannot be used now, and why. The
 * only reason today is its capability switch being off (`CAPABILITY_DISABLED`, the same
 * `details.code` the command answers), with the capability and the decisions that decide whether
 * it applies.
 */
export const UnavailableRegistrationIntentSchema = z
  .object({
    intent: RegistrationIntentSchema,
    code: z.enum(['CAPABILITY_DISABLED']),
    capability: CapabilityIdSchema,
    applicabilityReferences: z.array(z.string()),
  })
  .openapi('UnavailableRegistrationIntent');
export type UnavailableRegistrationIntent = z.infer<typeof UnavailableRegistrationIntentSchema>;

/**
 * What an offering accepts (SPK-REG-001) and, for each named participant the caller may register,
 * the read-only eligibility of each intent (SPK-REG-002): nothing is held, written or charged, and
 * unknown evidence stays unknown. `seasonId` links an individual league offering to the season a
 * placement request names (SPK-PLACE-001). `availableIntents` are the intents that can be used
 * now; an intent the offering takes whose capability switch is off is listed in
 * `unavailableIntents` with its reason instead, and no participant eligibility is evaluated for it
 * (CAPABILITIES-07, DEC-016).
 */
export const RegistrationOptionsSchema = z
  .object({
    offeringId: z.uuid(),
    availableIntents: z.array(RegistrationIntentSchema),
    unavailableIntents: z.array(UnavailableRegistrationIntentSchema),
    seasonId: z.uuid().nullable(),
    participants: z.array(
      z.object({
        personId: z.uuid(),
        intents: z.array(
          z.object({ intent: RegistrationIntentSchema, eligibility: EligibilityResultSchema }),
        ),
      }),
    ),
  })
  .openapi('RegistrationOptions');
export type RegistrationOptions = z.infer<typeof RegistrationOptionsSchema>;

// ---------------------------------------------------------------------------------------------
// Family calendar (SPK-YOUTH-007)
// ---------------------------------------------------------------------------------------------

export const FamilyCalendarQuery = z.object({ from: Instant, to: Instant });
export type FamilyCalendarQuery = z.infer<typeof FamilyCalendarQuery>;

export const FamilyCalendarItemSchema = z
  .object({
    id: z.string(),
    personId: z.uuid(),
    kind: z.enum(['enrollment_session', 'session_booking']),
    enrollmentId: z.uuid().nullable(),
    sessionBookingId: z.uuid().nullable(),
    /**
     * ENR-15 (SPK-YOUTH-007, SCR-C-19): what a session booking is (pickup, trial, makeup or a
     * single session); null for a session of an enrollment.
     */
    bookingKind: SessionBookingKindSchema.nullable(),
    offeringId: z.uuid(),
    sessionId: z.uuid().nullable(),
    title: z.string(),
    /**
     * Handoff M 1h (SPK-YOUTH-007): the space it happens in ("Field 2", "Indoor court 1"), the
     * session's own place label else the offering's; null when neither names one.
     */
    place: z.string().nullable(),
    /**
     * The scheduling resource of that space, when the place names exactly one (the session's own
     * place first, else the offering's), so a client can match the facility's wayfinding by id
     * rather than by the label's wording. Null when no single space is named; absent from an
     * older server. The label stays the fallback.
     */
    spaceResourceId: z.uuid().nullable().optional(),
    start: Instant,
    end: Instant,
    /**
     * The registration's or booking's own state (`pending`, `confirmed`), or `canceled` when the
     * facility canceled this session (SPK-AT-009): it stays on the calendar from today on, marked
     * as off, and counts in no overlap.
     */
    status: z.string(),
    /** ENR-02 (SPK-SCHED-008): where it happens and the IANA zone its local times are shown in. */
    facilityId: z.uuid().nullable(),
    timezone: z.string().nullable(),
  })
  .openapi('FamilyCalendarItem');
export type FamilyCalendarItem = z.infer<typeof FamilyCalendarItemSchema>;

export const FamilyCalendarSchema = z
  .object({
    from: Instant,
    to: Instant,
    /** The acting person and every child they hold `view` over. */
    participantPersonIds: z.array(z.uuid()),
    items: z.array(FamilyCalendarItemSchema),
    /** Highlighted, never blocking (SPK-YOUTH-007). */
    overlaps: z.array(
      z.object({
        itemIds: z.tuple([z.string(), z.string()]),
        personIds: z.array(z.uuid()),
        start: Instant,
        end: Instant,
      }),
    ),
  })
  .openapi('FamilyCalendar');
export type FamilyCalendar = z.infer<typeof FamilyCalendarSchema>;

/** Who hears about it when a session is canceled (SPK-AT-009, SPK-COMMS-004). Counts only. */
export const SessionCancelPreviewSchema = z
  .object({
    /** Participants who attend the session, by registration or by booking it. */
    participants: z.number().int(),
    /** The people told in the app: adult participants, and who receives messages for the children. */
    people: z.number().int(),
    /** Of those, how many have no account yet: a message in the app does not reach them. */
    withoutAccount: z.number().int(),
  })
  .openapi('SessionCancelPreview');
export type SessionCancelPreview = z.infer<typeof SessionCancelPreviewSchema>;

// ---------------------------------------------------------------------------------------------
// OpenAPI registration
// ---------------------------------------------------------------------------------------------
const IdParams = z.object({ id: z.uuid() });
const TAG = 'Enrollment';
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
      params: path.includes('{id}')
        ? path.includes('{lineId}')
          ? IdParams.extend({ lineId: z.uuid() })
          : IdParams
        : undefined,
      headers: idempotencyHeader,
      body: body ? { content: { 'application/json': { schema: body } } } : undefined,
    },
    responses: {
      [status]: ok('Command outcome', response),
      400: err('Validation failed'),
      403: err('Access denied or participant authority required'),
      404: err('Not found or not visible (protected records never reveal existence)'),
      409: err(
        'Conflict (CAPACITY_UNAVAILABLE, DUPLICATE_ENTITLEMENT, RESOURCE_CONFLICT, STALE_REVISION, INVALID_TRANSITION, IDEMPOTENCY_*)',
      ),
      422: err('Eligibility failed or acknowledgment missing'),
    },
  });
}

/**
 * A read. `extra` documents the operation-specific errors a read answers besides 403 and 404
 * (§4.8, §4.10: the documented responses cover every status the operation answers).
 */
function query(
  path: string,
  summary: string,
  request: z.ZodObject<z.ZodRawShape> | null,
  response: z.ZodType,
  extra: Partial<Record<400 | 409 | 422, string>> = {},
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
      ...Object.fromEntries(
        Object.entries(extra).map(([status, description]) => [status, err(description)]),
      ),
      403: err('Access denied'),
      404: err('Not found or not visible'),
    },
  });
}

openApiRegistry.registerPath({
  method: 'get',
  path: '/offerings/{id}/sessions/{sessionId}/cancel-preview',
  summary: 'How many people are told when this session is canceled (SPK-AT-009, SPK-COMMS-004)',
  tags: [TAG],
  request: { params: IdParams.extend({ sessionId: z.uuid() }) },
  responses: {
    200: ok('Counts only: no name or contact detail', SessionCancelPreviewSchema),
    403: err('Access denied'),
    404: err('Not found or not visible'),
  },
});
command(
  'post',
  '/applications',
  'Submit a registration application with explainable eligibility (SPK-REG-001/002)',
  CreateApplicationBody,
  ApplicationSchema,
);
query(
  '/applications',
  'List applications (staff review queue)',
  ListApplicationsQuery,
  pageSchema(ApplicationSchema),
);
query('/applications/{id}', 'Read an application', null, ApplicationSchema);
command(
  'post',
  '/applications/{id}/override-eligibility',
  'Override a failed eligibility evaluation with authority, reason and audit (SPK-REG-002)',
  OverrideEligibilityBody,
  ApplicationSchema,
  200,
);
command(
  'post',
  '/applications/{id}/accept',
  'Accept an application awaiting review (SPK-REG-007)',
  DecideApplicationBody,
  ApplicationSchema,
  200,
);
command(
  'post',
  '/applications/{id}/decline',
  'Decline an application awaiting review',
  DeclineApplicationBody,
  ApplicationSchema,
  200,
);
command(
  'post',
  '/applications/{id}/withdraw',
  'Withdraw an application',
  WithdrawApplicationBody,
  ApplicationSchema,
  200,
);

command(
  'post',
  '/baskets',
  'Open a household basket (SPK-REG-004)',
  CreateBasketBody,
  BasketSchema,
);
query('/baskets/{id}', 'Read a basket with its lines and holds', null, BasketSchema);
command(
  'post',
  '/baskets/{id}/lines',
  'Add a participant/offering line with its eligibility, price and policy basis',
  AddBasketLineBody,
  BasketSchema,
);
command(
  'post',
  '/baskets/{id}/lines/{lineId}/remove',
  'Remove a line from an open basket',
  RemoveBasketLineBody,
  BasketSchema,
  200,
);
command(
  'post',
  '/baskets/{id}/hold',
  'Acquire server-owned holds on every required capacity pool and create pending enrollments (SPK-REG-005/006)',
  HoldBasketBody,
  BasketSchema,
  200,
);
command(
  'post',
  '/baskets/{id}/release',
  'Release a held basket',
  ReleaseBasketBody,
  BasketSchema,
  200,
);
query(
  '/baskets/{id}/desk-reservation',
  'Whether the basket can be reserved and paid at the front desk, and until when (SPK-REG-006)',
  null,
  DeskReservationOptionSchema,
);
command(
  'post',
  '/baskets/{id}/reserve-for-desk',
  'Keep a held basket until a deadline, to be paid at the front desk (SPK-REG-006, SPK-PAY-012)',
  ReserveBasketForDeskBody,
  BasketSchema,
  200,
);
query(
  '/desk-reservations',
  'Families waiting to pay at the front desk, by name or code (staff; SPK-PAY-012)',
  ListDeskReservationsQuery,
  DeskReservationPageSchema,
);
command(
  'post',
  '/baskets/{id}/complete',
  'Complete a basket that owes nothing (paid baskets finish through the finance checkout)',
  CompleteBasketBody,
  BasketSchema,
  200,
);

query(
  '/uniform-orders',
  'List the uniforms ordered for a class or a team: size, paid state and hand-over (staff; SPK-REG-012, proposed amendment PA-07)',
  ListUniformOrdersQuery,
  z.array(UniformOrderSchema),
);
command(
  'post',
  '/uniform-orders/{id}/hand-over',
  'Record that a paid uniform was handed over, by whom and when (capability uniforms)',
  HandOverUniformBody,
  UniformOrderSchema,
  200,
);
command(
  'post',
  '/uniform-orders/{id}/hand-over-corrections',
  'Undo a hand-over by a recorded correction with its reason (capability uniforms)',
  CorrectUniformHandOverBody,
  UniformOrderSchema,
  200,
);

query(
  '/enrollments',
  'List enrollments of a participant or offering',
  ListEnrollmentsQuery,
  pageSchema(EnrollmentSchema),
);
query('/enrollments/{id}', 'Read an enrollment', null, EnrollmentSchema);
query(
  '/enrollments/{id}/cancellation-preview',
  'Preview a cancellation: participation, dates, capacity released, refund/credit/charge, approval (SPK-REG-010)',
  null,
  CancellationPreviewSchema,
);
command(
  'post',
  '/enrollments/{id}/cancel',
  'Cancel an enrollment under its cancellation policy (SPK-REG-010)',
  CancelEnrollmentBody,
  EnrollmentSchema,
  200,
);
command(
  'post',
  '/enrollments/{id}/complete',
  'Complete a confirmed enrollment (staff)',
  CompleteEnrollmentBody,
  EnrollmentSchema,
  200,
);
command(
  'post',
  '/enrollments/{id}/transfer',
  'Preview (commit=false) or commit a transfer: existing and proposed participation, dates, capacity, financial consequence, approval (§4.8, SPK-REG-010)',
  TransferEnrollmentBody,
  TransferPreviewSchema,
  200,
);

command(
  'post',
  '/waitlist-entries',
  'Join a waitlist (SPK-REG-008)',
  JoinWaitlistBody,
  WaitlistEntrySchema,
);
query(
  '/waitlist-entries',
  'List the waitlist of an offering (staff)',
  ListWaitlistQuery,
  z.array(WaitlistEntrySchema),
);
query(
  '/waitlist-entries/{id}',
  'Read a waitlist entry with its offer history',
  null,
  WaitlistEntrySchema,
);
command(
  'post',
  '/waitlist-entries/{id}/withdraw',
  'Leave a waitlist',
  WithdrawWaitlistBody,
  WaitlistEntrySchema,
  200,
);
command(
  'post',
  '/waitlist-entries/{id}/remove',
  'Remove an entry from a waitlist (staff, with a reason; an open offer is declined)',
  RemoveWaitlistEntryBody,
  WaitlistEntrySchema,
  200,
);
query('/waitlist-offers/{id}', 'Read a waitlist offer', null, WaitlistOfferSchema);
command(
  'post',
  '/waitlist-offers/{id}/accept',
  'Consume an eligible reserved offer once (§4.8, SPK-REG-008)',
  AcceptWaitlistOfferBody,
  WaitlistAcceptanceSchema,
  200,
);
command(
  'post',
  '/waitlist-offers/{id}/decline',
  'Decline an offer and release its place',
  DeclineWaitlistOfferBody,
  WaitlistOfferSchema,
  200,
);
command(
  'post',
  '/waitlist-offers/{id}/extend',
  'Give a waitlist offer in flight more time; the family is told (PA-19, SPK-REG-013; behind the waitlist_offer_rules switch)',
  ExtendWaitlistOfferBody,
  WaitlistOfferSchema,
  200,
);
query(
  '/waitlist-settings',
  'How waitlist offers behave for the organization: whether a freed place is offered to the next family by itself, the offer window and the extension limits (PA-19, SPK-REG-013)',
  null,
  WaitlistSettingsSchema,
);
command(
  'post',
  '/waitlist-settings',
  'Turn offering the next family by itself on or off (general manager, system administrator; PA-19, SPK-REG-013; behind the waitlist_offer_rules switch)',
  UpdateWaitlistSettingsBody,
  WaitlistSettingsSchema,
  200,
);

command(
  'post',
  '/placement-requests',
  'Record approved placement information (SPK-PLACE-001)',
  CreatePlacementRequestBody,
  PlacementRequestSchema,
);
query(
  '/placement-requests',
  'List placement requests of a season (staff; never public, SPK-PLACE-005)',
  ListPlacementRequestsQuery,
  pageSchema(PlacementRequestSchema),
);
query('/placement-requests/{id}', 'Read a placement request', null, PlacementRequestSchema);
query(
  '/placement-requests/{id}/candidates',
  'Eligible candidate team entries with explainable reasons (SPK-PLACE-002); a recommendation reserves nothing',
  null,
  z.array(PlacementCandidateSchema),
);
command(
  'post',
  '/placement-requests/{id}/propose',
  'Propose a team entry (staff-reviewed placement)',
  ProposePlacementBody,
  PlacementRequestSchema,
  200,
);
command(
  'post',
  '/placement-requests/{id}/reject-proposal',
  'Reject a proposal and return the request to unassigned',
  RejectPlacementProposalBody,
  PlacementRequestSchema,
  200,
);
command(
  'post',
  '/placement-requests/{id}/assign',
  'Assign: checks capacity and current eligibility at commitment and adds the roster membership (SPK-PLACE-003)',
  AssignPlacementBody,
  PlacementRequestSchema,
  200,
);
command(
  'post',
  '/placement-requests/{id}/release',
  'Release a placement request',
  ReleasePlacementBody,
  PlacementRequestSchema,
  200,
);

command(
  'post',
  '/session-bookings',
  'Book a pickup session seat with its own capacity, entry requirements and waitlist (SPK-PLACE-004)',
  CreateSessionBookingBody,
  SessionBookingSchema,
);
query(
  '/session-bookings',
  'List session bookings',
  ListSessionBookingsQuery,
  z.array(SessionBookingSchema),
);
query('/session-bookings/{id}', 'Read a session booking', null, SessionBookingSchema);
command(
  'post',
  '/session-bookings/{id}/confirm',
  'Confirm a pending booking that owes nothing',
  ConfirmSessionBookingBody,
  SessionBookingSchema,
  200,
);
command(
  'post',
  '/session-bookings/{id}/cancel',
  'Cancel a booking and release its seat',
  CancelSessionBookingBody,
  SessionBookingSchema,
  200,
);

command(
  'post',
  '/makeup-entitlements',
  'Issue a makeup entitlement (SPK-YOUTH-004)',
  IssueMakeupBody,
  MakeupEntitlementSchema,
);
query(
  '/makeup-entitlements',
  'List the makeup entitlements of a participant',
  ListMakeupEntitlementsQuery,
  z.array(MakeupEntitlementSchema),
);
query(
  '/makeup-entitlements/{id}',
  'Read a makeup entitlement with its redemption history',
  null,
  MakeupEntitlementSchema,
);
command(
  'post',
  '/makeup-entitlements/{id}/redeem',
  'Redeem a makeup into a session booking; the database enforces the limit (SPK-AT-020)',
  RedeemMakeupBody,
  SessionBookingSchema,
);
command(
  'post',
  '/makeup-entitlements/{id}/revoke',
  'Revoke a makeup entitlement',
  RevokeMakeupBody,
  MakeupEntitlementSchema,
  200,
);

command(
  'post',
  '/trial-participations',
  'Record a trial participation, distinct from enrollment (SPK-YOUTH-003)',
  CreateTrialBody,
  TrialParticipationSchema,
);
query('/trial-participations/{id}', 'Read a trial participation', null, TrialParticipationSchema);
command(
  'post',
  '/trial-participations/{id}/outcome',
  'Record the trial outcome',
  RecordTrialOutcomeBody,
  TrialParticipationSchema,
  200,
);
command(
  'post',
  '/trial-participations/{id}/convert',
  'Open a follow-up basket for term participation without charging or enrolling (SPK-AT-019)',
  ConvertTrialBody,
  TrialConversionSchema,
);

command(
  'post',
  '/capacity-pools',
  'Create a capacity pool for a scope (staff)',
  CreateCapacityPoolBody,
  CapacityPoolSchema,
);
query(
  '/capacity-pools',
  'List capacity pools',
  ListCapacityPoolsQuery,
  z.array(CapacityPoolSchema),
);
command(
  'post',
  '/capacity-pools/{id}/adjust',
  'Adjust capacity or staffing with a reason (SPK-YOUTH-002)',
  AdjustCapacityPoolBody,
  CapacityPoolSchema,
  200,
);
command(
  'post',
  '/offerings/{id}/capacity-pools/sync',
  'Create or resize the pools of an offering from its catalog capacity units',
  SyncOfferingPoolsBody,
  z.array(CapacityPoolSchema),
  200,
);

query(
  '/me/baskets',
  "The caller's own baskets, newest first, to resume an interrupted registration (ENR-01, SPK-REG-004, SPK-UX-001)",
  ListMyBasketsQuery,
  pageSchema(BasketSchema),
);
query(
  '/me/waitlist-entries',
  'Waitlist entries of the caller and everyone they may view, with the open offer and its expiry (ENR-01, SPK-REG-008)',
  ListMyWaitlistEntriesQuery,
  pageSchema(MyWaitlistEntrySchema),
);
query(
  '/me/applications',
  'Applications of the caller and everyone they may view (ENR-01, SPK-REG-001)',
  ListMyApplicationsQuery,
  pageSchema(ApplicationSchema),
);
query(
  '/me/trial-participations',
  'Trial participations of the caller and everyone they may view (ENR-01, SPK-YOUTH-003)',
  ListMyTrialParticipationsQuery,
  pageSchema(TrialParticipationSchema),
);
query(
  '/enrollments/{id}/transfer-preview',
  'Read-only transfer preview against the current target offering: participation, dates, capacity, financial consequence, approval (ENR-03, SPK-REG-010)',
  TransferPreviewQuery,
  TransferPreviewSchema,
  {
    // R2-API-CONTRACT-04 (CAPABILITIES-02 follow-up): what transferFacts refuses.
    400: 'Validation failed (the target is the enrollment’s current offering, or the query is invalid)',
    409: 'Not transferable (RESOURCE_CONFLICT NOT_TRANSFERABLE: a membership, session package, rental or party is canceled and bought or booked anew; transfer rules DEC-009)',
  },
);
command(
  'post',
  '/waitlist-entries/{id}/offer',
  'Offer a place to the next waiting entry (staff; the capacity constraints still decide, ENR-04, SPK-REG-008)',
  OfferWaitlistEntryBody,
  WaitlistEntrySchema,
  200,
);
query(
  '/offerings/{id}/registration-options',
  'Registration intents an offering accepts, its season, and read-only eligibility per authorized participant (ENR-05, SPK-REG-001/002)',
  RegistrationOptionsQuery,
  RegistrationOptionsSchema,
);
query(
  '/me/family-calendar',
  'All authorized children in one calendar with highlighted overlaps (SPK-YOUTH-007)',
  FamilyCalendarQuery,
  FamilyCalendarSchema,
);
