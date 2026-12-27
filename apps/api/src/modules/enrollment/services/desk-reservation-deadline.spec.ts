import { describe, expect, it } from 'vitest';
import { DEFAULT_ENROLLMENT_POLICY } from '../enrollment.policy';
import { closingInstant, deskPayBy, deskReminderAt } from './desk-reservation-deadline';

const LA = 'America/Los_Angeles';
const policy = DEFAULT_ENROLLMENT_POLICY.deskReservation;
const weekdays = (closesAt: string, days = [0, 1, 2, 3, 4, 5, 6]) =>
  days.map((weekday) => ({ weekday, closesAt }));

// Monday 2 November 2026, 07:00 in Los Angeles (PST, UTC-8).
const now = new Date('2026-11-02T15:00:00Z');
const payBy = (input: Partial<Parameters<typeof deskPayBy>[0]> = {}) =>
  deskPayBy({
    now,
    timezone: LA,
    hours: [],
    firstSessionStart: null,
    policy,
    ...input,
  }).toISOString();

describe('SPK-REG-006, SPK-PAY-012: until when an unpaid place is kept', () => {
  it('keeps it until 21:00 facility time the next day when no hours are recorded', () => {
    expect(payBy()).toBe('2026-11-04T05:00:00.000Z');
  });

  it('uses the recorded closing time, the latest window of the day', () => {
    const hours = [
      { weekday: 2, closesAt: '12:00:00' },
      { weekday: 2, closesAt: '22:30:00' },
    ];
    expect(payBy({ hours })).toBe('2026-11-04T06:30:00.000Z');
  });

  it('goes to the next day the facility is open when it is closed the next day', () => {
    // Closed on Tuesday: Wednesday 20:00.
    expect(payBy({ hours: weekdays('20:00', [0, 1, 3, 4, 5, 6]) })).toBe(
      '2026-11-05T04:00:00.000Z',
    );
  });

  it('is never later than 24 hours before the first session', () => {
    // First session Tuesday 17:00: the place is kept until Monday 17:00.
    expect(payBy({ firstSessionStart: new Date('2026-11-04T01:00:00Z') })).toBe(
      '2026-11-03T01:00:00.000Z',
    );
  });

  it('a program that starts sooner: until closing time today', () => {
    // First session tomorrow at 07:30, so the 24 hours are up in half an hour.
    expect(payBy({ firstSessionStart: new Date('2026-11-03T15:30:00Z') })).toBe(
      '2026-11-03T05:00:00.000Z',
    );
  });

  it('a program that starts sooner: one hour when the facility closes before that', () => {
    const late = new Date('2026-11-03T04:40:00Z'); // 20:40 Monday
    expect(payBy({ now: late, firstSessionStart: new Date('2026-11-03T17:00:00Z') })).toBe(
      '2026-11-03T05:40:00.000Z',
    );
  });

  it('never past the start of the first session', () => {
    expect(payBy({ firstSessionStart: new Date('2026-11-02T15:20:00Z') })).toBe(
      '2026-11-02T15:20:00.000Z',
    );
    expect(payBy({ firstSessionStart: new Date('2026-11-02T18:00:00Z') })).toBe(
      '2026-11-02T18:00:00.000Z',
    );
  });

  it('SPK-SCHED-008: closing time is the facility wall clock across a daylight-saving change', () => {
    // Saturday 31 October 2026, 12:00 PDT; clocks go back on Sunday.
    expect(payBy({ now: new Date('2026-10-31T19:00:00Z') })).toBe('2026-11-02T05:00:00.000Z');
    expect(closingInstant(LA, '2026-11-01', weekdays('24:00'), '21:00')?.toISOString()).toBe(
      '2026-11-02T08:00:00.000Z',
    );
  });
});

describe('SPK-REG-006, SPK-COMMS-002: when a family is reminded of an unpaid place', () => {
  const remindAt = (hoursAhead: number, over: Partial<typeof policy> = {}) =>
    deskReminderAt(now, new Date(now.getTime() + hoursAhead * 3_600_000), { ...policy, ...over });
  const hoursFromNow = (at: Date | null) => at && (at.getTime() - now.getTime()) / 3_600_000;

  it('a day before the deadline', () => {
    expect(hoursFromNow(remindAt(38))).toBe(14);
  });

  it('three hours before when the deadline is within a day', () => {
    expect(hoursFromNow(remindAt(20))).toBe(17);
    // A day before would be only minutes after reserving.
    expect(hoursFromNow(remindAt(24.5))).toBe(21.5);
  });

  it('not at all when the place is kept for a few hours only: the first notice just said it', () => {
    expect(remindAt(3.5)).toBeNull();
    expect(remindAt(1)).toBeNull();
  });

  it('the hours are the owner’s settings, and 0 sends none', () => {
    expect(hoursFromNow(remindAt(38, { reminderHoursBefore: 12 }))).toBe(26);
    expect(remindAt(38, { reminderHoursBefore: 0 })).toBeNull();
    expect(remindAt(20, { shortReminderHoursBefore: 0 })).toBeNull();
  });
});
