/** SPK-CAT-002, SPK-SCHED-008: the dates of a program's sessions in the facility's time zone. */
import { describe, expect, it } from 'vitest';
import { MAX_SESSIONS_AT_ONCE, planSessions } from '../session-dates';

const base = {
  firstDate: '2027-03-09',
  startTime: '17:00',
  endTime: '18:00',
  timeZone: 'America/Los_Angeles',
  weekly: null,
};

describe('planSessions', () => {
  it('SPK-SCHED-008: weekly sessions keep their wall-clock time across the clock change', () => {
    const plan = planSessions({ ...base, weekly: { weekdays: ['2', '4'], until: '2027-03-18' } });
    expect(plan.sessions).toEqual([
      // standard time: 17:00 is 01:00 UTC on the next day
      {
        date: '2027-03-09',
        scheduledStart: '2027-03-10T01:00:00.000Z',
        scheduledEnd: '2027-03-10T02:00:00.000Z',
      },
      {
        date: '2027-03-11',
        scheduledStart: '2027-03-12T01:00:00.000Z',
        scheduledEnd: '2027-03-12T02:00:00.000Z',
      },
      // the clocks went forward on 14 March: 17:00 is midnight UTC now
      {
        date: '2027-03-16',
        scheduledStart: '2027-03-17T00:00:00.000Z',
        scheduledEnd: '2027-03-17T01:00:00.000Z',
      },
      {
        date: '2027-03-18',
        scheduledStart: '2027-03-19T00:00:00.000Z',
        scheduledEnd: '2027-03-19T01:00:00.000Z',
      },
    ]);
  });

  it('SPK-SCHED-008: a time the clocks skip has no session that day and is named; a repeated time takes the first', () => {
    const spring = planSessions({
      ...base,
      firstDate: '2027-03-07',
      startTime: '02:30',
      endTime: '03:30',
      weekly: { weekdays: ['0'], until: '2027-03-21' },
    });
    expect(spring.sessions.map((s) => s.date)).toEqual(['2027-03-07', '2027-03-21']);
    expect(spring.skipped).toHaveLength(1);
    expect(spring.skipped[0]).toContain('14');
    const autumn = planSessions({
      ...base,
      firstDate: '2027-11-07',
      startTime: '01:30',
      endTime: '03:00',
    });
    expect(autumn.sessions[0]?.scheduledStart).toBe('2027-11-07T08:30:00.000Z');
  });

  it('SPK-CAT-002: an incomplete or impossible plan says which field is missing and plans nothing', () => {
    expect(planSessions({ ...base, firstDate: '', startTime: '', endTime: '' }).errors).toEqual({
      firstDate: 'Enter the date of the first session.',
      startTime: 'Enter the start time.',
      endTime: 'Enter the end time.',
    });
    expect(planSessions({ ...base, endTime: '16:00' }).errors.endTime).toMatch(/after it starts/);
    expect(planSessions({ ...base, weekly: { weekdays: [], until: '2027-03-01' } }).errors).toEqual(
      {
        weekdays: 'Choose at least one day.',
        until: 'The last date must not be before the first.',
      },
    );
    expect(
      planSessions({ ...base, weekly: { weekdays: ['1'], until: '2027-03-12' } }).errors.until,
    ).toMatch(/None of the chosen days/);
  });

  it('SPK-SCHED-008: a late session ends on the next day', () => {
    const plan = planSessions({ ...base, startTime: '22:30', endTime: '00:00' });
    expect(plan.sessions).toEqual([
      {
        date: '2027-03-09',
        scheduledStart: '2027-03-10T06:30:00.000Z',
        scheduledEnd: '2027-03-10T08:00:00.000Z',
      },
    ]);
  });

  it('a plan longer than one command takes is not cut off silently', () => {
    const plan = planSessions({
      ...base,
      weekly: { weekdays: ['0', '1', '2', '3', '4', '5', '6'], until: '2027-12-31' },
    });
    expect(plan.sessions.length).toBe(MAX_SESSIONS_AT_ONCE + 1);
  });
});
