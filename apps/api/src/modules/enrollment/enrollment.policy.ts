import type {
  CapabilityId,
  OfferingKind,
  PolicyVersion,
  RegistrationIntent,
} from '@sportspark/contracts';
import type { EnrollmentSettingsValue } from './enrollment.settings';

/**
 * Enrollment policy defaults. They implement the mechanisms the specification requires with the
 * specification's proposed values as configuration; the values themselves await the operator
 * decisions cited on each one (docs/package-a/decision-register.md, §6.6 "Waitlist, holds,
 * approvals, basket behavior"). None of them is law.
 */
export interface EnrollmentPolicy {
  /** SPK-REG-006 server-owned hold duration (DEC-027: ten minutes proposed). */
  holdMinutes: number;
  /** SPK-REG-008 offer duration (POL-006 proposes nothing; engineering placeholder, DEC-006). */
  waitlistOfferHours: number;
  /** SPK-REG-008 "expiration releases it according to the configured priority policy" (DEC-006). */
  offerExpiryBehaviour: 'requeue_end' | 'keep_position' | 'remove';
  /** SPK-REG-007 (DEC-028): intents that need human approval unless a policy says otherwise. */
  approvalRequiredIntents: readonly RegistrationIntent[];
  /** SPK-REG-007 (DEC-029): approval never reserves capacity unless the policy says so. */
  approvalReservesCapacity: boolean;
  /** Policy family (kind `approval`) consulted for offering-specific approval rules. */
  approvalPolicyKey: string;
  /** SPK-REG-004 (DEC-026): household fulfillment default. */
  defaultFulfillmentMode: 'all_or_nothing' | 'partial';
  /**
   * SPK-REG-008 (DEC-006): while participants wait, a freed place is offered to the waitlist
   * rather than taken by a new registrant who did not queue.
   */
  waitlistFirst: boolean;
  /**
   * PA-19 (SPK-REG-013, DEC-121 proposed): staff may give an offer in flight more time, by one of
   * these steps, at most this many times and this many hours in all per offer.
   */
  waitlistOfferExtension: {
    stepsHours: readonly number[];
    maxExtensions: number;
    maxTotalHours: number;
  };
  /**
   * SPK-REG-006, §4.14: the most places one account holds without having paid, over all its
   * baskets, reserved ones included. Baskets staff open for a family are not limited.
   */
  maxUnpaidPlacesPerAccount: number;
  /** SPK-REG-006, SPK-PAY-012: reserving a place to pay for it at the front desk. */
  deskReservation: DeskReservationPolicy;
}

/** How long a place is kept without payment, and for whom (owner question; see README). */
export interface DeskReservationPolicy {
  /** Whether a family may reserve a place without paying. */
  allowed: boolean;
  /** Facility-local closing time (HH:MM) of a facility that has no opening hours recorded. */
  defaultClosingTime: string;
  /** A place is not kept unpaid closer to the first session than this. */
  releaseHoursBeforeFirstSession: number;
  /** When the first session is sooner than that, the place is kept at least this long. */
  minimumMinutes: number;
  /** The most places one account has reserved and not paid at once. */
  maxPlacesPerAccount: number;
  /** The family is reminded once, this long before the deadline; 0 sends no reminder. */
  reminderHoursBefore: number;
  /** The same when the whole reservation is shorter than that. */
  shortReminderHoursBefore: number;
}

export const ENROLLMENT_POLICY = Symbol('ENROLLMENT_POLICY');

export const DEFAULT_ENROLLMENT_POLICY: EnrollmentPolicy = {
  holdMinutes: 10,
  waitlistOfferHours: 48,
  offerExpiryBehaviour: 'requeue_end',
  approvalRequiredIntents: ['join_team', 'create_team_entry'],
  approvalReservesCapacity: false,
  approvalPolicyKey: 'registration',
  defaultFulfillmentMode: 'all_or_nothing',
  waitlistFirst: true,
  waitlistOfferExtension: { stepsHours: [12, 24], maxExtensions: 2, maxTotalHours: 48 },
  maxUnpaidPlacesPerAccount: 8,
  deskReservation: {
    allowed: true,
    defaultClosingTime: '21:00',
    releaseHoursBeforeFirstSession: 24,
    minimumMinutes: 60,
    maxPlacesPerAccount: 4,
    reminderHoursBefore: 24,
    shortReminderHoursBefore: 3,
  },
};

