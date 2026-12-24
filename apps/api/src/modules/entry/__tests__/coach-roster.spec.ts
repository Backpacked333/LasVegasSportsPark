import type { ActivityAttendance } from '@sportspark/contracts';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { TestApp } from '../../../testing';
import { createSessionBookingFixture } from '../../enrollment';
import { createPersonFixture } from '../../identity';
import { createAssignmentFixture } from '../../workforce';
import {
  enroll,
  entryTestApp,
  family,
  post,
  program,
  sessionRef,
  staffMember,
  type Actor,
  type Family,
  type Program,
} from './support';

/**
 * Tour issue 3-2 (SPK-ENTRY-001, SPK-UX-007, §4.14): the assigned coach records attendance for the
 * children expected in the session from `GET /v1/attendance` alone, with every optional capability
 * off, as a new organization starts. The read names who the session expects (registered, or booked
 * into this one session); the whole-offering enrollment list and the session's bookings stay desk
 * reads, refused to the coach as before.
 */
describe('the assigned coach’s roster (tour issue 3-2)', () => {
  let t: TestApp;
  let desk: Actor;
  let coach: Actor;
  let fam: Family;
  let p: Program;
  let makeupChild: string;
  let canceledChild: string;

  const readAs = (actor: Actor) =>
    t.http
      .get(
        `/v1/attendance?activityType=session&activityId=${p.sessionId}&offeringId=${p.offering.offeringId}`,
      )
      .set(actor.header);

  beforeAll(async () => {
    t = await entryTestApp();
    desk = await staffMember(t, ['front_desk']);
    const manager = await staffMember(t, ['program_manager']);
    coach = await staffMember(t, ['coach']);
    fam = await family(t, desk, ['view', 'pay', 'register', 'collect']);
    p = await program(t, manager);
    await enroll(t, p, fam.childA, fam.guardian.personId);
    await enroll(t, p, fam.childB, fam.guardian.personId);
    makeupChild = await createPersonFixture(t, { kind: 'child', givenName: 'Mia' });
    canceledChild = await createPersonFixture(t, { kind: 'child', givenName: 'Cal' });
    const booking = {
      offeringId: p.offering.offeringId,
      sessionId: p.sessionId,
      scheduledStart: new Date(p.start),
      scheduledEnd: new Date(p.end),
    };
    await createSessionBookingFixture(t, {
      ...booking,
      participantPersonId: makeupChild,
      kind: 'makeup',
    });
    await createSessionBookingFixture(t, {
      ...booking,
      participantPersonId: canceledChild,
      kind: 'trial',
      status: 'canceled',
    });
    // Registered and booked into the same session: one place on the list, not two.
    await createSessionBookingFixture(t, {
      ...booking,
      participantPersonId: fam.childA,
      kind: 'pickup',
    });
    await createAssignmentFixture(t, {
      targetType: 'session',
      targetId: p.sessionId,
      offeringId: p.offering.offeringId,
      personId: coach.personId,
      kind: 'coach',
      role: 'head_coach',
      status: 'accepted',
      scheduledStart: p.start,
      scheduledEnd: p.end,
    });
  });
  afterAll(async () => {
    await t.close();
  });

  it('SPK-ENTRY-001, SPK-UX-007: with every optional capability off, the coach’s attendance read names every child expected, and the coach records one of them', async () => {
    const read = await readAs(coach);
    expect(read.status, JSON.stringify(read.body)).toBe(200);
    const body = read.body as ActivityAttendance;
    expect(
      body.expected
        ?.map((e) => ({ personId: e.personId, via: e.via, booked: e.enrollmentId === null }))
        .sort((x, y) => x.personId.localeCompare(y.personId)),
    ).toEqual(
      [
        { personId: fam.childA, via: 'enrollment', booked: false },
        { personId: fam.childB, via: 'enrollment', booked: false },
        // A makeup booked into this one session (SPK-YOUTH-003).
        { personId: makeupChild, via: 'booking', booked: true },
      ].sort((x, y) => x.personId.localeCompare(y.personId)),
    );
    expect(body.expected?.every((e) => e.displayName !== null)).toBe(true);
    expect(body.expected?.every((e) => e.addons.length === 0)).toBe(true);

    const recorded = await post(t, '/v1/attendance-observations', coach, {
      personId: fam.childA,
      activity: sessionRef(p),
      observedState: 'present',
    });
    expect(recorded.status, JSON.stringify(recorded.body)).toBe(201);
  });

  it('SPK-ENTRY-001: a canceled booking is not expected', async () => {
    const body = (await readAs(coach)).body as ActivityAttendance;
    expect(body.expected?.map((e) => e.personId)).not.toContain(canceledChild);
  });

  it('§4.14: the list carries names only, never a date of birth or a contact', async () => {
    const body = (await readAs(coach)).body as ActivityAttendance;
    for (const entry of body.expected ?? []) {
      expect(Object.keys(entry).sort()).toEqual([
        'addons',
        'colour',
        'displayName',
        'enrollmentId',
        'familyName',
        'givenName',
        'personId',
        'via',
      ]);
    }
  });

  it('§4.14: a coach who is not assigned is refused, and a parent reading one child gets no list', async () => {
    const other = await staffMember(t, ['coach']);
    expect([403, 404]).toContain((await readAs(other)).status);
    const parent = await t.http
      .get(
        `/v1/attendance?activityType=session&activityId=${p.sessionId}&offeringId=${p.offering.offeringId}&personId=${fam.childA}`,
      )
      .set(fam.guardian.header);
    expect(parent.status, JSON.stringify(parent.body)).toBe(200);
    expect((parent.body as ActivityAttendance).expected).toBeNull();
  });

  it('SPK-PAY-014 (PA-03): price tiers and add-ons change nothing about who is on the list', async () => {
    const before = (await readAs(coach)).body as ActivityAttendance;
    await t.enableCapability('price_tiers_addons');
    const after = (await readAs(coach)).body as ActivityAttendance;
    expect(after.expected).toEqual(before.expected);
  });

  it('§4.14: the whole-offering enrollment list and the session’s bookings stay desk reads', async () => {
    const enrollments = await t.http
      .get(`/v1/enrollments?offeringId=${p.offering.offeringId}&status=confirmed&limit=200`)
      .set(coach.header);
    expect(enrollments.status).toBe(400);
    const bookings = await t.http
      .get(`/v1/session-bookings?sessionId=${p.sessionId}&status=confirmed`)
      .set(coach.header);
    expect(bookings.status).toBe(403);
    const deskList = await t.http
      .get(`/v1/enrollments?offeringId=${p.offering.offeringId}&status=confirmed&limit=200`)
      .set(desk.header);
    expect(deskList.status).toBe(200);
  });

  it('SPK-IAM-007: a child whose duplicate record was merged is on the list once, as the record that stays, with the attendance already recorded', async () => {
    const recorded = await post(t, '/v1/attendance-observations', coach, {
      personId: fam.childB,
      activity: sessionRef(p),
      observedState: 'present',
    });
    expect(recorded.status, JSON.stringify(recorded.body)).toBe(201);
    const kept = await createPersonFixture(t, { kind: 'child', givenName: 'Bo' });
    const admin = await staffMember(t, ['system_administrator']);
    const flagged = await post(t, '/v1/duplicate-candidates', admin, {
      personAId: kept,
      personBId: fam.childB,
      reasons: ['same name and birthday'],
      score: 90,
    });
    expect(flagged.status, JSON.stringify(flagged.body)).toBe(201);
    const merged = await post(t, `/v1/duplicate-candidates/${flagged.body.id}/merge`, admin, {
      survivorPersonId: kept,
      reason: 'Confirmed by the family',
    });
    expect(merged.status, JSON.stringify(merged.body)).toBe(201);

    const body = (await readAs(coach)).body as ActivityAttendance;
    expect(body.expected?.map((e) => e.personId).sort()).toEqual(
      [fam.childA, kept, makeupChild].sort(),
    );
    expect(body.expected?.find((e) => e.personId === kept)?.givenName).toBe('Bo');
    expect(body.people.find((x) => x.personId === kept)?.effectiveState).toBe('present');
    expect(body.people.map((x) => x.personId)).not.toContain(fam.childB);
  });
});
