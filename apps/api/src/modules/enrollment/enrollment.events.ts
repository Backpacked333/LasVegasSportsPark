import {
  ApplicationStatusSchema,
  defineEvent,
  EnrollmentStatusSchema,
  FinancialConsequenceSchema,
  RegistrationIntentSchema,
  z,
} from '@sportspark/contracts';

/**
 * Enrollment domain events (§4.12). Payloads carry identifiers and configuration only, never
 * participant names, dates of birth or payer details (§4.14). Finance, communications, entry,
 * reporting and this module's own handlers subscribe.
 */
const Ref = { organizationId: z.uuid() };

export const EnrollmentEvents = {
  applicationSubmitted: defineEvent(
    'enrollment.application_submitted',
    z.object({
      ...Ref,
      applicationId: z.uuid(),
      offeringId: z.uuid(),
      participantPersonId: z.uuid(),
      intent: RegistrationIntentSchema,
      status: ApplicationStatusSchema,
      eligible: z.boolean(),
      requiresApproval: z.boolean(),
    }),
  ),
  eligibilityOverridden: defineEvent(
    'enrollment.eligibility_overridden',
    z.object({ ...Ref, applicationId: z.uuid(), offeringId: z.uuid(), reason: z.string() }),
  ),
  applicationDecided: defineEvent(
    'enrollment.application_decided',
    z.object({
      ...Ref,
      applicationId: z.uuid(),
      offeringId: z.uuid(),
      participantPersonId: z.uuid(),
      status: ApplicationStatusSchema,
    }),
  ),
  applicationWithdrawn: defineEvent(
    'enrollment.application_withdrawn',
    z.object({ ...Ref, applicationId: z.uuid(), offeringId: z.uuid() }),
  ),
  basketHeld: defineEvent(
    'enrollment.basket_held',
    z.object({
      ...Ref,
      basketId: z.uuid(),
      holdIds: z.array(z.uuid()),
      enrollmentIds: z.array(z.uuid()),
      expiresAt: z.string(),
      approvalPending: z.boolean(),
    }),
  ),
  basketReleased: defineEvent(
    'enrollment.basket_released',
    z.object({ ...Ref, basketId: z.uuid(), reason: z.string() }),
  ),
  /**
   * SPK-REG-006, SPK-PAY-012, SPK-COMMS-002: a held basket was reserved to be paid at the front
   * desk by `payBy`; the code is what the family says there. Communications tells the payer.
   */
  deskReserved: defineEvent(
    'enrollment.desk_reserved',
    z.object({
      ...Ref,
      reservationId: z.uuid(),
      basketId: z.uuid(),
      facilityId: z.uuid(),
      code: z.string(),
      payBy: z.string(),
      ownerPersonId: z.uuid(),
      payerPersonId: z.uuid().nullable(),
      offeringIds: z.array(z.uuid()),
    }),
  ),
  /** Timer (SPK-REG-006): the moment to remind the family of a reservation, once. */
  deskReminderDue: defineEvent(
    'enrollment.desk_reminder_due',
    z.object({ ...Ref, reservationId: z.uuid(), basketId: z.uuid(), payBy: z.string() }),
  ),
  /**
   * SPK-REG-006, SPK-COMMS-002: the deadline of a reservation comes near and it is not paid.
   * Written once per reservation and only while it waits, so nobody is reminded after paying.
   */
  deskPaymentDueSoon: defineEvent(
    'enrollment.desk_payment_due_soon',
    z.object({
      ...Ref,
      reservationId: z.uuid(),
      basketId: z.uuid(),
      facilityId: z.uuid(),
      code: z.string(),
      payBy: z.string(),
      ownerPersonId: z.uuid(),
      payerPersonId: z.uuid().nullable(),
      offeringIds: z.array(z.uuid()),
    }),
  ),
  /** The reservation ended without payment: past its deadline, or released by a person. */
  deskReservationEnded: defineEvent(
    'enrollment.desk_reservation_ended',
    z.object({
      ...Ref,
      reservationId: z.uuid(),
      basketId: z.uuid(),
      facilityId: z.uuid(),
      payBy: z.string(),
      ownerPersonId: z.uuid(),
      payerPersonId: z.uuid().nullable(),
      offeringIds: z.array(z.uuid()),
      outcome: z.enum(['released', 'expired']),
      closedBy: z.enum(['customer', 'staff', 'system']),
    }),
  ),
  basketFulfilled: defineEvent(
    'enrollment.basket_fulfilled',
    z.object({
      ...Ref,
      basketId: z.uuid(),
      enrollmentIds: z.array(z.uuid()),
      partial: z.boolean(),
    }),
  ),
  /** Timer: enqueued with availableAt = expiresAt; handled by `enrollment.expire_hold` (SPK-REG-006). */
  holdExpiryDue: defineEvent(
    'enrollment.hold_expiry_due',
    z.object({ ...Ref, holdId: z.uuid(), poolId: z.uuid(), expiresAt: z.string() }),
  ),
  holdExpired: defineEvent(
    'enrollment.hold_expired',
    z.object({ ...Ref, holdId: z.uuid(), poolId: z.uuid(), quantity: z.number().int() }),
  ),
  holdCommitted: defineEvent(
    'enrollment.hold_committed',
    z.object({ ...Ref, holdId: z.uuid(), poolId: z.uuid(), quantity: z.number().int() }),
  ),
  holdReleased: defineEvent(
    'enrollment.hold_released',
    z.object({
      ...Ref,
      holdId: z.uuid(),
      poolId: z.uuid(),
      quantity: z.number().int(),
      reason: z.string(),
    }),
  ),
  /** Capacity came back to a pool; handled by `enrollment.offer_waitlist` (SPK-REG-008). */
  capacityReleased: defineEvent(
    'enrollment.capacity_released',
    z.object({ ...Ref, poolId: z.uuid(), quantity: z.number().int(), cause: z.string() }),
  ),
  capacityPoolChanged: defineEvent(
    'enrollment.capacity_pool_changed',
    z.object({
      ...Ref,
      poolId: z.uuid(),
      offeringId: z.uuid().nullable(),
      constraintKind: z.string(),
      capacityBefore: z.number().int(),
      capacityAfter: z.number().int(),
      reason: z.string().nullable(),
    }),
  ),
  enrollmentCreated: defineEvent(
    'enrollment.enrollment_created',
    z.object({
      ...Ref,
      enrollmentId: z.uuid(),
      offeringId: z.uuid(),
      participantPersonId: z.uuid(),
      intent: RegistrationIntentSchema,
      basketId: z.uuid().nullable(),
      status: EnrollmentStatusSchema,
    }),
  ),
  enrollmentConfirmed: defineEvent(
    'enrollment.enrollment_confirmed',
    z.object({
      ...Ref,
      enrollmentId: z.uuid(),
      offeringId: z.uuid(),
      participantPersonId: z.uuid(),
      orderRef: z.string().nullable(),
    }),
  ),
  enrollmentCanceled: defineEvent(
    'enrollment.enrollment_canceled',
    z.object({
      ...Ref,
      enrollmentId: z.uuid(),
      offeringId: z.uuid(),
      participantPersonId: z.uuid(),
      reason: z.string(),
      previousStatus: EnrollmentStatusSchema,
    }),
  ),
  enrollmentCompleted: defineEvent(
    'enrollment.enrollment_completed',
    z.object({
      ...Ref,
      enrollmentId: z.uuid(),
      offeringId: z.uuid(),
      participantPersonId: z.uuid(),
    }),
  ),
  enrollmentTransferred: defineEvent(
    'enrollment.enrollment_transferred',
    z.object({
      ...Ref,
      fromEnrollmentId: z.uuid(),
      toEnrollmentId: z.uuid(),
      fromOfferingId: z.uuid(),
      toOfferingId: z.uuid(),
      participantPersonId: z.uuid(),
      /** SPK-REG-010: the full refund, credit or charge accepted with the transfer (DEC-009). */
      financialConsequence: FinancialConsequenceSchema,
    }),
  ),
  waitlistJoined: defineEvent(
    'enrollment.waitlist_joined',
    z.object({
      ...Ref,
      waitlistEntryId: z.uuid(),
      offeringId: z.uuid(),
      poolId: z.uuid(),
      participantPersonId: z.uuid(),
    }),
  ),
  waitlistLeft: defineEvent(
    'enrollment.waitlist_left',
    z.object({ ...Ref, waitlistEntryId: z.uuid(), poolId: z.uuid(), status: z.string() }),
  ),
  waitlistOfferMade: defineEvent(
    'enrollment.waitlist_offer_made',
    z.object({
      ...Ref,
      offerId: z.uuid(),
      waitlistEntryId: z.uuid(),
      poolId: z.uuid(),
      holdId: z.uuid(),
      participantPersonId: z.uuid(),
      expiresAt: z.string(),
    }),
  ),
  waitlistOfferResolved: defineEvent(
    'enrollment.waitlist_offer_resolved',
    z.object({
      ...Ref,
      offerId: z.uuid(),
      waitlistEntryId: z.uuid(),
      status: z.enum(['accepted', 'expired', 'declined']),
      basketId: z.uuid().nullable(),
    }),
  ),
  /** PA-19 (SPK-REG-013): staff gave an offer in flight more time; the family is told. */
  waitlistOfferExtended: defineEvent(
    'enrollment.waitlist_offer_extended',
    z.object({
      ...Ref,
      offerId: z.uuid(),
      waitlistEntryId: z.uuid(),
      participantPersonId: z.uuid(),
      hours: z.number().int(),
      previousExpiresAt: z.string(),
      expiresAt: z.string(),
    }),
  ),
  /** PA-19 (SPK-REG-013): the organization turned offering the next family by itself on or off. */
  waitlistSettingsChanged: defineEvent(
    'enrollment.waitlist_settings_changed',
    z.object({ ...Ref, autoOfferNext: z.boolean() }),
  ),
  placementRequested: defineEvent(
    'enrollment.placement_requested',
    z.object({
      ...Ref,
      placementRequestId: z.uuid(),
      seasonId: z.uuid(),
      participantPersonId: z.uuid(),
    }),
  ),
  placementProposed: defineEvent(
    'enrollment.placement_proposed',
    z.object({ ...Ref, placementRequestId: z.uuid(), teamEntryId: z.uuid() }),
  ),
  placementAssigned: defineEvent(
    'enrollment.placement_assigned',
    z.object({
      ...Ref,
      placementRequestId: z.uuid(),
      teamEntryId: z.uuid(),
      participantPersonId: z.uuid(),
      rosterMembershipRef: z.uuid().nullable(),
    }),
  ),
  placementReleased: defineEvent(
    'enrollment.placement_released',
    z.object({ ...Ref, placementRequestId: z.uuid(), reason: z.string() }),
  ),
  sessionBooked: defineEvent(
    'enrollment.session_booked',
    z.object({
      ...Ref,
      bookingId: z.uuid(),
      offeringId: z.uuid(),
      sessionId: z.uuid(),
      participantPersonId: z.uuid(),
      kind: z.string(),
      status: z.string(),
    }),
  ),
  sessionBookingChanged: defineEvent(
    'enrollment.session_booking_changed',
    z.object({
      ...Ref,
      bookingId: z.uuid(),
      sessionId: z.uuid(),
      participantPersonId: z.uuid(),
      status: z.string(),
      reason: z.string().nullable(),
      /**
       * SPK-COMMS-005: the scheduling event the session had, when the booking ended because the
       * facility canceled the session. Absent otherwise, and from an event recorded before.
       */
      endedEventId: z.uuid().optional(),
    }),
  ),
  makeupIssued: defineEvent(
    'enrollment.makeup_issued',
    z.object({
      ...Ref,
      makeupEntitlementId: z.uuid(),
      participantPersonId: z.uuid(),
      redemptionLimit: z.number().int(),
      expiresAt: z.string(),
    }),
  ),
  makeupRedeemed: defineEvent(
    'enrollment.makeup_redeemed',
    z.object({
      ...Ref,
      makeupEntitlementId: z.uuid(),
      bookingId: z.uuid(),
      redeemedCount: z.number().int(),
      redemptionLimit: z.number().int(),
    }),
  ),
  /** Timer: enqueued with availableAt = expiresAt; handled by `enrollment.expire_makeup`. */
  makeupExpiryDue: defineEvent(
    'enrollment.makeup_expiry_due',
    z.object({ ...Ref, makeupEntitlementId: z.uuid(), expiresAt: z.string() }),
  ),
  makeupChanged: defineEvent(
    'enrollment.makeup_changed',
    z.object({
      ...Ref,
      makeupEntitlementId: z.uuid(),
      status: z.string(),
      reason: z.string().nullable(),
    }),
  ),
  trialRecorded: defineEvent(
    'enrollment.trial_recorded',
    z.object({
      ...Ref,
      trialParticipationId: z.uuid(),
      offeringId: z.uuid(),
      participantPersonId: z.uuid(),
    }),
  ),
  trialChanged: defineEvent(
    'enrollment.trial_changed',
    z.object({
      ...Ref,
      trialParticipationId: z.uuid(),
      status: z.string(),
      convertedEnrollmentId: z.uuid().nullable(),
      convertedBasketId: z.uuid().nullable(),
    }),
  ),
  /** SPK-REG-012 (PA-07): a uniform order was placed, paid, handed over, corrected or canceled. */
  uniformOrderChanged: defineEvent(
    'enrollment.uniform_order_changed',
    z.object({
      ...Ref,
      uniformOrderId: z.uuid(),
      enrollmentId: z.uuid(),
      status: z.enum(['ordered', 'paid', 'handed_over', 'canceled']),
    }),
  ),
};

