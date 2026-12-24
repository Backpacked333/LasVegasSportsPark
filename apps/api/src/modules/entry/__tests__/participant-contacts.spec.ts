import { newId } from '@sportspark/contracts';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { TestApp } from '../../../testing';
import {
  createContactPointFixture,
  createPersonFixture,
  createRelationshipFixture,
} from '../../identity';
import { createAssignmentFixture } from '../../workforce';
import {
  CLOCK_START,
  enroll,
  entryTestApp,
  family,
  program,
  staffMember,
  type Actor,
  type Family,
  type Program,
} from './support';

/**
 * SPK-ENTRY-004, §4.14: a coach whose player is hurt, or whose player nobody comes for, phones the
 * family from the field. The read is limited to the assigned coach or the desk, one participant of
 * the activity, on the activity's day, and every read is audited.
 */
describe('who to phone about a participant (SPK-ENTRY-004, §4.14)', () => {
  let t: TestApp;
  let desk: Actor;
  let coach: Actor;
  let otherCoach: Actor;
  let fam: Family;
  let p: Program;

  beforeAll(async () => {
    // The pilot runs with pickup checks off; the phone numbers never depend on that switch.
    t = await entryTestApp({
      supervisedPickup: false,
      clockStart: '2027-01-15T15:00:00Z',
    });
    desk = await staffMember(t, ['front_desk']);
    fam = await family(t, desk);
    p = await program(t, await staffMember(t, ['program_manager']));
    await enroll(t, p, fam.childA, fam.guardian.personId);
    coach = await staffMember(t, ['coach']);
    otherCoach = await staffMember(t, ['coach']);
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
    await createContactPointFixture(t, {
      personId: fam.guardian.personId,
      kind: 'phone',
      value: '+15550100001',
      verified: true,
    });
    const saved = await t.http
      .put(`/v1/people/${fam.childA}/emergency-contacts`)
      .set(fam.guardian.header)
      .set('Idempotency-Key', `k-${newId()}`)
      .send({
        expectedRevision: 0,
        contacts: [{ name: 'Dana Example', phone: '555-010-0002', relationship: 'Aunt' }],
      });
    expect(saved.status, JSON.stringify(saved.body)).toBe(200);
    t.clock.set(CLOCK_START);
  });
  afterAll(async () => {
    await t.close();
  });
  afterEach(() => t.clock.set(CLOCK_START));

  const query = (personId: string) => ({
    activityType: 'session',
    activityId: p.sessionId,
    offeringId: p.offering.offeringId,
    personId,
  });
  const read = (actor: Actor, personId = fam.childA) =>
    t.http.get('/v1/attendance/contacts').set(actor.header).query(query(personId));
  const reads = async () =>
    t.db
      .selectFrom('audit_records')
      .select(['actor', 'details', 'reason'])
      .where('action', '=', 'identity.read_emergency_contacts')
      .where('target_id', '=', fam.childA)
      .execute();

  it('SPK-ENTRY-004: the assigned coach gets the guardian and the emergency contact with their numbers, and the read is audited', async () => {
    const payer = await createPersonFixture(t, { kind: 'adult', givenName: 'Paula' });
    await createRelationshipFixture(t, {
      actorPersonId: payer,
      subjectPersonId: fam.childA,
      permissions: ['view', 'pay'],
    });
    const before = (await reads()).length;
    const res = await read(coach);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toMatchObject({
      personId: fam.childA,
      guardians: [{ personId: fam.guardian.personId, phone: '+15550100001', mayCollect: true }],
      emergencyContacts: [{ name: 'Dana Example', phone: '555-010-0002', relationship: 'Aunt' }],
    });
    expect(JSON.stringify(res.body)).not.toMatch(/Paula|date_of_birth|dateOfBirth|email/);
    const audited = await reads();
    expect(audited).toHaveLength(before + 1);
    expect(audited.map((a) => a.actor)).toContainEqual(
      expect.objectContaining({ personId: coach.personId }),
    );
    // §4.14: the record says who read about whom, never a name or a number.
    expect(JSON.stringify(audited)).not.toMatch(/Dana|\+1555|555-010|Ava/);
  });

  it('SPK-ENTRY-004, §4.14: an adult who may only collect the child is not named as its parent, and comes after the parent', async () => {
    const child = await createPersonFixture(t, { kind: 'child', givenName: 'Tess' });
    // By name and by phone the neighbor would come first.
    const neighbor = await createPersonFixture(t, { kind: 'adult', givenName: 'Aaron' });
    const parent = await createPersonFixture(t, { kind: 'adult', givenName: 'Zoe' });
    await createRelationshipFixture(t, {
      actorPersonId: neighbor,
      subjectPersonId: child,
      kind: 'delegate',
      permissions: ['collect'],
    });
    await createRelationshipFixture(t, { actorPersonId: parent, subjectPersonId: child });
    await createContactPointFixture(t, {
      personId: neighbor,
      kind: 'phone',
      value: '+15550100031',
      verified: true,
    });
    const other = await program(t, await staffMember(t, ['program_manager']));
    await enroll(t, other, child, parent);
    const res = await t.http.get('/v1/attendance/contacts').set(desk.header).query({
      activityType: 'session',
      activityId: other.sessionId,
      offeringId: other.offering.offeringId,
      personId: child,
    });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.guardians).toEqual([
      expect.objectContaining({ personId: parent, phone: null, isGuardian: true }),
      expect.objectContaining({ personId: neighbor, mayCollect: true, isGuardian: false }),
    ]);
    await createContactPointFixture(t, {
      personId: parent,
      kind: 'phone',
      value: '+15550100032',
      verified: true,
    });
    const paper = await t.http
      .get('/v1/attendance/day-sheet')
      .set(desk.header)
      .query({ offeringId: other.offering.offeringId, sessionId: other.sessionId });
    expect(paper.status, JSON.stringify(paper.body)).toBe(200);
    expect(paper.body.people.map((r: { phones: unknown }) => r.phones)).toEqual([
      [{ name: expect.stringMatching(/^Zoe/), phone: '+15550100032', relation: 'guardian' }],
    ]);
  });

  it('SPK-ENTRY-004: the desk reads the same', async () => {
    expect((await read(desk)).status).toBe(200);
  });

  it('§4.10: a coach of another session, and the assigned coach asking about a child outside the session, learn nothing', async () => {
    const before = (await reads()).length;
    expect((await read(otherCoach)).status).toBe(404);
    expect((await read(coach, fam.childB)).status).toBe(404);
    const guardian = await read(fam.guardian);
    expect([403, 404]).toContain(guardian.status);
    expect(await reads()).toHaveLength(before);
  });

  it('§4.14: the numbers are closed the day before and the day after the session, for the coach and the desk', async () => {
    for (const day of ['2027-01-15T17:00:00Z', '2027-01-17T17:00:00Z']) {
      t.clock.set(day);
      expect((await read(coach)).status, day).toBe(404);
      expect((await read(desk)).status, day).toBe(404);
    }
    // Late the same evening the coach may still have to phone.
    t.clock.set('2027-01-17T06:30:00Z');
    expect((await read(coach)).status).toBe(200);
  });

  describe('the list for paper (§4.15)', () => {
    const sheet = (actor: Actor) =>
      t.http
        .get('/v1/attendance/day-sheet')
        .set(actor.header)
        .query({ offeringId: p.offering.offeringId, sessionId: p.sessionId });
    const sheetReads = async () =>
      t.db
        .selectFrom('audit_records')
        .select(['details'])
        .where('action', '=', 'identity.read_emergency_contacts')
        .where('target_id', '=', p.sessionId)
        .execute();

    it('SPK-IAM-005, §4.15: the one guardian printed may collect the child, before an adult who only gets messages', async () => {
      const child = await createPersonFixture(t, { kind: 'child', givenName: 'Cleo' });
      // Known to the system before the parent, so any order by id names the neighbor.
      const neighbor = await createPersonFixture(t, { kind: 'adult', givenName: 'Nadia' });
      const parent = await createPersonFixture(t, { kind: 'adult', givenName: 'Paul' });
      await createRelationshipFixture(t, {
        actorPersonId: neighbor,
        subjectPersonId: child,
        permissions: ['view', 'receive_messages'],
      });
      await createRelationshipFixture(t, { actorPersonId: parent, subjectPersonId: child });
      for (const [personId, value] of [
        [neighbor, '+15550100021'],
        [parent, '+15550100022'],
      ] as const) {
        await createContactPointFixture(t, { personId, kind: 'phone', value, verified: true });
      }
      const other = await program(t, await staffMember(t, ['program_manager']));
      await enroll(t, other, child, parent);
      const res = await t.http
        .get('/v1/attendance/day-sheet')
        .set(desk.header)
        .query({ offeringId: other.offering.offeringId, sessionId: other.sessionId });
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(res.body.people.map((r: { phones: unknown }) => r.phones)).toEqual([
        [{ name: expect.stringMatching(/^Paul/), phone: '+15550100022', relation: 'guardian' }],
      ]);
    });

    it('§4.15: the desk prints every child the session expects with a guardian, an emergency contact and a care mark, in one audited read', async () => {
      const noted = await t.http
        .post(`/v1/people/${fam.childA}/care-notes`)
        .set(desk.header)
        .set('Idempotency-Key', `k-${newId()}`)
        .send({ kind: 'allergy', body: 'Peanuts, keep the pen near' });
      expect(noted.status, JSON.stringify(noted.body)).toBe(201);
      const before = (await sheetReads()).length;
      const res = await sheet(desk);
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(res.body.people).toEqual([
        {
          personId: fam.childA,
          displayName: expect.any(String),
          kind: 'child',
          hasCareNote: true,
          phones: [
            { name: expect.any(String), phone: '+15550100001', relation: 'guardian' },
            {
              name: 'Dana Example (Aunt)',
              phone: '555-010-0002',
              relation: 'emergency_contact',
            },
          ],
        },
      ]);
      // Never the note itself, its kind or a birth date: paper is read by whoever finds it.
      expect(JSON.stringify(res.body)).not.toMatch(/Peanuts|allergy|birth/i);
      const audited = await sheetReads();
      expect(audited).toHaveLength(before + 1);
      expect(audited.at(-1)?.details).toMatchObject({
        via: 'entry.day_sheet',
        personIds: [fam.childA],
      });
      expect(JSON.stringify(audited)).not.toMatch(/Dana|\+1555|555-010/);
    });

    it('§4.14: no coach, no family and no other day', async () => {
      const before = (await sheetReads()).length;
      expect((await sheet(coach)).status).toBe(403);
      expect([403, 404]).toContain((await sheet(fam.guardian)).status);
      t.clock.set('2027-01-15T17:00:00Z');
      expect((await sheet(desk)).status).toBe(404);
      t.clock.set('2027-01-17T17:00:00Z');
      expect((await sheet(desk)).status).toBe(404);
      expect(await sheetReads()).toHaveLength(before);
    });
  });

  it('SPK-ENTRY-004: the session list learns who has nobody on their list, yes or no', async () => {
    await enroll(t, p, fam.childB, fam.guardian.personId);
    const flags = await t.http
      .get('/v1/attendance/contact-flags')
      .set(coach.header)
      .query({
        activityType: 'session',
        activityId: p.sessionId,
        offeringId: p.offering.offeringId,
        personIds: [fam.childA, fam.childB, fam.guardian.personId].join(','),
      });
    expect(flags.status, JSON.stringify(flags.body)).toBe(200);
    expect(flags.body.items).toHaveLength(2);
    expect(flags.body.items).toEqual(
      expect.arrayContaining([
        { personId: fam.childA, hasEmergencyContact: true },
        { personId: fam.childB, hasEmergencyContact: false },
      ]),
    );
    expect(JSON.stringify(flags.body)).not.toMatch(/Dana|\+1555|555-010/);
  });
});
