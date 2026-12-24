import { z } from '../zod';
import { FamilyReason, Revision, withCommandMeta } from '../commands';
import { CurrencyCode } from '../money';
import { ErrorResponseSchema, openApiRegistry } from '../openapi';
import { PageRequestSchema, pageSchema } from '../pagination';
import { StaffRole } from '../principal';
import { Instant } from '../time';

/**
 * Catalog module API contract (specification §3.2 SPK-CAT-001..004, §3.15 SPK-PAY-001..003,
 * §4.4 Catalog + Policies, SPK-REG-002, SPK-REG-009, SPK-YOUTH-001/002, §4.8).
 * Organization scope always comes from the authenticated principal; public discovery names the
 * organization by slug because an anonymous principal has none.
 */

// ---------------------------------------------------------------------------------------------
// Vocabulary (mirrored by the database check constraints in migration 0200)
// ---------------------------------------------------------------------------------------------
export const ProgramStatusSchema = z.enum(['draft', 'active', 'archived']).openapi('ProgramStatus');
export type ProgramStatus = z.infer<typeof ProgramStatusSchema>;

/** CAT-03 (§5.3, §5.4): who created the program; only the migration import writes `import`. */
export const ProgramSourceSchema = z.enum(['staff', 'import']).openapi('ProgramSource');
export type ProgramSource = z.infer<typeof ProgramSourceSchema>;

/**
 * SPK-CAT-002 offering kinds. Rentals, parties, packages, memberships and pickup sessions are
 * conditional capabilities (§3.16, §6.5 Package G): creating, copying or publishing one needs the
 * organization's capability switch (DEC-016; CAT-02). Each party package is its own `party`
 * offering grouped under a program.
 */
export const OfferingKindSchema = z
  .enum([
    'season',
    'term',
    'camp',
    'session',
    'trial',
    'makeup',
    'pickup',
    'private_coaching',
    'rental',
    'package',
    'membership',
    'party',
  ])
  .openapi('OfferingKind');
export type OfferingKind = z.infer<typeof OfferingKindSchema>;

export const PublicationStateSchema = z
  .enum(['draft', 'published', 'registration_open', 'registration_paused', 'closed', 'archived'])
  .openapi('PublicationState');
export type PublicationState = z.infer<typeof PublicationStateSchema>;

/** States visible to the public catalog (SPK-CAT-004: publication is distinct from registration). */
export const PUBLIC_PUBLICATION_STATES: readonly PublicationState[] = [
  'published',
  'registration_open',
  'registration_paused',
];

export const OfferingSessionStatusSchema = z
  .enum(['scheduled', 'canceled', 'completed'])
  .openapi('OfferingSessionStatus');
export type OfferingSessionStatus = z.infer<typeof OfferingSessionStatusSchema>;

export const CapacityUnitKindSchema = z
  .enum([
    'team_entries',
    'roster_places',
    'seats',
    'session_seats',
    'camp_group_places',
    'rental_resources',
  ])
  .openapi('CapacityUnitKind');
export type CapacityUnitKind = z.infer<typeof CapacityUnitKindSchema>;

export const EntitlementKindSchema = z
  .enum([
    'team_entry',
    'roster_place',
    'seat',
    'session_seat',
    'camp_group_place',
    'rental_resource',
    'package_credits',
    'membership_benefit',
    'party_package',
  ])
  .openapi('EntitlementKind');
export type EntitlementKind = z.infer<typeof EntitlementKindSchema>;

export const EquivalenceScopeSchema = z
  .enum(['offering', 'program', 'program_period', 'session', 'none'])
  .openapi('EquivalenceScope');
export type EquivalenceScope = z.infer<typeof EquivalenceScopeSchema>;

export const PolicyKindSchema = z
  .enum([
    'eligibility',
    'cancellation',
    'refund',
    'discount',
    'waitlist',
    'hold',
    'approval',
    'form',
    'overpayment',
    'installment',
    'booking_terms',
    'tax_fee',
    // SPK-REG-011 (proposed amendment PA-01, DEC-095): a liability waiver family.
    'waiver',
  ])
  .openapi('PolicyKind');
export type PolicyKind = z.infer<typeof PolicyKindSchema>;

export const PolicyApprovalStatusSchema = z
  .enum(['draft', 'approved', 'retired'])
  .openapi('PolicyApprovalStatus');
export type PolicyApprovalStatus = z.infer<typeof PolicyApprovalStatusSchema>;

export const AcknowledgmentBasisSchema = z
  .enum(['self', 'guardian'])
  .openapi('AcknowledgmentBasis');
export const AcknowledgmentStatusSchema = z
  .enum(['active', 'withdrawn'])
  .openapi('AcknowledgmentStatus');
/**
 * SPK-REG-011, SPK-REG-009: how an acknowledgment was given. `paper` is only ever a staff entry
 * that names the staff member and the date on the paper; it is never a customer's signature.
 */
export const AcknowledgmentMethodSchema = z
  .enum(['digital', 'paper'])
  .openapi('AcknowledgmentMethod');
export type AcknowledgmentMethod = z.infer<typeof AcknowledgmentMethodSchema>;

export const DiscountKindSchema = z.enum(['promo_code', 'automatic']).openapi('DiscountKind');
export const DiscountAmountKindSchema = z
  .enum(['percentage', 'fixed'])
  .openapi('DiscountAmountKind');
export const StackingRuleSchema = z.enum(['exclusive', 'stackable']).openapi('StackingRule');
export const RoundingModeSchema = z
  .enum(['half_up', 'half_even', 'down', 'up'])
  .openapi('RoundingMode');
export type RoundingMode = z.infer<typeof RoundingModeSchema>;
export const AllocationMethodSchema = z
  .enum(['proportional', 'largest_first', 'first_line', 'even'])
  .openapi('AllocationMethod');
export type AllocationMethod = z.infer<typeof AllocationMethodSchema>;
export const DiscountStatusSchema = z
  .enum(['draft', 'active', 'retired'])
  .openapi('DiscountStatus');
export type DiscountStatus = z.infer<typeof DiscountStatusSchema>;

export const CatalogDateOnly = z.iso.date();
const Name = z.string().trim().min(1).max(200);
const Description = z.string().trim().max(4000);
const Reason = z.string().trim().min(1).max(2000);
const PolicyKey = z
  .string()
  .trim()
  .regex(/^[a-z0-9][a-z0-9_-]{0,99}$/, 'lowercase letters, digits, "-" and "_" only');

// ---------------------------------------------------------------------------------------------
// Shared value objects
// ---------------------------------------------------------------------------------------------

/** SPK-YOUTH-001 age band; eligibility is evaluated from dates of birth against the reference date (§4.5). */
export const AgeBandSchema = z
  .object({
    minAgeYears: z.number().int().min(0).max(120).optional(),
    maxAgeYears: z.number().int().min(0).max(120).optional(),
  })
  .refine(
    (v) =>
      v.minAgeYears === undefined || v.maxAgeYears === undefined || v.minAgeYears <= v.maxAgeYears,
    { message: 'minAgeYears must not exceed maxAgeYears', path: ['maxAgeYears'] },
  )
  .openapi('AgeBand');
export type AgeBand = z.infer<typeof AgeBandSchema>;

/** SPK-REG-005 capacity units; SPK-YOUTH-002 staffing ratio and group size travel with the limit. */
export const CapacityUnitSchema = z
  .object({
    unit: CapacityUnitKindSchema,
    limit: z.number().int().min(0).max(1_000_000),
    groupSize: z.number().int().min(1).max(10_000).optional(),
    staffingRatio: z
      .object({ participantsPerStaff: z.number().int().min(1).max(10_000) })
      .optional(),
  })
  .openapi('CapacityUnit');
export type CapacityUnit = z.infer<typeof CapacityUnitSchema>;

export const CapacityUnitsSchema = z
  .array(CapacityUnitSchema)
  .max(6)
  .refine((units) => new Set(units.map((u) => u.unit)).size === units.length, {
    message: 'each capacity unit may appear once',
  });

/** Public (child-safe) capacity: the unit and its limit, never staffing or group internals. */
export const PublicCapacitySchema = z
  .object({ unit: CapacityUnitKindSchema, limit: z.number().int() })
  .openapi('PublicCapacity');

export const OfferingLocationSchema = z
  .object({
    label: z.string().trim().max(200).optional(),
    /** Scheduling resources (no cross-module key; validated by the scheduling module when sessions are scheduled). */
    resourceIds: z.array(z.uuid()).max(50).optional(),
  })
  .openapi('OfferingLocation');
export type OfferingLocation = z.infer<typeof OfferingLocationSchema>;

/** Approved taxes and fees on a price rule (SPK-PAY-002). Exactly one of basisPoints / amountMinor. */
export const ChargeLineSchema = z
  .object({
    code: z.string().trim().min(1).max(50),
    label: z.string().trim().min(1).max(200),
    kind: z.enum(['tax', 'fee']),
    basisPoints: z.number().int().min(0).max(100_000).optional(),
    amountMinor: z.number().int().min(0).safe().optional(),
    /** Included in the displayed base price (true) or added on top (false). */
    inclusive: z.boolean().default(false),
  })
  .refine((v) => (v.basisPoints === undefined) !== (v.amountMinor === undefined), {
    message: 'provide exactly one of basisPoints or amountMinor',
    path: ['basisPoints'],
  })
  .openapi('ChargeLine');
export type ChargeLine = z.infer<typeof ChargeLineSchema>;

// ---------------------------------------------------------------------------------------------
// Programs
// ---------------------------------------------------------------------------------------------
export const ProgramSchema = z
  .object({
    id: z.uuid(),
    name: z.string(),
    description: z.string().nullable(),
    activityType: z.string(),
    format: z.string().nullable(),
    ageBand: AgeBandSchema,
    status: ProgramStatusSchema,
    /** CAT-03: `import` when the migration import created it (program reads are staff-only). */
    source: ProgramSourceSchema,
    revision: Revision,
    createdAt: Instant,
    updatedAt: Instant,
  })
  .openapi('Program');
export type Program = z.infer<typeof ProgramSchema>;

export const CreateProgramBody = withCommandMeta({
  name: Name,
  description: Description.optional(),
  activityType: z.string().trim().min(1).max(100),
  format: z.string().trim().min(1).max(100).optional(),
  ageBand: AgeBandSchema.default({}),
  status: z.enum(['draft', 'active']).default('draft'),
}).openapi('CreateProgramRequest');
export type CreateProgramInput = z.infer<typeof CreateProgramBody>;

export const UpdateProgramBody = withCommandMeta({
  name: Name.optional(),
  description: Description.nullable().optional(),
  activityType: z.string().trim().min(1).max(100).optional(),
  format: z.string().trim().min(1).max(100).nullable().optional(),
  ageBand: AgeBandSchema.optional(),
  status: ProgramStatusSchema.optional(),
})
  .extend({ expectedRevision: Revision })
  .openapi('UpdateProgramRequest');
