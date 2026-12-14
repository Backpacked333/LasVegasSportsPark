import { addDays, localDateOf, minutesSinceMidnight, resolveLocal } from '../../scheduling';

/** 'HH:MM' → minutes since local midnight. */
export function minuteOf(time: string): number {
  const [hour, minute] = time.split(':').map(Number) as [number, number];
  return hour * 60 + minute;
}

/** Minutes since local midnight → 'HH:MM'. */
export function timeOf(minute: number): string {
  const pad = (n: number): string => n.toString().padStart(2, '0');
  return `${pad(Math.floor(minute / 60))}:${pad(minute % 60)}`;
}

/**
 * SPK-COMMS-011 (proposed amendment PA-20), SPK-SCHED-008: when the quiet hours that contain
 * `now` end, on the facility's clock; null when `now` is outside them. The window is
 * `[start, end)`: it may cross midnight, and at the end minute itself nothing is held, so a
 * notice released at the end is not held again. Daylight-saving changes follow the scheduling
 * rule (`resolveLocal`): an end that does not exist that day moves past the gap, and one that
 * occurs twice takes its first occurrence.
 */
export function quietHoursEnd(
  now: Date,
  startMinute: number,
  endMinute: number,
  timezone: string,
): Date | null {
  if (startMinute === endMinute) return null;
  const minute = minutesSinceMidnight(timezone, now);
  const crossesMidnight = startMinute > endMinute;
  const inside = crossesMidnight
    ? minute >= startMinute || minute < endMinute
    : minute >= startMinute && minute < endMinute;
  if (!inside) return null;
  const today = localDateOf(timezone, now);
  const endDate = crossesMidnight && minute >= startMinute ? addDays(today, 1) : today;
  const end = resolveLocal(endDate, timeOf(endMinute), timezone)?.instant ?? null;
  // A release that is not ahead of now (an end inside a clock change) holds nothing.
  return end && end.getTime() > now.getTime() ? end : null;
}
