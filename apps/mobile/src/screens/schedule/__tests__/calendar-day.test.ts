/**
 * Handoff M 1h Calendar, the day model (INTERACTIONS 1h row 2 and "Screen states"; SPK-YOUTH-007).
 */
import { calendarItem, FACILITY, LA } from '../../../features/today/__tests__/fixtures';
import { sessionEntry, type TodayEntry } from '../../../features/today/entries';
import {
  blockKeyOf,
  dayBlocks,
  dayHeading,
  emptyRunLine,
  junctures,
  placeOf,
  withSpaceName,
  type Who,
} from '../calendar-day';

type Item = Parameters<typeof sessionEntry>[0];

function entry(id: string, start: string, end: string, place: string | null, personId = 'p1') {
  return sessionEntry(calendarItem({ id, start, end, place, personId }) as Item);
}

const who: Record<string, Who> = {
  p1: { name: 'Maya', self: false },
  p2: { name: 'Leo', self: false },
  me: { name: 'You', self: true },
};
const whoOf = (e: TodayEntry) => who[e.type === 'session' ? e.item.personId : 'p1'] as Who;
const zone = () => LA;

describe('handoff M 1h: days and empty runs', () => {
  const days = ['2026-11-16', '2026-11-17', '2026-11-18', '2026-11-19', '2026-11-20'];
  const one = entry('a', '2026-11-18T17:00:00Z', '2026-11-18T18:00:00Z', null);

  it('collapses each run of empty days into one block keyed by its first day', () => {
    const blocks = dayBlocks(days, new Map([['2026-11-18', [one]]]));
    expect(blocks.map((b) => [b.kind, b.key])).toEqual([
      ['empty', '2026-11-16'],
      ['day', '2026-11-18'],
      ['empty', '2026-11-19'],
    ]);
    expect(blockKeyOf(blocks, '2026-11-17')).toBe('2026-11-16');
    expect(blockKeyOf(blocks, '2026-11-20')).toBe('2026-11-19');
  });

  it('says a run in one line, and names today and tomorrow', () => {
    expect(emptyRunLine(['2026-11-23', '2026-11-24'])).toBe('Mon 23 – Tue 24 · nothing scheduled');
    expect(emptyRunLine(['2026-11-23'])).toBe('Mon 23 · nothing scheduled');
    expect(dayHeading('2026-11-21', '2026-11-21', '2026-11-22')).toBe('Today · Saturday 21');
    expect(dayHeading('2026-11-22', '2026-11-21', '2026-11-22')).toBe('Tomorrow · Sunday 22');
    expect(dayHeading('2026-11-23', '2026-11-21', '2026-11-22')).toBe('Monday 23');
  });
});

