import {
  CapacityUnitSchema,
  defineEvent,
  FamilyReason,
  Instant,
  OfferingKindSchema,
  PolicyKindSchema,
  PublicationStateSchema,
  z,
} from '@sportspark/contracts';

/**
 * Catalog domain events (§4.12). Payloads carry identifiers and configuration only — never
 * participant names or dates of birth (§4.14). Enrollment, finance and communications subscribe.
 */
const OfferingRef = {
  offeringId: z.uuid(),
  programId: z.uuid(),
  facilityId: z.uuid(),
  kind: OfferingKindSchema,
};

export const CatalogEvents = {
  programCreated: defineEvent(
    'catalog.program_created',
    z.object({ programId: z.uuid(), activityType: z.string(), status: z.string() }),
  ),
  programUpdated: defineEvent(
    'catalog.program_updated',
    z.object({ programId: z.uuid(), revision: z.number().int(), status: z.string() }),
  ),
  offeringCreated: defineEvent('catalog.offering_created', z.object({ ...OfferingRef })),
  offeringUpdated: defineEvent(
    'catalog.offering_updated',
    z.object({
      ...OfferingRef,
      revision: z.number().int(),
      publicationState: PublicationStateSchema,
      /** SPK-YOUTH-002: capacity changes carry the staffing requirement before and after. */
      capacityChange: z
        .object({
          before: z.array(CapacityUnitSchema),
          after: z.array(CapacityUnitSchema),
          requiredStaffBefore: z.number().int(),
          requiredStaffAfter: z.number().int(),
          reason: z.string().nullable(),
        })
        .nullable(),
    }),
  ),
  offeringPublished: defineEvent(
    'catalog.offering_published',
    z.object({
      ...OfferingRef,
      revision: z.number().int(),
      registrationOpensAt: z.string(),
      registrationClosesAt: z.string(),
    }),
  ),
  /** Registration opening is distinct from publication (SPK-CAT-004). */
  registrationOpened: defineEvent(
    'catalog.registration_opened',
    z.object({ ...OfferingRef, revision: z.number().int(), resumed: z.boolean() }),
  ),
  /** Pausing preserves existing participation; enrollment stops accepting new intents only. */
  registrationPaused: defineEvent(
    'catalog.registration_paused',
    z.object({ ...OfferingRef, revision: z.number().int(), reason: z.string().nullable() }),
  ),
  offeringClosed: defineEvent(
    'catalog.offering_closed',
    z.object({ ...OfferingRef, revision: z.number().int(), reason: z.string().nullable() }),
  ),
  offeringArchived: defineEvent(
    'catalog.offering_archived',
    z.object({ ...OfferingRef, revision: z.number().int() }),
  ),
  offeringCopied: defineEvent(
    'catalog.offering_copied',
    z.object({
      ...OfferingRef,
      sourceOfferingId: z.uuid(),
      copiedSessionIds: z.array(z.uuid()),
    }),
  ),
  sessionCreated: defineEvent(
    'catalog.session_created',
    z.object({
      sessionId: z.uuid(),
      offeringId: z.uuid(),
      sequence: z.number().int(),
      scheduledStart: z.string(),
      scheduledEnd: z.string(),
      schedulingEventId: z.uuid().nullable(),
      /** SPK-YOUTH-002: a session capacity override is published, never silent. */
      capacityOverride: z.array(CapacityUnitSchema).nullable().optional(),
    }),
  ),
  sessionCanceled: defineEvent(
    'catalog.session_canceled',
    z.object({
      sessionId: z.uuid(),
      offeringId: z.uuid(),
      sequence: z.number().int(),
      schedulingEventId: z.uuid().nullable(),
      reason: z.string(),
      /** When the session would have been; a canceled session keeps its times. */
      scheduledStart: Instant.optional(),
      scheduledEnd: Instant.optional(),
      /**
       * SPK-COMMS-002, SPK-AT-009: whether the session's scheduling event was canceled with it
       * after being published, so the notice about that event reaches the session's families. False
       * for a session with no event of its own, one whose event stays (other sessions share it, or
       * a game or booking owns it) and one whose event was never published. Absent from an event
       * recorded before the field existed.
       */
      announcedByEvent: z.boolean().optional(),
      /** What families may read about why (§4.14); `reason` is staff's own and stays with staff. */
      familyReason: FamilyReason.optional(),
    }),
  ),
  /**
   * R2-JOURNEYS-03 (SPK-AT-009 consistent publication, SPK-COMMS-005, SPK-YOUTH-007): the
   * published times of the scheduling event behind the session changed (moved, resized, or a draft
   * published at times that changed while it was a draft) and the session now carries them. Deliveries are not ordered per session, so a consumer copies the session's
   * CURRENT times (`SessionsService.sessionNow` through its own transaction) or
   * compares `revision`, never applying an older delivery over a newer one (§4.12, §4.6).
   */
  sessionRetimed: defineEvent(
    'catalog.session_retimed',
    z.object({
      sessionId: z.uuid(),
      offeringId: z.uuid(),
      sequence: z.number().int(),
      /** Null when the session holds no space: staff changed its time in the catalog. */
      schedulingEventId: z.uuid().nullable(),
      /**
       * True when the same change booked the session's first space. The calendar then announces a
       * new activity, never the old time, so enrollment tells the families (SPK-COMMS-005).
       */
      spaceBooked: z.boolean().optional(),
      previousStart: z.string(),
      previousEnd: z.string(),
      scheduledStart: z.string(),
      scheduledEnd: z.string(),
      /** The session's revision after this change. */
      revision: z.number().int().positive(),
      reason: z.string().nullable(),
    }),
  ),
  policyVersionCreated: defineEvent(
    'catalog.policy_version_created',
    z.object({
      policyVersionId: z.uuid(),
      kind: PolicyKindSchema,
      key: z.string(),
      version: z.number().int(),
    }),
  ),
  policyVersionApproved: defineEvent(
    'catalog.policy_version_approved',
    z.object({
      policyVersionId: z.uuid(),
      approvalId: z.uuid(),
      kind: PolicyKindSchema,
      key: z.string(),
      version: z.number().int(),
      effectiveFrom: z.string(),
      effectiveTo: z.string().nullable(),
    }),
  ),
  policyVersionRetired: defineEvent(
    'catalog.policy_version_retired',
    z.object({
      policyVersionId: z.uuid(),
      kind: PolicyKindSchema,
      key: z.string(),
      version: z.number().int(),
      reason: z.string(),
    }),
  ),
  acknowledgmentRecorded: defineEvent(
    'catalog.acknowledgment_recorded',
    z.object({
      acknowledgmentId: z.uuid(),
      subjectPersonId: z.uuid(),
      policyVersionId: z.uuid(),
      signedByPersonId: z.uuid(),
      basis: z.enum(['self', 'guardian']),
      assistedByStaff: z.boolean(),
    }),
  ),
  acknowledgmentWithdrawn: defineEvent(
    'catalog.acknowledgment_withdrawn',
    z.object({
      acknowledgmentId: z.uuid(),
      subjectPersonId: z.uuid(),
      policyVersionId: z.uuid(),
      reason: z.string(),
    }),
  ),
  /** SPK-REG-011 (proposed): a staff override of a blocking waiver rule; identifiers only. */
  waiverOverrideRecorded: defineEvent(
    'catalog.waiver_override_recorded',
    z.object({
      waiverOverrideId: z.uuid(),
      personId: z.uuid(),
      policyKey: z.string(),
      activityType: z.enum(['offering', 'offering_session', 'scheduling_event', 'booking']),
      activityId: z.uuid(),
    }),
  ),
  /** SPK-REG-011 (proposed): the waiver families an offering requires were replaced. */
  offeringRequiredWaiversChanged: defineEvent(
    'catalog.offering_required_waivers_changed',
    z.object({ offeringId: z.uuid(), policyKeys: z.array(z.string()) }),
  ),
  priceRuleCreated: defineEvent(
    'catalog.price_rule_created',
    z.object({
      priceRuleId: z.uuid(),
      offeringId: z.uuid(),
      version: z.number().int(),
      effectiveFrom: z.string(),
      effectiveTo: z.string().nullable(),
      basePriceMinor: z.number().int(),
      currency: z.string(),
      supersededPriceRuleId: z.uuid().nullable(),
    }),
  ),
  /** SPK-PAY-014 (PA-03): an add-on of an offering was created or retired. */
  offeringAddonChanged: defineEvent(
    'catalog.offering_addon_changed',
    z.object({
      addonId: z.uuid(),
      offeringId: z.uuid(),
      status: z.enum(['active', 'retired']),
    }),
  ),
  /** SPK-REG-012 (PA-07): the uniform of an offering was set or retired. */
  offeringUniformChanged: defineEvent(
    'catalog.offering_uniform_changed',
    z.object({
      offeringUniformId: z.uuid(),
      offeringId: z.uuid(),
      status: z.enum(['active', 'retired']),
    }),
  ),
  discountCreated: defineEvent(
    'catalog.discount_created',
    z.object({ discountDefinitionId: z.uuid(), code: z.string().nullable(), status: z.string() }),
  ),
  discountUpdated: defineEvent(
    'catalog.discount_updated',
    z.object({ discountDefinitionId: z.uuid(), revision: z.number().int(), status: z.string() }),
  ),
  discountRetired: defineEvent(
    'catalog.discount_retired',
    z.object({ discountDefinitionId: z.uuid(), reason: z.string() }),
  ),
  discountRedeemed: defineEvent(
    'catalog.discount_redeemed',
    z.object({
      discountDefinitionId: z.uuid(),
      referenceType: z.string(),
      referenceId: z.uuid(),
      redeemedCount: z.number().int(),
      redemptionLimit: z.number().int().nullable(),
    }),
  ),
  discountReleased: defineEvent(
    'catalog.discount_released',
    z.object({
      discountDefinitionId: z.uuid(),
      referenceType: z.string(),
      referenceId: z.uuid(),
      redeemedCount: z.number().int(),
    }),
  ),
} as const;