/** The policy with the values this installation set in its environment (enrollment.settings.ts). */
export function enrollmentPolicyWith(settings: EnrollmentSettingsValue): EnrollmentPolicy {
  const base = DEFAULT_ENROLLMENT_POLICY;
  const desk = base.deskReservation;
  return {
    ...base,
    maxUnpaidPlacesPerAccount: settings.MAX_UNPAID_PLACES ?? base.maxUnpaidPlacesPerAccount,
    deskReservation: {
      allowed: settings.DESK_RESERVATIONS ? settings.DESK_RESERVATIONS === 'on' : desk.allowed,
      defaultClosingTime: settings.DESK_CLOSING_TIME ?? desk.defaultClosingTime,
      releaseHoursBeforeFirstSession:
        settings.DESK_RELEASE_HOURS_BEFORE_SESSION ?? desk.releaseHoursBeforeFirstSession,
      minimumMinutes: settings.DESK_MINIMUM_MINUTES ?? desk.minimumMinutes,
      maxPlacesPerAccount: settings.DESK_MAX_PLACES ?? desk.maxPlacesPerAccount,
      reminderHoursBefore: settings.DESK_REMINDER_HOURS_BEFORE ?? desk.reminderHoursBefore,
      shortReminderHoursBefore:
        settings.DESK_SHORT_REMINDER_HOURS_BEFORE ?? desk.shortReminderHoursBefore,
    },
  };
}

/**
 * Intents that have their own command and record instead of a basket line: trials keep a trial
 * participation (SPK-YOUTH-003), makeups redeem an entitlement (SPK-YOUTH-004) and pickup books a
 * session seat that never creates league membership (SPK-PLACE-004).
 */
export const SESSION_INTENT_COMMANDS: Partial<Record<RegistrationIntent, string>> = {
  trial: 'POST /v1/trial-participations',
  makeup: 'POST /v1/makeup-entitlements/{id}/redeem',
  pickup: 'POST /v1/session-bookings',
};

/**
 * An offering kind an intent may target. `party` is the catalog's party package kind (CAT-02,
 * §3.16); it is named here so the intent map is complete whichever catalog vocabulary is merged.
 */
export type IntentOfferingKind = OfferingKind | 'party';

/** Offering kinds each registration intent may target (SPK-REG-001 × SPK-CAT-002, ENR-10). */
export const INTENT_OFFERING_KINDS: Record<RegistrationIntent, readonly IntentOfferingKind[]> = {
  individual_league: ['season', 'term'],
  join_team: ['season'],
  create_team_entry: ['season'],
  youth: ['term', 'camp', 'session', 'private_coaching', 'season'],
  trial: ['trial'],
  makeup: ['makeup', 'session', 'term', 'camp'],
  pickup: ['pickup'],
  rental_request: ['rental'],
  membership: ['membership'],
  package_purchase: ['package'],
  party_request: ['party'],
};

/**
 * Capacity units an offering-level hold for the intent must acquire (SPK-REG-005). A membership
 * or package purchase holds a seat only when its offering configures a seats pool; a party
 * request holds the offering's rental resource pool when configured (its space is reserved by
 * scheduling, ENR-13).
 */
export const INTENT_CAPACITY_UNITS: Record<
  RegistrationIntent,
  readonly ('seats' | 'camp_group_places' | 'team_entries' | 'roster_places' | 'rental_resources')[]
> = {
  individual_league: ['seats', 'camp_group_places'],
  youth: ['seats', 'camp_group_places'],
  join_team: ['roster_places'],
  create_team_entry: ['team_entries'],
  rental_request: ['rental_resources'],
  membership: ['seats'],
  package_purchase: ['seats'],
  party_request: ['rental_resources'],
  // session-scoped intents hold session pools, never offering pools
  trial: [],
  makeup: [],
  pickup: [],
};

