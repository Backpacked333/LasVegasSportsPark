import type { ActivityAttendance } from '@sportspark/contracts';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { TestApp } from '../../../testing';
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
 * Tour issue 3-2 (SPK-ENTRY-001, SPK-UX-007, SPK-PAY-014 PA-03, §4.14): the assigned coach records
 * attendance for the children enrolled in the session from `GET /v1/attendance` alone. The read
 * names who the session expects; the whole-offering enrollment list and the session's bookings
 * stay desk reads, refused to the coach as before.
 */
describe('the assigned coach’s roster (tour issue 3-2)', () => {
  let t: TestApp;
  let desk: Actor;
  let coach: Actor;
  let fam: Family;
  let p: Program;

  beforeAll(async () => {
    t = await entryTestApp();
    await t.enableCapability('price_tiers_addons');
    desk = await staffMember(t, ['front_desk']);
    const manager = await staffMember(t, ['program_manager']);
    coach = await staffMember(t, ['coach']);
    fam = await family(t, desk, ['view', 'pay', 'register', 'collect']);
    p = await program(t, manager);
    await enroll(t, p, fam.childA, fam.guardian.personId);
    await enroll(t, p, fam.childB, fam.guardian.personId);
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

  it('SPK-ENTRY-001, SPK-UX-007: the coach’s attendance read names the enrolled children, and the coach records one of them', async () => {
    const read = await t.http
      .get(
        `/v1/attendance?activityType=session&activityId=${p.sessionId}&offeringId=${p.offering.offeringId}`,
      )
      .set(coach.header);
    expect(read.status, JSON.stringify(read.body)).toBe(200);
    const body = read.body as ActivityAttendance;
    expect(body.expected?.map((e) => e.personId).sort()).toEqual([fam.childA, fam.childB].sort());
    expect(body.expected?.every((e) => e.displayName !== null)).toBe(true);

    const recorded = await post(t, '/v1/attendance-observations', coach, {
      personId: fam.childA,
      activity: sessionRef(p),
      observedState: 'present',
    });
    expect(recorded.status, JSON.stringify(recorded.body)).toBe(201);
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
});
