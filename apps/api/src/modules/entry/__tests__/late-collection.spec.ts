import { json } from '@sportspark/db';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { EventHandlerRegistry, PeriodicJobRegistry, UnitOfWork } from '../../../kernel';
import { setCapability, type TestApp } from '../../../testing';
import { createPersonFixture, createRelationshipFixture } from '../../identity';
import { at } from '../../scheduling';
import { EntryEvents } from '../entry.events';
import { CHILD_STILL_ON_SITE, CHILDREN_STILL_ON_SITE_JOB } from '../services/late-collection-items';
import { NOTIFY_CHILD_COLLECTED } from '../services/release-notices';
import {
  adultCustomer,
  drainOutbox,
  enroll,
  entryTestApp,
  exceptionsOf,
  post,
  program,
  sessionRef,
  staffMember,
  TODAY,
  type Actor,
  type Program,
} from './support';

/**
 * SPK-ENTRY-007, SPK-UX-006: a child still on site after their last activity is raised to the front
 * desk, once, and the item closes when the child leaves; and the family hears that the child was
 * collected. Both belong to checked pickup (DEC-075) and stay silent while it is off.
 */
describe('a child nobody collected (SPK-ENTRY-007)', () => {
  let t: TestApp;
  let desk: Actor;
  let p: Program;
  let later: Program;
  let child: string;
  let mother: Actor;

  beforeAll(async () => {
    t = await entryTestApp();
    desk = await staffMember(t, ['front_desk']);
    const manager = await staffMember(t, ['program_manager']);
    p = await program(t, manager);
    later = await program(t, manager, { from: '12:00', to: '13:00' });
  });
  afterAll(async () => {
    await t.close();
  });

  beforeEach(async () => {
    // Off and on again: the check is on since long before the day of the test.
    await setCapability(t.db, t.organizationId, 'supervised_pickup', false);
    await setCapability(t.db, t.organizationId, 'supervised_pickup', true);
    await t.db
      .updateTable('facilities')
      .set({ settings: json({}) })
      .where('id', '=', t.facilityId)
      .execute();
    t.clock.set(at(TODAY, '09:55'));
    // The clock goes back for each test: a lease from later the same day would keep the job waiting.
    await t.db.deleteFrom('periodic_job_leases').execute();
    child = await createPersonFixture(t, { kind: 'child', givenName: 'Ava' });
    mother = await adultCustomer(t, { givenName: 'Mia' });
    await createRelationshipFixture(t, {
      actorPersonId: mother.personId,
      subjectPersonId: child,
      permissions: ['view', 'collect', 'register', 'receive_messages'],
    });
    await enroll(t, p, child, mother.personId);
    await enroll(t, later, child, mother.personId);
  });

  const arrive = async (personId = child, visitorCategory = 'participant') => {
    const res = await post(t, '/v1/visits', desk, {
      facilityId: t.facilityId,
      arrivals: [{ personId, visitorCategory }],
    });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    return res.body.visits[0] as { id: string; revision: number };
  };
  const checkIn = async (activity: Program, personId = child) => {
    const res = await post(t, '/v1/session-checkins', desk, {
      activity: sessionRef(activity),
      personId,
    });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(res.body.status, JSON.stringify(res.body.issues)).toBe('admitted');
    return res.body as { id: string; revision: number };
  };
  const release = (collector: Actor, extra: object = {}) =>
    post(t, '/v1/releases', desk, {
      facilityId: t.facilityId,
      childPersonId: child,
      collector: { personId: collector.personId },
      identityCheck: 'photo_id',
      ...extra,
    });
  const runJob = async () => {
    const [summary] = await t.runPeriodicJobs([CHILDREN_STILL_ON_SITE_JOB]);
    expect(summary).toMatchObject({ ran: true, failed: false });
    return summary?.processed ?? 0;
  };
  const itemsOf = async (visitId: string) =>
    (await exceptionsOf(t, CHILD_STILL_ON_SITE)).filter((e) => e.affected_id === visitId);

  it('SPK-ENTRY-007: 15 minutes after the last activity the front desk gets one high item, however often the job runs', async () => {
    expect(t.app.get(PeriodicJobRegistry).get(CHILDREN_STILL_ON_SITE_JOB)).toMatchObject({
      intervalSeconds: 300,
      failureOwner: 'front_desk',
    });
    const visit = await arrive();
    await checkIn(p);
    t.clock.set(at(TODAY, '11:14'));
    await runJob();
    expect(await itemsOf(visit.id)).toEqual([]);
    t.clock.set(at(TODAY, '11:15'));
    expect(await runJob()).toBe(1);
    t.clock.set(at(TODAY, '11:20'));
    expect(await runJob()).toBe(0);
    const items = await itemsOf(visit.id);
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      severity: 'high',
      status: 'open',
      owner_queue: 'front_desk',
      facility_id: t.facilityId,
      affected_type: 'visit',
      details: { personId: child, activityId: p.sessionId, endedAt: at(TODAY, '11:00') },
    });
    // §4.14: the item names nobody; the screen that opens from it reads names under its own rules.
    expect(JSON.stringify(items[0])).not.toMatch(/Ava|Mia/);
  });

  it('SPK-ENTRY-007: recording who collected the child closes the item, in the same step', async () => {
    const visit = await arrive();
    await checkIn(p);
    t.clock.set(at(TODAY, '11:30'));
    await runJob();
    const released = await release(mother);
    expect(released.status, JSON.stringify(released.body)).toBe(201);
    expect(released.body.release.outcome).toBe('released');
    expect(await itemsOf(visit.id)).toEqual([
      expect.objectContaining({ status: 'resolved', resolution: { settledBy: 'departed' } }),
    ]);
    t.clock.set(at(TODAY, '11:40'));
    expect(await runJob()).toBe(0);
  });

  it('SPK-ENTRY-007: an arrival that was a mistake closes the item when it is voided', async () => {
    const visit = await arrive();
    const checkin = await checkIn(p);
    t.clock.set(at(TODAY, '11:30'));
    await runJob();
    const withdrawn = await post(t, `/v1/session-checkins/${checkin.id}/withdraw`, desk, {
      expectedRevision: checkin.revision,
      reason: 'Wrong child',
    });
    expect(withdrawn.status, JSON.stringify(withdrawn.body)).toBe(200);
    const voided = await post(t, `/v1/visits/${visit.id}/void`, desk, {
      expectedRevision: visit.revision,
      reason: 'Wrong child',
    });
    expect(voided.status, JSON.stringify(voided.body)).toBe(200);
    expect(await itemsOf(visit.id)).toEqual([
      expect.objectContaining({ status: 'resolved', resolution: { settledBy: 'arrival_voided' } }),
    ]);
  });

  it('SPK-ENTRY-007: a child with a later activity is raised after that one, not between the two', async () => {
    const visit = await arrive();
    await checkIn(p);
    t.clock.set(at(TODAY, '11:30'));
    expect(await runJob()).toBe(1);
    await checkIn(later);
    expect(await itemsOf(visit.id)).toEqual([
      expect.objectContaining({ status: 'resolved', resolution: { settledBy: 'later_activity' } }),
    ]);
    t.clock.set(at(TODAY, '12:59'));
    expect(await runJob()).toBe(0);
    t.clock.set(at(TODAY, '13:15'));
    expect(await runJob()).toBe(1);
    expect((await itemsOf(visit.id)).filter((e) => e.status === 'open')).toHaveLength(1);
  });

  it('§6.6: a facility sets its own waiting time', async () => {
    await t.db
      .updateTable('facilities')
      .set({ settings: json({ entry: { lateCollectionMinutes: 45 } }) })
      .where('id', '=', t.facilityId)
      .execute();
    const visit = await arrive();
    await checkIn(p);
    t.clock.set(at(TODAY, '11:44'));
    await runJob();
    expect(await itemsOf(visit.id)).toEqual([]);
    t.clock.set(at(TODAY, '11:45'));
    await runJob();
    expect(await itemsOf(visit.id)).toHaveLength(1);
  });

  it('DEC-075: nothing is raised while the organization does not check pickup, and never for an adult', async () => {
    const adult = await adultCustomer(t, { givenName: 'Noor' });
    await enroll(t, p, adult.personId, adult.personId);
    const adultVisit = await arrive(adult.personId);
    await checkIn(p, adult.personId);
    t.clock.set(at(TODAY, '11:30'));
    await runJob();
    expect(await itemsOf(adultVisit.id)).toEqual([]);

    t.clock.set(at(TODAY, '09:56'));
    const visit = await arrive();
    await checkIn(p);
    await setCapability(t.db, t.organizationId, 'supervised_pickup', false);
    t.clock.set(at(TODAY, '11:40'));
    expect(await runJob()).toBe(0);
    expect(await itemsOf(visit.id)).toEqual([]);
  });

  it('DEC-075: turning the pickup check on raises nobody who arrived before it, and everybody after', async () => {
    await setCapability(t.db, t.organizationId, 'supervised_pickup', false);
    const before = await arrive();
    await checkIn(p);
    // Nobody recorded departures while the check was off, so these visits are still open.
    t.clock.set(at(TODAY, '11:50'));
    await setCapability(t.db, t.organizationId, 'supervised_pickup', true, t.clock.now());
    expect(await runJob()).toBe(0);
    expect(await itemsOf(before.id)).toEqual([]);

    child = await createPersonFixture(t, { kind: 'child', givenName: 'Ben' });
    await enroll(t, later, child, mother.personId);
    const after = await arrive();
    await checkIn(later);
    t.clock.set(at(TODAY, '13:15'));
    expect(await runJob()).toBe(1);
    expect(await itemsOf(after.id)).toHaveLength(1);
  });

  it('SPK-ENTRY-007: a child released without closing the arrival is not "still on site"', async () => {
    const visit = await arrive();
    await checkIn(p);
    t.clock.set(at(TODAY, '11:05'));
    const released = await release(mother, { recordDeparture: false });
    expect(released.body, JSON.stringify(released.body)).toMatchObject({
      release: { outcome: 'released' },
      departure: null,
    });
    t.clock.set(at(TODAY, '11:30'));
    await runJob();
    expect(await itemsOf(visit.id)).toEqual([]);
  });

  it('SPK-ENTRY-007: such a release closes an item that was already open', async () => {
    const visit = await arrive();
    await checkIn(p);
    t.clock.set(at(TODAY, '11:30'));
    await runJob();
    expect((await itemsOf(visit.id)).map((e) => e.status)).toEqual(['open']);
    expect((await release(mother, { recordDeparture: false })).status).toBe(201);
    expect((await itemsOf(visit.id)).map((e) => e.status)).toEqual(['resolved']);
  });

  describe('the family hears about the pickup (SPK-COMMS-002)', () => {
    const noticesOf = async (releaseId: string) =>
      t.db
        .selectFrom('notifications')
        .select(['id', 'title', 'body', 'category', 'protected', 'source_event_id'])
        .where('organization_id', '=', t.organizationId)
        .where('subject_type', '=', 'release')
        .where('subject_id', '=', releaseId)
        .execute();
    const toldAbout = async (notificationId: string) =>
      (
        await t.db
          .selectFrom('notification_recipients')
          .select('person_id')
          .where('notification_id', '=', notificationId)
          .execute()
      ).map((r) => r.person_id);

    it('SPK-ENTRY-007: guardians are told who was collected, when and by whom, once under replay', async () => {
      await arrive();
      await checkIn(p);
      t.clock.set(at(TODAY, '11:02'));
      const released = await release(mother);
      const releaseId = released.body.release.id as string;
      await drainOutbox(t);
      const notices = await noticesOf(releaseId);
      expect(notices).toHaveLength(1);
      expect(notices[0]).toMatchObject({
        title: 'Ava was collected',
        category: 'operational',
        protected: true,
      });
      expect(notices[0]?.body).toMatch(
        /^Ava was collected from .+ on Sat, Jan 16, 11:02 AM by Mia \S+\. If you did not expect this, call the front desk now\.$/,
      );
      expect(await toldAbout(notices[0]!.id)).toEqual([mother.personId]);

      const event = await t.db
        .selectFrom('outbox_events')
        .selectAll()
        .where('id', '=', notices[0]!.source_event_id!)
        .executeTakeFirstOrThrow();
      const handler = t.app
        .get(EventHandlerRegistry)
        .handlersFor(EntryEvents.releaseRecorded.type)
        .find((h) => h.name === NOTIFY_CHILD_COLLECTED);
      expect(handler).toBeDefined();
      await t.app.get(UnitOfWork).run(async ({ trx }) => {
        await handler!.handler(
          {
            id: event.id,
            type: event.event_type,
            organizationId: event.organization_id,
            aggregateType: event.aggregate_type,
            aggregateId: event.aggregate_id,
            occurredAt: new Date(event.occurred_at).toISOString(),
            correlationId: event.correlation_id,
            payload: event.payload,
          } as never,
          { trx } as never,
        );
      });
      expect(await noticesOf(releaseId)).toHaveLength(1);
    });

    it('§4.14: the collector is not named when somebody who is not a guardian also gets the message', async () => {
      const neighbor = await adultCustomer(t, { givenName: 'Nadia' });
      await createRelationshipFixture(t, {
        actorPersonId: neighbor.personId,
        subjectPersonId: child,
        permissions: ['receive_messages'],
      });
      await arrive();
      await checkIn(p);
      const released = await release(mother);
      await drainOutbox(t);
      const [notice] = await noticesOf(released.body.release.id);
      expect(notice?.body).toContain('by an adult from the pickup list.');
      expect(notice?.body).not.toContain('Mia');
    });

    it('SPK-IAM-005, §4.14: in a dispute the message says the child was collected, never by whom', async () => {
      const father = await adultCustomer(t, { givenName: 'Fred' });
      await createRelationshipFixture(t, {
        actorPersonId: father.personId,
        subjectPersonId: child,
        permissions: ['view', 'collect', 'register', 'receive_messages'],
      });
      await arrive();
      const review = await post(t, '/v1/access-reviews', desk, {
        subjectPersonId: child,
        reason: 'An order was shown at the desk',
        ownerRole: 'general_manager',
        parties: [],
        evidence: [],
      });
      expect(review.status, JSON.stringify(review.body)).toBe(201);
      const held = await post(t, `/v1/access-reviews/${review.body.id}/pickup-hold`, desk, {
        personIds: [father.personId],
        reason: 'An order was shown at the desk',
      });
      expect(held.status, JSON.stringify(held.body)).toBe(200);
      const collected = await release(mother);
      await drainOutbox(t);
      const [notice] = await noticesOf(collected.body.release.id);
      expect(await toldAbout(notice!.id)).toContain(father.personId);
      expect(notice?.body).toContain('by an adult from the pickup list.');
      expect(notice?.body).not.toContain('Mia');
    });

    it('SPK-IAM-005, §4.14: nor to a guardian who may no longer collect the child', async () => {
      const father = await adultCustomer(t, { givenName: 'Fred' });
      await createRelationshipFixture(t, {
        actorPersonId: father.personId,
        subjectPersonId: child,
        permissions: ['view', 'register', 'receive_messages'],
      });
      await arrive();
      const collected = await release(mother);
      await drainOutbox(t);
      const [notice] = await noticesOf(collected.body.release.id);
      expect(await toldAbout(notice!.id)).toContain(father.personId);
      expect(notice?.body).not.toContain('Mia');
    });

    it('SPK-ENTRY-007: a refused pickup sends no such message', async () => {
      const stranger = await adultCustomer(t, { givenName: 'Omar' });
      await arrive();
      const refused = await release(stranger);
      expect(refused.body.release.outcome).toBe('not_released');
      await drainOutbox(t);
      expect(await noticesOf(refused.body.release.id)).toEqual([]);
    });
  });
});
