/**
 * Tour issue 7 (S 2a): the household header counts the activities running now as well as those
 * starting within the hour, each once, so a family whose children are in a class that began
 * 30 minutes ago never reads "0 activities in the next hour".
 */
import { describe, expect, it } from 'vitest';
import {
  CHILD_1,
  CHILD_2,
  SESSION_1,
  SESSION_2,
  scanPerson,
  sessionActivity,
} from '../../../../features/operations/testing';
import { activitiesNowOrNextHour, deskClockWithPeriod, nowAndLater } from '../deskModel';

type People = Parameters<typeof activitiesNowOrNextHour>[0];

describe('activitiesNowOrNextHour (S 2a)', () => {
  // Both children are in the class from 16:00 to 17:00 UTC; a later one starts at 19:00.
  const people = [
    scanPerson(CHILD_1, 'Maya', 'child', 'household_member', [
      sessionActivity(SESSION_1, 'Little Kickers'),
      sessionActivity(SESSION_2, 'Mini kickers', '2026-10-24T19:00:00.000Z'),
    ]),
    scanPerson(CHILD_2, 'Leo', 'child', 'household_member', [
      sessionActivity(SESSION_1, 'Little Kickers'),
    ]),
  ] as unknown as People;

  it('counts a class running now once for the two children in it', () => {
    expect(activitiesNowOrNextHour(people, new Date('2026-10-24T16:30:00.000Z'))).toBe(1);
  });

  it('counts one starting within the hour, and none once all have ended or are later', () => {
    expect(activitiesNowOrNextHour(people, new Date('2026-10-24T15:15:00.000Z'))).toBe(1);
    expect(activitiesNowOrNextHour(people, new Date('2026-10-24T17:30:00.000Z'))).toBe(0);
    expect(activitiesNowOrNextHour(people, new Date('2026-10-24T18:10:00.000Z'))).toBe(1);
  });
});

describe('now and later today at the desk (tour issue 2-4, SPK-SCHED-008)', () => {
  // 12:55 to 1:40 AM, 9:00 to 10:00 AM and 4:00 to 5:00 PM in Los Angeles; the desk at 1:09 AM.
  const night = {
    scheduledStart: '2026-12-12T08:55:00.000Z',
    scheduledEnd: '2026-12-12T09:40:00.000Z',
  };
  const morning = {
    scheduledStart: '2026-12-12T17:00:00.000Z',
    scheduledEnd: '2026-12-12T18:00:00.000Z',
  };
  const afternoon = {
    scheduledStart: '2026-12-13T00:00:00.000Z',
    scheduledEnd: '2026-12-13T01:00:00.000Z',
  };

  it('at 1:09 AM the 9:00 AM and 4:00 PM sessions are later today, not now; at 1:43 AM nothing runs now', () => {
    expect(nowAndLater([afternoon, morning, night], new Date('2026-12-12T09:09:00.000Z'))).toEqual({
      now: [night],
      later: [morning, afternoon],
    });
    expect(nowAndLater([afternoon, morning, night], new Date('2026-12-12T09:43:00.000Z'))).toEqual({
      now: [],
      later: [morning, afternoon],
    });
    // Within the hour of its start a session is "now".
    expect(nowAndLater([morning], new Date('2026-12-12T16:15:00.000Z')).now).toEqual([morning]);
  });

  it('a later time carries AM or PM on the facility clock', () => {
    expect(deskClockWithPeriod(afternoon.scheduledStart, 'America/Los_Angeles')).toBe('4:00 PM');
    expect(deskClockWithPeriod(morning.scheduledStart, 'America/Los_Angeles')).toBe('9:00 AM');
  });
});
