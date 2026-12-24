import type {
  Basket,
  CapacityPool,
  Enrollment,
  FinancialConsequence,
  Hold,
  Principal,
  SessionBooking,
  WaitlistEntry,
  WaitlistOffer,
  z,
} from '@sportspark/contracts';
import type { Trx } from '../../kernel';
import type { BookingKindSchema, BookingStatusSchema } from './enrollment.events';

/**
 * Ports other modules consume (README "Ports"). Finance's checkout coordinator (§4.11) reads the
 * basket with its price snapshots and policies, commits the holds after authoritative payment
 * evidence, and confirms or fails each enrollment; entry reads enrollments and session bookings
 * for arrival. Reads take the organization explicitly and an optional transaction; writes run in
 * the caller's transaction so money facts and participation commit together.
 */
export const ENROLLMENT_PORT = Symbol('ENROLLMENT_PORT');
export const CAPACITY_PORT = Symbol('CAPACITY_PORT');
export const BASKET_PORT = Symbol('BASKET_PORT');
export const WAITLIST_PORT = Symbol('WAITLIST_PORT');
/** Interface token: finance registers FINANCE_POLICY_IMPL; until then no financial consequence applies. */
export const FINANCE_POLICY_PORT = Symbol('FINANCE_POLICY_PORT');
export const FINANCE_POLICY_IMPL = Symbol('FINANCE_POLICY_IMPL');

export interface ConfirmEnrollmentOptions {
  /** Finance order id recorded on the enrollment. */
  orderRef?: string | null;
  actor: Principal;
  correlationId?: string | null;
  operationId?: string | null;
}

/** One participant's current commitments (SPK-AT-015: entry records only the actual child and session). */
export interface ParticipationSummary {
  participantPersonId: string;
  enrollments: Enrollment[];
  sessionBookings: SessionBooking[];
}

export interface EnrollmentPort {
  /**
   * Active (pending or confirmed) enrollments and session bookings per participant, each person
   * separately so arrival for one child never implies another (entry, SPK-ENTRY, SPK-AT-015).
   * Bookings are limited to the window when one is given. What was registered under a record merged
   * into the person since is theirs (SPK-IAM-007).
   */
  participationsOf(
    organizationId: string,
    participantPersonIds: readonly string[],
    window?: { from: Date; to: Date },
    trx?: Trx,
  ): Promise<ParticipationSummary[]>;
  getEnrollment(
    organizationId: string,
    enrollmentId: string,
    trx?: Trx,
  ): Promise<Enrollment | null>;
  /** Active and historical holds of a basket. */
  holdsForBasket(organizationId: string, basketId: string, trx?: Trx): Promise<Hold[]>;
  /**
   * Converts holds to allocations atomically; fails with CAPACITY_UNAVAILABLE when any hold is not
   * active (expired, released or already committed by someone else). Nothing is written then.
   */
  commitHolds(trx: Trx, organizationId: string, holdIds: readonly string[]): Promise<Hold[]>;
  /**
   * After payment facts (§4.11 step 8): commits the enrollment's active holds, or, when its hold
   * expired, re-acquires the place only if it is still free — a waitlist offer's hold is never
   * displaced (SPK-AT-006) — else CAPACITY_UNAVAILABLE. Replays return the confirmed enrollment.
   */
  confirmEnrollment(
    trx: Trx,
    organizationId: string,
    enrollmentId: string,
    options: ConfirmEnrollmentOptions,
  ): Promise<Enrollment>;
  /**
   * Cancels a pending enrollment and releases its capacity (payment failed or compensation).
   * `operationId` (ENR-06) names the finance operation on the enrollment in the same statement.
   */
  failConfirmation(
    trx: Trx,
    organizationId: string,
    enrollmentId: string,
    reason: string,
    actor: Principal,
    correlationId?: string | null,
    operationId?: string | null,
  ): Promise<Enrollment>;
  confirmSessionBooking(
    trx: Trx,
    organizationId: string,
    bookingId: string,
    options: ConfirmEnrollmentOptions,
  ): Promise<SessionBooking>;
}

export interface AcquireHoldInput {
  pools: ReadonlyArray<{ poolId: string; quantity: number }>;
  ownerKind: 'basket' | 'waitlist_offer' | 'session_booking' | 'placement' | 'staff';
  ownerId: string | null;
  basketId?: string | null;
  actor: Principal;
  expiresAt: Date;
  correlationId?: string | null;
}

