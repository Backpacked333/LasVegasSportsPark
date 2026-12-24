import { newId, systemPrincipal, type Principal } from '@sportspark/contracts';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { EventHandlerRegistry, OutboxDispatcher, UnitOfWork } from '../../../kernel';
import { createTestApp, type TestApp } from '../../../testing';
import {
  CompetitionModule,
  addRosterMemberFixture,
  createFixtureFixture,
  createSeasonFixture,
  createTeamEntryFixture,
} from '../../competition';
import {
  authHeaderForPerson,
  createAccountFixture,
  createContactPointFixture,
  createPersonFixture,
  createRelationshipFixture,
  createStaffMemberFixture,
} from '../../identity';
import {
  EventSeriesService,
  EventsService,
  SchedulingModule,
  at,
  createScheduledEvent,
  seedPitchWithHalves,
  teamCommitment,
  type PitchFixture,
} from '../../scheduling';
import { CommunicationsModule } from '../communications.module';
import { ChangeNoticeCheck } from '../services/change-notice-check';
import { OpenGroups } from '../services/open-groups';
import { ScheduleNotices } from '../services/schedule-notices';
import {
  attemptsOf,
  deliverQueued,
  dispatchOutbox,
  fakeProviders,
  recipientsOf,
  type FakeProviders,
} from '../testing/communications-fixtures';
import { withDeclaredPortDoubles } from './support';

const key = () => `k-${newId()}`;

/**
 * SPK-COMMS-002 "schedule publication or change", SPK-COMMS-005: publishing a season tells each
 * family once about all of their games, not once per game, and so does a closure that calls
 * several off; later changes are told one by one again.
 */
