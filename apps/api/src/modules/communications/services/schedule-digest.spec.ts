import { newId, type EventDetails } from '@sportspark/contracts';
import { describe, expect, it } from 'vitest';
import {
  DIGEST_LINES,
  describeTogether,
  digestItems,
  digestKey,
  type DigestItem,
} from './schedule-digest';
import { describePublication } from './schedule-text';

const details = (day: number, over: Partial<EventDetails> = {}): EventDetails => ({
  title: 'Lions vs Tigers',
  kind: 'game',
  scheduledStart: `2026-11-${String(day).padStart(2, '0')}T18:00:00.000Z`,
  scheduledEnd: `2026-11-${String(day).padStart(2, '0')}T19:00:00.000Z`,
  timezone: 'America/Los_Angeles',
  facilityId: newId(),
  resources: [{ id: newId(), name: 'Field 2' }],
  status: 'published',
  ...over,
});
const base = { commitments: [], revision: 1, sourceType: null, sourceId: null };
const added = (day: number, over: Partial<EventDetails> = {}) =>
  ({
    ...base,
    eventId: newId(),
    change: 'created',
    before: null,
    after: details(day, over),
  }) as const;
const moved = (from: number, to: number) =>
  ({
    ...base,
    eventId: newId(),
    change: 'moved',
    before: details(from),
    after: details(to, { resources: [{ id: newId(), name: 'Field 3' }] }),
  }) as const;
const canceled = (day: number) =>
  ({
    ...base,
    eventId: newId(),
    change: 'canceled',
    before: details(day),
    after: null,
  }) as const;
const read = (changes: Parameters<typeof digestItems>[0], reason: string | null = null) =>
  describeTogether(digestItems(changes), reason);

describe('one message for a published schedule (SPK-COMMS-002, SPK-COMMS-005)', () => {
  it('says how many games, the first date and every game in order of time', () => {
    expect(read([added(14), added(7), added(21)])).toEqual({
      title: 'New on your schedule: 3 games, first Sat, Nov 7, 10:00 AM',
      body: [
        'Lions vs Tigers, Sat, Nov 7, 10:00 AM to 11:00 AM at Field 2',
        'Lions vs Tigers, Sat, Nov 14, 10:00 AM to 11:00 AM at Field 2',
        'Lions vs Tigers, Sat, Nov 21, 10:00 AM to 11:00 AM at Field 2',
        '',
        'Times can still change. The app always shows the current schedule.',
      ].join('\n'),
    });
  });

  it('calls them activities when they are not all games', () => {
    expect(read([added(7), added(14, { kind: 'practice' })]).title).toBe(
      'New on your schedule: 2 activities, first Sat, Nov 7, 10:00 AM',
    );
  });

  it('puts what was called off or moved before what was added, with old and new details', () => {
    const { title, body } = read([added(7), moved(14, 15), canceled(21)], 'Rain');
    expect(title).toBe('Canceled: Lions vs Tigers, Sat, Nov 21, 10:00 AM. Also 1 changed, 1 added');
    expect(body.split('\n')).toEqual([
      'Canceled: Lions vs Tigers, Sat, Nov 21, 10:00 AM to 11:00 AM at Field 2',
      'Changed: Lions vs Tigers. Was Sat, Nov 14, 10:00 AM to 11:00 AM at Field 2. Now Sun, Nov 15, 10:00 AM to 11:00 AM at Field 3',
      'Added: Lions vs Tigers, Sat, Nov 7, 10:00 AM to 11:00 AM at Field 2',
      '',
      'Reason: Rain',
      '',
      'Times can still change. The app always shows the current schedule.',
    ]);
  });

  it('says so when a whole series is called off', () => {
    expect(read([canceled(7), canceled(14)]).title).toBe(
      'Canceled: 2 games, first Sat, Nov 7, 10:00 AM',
    );
  });

  it('SPK-COMMS-005: the title says what is off, beside whatever else changed', () => {
    expect(read([canceled(7), canceled(14), added(21)]).title).toBe(
      'Canceled: 2 games, first Sat, Nov 7, 10:00 AM. Also 1 added',
    );
    expect(read([moved(7, 8), added(21)]).title).toBe('Schedule changed: 1 changed, 1 added');
    // A long name is shortened, never the date or the rest.
    const long = { ...canceled(7), before: details(7, { title: 'x'.repeat(200) }) };
    const { title } = read([long, added(21)]);
    expect(title.length).toBeLessThanOrEqual(200);
    expect(title).toMatch(/^Canceled: x+…, Sat, Nov 7, 10:00 AM\. Also 1 added$/);
  });

  it('SPK-FIX-002: games that wait for a new date are postponed, not canceled', () => {
    const waiting = (day: number) => ({
      ...digestItems([{ ...canceled(day), sourceType: 'fixture', sourceId: newId() }])[0]!,
      facts: { waitsForDate: true },
    });
    const all = describeTogether([waiting(7), waiting(14)], 'Rain');
    expect(all.title).toBe('Postponed: 2 games, first Sat, Nov 7, 10:00 AM');
    expect(all.body).toContain('You will be told when a postponed game has a new date.');
    expect(all.body).not.toContain('Canceled');

    const mixed = describeTogether([waiting(7), ...digestItems([canceled(14)])], null);
    expect(mixed.title).toBe('Schedule changed: 1 postponed, 1 canceled');
    expect(mixed.body.split('\n').slice(0, 2)).toEqual([
      'Postponed: Lions vs Tigers, Sat, Nov 7, 10:00 AM to 11:00 AM at Field 2',
      'Canceled: Lions vs Tigers, Sat, Nov 14, 10:00 AM to 11:00 AM at Field 2',
    ]);
  });

  it('SPK-CAP-003: moved games ask their players once to answer again', () => {
    const game = { sourceType: 'fixture', sourceId: newId() };
    const { body } = read([
      { ...moved(7, 8), ...game },
      { ...moved(14, 15), ...game },
    ]);
    expect(body.match(/please answer again/g)).toHaveLength(1);
    // A practice has no answers to give again.
    expect(read([moved(7, 8), moved(14, 15)]).body).not.toContain('answer again');
  });

  it('stays short: a long schedule names the first ones and says how many more there are', () => {
    const many = Array.from({ length: 28 }, (_, i) => added(i + 1));
    const { title, body } = read(many);
    expect(title).toContain('28 games');
    const lines = body.split('\n\n')[0]!.split('\n');
    expect(lines).toHaveLength(DIGEST_LINES + 1);
    expect(lines.at(-1)).toBe('And 8 more in the app.');
    const long = read(many.map((m) => ({ ...m, after: details(1, { title: 'x'.repeat(200) }) })));
    expect(long.body.length).toBeLessThanOrEqual(4_000);
    expect(long.title.length).toBeLessThanOrEqual(200);
  });

  it('SPK-SCHED-005: a change that stays in the draft is nobody’s news', () => {
    expect(digestItems([added(7, { status: 'draft' })])).toEqual([]);
  });

  it('one event reads as the ordinary notice about it', () => {
    expect(read([added(7)]).title).toBe('Scheduled: Lions vs Tigers');
  });

  it('§4.12: the same change group, events and part always give the same key', () => {
    const [source, a, b] = [newId(), newId(), newId()] as [string, string, string];
    expect(digestKey(source, [a, b], 0)).toBe(digestKey(source, [b, a], 0));
    const keys = [
      digestKey(source, [a], 0),
      digestKey(source, [a, b], 0),
      digestKey(source, [a, b], 1),
    ];
    expect(new Set(keys).size).toBe(3);
    expect(keys[0]).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );
  });

  it('has a kind for every item it lists', () => {
    const items: DigestItem[] = digestItems([added(7), moved(14, 15), canceled(21)]);
    expect(items.map((i) => i.kind)).toEqual([
      'schedule_published',
      'schedule_changed',
      'cancellation',
    ]);
  });
});