export interface CapacityPort {
  poolsForOffering(organizationId: string, offeringId: string, trx?: Trx): Promise<CapacityPool[]>;
  getPool(organizationId: string, poolId: string, trx?: Trx): Promise<CapacityPool | null>;
  /** Holds on every pool in id order inside the caller's transaction; CAPACITY_UNAVAILABLE releases nothing. */
  acquireHolds(trx: Trx, organizationId: string, input: AcquireHoldInput): Promise<Hold[]>;
  releaseHold(
    trx: Trx,
    organizationId: string,
    holdId: string,
    reason: string,
    actor: Principal,
  ): Promise<Hold>;
}

export interface BasketPort {
  getBasket(organizationId: string, basketId: string, trx?: Trx): Promise<Basket | null>;
  /**
   * Finance started a checkout: the basket keeps its pending enrollments until finance resolves
   * them. `operationId` (ENR-06, §4.11 step 4, SPK-UX-001) is recorded as the basket's and every
   * pending enrollment's last operation, so a pending registration names its checkout. Optional:
   * a caller that does not pass it keeps the earlier behaviour.
   */
  startCheckout(
    trx: Trx,
    organizationId: string,
    basketId: string,
    orderRef: string,
    actor: Principal,
    operationId?: string | null,
  ): Promise<Basket>;
  /** SPK-REG-007: throws RESOURCE_CONFLICT (details.code APPROVAL_PENDING) while a line awaits review. */
  assertPaymentPermitted(trx: Trx, organizationId: string, basketId: string): Promise<Basket>;
  /** `operationId` (ENR-06): recorded on the basket and on each enrollment it cancels. */
  finishCheckout(
    trx: Trx,
    organizationId: string,
    basketId: string,
    outcome: 'fulfilled' | 'partially_fulfilled' | 'abandoned',
    actor: Principal,
    operationId?: string | null,
  ): Promise<Basket>;
}

export interface WaitlistPort {
  getOffer(organizationId: string, offerId: string, trx?: Trx): Promise<WaitlistOffer | null>;
  entriesForPool(organizationId: string, poolId: string, trx?: Trx): Promise<WaitlistEntry[]>;
  /** Generates offers for the pool's free places by priority (idempotent; safe under replay). */
  offerFromPool(
    trx: Trx,
    organizationId: string,
    poolId: string,
    correlationId: string | null,
  ): Promise<WaitlistOffer[]>;
}

export interface TransferConsequenceInput {
  enrollmentId: string;
  participantPersonId: string;
  fromOfferingId: string;
  toOfferingId: string;
  fromPrice: { amountMinor: number; currency: string } | null;
  toPrice: { amountMinor: number; currency: string } | null;
  at: Date;
}

export interface CancellationConsequenceInput {
  enrollmentId: string;
  participantPersonId: string;
  offeringId: string;
  cancellationPolicyVersionId: string | null;
  price: { amountMinor: number; currency: string } | null;
  at: Date;
}

/**
 * Finance decides what a transfer or cancellation means in money (refund, credit, charge) under
 * the approved policies (DEC-009). Enrollment records the answer as a fact on the record.
 */
export interface FinancePolicyPort {
  transferConsequence(
    organizationId: string,
    input: TransferConsequenceInput,
    trx?: Trx,
  ): Promise<FinancialConsequence>;
  cancellationConsequence(
    organizationId: string,
    input: CancellationConsequenceInput,
    trx?: Trx,
  ): Promise<FinancialConsequence>;
}

/** Default until finance registers FINANCE_POLICY_IMPL: no financial consequence is asserted. */
export const noFinancialConsequence: FinancePolicyPort = {
  transferConsequence: async (_organizationId, input) => ({
    kind: 'none',
    amountMinor: null,
    currency: null,
    explanation:
      input.fromPrice && input.toPrice && input.fromPrice.amountMinor !== input.toPrice.amountMinor
        ? 'No finance policy is registered: the price difference is recorded for finance review.'
        : 'No finance policy is registered: no refund, credit or charge applies.',
    policyVersionId: null,
  }),
  cancellationConsequence: async () => ({
    kind: 'none',
    amountMinor: null,
    currency: null,
    explanation: 'No finance policy is registered: no refund or credit applies.',
    policyVersionId: null,
  }),
};

