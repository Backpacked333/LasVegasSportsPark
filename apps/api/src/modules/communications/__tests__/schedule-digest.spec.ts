import { newId, systemPrincipal, type Principal } from '@sportspark/contracts';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { EventHandlerRegistry, UnitOfWork } from '../../../kernel';
import { createTestApp, type TestApp } from '../../../testing';
import {
  CompetitionModule,
  addRosterMemberFixture,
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
import { ScheduleNotices } from '../services/schedule-notices';
import {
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
  const publish = async (changes: Change[]) => {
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
    await dispatchOutbox(t.app);
    await deliverQueued(t.app);
    return res.body as { id: string; eventIds: string[] };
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
      title: 'Schedule changed: 1 canceled, 1 changed, 1 added',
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
      game('2027-08-07', 'lions', 'tigers'),
      game('2027-08-14', 'lions', 'bears'),
      game('2027-08-21', 'tigers', 'bears'),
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
        interval: { start: at('2027-08-02', '00:00'), end: at('2027-08-28', '00:00') },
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
  });
});
