import type {
  FamilyCalendar,
  FamilyReason,
  InboxItem,
  SessionCancelPreview,
} from '@sportspark/contracts';
import { newId, systemPrincipal } from '@sportspark/contracts';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  drain,
  get,
  journeyApp,
  ok,
  post,
  staff,
  type Actor,
} from '../../../__tests__/journeys/support';
import type { TestApp } from '../../../testing';
import {
  createOfferingFixture,
  createOfferingSessionFixture,
  createPriceRuleTierFixture,
  createProgramFixture,
  SESSION_CANCELED_EVENT_REASON,
} from '../../catalog';
import {
  authHeaderForPerson,
  createAccountFixture,
  createPersonFixture,
  createRelationshipFixture,
} from '../../identity';
import { at, createScheduledEvent, EventsService, seedPitchWithHalves } from '../../scheduling';
import {
  createEnrollmentFixture,
  createSessionBookingFixture,
} from '../testing/enrollment-fixtures';

const DAY = '2027-01-16';
const NEXT = '2027-01-23';
const STAFF_REASON = 'Coach Emma was suspended';

/**
 * SPK-AT-009, SPK-COMMS-002 "Cancellation", SPK-YOUTH-007: canceling a program session tells the
 * registered families once, whether or not a scheduling event stood behind it, and the session
 * stays on their calendar marked as off. The assembled application, over HTTP.
 */
