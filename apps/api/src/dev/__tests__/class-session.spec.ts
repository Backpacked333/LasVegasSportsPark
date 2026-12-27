import { describe, expect, it } from 'vitest';
import { classSessionEnd } from '../demo/staff-today';

/**
 * Tour issue 4-7 (SPK-SCHED-001): every fresh `pnpm demo --at 10:20` printed "Not created: the
 * class session on the court (RESOURCE_CONFLICT)". The desk family's Junior Skills is placed on
 * the court at the quarter hour 75 minutes after the clock when the front-desk stage runs; the
 * busy hour's extra class runs an hour from the quarter hour 25 minutes after the clock when its
 * own stage runs. With the demo clock moving while the seed runs, a few minutes between the two
 * stages put the class's last quarter hour over Junior Skills' start. The class now ends where the
 * next activity booked on the court starts.
 */
describe('the extra class session on the court (tour issue 4-7)', () => {
  const court = 'court';
  const event = (start: string, end: string, over: { status?: string; on?: string } = {}) => ({
    scheduledStart: start,
    scheduledEnd: end,
    status: over.status ?? 'published',
    resourceIds: [over.on ?? court],
  });
  // Seeded at 10:20 AM: Junior Skills at 11:45; the busy hour's stage ran at 10:23 (T0 10:45).
  const juniorSkills = event('2026-12-12T19:45:00.000Z', '2026-12-12T20:45:00.000Z');
  const start = '2026-12-12T19:00:00.000Z';
  const end = '2026-12-12T20:00:00.000Z';

  it('SPK-SCHED-001: ends where the next activity on the court starts, so it never overlaps it', () => {
    expect(classSessionEnd([juniorSkills], court, start, end)).toBe(juniorSkills.scheduledStart);
  });

  it('SPK-SCHED-001: keeps its hour when nothing else is booked on the court in it', () => {
    expect(classSessionEnd([], court, start, end)).toBe(end);
    // Another space, a canceled booking, or one that starts after the hour do not shorten it.
    expect(
      classSessionEnd(
        [
          event('2026-12-12T19:30:00.000Z', '2026-12-12T20:30:00.000Z', { on: 'field' }),
          event('2026-12-12T19:30:00.000Z', '2026-12-12T20:30:00.000Z', { status: 'canceled' }),
          event(end, '2026-12-12T21:00:00.000Z'),
        ],
        court,
        start,
        end,
      ),
    ).toBe(end);
  });

  it('SPK-SCHED-001: is never cut below half an hour (the scheduling module then decides)', () => {
    const soon = event('2026-12-12T19:15:00.000Z', '2026-12-12T20:15:00.000Z');
    expect(classSessionEnd([soon], court, start, end)).toBe(end);
  });
});