describe('one message per family when a schedule is published (SPK-COMMS-002, SPK-COMMS-005)', () => {
  let t: TestApp;
  let org: string;
  let system: Principal;
  let fakes: FakeProviders;
  let events: EventsService;
  let pitch: PitchFixture;
  let auth: { Authorization: string };
  let scheduler: string;
  /** Three teams: a family has a child on the Lions and one on the Tigers. */
  const teams = {} as Record<'lions' | 'tigers' | 'bears', string>;
  const players = {} as Record<'lion' | 'tiger' | 'bear', string>;
  let parent: string;
  let seasonId: string;

  beforeAll(async () => {
    t = await createTestApp({
      configure: withDeclaredPortDoubles,
      imports: [CommunicationsModule, SchedulingModule, CompetitionModule],
      principalResolver: 'module',
      clockStart: '2026-10-23T12:00:00Z',
    });
    org = t.organizationId;
    system = systemPrincipal(org, 'test');
    fakes = fakeProviders(t.app);
    events = t.app.get(EventsService);
    pitch = await seedPitchWithHalves(t.db, { organizationId: org, facilityId: t.facilityId });
    const staff = await createStaffMemberFixture(t, { roles: ['scheduler', 'general_manager'] });
    scheduler = staff.personId;
    auth = await authHeaderForPerson(t, scheduler);
    const season = await createSeasonFixture(t, {});
    seasonId = season.seasonId;
    const adult = async (name: string): Promise<string> => {
      const personId = await createPersonFixture(t, { kind: 'adult' });
      await createAccountFixture(t, { personId });
      await createContactPointFixture(t, {
        personId,
        kind: 'email',
        value: `${name}@example.test`,
        verified: true,
      });
      return personId;
    };
    for (const [team, player] of [
      ['lions', 'lion'],
      ['tigers', 'tiger'],
      ['bears', 'bear'],
    ] as const) {
      players[player] = await adult(player);
      const entry = await createTeamEntryFixture(t, {
        seasonId: season.seasonId,
        captainPersonId: players[player],
        teamName: team,
      });
      teams[team] = entry.teamEntryId;
      await addRosterMemberFixture(t, {
        teamEntryId: entry.teamEntryId,
        personId: players[player],
      });
    }
    parent = await adult('parent');
    for (const team of ['lions', 'tigers'] as const) {
      const child = await createPersonFixture(t, { kind: 'child' });
      await createRelationshipFixture(t, { actorPersonId: parent, subjectPersonId: child });
      await addRosterMemberFixture(t, {
        teamEntryId: teams[team],
        personId: child,
        status: 'guest',
      });
    }
  });
  beforeEach(async () => {
    await dispatchOutbox(t.app);
    await deliverQueued(t.app);
    fakes.email.reset();
  });
  afterAll(async () => {
    await t.close();
  });

  type Change = Record<string, unknown>;
  const game = (day: string, home: keyof typeof teams, away: keyof typeof teams): Change => ({
    kind: 'create',
    proposed: {
      kind: 'game',
      title: `${home} vs ${away}`,
      scheduledStart: at(day, '10:00'),
      scheduledEnd: at(day, '11:00'),
      commitments: [teamCommitment(teams[home]), teamCommitment(teams[away], 'away_team')],
    },
    resourceIds: [pitch.pitchId],
  });
  /** Publishes a draft; the messages are written when the outbox runs. */
  const publishOnly = async (changes: Change[]) => {
    const draft = await t.http
      .post('/v1/schedule-drafts')
      .set(auth)
      .set('Idempotency-Key', key())
      .send({ facilityId: t.facilityId, name: `d-${newId()}`, changes });
    expect(draft.status, JSON.stringify(draft.body)).toBe(201);
    const res = await t.http
      .post(`/v1/schedule-drafts/${draft.body.id}/publish`)
      .set(auth)
      .set('Idempotency-Key', key())
      .send({});
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    return res.body as { id: string; eventIds: string[] };
  };
  const publish = async (changes: Change[]) => {
    const published = await publishOnly(changes);
    await dispatchOutbox(t.app);
    await deliverQueued(t.app);
    return published;
  };
  const emailsTo = (name: string) =>
    fakes.email.sent.filter((m) => m.addresses.includes(`${name}@example.test`));
  const noticesOf = async (personId: string, since: Date) =>
    (
      await t.db
        .selectFrom('notification_recipients as r')
        .innerJoin('notifications as n', 'n.id', 'r.notification_id')
        .selectAll('n')
        .where('n.organization_id', '=', org)
        .where('r.person_id', '=', personId)
        .where('n.created_at', '>=', since)
        .orderBy('n.created_at')
        .execute()
    ).filter((n) => !(n.audience as { staffRoles: string[] }).staffRoles.length);
  const start = async () => {
    const row = await t.db
      .selectFrom('notifications')
      .select((eb) => eb.fn.max('created_at').as('at'))
      .executeTakeFirst();
    const at = row?.at ? new Date(row.at) : new Date(0);
    return new Date(at.getTime() + 1);
  };

  it('publishing four games sends each player and each parent one message with their own games; a replay sends none', async () => {
    const since = await start();
    const published = await publish([
      game('2026-11-07', 'lions', 'tigers'),
      game('2026-11-14', 'lions', 'bears'),
      game('2026-11-21', 'tigers', 'bears'),
      game('2026-11-28', 'lions', 'tigers'),
    ]);
    for (const [name, person, games] of [
      ['lion', players.lion, 3],
      ['tiger', players.tiger, 3],
      ['bear', players.bear, 2],
      ['parent', parent, 4], // two children on two teams: still one message
    ] as const) {
      const notices = await noticesOf(person, since);
      expect(notices, name).toHaveLength(1);
      expect(notices[0]).toMatchObject({
        kind: 'schedule_published',
        status: 'dispatched',
        subject_type: 'publication',
        subject_id: published.id,
      });
      expect(emailsTo(name), name).toHaveLength(1);
      expect(emailsTo(name)[0]?.title).toContain(`New on your schedule: ${games} games, first `);
    }
    expect(emailsTo('parent')[0]?.body).toContain(
      'lions vs tigers, Sat, Nov 7, 10:00 AM to 11:00 AM at Pitch',
    );
    // The Bears hear nothing about the game they are not in.
    expect(emailsTo('bear')[0]?.body).not.toContain('lions vs tigers');

    // What each message said of each game is on record.
    const [notice] = await noticesOf(players.bear, since);
    const said = await t.db
      .selectFrom('notification_events')
      .select(['event_id', 'kind'])
      .where('notification_id', '=', notice!.id)
      .execute();
    expect(said.map((s) => s.event_id).sort()).toEqual(
      [published.eventIds[1], published.eventIds[2]].sort(),
    );

    // Replay: the same facts delivered again tell nobody again (§4.12).
    await t.db
      .updateTable('outbox_events')
      .set({ status: 'pending', dispatched_at: null })
      .where('event_type', '=', 'scheduling.events_changed_together')
      .execute();
    await dispatchOutbox(t.app);
    expect(await noticesOf(parent, since)).toHaveLength(1);
  });

  it('staff get one summary in words, without the draft id or codes', async () => {
    const published = await publish([
      game('2026-12-01', 'lions', 'tigers'),
      game('2026-12-02', 'lions', 'bears'),
    ]);
    const summary = (
      await t.db
        .selectFrom('notifications')
        .selectAll()
        .where('subject_type', '=', 'publication')
        .where('subject_id', '=', published.id)
        .execute()
    ).filter((n) => (n.audience as { staffRoles: string[] }).staffRoles.length > 0);
    expect(summary).toHaveLength(1);
    expect(summary[0]?.title).toBe('Schedule published: 2 added');
    expect(summary[0]?.body).toContain('Everyone on these events has been told once');
    expect(summary[0]?.body).not.toMatch(/[0-9a-f]{8}-|_/);
    expect((await recipientsOf(t.db, org, summary[0]!.id)).map((r) => r.person_id)).toContain(
      scheduler,
    );
  });

  it('a later change of one game is told on its own; a republication that moves several is one message listing old and new', async () => {
    const { eventIds } = await publish([
      game('2027-01-02', 'lions', 'bears'),
      game('2027-01-09', 'lions', 'bears'),
      game('2027-01-16', 'lions', 'bears'),
    ]);
    let since = await start();
    fakes.email.reset();
    const move = (index: number, day: string): Change => ({
      kind: 'move',
      targetEventId: eventIds[index],
      proposed: { scheduledStart: at(day, '12:00'), scheduledEnd: at(day, '13:00') },
    });
    await publish([move(0, '2027-01-03')]);
    let mine = await noticesOf(players.lion, since);
    expect(mine).toHaveLength(1);
    expect(mine[0]).toMatchObject({
      kind: 'schedule_changed',
      subject_type: 'event',
      subject_id: eventIds[0],
    });

    since = await start();
    fakes.email.reset();
    await publish([
      move(1, '2027-01-10'),
      { kind: 'cancel', targetEventId: eventIds[2], proposed: {} },
      game('2027-01-23', 'lions', 'bears'),
    ]);
    mine = await noticesOf(players.lion, since);
    expect(mine).toHaveLength(1);
    expect(mine[0]).toMatchObject({
      kind: 'schedule_changed',
      title: 'Canceled: lions vs bears, Sat, Jan 16, 10:00 AM. Also 1 changed, 1 added',
    });
    expect(emailsTo('lion')).toHaveLength(1);
    const { body } = emailsTo('lion')[0]!;
    expect(body).toContain(
      'Changed: lions vs bears. Was Sat, Jan 9, 10:00 AM to 11:00 AM at Pitch',
    );
    expect(body).toContain('Now Sun, Jan 10, 12:00 PM to 1:00 PM');
    expect(body).toContain('Canceled: lions vs bears, Sat, Jan 16');
    // The Tigers are in none of these games.
    expect(await noticesOf(players.tiger, since)).toEqual([]);
  });

  it('SPK-COMMS-005: the grouped message replaces older unsent notices about the games it moves or cancels, for the people it reaches', async () => {
    const one = await createScheduledEvent(events, {
      organizationId: org,
      facilityId: t.facilityId,
      resourceIds: [pitch.pitchId],
      start: at('2027-02-06', '10:00'),
      end: at('2027-02-06', '11:00'),
      title: 'lions vs bears',
      commitments: [teamCommitment(teams.lions), teamCommitment(teams.bears, 'away_team')],
    });
    const two = await createScheduledEvent(events, {
      organizationId: org,
      facilityId: t.facilityId,
      resourceIds: [pitch.pitchId],
      start: at('2027-02-13', '10:00'),
      end: at('2027-02-13', '11:00'),
      title: 'lions vs bears',
      commitments: [teamCommitment(teams.lions), teamCommitment(teams.bears, 'away_team')],
    });
    // In the app already; the emails are still to go out when the draft moves both games.
    await dispatchOutbox(t.app);
    fakes.email.reset();
    const move = (id: string, day: string): Change => ({
      kind: 'move',
      targetEventId: id,
      proposed: { scheduledStart: at(day, '12:00'), scheduledEnd: at(day, '13:00') },
    });
    await publish([move(one.id, '2027-02-07'), move(two.id, '2027-02-14')]);
    expect(emailsTo('lion').map((m) => m.title)).toEqual(['Schedule changed: 2 changed']);
    const older = await t.db
      .selectFrom('notifications')
      .select(['status', 'superseded_by_notification_id'])
      .where('subject_type', '=', 'event')
      .where('subject_id', 'in', [one.id, two.id])
      .execute();
    expect(older).toHaveLength(2);
    expect(older.every((n) => n.superseded_by_notification_id !== null)).toBe(true);
  });

  /** Moves one game by hand, as a scheduler does on the calendar. */
  const moveOne = (id: string, day: string, start: string, end: string, reason?: string) =>
    events.moveEvent(system, id, {
      scheduledStart: at(day, start),
      scheduledEnd: at(day, end),
      ...(reason ? { reason } : {}),
    });
  const moveTo = (id: string, day: string): Change => ({
    kind: 'move',
    targetEventId: id,
    proposed: { scheduledStart: at(day, '12:00'), scheduledEnd: at(day, '13:00') },
  });
  const load = (id: string) =>
    t.db.selectFrom('notifications').selectAll().where('id', '=', id).executeTakeFirstOrThrow();

  it('SPK-COMMS-005: a game of a grouped message changes again before its emails went out: one message replaces it, with the newest change and the other games', async () => {
    const { eventIds } = await publish([
      game('2027-06-05', 'lions', 'bears'),
      game('2027-06-12', 'lions', 'bears'),
      game('2027-06-19', 'lions', 'bears'),
    ]);
    const [one, two, three] = eventIds as [string, string, string];
    const since = await start();
    fakes.email.reset();
    await publishOnly([
      moveTo(one, '2027-06-06'),
      moveTo(two, '2027-06-13'),
      moveTo(three, '2027-06-20'),
    ]);
    await dispatchOutbox(t.app); // in the app; the emails wait to be handed over
    await moveOne(one, '2027-06-07', '15:00', '16:00', 'The field is taken');
    await dispatchOutbox(t.app);
    await deliverQueued(t.app);

    for (const name of ['lion', 'bear', 'parent']) {
      expect(
        emailsTo(name).map((m) => m.title),
        name,
      ).toEqual(['Schedule changed: 3 changed']);
    }
    const { body } = emailsTo('lion')[0]!;
    expect(body).toMatch(
      /Was Sun, Jun 6, 12:00 PM to 1:00 PM at .*Now Mon, Jun 7, 3:00 PM to 4:00 PM at .*Reason: The field is taken/,
    );
    expect(body).toMatch(/Now Sun, Jun 13, 12:00 PM to 1:00 PM/);
    expect(body).toMatch(/Now Sun, Jun 20, 12:00 PM to 1:00 PM/);
    // The reason is the one of the game it was given for.
    expect(body.match(/The field is taken/g)).toHaveLength(1);

    const [older, newer] = await noticesOf(players.lion, since);
    expect(older).toMatchObject({
      status: 'dispatched',
      superseded_by_notification_id: newer!.id,
    });
    expect(
      (await attemptsOf(t.db, org, older!.id))
        .filter((a) => a.channel === 'email')
        .every((a) => a.status === 'failed' && a.failure_code === 'SUPERSEDED'),
    ).toBe(true);

    // Told of the current time of every one of the games (SPK-READY-001).
    const check = t.app.get(ChangeNoticeCheck);
    for (const [eventId, day, from, to] of [
      [one, '2027-06-07', '15:00', '16:00'],
      [two, '2027-06-13', '12:00', '13:00'],
    ] as const) {
      expect(
        await check.changeNotices(org, {
          fixtureId: newId(),
          schedulingEventId: eventId,
          changedAt: t.clock.now(),
          scheduledStart: at(day, from),
          scheduledEnd: at(day, to),
        } as never),
        day,
      ).toEqual([]);
    }

    // The same facts delivered again tell nobody again (§4.12).
    fakes.email.reset();
    await t.db
      .updateTable('outbox_events')
      .set({ status: 'pending', dispatched_at: null })
      .where('event_type', 'in', ['scheduling.events_changed_together', 'scheduling.event_changed'])
      .execute();
    await dispatchOutbox(t.app);
    await deliverQueued(t.app);
    expect(await noticesOf(players.lion, since)).toHaveLength(2);
    expect(emailsTo('lion')).toEqual([]);
  });

  it('SPK-COMMS-005: a grouped message that was not dispatched yet is never sent once one of its games is canceled', async () => {
    const { eventIds } = await publish([
      game('2027-07-03', 'lions', 'bears'),
      game('2027-07-10', 'lions', 'bears'),
    ]);
    const [one, two] = eventIds as [string, string];
    const since = await start();
    fakes.email.reset();
    await publishOnly([moveTo(one, '2027-07-04'), moveTo(two, '2027-07-11')]);
    // The outbox keeps the order of the instants: the cancellation comes after the publication.
    t.clock.advance(1_000);
    await events.cancelEvent(system, one, { reason: 'Heat warning' });
    await dispatchOutbox(t.app);
    await deliverQueued(t.app);
    const mine = await noticesOf(players.lion, since);
    expect(mine.map((n) => [n.title, n.status, n.suppression_reason])).toEqual([
      ['Schedule changed: 2 changed', 'suppressed', 'obsolete'],
      ['Canceled: lions vs bears, Sun, Jul 4, 12:00 PM. Also 1 changed', 'dispatched', null],
    ]);
    expect(mine[1]).toMatchObject({
      supersedes_notification_id: mine[0]!.id,
      subject_type: 'event_group',
    });
    expect(emailsTo('lion').map((m) => m.title)).toEqual([
      'Canceled: lions vs bears, Sun, Jul 4, 12:00 PM. Also 1 changed',
    ]);
    expect(emailsTo('lion')[0]?.body).toMatch(
      /Canceled: lions vs bears, Sun, Jul 4, .*Reason: Heat warning\nChanged: lions vs bears\. Was Sat, Jul 10, .*Now Sun, Jul 11,/,
    );
  });

  it('SPK-COMMS-005, §4.11: no change is lost when the message about all of them is handled before the changes themselves', async () => {
    const singles = t.db
      .updateTable('outbox_events')
      .where('event_type', '=', 'scheduling.event_changed')
      .where('status', '=', 'pending');
    const { eventIds } = await publish([
      game('2027-11-06', 'lions', 'bears'),
      game('2027-11-13', 'lions', 'bears'),
    ]);
    const [one] = eventIds as [string, string];
    const since = await start();
    fakes.email.reset();
    const later = new Date(t.clock.now().getTime() + 60_000);
    await publishOnly([
      moveTo(one, '2027-11-07'),
      moveTo(eventIds[1]!, '2027-11-14'),
      game('2027-11-20', 'lions', 'bears'),
    ]);
    // The single changes wait (a retry, another worker); the cancellation and the group do not.
    await singles.set({ available_at: later }).execute();
    await events.cancelEvent(system, one, { reason: 'Heat warning' });
    await dispatchOutbox(t.app);
    await singles.set({ available_at: t.clock.now() }).execute();
    await dispatchOutbox(t.app);
    await deliverQueued(t.app);

    expect((await noticesOf(players.lion, since)).map((n) => [n.title, n.status])).toEqual([
      ['Schedule changed: 2 changed, 1 added', 'suppressed'],
      ['Canceled: lions vs bears, Sun, Nov 7, 12:00 PM. Also 1 changed, 1 added', 'dispatched'],
    ]);
    expect(emailsTo('lion')).toHaveLength(1);
    const entries = await t.db
      .selectFrom('calendar_entries')
      .select(['event_id', 'status', 'scheduled_start'])
      .where('event_id', 'in', eventIds)
      .execute();
    expect(new Map(entries.map((e) => [e.event_id, e.status]))).toEqual(
      new Map([
        [one, 'canceled'],
        [eventIds[1], 'published'],
      ]),
    );
  });

  it('SPK-COMMS-005, §4.12: a game canceled while another worker writes the message about its new time is told as canceled last', async () => {
    const { eventIds } = await publish([
      game('2028-03-04', 'lions', 'bears'),
      game('2028-03-11', 'lions', 'bears'),
    ]);
    const [one, two] = eventIds as [string, string];
    const since = await start();
    fakes.email.reset();
    await publishOnly([moveTo(one, '2028-03-05'), moveTo(two, '2028-03-12')]);
    const waiting = (type: string, until: Date) =>
      t.db
        .updateTable('outbox_events')
        .set({ available_at: until })
        .where('event_type', '=', type)
        .where('status', '=', 'pending')
        .execute();
    const later = new Date(t.clock.now().getTime() + 60_000);
    await waiting('scheduling.events_changed_together', later);
    await dispatchOutbox(t.app); // the two single changes
    await events.cancelEvent(system, one, { reason: 'Heat warning' });
    await waiting('scheduling.event_changed', later);
    await waiting('scheduling.events_changed_together', t.clock.now());

    // The cancellation reaches a second worker while the first looks for what its message replaces.
    const dispatcher = t.app.get(OutboxDispatcher);
    const groups = t.app.get(OpenGroups);
    const naming = groups.naming.bind(groups);
    let second: Promise<unknown> | undefined;
    const spy = vi.spyOn(groups, 'naming').mockImplementationOnce(async (...args) => {
      second = waiting('scheduling.event_changed', t.clock.now()).then(() => dispatcher.runOnce(1));
      await Promise.race([second, new Promise((resolve) => setTimeout(resolve, 1_500))]);
      return naming(...args);
    });
    expect((await dispatcher.runOnce(1)).dispatched).toBe(1);
    await second;
    spy.mockRestore();
    await dispatchOutbox(t.app);
    await deliverQueued(t.app);

    expect((await noticesOf(players.lion, since)).map((n) => [n.title, n.status])).toEqual([
      ['Schedule changed: 2 changed', 'suppressed'],
      ['Canceled: lions vs bears, Sun, Mar 5, 12:00 PM. Also 1 changed', 'dispatched'],
    ]);
    expect(emailsTo('lion')).toHaveLength(1);
  });

  it('SPK-COMMS-005, §4.12: a new name handled before the change it follows does not silence that change', async () => {
    const singles = t.db
      .updateTable('outbox_events')
      .where('event_type', '=', 'scheduling.event_changed')
      .where('status', '=', 'pending');
    const nameFirst = async (published: { eventIds: string[] }) => {
      const later = new Date(t.clock.now().getTime() + 60_000);
      const held = t.db.updateTable('outbox_events').where('status', '=', 'pending');
      await held.set({ available_at: later }).execute();
      await events.renameEvent(system, published.eventIds[0]!, { title: 'Cup game' });
      await dispatchOutbox(t.app);
      await held.set({ available_at: t.clock.now() }).execute();
      await dispatchOutbox(t.app);
    };
    let since = await start();
    await nameFirst(await publishOnly([game('2028-04-01', 'lions', 'bears')]));
    expect((await noticesOf(players.lion, since)).map((n) => [n.title, n.status])).toEqual([
      ['Scheduled: Cup game', 'dispatched'],
    ]);

    since = await start();
    const group = await publishOnly([
      game('2028-04-08', 'lions', 'bears'),
      game('2028-04-15', 'lions', 'bears'),
    ]);
    await nameFirst(group);
    const [told, ...more] = await noticesOf(players.lion, since);
    expect(more).toEqual([]);
    expect(told?.title).toBe('New on your schedule: 2 games, first Sat, Apr 8, 10:00 AM');
    expect(told?.body).toContain('Cup game, Sat, Apr 8, 10:00 AM to 11:00 AM');

    // Moved twice, the second move handled first: its notice says where the game is now, and the
    // first one is not told after it.
    await deliverQueued(t.app);
    since = await start();
    const moved = group.eventIds[1]!;
    await publishOnly([moveTo(moved, '2028-04-16')]);
    await singles.set({ available_at: new Date(t.clock.now().getTime() + 60_000) }).execute();
    await publishOnly([moveTo(moved, '2028-04-17')]);
    await dispatchOutbox(t.app);
    await singles.set({ available_at: t.clock.now() }).execute();
    await dispatchOutbox(t.app);
    const moves = await noticesOf(players.lion, since);
    expect(moves).toHaveLength(1);
    expect(moves[0]?.body).toContain('Now: Mon, Apr 17');
  });

  it('SPK-COMMS-005, §4.12: a change told late is told to the teams that play now, not to one that was replaced', async () => {
    const since = await start();
    const later = new Date(t.clock.now().getTime() + 60_000);
    const held = t.db.updateTable('outbox_events').where('status', '=', 'pending');
    const { eventIds } = await publishOnly([game('2028-04-22', 'lions', 'bears')]);
    await held.set({ available_at: later }).execute();
    // The Tigers play instead of the Lions, at the same time: handled first, told to nobody.
    await publishOnly([
      {
        kind: 'move',
        targetEventId: eventIds[0],
        proposed: {
          title: 'tigers vs bears',
          scheduledStart: at('2028-04-22', '10:00'),
          scheduledEnd: at('2028-04-22', '11:00'),
          commitments: [teamCommitment(teams.tigers), teamCommitment(teams.bears, 'away_team')],
        },
      },
    ]);
    await dispatchOutbox(t.app);
    await held.set({ available_at: t.clock.now() }).execute();
    await dispatchOutbox(t.app);
    const titles = async (person: string) => (await noticesOf(person, since)).map((n) => n.title);
    expect(await titles(players.lion)).toEqual([]);
    expect(await titles(players.tiger)).toEqual(['Scheduled: tigers vs bears']);
    expect(await titles(players.bear)).toEqual(['Scheduled: tigers vs bears']);
  });

  it('SPK-COMMS-005: whoever was sent the grouped message, or read it, is told of the new change alone; the others get everything again', async () => {
    const { eventIds } = await publish([
      game('2027-08-07', 'lions', 'bears'),
      game('2027-08-14', 'lions', 'bears'),
      game('2027-08-21', 'lions', 'bears'),
    ]);
    const since = await start();
    fakes.email.reset();
    // The mail to the Bears' player and to the parent is refused; the Lions' player gets it.
    fakes.email.scriptAddress('bear@example.test', 'failed');
    fakes.email.scriptAddress('parent@example.test', 'failed');
    await publish(eventIds.map((id, i) => moveTo(id, `2027-08-${['08', '15', '22'][i]}`)));
    const [group] = await noticesOf(players.lion, since);
    expect(group).toMatchObject({ title: 'Schedule changed: 3 changed', status: 'dispatched' });
    // The parent opens it in the app.
    const parentCopy = (await recipientsOf(t.db, org, group!.id)).find(
      (r) => r.person_id === parent,
    );
    const inApp = (await attemptsOf(t.db, org, group!.id)).find(
      (a) => a.recipient_id === parentCopy?.id && a.channel === 'in_app',
    );
    const read = await t.http
      .post(`/v1/me/inbox/${inApp?.id}/read`)
      .set(await authHeaderForPerson(t, parent))
      .set('Idempotency-Key', key())
      .send({});
    expect(read.status, JSON.stringify(read.body)).toBe(200);

    fakes.email.reset();
    await moveOne(eventIds[0]!, '2027-08-09', '15:00', '16:00');
    await dispatchOutbox(t.app);
    await deliverQueued(t.app);
    expect(emailsTo('lion').map((m) => m.title)).toEqual(['Schedule changed: lions vs bears']);
    expect(emailsTo('parent').map((m) => m.title)).toEqual(['Schedule changed: lions vs bears']);
    expect(emailsTo('bear').map((m) => m.title)).toEqual(['Schedule changed: 3 changed']);

    // The group stands for those who have it, and is replaced for the one who does not.
    expect((await load(group!.id)).superseded_by_notification_id).toBeNull();
    const replacedFor = (await recipientsOf(t.db, org, group!.id))
      .filter((r) => r.superseded_by_notification_id !== null)
      .map((r) => r.person_id);
    expect(replacedFor).toEqual([players.bear]);
  });

  it('§4.12 / SPK-COMMS-005: two games of a waiting grouped message change at the same moment: still one message, with both new times', async () => {
    const { eventIds } = await publish([
      game('2027-08-28', 'lions', 'bears'),
      game('2027-08-29', 'lions', 'bears'),
      game('2027-08-30', 'lions', 'bears'),
    ]);
    fakes.email.reset();
    await publishOnly(
      eventIds.map((id, i) => ({
        kind: 'move',
        targetEventId: id,
        proposed: {
          scheduledStart: at(`2027-08-${28 + i}`, '12:00'),
          scheduledEnd: at(`2027-08-${28 + i}`, '13:00'),
        },
      })),
    );
    await dispatchOutbox(t.app);
    await moveOne(eventIds[0]!, '2027-08-28', '15:00', '16:00');
    await moveOne(eventIds[1]!, '2027-08-29', '17:00', '18:00');
    // Two workers, each with one of the two changes in hand.
    const dispatcher = t.app.get(OutboxDispatcher);
    await Promise.all(Array.from({ length: 4 }, () => dispatcher.runOnce(1)));
    await dispatchOutbox(t.app);
    await deliverQueued(t.app);
    for (const name of ['lion', 'bear', 'parent']) {
      expect(
        emailsTo(name).map((m) => m.title),
        name,
      ).toEqual(['Schedule changed: 3 changed']);
      const { body } = emailsTo(name)[0]!;
      expect(body).toContain('Now Sat, Aug 28, 3:00 PM to 4:00 PM');
      expect(body).toContain('Now Sun, Aug 29, 5:00 PM to 6:00 PM');
      expect(body).toContain('Now Mon, Aug 30, 12:00 PM to 1:00 PM');
    }
  });

  it('SPK-COMMS-005: a team the changed game does not concern keeps its grouped message', async () => {
    const { eventIds } = await publish([
      game('2027-09-04', 'lions', 'tigers'),
      game('2027-09-11', 'lions', 'tigers'),
      game('2027-09-18', 'lions', 'bears'),
      game('2027-09-25', 'bears', 'tigers'),
    ]);
    const since = await start();
    fakes.email.reset();
    await publishOnly(
      eventIds.map((id, i) => moveTo(id, `2027-09-${['05', '12', '19', '26'][i]}`)),
    );
    await dispatchOutbox(t.app);
    await moveOne(eventIds[0]!, '2027-09-06', '15:00', '16:00');
    await dispatchOutbox(t.app);
    await deliverQueued(t.app);
    // Each family hears of all of its games once, and of no other team's.
    for (const [name, games] of [
      ['lion', 3],
      ['tiger', 3],
      ['parent', 4],
      ['bear', 2],
    ] as const) {
      expect(
        emailsTo(name).map((m) => m.title),
        name,
      ).toEqual([`Schedule changed: ${games} changed`]);
    }
    expect(emailsTo('bear')[0]?.body).not.toContain('lions vs tigers');
    expect(await noticesOf(players.bear, since)).toHaveLength(1);
    expect(await noticesOf(players.tiger, since)).toHaveLength(2);
  });

  it('SPK-FIX-002 / SPK-COMMS-005: a postponed game stays postponed in the message that replaces the group, and is left out once it has a new date; so is a game that is over', async () => {
    const lost = await createFixtureFixture(t, {
      seasonId,
      homeEntryId: teams.lions,
      awayEntryId: teams.bears,
      status: 'postponed',
    });
    const made = async (day: string, sourceId?: string) =>
      (
        await createScheduledEvent(events, {
          organizationId: org,
          facilityId: t.facilityId,
          resourceIds: [pitch.pitchId],
          start: at(day, '10:00'),
          end: at(day, '11:00'),
          title: 'lions vs bears',
          commitments: [teamCommitment(teams.lions), teamCommitment(teams.bears, 'away_team')],
          ...(sourceId ? { sourceId } : {}),
        })
      ).id;
    const soon = await made('2026-10-24');
    const postponed = await made('2027-10-02', lost);
    const other = await made('2027-10-09');
    await dispatchOutbox(t.app);
    await deliverQueued(t.app);
    fakes.email.reset();
    await publishOnly([
      {
        kind: 'move',
        targetEventId: soon,
        proposed: {
          scheduledStart: at('2026-10-24', '12:00'),
          scheduledEnd: at('2026-10-24', '13:00'),
        },
      },
      { kind: 'cancel', targetEventId: postponed, proposed: {} },
      moveTo(other, '2027-10-10'),
    ]);
    await dispatchOutbox(t.app);
    await moveOne(other, '2027-10-11', '15:00', '16:00');
    await dispatchOutbox(t.app);
    const last = async () => (await noticesOf(players.lion, new Date(0))).at(-1)!;
    let notice = await last();
    expect(notice.title).toBe('Postponed: lions vs bears, Sat, Oct 2, 10:00 AM. Also 2 changed');
    expect(notice.body).toContain('You will be told when a postponed game has a new date.');

    // The game got its new date (an event of its own), and the first game was played.
    const again = await made('2027-10-16', lost);
    await t.db
      .updateTable('fixtures')
      .set({
        status: 'scheduled',
        scheduling_event_id: again,
        scheduled_start: at('2027-10-16', '10:00'),
        scheduled_end: at('2027-10-16', '11:00'),
      })
      .where('id', '=', lost)
      .execute();
    const then = t.clock.now();
    t.clock.set(new Date('2026-10-25T12:00:00Z'));
    try {
      await moveOne(other, '2027-10-12', '15:00', '16:00');
      await dispatchOutbox(t.app);
      notice = await last();
      expect(notice).toMatchObject({
        title: 'Schedule changed: lions vs bears',
        subject_type: 'event',
        subject_id: other,
      });
      await deliverQueued(t.app);
      expect(
        emailsTo('lion')
          .map((m) => m.title)
          .sort(),
      ).toEqual(['Schedule changed: lions vs bears', 'Scheduled: lions vs bears']);
    } finally {
      t.clock.set(then);
    }
  });

  it('SPK-READY-001: a team told of a new time in a grouped message counts as told of it', async () => {
    const { eventIds } = await publish([
      game('2027-03-06', 'lions', 'bears'),
      game('2027-03-13', 'lions', 'bears'),
    ]);
    const move = (index: number, day: string): Change => ({
      kind: 'move',
      targetEventId: eventIds[index],
      proposed: { scheduledStart: at(day, '12:00'), scheduledEnd: at(day, '13:00') },
    });
    await publish([move(0, '2027-03-07'), move(1, '2027-03-14')]);
    const check = t.app.get(ChangeNoticeCheck);
    const context = {
      fixtureId: newId(),
      schedulingEventId: eventIds[0]!,
      changedAt: t.clock.now(),
      scheduledStart: at('2027-03-07', '12:00'),
      scheduledEnd: at('2027-03-07', '13:00'),
    } as never;
    const findings = await check.changeNotices(org, context);
    // Everyone who has an account and an address was handed the email.
    expect(findings).toEqual([]);
    const other = await check.changeNotices(org, {
      ...(context as object),
      scheduledStart: at('2027-03-07', '15:00'),
      scheduledEnd: at('2027-03-07', '16:00'),
    } as never);
    expect(other[0]).toMatchObject({ code: 'change_notification_pending' });
  });

  it('SPK-SCHED-009: a closure counts a grouped message that has not gone out among the affected messages', async () => {
    const draft = await t.http
      .post('/v1/schedule-drafts')
      .set(auth)
      .set('Idempotency-Key', key())
      .send({
        facilityId: t.facilityId,
        name: `d-${newId()}`,
        changes: [game('2027-04-03', 'lions', 'bears'), game('2027-04-10', 'lions', 'bears')],
      });
    const res = await t.http
      .post(`/v1/schedule-drafts/${draft.body.id}/publish`)
      .set(auth)
      .set('Idempotency-Key', key())
      .send({});
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    // Compose without delivering: only the follow-up of the change has run.
    const row = await t.db
      .selectFrom('outbox_events')
      .selectAll()
      .where('event_type', '=', 'scheduling.events_changed_together')
      .where('status', '=', 'pending')
      .executeTakeFirstOrThrow();
    const handler = t.app
      .get(EventHandlerRegistry)
      .handlersFor(row.event_type)
      .find((h) => h.name === 'communications.notify_events_changed_together')!;
    await t.app
      .get(UnitOfWork)
      .run(async ({ trx }) => {
        await handler.handler(
          {
            id: row.id,
            type: row.event_type,
            organizationId: org,
            correlationId: null,
            payload: row.payload,
          } as never,
          { trx } as never,
        );
        const eventIds = res.body.eventIds as string[];
        const impact = await t.app
          .get(ScheduleNotices)
          .closureImpact(trx, org, [{ eventId: eventIds[0]! }] as never);
        expect(impact.messages?.length).toBeGreaterThan(0);
        expect(impact.messages?.every((m) => m.eventId === eventIds[0])).toBe(true);
        throw new Error('undo');
      })
      .catch((error: Error) => expect(error.message).toBe('undo'));
  });

  it('SPK-COMMS-002, SPK-SCHED-009: a closure that calls off several games tells each person once about their own games', async () => {
    const { eventIds } = await publish([
      game('2027-12-04', 'lions', 'tigers'),
      game('2027-12-11', 'lions', 'bears'),
      game('2027-12-18', 'tigers', 'bears'),
    ]);
    const since = await start();
    fakes.email.reset();
    const closure = await t.http
      .post('/v1/closures')
      .set(auth)
      .set('Idempotency-Key', key())
      .send({
        facilityId: t.facilityId,
        resourceId: pitch.pitchId,
        interval: { start: at('2027-12-01', '00:00'), end: at('2027-12-28', '00:00') },
        reason: 'Drainage work',
      });
    expect(closure.status, JSON.stringify(closure.body)).toBe(201);
    const applied = await t.http
      .post(`/v1/closures/${closure.body.id}/apply`)
      .set(auth)
      .set('Idempotency-Key', key())
      .send({ mode: 'cancel_affected', expectedRevision: closure.body.revision });
    expect(applied.status, JSON.stringify(applied.body)).toBe(200);
    await dispatchOutbox(t.app);
    await deliverQueued(t.app);

    for (const [name, person, count] of [
      ['lion', players.lion, 2],
      ['tiger', players.tiger, 2],
      ['bear', players.bear, 2],
      ['parent', parent, 3], // a child on each of two teams: still one message
    ] as const) {
      const notices = await noticesOf(person, since);
      expect(notices, name).toHaveLength(1);
      expect(notices[0]).toMatchObject({ kind: 'cancellation', subject_type: 'event_group' });
      expect(emailsTo(name), name).toHaveLength(1);
      expect(emailsTo(name)[0]?.title).toContain(`Canceled: ${count} games, first `);
      expect(emailsTo(name)[0]?.body).toContain('Reason: Closure: Drainage work');
    }
    // Each canceled game is still its own fact for the records that follow single events, and
    // what the message said of it is on record.
    const facts = await t.db
      .selectFrom('outbox_events')
      .select('payload')
      .where('event_type', '=', 'scheduling.event_changed')
      .where('aggregate_id', 'in', eventIds)
      .execute();
    const canceled = facts
      .map((f) => f.payload as { change: string; closureId: string | null; groupId?: string })
      .filter((p) => p.change === 'canceled');
    expect(canceled).toHaveLength(3);
    expect(canceled.every((p) => p.closureId === closure.body.id)).toBe(true);
    expect(new Set(canceled.map((p) => p.groupId)).size).toBe(1);
    const [notice] = await noticesOf(players.bear, since);
    const said = await t.db
      .selectFrom('notification_events')
      .select(['event_id', 'kind'])
      .where('notification_id', '=', notice!.id)
      .execute();
    expect(said.map((s) => s.kind)).toEqual(['cancellation', 'cancellation']);
  });

  it('a series is one message when it is made and one when it is called off', async () => {
    const since = await start();
    const series = await t.app.get(EventSeriesService).createSeries(system, {
      facilityId: t.facilityId,
      kind: 'practice',
      title: 'Lions practice',
      recurrence: { frequency: 'weekly', interval: 1, startDate: '2027-05-04', count: 6 },
      localStartTime: '18:00',
      durationMinutes: 60,
      resourceIds: [pitch.pitchId],
      commitments: [teamCommitment(teams.lions)],
      sourceType: 'team_practice',
      sourceId: newId(),
    });
    await dispatchOutbox(t.app);
    let mine = await noticesOf(players.lion, since);
    expect(mine.map((n) => n.title)).toEqual([
      'New on your schedule: 6 activities, first Tue, May 4, 6:00 PM',
    ]);
    expect(mine[0]?.subject_type).toBe('event_group');
    await t.app
      .get(EventSeriesService)
      .cancelPortSeries(system, series.id, { reason: 'The coach is away' });
    await dispatchOutbox(t.app);
    mine = await noticesOf(players.lion, since);
    expect(mine).toHaveLength(2);
    expect(mine[1]).toMatchObject({
      kind: 'cancellation',
      title: 'Canceled: 6 activities, first Tue, May 4, 6:00 PM',
    });
    expect(mine[1]?.body).toContain('Reason: The coach is away');
  });

  it('§4.3: the database refuses to change or remove what a notice said, and an event of another organization', async () => {
    const said = await t.db
      .selectFrom('notification_events')
      .selectAll()
      .limit(1)
      .executeTakeFirstOrThrow();
    await expect(
      t.db
        .updateTable('notification_events')
        .set({ kind: 'cancellation' })
        .where('notification_id', '=', said.notification_id)
        .execute(),
    ).rejects.toThrow();
    await expect(
      t.db
        .deleteFrom('notification_events')
        .where('notification_id', '=', said.notification_id)
        .execute(),
    ).rejects.toThrow();
    const insert = (over: Record<string, unknown>) =>
      t.db
        .insertInto('notification_events')
        .values({
          organization_id: org,
          notification_id: said.notification_id,
          event_id: said.event_id,
          kind: 'schedule_published',
          details_before: null,
          details_after: JSON.stringify({}),
          ...over,
        } as never)
        .execute();
    await expect(insert({ event_id: newId() })).rejects.toThrow(); // no such event here
    await expect(insert({})).rejects.toThrow(); // said once per notice and event
    await expect(insert({ details_after: null })).rejects.toThrow();
    // Migration 1046: no reason is null, never an empty text a message would print.
    const unsaid = await t.db
      .selectFrom('events')
      .select('id')
      .where('id', 'not in', (eb) =>
        eb
          .selectFrom('notification_events')
          .select('event_id')
          .where('notification_id', '=', said.notification_id),
      )
      .limit(1)
      .executeTakeFirstOrThrow();
    await expect(insert({ event_id: unsaid.id, reason: '' })).rejects.toThrow(/reason/);
  });
});