/**
 * Whether a participant holds a membership entitlement at an instant, for pricing (SPK-PAY-015,
 * proposed amendment PA-04; SPK-COND-001: a membership grants only what its entitlement states).
 * `reason` says why: `active_membership` (a confirmed membership granting the entitlement covers
 * the instant), `membership_suspended` (one does, under an active suspension) or
 * `no_active_membership`.
 */
export interface MembershipPricingStanding {
  holds: boolean;
  reason: 'active_membership' | 'no_active_membership' | 'membership_suspended';
  /** The membership (an enrollment) that qualified; null when none did. */
  membershipEnrollmentId: string | null;
}

/**
 * Finance prices a line through this port and never reads enrollment's tables (§4.2). The
 * participant is resolved through identity's merge history first (SPK-IAM-007), so a membership
 * bought under a record since merged into the participant still counts. The read is
 * organization-scoped and takes an optional transaction; unknown ids hold nothing.
 */
export interface MembershipPricingPort {
  memberStanding(
    organizationId: string,
    participantPersonId: string,
    entitlementDefinitionId: string,
    at: Date,
    trx?: Trx,
  ): Promise<MembershipPricingStanding>;
}
export const MEMBERSHIP_PRICING_PORT = Symbol('MEMBERSHIP_PRICING_PORT');

/** A participant a session expects (SPK-ENTRY-001), with the add-ons bought for that day (SPK-PAY-014). */
export interface ExpectedAtSession {
  participantPersonId: string;
  /** What brings them: the offering's registration, or a booking of this one session. */
  via: 'enrollment' | 'booking';
  /** The registration, when `via` is `enrollment`. */
  enrollmentId: string | null;
  /** The session booking (makeup, trial, pickup, package or membership), when `via` is `booking`. */
  bookingId: string | null;
  addons: Array<{ addonId: string; code: string; name: string }>;
}

/**
 * Who a session of an offering expects (SPK-ENTRY-001, SPK-PAY-014, proposed amendment PA-03), for
 * the entry module's attendance read: the participants of confirmed registrations whose day
 * selection includes the session (a registration without a selection attends every session), and
 * those with a confirmed booking of this session, once per person. Add-ons for the day are named
 * only while the organization has `price_tiers_addons` on. Organization-scoped; unknown ids answer
 * []. The caller decides who may read the answer.
 */
export interface SessionRosterPort {
  expectedAtSession(
    organizationId: string,
    offeringId: string,
    sessionId: string,
    trx?: Trx,
  ): Promise<ExpectedAtSession[]>;
  /** People with a confirmed booking of the one session (pickup, trial, makeup), in id order. */
  bookedAtSession(organizationId: string, sessionId: string, trx?: Trx): Promise<string[]>;
}
export const SESSION_ROSTER_PORT = Symbol('SESSION_ROSTER_PORT');

/** One booking in a period (ENR-10, IF-36), for reporting. */
export interface BookingOfPeriod {
  bookingId: string;
  kind: z.infer<typeof BookingKindSchema>;
  bookerPersonId: string;
  status: z.infer<typeof BookingStatusSchema>;
  /** ISO instant of the first occurrence. */
  firstStart: string;
  offeringId: string;
}

/**
 * Bookings (rentals and parties) whose first occurrence lies in [from, to) (ENR-10, IF-36).
 * Enrollment registers BOOKING_QUERY_IMPL (ENR-13); until then there are no bookings ([]).
 */
export interface BookingQueryPort {
  bookingsOfPeriod(
    organizationId: string,
    query: {
      facilityId?: string;
      from: string;
      to: string;
      kinds?: ReadonlyArray<BookingOfPeriod['kind']>;
    },
    trx?: Trx,
  ): Promise<BookingOfPeriod[]>;
}
export const BOOKING_QUERY_PORT = Symbol('BOOKING_QUERY_PORT');
export const BOOKING_QUERY_IMPL = Symbol('BOOKING_QUERY_IMPL');

/** The declared default: no bookings. */
export const noBookings: BookingQueryPort = {
  bookingsOfPeriod: async () => [],
};