/**
 * Package G enrollment facts (ENR-10, IF-36), declared by stage 3 and emitted by ENR-11 to ENR-14.
 * Payloads carry identifiers and states only (§4.14).
 */
export const BookingKindSchema = z.enum(['rental', 'party']);
export const BookingStatusSchema = z.enum([
  'requested',
  'held',
  'awaiting_staff',
  'confirmed',
  'declined',
  'canceled',
  'expired',
  'completed',
]);
export const BookingOutstandingSchema = z.enum(['approval', 'payment', 'staffing']);

export const EnrollmentPackageGEvents = {
  bookingChanged: defineEvent(
    'enrollment.booking_changed',
    z.object({
      bookingId: z.uuid(),
      kind: BookingKindSchema,
      status: BookingStatusSchema,
      /** What still stands between the booking and confirmed. */
      outstanding: z.array(BookingOutstandingSchema),
      revision: z.number().int().min(1),
    }),
  ),
  packageEntitlementChanged: defineEvent(
    'enrollment.package_entitlement_changed',
    z.object({
      entitlementId: z.uuid(),
      participantPersonId: z.uuid(),
      change: z.enum(['issued', 'redeemed', 'reversed', 'expired', 'revoked']),
      remainingCredits: z.number().int().min(0),
      sessionBookingId: z.uuid().nullable(),
    }),
  ),
  membershipChanged: defineEvent(
    'enrollment.membership_changed',
    z.object({
      enrollmentId: z.uuid(),
      participantPersonId: z.uuid(),
      change: z.enum(['started', 'suspended', 'resumed', 'canceled', 'ended', 'renewed']),
      effectiveAt: z.iso.datetime({ offset: true }),
    }),
  ),
  assessmentPublished: defineEvent(
    'enrollment.assessment_published',
    z.object({ assessmentId: z.uuid(), participantPersonId: z.uuid() }),
  ),
  recommendationShared: defineEvent(
    'enrollment.recommendation_shared',
    z.object({ recommendationId: z.uuid(), participantPersonId: z.uuid() }),
  ),
};