export type UpdateProgramInput = z.infer<typeof UpdateProgramBody>;

export const ListProgramsQuery = PageRequestSchema.extend({
  status: ProgramStatusSchema.optional(),
  activityType: z.string().trim().min(1).max(100).optional(),
});
export type ListProgramsQuery = z.infer<typeof ListProgramsQuery>;

// ---------------------------------------------------------------------------------------------
// Typed entitlement scopes (CAT-02; §3.16, SPK-COND-001 to SPK-COND-003)
//
// Every key is required and nothing has a default: a definition states each effect explicitly
// (POL-038, POL-039, POL-040 hold the values; the catalog invents none). The catalog validates the
// scope of these kinds on create and update, and migration 0205 makes the database refuse a row
// that omits a required key. Other kinds keep a free-form scope.
// ---------------------------------------------------------------------------------------------

/** Workforce role and qualification identifiers are lower-case slugs (mirrors workforce). */
const StaffingSlug = z
  .string()
  .regex(/^[a-z][a-z0-9_]{0,63}$/, 'must be a lower-case slug (letters, digits, underscore)');

const offeringOrProgramIds = () =>
  z
    .strictObject({
      offeringIds: z.array(z.uuid()).max(100).optional(),
      programIds: z.array(z.uuid()).max(100).optional(),
    })
    .refine((v) => (v.offeringIds?.length ?? 0) > 0 || (v.programIds?.length ?? 0) > 0, {
      message: 'name at least one offering or program',
    });

/** Which offerings or programs a membership benefit or package credit applies to (one non-empty). */
export const EntitlementAppliesToSchema = offeringOrProgramIds().openapi('EntitlementAppliesTo');
export type EntitlementAppliesTo = z.infer<typeof EntitlementAppliesToSchema>;

/** SPK-COND-001: how many sessions a membership includes, per period (no default period). */
export const IncludedSessionsLimitSchema = z
  .strictObject({
    count: z.number().int().min(1).max(10_000),
    period: z.enum(['week', 'month', 'membership_term']),
    /** ISO weekday the week starts on (1 = Monday … 7 = Sunday); required for `week` only. */
    weekStartsOn: z.number().int().min(1).max(7).optional(),
  })
  .refine((v) => (v.period === 'week') === (v.weekStartsOn !== undefined), {
    message: 'weekStartsOn is required for a weekly limit and only for it',
    path: ['weekStartsOn'],
  })
  .openapi('IncludedSessionsLimit');

/**
 * SPK-COND-001 "membership must not automatically imply unlimited attendance unless its specific
 * entitlement says so": the attendance effect is always stated, and `unlimited` only when chosen.
 */
export const MembershipAttendanceSchema = z
  .discriminatedUnion('mode', [
    z.strictObject({ mode: z.literal('none') }),
    z.strictObject({
      mode: z.literal('included_sessions'),
      appliesTo: EntitlementAppliesToSchema,
      limit: IncludedSessionsLimitSchema,
    }),
    z.strictObject({ mode: z.literal('unlimited'), appliesTo: EntitlementAppliesToSchema }),
  ])
  .openapi('MembershipAttendance');

export const MembershipTermSchema = z
  .discriminatedUnion('kind', [
    z.strictObject({ kind: z.literal('offering_dates') }),
    z.strictObject({
      kind: z.literal('from_confirmation'),
      lengthDays: z.number().int().min(1).max(3660),
    }),
  ])
  .openapi('MembershipTerm');

export const MembershipBenefitScopeSchema = z
  .strictObject({
    attendance: MembershipAttendanceSchema,
    term: MembershipTermSchema,
    /** Days before the term ends that the renewal notice goes out; null sends none (POL-038). */
    renewal: z.strictObject({ noticeLeadDays: z.number().int().min(1).max(365).nullable() }),
  })
  .openapi('MembershipBenefitScope');
export type MembershipBenefitScope = z.infer<typeof MembershipBenefitScopeSchema>;

/** SPK-COND-002: a package states its expiry choice; `none` is a choice, never a default. */
export const PackageCreditsExpirySchema = z
  .discriminatedUnion('kind', [
    z.strictObject({ kind: z.literal('none') }),
    z.strictObject({
      kind: z.literal('days_after_issue'),
      days: z.number().int().min(1).max(3650),
    }),
    z.strictObject({ kind: z.literal('fixed_date'), date: CatalogDateOnly }),
  ])
  .openapi('PackageCreditsExpiry');

export const PackageCreditsScopeSchema = z
  .strictObject({
    credits: z.number().int().min(1).max(1000),
    appliesTo: EntitlementAppliesToSchema,
    expiry: PackageCreditsExpirySchema,
  })
  .openapi('PackageCreditsScope');
export type PackageCreditsScope = z.infer<typeof PackageCreditsScopeSchema>;

/** SPK-COND-003: `count` of the listed scheduling resources are reserved together. */
export const ScopeResourceRequirementSchema = z
  .strictObject({
    resourceIds: z.array(z.uuid()).min(1).max(50),
    count: z.number().int().min(1).max(50),
  })
  .refine((v) => new Set(v.resourceIds).size === v.resourceIds.length, {
    message: 'each resource may appear once',
    path: ['resourceIds'],
  })
  .refine((v) => v.count <= v.resourceIds.length, {
    message: 'count cannot exceed the number of listed resources',
    path: ['count'],
  })
  .openapi('ScopeResourceRequirement');

/** SPK-COND-003: mandatory staff a booking reserves with its resources (workforce roles). */
export const ScopeStaffingRequirementSchema = z
  .strictObject({
    kind: z.enum(['supervisor', 'organizer']),
    role: StaffingSlug,
    count: z.number().int().min(1).max(100),
    qualifications: z.array(StaffingSlug).max(20),
  })
  .openapi('ScopeStaffingRequirement');

/** SPK-COND-003: a party package; the staffing list may be empty but is always stated. */
export const PartyPackageScopeSchema = z
  .strictObject({
    durationMinutes: z.number().int().min(1).max(1440),
    guestLimit: z.number().int().min(1).max(10_000),
    resources: ScopeResourceRequirementSchema,
    staffing: z.array(ScopeStaffingRequirementSchema).max(20),
    /** Facilities assets reserved with the party (may be empty). */
    equipmentAssetIds: z.array(z.uuid()).max(100),
  })
  .openapi('PartyPackageScope');
export type PartyPackageScope = z.infer<typeof PartyPackageScopeSchema>;

/** SPK-COND-003: a rental names the resources it reserves and its staffing (may be empty). */
export const RentalResourceScopeSchema = z
  .strictObject({
    resources: ScopeResourceRequirementSchema,
    staffing: z.array(ScopeStaffingRequirementSchema).max(20),
  })
  .openapi('RentalResourceScope');
export type RentalResourceScope = z.infer<typeof RentalResourceScopeSchema>;

/** The entitlement kinds whose scope is typed, and the schema each must satisfy (CAT-02). */
export const ENTITLEMENT_SCOPE_SCHEMAS = {
  membership_benefit: MembershipBenefitScopeSchema,
  package_credits: PackageCreditsScopeSchema,
  party_package: PartyPackageScopeSchema,
  rental_resource: RentalResourceScopeSchema,
} as const satisfies Partial<Record<EntitlementKind, z.ZodType>>;
export type TypedEntitlementKind = keyof typeof ENTITLEMENT_SCOPE_SCHEMAS;

// ---------------------------------------------------------------------------------------------
// Entitlement definitions
// ---------------------------------------------------------------------------------------------
export const EntitlementDefinitionSchema = z
  .object({
    id: z.uuid(),
    name: z.string(),
    description: z.string().nullable(),
    kind: EntitlementKindSchema,
    scope: z.record(z.string(), z.unknown()),
    equivalenceScope: EquivalenceScopeSchema,
    equivalenceRule: z.record(z.string(), z.unknown()),
    status: z.enum(['active', 'archived']),
    revision: Revision,
    createdAt: Instant,
    updatedAt: Instant,
  })
  .openapi('EntitlementDefinition');
export type EntitlementDefinition = z.infer<typeof EntitlementDefinitionSchema>;

/** CAT-06 (SCR-S-51 to SCR-S-53): definitions of one kind and, optionally, one status. */
export const ListEntitlementDefinitionsQuery = z.object({
  kind: EntitlementKindSchema.optional(),
  status: z.enum(['active', 'archived']).optional(),
});
export type ListEntitlementDefinitionsQuery = z.infer<typeof ListEntitlementDefinitionsQuery>;

export const CreateEntitlementDefinitionBody = withCommandMeta({
  name: Name,
  description: Description.optional(),
  kind: EntitlementKindSchema,
  scope: z.record(z.string(), z.unknown()).default({}),
  equivalenceScope: EquivalenceScopeSchema,
  equivalenceRule: z.record(z.string(), z.unknown()).default({}),
}).openapi('CreateEntitlementDefinitionRequest');
export type CreateEntitlementDefinitionInput = z.infer<typeof CreateEntitlementDefinitionBody>;

export const UpdateEntitlementDefinitionBody = withCommandMeta({
  name: Name.optional(),
  description: Description.nullable().optional(),
  scope: z.record(z.string(), z.unknown()).optional(),
  equivalenceScope: EquivalenceScopeSchema.optional(),
  equivalenceRule: z.record(z.string(), z.unknown()).optional(),
  status: z.enum(['active', 'archived']).optional(),
})
  .extend({ expectedRevision: Revision })
  .openapi('UpdateEntitlementDefinitionRequest');
export type UpdateEntitlementDefinitionInput = z.infer<typeof UpdateEntitlementDefinitionBody>;

// ---------------------------------------------------------------------------------------------
// Policy versions, approvals and acknowledgments
// ---------------------------------------------------------------------------------------------
export const PolicyVersionSchema = z
  .object({
    id: z.uuid(),
    kind: PolicyKindSchema,
    key: z.string(),
    version: z.number().int(),
    title: z.string(),
    content: z.record(z.string(), z.unknown()),
    effectiveFrom: Instant,
    effectiveTo: Instant.nullable(),
    approvalStatus: PolicyApprovalStatusSchema,
    approvedAt: Instant.nullable(),
    retiredAt: Instant.nullable(),
    retiredReason: z.string().nullable(),
    revision: Revision,
    createdAt: Instant,
    updatedAt: Instant,
  })
  .openapi('PolicyVersion');
export type PolicyVersion = z.infer<typeof PolicyVersionSchema>;

export const CreatePolicyVersionBody = withCommandMeta({
  kind: PolicyKindSchema,
  key: PolicyKey,
  title: Name,
  content: z.record(z.string(), z.unknown()),
  effectiveFrom: Instant,
  effectiveTo: Instant.optional(),
})
  .refine(
    (v) => v.effectiveTo === undefined || new Date(v.effectiveTo) > new Date(v.effectiveFrom),
    { message: 'effectiveTo must be after effectiveFrom', path: ['effectiveTo'] },
  )
  .openapi('CreatePolicyVersionRequest');