/**
 * ENR-10 (DEC-016; DEC-072, DEC-074, DEC-076, DEC-077, DEC-082): the capability switch a new
 * commitment of the intent needs, wherever it is made: adding, opening or holding a basket line,
 * starting its checkout, joining a waitlist for it, accepting a waitlist offer of it, a staff
 * offer of it, and converting a trial into it (CAPABILITIES-03, CAPABILITIES-04). Disabling a
 * capability therefore stops new sales of offerings already published; releasing, cancelling,
 * expiring, reading and recording payment outcomes never check it. `pickup` is never a basket line
 * (its booking is POST /v1/session-bookings); it is listed so the waitlist and registration options
 * apply the same switch as the booking command.
 */
export const INTENT_CAPABILITIES: Partial<Record<RegistrationIntent, CapabilityId>> = {
  membership: 'memberships',
  package_purchase: 'session_packages',
  rental_request: 'rentals',
  party_request: 'parties',
  pickup: 'pickup_sessions',
};

/** The intents behind a capability (the reverse of INTENT_CAPABILITIES). */
export function intentsOfCapability(capability: CapabilityId): RegistrationIntent[] {
  return (Object.keys(INTENT_CAPABILITIES) as RegistrationIntent[]).filter(
    (intent) => INTENT_CAPABILITIES[intent] === capability,
  );
}

/**
 * Whether an offering takes an intent (SPK-REG-001, SPK-COMP-001): its kind does, and an offering
 * that counts only team places (`team_entries`, no seats) sells teams, so a single player or a
 * child cannot be registered for it: they would pay the team's price and hold no place.
 */
export function offeringTakesIntent(
  offering: { kind: IntentOfferingKind; capacityUnits: readonly { unit: string }[] },
  intent: RegistrationIntent,
): boolean {
  if (!INTENT_OFFERING_KINDS[intent].includes(offering.kind)) return false;
  if (intent !== 'individual_league' && intent !== 'youth') return true;
  const units = offering.capacityUnits.map((u) => u.unit);
  return (
    !units.includes('team_entries') ||
    INTENT_CAPACITY_UNITS[intent].some((unit) => units.includes(unit))
  );
}

/** ENR-10 (SPK-COND-003): intents that exist only with their reservation (POST /bookings). */
export const BOOKING_INTENTS: readonly RegistrationIntent[] = ['rental_request', 'party_request'];

/** ENR-10: intents whose line is exactly one entitlement. */
export const SINGLE_ENTITLEMENT_INTENTS: readonly RegistrationIntent[] = [
  'membership',
  'package_purchase',
];

export interface ApprovalRuleContent {
  intents?: RegistrationIntent[];
  offeringKinds?: OfferingKind[];
  offeringIds?: string[];
  requiresApproval?: boolean;
  reservesCapacity?: boolean;
}

/**
 * SPK-REG-007 mechanism: does this intent for this offering need human approval before a payment
 * is captured? The eligibility policy may demand it, the organization's approval policy family
 * may name intents/kinds/offerings, else the configured default intents apply (DEC-028).
 */
export function requiresApproval(
  policy: EnrollmentPolicy,
  intent: RegistrationIntent,
  offering: { id: string; kind: OfferingKind },
  eligibilityPolicy: PolicyVersion | null,
  approvalPolicy: PolicyVersion | null,
): boolean {
  const eligibilityContent = (eligibilityPolicy?.content ?? {}) as { requiresApproval?: unknown };
  if (eligibilityContent.requiresApproval === true) return true;
  if (eligibilityContent.requiresApproval === false) return false;
  if (approvalPolicy) {
    const rule = approvalPolicy.content as ApprovalRuleContent;
    if (rule.requiresApproval === false) return false;
    if (rule.offeringIds?.includes(offering.id)) return true;
    if (rule.offeringKinds?.includes(offering.kind)) return true;
    if (rule.intents?.includes(intent)) return true;
    if (rule.requiresApproval === true) return true;
    return false;
  }
  return policy.approvalRequiredIntents.includes(intent);
}
