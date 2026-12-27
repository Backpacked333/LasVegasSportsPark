import { newId } from '@sportspark/contracts';
import { json } from '@sportspark/db';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { TestApp } from '../../../testing';
import { createPersonFixture, createRelationshipFixture } from '../../identity';
import { at } from '../../scheduling';
import { createAssignmentFixture } from '../../workforce';
import {
  adultCustomer,
  enroll,
  entryTestApp,
  exceptionsOf,
  expectPgError,
  post,
  program,
  sessionRef,
  staffMember,
  TODAY,
  type Actor,
  type Program,
} from './support';

/**
 * SPK-ENTRY-007, §4.9: a child leaves once. Whoever releases second is told when and with whom the
 * child left, every staff screen reads the same answer, the database refuses the second of two
 * releases of one arrival, and an open dispute sends the coach to the desk (SPK-IAM-005).
 */
describe('a child is released once (SPK-ENTRY-007, §4.9)', () => {
  let t: TestApp;
  let desk: Actor;
  let coach: Actor;
  let p: Program;
  let child: string;
  let mother: Actor;
  let aunt: Actor;

  beforeAll(async () => {
    t = await entryTestApp();
    await t.db
      .updateTable('facilities')
      .set({ settings: json({ entry: { approvedOutageProcedures: ['OUTAGE-PROC-1'] } }) })
      .where('id', '=', t.facilityId)
      .execute();
    desk = await staffMember(t, ['front_desk']);
    p = await program(t, await staffMember(t, ['program_manager']));
    coach = await staffMember(t, ['coach']);
    await createAssignmentFixture(t, {
      targetType: 'session',
      targetId: p.sessionId,
      offeringId: p.offering.offeringId,
      personId: coach.personId,
      kind: 'coach',
      status: 'accepted',
      scheduledStart: p.start,
      scheduledEnd: p.end,
    });
  });
  afterAll(async () => {
    await t.close();
  });

  beforeEach(async () => {
    t.clock.set(at(TODAY, '10:55'));
    child = await createPersonFixture(t, { kind: 'child', givenName: 'Ava' });
    mother = await adultCustomer(t, { givenName: 'Mia' });
    aunt = await adultCustomer(t, { givenName: 'Rosa' });
    for (const adult of [mother, aunt]) {
      await createRelationshipFixture(t, {
        actorPersonId: adult.personId,
        subjectPersonId: child,
        permissions: ['view', 'collect'],
      });
    }
    await enroll(t, p, child, mother.personId);
  });

  const arrive = async () => {
    const res = await post(t, '/v1/visits', desk, {
      facilityId: t.facilityId,
      arrivals: [{ personId: child, visitorCategory: 'participant' }],
    });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    return res.body.visits[0].id as string;
  };
  const release = (actor: Actor, collector: Actor, extra: object = {}) =>
    post(t, '/v1/releases', actor, {
      facilityId: t.facilityId,
      childPersonId: child,
      collector: { personId: collector.personId },
      activity: sessionRef(p),
      ...extra,
    });
  const released = () =>
    t.db
      .selectFrom('release_records')
      .select(['id', 'collector_person_id', 'source'])
      .where('child_person_id', '=', child)
      .where('outcome', '=', 'released')
      .execute();
  const attendance = (actor: Actor, query: object = {}) =>
    t.http
      .get('/v1/attendance')
      .set(actor.header)
      .query({
        activityType: 'session',
        activityId: p.sessionId,
        offeringId: p.offering.offeringId,
        ...query,
      });
  const rowOf = (body: { people: { personId: string; latestRelease?: unknown }[] }) =>
    body.people.find((row) => row.personId === child);

  it('SPK-ENTRY-007: the second release is refused and says when and with whom the child left', async () => {
    await arrive();
    expect((await release(coach, mother)).body.release.outcome).toBe('released');
    const leftAt = t.clock.now().toISOString();
    t.clock.advance(60_000);
    const second = await release(desk, aunt, { identityCheck: 'photo_id' });
    expect(second.status, JSON.stringify(second.body)).toBe(409);
    expect(second.body).toMatchObject({
      code: 'RESOURCE_CONFLICT',
      details: { code: 'already_released', releasedAt: leftAt },
    });
    expect(second.body.details.collectorDisplayName).toMatch(/^Mia /);
    expect(await released()).toHaveLength(1);
  });

  it('SPK-ENTRY-007: a child released from the field without an arrival is not released again at the desk', async () => {
    expect((await release(coach, mother)).status).toBe(201);
    const again = await release(desk, aunt, { activity: undefined });
    expect(again.status).toBe(409);
    expect(again.body.details.code).toBe('already_released');
  });

  it('SPK-ENTRY-007: a child seen again on an arrival that was left open is released again, and the arrival ends', async () => {
    const visitId = await arrive();
    const first = await release(desk, mother, { recordDeparture: false });
    expect(first.body).toMatchObject({ release: { outcome: 'released' }, departure: null });
    t.clock.advance(5 * 60_000);
    const seen = await post(t, '/v1/attendance-observations', coach, {
      personId: child,
      activity: sessionRef(p),
      observedState: 'present',
    });
    expect(seen.status, JSON.stringify(seen.body)).toBe(201);
    t.clock.advance(5 * 60_000);
    const again = await release(coach, aunt);
    expect(again.status, JSON.stringify(again.body)).toBe(201);
    expect(again.body).toMatchObject({
      release: { outcome: 'released' },
      departure: { visitId },
    });
    expect(await released()).toHaveLength(2);
  });

  it('SPK-ENTRY-007: a child who came back can be released again', async () => {
    await arrive();
    expect((await release(desk, mother)).status).toBe(201);
    t.clock.advance(10 * 60_000);
    await arrive();
    t.clock.advance(10 * 60_000);
    const later = await release(desk, aunt);
    expect(later.status, JSON.stringify(later.body)).toBe(201);
    expect(later.body.release.outcome).toBe('released');
    expect(await released()).toHaveLength(2);
  });

  it('§4.9: two members of staff releasing one child at the same moment store one release', async () => {
    for (let round = 0; round < 5; round += 1) {
      await arrive();
      const [a, b] = await Promise.all([release(desk, mother), release(coach, aunt)]);
      expect([a.status, b.status].sort(), JSON.stringify([a.body, b.body])).toEqual([201, 409]);
      expect([a, b].find((r) => r.status === 409)?.body.details.code).toBe('already_released');
      expect(await released()).toHaveLength(round + 1);
      t.clock.advance(60_000);
    }
  });

  it('§4.9: the database refuses a second online release of one arrival', async () => {
    const visitId = await arrive();
    const first = await release(desk, mother);
    expect(first.body.release.visitId).toBe(visitId);
    const row = await t.db
      .selectFrom('release_records')
      .selectAll()
      .where('id', '=', first.body.release.id)
      .executeTakeFirstOrThrow();
    const copy = (over: object) =>
      t.db
        .insertInto('release_records')
        .values({
          ...row,
          collector_permissions: [...row.collector_permissions],
          staff_actor: json(row.staff_actor),
          id: newId(),
          ...over,
        } as never)
        .execute();
    await expectPgError(copy({}), '23505');
    // SPK-ENTRY-007: an identity check is about a named adult.
    await expectPgError(
      copy({
        visit_id: null,
        collector_person_id: null,
        collector_description: 'An adult',
        identity_check: 'photo_id',
      }),
      '23514',
    );
    expect(await released()).toHaveLength(1);
  });

  it('§4.15: an offline release of a child who had already left is recorded, and the contradiction is raised', async () => {
    await arrive();
    expect((await release(desk, mother)).status).toBe(201);
    t.clock.advance(5 * 60_000);
    const sync = await post(t, '/v1/offline-sync', desk, {
      deviceId: 'tablet-1',
      clientBatchId: newId(),
      facilityId: t.facilityId,
      snapshot: { reference: 'roster', takenAt: at(TODAY, '10:50') },
      items: [
        {
          kind: 'release',
          clientObservationId: newId(),
          observedAt: t.clock.now().toISOString(),
          childPersonId: child,
          collector: { personId: aunt.personId },
          activity: sessionRef(p),
          manualProcedureReference: 'OUTAGE-PROC-1',
        },
      ],
    });
    expect(sync.status, JSON.stringify(sync.body)).toBe(201);
    expect(sync.body.items[0]).toMatchObject({
      outcome: 'accepted_with_conflict',
      reason: 'already_released',
    });
    expect((await released()).map((r) => r.source).sort()).toEqual(['offline_sync', 'online']);
    const raised = (await exceptionsOf(t, 'entry.child_released_twice')).filter((e) =>
      sync.body.exceptionIds.includes(e.id),
    );
    expect(raised).toHaveLength(1);
    expect(raised[0]).toMatchObject({ severity: 'critical' });
    // §4.14: the card names neither the child nor the adults.
    expect(JSON.stringify(raised[0])).not.toMatch(/Ava|Mia|Rosa/);
  });

  it('SPK-ENTRY-007, §4.14: every staff read of the session says who has left and with whom; the family read does not', async () => {
    await post(t, '/v1/attendance-observations', coach, {
      personId: child,
      activity: sessionRef(p),
      observedState: 'present',
    });
    expect(rowOf((await attendance(desk)).body)?.latestRelease).toBeNull();
    t.clock.advance(60_000);
    expect((await release(coach, mother)).status).toBe(201);
    for (const reader of [desk, coach]) {
      expect(rowOf((await attendance(reader)).body)?.latestRelease).toEqual({
        releasedAt: t.clock.now().toISOString(),
        collectorDisplayName: expect.stringMatching(/^Mia /),
        staffDisplayName: expect.any(String),
      });
    }
    const family = await attendance(mother, { personId: child });
    expect(family.status, JSON.stringify(family.body)).toBe(200);
    expect(rowOf(family.body)).toBeDefined();
    expect(JSON.stringify(family.body)).not.toContain('latestRelease');
  });

  describe('releasing at the desk without a pass (SPK-ENTRY-007)', () => {
    const collectors = (actor: Actor, query: object) =>
      t.http
        .get('/v1/releases/authorized-collectors')
        .set(actor.header)
        .query({ participantPersonId: child, ...query });

    it('SPK-ENTRY-007: the desk lists the adults of a child on site without a session, and records the ID check', async () => {
      const facility = { facilityId: t.facilityId };
      expect((await collectors(desk, facility)).status, 'not on site yet').toBe(404);
      await arrive();
      const list = await collectors(desk, facility);
      expect(list.status, JSON.stringify(list.body)).toBe(200);
      expect(list.body.collectors.map((c: { givenName: string }) => c.givenName).sort()).toEqual([
        'Mia',
        'Rosa',
      ]);
      const done = await release(desk, aunt, { activity: undefined, identityCheck: 'photo_id' });
      expect(done.status, JSON.stringify(done.body)).toBe(201);
      expect(done.body.release).toMatchObject({ outcome: 'released', identityCheck: 'photo_id' });
      // §4.14: the family sees who collected, not how staff checked.
      const seen = await t.http.get(`/v1/releases/${done.body.release.id}`).set(mother.header);
      expect(seen.status).toBe(200);
      expect(seen.body.identityCheck).toBeNull();
    });

    it('SPK-ENTRY-007: a coach cannot use the desk form, and it names the facility or the activity', async () => {
      await arrive();
      expect((await collectors(coach, { facilityId: t.facilityId })).status).toBe(403);
      expect((await collectors(desk, {})).status).toBe(400);
      expect(
        (
          await collectors(desk, {
            facilityId: t.facilityId,
            activityType: 'session',
            activityId: p.sessionId,
            offeringId: p.offering.offeringId,
          })
        ).status,
      ).toBe(400);
    });

    it('SPK-AT-016: an adult taken off the list since it was read is refused, photo ID or not, and so is a described stranger', async () => {
      await arrive();
      expect((await collectors(desk, { facilityId: t.facilityId })).body.collectors).toHaveLength(
        2,
      );
      await t.db
        .updateTable('access_grants')
        .set({
          revoked_at: t.clock.now(),
          revoked_by: json({ kind: 'system', actorLabel: 'test' }),
        })
        .where('actor_person_id', '=', aunt.personId)
        .where('permission', '=', 'collect')
        .execute();
      const denied = await release(desk, aunt, { identityCheck: 'photo_id' });
      expect(denied.body.release).toMatchObject({
        outcome: 'not_released',
        verificationOutcome: 'denied',
      });
      const described = await post(t, '/v1/releases', desk, {
        facilityId: t.facilityId,
        childPersonId: child,
        collector: { description: 'A tall man in a blue jacket' },
      });
      expect(described.body.release.outcome).toBe('not_released');
      expect(await released()).toHaveLength(0);
    });
  });

  describe('while somebody disputes who may collect the child (SPK-IAM-005)', () => {
    const dispute = async (opener: Actor) => {
      const res = await post(t, '/v1/access-reviews', opener, {
        subjectPersonId: child,
        reason: 'We disagree about who collects',
        ownerRole: 'general_manager',
        parties: [],
        evidence: [],
      });
      expect(res.status, JSON.stringify(res.body)).toBe(201);
      return res.body.id as string;
    };
    const restrictions = async (actor: Actor) => {
      const res = await t.http.get('/v1/releases/authorized-collectors').set(actor.header).query({
        activityType: 'session',
        activityId: p.sessionId,
        offeringId: p.offering.offeringId,
        participantPersonId: child,
      });
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      return {
        names: res.body.collectors.map((c: { givenName: string }) => c.givenName).sort(),
        review: res.body.restrictions.find(
          (r: { code: string }) => r.code === 'access_review_open',
        ) as { message: string } | undefined,
      };
    };

    it("SPK-IAM-005: a family's review leaves the list as it is; the coach is told to call the desk and cannot release, the desk can", async () => {
      await arrive();
      expect((await restrictions(coach)).review).toBeUndefined();
      await dispute(mother);
      const atField = await restrictions(coach);
      expect(atField.names).toEqual(['Mia', 'Rosa']);
      expect(atField.review?.message).toMatch(/Call the desk/);
      expect(atField.review?.message).not.toMatch(/disput|review|manager/i);
      expect((await restrictions(desk)).review?.message).toMatch(/manager is deciding/);

      const refused = await release(coach, mother);
      expect(refused.status, JSON.stringify(refused.body)).toBe(201);
      expect(refused.body.release).toMatchObject({
        outcome: 'not_released',
        verificationOutcome: 'denied',
      });
      expect(refused.body.release.denialReason).toMatch(/Call the desk/);
      const waiting = await exceptionsOf(t, 'entry.pickup_needs_desk');
      expect(waiting.some((e) => e.affected_id === refused.body.release.id)).toBe(true);

      const atDesk = await release(desk, mother, { identityCheck: 'photo_id' });
      expect(atDesk.body.release.outcome).toBe('released');
    });

    it('SPK-IAM-005, SPK-ENTRY-007: after a desk hold the held adult is refused and the other one still collects', async () => {
      await arrive();
      const reviewId = await dispute(desk);
      const held = await post(t, `/v1/access-reviews/${reviewId}/pickup-hold`, desk, {
        personIds: [aunt.personId],
        reason: 'Order shown at the desk',
      });
      expect(held.status, JSON.stringify(held.body)).toBe(200);
      expect((await restrictions(desk)).names).toEqual(['Mia']);
      expect((await release(desk, aunt)).body.release).toMatchObject({
        outcome: 'not_released',
        verificationOutcome: 'denied',
      });
      expect((await release(desk, mother)).body.release.outcome).toBe('released');
    });
  });
});
