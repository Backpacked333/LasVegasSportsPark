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
import { activitiesNowOrNextHour } from '../deskModel';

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
