/**
 * Tour issue 2-8 (S 1b timeline rail, S 3a drawer; SPK-UX-010): the kind is said once in a
 * start's heading, and a pitch whose every check is ticked but which nobody marked ready says
 * so, instead of "Not ready · 4 of 4 checks".
 */
import { describe, expect, it } from 'vitest';
import { fieldCheck, kindHeading } from '../start-checks';
import type { ScheduledEvent } from '../today-model';
import { scheduledEvent } from './fixtures';

const event = (kind: ScheduledEvent['kind'], minutes: number, format: string | null = null) =>
  ({
    ...scheduledEvent(
      'e-1',
      '2026-10-24T21:00:00.000Z',
      new Date(Date.parse('2026-10-24T21:00:00.000Z') + minutes * 60_000).toISOString(),
    ),
    kind,
    format,
  }) as unknown as ScheduledEvent;

describe('kindHeading (tour issue 2-8)', () => {
  it('SPK-UX-010: says the kind once: "Rental · 90 min", "Program", "League · 5v5", "League · Practice"', () => {
    expect(kindHeading('Rental', event('rental', 90))).toBe('Rental · 90 min');
    expect(kindHeading('Program', event('session', 60))).toBe('Program');
    expect(kindHeading('League', event('game', 90, '5v5'))).toBe('League · 5v5');
    expect(kindHeading('League', event('practice', 60))).toBe('League · Practice');
    expect(kindHeading('Drop-in', event('pickup', 60))).toBe('Drop-in');
  });
});

describe('the Field check (tour issue 2-8)', () => {
  const progress = (done: number) => ({ ready: false, done, total: 4 });
  const field = (done: number) => ({
    restrictions: [],
    known: true,
    preparation: { known: true, pitchName: 'Field 1', progress: progress(done), urgent: false },
  });

  it('every check done but not marked ready says so; part done counts the checks done', () => {
    expect(fieldCheck(field(4)).value).toBe('Not ready · all checks done, not marked ready yet');
    expect(fieldCheck(field(2)).value).toBe('Not ready · 2 of 4 checks done');
  });
});
