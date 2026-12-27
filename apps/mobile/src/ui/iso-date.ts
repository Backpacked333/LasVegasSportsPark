/**
 * Calendar dates as YYYY-MM-DD: checks, sums and names, without a field to type them in.
 */

const ISO_DATE = /^(\d{4})-(\d{2})-(\d{2})$/;
const DAY_MS = 86_400_000;

/** Midnight UTC of an ISO date, or null when it is not a real calendar date. */
function utcOf(iso: string): number | null {
  const match = ISO_DATE.exec(iso);
  if (!match) return null;
  const [, y, m, d] = match.map(Number) as [number, number, number, number];
  const time = Date.UTC(y, m - 1, d);
  const back = new Date(time);
  if (back.getUTCFullYear() !== y || back.getUTCMonth() !== m - 1 || back.getUTCDate() !== d) {
    return null;
  }
  return time;
}

function isoOfUtc(time: number): string {
  return new Date(time).toISOString().slice(0, 10);
}

export const WEEKDAYS = [
  'Sunday',
  'Monday',
  'Tuesday',
  'Wednesday',
  'Thursday',
  'Friday',
  'Saturday',
] as const;

export const MONTHS = [
  'January',
  'February',
  'March',
  'April',
  'May',
  'June',
  'July',
  'August',
  'September',
  'October',
  'November',
  'December',
] as const;

/** Whether `iso` is a real calendar date written `YYYY-MM-DD` ("2026-02-30" is not). */
export function isIsoDate(iso: string): boolean {
  return utcOf(iso) !== null;
}

/** The ISO date `days` calendar days after `iso` (negative goes back). */
export function addIsoDays(iso: string, days: number): string {
  const time = utcOf(iso);
  if (time === null) throw new Error(`Not an ISO date: ${iso}`);
  return isoOfUtc(time + days * DAY_MS);
}

/** 0 for Sunday to 6 for Saturday. */
export function isoWeekday(iso: string): number {
  const time = utcOf(iso);
  if (time === null) throw new Error(`Not an ISO date: ${iso}`);
  return new Date(time).getUTCDay();
}

/** "Tuesday 18 November 2026" (without the year when `withYear` is false). */
export function fullDateName(iso: string, withYear = true): string {
  const time = utcOf(iso);
  if (time === null) return iso;
  const date = new Date(time);
  const words = `${WEEKDAYS[date.getUTCDay()]} ${date.getUTCDate()} ${MONTHS[date.getUTCMonth()]}`;
  return withYear ? `${words} ${date.getUTCFullYear()}` : words;
}