describe('handoff M 1h row 2: back to back and clashes (SPK-YOUTH-007)', () => {
  // 9:00 to 10:00 and 10:30 to 11:15 in Los Angeles.
  const game = entry('a', '2026-11-21T17:00:00Z', '2026-11-21T18:00:00Z', 'Field 2', 'p1');
  const skills = entry('b', '2026-11-21T18:30:00Z', '2026-11-21T19:15:00Z', 'Indoor court 1', 'p2');

  it('under 45 minutes between two named, different spaces is back to back, naming both', () => {
    expect(junctures([skills, game], whoOf, zone)).toEqual([
      expect.objectContaining({
        kind: 'back-to-back',
        sentence: 'Maya finishes at 10:00 AM on Field 2. Leo starts at 10:30 AM on Indoor court 1.',
      }),
    ]);
  });

  it('handoff M 1h: a recorded walk between the two spaces ends the sentence; none recorded adds nothing', () => {
    const asked: string[][] = [];
    const walkOf = (first: TodayEntry, second: TodayEntry) => {
      asked.push([first.id, second.id]);
      return 4;
    };
    expect(junctures([skills, game], whoOf, zone, walkOf)).toEqual([
      expect.objectContaining({
        kind: 'back-to-back',
        sentence:
          'Maya finishes at 10:00 AM on Field 2. Leo starts at 10:30 AM on Indoor court 1, a 4 min walk.',
        walkMinutes: 4,
      }),
    ]);
    // Asked once, in the order of the day: from the earlier space to the later one.
    expect(asked).toEqual([['a', 'b']]);
    expect(junctures([skills, game], whoOf, zone, () => null)[0]).toEqual(
      expect.objectContaining({
        sentence: 'Maya finishes at 10:00 AM on Field 2. Leo starts at 10:30 AM on Indoor court 1.',
        walkMinutes: null,
      }),
    );
  });

  it('a clash never carries a walk time', () => {
    const overlap = entry('g', '2026-11-21T17:30:00Z', '2026-11-21T18:30:00Z', 'Court', 'p2');
    expect(junctures([game, overlap], whoOf, zone, () => 4)[0]).toEqual(
      expect.objectContaining({ kind: 'clash', walkMinutes: null }),
    );
  });

  it('the account holder reads in the second person', () => {
    const mine = entry('c', '2026-11-21T18:30:00Z', '2026-11-21T19:00:00Z', 'Court', 'me');
    expect(junctures([game, mine], whoOf, zone)[0]?.sentence).toBe(
      'Maya finishes at 10:00 AM on Field 2. You start at 10:30 AM on Court.',
    );
  });

  it('45 minutes apart, the same space, or a space not named is not called out', () => {
    const later = entry('d', '2026-11-21T18:45:00Z', '2026-11-21T19:15:00Z', 'Court', 'p2');
    const same = entry('e', '2026-11-21T18:10:00Z', '2026-11-21T19:00:00Z', 'Field 2', 'p2');
    const unnamed = entry('f', '2026-11-21T18:10:00Z', '2026-11-21T19:00:00Z', null, 'p2');
    expect(junctures([game, later], whoOf, zone)).toEqual([]);
    expect(junctures([game, same], whoOf, zone)).toEqual([]);
    expect(junctures([game, unnamed], whoOf, zone)).toEqual([]);
  });

  it('SPK-YOUTH-007 (tour issue 2-1): two children in the same session are not a clash; another class at the same time still is', () => {
    // Leo and Maya in one Little Kickers session on Court 1: the calendar has an item for each.
    const maya = entry('enrollment:m:s', '2026-11-21T17:00:00Z', '2026-11-21T17:45:00Z', 'Court 1');
    const leo = sessionEntry(
      calendarItem({
        id: 'enrollment:l:s',
        start: '2026-11-21T17:00:00.000Z',
        end: '2026-11-21T17:45:00.000Z',
        place: 'Court 1',
        personId: 'p2',
      }) as Item,
    );
    expect(junctures([maya, leo], whoOf, zone)).toEqual([]);
    const other = sessionEntry(
      calendarItem({
        id: 'enrollment:o:t',
        sessionId: '01a26982-0000-7000-8000-00000000c0de',
        start: '2026-11-21T17:00:00.000Z',
        end: '2026-11-21T17:45:00.000Z',
        place: 'Court 2',
        personId: 'p2',
      }) as Item,
    );
    expect(junctures([maya, other], whoOf, zone).map((j) => j.kind)).toEqual(['clash']);
  });

  it('an overlap is a clash, whatever the spaces', () => {
    const overlap = entry('g', '2026-11-21T17:30:00Z', '2026-11-21T18:30:00Z', 'Court', 'p2');
    expect(junctures([game, overlap], whoOf, zone)).toEqual([
      expect.objectContaining({
        kind: 'clash',
        sentence: 'Maya is on Field 2 until 10:00 AM, but Leo starts at 9:30 AM on Court.',
      }),
    ]);
  });
});

describe('family walkthrough: a Calendar row names the space as Home does', () => {
  const COURT_2 = '0192f1a0-0000-7000-8000-00000000b702';
  const wayfindings = new Map([
    [
      FACILITY,
      {
        facilityId: FACILITY,
        gates: [],
        spaces: [{ resourceId: COURT_2, name: 'Court 2', gateId: null, gateRevision: null }],
        walkTimes: [],
        availableActions: [],
      },
    ],
  ]);

  it('a session placed on one space by id is named by that space ("Court 2"), not the offering\'s "Court"', () => {
    const item = sessionEntry(calendarItem({ place: 'Court', spaceResourceId: COURT_2 }) as Item);
    expect(placeOf(withSpaceName(item, wayfindings))).toBe('Court 2');
  });

  it('a label naming the same space, or a space not recorded, is kept as it is', () => {
    const same = sessionEntry(
      calendarItem({ place: 'Court 2 · Indoor', spaceResourceId: COURT_2 }) as Item,
    );
    expect(withSpaceName(same, wayfindings)).toBe(same);
    const unknown = sessionEntry(calendarItem({ place: 'Court', spaceResourceId: null }) as Item);
    expect(placeOf(withSpaceName(unknown, wayfindings))).toBe('Court');
  });
});
