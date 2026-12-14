import type { PartyType } from '@sportspark/contracts';

/**
 * Scheduling policy values (SPK-SCHED-004 "required rest", SPK-FIX-001 "minimum rest").
 *
 * Pending operator decision (§6.6 "Soccer formats and competition rules" — league manager, and
 * "Actual facilities, spaces, subdivisions, hours" — operations): the required rest between two
 * commitments of the same party is not fixed by the specification. The mechanism is implemented
 * here with proposed defaults; a facility may override any value through
 * `facilities.settings.scheduling.requiredRestMinutes.<partyType>`, and the whole policy can be
 * replaced by providing SCHEDULING_POLICY.
 */
export interface SchedulingPolicy {
  /** Minimum minutes between the end of one commitment and the start of the next, per party kind. */
  requiredRestMinutes: Record<PartyType, number>;
  /** Default step between candidate start times when searching availability. */
  availabilityStepMinutes: number;
  /** Upper bound on occurrences a single series may materialize. */
  maxSeriesOccurrences: number;
  /**
   * The sports an event or series may name (migration 0304). Proposed (engineering placeholder
   * only, pending the operator's list of offered sports, §6.6 "Actual facilities, spaces,
   * subdivisions, hours"): the sports the specification's product description names. A facility
   * may replace the list through `facilities.settings.scheduling.sports`.
   */
  sports: readonly string[];
  /**
   * Slot holds (SPK-SCHED-011, proposed amendment PA-18; every value is open under DEC-120). A
   * facility may override any of them through `facilities.settings.scheduling.slotHold`.
   */
  slotHold: SlotHoldPolicy;
}

export interface SlotHoldPolicy {
  /** How long a new hold lasts. */
  minutes: number;
  /** The new length, counted from the moment of "Keep holding". */
  extensionMinutes: number;
  /** How many times one hold may be kept. */
  maxExtensions: number;
  /** Seconds before expiry from which a client warns. */
  warnSeconds: number;
  /** The longest range one hold may cover. */
  maxRangeMinutes: number;
  /** Live holds one staff member may have at once (a hold blocks bookings, so it is bounded). */
  maxLivePerPerson: number;
}

export const SCHEDULING_POLICY = Symbol('SCHEDULING_POLICY');

/** Proposed (engineering placeholder only): soccer, indoor soccer and basketball, plus other. */
export const DEFAULT_SPORTS: readonly string[] = [
  'soccer',
  'indoor_soccer',
  'futsal',
  'basketball',
  'other',
];

/** Proposed defaults (pending decision): teams and people rest 60 minutes, equipment needs no rest. */
export const DEFAULT_SCHEDULING_POLICY: SchedulingPolicy = {
  requiredRestMinutes: { team: 60, person: 60, equipment: 0 },
  availabilityStepMinutes: 15,
  maxSeriesOccurrences: 366,
  sports: DEFAULT_SPORTS,
  // Proposed (DEC-120): the design's 15 minutes, kept once, a warning at 2:00.
  slotHold: {
    minutes: 15,
    extensionMinutes: 15,
    maxExtensions: 1,
    warnSeconds: 120,
    maxRangeMinutes: 8 * 60,
    maxLivePerPerson: 3,
  },
};

/** Merges a facility's `settings.scheduling` overrides onto the policy. */
export function policyForFacility(
  base: SchedulingPolicy,
  facilitySettings: Record<string, unknown> | null | undefined,
): SchedulingPolicy {
  const scheduling = (facilitySettings?.['scheduling'] ?? {}) as Record<string, unknown>;
  const rest = (scheduling['requiredRestMinutes'] ?? {}) as Partial<Record<PartyType, unknown>>;
  const minutes = (key: PartyType): number => {
    const value = rest[key];
    return typeof value === 'number' && Number.isInteger(value) && value >= 0
      ? value
      : base.requiredRestMinutes[key];
  };
  const sports = scheduling['sports'];
  const sportList =
    Array.isArray(sports) &&
    sports.length > 0 &&
    sports.every((v) => typeof v === 'string' && /^[a-z][a-z0-9_]{0,39}$/.test(v))
      ? (sports as string[])
      : base.sports;
  const hold = (scheduling['slotHold'] ?? {}) as Partial<Record<keyof SlotHoldPolicy, unknown>>;
  const holdValue = (key: keyof SlotHoldPolicy, min: number, max: number): number => {
    const value = hold[key];
    return typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max
      ? value
      : base.slotHold[key];
  };
  return {
    ...base,
    slotHold: {
      minutes: holdValue('minutes', 1, 24 * 60),
      extensionMinutes: holdValue('extensionMinutes', 1, 24 * 60),
      maxExtensions: holdValue('maxExtensions', 0, 20),
      warnSeconds: holdValue('warnSeconds', 0, 60 * 60),
      maxRangeMinutes: holdValue('maxRangeMinutes', 15, 7 * 24 * 60),
      maxLivePerPerson: holdValue('maxLivePerPerson', 1, 50),
    },
    sports: sportList,
    requiredRestMinutes: {
      team: minutes('team'),
      person: minutes('person'),
      equipment: minutes('equipment'),
    },
  };
}