export type CreatePolicyVersionInput = z.infer<typeof CreatePolicyVersionBody>;

export const ApprovePolicyVersionBody = withCommandMeta({}).openapi('ApprovePolicyVersionRequest');
export type ApprovePolicyVersionInput = z.infer<typeof ApprovePolicyVersionBody>;

export const RetirePolicyVersionBody = withCommandMeta({ effectiveTo: Instant.optional() })
  .extend({ reason: Reason })
  .openapi('RetirePolicyVersionRequest');
export type RetirePolicyVersionInput = z.infer<typeof RetirePolicyVersionBody>;

export const ListPolicyVersionsQuery = PageRequestSchema.extend({
  kind: PolicyKindSchema.optional(),
  key: PolicyKey.optional(),
  approvalStatus: PolicyApprovalStatusSchema.optional(),
});
export type ListPolicyVersionsQuery = z.infer<typeof ListPolicyVersionsQuery>;

/**
 * CAT-02: content of a `booking_terms` version (rental and party offerings; POL-040, POL-005).
 * Approved by the finance operator because it decides money. The deposit is the first installment
 * of the named approved installment policy; null charges in full at checkout. Absent setup or
 * cleanup minutes fall back to the reserved resources' own buffers.
 */
export const BookingTermsContentSchema = z
  .strictObject({
    confirmationMode: z.enum(['instant', 'request']),
    installmentPolicyKey: PolicyKey.nullable(),
    setupMinutes: z.number().int().min(0).max(1440).optional(),
    cleanupMinutes: z.number().int().min(0).max(1440).optional(),
    accessConditions: z.string().trim().min(1).max(4000).nullable(),
    hostResponsibilities: z.string().trim().min(1).max(4000).nullable(),
  })
  .openapi('BookingTermsContent');
export type BookingTermsContent = z.infer<typeof BookingTermsContentSchema>;

/**
 * CAT-02: content of a `tax_fee` version (DEC-057 approved taxes, DEC-007 rounding): a rate in
 * basis points, or a fixed amount with its currency, exactly one of them. No rate is assumed.
 */
export const TaxFeeContentSchema = z
  .strictObject({
    code: z.string().trim().min(1).max(50),
    label: z.string().trim().min(1).max(200),
    kind: z.enum(['tax', 'fee']),
    rateBasisPoints: z.number().int().min(0).max(100_000).optional(),
    amountMinor: z.number().int().min(0).safe().optional(),
    currency: CurrencyCode.optional(),
    rounding: z.enum(['half_up', 'half_even', 'down']),
  })
  .refine(
    (v) =>
      v.rateBasisPoints !== undefined
        ? v.amountMinor === undefined && v.currency === undefined
        : v.amountMinor !== undefined && v.currency !== undefined,
    {
      message: 'provide exactly one of rateBasisPoints or amountMinor with its currency',
      path: ['rateBasisPoints'],
    },
  )
  .openapi('TaxFeeContent');
export type TaxFeeContent = z.infer<typeof TaxFeeContentSchema>;

/**
 * SPK-REG-011 (proposed amendment PA-01): content of a `waiver` version. Every value is stated by
 * the version (none is assumed): the open values of DEC-095 (whether a new version requires
 * re-acceptance, how often it is renewed, whether a missing or lapsed waiver warns or blocks, who
 * may override a block) are answered by approving a version, not by a release.
 */
export const WaiverRenewalSchema = z
  .strictObject({
    /** True: only an acceptance of the version in force counts. */
    reacceptOnNewVersion: z.boolean(),
    /** An acceptance counts for this many months; null means it never lapses by time. */
    renewEveryMonths: z.number().int().min(1).max(240).nullable(),
  })
  .openapi('WaiverRenewal');
export type WaiverRenewal = z.infer<typeof WaiverRenewalSchema>;

export const WaiverEnforcementSchema = z.enum(['warn', 'block']).openapi('WaiverEnforcement');
export type WaiverEnforcement = z.infer<typeof WaiverEnforcementSchema>;

export const WaiverContentSchema = z
  .strictObject({
    /** The wording the person accepts. */
    text: z.string().trim().min(1).max(50_000),
    renewal: WaiverRenewalSchema,
    enforcement: WaiverEnforcementSchema,
    /** Staff roles that may record an override of a block; empty means nobody may. */
    overrideRoles: z.array(StaffRole).max(20),
  })
  .openapi('WaiverContent');
export type WaiverContent = z.infer<typeof WaiverContentSchema>;

/** Eligibility content may require an active membership in these offerings or programs (ENR-12). */
export const MembershipRequirementSchema = offeringOrProgramIds().openapi('MembershipRequirement');

/** Cancellation content may return a redeemed package credit until this many minutes before start (ENR-11). */
export const PackageCreditReturnSchema = z
  .strictObject({ untilMinutesBeforeStart: z.number().int().min(0).max(525_600) })
  .openapi('PackageCreditReturn');

/**
 * Content rules per policy kind (CAT-02), checked when a version is drafted. Booking terms and
 * taxes or fees are closed shapes; eligibility and cancellation content stays open and only its
 * Package G keys are checked when present. Other kinds keep free-form content.
 */
export const POLICY_CONTENT_SCHEMAS = {
  booking_terms: BookingTermsContentSchema,
  tax_fee: TaxFeeContentSchema,
  eligibility: z.looseObject({ membershipRequired: MembershipRequirementSchema.optional() }),
  cancellation: z.looseObject({ packageCreditReturn: PackageCreditReturnSchema.optional() }),
  waiver: WaiverContentSchema,
} as const satisfies Partial<Record<PolicyKind, z.ZodType>>;

export const ApprovalSchema = z
  .object({
    id: z.uuid(),
    subjectType: z.enum(['policy_version', 'offering_publication']),
    subjectId: z.uuid(),
    decision: z.enum(['approved', 'rejected']),
    actorPersonId: z.uuid().nullable(),
    reason: z.string().nullable(),
    occurredAt: Instant,
  })
  .openapi('Approval');
export type Approval = z.infer<typeof ApprovalSchema>;

export const AcknowledgmentSchema = z
  .object({
    id: z.uuid(),
    subjectPersonId: z.uuid(),
    policyVersionId: z.uuid(),
    signedByPersonId: z.uuid(),
    basis: AcknowledgmentBasisSchema,
    /** Present when a staff actor assisted (SPK-REG-009); never the signer. */
    recordedByPersonId: z.uuid().nullable(),
    recordedByKind: z.enum(['customer', 'staff', 'system']),
    signedAt: Instant,
    evidence: z.record(z.string(), z.unknown()),
    /** SPK-REG-011: `paper` is a staff entry from a signed paper, never a digital signature. */
    method: AcknowledgmentMethodSchema,
    /** The date written on the paper; null for a digital acknowledgment. */
    paperDatedOn: z.iso.date().nullable(),
    status: AcknowledgmentStatusSchema,
    withdrawnAt: Instant.nullable(),
    withdrawnReason: z.string().nullable(),
    revision: Revision,
    createdAt: Instant,
  })
  .openapi('Acknowledgment');
export type Acknowledgment = z.infer<typeof AcknowledgmentSchema>;

export const RecordAcknowledgmentBody = withCommandMeta({
  subjectPersonId: z.uuid(),
  policyVersionId: z.uuid(),
  /** Required when a staff actor records the acknowledgment; defaults to the acting customer. */
  signedByPersonId: z.uuid().optional(),
  /**
   * Staff only (SPK-REG-009): when a paper form signed earlier is entered later. Never in the
   * future, never before the policy version, and only with `evidence`; a customer's signature is
   * timestamped by the server.
   */
  signedAt: Instant.optional(),
  evidence: z.record(z.string(), z.unknown()).default({}),
}).openapi('RecordAcknowledgmentRequest');
export type RecordAcknowledgmentInput = z.infer<typeof RecordAcknowledgmentBody>;

export const WithdrawAcknowledgmentBody = withCommandMeta({})
  .extend({ reason: Reason })
  .openapi('WithdrawAcknowledgmentRequest');
export type WithdrawAcknowledgmentInput = z.infer<typeof WithdrawAcknowledgmentBody>;

export const ListAcknowledgmentsQuery = z.object({
  subjectPersonId: z.uuid(),
  policyVersionId: z.uuid().optional(),
  includeWithdrawn: z
    .enum(['true', 'false'])
    .default('false')
    .transform((v) => v === 'true'),
});
export type ListAcknowledgmentsQuery = z.infer<typeof ListAcknowledgmentsQuery>;

// ---------------------------------------------------------------------------------------------
// Price rules
// ---------------------------------------------------------------------------------------------
/**
 * What a price rule's base price is the price of (SPK-PAY-013, proposed amendment PA-02): `term`
 * is the price of joining the offering (the behaviour before the amendment); `per_session` is the
 * price of one session, and joining costs that price times the sessions still to attend, counted
 * when the quote is made.
 */
export const PricingBasisSchema = z.enum(['term', 'per_session']).openapi('PricingBasis');
export type PricingBasis = z.infer<typeof PricingBasisSchema>;

/**
 * What a price tier lets the participant attend (SPK-PAY-014, proposed amendment PA-03):
 * `all_sessions` is every session of the offering (a full week, or the same sessions at a
 * half-day price); `chosen_sessions` is a number of sessions the customer picks, between
 * `minSessions` and `maxSessions` (a single day is 1 to 1).
 */
export const PriceTierAttendanceSchema = z
  .enum(['all_sessions', 'chosen_sessions'])
  .openapi('PriceTierAttendance');
export type PriceTierAttendance = z.infer<typeof PriceTierAttendanceSchema>;

/**
 * A price tier of a price rule (SPK-PAY-014, PA-03; capability `price_tiers_addons`). Exactly one
 * tier applies to a line; it is selected by stored facts of the purchase: the tier the customer
 * named, the instant of purchase against `availableUntil`, and the number of sessions chosen.
 * `priceMinor` is on the rule's pricing basis (the price of what the tier names for a `term`
 * rule, of one session for a `per_session` rule). Tiers are pricing content and immutable; a
 * change is a new price rule version (SPK-PAY-002).
 */
export const PriceRuleTierSchema = z
  .object({
    id: z.uuid(),
    code: z.string(),
    name: z.string(),
    sequence: z.number().int(),
    attendance: PriceTierAttendanceSchema,
    /** `chosen_sessions`: the fewest and the most sessions the customer may choose. */
    minSessions: z.number().int().nullable(),
    maxSessions: z.number().int().nullable(),
    priceMinor: z.number().int(),
    /** The tier's price for a holder of the rule's membership entitlement (SPK-PAY-015). */
    memberPriceMinor: z.number().int().nullable(),
    /** The purchase deadline of the tier (for example an early price); null when it has none. */
    availableUntil: Instant.nullable(),
  })
  .openapi('PriceRuleTier');
