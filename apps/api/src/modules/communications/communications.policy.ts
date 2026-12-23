import type {
  DeliveryChannelValue,
  LocalTime,
  NotificationCategoryValue,
  NotificationKindValue,
  NotificationTopicValue,
} from '@sportspark/contracts';

export const COMMUNICATIONS_POLICY = Symbol('COMMUNICATIONS_POLICY');

/**
 * Operator-configurable communication policy. The values below are the specification's proposed
 * defaults; channel approval, triggers and the essential/promotional split are pending the
 * operator/privacy owner's decision (SPK-COMMS-001, DEC-012, DEC-062 in
 * docs/package-a/decision-register.md). The mechanism is implemented; the numbers are configuration.
 */
export interface CommunicationsPolicy {
  /** Effective channels per category when a person has stored no preference (SPK-COMMS-007). */
  defaultChannels: Record<NotificationCategoryValue, Record<DeliveryChannelValue, boolean>>;
  /**
   * SPK-COMMS-007: the category each notification kind belongs to, or `choose` when the composer
   * must name it explicitly. A composed category that contradicts the binding is refused, so the
   * essential/promotional separation never depends on what a composer happens to send.
   */
  categoryByKind: Record<NotificationKindValue, NotificationCategoryValue | 'choose'>;
  /** How long a delivery worker holds a claimed attempt before another worker may retry the claim. */
  deliveryLeaseSeconds: number;
  /** Attempts handed to providers per worker pass. */
  deliveryBatchSize: number;
  /**
   * A provider that took nothing and asked to come back (a rate limit, an outage; §4.12): how often
   * one attempt is handed over at most, and the first and longest wait between two hand-offs. The
   * wait doubles each time. All of it stays well inside the day an email service remembers an
   * idempotency key.
   */
  retryLater: { maxTries: number; firstWaitSeconds: number; maxWaitSeconds: number };
  /**
   * Push receipts (SPK-COMMS-004): how long after a hand-off the push service is first asked what
   * became of it, and when an answer that never came is given up.
   */
  pushReceipts: { checkAfterMinutes: number; giveUpAfterHours: number };
  /**
   * SPK-COMMS-005: an unsent notice of one of these kinds about a subject becomes obsolete when a
   * newer notice of a `superseding` kind about the same subject is queued.
   */
  supersedableKinds: readonly NotificationKindValue[];
  supersedingKinds: readonly NotificationKindValue[];
  /**
   * SPK-COMMS-011 (proposed amendment PA-20, DEC-124): the topic an operational notice of each
   * kind belongs to, or null for a notice outside every topic (always delivered, never muted,
   * never held). A promotional notice is always `new_programs`, whatever its kind.
   */
  topicByKind: Record<
    NotificationKindValue,
    Exclude<NotificationTopicValue, 'new_programs'> | null
  >;
  /** The quiet hours offered to a person who has not chosen their own, on the facility's clock. */
  quietHoursDefault: { start: LocalTime; end: LocalTime };
  /**
   * Operational notices worth a phone call when they reached nobody (SPK-UX-006, SPK-COMMS-004): the
   * front desk gets an item when a person has no way to receive one, and the notice's own page
   * lists who has not seen it. Proposed: what cannot wait until the person next opens the app.
   */
  callWorthyKinds: readonly NotificationKindValue[];
  /** Window of entries a calendar feed returns around "now" (SPK-COMMS-008). */
  feedPastDays: number;
  feedFutureDays: number;
  /** PRODID of generated iCalendar documents (no vendor or model names). */
  calendarProductId: string;
}

