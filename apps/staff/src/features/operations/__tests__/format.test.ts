/**
 * SPK-SCHED-008: a `datetime-local` value entered on an operations screen is read in the facility's
 * zone when it is known, never silently in the device zone; a time that happens twice or never on a
 * daylight-saving change is refused, never guessed; and the hint names the clock used, in the
 * dashboard's one wording (SPK-UX-010). The operations screens use the shared helpers.
 */
import { describe, expect, it } from 'vitest';
import { readZonedInput as sharedReadZonedInput } from '../../schedule-facilities/time';
import { inputZoneHint as sharedInputZoneHint } from '../../../ui/time';
import {
  formatClock,
  formatInstant,
  formatRange,
  initialsOf,
  inputZoneHint,
  readZonedInput,
} from '../format';

describe('operations date-and-time fields (SPK-SCHED-008, SPK-UX-010)', () => {
  it('are read and named by the shared helpers, not a copy with its own rules or words', () => {
    expect(readZonedInput).toBe(sharedReadZonedInput);
    expect(inputZoneHint).toBe(sharedInputZoneHint);
  });

  it('reads the wall time in the facility zone', () => {
    // 09:00 in Los Angeles on 24 Oct 2026 (PDT, UTC-7) is 16:00 UTC.
    expect(readZonedInput('2026-10-24T09:00', 'America/Los_Angeles')).toEqual({
      iso: '2026-10-24T16:00:00.000Z',
    });
  });

  it('refuses a repeated or skipped wall time instead of guessing one', () => {
    expect(readZonedInput('2026-11-01T01:30', 'America/Los_Angeles').error).toMatch(
      /happens twice on this date in America\/Los_Angeles/,
    );
    expect(readZonedInput('2026-03-08T02:30', 'America/Los_Angeles').error).toMatch(
      /does not exist on this date in America\/Los_Angeles/,
    );
  });

  it('names the clock in the hint', () => {
    expect(inputZoneHint('America/Los_Angeles')).toBe('Facility time (America/Los_Angeles).');
    expect(inputZoneHint(null)).toMatch(/^Your device's time zone/);
  });
});

describe('field-side display helpers (SPK-SCHED-008, SPK-UX-007)', () => {
  it('formatClock shows the time in the facility zone, not the device zone', () => {
    // 16:00 UTC on 24 Oct 2026 is 9:00 AM in Los Angeles (PDT); US staff read a 12-hour clock
    // (tour issue 2-7).
    expect(formatClock('2026-10-24T16:00:00.000Z', 'America/Los_Angeles')).toBe('9:00 AM');
    expect(formatClock('2026-10-24T16:00:00.000Z', 'UTC')).toBe('4:00 PM');
  });

  it('tour issue 4 (SPK-SCHED-008): formatInstant names a US facility zone as staff read it, never "GMT-8"', () => {
    // 03:00 UTC on 12 Dec 2026 is 19:00 the evening before in Los Angeles (PST).
    expect(formatInstant('2026-12-12T03:00:00.000Z', 'America/Los_Angeles')).toBe(
      'Fri, Dec 11, 7:00 PM PST',
    );
    expect(formatInstant('2026-10-24T16:00:00.000Z', 'America/Los_Angeles')).toBe(
      'Sat, Oct 24, 9:00 AM PDT',
    );
  });

  it('tour issue 2-7 (SPK-UX-010): times read month first on a 12-hour clock, as US staff read them, never "Fri 18 Dec, 19:00"', () => {
    expect(formatInstant('2026-12-19T03:00:00.000Z', 'America/Los_Angeles')).toBe(
      'Fri, Dec 18, 7:00 PM PST',
    );
    expect(
      formatRange('2026-12-12T16:00:00.000Z', '2026-12-12T17:30:00.000Z', 'America/Los_Angeles'),
    ).toBe('Sat, Dec 12, 8:00 AM PST to 9:30 AM');
  });

  it('initialsOf takes the first and last name initials, decorative beside the written name', () => {
    expect(initialsOf('Alex Rivera')).toBe('AR');
    expect(initialsOf('Maya Ada Okafor')).toBe('MO');
    expect(initialsOf('Cher')).toBe('C');
    expect(initialsOf('  ')).toBe('?');
  });
});