export type PriceRuleTier = z.infer<typeof PriceRuleTierSchema>;

export const CreatePriceRuleTierSchema = z
  .object({
    code: z
      .string()
      .trim()
      .min(1)
      .max(50)
      .regex(/^[a-z0-9_]+$/, 'lower-case letters, digits and underscores'),
    name: z.string().trim().min(1).max(120),
    attendance: PriceTierAttendanceSchema,
    minSessions: z.number().int().min(1).max(366).optional(),
    maxSessions: z.number().int().min(1).max(366).optional(),
    priceMinor: z.number().int().min(0).safe(),
    memberPriceMinor: z.number().int().min(0).safe().optional(),
    availableUntil: Instant.optional(),
  })
  .refine(
    (v) =>
      v.attendance === 'chosen_sessions'
        ? v.minSessions !== undefined &&
          (v.maxSessions === undefined || v.maxSessions >= v.minSessions)
        : v.minSessions === undefined && v.maxSessions === undefined,
    {
      message:
        'A tier of chosen sessions states the fewest sessions (and at most as many as the most); a tier of all sessions states neither.',
      path: ['minSessions'],
    },
  )
  .openapi('CreatePriceRuleTier');
export type CreatePriceRuleTierInput = z.infer<typeof CreatePriceRuleTierSchema>;

export const PriceRuleSchema = z
  .object({
    id: z.uuid(),
    offeringId: z.uuid(),
    version: z.number().int(),
    effectiveFrom: Instant,
    effectiveTo: Instant.nullable(),
    basePriceMinor: z.number().int(),
    currency: CurrencyCode,
    chargeLines: z.array(ChargeLineSchema),
    /** SPK-PAY-013 (PA-02): what `basePriceMinor` (and the member price) is the price of. */
    pricingBasis: PricingBasisSchema,
    /**
     * SPK-PAY-015 (PA-04): the price for a participant who holds the named membership entitlement
     * at the quote instant, on the same basis as `basePriceMinor`; null when the rule has none.
     */
    memberPriceMinor: z.number().int().nullable(),
    memberEntitlementDefinitionId: z.uuid().nullable(),
    /** The membership entitlement's name, for display beside the member price. */
    memberEntitlementName: z.string().nullable(),
    /**
     * SPK-PAY-014 (PA-03): the rule's price tiers in display order; empty when it has none. While
     * a rule has tiers and `price_tiers_addons` is on, a line names exactly one of them.
     */
    tiers: z.array(PriceRuleTierSchema),
    revision: Revision,
    createdAt: Instant,
  })
  .openapi('PriceRule');
export type PriceRule = z.infer<typeof PriceRuleSchema>;

export const CreatePriceRuleBody = withCommandMeta({
  /**
   * When the rule takes effect. Omitted means "from now": the rule is stored with the server's
   * instant. An instant up to a small technical tolerance (60 seconds) before the server's now is
   * read the same way, because a caller's "now" is always slightly behind; anything earlier is
   * refused (SPK-PAY-002: no price for the past).
   */
  effectiveFrom: Instant.optional(),
  effectiveTo: Instant.optional(),
  basePriceMinor: z.number().int().min(0).safe(),
  currency: CurrencyCode,
  chargeLines: z.array(ChargeLineSchema).max(20).default([]),
  /**
   * SPK-PAY-013 (PA-02): `per_session` needs the `per_session_pricing` capability; a request that
   * names it while the capability is off is refused (CAPABILITY_DISABLED).
   */
  pricingBasis: PricingBasisSchema.default('term'),
  /**
   * SPK-PAY-015 (PA-04): a member price and the membership entitlement it requires, both or
   * neither. They need the `member_pricing` capability.
   */
  memberPriceMinor: z.number().int().min(0).safe().optional(),
  memberEntitlementDefinitionId: z.uuid().optional(),
  /**
   * SPK-PAY-014 (PA-03): price tiers, created with the rule. They need the `price_tiers_addons`
   * capability; a request that names any while the capability is off is refused
   * (CAPABILITY_DISABLED). A tier's member price needs the rule's membership entitlement.
   */
  tiers: z.array(CreatePriceRuleTierSchema).max(20).default([]),
})
  .refine(
    // Without `effectiveFrom` the window is checked by the service against the server's now.
    (v) =>
      v.effectiveTo === undefined ||
      v.effectiveFrom === undefined ||
      new Date(v.effectiveTo) > new Date(v.effectiveFrom),
    { message: 'effectiveTo must be after effectiveFrom', path: ['effectiveTo'] },
  )
  .refine((v) => new Set(v.tiers.map((tier) => tier.code)).size === v.tiers.length, {
    message: 'Each tier of a price rule has its own code.',
    path: ['tiers'],
  })
  .refine(
    (v) =>
      v.memberEntitlementDefinitionId !== undefined ||
      v.tiers.every((tier) => tier.memberPriceMinor === undefined),
    {
      message: 'A tier member price needs the membership entitlement of the rule.',
      path: ['tiers'],
    },
  )
  .refine(
    (v) => (v.memberPriceMinor === undefined) === (v.memberEntitlementDefinitionId === undefined),
    {
      message: 'A member price and the membership entitlement it requires are given together.',
      path: ['memberEntitlementDefinitionId'],
    },
  )
  .openapi('CreatePriceRuleRequest');
export type CreatePriceRuleInput = z.infer<typeof CreatePriceRuleBody>;

/**
 * Why an automatic discount applies (park UI "promotions"): `early_registration` has a
 * registration-before deadline, `multi_line` needs several eligible lines in one basket (siblings,
 * several camp weeks), `automatic` applies to every eligible line.
 */
export const PromotionBasisSchema = z
  .enum(['early_registration', 'multi_line', 'automatic'])
  .openapi('PromotionBasis');
export type PromotionBasis = z.infer<typeof PromotionBasisSchema>;

/**
 * An active automatic discount that applies to this offering at the view instant (SPK-PAY-003),
 * shown as a badge in discovery. Promo codes are never listed (a code is given to the customer, not
 * discovered). It is informational: the evaluated basket (`POST /discounts/evaluate`) and the quote
 * decide what is actually applied, after stacking, caps, limits and per-person rules.
 */
export const PublicPromotionSchema = z
  .object({
    discountDefinitionId: z.uuid(),
    name: z.string(),
    description: z.string().nullable(),
    basis: PromotionBasisSchema,
    amountKind: DiscountAmountKindSchema,
    /** Basis points for a percentage (10000 = 100%), minor units for a fixed amount. */
    amountValue: z.number().int(),
    currency: CurrencyCode.nullable(),
    /** `multi_line`: the number of eligible lines the basket needs. */
    minLines: z.number().int().nullable(),
    /** The earliest of the registration-before deadline and the discount's effective end. */
    availableUntil: Instant.nullable(),
  })
  .openapi('PublicPromotion');
export type PublicPromotion = z.infer<typeof PublicPromotionSchema>;

/**
 * The member price of an offering as discovery shows it (SPK-PAY-015, PA-04). Whether it applies
 * to a participant is decided by the quote, from their membership at the quote instant.
 */
export const PublicMemberPriceSchema = z
  .object({
    priceMinor: z.number().int(),
    entitlementDefinitionId: z.uuid(),
    entitlementName: z.string(),
  })
  .openapi('PublicMemberPrice');
export type PublicMemberPrice = z.infer<typeof PublicMemberPriceSchema>;

/**
 * Why a quote of the offering would be refused under the organization's current switches
 * (quality review M-6): the price rule is per session and `per_session_pricing` is turned off.
 */
export const PublicPriceNotQuotableSchema = z
  .object({ code: z.enum(['per_session_pricing_off']), message: z.string() })
  .openapi('PublicPriceNotQuotable');
export type PublicPriceNotQuotable = z.infer<typeof PublicPriceNotQuotableSchema>;

/**
 * Public price summary shown in discovery: the effective base price and its charge lines. What
 * it advertises agrees with what a quote made now would do under the organization's switches
 * (quality review M-6): no member price while `member_pricing` is off, no tier while
 * `price_tiers_addons` is off, and a per-session price is `notQuotable` while
 * `per_session_pricing` is off.
 */
export const PublicPriceSchema = z
  .object({
    priceRuleId: z.uuid(),
    basePriceMinor: z.number().int(),
    currency: CurrencyCode,
    chargeLines: z.array(ChargeLineSchema),
    /** SPK-PAY-013 (PA-02): `per_session` means `basePriceMinor` is the price of one session. */
    pricingBasis: PricingBasisSchema,
    /**
     * For a `per_session` price, the offering's scheduled sessions that start after the view
     * instant (the count a quote made now would use); null for a `term` price, and while the
     * price is `notQuotable`. Informational: the quote counts again at its own instant.
     */
    remainingSessionCount: z.number().int().nullable(),
    /**
     * For a `per_session` price, `basePriceMinor` x `remainingSessionCount`: what joining at the
     * view instant costs at the standard price, before discounts and charges (clients show the
     * product, they do not work it out); null for a `term` price, and while the price is
     * `notQuotable`.
     */
    remainingSessionsPriceMinor: z.number().int().nullable(),
    /**
     * SPK-PAY-015 (PA-04): the member price, when the effective rule carries one and
     * `member_pricing` is on; null otherwise (a quote then charges the standard price).
     */
    memberPrice: PublicMemberPriceSchema.nullable(),
    /**
     * Null while a quote would price the offering. Otherwise why it would refuse: the offering
     * is not open for online registration, `basePriceMinor` is not a price a customer can get,
     * and a client shows the message instead of an amount.
     */
    notQuotable: PublicPriceNotQuotableSchema.nullable(),
    /**
     * SPK-PAY-014 (PA-03): the price tiers of the effective rule, while `price_tiers_addons` is
     * on; empty otherwise. With tiers, `basePriceMinor` is not what a line costs: its tier is.
     */
    tiers: z.array(PriceRuleTierSchema),
  })
  .openapi('PublicPrice');
export type PublicPrice = z.infer<typeof PublicPriceSchema>;

// ---------------------------------------------------------------------------------------------
// Add-ons and uniforms of an offering (proposed amendments PA-03 and PA-07)
// ---------------------------------------------------------------------------------------------

/**
 * How an add-on is selected (SPK-PAY-014, PA-03): once for the registration, or for each session
 * (day) the participant attends that the customer picks.
 */
export const AddonSelectionSchema = z
  .enum(['per_registration', 'per_session'])
  .openapi('AddonSelection');
export type AddonSelection = z.infer<typeof AddonSelectionSchema>;

export const OfferingExtraStatusSchema = z
  .enum(['active', 'retired'])
  .openapi('OfferingExtraStatus');
export type OfferingExtraStatus = z.infer<typeof OfferingExtraStatusSchema>;