/**
 * Rental-group roster events (SPK-COND-005, proposed amendment PA-09). Identifiers only. No
 * module subscribes: being on a roster grants nothing, so nothing follows from these.
 */
export const EnrollmentRosterEvents = {
  bookingRosterChanged: defineEvent(
    'enrollment.booking_roster_changed',
    z.object({
      bookingId: z.uuid(),
      memberId: z.uuid(),
      personId: z.uuid().nullable(),
      change: z.enum(['invited', 'joined', 'removed']),
      revision: z.number().int().min(1),
    }),
  ),
  bookingRosterInvitationCreated: defineEvent(
    'enrollment.booking_roster_invitation_created',
    z.object({
      invitationId: z.uuid(),
      bookingId: z.uuid(),
      memberId: z.uuid(),
      recipientPersonId: z.uuid().nullable(),
      recipientContactKind: z.enum(['email', 'phone']).nullable(),
      expiresAt: z.string(),
    }),
  ),
};

export const HoldExpiryDue = EnrollmentEvents.holdExpiryDue;
export const CapacityReleased = EnrollmentEvents.capacityReleased;
export const EnrollmentConfirmed = EnrollmentEvents.enrollmentConfirmed;
export const EnrollmentCanceled = EnrollmentEvents.enrollmentCanceled;
export const MakeupExpiryDue = EnrollmentEvents.makeupExpiryDue;
