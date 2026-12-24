import { newId } from '@sportspark/contracts';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  drain,
  get,
  journeyApp,
  key,
  ok,
  patch,
  post,
  staff,
  together,
  type Actor,
} from '../../../__tests__/journeys/support';
import type { TestApp } from '../../../testing';
import { createEnrollmentFixture } from '../../enrollment';
import {
  authHeaderForPerson,
  createAccountFixture,
  createPersonFixture,
  createRelationshipFixture,
} from '../../identity';
import { at, seedPitchWithHalves } from '../../scheduling';
import { createOfferingFixture, createProgramFixture } from '../testing/catalog-fixtures';

interface Session {
  id: string;
  sequence: number;
  title: string | null;
  scheduledStart: string;
  scheduledEnd: string;
  schedulingEventId: string | null;
  status: string;
  revision: number;
}

interface Refusal {
  code: string;
  details?: {
    conflicts?: Array<{ occurrenceStart: string }>;
    conflictingEvents?: Array<{ title: string }>;
  };
}

/**
 * SPK-CAT-002, SPK-SCHED-001, SPK-AT-009 over the assembled application: a program's sessions are
 * added many at once, hold real space, and are changed or canceled with that space, so no other
 * activity can take it and the families always hear the same times the calendar shows.
 */
describe('the sessions of a program hold their space (assembled application)', () => {
  let t: TestApp;
  let manager: Actor;
  let desk: Actor;

  beforeAll(async () => {
    t = await journeyApp({ clockStart: '2027-01-10T20:00:00Z' });
    manager = await staff(t, ['program_manager']);
    desk = await staff(t, ['front_desk']);
  });
  afterAll(async () => {
    await t?.close();
  });

  const pitchNamed = (name: string) =>
    seedPitchWithHalves(t.db, {
      organizationId: t.organizationId,
      facilityId: t.facilityId,
      name,
    });

  async function clinic(name: string) {
    const programId = await createProgramFixture(t, {});
    const { offeringId } = await createOfferingFixture(t, {
      responsibleManagerPersonId: manager.personId,
      programId,
      basePriceMinor: 10_000,
      name,
    });
    return offeringId;
  }

  async function enrolledFamily(offeringId: string) {
    const parent = await createPersonFixture(t, { kind: 'adult' });
    await createAccountFixture(t, { personId: parent });
    const kid = await createPersonFixture(t, { kind: 'child' });
    await createRelationshipFixture(t, { actorPersonId: parent, subjectPersonId: kid });
    await createEnrollmentFixture(t, {
      offeringId,
      participantPersonId: kid,
      payerPersonId: parent,
      orderRef: newId(),
    });
    return authHeaderForPerson(t, parent);
  }

  const inboxOf = async (header: { Authorization: string }) =>
    (await ok<{ items: Array<{ title: string; body: string }> }>(get(t, '/v1/me/inbox', header)))
      .items;

  const slot = (day: string, from = '17:00', to = '18:00') => ({
    scheduledStart: at(day, from),
    scheduledEnd: at(day, to),
  });
  const batch = (offeringId: string, body: object, actor = manager, idempotencyKey = key()) =>
    post(t, `/v1/offerings/${offeringId}/sessions/batch`, actor.header, body, idempotencyKey);
  const listed = (offeringId: string) =>
    ok<Session[]>(get(t, `/v1/offerings/${offeringId}/sessions`, manager.header));
  const eventOf = (id: string) =>
    t.db
      .selectFrom('events')
      .select(['title', 'status', 'scheduled_start', 'resource_ids', 'source_type', 'source_id'])
      .where('id', '=', id)
      .executeTakeFirstOrThrow();
  const eventsFor = (offeringId: string) =>
    t.db.selectFrom('events').select('id').where('source_id', '=', offeringId).execute();

  it('SPK-CAT-002 / SPK-SCHED-001: many sessions at once each hold the space, are numbered in time order, and repeating the command adds nothing', async () => {
    const pitch = await pitchNamed('Field A');
    const offeringId = await clinic('U8 clinic');
    const body = {
      sessions: [slot('2027-02-08'), { ...slot('2027-02-01'), title: 'First day' }],
      resourceIds: [pitch.northHalfId],
    };
    const idempotencyKey = key();
    const created = await ok<Session[]>(batch(offeringId, body, manager, idempotencyKey), 201);
    expect(created.map((s) => [s.sequence, s.title, s.scheduledStart])).toEqual([
      [1, 'First day', at('2027-02-01', '17:00')],
      [2, null, at('2027-02-08', '17:00')],
    ]);
    const events = await Promise.all(created.map((s) => eventOf(s.schedulingEventId as string)));
    expect(events.map((e) => [e.title, e.status, e.source_type, e.source_id])).toEqual([
      ['U8 clinic: First day', 'published', 'offering', offeringId],
      ['U8 clinic', 'published', 'offering', offeringId],
    ]);
    expect(events.every((e) => e.resource_ids[0] === pitch.northHalfId)).toBe(true);
    // the same command delivered twice
    expect(await ok<Session[]>(batch(offeringId, body, manager, idempotencyKey), 201)).toEqual(
      created,
    );
    expect(await listed(offeringId)).toHaveLength(2);
    // the numbering goes on after the last session, for one more session with its own space
    const more = await ok<Session>(
      post(t, `/v1/offerings/${offeringId}/sessions`, manager.header, {
        ...slot('2027-02-15'),
        resourceIds: [pitch.northHalfId],
      }),
      201,
    );
    expect(more).toMatchObject({ sequence: 3, schedulingEventId: expect.any(String) });
    // a role that may not manage sessions adds none
    expect((await batch(offeringId, body, desk)).status).toBe(403);
  });

  it('SPK-SCHED-001: one taken date refuses the whole plan, names the date and what holds the space, and leaves no session and no booking behind', async () => {
    const pitch = await pitchNamed('Field B');
    const first = await clinic('Goalkeeper school');
    await ok(batch(first, { sessions: [slot('2027-02-10')], resourceIds: [pitch.pitchId] }), 201);
    const second = await clinic('Speed camp');
    // the whole field is taken, so one half of it is taken too
    const refused = await batch(second, {
      sessions: [slot('2027-02-03'), slot('2027-02-10', '17:30', '18:30'), slot('2027-02-17')],
      resourceIds: [pitch.southHalfId],
    });
    expect(refused.status).toBe(409);
    const error = refused.body as Refusal;
    expect(error.code).toBe('RESOURCE_CONFLICT');
    expect(error.details?.conflicts?.map((c) => c.occurrenceStart)).toEqual([
      at('2027-02-10', '17:30'),
    ]);
    expect(error.details?.conflictingEvents?.map((e) => e.title)).toEqual(['Goalkeeper school']);
    expect(await listed(second)).toEqual([]);
    expect(await eventsFor(second)).toEqual([]);
  });

  it('SPK-SCHED-001: two programs asking for the same space at the same moment never both get it', async () => {
    const pitch = await pitchNamed('Field C');
    const [a, b] = [await clinic('Program A'), await clinic('Program B')];
    const plan = {
      sessions: [slot('2027-02-11'), slot('2027-02-18')],
      resourceIds: [pitch.pitchId],
    };
    const [first, second] = await together(
      () => batch(a, plan).then((r) => r),
      () => batch(b, plan).then((r) => r),
    );
    expect([first.status, second.status].sort()).toEqual([201, 409]);
    const loser = first.status === 409 ? a : b;
    const winner = loser === a ? b : a;
    expect(await listed(loser)).toEqual([]);
    expect(await eventsFor(loser)).toEqual([]);
    expect(await listed(winner)).toHaveLength(2);
  });

  it('SPK-AT-009 / §4.9: a new time moves the booked space and the session together, tells the family once with both times, and frees the old slot', async () => {
    const pitch = await pitchNamed('Field D');
    const offeringId = await clinic('U12 academy');
    const family = await enrolledFamily(offeringId);
    const [session] = await ok<Session[]>(
      batch(offeringId, { sessions: [slot('2027-02-12')], resourceIds: [pitch.pitchId] }),
      201,
    );
    await drain(t);
    const moved = await ok<Session>(
      patch(t, `/v1/sessions/${session!.id}`, manager.header, {
        ...slot('2027-02-12', '19:00', '20:00'),
        title: 'Evening training',
        expectedRevision: session!.revision,
        reason: 'Coach asked; private note',
      }),
    );
    expect(moved).toMatchObject({
      ...slot('2027-02-12', '19:00', '20:00'),
      title: 'Evening training',
      schedulingEventId: session!.schedulingEventId,
      revision: session!.revision + 1,
    });
    expect((await eventOf(session!.schedulingEventId as string)).scheduled_start).toEqual(
      new Date(at('2027-02-12', '19:00')),
    );
    await drain(t);
    // the follow-up of the calendar's own change finds the session already there
    expect((await listed(offeringId))[0]?.revision).toBe(moved.revision);
    const notices = (await inboxOf(family)).filter((n) => n.title.startsWith('Schedule changed'));
    expect(notices).toHaveLength(1);
    expect(notices[0]?.body).toContain('5:00');
    expect(notices[0]?.body).toContain('7:00');
    expect(JSON.stringify(notices)).not.toContain('private note');

    // someone else can have the old time; the new one is held
    const other = await clinic('Walking football');
    await ok(batch(other, { sessions: [slot('2027-02-12')], resourceIds: [pitch.pitchId] }), 201);
    const taken = await patch(t, `/v1/sessions/${moved.id}`, manager.header, {
      ...slot('2027-02-12', '17:30', '18:30'),
      expectedRevision: moved.revision,
    });
    expect(taken.status).toBe(409);
    expect((taken.body as Refusal).details?.conflictingEvents?.map((e) => e.title)).toEqual([
      'Walking football',
    ]);
    // a page opened before the change cannot overwrite it
    const stale = await patch(t, `/v1/sessions/${moved.id}`, manager.header, {
      title: 'Older page',
      expectedRevision: session!.revision,
    });
    expect((stale.body as Refusal).code).toBe('STALE_REVISION');
    expect((await listed(offeringId))[0]).toMatchObject({
      ...slot('2027-02-12', '19:00', '20:00'),
      title: 'Evening training',
    });
  });

  it('SPK-CAT-002: a session added without a space can book one later, is flagged before publication until it does, and its families hear of a new time or a cancellation', async () => {
    const pitch = await pitchNamed('Field E');
    const offeringId = await clinic('Futsal');
    const family = await enrolledFamily(offeringId);
    const [one, two] = await ok<Session[]>(
      batch(offeringId, { sessions: [slot('2027-02-16'), slot('2027-02-23')] }),
      201,
    );
    expect([one!.schedulingEventId, two!.schedulingEventId]).toEqual([null, null]);
    const warnings = async () =>
      (
        await ok<{ warnings: Array<{ code: string; message: string }> }>(
          get(t, `/v1/offerings/${offeringId}/publication-check`, manager.header),
        )
      ).warnings;
    expect(await warnings()).toEqual([
      expect.objectContaining({
        code: 'sessions_without_space',
        message: expect.stringContaining('2 upcoming sessions'),
      }),
    ]);

    // no space, so no calendar change speaks for it: the registered family is told all the same
    const later = await ok<Session>(
      patch(t, `/v1/sessions/${one!.id}`, manager.header, {
        ...slot('2027-02-16', '19:00', '20:00'),
        expectedRevision: one!.revision,
      }),
    );
    await drain(t);
    const changed = (await inboxOf(family)).filter((n) => n.title.startsWith('Schedule changed'));
    expect(changed).toHaveLength(1);
    expect(changed[0]?.title).toBe('Schedule changed: Futsal');
    expect(changed[0]?.body).toMatch(/Was: .*5:00.*Now: .*7:00/s);

    // booking the space: the session gains it once and keeps its time
    const booked = await ok<Session>(
      patch(t, `/v1/sessions/${later.id}`, manager.header, {
        resourceIds: [pitch.northHalfId],
        expectedRevision: later.revision,
      }),
    );
    expect(booked).toMatchObject({
      ...slot('2027-02-16', '19:00', '20:00'),
      schedulingEventId: expect.any(String),
    });
    expect((await eventOf(booked.schedulingEventId as string)).title).toBe('Futsal');
    // another space for the same session moves that booking; it does not add a second one
    const elsewhere = await ok<Session>(
      patch(t, `/v1/sessions/${booked.id}`, manager.header, {
        resourceIds: [pitch.southHalfId],
        expectedRevision: booked.revision,
      }),
    );
    expect(elsewhere.schedulingEventId).toBe(booked.schedulingEventId);
    expect((await eventOf(booked.schedulingEventId as string)).resource_ids).toEqual([
      pitch.southHalfId,
    ]);
    expect(await eventsFor(offeringId)).toHaveLength(1);
    expect((await warnings())[0]?.message).toContain('1 upcoming session');

    await ok(
      post(t, `/v1/sessions/${two!.id}/cancel`, manager.header, {
        reason: 'Staff-only: coach suspended',
        expectedRevision: two!.revision,
      }),
    );
    await drain(t);
    const canceled = (await inboxOf(family)).filter((n) => n.title === 'Session canceled');
    expect(canceled).toHaveLength(1);
    expect(canceled[0]?.body).toContain('Futsal');
    expect(JSON.stringify(canceled)).not.toContain('suspended');
    expect(await warnings()).toEqual([]);
  });

  it('SPK-AT-009 / SPK-COMMS-005: a renamed session is renamed on the calendar too, and families hear only of a time or space that really changed', async () => {
    const pitch = await pitchNamed('Field E2');
    const offeringId = await clinic('Toddler time');
    const family = await enrolledFamily(offeringId);
    const [session] = await ok<Session[]>(
      batch(offeringId, { sessions: [slot('2027-02-17')], resourceIds: [pitch.pitchId] }),
      201,
    );
    await drain(t);
    const before = (await inboxOf(family)).length;
    const renamed = await ok<Session>(
      patch(t, `/v1/sessions/${session!.id}`, manager.header, {
        title: 'Parents play too',
        expectedRevision: session!.revision,
      }),
    );
    const eventId = session!.schedulingEventId as string;
    expect((await eventOf(eventId)).title).toBe('Toddler time: Parents play too');
    // choosing the space it already has changes nothing for anybody
    const same = await ok<Session>(
      patch(t, `/v1/sessions/${session!.id}`, manager.header, {
        resourceIds: [pitch.pitchId],
        expectedRevision: renamed.revision,
      }),
    );
    await drain(t);
    expect(await inboxOf(family)).toHaveLength(before);
    const entry = await t.db
      .selectFrom('calendar_entries')
      .select('title')
      .where('event_id', '=', eventId)
      .executeTakeFirstOrThrow();
    expect(entry.title).toBe('Toddler time: Parents play too');
    // the name taken away: the calendar shows the program again
    await ok(
      patch(t, `/v1/sessions/${session!.id}`, manager.header, {
        title: null,
        expectedRevision: same.revision,
      }),
    );
    expect((await eventOf(eventId)).title).toBe('Toddler time');
  });

  it('SPK-COMMS-005: a new time given together with the first space tells the family the old time and the new one', async () => {
    const pitch = await pitchNamed('Field E3');
    const offeringId = await clinic('Winter futsal');
    const family = await enrolledFamily(offeringId);
    const [session] = await ok<Session[]>(
      batch(offeringId, { sessions: [slot('2027-02-18')] }),
      201,
    );
    await ok(
      patch(t, `/v1/sessions/${session!.id}`, manager.header, {
        ...slot('2027-02-18', '19:00', '20:00'),
        resourceIds: [pitch.pitchId],
        expectedRevision: session!.revision,
      }),
    );
    await drain(t);
    const changed = (await inboxOf(family)).filter((n) => n.title.startsWith('Schedule changed'));
    expect(changed).toHaveLength(1);
    expect(changed[0]?.body).toMatch(/Was: .*5:00.*Now: .*7:00/s);
  });

  it('SPK-FAC-003 / SPK-AT-002: closing the field cancels the session a program manager made there and tells its family once', async () => {
    const pitch = await pitchNamed('Field F');
    const offeringId = await clinic('Goalkeeping');
    const family = await enrolledFamily(offeringId);
    const [closed, open] = await ok<Session[]>(
      batch(offeringId, {
        sessions: [slot('2027-03-02'), slot('2027-03-09')],
        resourceIds: [pitch.northHalfId],
      }),
      201,
    );
    const scheduler = await staff(t, ['general_manager']);
    const closure = await ok<{ id: string; revision: number }>(
      post(t, '/v1/closures', scheduler.header, {
        facilityId: t.facilityId,
        resourceId: pitch.pitchId,
        interval: { start: at('2027-03-02', '08:00'), end: at('2027-03-02', '22:00') },
        reason: 'Standing water',
      }),
      201,
    );
    await ok(
      post(t, `/v1/closures/${closure.id}/apply`, scheduler.header, {
        mode: 'cancel_affected',
        expectedRevision: closure.revision,
      }),
    );
    await drain(t);
    const after = await listed(offeringId);
    expect(after.find((s) => s.id === closed!.id)?.status).toBe('canceled');
    expect(after.find((s) => s.id === open!.id)?.status).toBe('scheduled');
    const told = (await inboxOf(family)).filter((n) => /cancel/i.test(n.title));
    expect(told).toHaveLength(1);
    expect(told[0]?.body).toContain('Goalkeeping');
  });

  it('SPK-CAT-002 / §4.6: a canceled or started session, a past time and an empty change are refused', async () => {
    const offeringId = await clinic('Refusals');
    const rows = await ok<Session[]>(
      batch(offeringId, { sessions: [slot('2027-01-09'), slot('2027-02-24')] }),
      201,
    );
    const started = rows[0]!;
    const canceled = rows[1]!;
    await ok(
      post(t, `/v1/sessions/${canceled.id}/cancel`, manager.header, {
        reason: 'Not needed',
        expectedRevision: canceled.revision,
      }),
    );
    const change = async (id: string, body: object) =>
      (await patch(t, `/v1/sessions/${id}`, manager.header, body)).body as Refusal;
    expect(
      await change(canceled.id, { title: 'Back again', expectedRevision: canceled.revision + 1 }),
    ).toMatchObject({ code: 'INVALID_TRANSITION' });
    expect(
      await change(started.id, {
        ...slot('2027-02-25'),
        expectedRevision: started.revision,
      }),
    ).toMatchObject({ code: 'VALIDATION_FAILED' });
    const [open] = await ok<Session[]>(batch(offeringId, { sessions: [slot('2027-02-26')] }), 201);
    expect(
      await change(open!.id, { ...slot('2027-01-08'), expectedRevision: open!.revision }),
    ).toMatchObject({ code: 'VALIDATION_FAILED' });
    expect(await change(open!.id, { expectedRevision: open!.revision })).toMatchObject({
      code: 'VALIDATION_FAILED',
    });
    // only one way of naming the space at a time, and a reversed time is no session
    expect(
      (
        await post(t, `/v1/offerings/${offeringId}/sessions`, manager.header, {
          ...slot('2027-02-27'),
          resourceIds: [newId()],
          schedulingEventId: newId(),
        })
      ).status,
    ).toBe(400);
    expect(
      (await batch(offeringId, { sessions: [slot('2027-02-27', '18:00', '17:00')] })).status,
    ).toBe(400);
    expect(
      (
        await patch(t, `/v1/sessions/${open!.id}`, desk.header, {
          title: 'No authority',
          expectedRevision: open!.revision,
        })
      ).status,
    ).toBe(403);
  });
});
