import type { FamilyCalendarItem } from '@sportspark/contracts';
import { describe, expect, it } from 'vitest';
import { overlapsOf } from './family-calendar.service';

const item = (
  id: string,
  personId: string,
  start: string,
  end: string,
  sessionId: string | null = null,
): FamilyCalendarItem => ({
  id,
  personId,
  kind: 'session_booking',
  enrollmentId: null,
  sessionBookingId: id,
  bookingKind: 'session',
  offeringId: '01a16c09-0000-7000-8000-0000000000aa',
  sessionId,
  title: 'Activity',
  place: null,
  start,
  end,
  status: 'confirmed',
  facilityId: null,
  timezone: null,
});

describe('SPK-YOUTH-007 overlap highlighting', () => {
  it('flags every intersecting pair (half-open ranges) across the family', () => {
    const items = [
      item('a', 'p1', '2026-11-10T17:00:00.000Z', '2026-11-10T18:00:00.000Z'),
      item('b', 'p2', '2026-11-10T17:30:00.000Z', '2026-11-10T18:30:00.000Z'),
      item('c', 'p1', '2026-11-10T18:00:00.000Z', '2026-11-10T19:00:00.000Z'),
      item('d', 'p3', '2026-11-11T09:00:00.000Z', '2026-11-11T10:00:00.000Z'),
    ];
    expect(overlapsOf(items)).toEqual([
      {
        itemIds: ['a', 'b'],
        personIds: ['p1', 'p2'],
        start: '2026-11-10T17:30:00.000Z',
        end: '2026-11-10T18:00:00.000Z',
      },
      {
        itemIds: ['b', 'c'],
        personIds: ['p2', 'p1'],
        start: '2026-11-10T18:00:00.000Z',
        end: '2026-11-10T18:30:00.000Z',
      },
    ]);
  });

  it('reports nothing for back-to-back commitments', () => {
    expect(
      overlapsOf([
        item('a', 'p1', '2026-11-10T17:00:00.000Z', '2026-11-10T18:00:00.000Z'),
        item('b', 'p1', '2026-11-10T18:00:00.000Z', '2026-11-10T19:00:00.000Z'),
      ]),
    ).toEqual([]);
  });

  it('SPK-YOUTH-007 (tour issue 2-1): two children in the same session are one commitment, not an overlap', () => {
    const session = '01a16c09-0000-7000-8000-0000000000bb';
    const other = '01a16c09-0000-7000-8000-0000000000cc';
    expect(
      overlapsOf([
        item('maya', 'p1', '2026-11-10T17:00:00.000Z', '2026-11-10T17:45:00.000Z', session),
        item('leo', 'p2', '2026-11-10T17:00:00.000Z', '2026-11-10T17:45:00.000Z', session),
      ]),
    ).toEqual([]);
    // Another session at the same time is still highlighted.
    expect(
      overlapsOf([
        item('maya', 'p1', '2026-11-10T17:00:00.000Z', '2026-11-10T17:45:00.000Z', session),
        item('leo', 'p2', '2026-11-10T17:00:00.000Z', '2026-11-10T17:45:00.000Z', other),
      ]),
    ).toHaveLength(1);
  });
});
