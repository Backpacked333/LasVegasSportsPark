/**
 * The dates of a program's sessions, worked out in the facility's time zone (SPK-SCHED-008): a
 * session at 17:00 stays at 17:00 on the wall across a clock change, so its instant moves. A time
 * the clocks skip on a date has no session that day and is reported; a time that happens twice
 * takes the first. A late session may end after midnight.
 */
import {
  addDaysToLocalDate,
  formatLocalDate,
  resolveLocal,
  weekdayOfLocalDate,
} from '../schedule-facilities/time';

/** The most sessions one command adds (`POST /v1/offerings/{id}/sessions/batch`). */
export const MAX_SESSIONS_AT_ONCE = 60;

export const WEEKDAYS = [
  { value: '1', label: 'Monday' },
  { value: '2', label: 'Tuesday' },
  { value: '3', label: 'Wednesday' },
  { value: '4', label: 'Thursday' },
  { value: '5', label: 'Friday' },
  { value: '6', label: 'Saturday' },
  { value: '0', label: 'Sunday' },
] as const;

export interface PlannedSession {
  /** Facility-local date, 'YYYY-MM-DD'. */
  date: string;
  scheduledStart: string;
  scheduledEnd: string;
}

export interface SessionPlanInput {
  firstDate: string;
  startTime: string;
  endTime: string;
  timeZone: string;
  /** Null: one session on the first date. */
  weekly: { weekdays: readonly string[]; until: string } | null;
}

export interface SessionPlan {
  sessions: PlannedSession[];
  /** What keeps the plan from being complete, by field; the plan is empty then. */
  errors: Partial<Record<'firstDate' | 'startTime' | 'endTime' | 'weekdays' | 'until', string>>;
  /** Dates left out because the time does not exist on them. */
  skipped: string[];
}

/** An end time before the start is the next morning only this early in the day; else a mistake. */
const LATEST_NEXT_DAY_END = '04:00';

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const TIME = /^([01]\d|2[0-3]):[0-5]\d$/;

function instantAt(date: string, time: string, timeZone: string): string | null {
  const resolved = resolveLocal(date, time, timeZone);
  if (resolved.kind === 'exact') return resolved.instant;
  if (resolved.kind === 'ambiguous') return resolved.earlier;
  return null;
}

export function planSessions(input: SessionPlanInput): SessionPlan {
  const errors: SessionPlan['errors'] = {};
  if (!DATE.test(input.firstDate)) errors.firstDate = 'Enter the date of the first session.';
  if (!TIME.test(input.startTime)) errors.startTime = 'Enter the start time.';
  if (!TIME.test(input.endTime)) errors.endTime = 'Enter the end time.';
  else if (
    !errors.startTime &&
    input.endTime <= input.startTime &&
    (input.endTime > LATEST_NEXT_DAY_END || input.startTime <= '12:00')
  ) {
    errors.endTime = 'The session must end after it starts.';
  }
  if (input.weekly) {
    if (input.weekly.weekdays.length === 0) errors.weekdays = 'Choose at least one day.';
    if (!DATE.test(input.weekly.until)) errors.until = 'Enter the last date.';
    else if (!errors.firstDate && input.weekly.until < input.firstDate) {
      errors.until = 'The last date must not be before the first.';
    }
  }
  if (Object.keys(errors).length > 0) return { sessions: [], errors, skipped: [] };
  const dates: string[] = [];
  if (!input.weekly) dates.push(input.firstDate);
  else {
    const days = new Set(input.weekly.weekdays);
    // One more than fits, so the form can say that the plan is too long instead of cutting it off.
    for (
      let date = input.firstDate;
      date <= input.weekly.until && dates.length <= MAX_SESSIONS_AT_ONCE;
      date = addDaysToLocalDate(date, 1)
    ) {
      if (days.has(String(weekdayOfLocalDate(date)))) dates.push(date);
    }
    if (dates.length === 0) {
      return {
        sessions: [],
        errors: { until: 'None of the chosen days falls between the two dates.' },
        skipped: [],
      };
    }
  }
  const sessions: PlannedSession[] = [];
  const skipped: string[] = [];
  for (const date of dates) {
    const scheduledStart = instantAt(date, input.startTime, input.timeZone);
    const endDate = input.endTime <= input.startTime ? addDaysToLocalDate(date, 1) : date;
    const scheduledEnd = instantAt(endDate, input.endTime, input.timeZone);
    if (!scheduledStart || !scheduledEnd) skipped.push(formatLocalDate(date));
    else sessions.push({ date, scheduledStart, scheduledEnd });
  }
  return { sessions, errors: {}, skipped };
}
