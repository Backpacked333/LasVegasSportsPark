import type { LocalDate, LocalTime } from '@sportspark/contracts';
import { addDays, localDateOf, minutesOf, resolveLocal, weekdayOf } from '../../scheduling';
import type { DeskReservationPolicy } from '../enrollment.policy';

/** One weekday's opening window of a facility, in its local time (0 = Sunday). */
export interface FacilityHours {
  weekday: number;
  closesAt: string;
}

const HOUR = 3_600_000;
const MINUTE = 60_000;

/**
 * When the facility closes on a local date: the latest window recorded for that weekday, the
 * configured time when the facility has no hours recorded at all, or null on a day it is closed.
 */
export function closingInstant(
  timezone: string,
  date: LocalDate,
  hours: readonly FacilityHours[],
  defaultClosingTime: string,
): Date | null {
  let closesAt: string | null = null;
  if (hours.length === 0) {
    closesAt = defaultClosingTime;
  } else {
    const weekday = weekdayOf(date);
    for (const window of hours) {
      if (window.weekday !== weekday) continue;
      if (!closesAt || minutesOf(window.closesAt) > minutesOf(closesAt)) closesAt = window.closesAt;
    }
  }
  if (!closesAt) return null;
  // SPK-SCHED-008: the wall-clock time in the facility's zone; a window may close at 24:00.
  const [time, day] = closesAt.startsWith('24')
    ? (['00:00', addDays(date, 1)] as const)
    : ([closesAt.slice(0, 5), date] as const);
  return resolveLocal(day, time as LocalTime, timezone)?.instant ?? null;
}

/**
 * Until when an unpaid place is kept (SPK-REG-006, SPK-PAY-012; owner question, defaults in
 * `DEFAULT_ENROLLMENT_POLICY.deskReservation`):
 *
 * - until the facility closes on the next day (the next day it is open, when it records its
 *   hours and is closed that day), and never closer to the first session than
 *   `releaseHoursBeforeFirstSession`;
 * - when that leaves less than `minimumMinutes`, because the program starts sooner, until closing
 *   time today or `minimumMinutes` from now, whichever is later, and never past the start of the
 *   first session.
 *
 * `firstSessionStart` is the first session the place is for that has not started (null when the
 * registration has no sessions).
 */
export function deskPayBy(input: {
  now: Date;
  timezone: string;
  hours: readonly FacilityHours[];
  firstSessionStart: Date | null;
  policy: DeskReservationPolicy;
}): Date {
  const { now, timezone, hours, firstSessionStart, policy } = input;
  const today = localDateOf(timezone, now);
  const closing = (date: LocalDate) =>
    closingInstant(timezone, date, hours, policy.defaultClosingTime);
  let nextClosing: Date | null = null;
  for (let ahead = 1; ahead <= 7 && !nextClosing; ahead += 1) {
    nextClosing = closing(addDays(today, ahead));
  }
  const standard = nextClosing ?? new Date(now.getTime() + 24 * HOUR);
  if (!firstSessionStart) return standard;
  const latest = new Date(
    firstSessionStart.getTime() - policy.releaseHoursBeforeFirstSession * HOUR,
  );
  const kept = latest < standard ? latest : standard;
  const minimum = new Date(now.getTime() + policy.minimumMinutes * MINUTE);
  if (kept >= minimum) return kept;
  const closingToday = closing(today);
  const short = closingToday && closingToday > minimum ? closingToday : minimum;
  return short < firstSessionStart ? short : firstSessionStart;
}

/**
 * When the family is reminded of an unpaid reservation (SPK-REG-006, SPK-COMMS-002): once, a day
 * before the deadline, or three hours before when the deadline is within a day (the policy's
 * hours). Null when neither leaves an hour since the reservation was made, which told the family
 * the same thing, and when the policy sends none.
 */
export function deskReminderAt(
  now: Date,
  payBy: Date,
  policy: Pick<DeskReservationPolicy, 'reminderHoursBefore' | 'shortReminderHoursBefore'>,
): Date | null {
  if (policy.reminderHoursBefore === 0) return null;
  for (const hours of [policy.reminderHoursBefore, policy.shortReminderHoursBefore]) {
    const at = new Date(payBy.getTime() - hours * HOUR);
    if (hours > 0 && at.getTime() >= now.getTime() + HOUR) return at;
  }
  return null;
}
