import { describe, expect, it } from 'vitest';
import { minuteOf, quietHoursEnd, timeOf } from './quiet-hours';

const LA = 'America/Los_Angeles';
const at = (iso: string) => new Date(iso);
const end = (iso: string, start = '21:00', stop = '07:00', zone = LA) =>
  quietHoursEnd(at(iso), minuteOf(start), minuteOf(stop), zone)?.toISOString() ?? null;

describe('quiet hours on the facility clock (SPK-COMMS-011, SPK-SCHED-008)', () => {
  it('SPK-COMMS-011: a window that crosses midnight ends the next morning for the evening part and the same morning after midnight', () => {
    // 2026-12-12 22:30 PST (UTC-8) → released 2026-12-13 07:00 PST
    expect(end('2026-12-13T06:30:00Z')).toBe('2026-12-13T15:00:00.000Z');
    // 2026-12-13 02:00 PST → the same morning
    expect(end('2026-12-13T10:00:00Z')).toBe('2026-12-13T15:00:00.000Z');
  });

  it('SPK-COMMS-011: the start minute is inside, the end minute is outside, and the day is outside', () => {
    expect(end('2026-12-13T05:00:00Z')).toBe('2026-12-13T15:00:00.000Z'); // 21:00 exactly
    expect(end('2026-12-13T04:59:00Z')).toBeNull(); // 20:59
    expect(end('2026-12-13T15:00:00Z')).toBeNull(); // 07:00 exactly: nothing is held again
    expect(end('2026-12-13T20:00:00Z')).toBeNull(); // noon
  });

  it('SPK-COMMS-011: a window inside one day', () => {
    // 13:00 to 15:00; 14:10 PST is inside
    expect(end('2026-12-12T22:10:00Z', '13:00', '15:00')).toBe('2026-12-12T23:00:00.000Z');
    expect(end('2026-12-12T23:00:00Z', '13:00', '15:00')).toBeNull();
  });

  it('SPK-SCHED-008: the release follows the facility zone across a daylight-saving change', () => {
    // 2026-03-07 23:00 PST; clocks go forward at 02:00 on 2026-03-08, so 07:00 is PDT (UTC-7)
    expect(end('2026-03-08T07:00:00Z')).toBe('2026-03-08T14:00:00.000Z');
    // 2026-10-31 23:00 PDT; clocks go back on 2026-11-01, so 07:00 is PST (UTC-8)
    expect(end('2026-11-01T06:00:00Z')).toBe('2026-11-01T15:00:00.000Z');
  });

  it('SPK-SCHED-008: the same instant is inside or outside by the zone, never by the server', () => {
    // 2026-12-13T04:30Z is 20:30 in Los Angeles (outside) and 23:30 in New York (inside)
    expect(end('2026-12-13T04:30:00Z')).toBeNull();
    expect(end('2026-12-13T04:30:00Z', '21:00', '07:00', 'America/New_York')).toBe(
      '2026-12-13T12:00:00.000Z',
    );
  });

  it('an empty window holds nothing; times round-trip', () => {
    expect(end('2026-12-13T06:30:00Z', '07:00', '07:00')).toBeNull();
    expect(timeOf(minuteOf('21:05'))).toBe('21:05');
    expect(minuteOf('00:00')).toBe(0);
  });
});
