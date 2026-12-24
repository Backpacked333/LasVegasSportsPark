import { newId } from '@sportspark/contracts';
import { json, pgErrorCode } from '@sportspark/db';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createTestApp, type TestApp } from '../../../testing/test-app';
import { IdentityModule } from '../identity.module';
import {
  authHeaderForPerson,
  createAccountFixture,
  createOrganizationPeople,
  createPersonFixture,
  createRelationshipFixture,
  createStaffMemberFixture,
} from '../testing/identity-fixtures';

const key = () => `k-${newId()}`;
type Header = { Authorization: string };
const DANA = { name: 'Dana Example', phone: '+1 (555) 010-0001', relationship: 'Aunt' };
const SAM = { name: 'Sam Example', phone: '555-010-0002', relationship: 'Neighbour' };

/** Migration 0146: who to phone about a child (SPK-IAM-001, SPK-ENTRY-004, §4.9, §4.14). */
describe('emergency contacts of a child (SPK-IAM-001, §4.14)', () => {
  let t: TestApp;
  let desk: Header;
  let parent: Header;
  let childId: string;
  let parentId: string;

  beforeAll(async () => {
    t = await createTestApp({
      imports: [IdentityModule],
      principalResolver: 'module',
      clockStart: '2027-01-16T17:00:00Z',
    });
    desk = await authHeaderForPerson(
      t,
      (await createStaffMemberFixture(t, { roles: ['front_desk'] })).personId,
    );
  });
  afterAll(async () => {
    await t.close();
  });
  beforeEach(async () => {
    const people = await createOrganizationPeople(t, { guardianPermissions: ['view', 'register'] });
    childId = people.child.personId;
    parentId = people.adult.personId;
    parent = await authHeaderForPerson(t, parentId);
  });

  const read = (header: Header, id = childId) =>
    t.http.get(`/v1/people/${id}/emergency-contacts`).set(header);
  const save = (header: Header, contacts: object[], expectedRevision: number, id = childId) =>
    t.http
      .put(`/v1/people/${id}/emergency-contacts`)
      .set(header)
      .set('Idempotency-Key', key())
      .send({ contacts, expectedRevision });

  it('SPK-IAM-001: a guardian who registers the child keeps the list, and the desk reads and corrects it', async () => {
    expect((await read(parent)).body).toEqual({
      personId: childId,
      contacts: [],
      revision: 0,
      updatedAt: null,
    });
    const saved = await save(parent, [DANA, SAM], 0);
    expect(saved.status, JSON.stringify(saved.body)).toBe(200);
    expect(saved.body).toMatchObject({
      revision: 1,
      contacts: [
        { position: 1, ...DANA },
        { position: 2, ...SAM },
      ],
    });
    const atDesk = await read(desk);
    expect(atDesk.body.contacts).toHaveLength(2);
    const corrected = await save(desk, [SAM], 1);
    expect(corrected.status).toBe(200);
    expect(corrected.body).toMatchObject({ revision: 2, contacts: [{ position: 1, ...SAM }] });
    const cleared = await save(parent, [], 2);
    expect(cleared.body).toMatchObject({ revision: 3, contacts: [] });
  });

  it('§4.9: a list somebody else changed meanwhile is not overwritten', async () => {
    expect((await save(parent, [DANA], 0)).status).toBe(200);
    const stale = await save(desk, [SAM], 0);
    expect(stale.status).toBe(409);
    expect(stale.body.code).toBe('STALE_REVISION');
    expect((await read(parent)).body.contacts).toEqual([{ position: 1, ...DANA }]);
  });

  it('§4.14: names and numbers stay out of the audit log, and every staff read is recorded', async () => {
    await save(parent, [DANA], 0);
    await read(desk);
    const audit = await t.db
      .selectFrom('audit_records')
      .select(['action', 'details'])
      .where('target_id', '=', childId)
      .execute();
    expect(audit.map((a) => a.action).sort()).toEqual([
      'identity.manage_emergency_contacts',
      'identity.read_emergency_contacts',
    ]);
    expect(JSON.stringify(audit)).not.toMatch(/Dana|\(555\)|555-010|Aunt/);
  });

  it('§4.10: a guardian without register, a stranger and a coach learn nothing', async () => {
    const viewer = await createPersonFixture(t, { kind: 'adult' });
    await createRelationshipFixture(t, {
      actorPersonId: viewer,
      subjectPersonId: childId,
      permissions: ['view', 'collect'],
    });
    const stranger = await createPersonFixture(t, { kind: 'adult' });
    for (const personId of [viewer, stranger]) await createAccountFixture(t, { personId });
    const coach = await createStaffMemberFixture(t, { roles: ['coach'] });
    for (const personId of [viewer, stranger, coach.personId]) {
      const header = await authHeaderForPerson(t, personId);
      expect((await read(header)).status).toBe(404);
      expect((await save(header, [DANA], 0)).status).toBe(404);
    }
  });

  it('SPK-IAM-001: at most two people, each with a phone number; an adult keeps no such list', async () => {
    expect((await save(parent, [DANA, SAM, DANA], 0)).status).toBe(400);
    expect((await save(parent, [{ ...DANA, phone: 'call the office' }], 0)).status).toBe(400);
    expect((await save(parent, [{ ...DANA, phone: '12' }], 0)).status).toBe(400);
    expect((await save(desk, [DANA], 0, parentId)).status).toBe(400);
  });

  it('SPK-IAM-001: the database keeps at most two contacts per child, with a usable number', async () => {
    await save(parent, [DANA, SAM], 0);
    const insert = (position: number, phone = SAM.phone, organizationId = t.organizationId) =>
      t.db
        .insertInto('person_emergency_contacts')
        .values({
          id: newId(),
          organization_id: organizationId,
          person_id: childId,
          position,
          name: 'Third Example',
          phone,
          relationship: 'Friend',
        })
        .execute();
    const code = (work: Promise<unknown>) =>
      work.then(
        () => null,
        (error: unknown) => pgErrorCode(error),
      );
    expect(await code(insert(3))).toBe('23514');
    expect(await code(insert(1))).toBe('23505');
    await t.db.deleteFrom('person_emergency_contacts').where('person_id', '=', childId).execute();
    expect(await code(insert(1, 'n/a'))).toBe('23514');
    const elsewhere = newId();
    await t.db
      .insertInto('organizations')
      .values({ id: elsewhere, slug: `o-${elsewhere}`, name: 'Elsewhere', settings: json({}) })
      .execute();
    expect(await code(insert(1, SAM.phone, elsewhere))).toBe('23503');
  });
});