/**
 * An optional add-on of an offering (SPK-PAY-014, PA-03; capability `price_tiers_addons`), for
 * example lunch or early drop-off. It is priced separately (`priceMinor` each: per registration,
 * or per selected session), may have its own capacity (per registration: places in all; per
 * session: places for each session), and is its own line on the quote. Its price and selection
 * are immutable: a change is a retirement and a new add-on, so a purchase keeps its basis.
 */
export const OfferingAddonSchema = z
  .object({
    id: z.uuid(),
    offeringId: z.uuid(),
    code: z.string(),
    name: z.string(),
    description: z.string().nullable(),
    priceMinor: z.number().int(),
    currency: CurrencyCode,
    chargeLines: z.array(ChargeLineSchema),
    selection: AddonSelectionSchema,
    /** Places of the add-on's own capacity pool; null when it is not limited. */
    capacity: z.number().int().nullable(),
    status: OfferingExtraStatusSchema,
    revision: Revision,
    createdAt: Instant,
  })
  .openapi('OfferingAddon');
export type OfferingAddon = z.infer<typeof OfferingAddonSchema>;

export const CreateOfferingAddonBody = withCommandMeta({
  code: z
    .string()
    .trim()
    .min(1)
    .max(50)
    .regex(/^[a-z0-9_]+$/, 'lower-case letters, digits and underscores'),
  name: z.string().trim().min(1).max(120),
  description: z.string().trim().max(1000).optional(),
  priceMinor: z.number().int().min(0).safe(),
  currency: CurrencyCode,
  chargeLines: z.array(ChargeLineSchema).max(20).default([]),
  selection: AddonSelectionSchema.default('per_registration'),
  capacity: z.number().int().min(0).max(100_000).optional(),
}).openapi('CreateOfferingAddonRequest');
export type CreateOfferingAddonInput = z.infer<typeof CreateOfferingAddonBody>;

export const RetireOfferingExtraBody = withCommandMeta({}).openapi('RetireOfferingExtraRequest');
export type RetireOfferingExtraInput = z.infer<typeof RetireOfferingExtraBody>;

/** Whether the customer must choose the uniform or may (SPK-REG-012, PA-07). */
export const UniformRequirementSchema = z
  .enum(['required', 'optional'])
  .openapi('UniformRequirement');
export type UniformRequirement = z.infer<typeof UniformRequirementSchema>;

/**
 * The uniform (kit) an offering requires or offers (SPK-REG-012, PA-07; capability `uniforms`).
 * `itemKey` names the kit across offerings: a participant who was handed a uniform with the same
 * key holds the current uniform, and is not charged again where `returningHolderFree` says so
 * (the proposed returning-participant rule, DEC-101 pending). A null price is a uniform that is
 * not charged. Stock is not counted (DEC-101 pending).
 */
export const OfferingUniformSchema = z
  .object({
    id: z.uuid(),
    offeringId: z.uuid(),
    itemKey: z.string(),
    name: z.string(),
    sizes: z.array(z.string()),
    requirement: UniformRequirementSchema,
    priceMinor: z.number().int().nullable(),
    currency: CurrencyCode.nullable(),
    chargeLines: z.array(ChargeLineSchema),
    returningHolderFree: z.boolean(),
    status: OfferingExtraStatusSchema,
    revision: Revision,
    createdAt: Instant,
  })
  .openapi('OfferingUniform');
export type OfferingUniform = z.infer<typeof OfferingUniformSchema>;

export const CreateOfferingUniformBody = withCommandMeta({
  itemKey: z
    .string()
    .trim()
    .min(1)
    .max(80)
    .regex(/^[a-z0-9_-]+$/, 'lower-case letters, digits, hyphens and underscores'),
  name: z.string().trim().min(1).max(120),
  sizes: z.array(z.string().trim().min(1).max(30)).min(1).max(40),
  requirement: UniformRequirementSchema.default('optional'),
  priceMinor: z.number().int().min(0).safe().optional(),
  currency: CurrencyCode.optional(),
  chargeLines: z.array(ChargeLineSchema).max(20).default([]),
  returningHolderFree: z.boolean().default(false),
})
  .refine((v) => (v.priceMinor === undefined) === (v.currency === undefined), {
    message: 'A uniform price and its currency are given together.',
    path: ['currency'],
  })
  .refine((v) => new Set(v.sizes).size === v.sizes.length, {
    message: 'Each size is listed once.',
    path: ['sizes'],
  })
  .openapi('CreateOfferingUniformRequest');
export type CreateOfferingUniformInput = z.infer<typeof CreateOfferingUniformBody>;

/**
 * What a customer chooses when registering for an offering, beyond the place itself
 * (SPK-PAY-014, SPK-REG-012): the tiers of the price rule effective now, the active add-ons and
 * the active uniform. Each part is empty (or null) while its capability is off, so no client
 * offers a choice the command would refuse.
 */
export const OfferingPurchaseOptionsSchema = z
  .object({
    offeringId: z.uuid(),
    priceRuleId: z.uuid().nullable(),
    pricingBasis: PricingBasisSchema.nullable(),
    currency: CurrencyCode.nullable(),
    tiers: z.array(PriceRuleTierSchema),
    addons: z.array(OfferingAddonSchema),
    uniform: OfferingUniformSchema.nullable(),
  })
  .openapi('OfferingPurchaseOptions');
export type OfferingPurchaseOptions = z.infer<typeof OfferingPurchaseOptionsSchema>;

// ---------------------------------------------------------------------------------------------
// Offerings
// ---------------------------------------------------------------------------------------------

/** The facility an offering takes place at, with the zone its local times are shown in (SPK-SCHED-008). */
export const OfferingFacilitySchema = z
  .object({
    id: z.uuid(),
    name: z.string(),
    /** IANA time zone (SPK-SCHED-008). */
    timezone: z.string(),
  })
  .openapi('OfferingFacility');
export type OfferingFacility = z.infer<typeof OfferingFacilitySchema>;

/** Child-safe discovery view (§4.14): no people, no staffing internals, no provenance. */
export const PublicOfferingSchema = z
  .object({
    id: z.uuid(),
    programId: z.uuid(),
    facilityId: z.uuid(),
    /** SPK-SCHED-008: the facility and its IANA time zone (K-04 facility directory). */
    facility: OfferingFacilitySchema,
    name: z.string(),
    description: z.string().nullable(),
    kind: OfferingKindSchema,
    activityType: z.string(),
    format: z.string().nullable(),
    locationLabel: z.string().nullable(),
    startsOn: CatalogDateOnly,
    endsOn: CatalogDateOnly,
    registrationOpensAt: Instant.nullable(),
    registrationClosesAt: Instant.nullable(),
    publicationState: PublicationStateSchema,
    ageBand: AgeBandSchema,
    capacity: z.array(PublicCapacitySchema),
    price: PublicPriceSchema.nullable(),
    eligibilityPolicyVersionId: z.uuid().nullable(),
    cancellationPolicyVersionId: z.uuid().nullable(),
    requiredFormPolicyVersionIds: z.array(z.uuid()),
    entitlementDefinitionId: z.uuid().nullable(),
    /**
     * CAT-02: the approved booking terms version of a rental or party offering effective now
     * (readable by any principal of the organization); null for other kinds or when none is.
     */
    bookingTermsPolicyVersionId: z.uuid().nullable(),
    /** Automatic discounts that apply to this offering now (badges; never promo codes). */
    promotions: z.array(PublicPromotionSchema),
  })
  .openapi('PublicOffering');
export type PublicOffering = z.infer<typeof PublicOfferingSchema>;

/** Staff-only details; `null` on the public detail route for non-staff readers. */
export const OfferingStaffDetailsSchema = z
  .object({
    location: OfferingLocationSchema,
    eligibilityReferenceDate: CatalogDateOnly,
    capacityUnits: z.array(CapacityUnitSchema),
    responsibleManagerPersonId: z.uuid().nullable(),
    copiedFromOfferingId: z.uuid().nullable(),
    /** CAT-02: the booking_terms policy family of a rental or party offering. */
    bookingTermsKey: z.string().nullable(),
    publishedAt: Instant.nullable(),
    registrationOpenedAt: Instant.nullable(),
    closedAt: Instant.nullable(),
    archivedAt: Instant.nullable(),
    revision: Revision,
    createdAt: Instant,
    updatedAt: Instant,
  })
  .openapi('OfferingStaffDetails');
export type OfferingStaffDetails = z.infer<typeof OfferingStaffDetailsSchema>;

export const OfferingSchema = PublicOfferingSchema.extend({
  staff: OfferingStaffDetailsSchema.nullable(),
}).openapi('Offering');
export type Offering = z.infer<typeof OfferingSchema>;

/**
 * CAT-01: one row of `GET /offerings`: the child-safe public view, with `staff` details present
 * only in the staff view (`view=staff` for holders of catalog.manage_offerings or
 * catalog.manage_price_rules).
 */
export const OfferingListItemSchema = PublicOfferingSchema.extend({
  staff: OfferingStaffDetailsSchema.optional(),
}).openapi('OfferingListItem');
export type OfferingListItem = z.infer<typeof OfferingListItemSchema>;

const OfferingFields = {
  name: Name,
  description: Description.optional(),
  kind: OfferingKindSchema,
  facilityId: z.uuid(),
  activityType: z.string().trim().min(1).max(100).optional(),
  format: z.string().trim().min(1).max(100).optional(),
  location: OfferingLocationSchema.default({}),
  startsOn: CatalogDateOnly,
  endsOn: CatalogDateOnly,
  registrationOpensAt: Instant.optional(),
  registrationClosesAt: Instant.optional(),
  eligibilityReferenceDate: CatalogDateOnly.optional(),
  eligibilityPolicyVersionId: z.uuid().optional(),
  entitlementDefinitionId: z.uuid().optional(),
  capacityUnits: CapacityUnitsSchema.default([]),
  requiredFormPolicyVersionIds: z.array(z.uuid()).max(20).default([]),
  cancellationPolicyVersionId: z.uuid().optional(),
  responsibleManagerPersonId: z.uuid().optional(),
  /** CAT-02: rental and party offerings only; the approved version is resolved when read. */
  bookingTermsKey: PolicyKey.optional(),
};

const datesOrdered = (v: {
  startsOn?: string;
  endsOn?: string;
  registrationOpensAt?: string | null;
  registrationClosesAt?: string | null;
}) =>
  (v.startsOn === undefined || v.endsOn === undefined || v.startsOn <= v.endsOn) &&
  (!v.registrationOpensAt ||
    !v.registrationClosesAt ||
    new Date(v.registrationOpensAt) < new Date(v.registrationClosesAt));

export const CreateOfferingBody = withCommandMeta({ programId: z.uuid(), ...OfferingFields })
  .refine(datesOrdered, {
    message: 'startsOn must not be after endsOn and registration must open before it closes',
    path: ['endsOn'],
  })
  .openapi('CreateOfferingRequest');
export type CreateOfferingInput = z.infer<typeof CreateOfferingBody>;

