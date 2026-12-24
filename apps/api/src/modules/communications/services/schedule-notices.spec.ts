import { newId, type EventDetails, type EventPayload } from '@sportspark/contracts';
import { describe, expect, it } from 'vitest';
import type { EventChanged } from '../../scheduling';
import { describe as describeNotice, noticeKindFor, when, where } from './schedule-text';

type Payload = EventPayload<typeof EventChanged>;

const details = (overrides: Partial<EventDetails> = {}): EventDetails => ({
  title: 'U10 game',
  kind: 'game',
  scheduledStart: '2026-11-07T18:00:00.000Z',
  scheduledEnd: '2026-11-07T19:00:00.000Z',
  timezone: 'America/Los_Angeles',
  facilityId: newId(),
  resources: [{ id: newId(), name: 'Pitch 1' }],
  status: 'published',
  ...overrides,
});

const payload = (overrides: Partial<Payload>): Payload => ({
  eventId: newId(),
  facilityId: newId(),
  change: 'moved',
  before: details(),
  after: details({
    scheduledStart: '2026-11-07T19:00:00.000Z',
    scheduledEnd: '2026-11-07T20:00:00.000Z',
  }),
  sourceType: 'fixture',
  sourceId: newId(),
  seriesId: null,
  commitments: [],
  publicationId: null,
  closureId: null,
  reason: null,
  ...overrides,
});

describe('schedule notice composition (SPK-COMMS-002, SPK-COMMS-005)', () => {
  it('maps scheduling changes to notice kinds; drafts never produce customer notices (SPK-SCHED-005)', () => {
    expect(noticeKindFor(payload({ change: 'created', before: null }))).toBe('schedule_published');
    expect(
      noticeKindFor(payload({ change: 'published', before: details({ status: 'draft' }) })),
    ).toBe('schedule_published');
    expect(noticeKindFor(payload({ change: 'moved' }))).toBe('schedule_changed');
    expect(noticeKindFor(payload({ change: 'resource_changed' }))).toBe('schedule_changed');
    // a new name, or the space it already had: nothing a family needs to hear
    const now = details();
    expect(
      noticeKindFor(
        payload({ change: 'updated', before: now, after: { ...now, title: 'U10 final' } }),
      ),
    ).toBeNull();
    expect(
      noticeKindFor(payload({ change: 'resource_changed', before: now, after: now })),
    ).toBeNull();
    expect(
      noticeKindFor(
        payload({
          change: 'resource_changed',
          before: now,
          after: { ...now, resources: [{ id: newId(), name: 'Pitch 2' }] },
        }),
      ),
    ).toBe('schedule_changed');
    expect(
      noticeKindFor(payload({ change: 'canceled', after: details({ status: 'canceled' }) })),
    ).toBe('cancellation');
    expect(
      noticeKindFor(
        payload({ change: 'created', before: null, after: details({ status: 'draft' }) }),
      ),
    ).toBeNull();
    expect(
      noticeKindFor(
        payload({
          change: 'moved',
          before: details({ status: 'draft' }),
          after: details({ status: 'draft' }),
        }),
      ),
    ).toBeNull();
    expect(
      noticeKindFor(
        payload({
          change: 'canceled',
          before: details({ status: 'draft' }),
          after: details({ status: 'canceled' }),
        }),
      ),
    ).toBeNull();
  });

  it('shows old and new practical details in facility-local time (SPK-COMMS-005, SPK-SCHED-008)', () => {
    const p = payload({ reason: 'Referee availability' });
    const text = describeNotice('schedule_changed', p);
    expect(text.title).toBe('Schedule changed: U10 game');
    expect(text.body).toContain('Was: Sat, Nov 7, 10:00 AM to 11:00 AM at Pitch 1.');
    expect(text.body).toContain('Now: Sat, Nov 7, 11:00 AM to 12:00 PM at Pitch 1.');
    expect(text.body).toContain('Reason: Referee availability');
    // SPK-CAP-003: the answers were about the old time of the game, so players are asked again;
    // not when only the field changed, nor for an activity nobody answers for.
    const again = 'Players: please answer again whether you can play.';
    expect(text.body).toContain(again);
    const fieldOnly = payload({
      change: 'resource_changed',
      after: details({ resources: [{ id: newId(), name: 'Pitch 2' }] }),
    });
    expect(describeNotice('schedule_changed', fieldOnly).body).not.toContain(again);
    const session = payload({ sourceType: 'offering' });
    expect(describeNotice('schedule_changed', session).body).not.toContain(again);
    const canceled = describeNotice('cancellation', payload({ change: 'canceled', after: null }));
    expect(canceled.title).toBe('Canceled: U10 game');
    expect(canceled.body).toContain('has been canceled');
    // SPK-FIX-002: a postponed game is still to be played, so nobody reads that it was canceled
    const postponed = describeNotice(
      'cancellation',
      payload({ change: 'canceled', after: null, reason: 'Rain' }),
      { waitsForDate: true },
    );
    expect(postponed.title).toBe('Postponed: U10 game');
    expect(postponed.body).toBe(
      'U10 game on Sat, Nov 7, 10:00 AM to 11:00 AM at Pitch 1 is postponed. You will be told when it has a new date. Reason: Rain',
    );
    // SPK-CAP-003: a postponed game that gets its new date asks again; a first date does not
    const published = payload({ change: 'created', before: null });
    expect(describeNotice('schedule_published', published, { hasNewDate: true }).body).toBe(
      `U10 game is scheduled for Sat, Nov 7, 11:00 AM to 12:00 PM at Pitch 1. ${again}`,
    );
    expect(describeNotice('schedule_published', published).body).not.toContain(again);
    expect(when(null)).toBe('an unknown time');
    expect(where(details({ resources: [] }))).toBe('an unassigned space');
  });
});
