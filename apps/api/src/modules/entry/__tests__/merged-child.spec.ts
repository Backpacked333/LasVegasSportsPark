import type { ActivityAttendance, PassScan, Visit } from '@sportspark/contracts';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { TestApp } from '../../../testing';
import { createSessionBookingFixture } from '../../enrollment';
import {
  createContactPointFixture,
  createPersonFixture,
  createRelationshipFixture,
} from '../../identity';
import { at } from '../../scheduling';
import { createAssignmentFixture } from '../../workforce';
import { CHILD_STILL_ON_SITE, CHILDREN_STILL_ON_SITE_JOB } from '../services/late-collection-items';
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
 * SPK-IAM-007: a merge rewrites no row, so a child's registration, form, arrival, attendance and
 * release keep the id they were recorded under. The lists name the record that stays; everything the
 * desk and the coach then do with that id must find what happened under the other one, whether the
 * merge came before the class or in the middle of it.
 */
describe('a child whose duplicate record was merged (SPK-IAM-007, SPK-ENTRY-007)', () => {
  let t: TestApp;
  let desk: Actor;
  let coach: Actor;
  let admin: Actor;
  let p: Program;
  /** The record the class was booked under, and the one that stays after the merge. */
  let old: string;
  let kept: string;
  let mother: Actor;

  beforeAll(async () => {
    t = await entryTestApp();
    await t.enableCapability('expected_absence');
    desk = await staffMember(t, ['front_desk']);
    admin = await staffMember(t, ['system_administrator']);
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
    t.clock.set(at(TODAY, '09:50'));
    await t.db.deleteFrom('periodic_job_leases').execute();
    old = await createPersonFixture(t, { kind: 'child', givenName: 'Ava' });
    kept = await createPersonFixture(t, { kind: 'child', givenName: 'Ava-Rose' });
    mother = await adultCustomer(t, { givenName: 'Mia' });
    await createRelationshipFixture(t, {
      actorPersonId: mother.personId,
      subjectPersonId: old,
      permissions: ['view', 'register', 'collect', 'receive_messages'],
    });
    await enroll(t, p, old, mother.personId);
  });

  const merge = async () => {
    const flagged = await post(t, '/v1/duplicate-candidates', admin, {
      personAId: kept,
      personBId: old,
      reasons: ['same name and birthday'],
      score: 90,
    });
    expect(flagged.status, JSON.stringify(flagged.body)).toBe(201);
    const merged = await post(t, `/v1/duplicate-candidates/${flagged.body.id}/merge`, admin, {
      survivorPersonId: kept,
      reason: 'Confirmed by the family',
    });
    expect(merged.status, JSON.stringify(merged.body)).toBe(201);
  };
  const arrive = (personId: string) =>
    post(t, '/v1/visits', desk, {
      facilityId: t.facilityId,
      arrivals: [{ personId, visitorCategory: 'participant' }],
    });
  const checkIn = (personId: string, extra: object = {}) =>
    post(t, '/v1/session-checkins', desk, { activity: sessionRef(p), personId, ...extra });
  const observe = (personId: string, observedState: string) =>
    post(t, '/v1/attendance-observations', coach, {
      personId,
      activity: sessionRef(p),
      observedState,
    });
  const release = (actor: Actor, childPersonId: string, extra: object = {}) =>
    post(t, '/v1/releases', actor, {
      facilityId: t.facilityId,
      childPersonId,
      collector: { personId: mother.personId },
      activity: sessionRef(p),
      ...extra,
    });
  const read = (actor: Actor, path: string, query: object = {}) =>
    t.http
      .get(path)
      .set(actor.header)
      .query({
        activityType: 'session',
        activityId: p.sessionId,
        offeringId: p.offering.offeringId,
        ...query,
      });
  const attendance = async () => (await read(coach, '/v1/attendance')).body as ActivityAttendance;
  const rowOfKept = async () => (await attendance()).people.find((row) => row.personId === kept);
  const visitsOfDay = async (status: string) =>
    (
      (
        await t.http
          .get('/v1/visits')
          .set(desk.header)
          .query({ facilityId: t.facilityId, status, limit: 100 })
      ).body.items as Visit[]
    ).filter((v) => v.personId === kept || v.personId === old);
  const lookup = async () => {
    const res = await post(t, '/v1/arrival-lookups', desk, {
      facilityId: t.facilityId,
      holder: { kind: 'person', personId: kept },
    });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    return (res.body as PassScan).people[0]!;
  };

  it('SPK-ENTRY-004: merged before the class, the coach can phone the family and read the allergy of the child on the list', async () => {
    await createContactPointFixture(t, {
      personId: mother.personId,
      kind: 'phone',
      value: '+15550100011',
      verified: true,
    });
    const noted = await post(t, `/v1/people/${old}/care-notes`, desk, {
      kind: 'allergy',
      body: 'Peanuts.',
    });
    expect(noted.status, JSON.stringify(noted.body)).toBe(201);
    await merge();
    expect((await attendance()).expected?.map((e) => e.personId)).toContain(kept);

    const contacts = await read(coach, '/v1/attendance/contacts', { personId: kept });
    expect(contacts.status, JSON.stringify(contacts.body)).toBe(200);
    expect(contacts.body.guardians).toMatchObject([
      { personId: mother.personId, phone: '+15550100011' },
    ]);
    const notes = await read(coach, '/v1/attendance/care-notes', { personId: kept });
    expect(notes.status, JSON.stringify(notes.body)).toBe(200);
    expect(notes.body.notes).toMatchObject([{ kind: 'allergy', body: 'Peanuts.' }]);
    const flags = await read(coach, '/v1/attendance/care-flags', { personIds: kept });
    expect(flags.body.items).toMatchObject([{ personId: kept, kinds: ['allergy'] }]);
    const listed = await read(coach, '/v1/attendance/contact-flags', { personIds: kept });
    expect(listed.body.items).toEqual([{ personId: kept, hasEmergencyContact: false }]);
  });

  it('SPK-ENTRY-003, SPK-REG-009: merged before the class, the child is checked in on the registration and the form of the old record, and collected', async () => {
    await merge();
    const found = await lookup();
    expect(found.activities).toHaveLength(1);
    expect(found.activities[0]!.issues.filter((i) => i.severity === 'blocking')).toEqual([]);
    expect((await arrive(kept)).status).toBe(201);
    const checkedIn = await checkIn(kept);
    expect(checkedIn.body, JSON.stringify(checkedIn.body)).toMatchObject({
      status: 'admitted',
      basis: { kind: 'enrollment' },
    });
    const released = await release(coach, kept);
    expect(released.status, JSON.stringify(released.body)).toBe(201);
    expect(released.body.release.outcome).toBe('released');
  });

  it('SPK-ENTRY-001, SPK-ENTRY-003: registered under one record and booked for the day under the other, the child is on every list once', async () => {
    await createSessionBookingFixture(t, {
      offeringId: p.offering.offeringId,
      sessionId: p.sessionId,
      participantPersonId: kept,
      scheduledStart: new Date(p.start),
      scheduledEnd: new Date(p.end),
    });
    await merge();
    const paper = await t.http
      .get('/v1/attendance/day-sheet')
      .set(desk.header)
      .query({ offeringId: p.offering.offeringId, sessionId: p.sessionId });
    expect(paper.status, JSON.stringify(paper.body)).toBe(200);
    for (const people of [(await attendance()).expected ?? [], paper.body.people]) {
      expect(
        (people as { personId: string }[])
          .map((row) => row.personId)
          .filter((id) => id === kept || id === old),
      ).toEqual([kept]);
    }
    expect((await lookup()).activities).toHaveLength(1);
    expect((await checkIn(kept)).body).toMatchObject({ status: 'admitted' });
    expect((await checkIn(kept)).status).toBe(409);
  });

  it('SPK-ENTRY-007, §4.9: a child released before the merge has left on every list and is not released again', async () => {
    await arrive(old);
    await checkIn(old);
    await observe(old, 'present');
    expect((await release(coach, old)).body.release.outcome).toBe('released');
    t.clock.advance(60_000);
    await merge();
    expect(await rowOfKept()).toMatchObject({
      latestRelease: { collectorDisplayName: expect.stringMatching(/^Mia /) },
    });
    for (const again of [
      await release(coach, kept),
      await release(desk, kept, { identityCheck: 'photo_id' }),
      await release(desk, kept, { identityCheck: 'photo_id', activity: undefined }),
    ]) {
      expect(again.status, JSON.stringify(again.body)).toBe(409);
      expect(again.body.details.code).toBe('already_released');
    }
    // The family is told although the release names the old record.
    await drainOutbox(t);
    const notice = await t.db
      .selectFrom('notifications as n')
      .innerJoin('notification_recipients as r', 'r.notification_id', 'n.id')
      .select(['n.body', 'r.person_id'])
      .where('n.subject_type', '=', 'release')
      .where('r.person_id', '=', mother.personId)
      .execute();
    expect(notice).toHaveLength(1);

    // Back later the same day under the record that stays: here again, and collected again.
    t.clock.advance(60_000);
    await arrive(kept);
    expect(await rowOfKept()).toMatchObject({ latestRelease: null });
    expect((await release(coach, kept)).body.release.outcome).toBe('released');
  });

  it('SPK-ENTRY-001, SPK-ENTRY-007: a child who arrived before the merge is here once, and leaves once', async () => {
    const visitId = (await arrive(old)).body.visits[0].id as string;
    const checkin = (await checkIn(old)).body as { id: string; revision: number };
    await merge();

    expect(await lookup()).toMatchObject({
      onSite: true,
      visitId,
      activities: [{ checkin: { id: checkin.id, status: 'admitted' } }],
    });
    // The list of the day names the record a release is recorded for.
    expect((await visitsOfDay('on_site')).map((v) => [v.id, v.personId])).toEqual([
      [visitId, kept],
    ]);
    const second = await arrive(kept);
    expect(second.status, JSON.stringify(second.body)).toBe(409);
    expect(second.body.details).toMatchObject({
      code: 'already_on_site',
      visits: [{ personId: kept, visitId }],
    });
    const twice = await checkIn(kept);
    expect(twice.status, JSON.stringify(twice.body)).toBe(409);
    expect(twice.body.details).toMatchObject({
      code: 'already_checked_in',
      checkinId: checkin.id,
    });

    // Checked in by mistake: taken back, and checked in again on the same arrival.
    const undone = await post(t, `/v1/session-checkins/${checkin.id}/withdraw`, desk, {
      expectedRevision: checkin.revision,
      reason: 'Wrong class',
    });
    expect(undone.status, JSON.stringify(undone.body)).toBe(200);
    const again = await checkIn(kept, { visitId });
    expect(again.body, JSON.stringify(again.body)).toMatchObject({ status: 'admitted', visitId });

    // Without a session the desk finds who may collect, and the release ends the arrival.
    const collectors = await t.http
      .get('/v1/releases/authorized-collectors')
      .set(desk.header)
      .query({ facilityId: t.facilityId, participantPersonId: kept });
    expect(collectors.status, JSON.stringify(collectors.body)).toBe(200);
    expect(collectors.body.collectors).toMatchObject([{ personId: mother.personId }]);
    const released = await release(desk, kept, { identityCheck: 'photo_id', activity: undefined });
    expect(released.status, JSON.stringify(released.body)).toBe(201);
    expect(released.body).toMatchObject({
      release: { outcome: 'released', visitId },
      departure: { visitId },
    });
    expect(await visitsOfDay('on_site')).toEqual([]);
    expect((await release(desk, kept, { identityCheck: 'photo_id' })).status).toBe(409);
  });

  it('SPK-ENTRY-007: a child recorded as arrived under both records leaves with one release', async () => {
    await arrive(old);
    await checkIn(old);
    t.clock.advance(60_000);
    await arrive(kept);
    await merge();
    expect(await visitsOfDay('on_site')).toHaveLength(2);
    expect((await release(coach, kept)).body.release.outcome).toBe('released');
    expect(await visitsOfDay('on_site')).toEqual([]);
    t.clock.set(at(TODAY, '11:30'));
    await t.runPeriodicJobs([CHILDREN_STILL_ON_SITE_JOB]);
    expect(
      (await exceptionsOf(t, CHILD_STILL_ON_SITE)).filter((e) => e.details['personId'] === kept),
    ).toEqual([]);
  });

  it('SPK-ENTRY-007, SPK-UX-006: a child nobody collected is raised under the record whose family can be phoned', async () => {
    const visitId = (await arrive(old)).body.visits[0].id as string;
    await checkIn(old);
    await merge();
    t.clock.set(at(TODAY, '11:30'));
    await t.runPeriodicJobs([CHILDREN_STILL_ON_SITE_JOB]);
    const items = async () =>
      (await exceptionsOf(t, CHILD_STILL_ON_SITE)).filter((e) => e.affected_id === visitId);
    expect(await items()).toMatchObject([{ status: 'open', details: { personId: kept } }]);
    // A note that still names the old record finds the same family.
    const contacts = await read(desk, '/v1/attendance/contacts', { personId: old });
    expect(contacts.body.guardians).toMatchObject([{ personId: mother.personId }]);
    expect((await release(desk, kept, { identityCheck: 'photo_id' })).status).toBe(201);
    expect(await items()).toMatchObject([{ status: 'resolved' }]);
  });

  it('SPK-ENTRY-005: attendance of the old record is corrected, and a contradiction with it is raised and settled', async () => {
    t.clock.set(at(TODAY, '10:05'));
    const first = (await observe(old, 'absent')).body.observation as { id: string };
    await merge();
    const contradiction = await observe(kept, 'present');
    expect(contradiction.status, JSON.stringify(contradiction.body)).toBe(201);
    expect(contradiction.body.conflict).toMatchObject({
      conflictingObservationIds: [first.id, contradiction.body.observation.id],
    });
    expect(await rowOfKept()).toMatchObject({ status: 'conflict' });
    const corrected = await post(t, `/v1/attendance-observations/${first.id}/corrections`, coach, {
      observedState: 'present',
      reason: 'Came in late',
    });
    expect(corrected.status, JSON.stringify(corrected.body)).toBe(201);
    expect(corrected.body.conflict).toBeNull();
    expect(await rowOfKept()).toMatchObject({ effectiveState: 'present' });
    const raised = (await exceptionsOf(t, 'entry.attendance_conflict')).find(
      (e) => e.id === contradiction.body.conflict.exceptionId,
    );
    expect(raised).toMatchObject({ status: 'resolved', details: { personId: kept } });
  });

  it('SPK-ENTRY-009: "not coming" is noted, found and taken back whichever record it was noted under', async () => {
    const note = (personId: string) =>
      post(t, '/v1/expected-absences', desk, {
        personId,
        activity: sessionRef(p),
        reasonCode: 'illness',
        toldBy: 'guardian',
      });
    const notComing = async () =>
      ((await attendance()).notComing ?? []).filter((n) => n.personId === kept);
    const first = await note(old);
    await merge();
    // Noted again for the record on the list: the note that stands, not a second one.
    const again = await note(kept);
    expect(again.status, JSON.stringify(again.body)).toBe(201);
    expect(again.body.id).toBe(first.body.id);
    expect(await notComing()).toHaveLength(1);
    const back = (id: string) =>
      post(t, `/v1/expected-absences/${id}/withdraw`, desk, { reason: 'Coming after all' });
    expect((await back(first.body.id)).status).toBe(200);
    expect(await notComing()).toEqual([]);

    const later = await note(kept);
    expect(later.status, JSON.stringify(later.body)).toBe(201);
    expect(await notComing()).toHaveLength(1);
    expect((await back(later.body.id)).status).toBe(200);
    expect(await notComing()).toEqual([]);
  });

  it('SPK-ENTRY-009: a child seen under the old record is not noted "not coming" under the one that stays', async () => {
    t.clock.set(at(TODAY, '10:05'));
    await observe(old, 'present');
    await merge();
    const refused = await post(t, '/v1/expected-absences', desk, {
      personId: kept,
      activity: sessionRef(p),
      reasonCode: 'illness',
      toldBy: 'guardian',
    });
    expect(refused.status, JSON.stringify(refused.body)).toBe(409);
    expect(refused.body.details.code).toBe('already_here');
  });
});