export const UpdateOfferingBody = withCommandMeta({
  name: Name.optional(),
  description: Description.nullable().optional(),
  activityType: z.string().trim().min(1).max(100).optional(),
  format: z.string().trim().min(1).max(100).nullable().optional(),
  location: OfferingLocationSchema.optional(),
  startsOn: CatalogDateOnly.optional(),
  endsOn: CatalogDateOnly.optional(),
  registrationOpensAt: Instant.nullable().optional(),
  registrationClosesAt: Instant.nullable().optional(),
  eligibilityReferenceDate: CatalogDateOnly.nullable().optional(),
  eligibilityPolicyVersionId: z.uuid().nullable().optional(),
  entitlementDefinitionId: z.uuid().nullable().optional(),
  capacityUnits: CapacityUnitsSchema.optional(),
  requiredFormPolicyVersionIds: z.array(z.uuid()).max(20).optional(),
  cancellationPolicyVersionId: z.uuid().nullable().optional(),
  responsibleManagerPersonId: z.uuid().nullable().optional(),
  bookingTermsKey: PolicyKey.nullable().optional(),
})
  .extend({ expectedRevision: Revision })
  .refine(datesOrdered, {
    message: 'startsOn must not be after endsOn and registration must open before it closes',
    path: ['endsOn'],
  })
  .openapi('UpdateOfferingRequest');
export type UpdateOfferingInput = z.infer<typeof UpdateOfferingBody>;

export const OfferingTransitionBody = withCommandMeta({}).openapi('OfferingTransitionRequest');
export type OfferingTransitionInput = z.infer<typeof OfferingTransitionBody>;

/** SPK-CAT-003: a copy is a new draft; nothing transactional is copied. */
export const CopyOfferingBody = withCommandMeta({
  name: Name.optional(),
  facilityId: z.uuid().optional(),
  startsOn: CatalogDateOnly.optional(),
  endsOn: CatalogDateOnly.optional(),
  registrationOpensAt: Instant.nullable().optional(),
  registrationClosesAt: Instant.nullable().optional(),
  /** Copy the offering's sessions, shifted by the difference between the old and new start dates. */
  copySessions: z.boolean().default(false),
})
  .refine(datesOrdered, {
    message: 'startsOn must not be after endsOn and registration must open before it closes',
    path: ['endsOn'],
  })
  .openapi('CopyOfferingRequest');
export type CopyOfferingInput = z.infer<typeof CopyOfferingBody>;

/** Missing configuration is reported as VALIDATION_FAILED with these details (SPK-CAT-004). */
export const PublicationProblemSchema = z
  .object({ code: z.string(), field: z.string(), message: z.string() })
  .openapi('PublicationProblem');
export type PublicationProblem = z.infer<typeof PublicationProblemSchema>;

/**
 * CAT-01 (SPK-CAT-004): the dry run of publication. `problems` are what publish would report
 * (configuration, plus `capability_disabled` when the organization has not enabled the kind);
 * `publishable` is also false when the offering's state does not allow publication. `warnings` do
 * not stop publication: upcoming sessions that hold no space (SPK-CAT-002). Nothing is written.
 */
export const PublicationCheckSchema = z
  .object({
    offeringId: z.uuid(),
    publicationState: PublicationStateSchema,
    revision: Revision,
    publishable: z.boolean(),
    problems: z.array(PublicationProblemSchema),
    warnings: z.array(PublicationProblemSchema),
  })
  .openapi('PublicationCheck');
export type PublicationCheck = z.infer<typeof PublicationCheckSchema>;

export const ListPublicOfferingsQuery = PageRequestSchema.extend({
  /** Organization slug; required for anonymous discovery, must match the principal's organization otherwise. */
  organization: z.string().trim().min(1).max(200).optional(),
  facilityId: z.uuid().optional(),
  kind: OfferingKindSchema.optional(),
  programId: z.uuid().optional(),
  /** Exact format (for example `7v7`). */
  format: z.string().trim().min(1).max(100).optional(),
  /** Only offerings ending on or after this date (defaults to all). */
  from: CatalogDateOnly.optional(),
  /** Only offerings starting on or before this date (defaults to all). */
  to: CatalogDateOnly.optional(),
  /**
   * `staff`: holders of catalog.manage_offerings or catalog.manage_price_rules get staff rows in
   * every publication state, narrowed to their facilities; anyone else gets the public view.
   * Default `public`.
   */
  view: z.enum(['public', 'staff']).default('public'),
  /**
   * Free-text search (customer discover): every word must appear, case-insensitively, in the
   * offering's name, description, activity type, format or location label, or its program's name.
   */
  q: z.string().trim().min(2).max(100).optional(),
}).refine((v) => v.from === undefined || v.to === undefined || v.from <= v.to, {
  message: 'from must not be after to',
  path: ['to'],
});
export type ListPublicOfferingsQuery = z.infer<typeof ListPublicOfferingsQuery>;

export const ListProgramOfferingsQuery = PageRequestSchema.extend({
  publicationState: PublicationStateSchema.optional(),
});
export type ListProgramOfferingsQuery = z.infer<typeof ListProgramOfferingsQuery>;

// ---------------------------------------------------------------------------------------------
// Sessions
// ---------------------------------------------------------------------------------------------
export const OfferingSessionSchema = z
  .object({
    id: z.uuid(),
    offeringId: z.uuid(),
    sequence: z.number().int(),
    title: z.string().nullable(),
    scheduledStart: Instant,
    scheduledEnd: Instant,
    schedulingEventId: z.uuid().nullable(),
    capacityOverride: z.array(CapacityUnitSchema).nullable(),
    /** The session's own place; null when it takes place where the offering is (0210). */
    location: OfferingLocationSchema.nullable(),
    status: OfferingSessionStatusSchema,
    canceledAt: Instant.nullable(),
    cancelReason: z.string().nullable(),
    revision: Revision,
    createdAt: Instant,
  })
  .openapi('OfferingSession');
export type OfferingSession = z.infer<typeof OfferingSessionSchema>;

/** Spaces of the offering's facility a session books through scheduling. */
const SessionSpaces = z.array(z.uuid()).min(1).max(20);

export const CreateOfferingSessionBody = withCommandMeta({
  sequence: z.number().int().min(1).optional(),
  title: Name.optional(),
  scheduledStart: Instant,
  scheduledEnd: Instant,
  schedulingEventId: z.uuid().optional(),
  /**
   * Books these spaces of the offering's facility for the session, in the same command
   * (SPK-CAT-002, SPK-SCHED-001): RESOURCE_CONFLICT names what holds them and nothing is written.
   */
  resourceIds: SessionSpaces.optional(),
  capacityOverride: CapacityUnitsSchema.optional(),
  /**
   * Where this session takes place when it is more specific than the offering (one pitch of the
   * complex): a label and/or resources of the offering's facility.
   */
  location: OfferingLocationSchema.refine(
    (v) => (v.label !== undefined && v.label.length > 0) || (v.resourceIds?.length ?? 0) > 0,
    { message: 'a session location needs a label or at least one resource' },
  ).optional(),
})
  .refine((v) => new Date(v.scheduledStart) < new Date(v.scheduledEnd), {
    message: 'scheduledStart must be before scheduledEnd',
    path: ['scheduledEnd'],
  })
  .refine((v) => v.resourceIds === undefined || v.schedulingEventId === undefined, {
    message: 'give the spaces to book or an existing scheduling event, not both',
    path: ['resourceIds'],
  })
  .openapi('CreateOfferingSessionRequest');
export type CreateOfferingSessionInput = z.infer<typeof CreateOfferingSessionBody>;

/** The most sessions one command adds: a season of three a week, or a summer of daily camps. */
export const OFFERING_SESSIONS_MAX_BATCH = 60;

/**
 * SPK-CAT-002: a program's dates in one command, all or nothing. The dates are explicit instants,
 * so a weekly plan is worked out (and single dates removed) before it is sent, in the facility's
 * time zone across a clock change (SPK-SCHED-008).
 */
export const CreateOfferingSessionsBody = withCommandMeta({
  sessions: z
    .array(
      z
        .object({ title: Name.optional(), scheduledStart: Instant, scheduledEnd: Instant })
        .refine((v) => new Date(v.scheduledStart) < new Date(v.scheduledEnd), {
          message: 'scheduledStart must be before scheduledEnd',
          path: ['scheduledEnd'],
        }),
    )
    .min(1)
    .max(OFFERING_SESSIONS_MAX_BATCH),
  /** The spaces every one of them books; absent: the sessions hold no space. */
  resourceIds: SessionSpaces.optional(),
}).openapi('CreateOfferingSessionsRequest');
export type CreateOfferingSessionsInput = z.infer<typeof CreateOfferingSessionsBody>;

/**
 * SPK-CAT-002, SPK-AT-009: change a scheduled session that has not started. Its booked space moves
 * with it; `resourceIds` books a space for a session that has none, or moves it to another one.
 */
export const UpdateOfferingSessionBody = withCommandMeta({
  title: Name.nullable().optional(),
  scheduledStart: Instant.optional(),
  scheduledEnd: Instant.optional(),
  resourceIds: SessionSpaces.optional(),
})
  .extend({ expectedRevision: Revision })
  .refine(
    (v) =>
      v.title !== undefined ||
      v.scheduledStart !== undefined ||
      v.scheduledEnd !== undefined ||
      v.resourceIds !== undefined,
    { message: 'nothing to change' },
  )
  .openapi('UpdateOfferingSessionRequest');
export type UpdateOfferingSessionInput = z.infer<typeof UpdateOfferingSessionBody>;

/** `reason` stays with staff (§4.14); families read `familyReason`, or nothing about why. */
export const CancelOfferingSessionBody = withCommandMeta({ familyReason: FamilyReason.optional() })
  .extend({ reason: Reason })
  .openapi('CancelOfferingSessionRequest');
export type CancelOfferingSessionInput = z.infer<typeof CancelOfferingSessionBody>;

/** CAT-01: the longest window `GET /sessions` lists at once. */
export const FACILITY_SESSIONS_MAX_DAYS = 31;

/**
 * CAT-01: the sessions at one facility overlapping [from, to) (at most 31 days), for desks that
 * build an attendance ActivityRef (offeringId + sessionId). Staff with catalog.read_catalog at the
 * facility only.
 */
export const ListFacilitySessionsQuery = PageRequestSchema.extend({
  facilityId: z.uuid(),
  from: Instant,
  to: Instant,
  status: OfferingSessionStatusSchema.optional(),
})
  .refine((v) => new Date(v.from) < new Date(v.to), {
    message: 'from must be before to',
    path: ['to'],
  })
  .refine(
    (v) =>
      new Date(v.to).getTime() - new Date(v.from).getTime() <=
      FACILITY_SESSIONS_MAX_DAYS * 86_400_000,
    { message: `the window is at most ${FACILITY_SESSIONS_MAX_DAYS} days`, path: ['to'] },
  );
