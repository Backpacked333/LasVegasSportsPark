/**
 * The front desk's work on people (SCR-S-20; SPK-IAM-001, SPK-IAM-002, SPK-IAM-003, §4.9, §4.10,
 * §4.14): a walk-in is added with contacts confirmed in person, a held contact is confirmed later,
 * claim codes are listed without the code, and each command stays with the roles that hold it.
 */
import { newId } from '@sportspark/contracts';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestApp, type TestApp } from '../../../testing/test-app';
import { IdentityModule } from '../identity.module';
import {
  authHeaderForPerson,
  createAccountFixture,
  createContactPointFixture,
  createPersonFixture,
  createRelationshipFixture,
  createStaffMemberFixture,
} from '../testing/identity-fixtures';

const key = () => `k-${newId()}`;
type Header = { Authorization: string };

describe('people at the front desk (SPK-IAM-001, SPK-IAM-002, §4.14)', () => {
  let t: TestApp;
  let desk: Header;
  let deskPerson: string;

  const staff = async (role: 'front_desk' | 'general_manager' | 'scheduler') => {
    const member = await createStaffMemberFixture(t, { roles: [role] });
    return { header: await authHeaderForPerson(t, member.personId), personId: member.personId };
  };

  beforeAll(async () => {
    t = await createTestApp({ imports: [IdentityModule], principalResolver: 'module' });
    ({ header: desk, personId: deskPerson } = await staff('front_desk'));
  });
  afterAll(async () => {
    await t.close();
  });

  const post = (path: string, header: Header, body: object) =>
    t.http.post(path).set(header).set('Idempotency-Key', key()).send(body);
  const audits = (personId: string, action: string) =>
    t.db
      .selectFrom('audit_records')
      .select(['reason', 'details'])
      .where('target_id', '=', personId)
      .where('action', '=', action)
      .orderBy('occurred_at')
      .execute();

  it('SPK-IAM-001: a walk-in is added with a phone confirmed in person, and the reason is kept without the number', async () => {
    const created = await post('/v1/people', desk, {
      kind: 'adult',
      givenName: 'Dana',
      familyName: 'Whitfield',
      contactPoints: [{ kind: 'phone', value: '+17025550140', isPrimary: true, verified: true }],
      reason: 'Confirmed with the customer in person',
    });
    expect(created.status).toBe(201);
    expect(created.body.contactPoints).toMatchObject([
      { value: '+17025550140', isPrimary: true, verifiedAt: expect.any(String) },
    ]);
    const [record] = await audits(created.body.id as string, 'identity.create_person');
    expect(record?.reason).toBe('Confirmed with the customer in person');
    expect(JSON.stringify(record?.details)).not.toContain('7025550140');
  });

  it('SPK-IAM-002: staff confirm a contact the record holds already; it becomes verified once, with the reason', async () => {
    const personId = await createPersonFixture(t, { kind: 'adult' });
    const email = `held.${newId()}@example.test`;
    await createContactPointFixture(t, {
      personId,
      kind: 'email',
      value: email,
      verified: false,
      isPrimary: true,
    });
    const confirm = () =>
      post(`/v1/people/${personId}/contact-points`, desk, {
        kind: 'email',
        value: email.toUpperCase(),
        isPrimary: true,
        verified: true,
        reason: 'Confirmed with the customer in person',
      });
    const first = await confirm();
    expect(first.status).toBe(201);
    expect(first.body).toMatchObject({ value: email, isPrimary: true });
    expect(first.body.verifiedAt).not.toBeNull();
    expect((await confirm()).status).toBe(201);
    const rows = await t.db
      .selectFrom('contact_points')
      .select(['id', 'verified_at'])
      .where('person_id', '=', personId)
      .execute();
    expect(rows).toHaveLength(1);
    const records = await audits(personId, 'identity.add_contact_point');
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      reason: 'Confirmed with the customer in person',
      details: { operation: 'confirmed_by_staff' },
    });
  });

  it('SPK-IAM-003, §4.10: who may only register a person is not told that the address is on the record', async () => {
    const personId = await createPersonFixture(t, { kind: 'adult' });
    const email = `private.${newId()}@example.test`;
    await createContactPointFixture(t, {
      personId,
      kind: 'email',
      value: email,
      verified: true,
      isPrimary: true,
    });
    const [held] = await t.db
      .selectFrom('contact_points')
      .select('id')
      .where('person_id', '=', personId)
      .execute();
    const helper = await createPersonFixture(t, { kind: 'adult' });
    await createAccountFixture(t, { personId: helper });
    await createRelationshipFixture(t, {
      actorPersonId: helper,
      subjectPersonId: personId,
      permissions: ['register'],
    });
    const header = await authHeaderForPerson(t, helper);
    expect((await t.http.get(`/v1/people/${personId}`).set(header)).status).toBe(404);
    const add = (value: string) =>
      post(`/v1/people/${personId}/contact-points`, header, { kind: 'email', value });
    const same = await add(email);
    const other = await add(`other.${newId()}@example.test`);
    expect(same.status).toBe(other.status);
    // The two answers differ only in what was sent.
    const seen = { isPrimary: false, verifiedAt: null };
    expect(same.body).toMatchObject({ ...seen, value: email });
    expect(other.body).toMatchObject(seen);
    expect(same.body.id).not.toBe(held?.id);
  });

  it('SPK-IAM-007: a contact that is another person’s verified one is not confirmed a second time', async () => {
    const email = `shared.${newId()}@example.test`;
    const owner = await createPersonFixture(t, { kind: 'adult' });
    await createContactPointFixture(t, {
      personId: owner,
      kind: 'email',
      value: email,
      verified: true,
      isPrimary: true,
    });
    const other = await createPersonFixture(t, { kind: 'adult' });
    await createContactPointFixture(t, {
      personId: other,
      kind: 'email',
      value: email,
      verified: false,
      isPrimary: true,
    });
    const refused = await post(`/v1/people/${other}/contact-points`, desk, {
      kind: 'email',
      value: email,
      isPrimary: true,
      verified: true,
    });
    expect(refused.status).toBe(409);
    expect(refused.body.code).toBe('RESOURCE_CONFLICT');
  });

  it('SPK-IAM-002, §4.14: the claims of a person name who issued them and what they give, never the code', async () => {
    const child = await createPersonFixture(t, { kind: 'child' });
    const issued = await post(`/v1/people/${child}/claims`, desk, {
      kind: 'guardian',
      requestedPermissions: ['view', 'pay'],
      recipientContact: { kind: 'phone', value: '+17025550141' },
    });
    expect(issued.status).toBe(201);
    const list = await t.http.get(`/v1/people/${child}/authority`).set(desk);
    expect(list.status).toBe(200);
    expect(list.body.claims).toMatchObject([
      {
        id: issued.body.id,
        effectiveStatus: 'pending',
        requestedPermissions: ['view', 'pay'],
        issuedBy: { personId: deskPerson },
        revision: 1,
      },
    ]);
    expect(list.body.claims[0].issuedBy.displayName.length).toBeGreaterThan(0);
    expect(JSON.stringify(list.body)).not.toContain(issued.body.token as string);
    const withdrawn = await post(`/v1/claims/${issued.body.id}/revoke`, desk, {
      reason: 'paper lost',
      expectedRevision: 1,
    });
    expect(withdrawn.status).toBe(200);
    const after = await t.http.get(`/v1/people/${child}/authority`).set(desk);
    expect(after.body.claims[0]).toMatchObject({ effectiveStatus: 'revoked', revision: 2 });
  });

  it('SPK-IAM-003: a general manager covers the desk; a scheduler neither adds people nor gives codes nor lists them', async () => {
    const manager = await staff('general_manager');
    const added = await post('/v1/people', manager.header, {
      kind: 'adult',
      givenName: 'Noor',
      familyName: 'Haddad',
    });
    expect(added.status).toBe(201);
    const code = await post(`/v1/people/${added.body.id}/claims`, manager.header, { kind: 'self' });
    expect(code.status).toBe(201);

    const scheduler = await staff('scheduler');
    const refused = await post('/v1/people', scheduler.header, {
      kind: 'adult',
      givenName: 'No',
      familyName: 'One',
    });
    expect(refused.status).toBe(403);
    // §4.10: for a person, a refusal reads like a record that is not there.
    const noCode = await post(`/v1/people/${added.body.id}/claims`, scheduler.header, {
      kind: 'self',
    });
    expect(noCode.status).toBe(404);
    const noList = await t.http.get(`/v1/people/${added.body.id}/authority`).set(scheduler.header);
    expect([403, 404]).toContain(noList.status);
  });

  it('SPK-IAM-002: a phone number is found however it is written at the desk', async () => {
    const created = await post('/v1/people', desk, {
      kind: 'adult',
      givenName: 'Ines',
      familyName: 'Okafor',
      contactPoints: [{ kind: 'phone', value: '+17025550142', isPrimary: true, verified: true }],
    });
    for (const query of ['(702) 555-0142', '702.555.0142', '1 702 555 0142', '+1 702 555 0142']) {
      const found = await t.http.get('/v1/people').query({ query }).set(desk);
      expect(found.status).toBe(200);
      expect(found.body.items, query).toMatchObject([
        { id: created.body.id, matchedOn: 'contact' },
      ]);
    }
  });
});
