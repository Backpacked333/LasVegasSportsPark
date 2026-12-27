/**
 * The address a sign-in proved is recorded on the person that login represents (SPK-IAM-002,
 * SPK-IAM-004, SPK-IAM-007, §4.14): a claim, a guardian invitation and a staff invitation sent to
 * an address all work for whoever signs in with it, and an unverified address never counts.
 */
import { newId } from '@sportspark/contracts';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestApp, type TestApp } from '../../../testing/test-app';
import { IdentityModule } from '../identity.module';
import {
  authHeaderForPerson,
  createContactPointFixture,
  createPersonFixture,
  createStaffMemberFixture,
} from '../testing/identity-fixtures';

const key = () => `k-${newId()}`;
type Header = { Authorization: string };

describe('verified sign-in contacts (SPK-IAM-002, SPK-IAM-004, SPK-IAM-007, §4.14)', () => {
  let t: TestApp;
  let slug: string;
  let desk: Header;
  let admin: Header;

  beforeAll(async () => {
    t = await createTestApp({ imports: [IdentityModule], principalResolver: 'module' });
    const organization = await t.db
      .selectFrom('organizations')
      .select('slug')
      .where('id', '=', t.organizationId)
      .executeTakeFirstOrThrow();
    slug = organization.slug;
    const front = await createStaffMemberFixture(t, { roles: ['front_desk'] });
    desk = await authHeaderForPerson(t, front.personId);
    const administrator = await createStaffMemberFixture(t, { roles: ['system_administrator'] });
    admin = await authHeaderForPerson(t, administrator.personId);
  });
  afterAll(async () => {
    await t.close();
  });

  const signIn = async (claims: Record<string, unknown>, subject = `sub-${newId()}`) => {
    const token = await t.identityProvider.mint({ subject, sessionId: newId(), extra: claims });
    const header = { Authorization: `Bearer ${token}` };
    const registered = await t.http
      .post('/v1/accounts/register')
      .set(header)
      .send({ organizationSlug: slug });
    expect(registered.status).toBe(200);
    return header;
  };
  const post = (path: string, header: Header, body: object) =>
    t.http.post(path).set(header).set('Idempotency-Key', key()).send(body);
  const contacts = (personId: string) =>
    t.db
      .selectFrom('contact_points')
      .select(['kind', 'value', 'is_primary', 'verified_at'])
      .where('person_id', '=', personId)
      .orderBy('created_at')
      .execute();
  const selfClaim = async (personId: string) => {
    const issued = await post(`/v1/people/${personId}/claims`, desk, { kind: 'self' });
    expect(issued.status).toBe(201);
    return issued.body.token as string;
  };

  it('SPK-IAM-002: accepting a claim records the verified sign-in email on the claimed record, once', async () => {
    const email = `parent.${newId()}@example.test`;
    const person = await createPersonFixture(t, { kind: 'adult' });
    const header = await signIn({ email: ` ${email.toUpperCase()} `, email_verified: true });
    const token = await selfClaim(person);
    const accepted = await post('/v1/claims/accept', header, { token });
    expect(accepted.status).toBe(200);
    expect(await contacts(person)).toMatchObject([
      { kind: 'email', value: email, is_primary: true, verified_at: expect.anything() },
    ]);
    const audits = await t.db
      .selectFrom('audit_records')
      .select('details')
      .where('target_id', '=', person)
      .where('action', '=', 'identity.add_contact_point')
      .execute();
    expect(audits).toHaveLength(1);
    // §4.14: the audit record names the kind, never the address.
    expect(JSON.stringify(audits)).not.toContain(email);

    // A later command that relies on the address changes nothing more.
    const child = await createPersonFixture(t, { kind: 'child' });
    const guardian = await post(`/v1/people/${child}/claims`, desk, {
      kind: 'guardian',
      requestedPermissions: ['view'],
      recipientContact: { kind: 'email', value: email },
    });
    const second = await post('/v1/claims/accept', header, { token: guardian.body.token });
    expect(second.status).toBe(200);
    expect(await contacts(person)).toHaveLength(1);
  });

  it('SPK-IAM-002: the address the desk typed becomes verified; a mistyped one stops being the primary', async () => {
    const email = `typed.${newId()}@example.test`;
    const same = await createPersonFixture(t, { kind: 'adult' });
    await createContactPointFixture(t, { personId: same, kind: 'email', value: email });
    const header = await signIn({ email, email_verified: true });
    expect((await post('/v1/claims/accept', header, { token: await selfClaim(same) })).status).toBe(
      200,
    );
    expect(await contacts(same)).toMatchObject([
      { value: email, is_primary: true, verified_at: expect.anything() },
    ]);

    const wrong = await createPersonFixture(t, { kind: 'adult' });
    const typo = `typo.${newId()}@example.test`;
    await createContactPointFixture(t, { personId: wrong, kind: 'email', value: typo });
    const right = `right.${newId()}@example.test`;
    const other = await signIn({ email: right, email_verified: true });
    expect((await post('/v1/claims/accept', other, { token: await selfClaim(wrong) })).status).toBe(
      200,
    );
    const after = await contacts(wrong);
    expect(after.find((c) => c.value === typo)).toMatchObject({
      is_primary: false,
      verified_at: null,
    });
    expect(after.find((c) => c.value === right)).toMatchObject({
      is_primary: true,
      verified_at: expect.anything(),
    });
  });

  it('§4.14: an address the provider did not mark verified is never copied', async () => {
    for (const email_verified of [false, 'true', undefined]) {
      const person = await createPersonFixture(t, { kind: 'adult' });
      const header = await signIn({ email: `no.${newId()}@example.test`, email_verified });
      const accepted = await post('/v1/claims/accept', header, { token: await selfClaim(person) });
      expect(accepted.status).toBe(200);
      expect(await contacts(person)).toEqual([]);
    }
  });

  it("SPK-IAM-007: another person's verified address is not written twice; staff review the pair", async () => {
    const email = `shared.${newId()}@example.test`;
    const holder = await createPersonFixture(t, { kind: 'adult' });
    await createContactPointFixture(t, {
      personId: holder,
      kind: 'email',
      value: email,
      verified: true,
    });
    const person = await createPersonFixture(t, { kind: 'adult' });
    const header = await signIn({ email, email_verified: true });
    expect(
      (await post('/v1/claims/accept', header, { token: await selfClaim(person) })).status,
    ).toBe(200);
    expect(await contacts(person)).toEqual([]);
    const candidates = await t.db
      .selectFrom('duplicate_candidates')
      .select(['reasons'])
      .where((eb) =>
        eb.or([
          eb.and([eb('person_a_id', '=', person), eb('person_b_id', '=', holder)]),
          eb.and([eb('person_a_id', '=', holder), eb('person_b_id', '=', person)]),
        ]),
      )
      .execute();
    expect(candidates).toEqual([{ reasons: ['shared_verified_email'] }]);
  });

  it('SPK-IAM-004: a new colleague signs in with the invited address, makes their record, accepts, and is staff', async () => {
    const email = `new.desk.${newId()}@example.test`;
    const invited = await post('/v1/staff-invitations', admin, {
      email,
      roles: ['front_desk'],
      facilityIds: [],
    });
    expect(invited.status).toBe(201);
    const accept = (header: Header) =>
      post(`/v1/staff-invitations/${invited.body.id}/accept`, header, {
        token: invited.body.token,
      });

    const header = await signIn({ email, email_verified: true });
    const early = await accept(header);
    expect(early.status).toBe(403);
    expect(early.body.details).toEqual({ reason: 'own_record_required' });

    const own = await post('/v1/me/person', header, {
      givenName: 'Robin',
      familyName: 'Desk',
      dateOfBirth: '1994-06-01',
    });
    expect(own.status).toBe(201);
    const accepted = await accept(header);
    expect(accepted.status).toBe(200);
    const me = await t.http.get('/v1/me').set(header);
    expect(me.body.principal).toMatchObject({ kind: 'staff', staffRoles: ['front_desk'] });
  });

  it('SPK-IAM-004: a customer whose record has no email accepts a staff invitation to the address they sign in with; another address is refused with the reason', async () => {
    const email = `coach.${newId()}@example.test`;
    const invited = await post('/v1/staff-invitations', admin, {
      email,
      roles: ['front_desk'],
      facilityIds: [],
    });
    const person = await createPersonFixture(t, { kind: 'adult' });
    const subject = `sub-${newId()}`;
    const other = await signIn(
      { email: `else.${newId()}@example.test`, email_verified: true },
      subject,
    );
    expect(
      (await post('/v1/claims/accept', other, { token: await selfClaim(person) })).status,
    ).toBe(200);
    const path = `/v1/staff-invitations/${invited.body.id}/accept`;
    const refused = await post(path, other, { token: invited.body.token });
    expect(refused.status).toBe(403);
    expect(refused.body.details).toEqual({ reason: 'email_not_verified' });

    // The same account after its address at the provider changed to the invited one.
    const changed = await signIn({ email, email_verified: true }, subject);
    const accepted = await post(path, changed, { token: invited.body.token });
    expect(accepted.status).toBe(200);
    const verified = (await contacts(person)).filter((c) => c.verified_at !== null);
    expect(verified.map((c) => c.value)).toContain(email);
    expect(verified.filter((c) => c.is_primary)).toHaveLength(1);
  });
});