export type ListFacilitySessionsQuery = z.infer<typeof ListFacilitySessionsQuery>;

/**
 * Where a session takes place: the resources the scheduling event linked to it reserves (scheduling
 * is the authority for reserved space), else the session's own location, else the offering's.
 * Resource names come from the scheduling module; an id it does not know keeps a null name.
 */
export const FacilitySessionLocationSchema = z
  .object({
    source: z.enum(['scheduling_event', 'session', 'offering', 'none']),
    label: z.string().nullable(),
    resources: z.array(z.object({ id: z.uuid(), name: z.string().nullable() })),
  })
  .openapi('FacilitySessionLocation');
export type FacilitySessionLocation = z.infer<typeof FacilitySessionLocationSchema>;

/** One session in a facility's day, with what an attendance desk needs (SPK-SCHED-008 zone). */
export const FacilitySessionSchema = z
  .object({
    sessionId: z.uuid(),
    offeringId: z.uuid(),
    offeringName: z.string(),
    sequence: z.number().int(),
    title: z.string().nullable(),
    scheduledStart: Instant,
    scheduledEnd: Instant,
    status: OfferingSessionStatusSchema,
    /**
     * CAT-05 (SPK-SCHED-001, SCR-S-03): the scheduling event through which the session holds its
     * space; null when it holds none.
     */
    schedulingEventId: z.uuid().nullable(),
    facilityId: z.uuid(),
    /** IANA time zone of the facility (SPK-SCHED-008). */
    timezone: z.string(),
    /** Where the session takes place (arrival "Sessions now"). */
    location: FacilitySessionLocationSchema,
    /**
     * The configured capacity of the session: its override, else the offering's units. The live
     * fill (committed and held places) is the enrollment module's capacity pools.
     */
    capacity: z.object({
      source: z.enum(['session', 'offering']),
      units: z.array(CapacityUnitSchema),
    }),
  })
  .openapi('FacilitySession');
export type FacilitySession = z.infer<typeof FacilitySessionSchema>;

// ---------------------------------------------------------------------------------------------
// Discounts (SPK-PAY-003)
// ---------------------------------------------------------------------------------------------
export const DiscountEligibilityRulesSchema = z
  .object({
    offeringKinds: z.array(OfferingKindSchema).max(12).optional(),
    offeringIds: z.array(z.uuid()).max(100).optional(),
    programIds: z.array(z.uuid()).max(100).optional(),
    /** Sibling / multi-line discounts: the basket must contain at least this many eligible lines. */
    minLines: z.number().int().min(2).max(50).optional(),
    /** Early registration: the evaluation instant must be before this. */
    registrationBefore: Instant.optional(),
    /** Only lines whose base amount is at least this many minor units qualify. */
    minLineAmountMinor: z.number().int().min(0).safe().optional(),
  })
  .openapi('DiscountEligibilityRules');
export type DiscountEligibilityRules = z.infer<typeof DiscountEligibilityRulesSchema>;

export const DiscountDefinitionSchema = z
  .object({
    id: z.uuid(),
    code: z.string().nullable(),
    name: z.string(),
    description: z.string().nullable(),
    kind: DiscountKindSchema,
    amountKind: DiscountAmountKindSchema,
    /** Basis points for a percentage (10000 = 100%), minor units for a fixed amount. */
    amountValue: z.number().int(),
    currency: CurrencyCode.nullable(),
    eligibilityRules: DiscountEligibilityRulesSchema,
    stackingRule: StackingRuleSchema,
    stackingPriority: z.number().int(),
    capMinor: z.number().int().nullable(),
    redemptionLimit: z.number().int().nullable(),
    perPersonLimit: z.number().int().nullable(),
    rounding: RoundingModeSchema,
    allocationMethod: AllocationMethodSchema,
    effectiveFrom: Instant,
    effectiveTo: Instant.nullable(),
    status: DiscountStatusSchema,
    redeemedCount: z.number().int(),
    revision: Revision,
    createdAt: Instant,
    updatedAt: Instant,
  })
  .openapi('DiscountDefinition');
export type DiscountDefinition = z.infer<typeof DiscountDefinitionSchema>;

const DiscountCode = z
  .string()
  .trim()
  .regex(/^[A-Za-z0-9][A-Za-z0-9_-]{1,49}$/, 'letters, digits, "-" and "_" only');

export const CreateDiscountBody = withCommandMeta({
  code: DiscountCode.optional(),
  name: Name,
  description: Description.optional(),
  amountKind: DiscountAmountKindSchema,
  amountValue: z.number().int().min(1).safe(),
  currency: CurrencyCode.optional(),
  eligibilityRules: DiscountEligibilityRulesSchema.default({}),
  stackingRule: StackingRuleSchema.default('exclusive'),
  stackingPriority: z.number().int().min(0).max(10_000).default(100),
  capMinor: z.number().int().min(0).safe().optional(),
  redemptionLimit: z.number().int().min(0).optional(),
  perPersonLimit: z.number().int().min(1).optional(),
  rounding: RoundingModeSchema.default('half_up'),
  allocationMethod: AllocationMethodSchema.default('proportional'),
  effectiveFrom: Instant,
  effectiveTo: Instant.optional(),
  status: z.enum(['draft', 'active']).default('draft'),
})
  .refine((v) => v.amountKind !== 'percentage' || v.amountValue <= 10_000, {
    message: 'a percentage is at most 10000 basis points',
    path: ['amountValue'],
  })
  .refine((v) => v.amountKind !== 'fixed' || v.currency !== undefined, {
    message: 'a fixed discount needs a currency',
    path: ['currency'],
  })
  .refine(
    (v) => v.effectiveTo === undefined || new Date(v.effectiveTo) > new Date(v.effectiveFrom),
    { message: 'effectiveTo must be after effectiveFrom', path: ['effectiveTo'] },
  )
  .openapi('CreateDiscountRequest');
export type CreateDiscountInput = z.infer<typeof CreateDiscountBody>;

export const UpdateDiscountBody = withCommandMeta({
  name: Name.optional(),
  description: Description.nullable().optional(),
  eligibilityRules: DiscountEligibilityRulesSchema.optional(),
  stackingRule: StackingRuleSchema.optional(),
  stackingPriority: z.number().int().min(0).max(10_000).optional(),
  capMinor: z.number().int().min(0).safe().nullable().optional(),
  redemptionLimit: z.number().int().min(0).nullable().optional(),
  perPersonLimit: z.number().int().min(1).nullable().optional(),
  rounding: RoundingModeSchema.optional(),
  allocationMethod: AllocationMethodSchema.optional(),
  effectiveTo: Instant.nullable().optional(),
  status: z.enum(['draft', 'active']).optional(),
})
  .extend({ expectedRevision: Revision })
  .openapi('UpdateDiscountRequest');
export type UpdateDiscountInput = z.infer<typeof UpdateDiscountBody>;

export const RetireDiscountBody = withCommandMeta({})
  .extend({ reason: Reason })
  .openapi('RetireDiscountRequest');
export type RetireDiscountInput = z.infer<typeof RetireDiscountBody>;

export const ListDiscountsQuery = PageRequestSchema.extend({
  status: DiscountStatusSchema.optional(),
  code: DiscountCode.optional(),
});
export type ListDiscountsQuery = z.infer<typeof ListDiscountsQuery>;

/** One server-priced basket line the discount evaluator works on (SPK-PAY-001: kind, program and base amount come from the offering and its price rule, never the client). */
export const DiscountEvaluationLineSchema = z
  .object({
    lineId: z.string().trim().min(1).max(100),
    offeringId: z.uuid(),
    offeringKind: OfferingKindSchema,
    programId: z.uuid().nullable().default(null),
    participantPersonId: z.uuid().nullable().default(null),
    baseAmountMinor: z.number().int().min(0).safe(),
  })
  .openapi('DiscountEvaluationLine');
export type DiscountEvaluationLine = z.infer<typeof DiscountEvaluationLineSchema>;

/**
 * One basket line submitted for a discount preview. The server resolves the offering's kind and
 * program and prices the line from its effective price rule (SPK-PAY-001); `offeringKind`,
 * `programId` and `baseAmountMinor` are accepted for compatibility and ignored.
 * `participantPersonId` (whose per-person limits apply) must be the caller or someone the caller
 * holds `register` over, unless the caller's staff authority covers the line's facility
 * (PARTICIPANT_AUTHORITY_REQUIRED otherwise, SPK-IAM-003, §4.10).
 */
export const DiscountPreviewLineSchema = z
  .object({
    lineId: z.string().trim().min(1).max(100),
    offeringId: z.uuid(),
    participantPersonId: z.uuid().nullable().default(null),
    offeringKind: OfferingKindSchema.optional(),
    programId: z.uuid().nullable().optional(),
    baseAmountMinor: z.number().int().min(0).safe().optional(),
  })
  .openapi('DiscountPreviewLine');

export const EvaluateDiscountsBody = z
  .object({
    currency: CurrencyCode,
    /**
     * Evaluation instant; defaults to the clock. Only for staff authority that covers the facility
     * of every line's offering; everyone else (customers, staff without a reading role, a reader
     * scoped to other facilities) previews the current instant (ACCESS_DENIED otherwise).
     */
    at: Instant.optional(),
    lines: z.array(DiscountPreviewLineSchema).min(1).max(100),
    codes: z.array(DiscountCode).max(10).default([]),
  })
  .refine((v) => new Set(v.lines.map((l) => l.lineId)).size === v.lines.length, {
    message: 'lineId must be unique',
    path: ['lines'],
  })
  .openapi('EvaluateDiscountsRequest');
export type EvaluateDiscountsInput = z.infer<typeof EvaluateDiscountsBody>;

export const DiscountAllocationSchema = z.object({
  lineId: z.string(),
  amountMinor: z.number().int(),
});

/** An explainable discount line (SPK-PAY-002 "discounts", SPK-PAY-003). */
export const DiscountLineSchema = z
  .object({
    discountDefinitionId: z.uuid(),
    code: z.string().nullable(),
    name: z.string(),
    applied: z.boolean(),
    amountMinor: z.number().int(),
    allocations: z.array(DiscountAllocationSchema),
    /** Human-readable, deterministic explanation of eligibility, stacking, caps, rounding and allocation. */
    explanation: z.array(z.string()),
  })
  .openapi('DiscountLine');
export type DiscountLine = z.infer<typeof DiscountLineSchema>;

export const DiscountEvaluationSchema = z
  .object({
    currency: CurrencyCode,
    evaluatedAt: Instant,
    lines: z.array(
      z.object({
        lineId: z.string(),
        baseAmountMinor: z.number().int(),
        discountMinor: z.number().int(),
        netAmountMinor: z.number().int(),
      }),
    ),
    discounts: z.array(DiscountLineSchema),
    totalBaseMinor: z.number().int(),
    totalDiscountMinor: z.number().int(),
    totalNetMinor: z.number().int(),
    /** Codes submitted that match no active definition. */
    unknownCodes: z.array(z.string()),
  })
  .openapi('DiscountEvaluation');
