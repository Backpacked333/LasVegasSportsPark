import { newId, type StaffRole } from '@sportspark/contracts';
import { json, pgErrorCode } from '@sportspark/db';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createTestApp, drainOutboxChecked, type TestApp } from '../../../testing';
import { createOfferingFixture, createOfferingSessionFixture } from '../../catalog';
import { CommunicationsModule } from '../../communications';
import { EntryModule } from '../../entry';
import {
  authHeaderForPerson,
  createAccountFixture,
  createPersonFixture,
  createRelationshipFixture,
  createStaffMemberFixture,
} from '../../identity';
import { at } from '../../scheduling';
import { SupportModule } from '../../support';
import { createAssignmentFixture } from '../../workforce';

/**
 * SPK-DISC-001, SPK-COMMS-004, §4.14: nobody is said to have told a family that was not reached.
 * The report says which messages were really tried, the front desk gets "Phone the family" in a
 * limited form without the narrative, and it stays until a recorded call was answered.
 */
interface Actor {
  personId: string;
  header: { Authorization: string };
}
const TODAY = '2027-01-16';

describe('an injury and the family (SPK-DISC-001, SPK-COMMS-004, §4.14)', () => {
  let t: TestApp;
  let coach: Actor;
  let otherCoach: Actor;
  let desk: Actor;
  let manager: Actor;
  let offeringId: string;
  let sessionId: string;
  let child: string;
  let guardian: string;
  let incidentId: string;

  const staff = async (roles: StaffRole[], facilityIds?: string[]): Promise<Actor> => {
    const s = await createStaffMemberFixture(t, { roles, facilityIds });
    return { personId: s.personId, header: await authHeaderForPerson(t, s.personId) };
  };
  const post = (path: string, actor: Actor, body: object) =>
    t.http.post(path).set(actor.header).set('Idempotency-Key', `k-${newId()}`).send(body);
  const report = async (severity: string) => {
    const res = await post('/v1/incidents', coach, {
      kind: 'injury',
      offeringId,
      sessionId,
      subjectPersonId: child,
      severity,
      summary: 'Head: ice and rest',
      narrative: 'Collided near the goal, felt dizzy.',
    });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    return res.body.id as string;
  };
  const notice = (actor: Actor, id = incidentId) =>
    t.http.get(`/v1/injury-notices/${id}`).set(actor.header);
  const familyNotice = (actor: Actor, id = incidentId) =>
    t.http.get(`/v1/incidents/${id}/family-notice`).set(actor.header);
  const phoned = (actor: Actor, body: object, id = incidentId) =>
    post(`/v1/incidents/${id}/family-contact`, actor, body);
  const cards = (id = incidentId) =>
    t.db
      .selectFrom('operational_exceptions')
      .select(['category', 'status', 'severity', 'owner_queue', 'title', 'details', 'facility_id'])
      .where('affected_type', '=', 'incident')
      .where('affected_id', '=', id)
      .orderBy('category')
      .execute();

  beforeAll(async () => {
    t = await createTestApp({
      imports: [EntryModule, CommunicationsModule, SupportModule],
      principalResolver: 'module',
      clockStart: '2027-01-16T17:00:00Z',
    });
    manager = await staff(['general_manager']);
    desk = await staff(['front_desk']);
    coach = await staff(['coach']);
    otherCoach = await staff(['coach']);
    offeringId = (await createOfferingFixture(t, { responsibleManagerPersonId: manager.personId }))
      .offeringId;
    sessionId = await createOfferingSessionFixture(t, {
      offeringId,
      scheduledStart: new Date(at(TODAY, '10:00')),
      scheduledEnd: new Date(at(TODAY, '11:00')),
    });
    await createAssignmentFixture(t, {
      targetType: 'session',
      targetId: sessionId,
      offeringId,
      personId: coach.personId,
      kind: 'coach',
      status: 'accepted',
      scheduledStart: at(TODAY, '10:00'),
      scheduledEnd: at(TODAY, '11:00'),
    });
  });
  afterAll(async () => {
    await t.close();
  });
  beforeEach(async () => {
    child = await createPersonFixture(t, { kind: 'child', givenName: 'Noah' });
    guardian = await createPersonFixture(t, { kind: 'adult', givenName: 'Lena' });
    await createRelationshipFixture(t, { actorPersonId: guardian, subjectPersonId: child });
    incidentId = await report('high');
  });

  it('SPK-UX-006: the front desk has "Phone the family" on its list next to the manager\'s review', async () => {
    expect(await cards()).toEqual([
      expect.objectContaining({
        category: 'competition.incident_family_contact',
        owner_queue: 'front_desk',
        severity: 'high',
        status: 'open',
        facility_id: t.facilityId,
        title: 'Phone the family about an injury: Head: ice and rest',
      }),
      expect.objectContaining({ category: 'competition.injury_incident', status: 'open' }),
    ]);
    expect(JSON.stringify(await cards())).not.toMatch(/dizzy|Noah|Lena/);
    const today = await t.http
      .get('/v1/today')
      .query({ facilityId: t.facilityId })
      .set(desk.header);
    expect(today.status, JSON.stringify(today.body)).toBe(200);
    const item = today.body.items.find(
      (i: { affected?: { id?: string } | null }) => i.affected?.id === incidentId,
    );
    expect(item, JSON.stringify(today.body.items)).toMatchObject({ group: 'incident' });
    // The item opens the injury with the numbers to phone.
    expect(
      today.body.items.flatMap((i: { nextActions: Array<{ href: string }> }) =>
        i.nextActions.map((a) => a.href),
      ),
    ).toContain(`/v1/injury-notices/${incidentId}`);
  });

  it('SPK-DISC-001: an adult player has no family to phone: the desk gets no such item, the manager still reviews', async () => {
    const adult = await createPersonFixture(t, { kind: 'adult', givenName: 'Noor' });
    const res = await post('/v1/incidents', coach, {
      kind: 'injury',
      offeringId,
      sessionId,
      subjectPersonId: adult,
      severity: 'medium',
      summary: 'Ankle: ice and rest',
    });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect((await cards(res.body.id)).map((c) => c.category)).toEqual([
      'competition.injury_incident',
    ]);
    const list = await t.http
      .get('/v1/injury-notices')
      .query({ facilityId: t.facilityId })
      .set(desk.header);
    const listed = list.body.items.map((i: { incidentId: string }) => i.incidentId);
    expect(listed).toContain(incidentId);
    expect(listed).not.toContain(res.body.id);
    // The reporter still follows their own report up.
    expect((await notice(coach, res.body.id)).status).toBe(200);
  });

  it('SPK-DISC-004, §4.14: the desk reads who, when, how serious and who phoned; never the narrative', async () => {
    const one = await notice(desk);
    expect(one.status, JSON.stringify(one.body)).toBe(200);
    expect(one.body).toMatchObject({
      incidentId,
      personId: child,
      personDisplayName: expect.stringMatching(/^Noah/),
      severity: 'high',
      summary: 'Head: ice and rest',
      sessionId,
      facilityId: t.facilityId,
      familyReachedAt: null,
      familyContacts: [],
    });
    expect(JSON.stringify(one.body)).not.toMatch(/dizzy|narrative|evidence/);
    const list = await t.http
      .get('/v1/injury-notices')
      .query({ facilityId: t.facilityId })
      .set(desk.header);
    expect(list.status, JSON.stringify(list.body)).toBe(200);
    expect(list.body.items.map((i: { incidentId: string }) => i.incidentId)).toContain(incidentId);
    expect(JSON.stringify(list.body)).not.toMatch(/dizzy|narrative|evidence/);
    // The restricted record itself stays closed to the desk.
    expect((await t.http.get(`/v1/incidents/${incidentId}`).set(desk.header)).status).toBe(404);
  });

  it('SPK-COMMS-004: a call nobody answered leaves the item open; an answered one closes it and the manager still reviews', async () => {
    const missed = await phoned(coach, { contactedName: 'Lena Example', answered: false });
    expect(missed.status, JSON.stringify(missed.body)).toBe(201);
    expect(missed.body).toMatchObject({
      familyReachedAt: null,
      familyContacts: [{ contactedName: 'Lena Example', answered: false }],
    });
    expect((await cards())[0]?.status).toBe('open');
    t.clock.advance(60_000);
    const reached = await phoned(desk, {
      contactedName: 'Dana Example',
      relationship: 'Aunt',
      answered: true,
    });
    expect(reached.status).toBe(201);
    expect(reached.body.familyReachedAt).toBe(t.clock.now().toISOString());
    expect(reached.body.familyContacts).toHaveLength(2);
    expect(reached.body.familyContacts[1].phonedBy).toEqual(expect.any(String));
    expect((await cards()).map((c) => [c.category, c.status])).toEqual([
      ['competition.incident_family_contact', 'resolved'],
      ['competition.injury_incident', 'open'],
    ]);
    const audit = await t.db
      .selectFrom('audit_records')
      .select(['action', 'details'])
      .where('target_id', '=', incidentId)
      .where('action', '=', 'competition.record_injury_family_contact')
      .execute();
    expect(audit).toHaveLength(2);
    expect(JSON.stringify(audit)).not.toMatch(/Lena|Dana|Aunt/);
  });

  it('§4.10: only the reporter and the desk follow an injury up; another incident is not found there', async () => {
    expect((await notice(coach)).status).toBe(200);
    expect((await notice(otherCoach)).status).toBe(404);
    expect((await familyNotice(otherCoach)).status).toBe(404);
    expect((await phoned(otherCoach, { contactedName: 'X', answered: true })).status).toBe(404);
    const listed = await t.http
      .get('/v1/injury-notices')
      .query({ facilityId: t.facilityId })
      .set(coach.header);
    expect(listed.status).toBe(403);
    const operational = await post('/v1/incidents', coach, {
      kind: 'operational',
      offeringId,
      sessionId,
      subjectPersonId: child,
      severity: 'low',
      summary: 'Left early',
    });
    expect(operational.status, JSON.stringify(operational.body)).toBe(201);
    expect((await notice(desk, operational.body.id)).status).toBe(404);
    expect(await cards(operational.body.id)).toEqual([]);
  });

  it('SPK-COMMS-004: before anything is sent the notice says so, and a guardian without the app is not counted as told', async () => {
    expect((await familyNotice(coach)).body).toMatchObject({
      state: 'preparing',
      channels: [],
      opened: false,
    });
    await drainOutboxChecked(t);
    await drainOutboxChecked(t);
    const sent = await familyNotice(coach);
    expect(sent.status, JSON.stringify(sent.body)).toBe(200);
    expect(sent.body).toMatchObject({ state: 'sent', adults: 1, opened: false });
    expect(sent.body.channels.map((c: { channel: string }) => c.channel)).not.toContain('in_app');
  });

  it('SPK-COMMS-004: a message in the app is shown as arrived, and as opened only once it was opened', async () => {
    const account = await createAccountFixture(t, { personId: guardian });
    expect(account.id).toBeTruthy();
    const id = await report('medium');
    await drainOutboxChecked(t);
    await drainOutboxChecked(t);
    const sent = await familyNotice(desk, id);
    expect(sent.body.opened).toBe(false);
    expect(sent.body.channels).toContainEqual(
      expect.objectContaining({ channel: 'in_app', tried: 1, arrived: 1, opened: 0 }),
    );
    expect(JSON.stringify(sent.body)).not.toMatch(/Lena|Noah/);
    const inbox = await t.http.get('/v1/me/inbox').set(await authHeaderForPerson(t, guardian));
    const mine = inbox.body.items.find(
      (i: { subject?: { id?: string } | null }) => i.subject?.id === id,
    );
    expect(mine, JSON.stringify(inbox.body)).toBeDefined();
    const opened = await t.http
      .post(`/v1/me/inbox/${mine.attemptId}/read`)
      .set(await authHeaderForPerson(t, guardian))
      .set('Idempotency-Key', `k-${newId()}`)
      .send({});
    expect([200, 201], JSON.stringify(opened.body)).toContain(opened.status);
    expect((await familyNotice(desk, id)).body.opened).toBe(true);
  });

  it('SPK-DISC-001: a call is recorded once made, and the database never lets it be changed or predated wrongly', async () => {
    const ahead = await phoned(coach, {
      contactedName: 'Lena Example',
      answered: true,
      contactedAt: new Date(t.clock.now().getTime() + 60_000).toISOString(),
    });
    expect(ahead.status).toBe(400);
    expect((await phoned(coach, { contactedName: ' ', answered: true })).status).toBe(400);
    await phoned(coach, { contactedName: 'Lena Example', answered: false });
    const code = (work: Promise<unknown>) =>
      work.then(
        () => null,
        (error: unknown) => pgErrorCode(error) ?? 'raised',
      );
    expect(
      await code(
        t.db
          .updateTable('incident_family_contacts')
          .set({ answered: true })
          .where('incident_id', '=', incidentId)
          .execute(),
      ),
    ).not.toBeNull();
    const now = t.clock.now();
    expect(
      await code(
        t.db
          .insertInto('incident_family_contacts')
          .values({
            id: newId(),
            organization_id: t.organizationId,
            incident_id: incidentId,
            contacted_name: 'Lena Example',
            relationship: null,
            answered: true,
            contacted_at: new Date(now.getTime() + 60_000),
            recorded_by: json({ kind: 'system', actorLabel: 'test' }),
            recorded_by_person_id: null,
            recorded_at: now,
          })
          .execute(),
      ),
    ).toBe('23514');
  });
});