describe('what staff read about a publication (SPK-SCHED-006, SPK-UX-006)', () => {
  const change = (kind: string, sequence: number) => ({ kind, sequence, eventId: newId() });

  it('counts what went out and lists what is left to do, without codes or record ids', () => {
    const text = describePublication(
      {
        changes: [
          change('create', 1),
          change('create', 2),
          change('resize', 3),
          change('cancel', 4),
        ],
        remainingObligations: [
          {
            code: 'unscheduled_fixtures',
            message: '5 games of the season still have no time.',
            owner: 'league_manager',
            deadline: '2026-11-10T07:00:00.000Z',
          },
        ],
      },
      'America/Los_Angeles',
    );
    expect(text.title).toBe('Schedule published: 2 added, 1 changed, 1 canceled');
    expect(text.body).toBe(
      'Everyone on these events has been told once, with their own dates.\n\nStill to do:\n5 games of the season still have no time (League manager, by Mon, Nov 9).',
    );
  });

  it('SPK-SCHED-006, §4.12: a big schedule entered by hand still fits in one notice', () => {
    const { body } = describePublication(
      {
        changes: Array.from({ length: 200 }, (_, i) => change('create', i)),
        remainingObligations: Array.from({ length: 200 }, (_, i) => ({
          code: 'game_without_fixture',
          message: `Change ${i} publishes a game that corresponds to no fixture.`,
          owner: 'scheduler',
          deadline: null,
        })),
      },
      'UTC',
    );
    // A notice holds 4000 characters: a longer one was refused again and again, and told nobody.
    expect(body.length).toBeLessThan(4_000);
    expect(body).toContain(
      'Change 19 publishes a game that corresponds to no fixture (Scheduler).',
    );
    expect(body).not.toContain('Change 20 ');
    expect(body).toMatch(/\nAnd 180 more on the publication page\.$/);
  });

  it('SPK-COMMS-005: changes made at different times keep their own reasons, one that is shared is said once', () => {
    const items = digestItems([canceled(7), moved(14, 15)]);
    const text = describeTogether(
      items.map((item, i) => ({ ...item, reason: i === 0 ? 'Rain' : null })),
      'not used',
    );
    expect(text.body.split('\n')[0]).toMatch(/^Canceled: .* at Field 2\. Reason: Rain$/);
    expect(text.body.match(/Reason/g)).toHaveLength(1);
    const same = describeTogether(
      items.map((item) => ({ ...item, reason: 'Rain' })),
      null,
    );
    expect(same.body).toContain('\n\nReason: Rain\n\n');
    expect(same.body.match(/Reason/g)).toHaveLength(1);
    // Left with one event, the message is the ordinary notice with that event's own reason.
    expect(describeTogether([{ ...items[0]!, reason: 'Rain' }], 'not used').body).toContain(
      'Reason: Rain',
    );
  });

  it('says when nothing is left', () => {
    expect(
      describePublication({ changes: [change('create', 1)], remainingObligations: [] }, 'UTC').body,
    ).toContain('Nothing is left to do.');
  });
});