export const DEFAULT_COMMUNICATIONS_POLICY: CommunicationsPolicy = {
  defaultChannels: {
    // Essential operational notices: in-app always (cannot be disabled), push and email on, SMS off
    // until the operator approves SMS use (SPK-COMMS-001, DEC-062).
    operational: { in_app: true, push: true, email: true, sms: false },
    // Promotional: only in the app until the person asks for more. Never pushed by default so
    // marketing cannot obscure today's activity (SPK-UX-003), and never emailed until the person
    // turns it on. Proposed, the cautious default until the owner decides (DEC-012, DEC-062).
    promotional: { in_app: true, push: false, email: false, sms: false },
  },
  // Proposed split, pending the operator/privacy owner (DEC-062, DEC-012): every trigger of
  // SPK-COMMS-002 is essential except the renewal opportunity, which is promotional; a staff
  // broadcast can be either, so its composer chooses.
  categoryByKind: {
    registration_outcome: 'operational',
    team_invitation: 'operational',
    placement: 'operational',
    waitlist_offer: 'operational',
    schedule_published: 'operational',
    schedule_changed: 'operational',
    cancellation: 'operational',
    payment_attention: 'operational',
    assignment_offer: 'operational',
    result_published: 'operational',
    youth_feedback: 'operational',
    // SPK-CAP-001 "request availability, remind" (COM-06): both concern a scheduled activity.
    availability_request: 'operational',
    activity_reminder: 'operational',
    // SPK-RESULT-001: league staff remind captains of a missing result.
    result_reminder: 'operational',
    // SPK-COMP-006: a place offered to a waiting team and the team's waiting state concern the
    // team's place in a season, never marketing.
    team_place_offer: 'operational',
    team_waiting_list: 'operational',
    // S 4d: an injury report about a child is safety information for the guardians.
    injury_report: 'operational',
    // SPK-COMMS-010 (proposed amendment PA-12): a message between a family and a coach concerns
    // the participant's team, never marketing.
    thread_message: 'operational',
    renewal_opportunity: 'promotional',
    staff_broadcast: 'choose',
  },
  // Proposed grouping, pending the operator/privacy owner (DEC-124): the two notices about a
  // moved or canceled activity are `changes` and can never be switched off, muted or held. A
  // reminder, a request that needs an answer and a published result are the topics a person
  // switches. Everything else stays outside the topics: money, places and offers with a deadline,
  // safety (an injury report), feedback about a child and messages in a conversation always
  // arrive.
  topicByKind: {
    schedule_changed: 'changes',
    cancellation: 'changes',
    activity_reminder: 'reminders',
    availability_request: 'coach_requests',
    result_reminder: 'coach_requests',
    result_published: 'results',
    registration_outcome: null,
    team_invitation: null,
    placement: null,
    waitlist_offer: null,
    schedule_published: null,
    payment_attention: null,
    assignment_offer: null,
    youth_feedback: null,
    team_place_offer: null,
    team_waiting_list: null,
    injury_report: null,
    thread_message: null,
    renewal_opportunity: null,
    staff_broadcast: null,
  },
  // The design's "9 PM – 7 AM" (handoff M 4c): a default a person changes, not a rule.
  quietHoursDefault: { start: '21:00', end: '07:00' },
  deliveryLeaseSeconds: 60,
  deliveryBatchSize: 25,
  // Waits of 1, 2, 4, 8, 16, 32 and 60 minutes: about two hours, then the front desk hears of it.
  retryLater: { maxTries: 8, firstWaitSeconds: 60, maxWaitSeconds: 3600 },
  pushReceipts: { checkAfterMinutes: 15, giveUpAfterHours: 24 },
  // SPK-COMMS-005 "suppress obsolete unsent reminders": an unsent activity reminder about an event
  // that is then changed or canceled is obsolete like an unsent schedule notice.
  supersedableKinds: ['schedule_published', 'schedule_changed', 'activity_reminder'],
  supersedingKinds: ['schedule_changed', 'cancellation'],
  callWorthyKinds: [
    'cancellation',
    'schedule_changed',
    'waitlist_offer',
    'team_place_offer',
    'injury_report',
    'staff_broadcast',
  ],
  feedPastDays: 30,
  feedFutureDays: 365,
  calendarProductId: '-//Sportspark//Private calendar feed//EN',
};

/** SPK-COMMS-007: the operational in-app channel is the one preference nobody may switch off. */
export function isLockedPreference(
  category: NotificationCategoryValue,
  channel: DeliveryChannelValue,
): boolean {
  return category === 'operational' && channel === 'in_app';
}

export const ALL_CHANNELS: readonly DeliveryChannelValue[] = ['in_app', 'push', 'email', 'sms'];
export const EXTERNAL_CHANNELS: readonly Exclude<DeliveryChannelValue, 'in_app'>[] = [
  'push',
  'email',
  'sms',
];
export const ALL_CATEGORIES: readonly NotificationCategoryValue[] = ['operational', 'promotional'];

/** SPK-COMMS-011: the topics a person may switch; `changes` is locked on. */
export const SWITCHABLE_TOPICS = [
  'reminders',
  'coach_requests',
  'results',
  'new_programs',
] as const;
export type SwitchableTopic = (typeof SWITCHABLE_TOPICS)[number];
export const ALL_TOPICS: readonly NotificationTopicValue[] = ['changes', ...SWITCHABLE_TOPICS];

/**
 * SPK-COMMS-011: the topic of a notice. A promotional notice is `new_programs` (the promotional
 * category of SPK-COMMS-007); an operational one follows the policy's binding by kind.
 */
export function topicOf(
  policy: CommunicationsPolicy,
  kind: NotificationKindValue,
  category: NotificationCategoryValue,
): NotificationTopicValue | null {
  if (category === 'promotional') return 'new_programs';
  return policy.topicByKind[kind];
}
