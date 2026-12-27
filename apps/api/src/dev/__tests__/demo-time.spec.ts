import { describe, expect, it } from 'vitest';
import {
  DEMO_TIME_ZONE,
  demoTimeShift,
  formatDemoTime,
  parseTimeOfDay,
  readAtArgument,
} from '../../../../../scripts/demo-time.mjs';
import { DEMO_TIMEZONE } from '../seed-demo';

/**
 * `pnpm demo --at HH:MM` (development only): the offset passed to the seed and the server as
 * SPORTSPARK_DEMO_TIME_SHIFT_MS, computed once from now on the demo facility's clock.
 */
describe('demo --at (the demo clock)', () => {
  it('reads --at 10:30 and --at=10:30, nothing without it, and refuses a missing value', () => {
    expect(readAtArgument(['--fresh', '--web'])).toBeNull();
    expect(readAtArgument(['--fresh', '--at', '10:30', '--web'])).toBe('10:30');
    expect(readAtArgument(['--at=16:00'])).toBe('16:00');
    expect(() => readAtArgument(['--at'])).toThrow(/--at needs a time of day/);
    expect(() => readAtArgument(['--at', '--web'])).toThrow(/--at needs a time of day/);
  });

  it('takes a 24-hour time of day only', () => {
    expect(parseTimeOfDay('9:05')).toEqual({ hour: 9, minute: 5 });
    expect(parseTimeOfDay('23:59')).toEqual({ hour: 23, minute: 59 });
    for (const bad of ['24:00', '10:60', '10.30', '10:30 AM', 'noon']) {
      expect(() => parseTimeOfDay(bad)).toThrow(/24-hour time/);
    }
  });

  it('uses the demo facility’s zone (the seed’s)', () => {
    expect(DEMO_TIME_ZONE).toBe(DEMO_TIMEZONE);
  });

  it('moves the clock to that time today on the facility clock: ahead at night, behind late in the day', () => {
    // 3:31 AM PST on Sat, Dec 12, 2026.
    const night = new Date('2026-12-12T11:31:00.000Z');
    const ahead = demoTimeShift('10:30', night);
    expect(ahead).toBe((6 * 60 + 59) * 60_000);
    expect(new Date(night.getTime() + ahead).toISOString()).toBe('2026-12-12T18:30:00.000Z');
    expect(formatDemoTime(new Date(night.getTime() + ahead))).toBe('Sat, Dec 12, 10:30 AM PST');
    // 11:15 PM PST the same day: 10:30 AM was earlier today.
    const late = new Date('2026-12-13T07:15:00.000Z');
    expect(new Date(late.getTime() + demoTimeShift('10:30', late)).toISOString()).toBe(
      '2026-12-12T18:30:00.000Z',
    );
  });

  it('keeps the facility day across a daylight-saving change (PDT in summer)', () => {
    // 2:00 AM PDT on Jul 4: 10:30 AM PDT is 17:30 UTC.
    const summer = new Date('2026-07-04T09:00:00.000Z');
    expect(new Date(summer.getTime() + demoTimeShift('10:30', summer)).toISOString()).toBe(
      '2026-07-04T17:30:00.000Z',
    );
  });
});
