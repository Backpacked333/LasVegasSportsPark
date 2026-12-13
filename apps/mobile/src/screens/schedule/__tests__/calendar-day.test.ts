/**
 * Handoff M 1h Calendar, the day model (INTERACTIONS 1h row 2 and "Screen states"; SPK-YOUTH-007).
 */
import { calendarItem, LA } from '../../../features/today/__tests__/fixtures';
import { sessionEntry, type TodayEntry } from '../../../features/today/entries';
import {
  blockKeyOf,
  dayBlocks,
  dayHeading,
  emptyRunLine,
  junctures,
  type Who,
} from '../calendar-day';

type Item = Parameters<typeof sessionEntry>[0];

function entry(id: string, start: string, end: string, place: string | null, personId = 'p1') {
  return sessionEntry(calendarItem({ id, start, end, place, personId }) as Item);
}

const who: Record<string, Who> = {
  p1: { name: 'Maya', self: false, personId: 'p1' },
  p2: { name: 'Leo', self: false, personId: 'p2' },
  me: { name: 'You', self: true, personId: 'me' },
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

  it('family walkthrough (INTERACTIONS 1h row 2): one child going straight from one session to the next is not called out; only an overlap is', () => {
    // Maya: training on Field 1 north half until 9:00, then Junior Skills on Court from 9:00.
    const training = entry(
      't',
      '2026-11-21T16:00:00Z',
      '2026-11-21T17:00:00Z',
      'Field 1 north half',
    );
    const skills = entry('s', '2026-11-21T17:00:00Z', '2026-11-21T18:00:00Z', 'Court');
    expect(junctures([training, skills], whoOf, zone, () => 4)).toEqual([]);
    // Touching times are never a clash; a real overlap for the same child is.
    const overlapping = entry('o', '2026-11-21T16:45:00Z', '2026-11-21T17:30:00Z', 'Court');
    expect(junctures([training, overlapping], whoOf, zone)).toEqual([
      expect.objectContaining({
        kind: 'clash',
        sentence:
          'Maya is on Field 1 north half until 9:00 AM, but Maya starts at 8:45 AM on Court.',
      }),
    ]);
    // Two children at two spaces with no time between: the family is needed in two places.
    const leo = entry('l', '2026-11-21T17:00:00Z', '2026-11-21T18:00:00Z', 'Court', 'p2');
    expect(junctures([training, leo], whoOf, zone, () => 4).map((j) => j.kind)).toEqual([
      'back-to-back',
    ]);
  });
});