export type DiscountEvaluation = z.infer<typeof DiscountEvaluationSchema>;

// ---------------------------------------------------------------------------------------------
// OpenAPI registration
// ---------------------------------------------------------------------------------------------
const IdParams = z.object({ id: z.uuid() });
const TAG = 'Catalog';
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
      400: err('Validation failed (publication lists the missing configuration in details)'),
      403: err('Access denied or participant authority required'),
      404: err('Not found or not visible'),
      409: err('Conflict (RESOURCE_CONFLICT, STALE_REVISION, INVALID_TRANSITION, IDEMPOTENCY_*)'),
    },
  });
}

function query(
  path: string,
  summary: string,
  request: z.ZodObject<z.ZodRawShape> | null,
  response: z.ZodType,
  options: { public?: boolean } = {},
) {
  openApiRegistry.registerPath({
    method: 'get',
    path,
    summary,
    tags: [TAG],
    ...(options.public ? { security: [] } : {}),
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
  '/programs',
  'Create a reusable program (SPK-CAT-001)',
  CreateProgramBody,
  ProgramSchema,
);
query('/programs', 'List programs', ListProgramsQuery, pageSchema(ProgramSchema));
query('/programs/{id}', 'Read a program', null, ProgramSchema);
command('patch', '/programs/{id}', 'Update a program', UpdateProgramBody, ProgramSchema, 200);
query(
  '/programs/{id}/offerings',
  'List the offerings of a program in any publication state (staff)',
  ListProgramOfferingsQuery,
  pageSchema(OfferingSchema),
);

command(
  'post',
  '/entitlement-definitions',
  'Create an entitlement definition (§4.4 EntitlementDefinition)',
  CreateEntitlementDefinitionBody,
  EntitlementDefinitionSchema,
);
query(
  '/entitlement-definitions',
  'List entitlement definitions, optionally of one kind and status (CAT-06)',
  ListEntitlementDefinitionsQuery,
  z.array(EntitlementDefinitionSchema),
);
query(
  '/entitlement-definitions/{id}',
  'Read an entitlement definition',
  null,
  EntitlementDefinitionSchema,
);
command(
  'patch',
  '/entitlement-definitions/{id}',
  'Update an entitlement definition',
  UpdateEntitlementDefinitionBody,
  EntitlementDefinitionSchema,
  200,
);

command(
  'post',
  '/policy-versions',
  'Create a draft policy version (SPK-REG-002, SPK-PAY-003, §4.4)',
  CreatePolicyVersionBody,
  PolicyVersionSchema,
);
query(
  '/policy-versions',
  'List policy versions',
  ListPolicyVersionsQuery,
  pageSchema(PolicyVersionSchema),
);
query('/policy-versions/{id}', 'Read a policy version', null, PolicyVersionSchema);
command(
  'post',
  '/policy-versions/{id}/approve',
  'Approve a policy version (program/league manager for participation kinds, finance operator for financial kinds)',
  ApprovePolicyVersionBody,
  PolicyVersionSchema,
  200,
);
command(
  'post',
  '/policy-versions/{id}/retire',
  'Retire an approved policy version',
  RetirePolicyVersionBody,
  PolicyVersionSchema,
  200,
);
query(
  '/policy-versions/{id}/approvals',
  'Approval history of a policy version',
  null,
  z.array(ApprovalSchema),
);

command(
  'post',
  '/acknowledgments',
  'Record an acknowledgment signed by the adult subject or a guardian holding complete_forms (SPK-REG-009)',
  RecordAcknowledgmentBody,
  AcknowledgmentSchema,
);
query(
  '/acknowledgments',
  'List acknowledgments of a participant',
  ListAcknowledgmentsQuery,
  z.array(AcknowledgmentSchema),
);
command(
  'post',
  '/acknowledgments/{id}/withdraw',
  'Withdraw an acknowledgment',
  WithdrawAcknowledgmentBody,
  AcknowledgmentSchema,
  200,
);

command(
  'post',
  '/offerings',
  'Create a draft offering (SPK-CAT-001)',
  CreateOfferingBody,
  OfferingSchema,
);
query(
  '/offerings',
  'Discover offerings: published offerings with child-safe fields only; with view=staff, holders of catalog.manage_offerings or catalog.manage_price_rules get every state with staff details in their facilities (SPK-CAT-001, SPK-SCHED-008)',
  ListPublicOfferingsQuery,
  pageSchema(OfferingListItemSchema),
  { public: true },
);
query(
  '/offerings/{id}/publication-check',
  'Check whether an offering could be published and list what is missing, without publishing or recording anything (SPK-CAT-004)',
  null,
  PublicationCheckSchema,
);
query(
  '/offerings/{id}',
  'Read an offering (public view when published; staff details for staff readers)',
  null,
  OfferingSchema,
  { public: true },
);
command(
  'patch',
  '/offerings/{id}',
  'Update a draft or published offering',
  UpdateOfferingBody,
  OfferingSchema,
  200,
);
command(
  'post',
  '/offerings/{id}/publish',
  'Publish an offering after validating its required configuration (SPK-CAT-004)',
  OfferingTransitionBody,
  OfferingSchema,
  200,
);
command(
  'post',
  '/offerings/{id}/registration/open',
  'Open registration',
  OfferingTransitionBody,
  OfferingSchema,
  200,
);
command(
  'post',
  '/offerings/{id}/registration/pause',
  'Pause registration (existing participation is preserved)',
  OfferingTransitionBody,
  OfferingSchema,
  200,
);
command(
  'post',
  '/offerings/{id}/registration/resume',
  'Resume registration',
  OfferingTransitionBody,
  OfferingSchema,
  200,
);
command(
  'post',
  '/offerings/{id}/close',
  'Close an offering',
  OfferingTransitionBody,
  OfferingSchema,
  200,
);
command(
  'post',
  '/offerings/{id}/archive',
  'Archive a draft or closed offering',
  OfferingTransitionBody,
  OfferingSchema,
  200,
);
command(
  'post',
  '/offerings/{id}/copy',
  'Copy an offering into a new draft without payments, attendance, enrollments, results or permissions (SPK-CAT-003)',
  CopyOfferingBody,
  OfferingSchema,
);

command(
  'post',
  '/offerings/{id}/sessions',
  'Add a session to an offering',
  CreateOfferingSessionBody,
  OfferingSessionSchema,
);
command(
  'post',
  '/offerings/{id}/sessions/batch',
  'Add several sessions of an offering at once, optionally booking the same space for each (SPK-CAT-002, SPK-SCHED-001): all or nothing, every conflict named',
  CreateOfferingSessionsBody,
  z.array(OfferingSessionSchema),
);
query(
  '/offerings/{id}/sessions',
  'List the sessions of an offering; readers who are not catalog staff get the child-safe view (no cancel reason, scheduling event id or capacity staffing internals, §4.14)',
  null,
  z.array(OfferingSessionSchema),
  {
    public: true,
  },
);
query(
  '/sessions',
  'List the sessions at a facility overlapping a window of at most 31 days, with the facility time zone (staff; SPK-SCHED-008)',
  ListFacilitySessionsQuery,
  pageSchema(FacilitySessionSchema),
);
command(
  'patch',
  '/sessions/{id}',
  'Change the name, time or space of a session that has not started (SPK-CAT-002, SPK-AT-009): its booked space moves with it and the families are told of a new time',
  UpdateOfferingSessionBody,
  OfferingSessionSchema,
  200,
);
command(
  'post',
  '/sessions/{id}/cancel',
  'Cancel a session',
  CancelOfferingSessionBody,
  OfferingSessionSchema,
  200,
);

command(
  'post',
  '/offerings/{id}/price-rules',
  'Create a new price rule version (SPK-PAY-001; an effective rule is never edited)',
  CreatePriceRuleBody,
  PriceRuleSchema,
);
query(
  '/offerings/{id}/price-rules',
  'List the price rule versions of an offering',
  null,
  z.array(PriceRuleSchema),
);

command(
  'post',
  '/offerings/{id}/addons',
  'Create an add-on of an offering (SPK-PAY-014, proposed amendment PA-03; capability price_tiers_addons)',
  CreateOfferingAddonBody,
  OfferingAddonSchema,
);
query(
  '/offerings/{id}/addons',
  'List the add-ons of an offering, retired ones included (staff)',
  null,
  z.array(OfferingAddonSchema),
);
command(
  'post',
  '/offering-addons/{id}/retire',
  'Retire an add-on: it can no longer be selected; purchases keep it',
  RetireOfferingExtraBody,
  OfferingAddonSchema,
  200,
);
command(
  'post',
  '/offerings/{id}/uniforms',
  'Set the uniform an offering requires or offers (SPK-REG-012, proposed amendment PA-07; capability uniforms)',
  CreateOfferingUniformBody,
  OfferingUniformSchema,
);
query(
  '/offerings/{id}/uniforms',
  'List the uniforms of an offering, retired ones included (staff)',
  null,
  z.array(OfferingUniformSchema),
);
command(
  'post',
  '/offering-uniforms/{id}/retire',
  'Retire a uniform: it can no longer be chosen; orders keep it',
  RetireOfferingExtraBody,
  OfferingUniformSchema,
  200,
);
query(
  '/offerings/{id}/purchase-options',
  'The price tiers, add-ons and uniform a customer chooses from when registering (empty while the capability of each is off)',
  null,
  OfferingPurchaseOptionsSchema,
);

command(
  'post',
  '/discounts',
  'Create a discount definition (SPK-PAY-003)',
  CreateDiscountBody,
  DiscountDefinitionSchema,
);
query(
  '/discounts',
  'List discount definitions',
  ListDiscountsQuery,
  pageSchema(DiscountDefinitionSchema),
);
query('/discounts/{id}', 'Read a discount definition', null, DiscountDefinitionSchema);
command(
  'patch',
  '/discounts/{id}',
  'Update a discount definition',
  UpdateDiscountBody,
  DiscountDefinitionSchema,
  200,
);
command(
  'post',
  '/discounts/{id}/retire',
  'Retire a discount definition',
  RetireDiscountBody,
  DiscountDefinitionSchema,
  200,
);
openApiRegistry.registerPath({
  method: 'post',
  path: '/discounts/evaluate',
  summary: 'Explain the discounts that apply to a basket (pure evaluation, no redemption)',
  tags: [TAG],
  request: { body: { content: { 'application/json': { schema: EvaluateDiscountsBody } } } },
  responses: {
    200: ok('Explainable discount lines', DiscountEvaluationSchema),
    400: err('Validation failed'),
    403: err('Access denied'),
    404: err('An offering in the basket is unknown, hidden or not published (NOT_FOUND)'),
    429: err('Too many promo codes tried by this login (RATE_LIMITED)'),
  },
});