describe('a canceled session is announced to its families (SPK-AT-009, SPK-COMMS-002)', () => {
  let t: TestApp;
  let manager: Actor;
  let scheduler: Actor;

  beforeAll(async () => {
    t = await journeyApp({ clockStart: '2027-01-10T20:00:00Z' });
    manager = await staff(t, ['program_manager']);
    scheduler = await staff(t, ['scheduler']);
  });
  afterAll(async () => {
    await t?.close();
  });

  async function youthOffering(name = 'U10 clinic') {
    const programId = await createProgramFixture(t, {});
    return createOfferingFixture(t, {
      name,
      responsibleManagerPersonId: manager.personId,
      programId,
      basePriceMinor: 10_000,
    });
  }

  const session = (offeringId: string, day = DAY, schedulingEventId: string | null = null) =>
    createOfferingSessionFixture(t, {
      offeringId,
      scheduledStart: new Date(at(day, '10:00')),
      scheduledEnd: new Date(at(day, '11:00')),
      schedulingEventId,
    });

  /** A price tier that lets the participant choose days (a day selection needs one). */
  async function dayTier(offeringId: string): Promise<string> {
    const found = await t.db
      .selectFrom('price_rule_tiers')
      .select('id')
      .where('offering_id', '=', offeringId)
      .executeTakeFirst();
    if (found) return found.id;
    const rule = await t.db
      .selectFrom('price_rules')
      .select('id')
      .where('offering_id', '=', offeringId)
      .executeTakeFirstOrThrow();
    return createPriceRuleTierFixture(t, {
      priceRuleId: rule.id,
      offeringId,
      code: 'by_the_day',
      name: 'By the day',
      attendance: 'chosen_sessions',
      minSessions: 1,
      priceMinor: 1_000,
    });
  }

  async function family(
    offeringId: string,
    options: { account?: boolean; selectedSessionIds?: string[]; children?: number } = {},
  ) {
    const parent = await createPersonFixture(t, { kind: 'adult' });
    if (options.account !== false) await createAccountFixture(t, { personId: parent });
    const priceTierId = options.selectedSessionIds ? await dayTier(offeringId) : null;
    for (let i = 0; i < (options.children ?? 1); i += 1) {
      const kid = await createPersonFixture(t, { kind: 'child' });
      await createRelationshipFixture(t, { actorPersonId: parent, subjectPersonId: kid });
      await createEnrollmentFixture(t, {
        offeringId,
        participantPersonId: kid,
        payerPersonId: parent,
        orderRef: newId(),
        priceTierId,
        selectedSessionIds: options.selectedSessionIds ?? null,
      });
    }
    return {
      parent,
      header: options.account === false ? null : await authHeaderForPerson(t, parent),
    };
  }

  const cancel = async (
    sessionId: string,
    actor: Actor = manager,
    choice: { familyReason?: FamilyReason } = {},
  ) => {
    await ok(
      post(t, `/v1/sessions/${sessionId}/cancel`, actor.header, {
        reason: STAFF_REASON,
        ...choice,
      }),
    );
    await drain(t);
  };

  const canceledNotices = async (header: { Authorization: string }) =>
    (await ok<{ items: InboxItem[] }>(get(t, '/v1/me/inbox', header))).items.filter(
      (i) => i.kind === 'cancellation',
    );

  async function publishedEvent(offeringId: string, resourceId: string, day = DAY) {
    const series = await ok<{ eventIds: string[] }>(
      post(t, '/v1/event-series', scheduler.header, {
        facilityId: t.facilityId,
        kind: 'session',
        title: 'U10 clinic',
        recurrence: { frequency: 'weekly', interval: 1, startDate: day, count: 1 },
        localStartTime: '10:00',
        durationMinutes: 60,
        resourceIds: [resourceId],
        sourceType: 'offering',
        sourceId: offeringId,
      }),
      201,
    );
    return series.eventIds[0]!;
  }

  it('SPK-AT-009 / SPK-COMMS-002: a session with no scheduling event tells each guardian once, in facility time and without the staff reason, and a replay adds none', async () => {
    const { offeringId } = await youthOffering('Little Kickers');
    const off = await session(offeringId);
    const [one, two] = [await family(offeringId), await family(offeringId, { children: 2 })];
    await cancel(off);
    for (const f of [one, two]) {
      const notices = await canceledNotices(f.header!);
      expect(notices).toHaveLength(1);
      expect(notices[0]).toMatchObject({
        title: 'Canceled: Little Kickers',
        subject: { type: 'offering_session', id: off },
      });
      expect(notices[0]!.body).toMatch(
        /^Little Kickers on Saturday, January 16 at 10:00\sAM PST is canceled\./,
      );
      expect(notices[0]!.body).toContain(SESSION_CANCELED_EVENT_REASON);
      expect(JSON.stringify(notices[0])).not.toContain('Emma');
    }
    await t.db
      .updateTable('outbox_events')
      .set({ status: 'pending', dispatched_at: null, available_at: t.clock.now() })
      .where('event_type', '=', 'catalog.session_canceled')
      .where('aggregate_id', '=', offeringId)
      .execute();
    await drain(t);
    expect(await canceledNotices(one.header!)).toHaveLength(1);
  });

  it('SPK-AT-009: a session whose published event is canceled with it gives exactly one notice, the one about the event', async () => {
    const pitch = await seedPitchWithHalves(t.db, {
      organizationId: t.organizationId,
      facilityId: t.facilityId,
      name: 'Pitch own',
    });
    const { offeringId } = await youthOffering();
    const eventId = await publishedEvent(offeringId, pitch.pitchId);
    const off = await session(offeringId, DAY, eventId);
    const f = await family(offeringId);
    await drain(t);
    await cancel(off, scheduler);
    const notices = await canceledNotices(f.header!);
    expect(notices.map((n) => n.subject)).toEqual([{ type: 'event', id: eventId }]);
  });

  it('§4.14 / SPK-COMMS-002: families read the reason staff chose for them, with or without an event, and never the staff reason; "other" says nothing about why', async () => {
    const pitch = await seedPitchWithHalves(t.db, {
      organizationId: t.organizationId,
      facilityId: t.facilityId,
      name: 'Pitch reasons',
    });
    for (const [day, familyReason, onCalendar, words] of [
      ['2027-03-06', 'weather', true, 'Bad weather.'],
      ['2027-03-13', 'no_coach', false, 'No coach is available.'],
      ['2027-03-20', 'other', false, SESSION_CANCELED_EVENT_REASON],
    ] as const) {
      const { offeringId } = await youthOffering(`Reasons ${familyReason}`);
      const eventId = onCalendar ? await publishedEvent(offeringId, pitch.pitchId, day) : undefined;
      const off = await session(offeringId, day, eventId);
      const f = await family(offeringId);
      await drain(t);
      await cancel(off, onCalendar ? scheduler : manager, { familyReason });
      const notices = await canceledNotices(f.header!);
      expect(notices, familyReason).toHaveLength(1);
      expect(notices[0]!.body).toContain(words);
      expect(JSON.stringify(notices[0])).not.toContain('Emma');
    }
    const refused = await post(t, `/v1/sessions/${newId()}/cancel`, manager.header, {
      reason: STAFF_REASON,
      familyReason: 'the coach is ill',
    });
    expect(refused.status).toBe(400);
  });

  it('SPK-SCHED-005 / SPK-AT-009: a session canceled right after its draft event is announced on its own: nobody heard of the draft', async () => {
    const pitch = await seedPitchWithHalves(t.db, {
      organizationId: t.organizationId,
      facilityId: t.facilityId,
      name: 'Pitch draft',
    });
    const events = t.app.get(EventsService);
    const outcomes: number[] = [];
    for (const [day, status] of [
      ['2027-02-06', 'draft'],
      ['2027-02-13', 'published'],
    ] as const) {
      const { offeringId } = await youthOffering(`Clinic ${status}`);
      const event = await createScheduledEvent(events, {
        organizationId: t.organizationId,
        facilityId: t.facilityId,
        kind: 'session',
        resourceIds: [pitch.pitchId],
        start: at(day, '10:00'),
        end: at(day, '11:00'),
        status,
      });
      const off = await session(offeringId, day, event.id);
      const f = await family(offeringId);
      await drain(t);
      // Both cancellations happen before the first one is followed (one outbox run).
      await events.cancelEvent(systemPrincipal(t.organizationId, 'test'), event.id, {
        reason: 'test',
        correlationId: null,
      });
      await cancel(off);
      outcomes.push((await canceledNotices(f.header!)).length);
    }
    expect(outcomes).toEqual([1, 1]);
  });

  it('SPK-AT-009: a session that shares its event with another one is announced on its own; the event and the other session stay', async () => {
    const pitch = await seedPitchWithHalves(t.db, {
      organizationId: t.organizationId,
      facilityId: t.facilityId,
      name: 'Pitch shared',
    });
    const [mine, other] = [await youthOffering('Shooting'), await youthOffering('Passing')];
    const eventId = await publishedEvent(mine.offeringId, pitch.pitchId);
    const off = await session(mine.offeringId, DAY, eventId);
    await session(other.offeringId, DAY, eventId);
    const [told, untouched] = [await family(mine.offeringId), await family(other.offeringId)];
    await drain(t);
    await cancel(off, scheduler);
    expect((await canceledNotices(told.header!)).map((n) => n.title)).toEqual([
      'Canceled: Shooting',
    ]);
    expect(await canceledNotices(untouched.header!)).toEqual([]);
  });

  it('SPK-AT-009 / SPK-COMMS-002: families told that their session is off hear nothing again when the shared event is canceled with its last session', async () => {
    const pitch = await seedPitchWithHalves(t.db, {
      organizationId: t.organizationId,
      facilityId: t.facilityId,
      name: 'Pitch shared to the end',
    });
    const [mine, other] = [await youthOffering('Dribbling'), await youthOffering('Finishing')];
    const eventId = await publishedEvent(mine.offeringId, pitch.pitchId);
    const first = await session(mine.offeringId, DAY, eventId);
    const last = await session(other.offeringId, DAY, eventId);
    const [early, late] = [await family(mine.offeringId), await family(other.offeringId)];
    await drain(t);
    await cancel(first, scheduler);
    await cancel(last, scheduler);
    expect(
      (
        await t.db
          .selectFrom('events')
          .select('status')
          .where('id', '=', eventId)
          .executeTakeFirstOrThrow()
      ).status,
    ).toBe('canceled');
    expect((await canceledNotices(early.header!)).map((n) => n.title)).toEqual([
      'Canceled: Dribbling',
    ]);
    expect((await canceledNotices(late.header!)).map((n) => n.subject)).toEqual([
      { type: 'event', id: eventId },
    ]);
  });

  it('SPK-AT-009 / SPK-COMMS-002: a session held in an event a game or a rental owns is announced once on its own; the event’s later move and cancellation are not about its families', async () => {
    const pitch = await seedPitchWithHalves(t.db, {
      organizationId: t.organizationId,
      facilityId: t.facilityId,
      name: 'Pitch owned elsewhere',
    });
    const { offeringId } = await youthOffering('Guest clinic');
    const events = t.app.get(EventsService);
    const owned = await createScheduledEvent(events, {
      organizationId: t.organizationId,
      facilityId: t.facilityId,
      kind: 'game',
      resourceIds: [pitch.pitchId],
      start: at(DAY, '10:00'),
      end: at(DAY, '11:00'),
      sourceType: 'fixture',
      sourceId: newId(),
    });
    const off = await session(offeringId, DAY, owned.id);
    const f = await family(offeringId);
    await drain(t);
    await cancel(off);
    expect((await canceledNotices(f.header!)).map((n) => n.title)).toEqual([
      'Canceled: Guest clinic',
    ]);
    const inbox = async () =>
      (await ok<{ items: InboxItem[] }>(get(t, '/v1/me/inbox', f.header!))).items.length;
    const before = await inbox();
    await events.cancelEvent(systemPrincipal(t.organizationId, 'test'), owned.id, {
      reason: 'test',
      correlationId: null,
    });
    await drain(t);
    expect(await inbox()).toBe(before);
  });

  it('SPK-COMMS-002 / SPK-YOUTH-004: a family that booked one session is told once when the session and its event are canceled, with what happens to the booking', async () => {
    const pitch = await seedPitchWithHalves(t.db, {
      organizationId: t.organizationId,
      facilityId: t.facilityId,
      name: 'Pitch booked',
    });
    const { offeringId } = await youthOffering('Open play');
    const eventId = await publishedEvent(offeringId, pitch.pitchId);
    const off = await session(offeringId, DAY, eventId);
    const registered = await family(offeringId);
    const booker = await createPersonFixture(t, { kind: 'adult' });
    await createAccountFixture(t, { personId: booker });
    const bookerHeader = await authHeaderForPerson(t, booker);
    await createSessionBookingFixture(t, {
      offeringId,
      sessionId: off,
      participantPersonId: booker,
      scheduledStart: new Date(at(DAY, '10:00')),
      scheduledEnd: new Date(at(DAY, '11:00')),
    });
    await drain(t);
    await cancel(off, scheduler);
    expect((await canceledNotices(bookerHeader)).map((n) => n.title)).toEqual(['Session canceled']);
    expect((await canceledNotices(registered.header!)).map((n) => n.subject)).toEqual([
      { type: 'event', id: eventId },
    ]);
  });

  it('SPK-AT-009 / SPK-COMMS-002: an event the scheduler cancels ends its sessions, and registered and booked families are each told exactly once', async () => {
    const pitch = await seedPitchWithHalves(t.db, {
      organizationId: t.organizationId,
      facilityId: t.facilityId,
      name: 'Pitch canceled from the schedule',
    });
    const { offeringId } = await youthOffering('Evening play');
    const eventId = await publishedEvent(offeringId, pitch.pitchId);
    const off = await session(offeringId, DAY, eventId);
    const registered = await family(offeringId);
    const booker = await createPersonFixture(t, { kind: 'adult' });
    await createAccountFixture(t, { personId: booker });
    const bookerHeader = await authHeaderForPerson(t, booker);
    await createSessionBookingFixture(t, {
      offeringId,
      sessionId: off,
      participantPersonId: booker,
      scheduledStart: new Date(at(DAY, '10:00')),
      scheduledEnd: new Date(at(DAY, '11:00')),
    });
    await drain(t);
    await t.app.get(EventsService).cancelEvent(systemPrincipal(t.organizationId, 'test'), eventId, {
      reason: 'test',
      correlationId: null,
    });
    await drain(t);
    const row = await t.db
      .selectFrom('offering_sessions')
      .select('status')
      .where('id', '=', off)
      .executeTakeFirstOrThrow();
    expect(row.status).toBe('canceled');
    expect((await canceledNotices(registered.header!)).map((n) => n.title)).toHaveLength(1);
    expect((await canceledNotices(bookerHeader)).map((n) => n.title)).toEqual(['Session canceled']);
  });

  it('SPK-COMMS-005: a new time that did not go out yet is withdrawn for a family whose session is canceled since, booked or registered', async () => {
    const pitch = await seedPitchWithHalves(t.db, {
      organizationId: t.organizationId,
      facilityId: t.facilityId,
      name: 'Pitch moved, then canceled',
    });
    /** Whether the notice of the new time still stands for the person. */
    const newTimeStands = async (personId: string) => {
      const rows = await t.db
        .selectFrom('notification_recipients as r')
        .innerJoin('notifications as n', 'n.id', 'r.notification_id')
        .select(['n.superseded_by_notification_id as whole', 'r.superseded_by_notification_id'])
        .where('n.kind', '=', 'schedule_changed')
        .where('r.person_id', '=', personId)
        .execute();
      expect(rows).toHaveLength(1);
      return rows[0]!.whole === null && rows[0]!.superseded_by_notification_id === null;
    };
    const move = (eventId: string, day: string) =>
      t.app.get(EventsService).moveEvent(systemPrincipal(t.organizationId, 'test'), eventId, {
        scheduledStart: at(day, '15:00'),
        scheduledEnd: at(day, '16:00'),
      });

    // A booked session whose event is canceled with it: the booking's notice is the only word.
    const { offeringId } = await youthOffering('Late play');
    const own = await publishedEvent(offeringId, pitch.pitchId, '2027-02-20');
    const off = await session(offeringId, '2027-02-20', own);
    const booker = await createPersonFixture(t, { kind: 'adult' });
    await createAccountFixture(t, { personId: booker });
    await createSessionBookingFixture(t, {
      offeringId,
      sessionId: off,
      participantPersonId: booker,
      scheduledStart: new Date(at('2027-02-20', '10:00')),
      scheduledEnd: new Date(at('2027-02-20', '11:00')),
    });
    await drain(t);
    await move(own, '2027-02-20');
    await drain(t);
    expect(await newTimeStands(booker)).toBe(true);
    await cancel(off, scheduler);
    expect(await newTimeStands(booker)).toBe(false);

    // A session that shared its event: the event goes on at its new time for the others only.
    const [mine, other] = [await youthOffering('Volleys'), await youthOffering('Headers')];
    const shared = await publishedEvent(mine.offeringId, pitch.pitchId, '2027-02-27');
    const gone = await session(mine.offeringId, '2027-02-27', shared);
    await session(other.offeringId, '2027-02-27', shared);
    const [told, untouched, both] = [
      await family(mine.offeringId),
      await family(other.offeringId),
      await family(mine.offeringId),
    ];
    const sibling = await createPersonFixture(t, { kind: 'child' });
    await createRelationshipFixture(t, { actorPersonId: both.parent, subjectPersonId: sibling });
    await createEnrollmentFixture(t, {
      offeringId: other.offeringId,
      participantPersonId: sibling,
      payerPersonId: both.parent,
      orderRef: newId(),
    });
    await drain(t);
    await move(shared, '2027-02-27');
    await drain(t);
    await cancel(gone, scheduler);
    expect(await newTimeStands(told.parent)).toBe(false);
    expect(await newTimeStands(untouched.parent)).toBe(true);
    // A parent whose other child still goes needs the new time.
    expect(await newTimeStands(both.parent)).toBe(true);
  });

  it('SPK-PAY-014 / SPK-COMMS-002: a child registered for other days is not told about a day they do not attend', async () => {
    const { offeringId } = await youthOffering('Day camp');
    const [off, on] = [await session(offeringId), await session(offeringId, NEXT)];
    const attends = await family(offeringId, { selectedSessionIds: [off] });
    const elsewhere = await family(offeringId, { selectedSessionIds: [on] });
    await cancel(off);
    expect(await canceledNotices(attends.header!)).toHaveLength(1);
    expect(await canceledNotices(elsewhere.header!)).toEqual([]);
  });

  it('SPK-AT-009: a session that is already over is a correction of the record, not news', async () => {
    const { offeringId } = await youthOffering('Last week');
    const over = await session(offeringId, '2027-01-08');
    const f = await family(offeringId);
    await cancel(over);
    expect(await canceledNotices(f.header!)).toEqual([]);
  });

  it('SPK-YOUTH-007 / SPK-AT-009: the canceled session stays on the family calendar as canceled, overlaps nothing, and leaves it the day after', async () => {
    const { offeringId } = await youthOffering('Skills');
    const [off, on] = [await session(offeringId), await session(offeringId, NEXT)];
    const f = await family(offeringId);
    // Something else at the same time: a clash only while both are on.
    const clash = await youthOffering('Swim club');
    await session(clash.offeringId);
    const kid = await t.db
      .selectFrom('enrollments')
      .select('participant_person_id')
      .where('offering_id', '=', offeringId)
      .executeTakeFirstOrThrow();
    await createEnrollmentFixture(t, {
      offeringId: clash.offeringId,
      participantPersonId: kid.participant_person_id,
      payerPersonId: f.parent,
      orderRef: newId(),
    });
    const calendar = () =>
      ok<FamilyCalendar>(
        get(
          t,
          `/v1/me/family-calendar?from=${at('2027-01-10', '00:00')}&to=${at('2027-01-30', '00:00')}`,
          f.header!,
        ),
      );
    const states = (c: FamilyCalendar) =>
      Object.fromEntries(
        c.items.filter((i) => i.offeringId === offeringId).map((i) => [i.sessionId, i.status]),
      );
    const before = await calendar();
    expect(states(before)).toEqual({ [off]: 'confirmed', [on]: 'confirmed' });
    expect(before.overlaps).toHaveLength(1);
    await cancel(off);
    const after = await calendar();
    expect(states(after)).toEqual({ [off]: 'canceled', [on]: 'confirmed' });
    expect(after.overlaps).toEqual([]);

    const now = t.clock.now();
    // The evening of the day it would have been: still there. The next morning: history.
    t.clock.set(new Date(at(DAY, '20:00')));
    expect(states(await calendar())).toEqual({ [off]: 'canceled', [on]: 'confirmed' });
    t.clock.set(new Date(at('2027-01-17', '08:00')));
    expect(states(await calendar())).toEqual({ [on]: 'confirmed' });
    t.clock.set(now);
  });

  it('SPK-COMMS-004: before canceling, staff see how many people will be told and how many cannot see it yet; nobody else may ask', async () => {
    const { offeringId } = await youthOffering('Preview');
    const off = await session(offeringId);
    const empty = await session(offeringId, NEXT);
    const told = await family(offeringId, { children: 2, selectedSessionIds: [off] });
    await family(offeringId, { account: false, selectedSessionIds: [off] });
    const preview = (sessionId: string, header: { Authorization: string }) =>
      get(t, `/v1/offerings/${offeringId}/sessions/${sessionId}/cancel-preview`, header);
    expect(await ok<SessionCancelPreview>(preview(off, manager.header))).toEqual({
      participants: 3,
      people: 2,
      withoutAccount: 1,
    });
    expect(await ok<SessionCancelPreview>(preview(empty, manager.header))).toEqual({
      participants: 0,
      people: 0,
      withoutAccount: 0,
    });
    expect((await preview(off, told.header!)).status).toBe(403);
    expect((await preview(newId(), manager.header)).status).toBe(404);
  });
});
