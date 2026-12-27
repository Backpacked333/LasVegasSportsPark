import { errors, newId } from '@sportspark/contracts';
import { seedOrganization } from '@sportspark/db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { RECORD_AUTHORITY_IMPL } from '../../../kernel';
import { customerPrincipal } from '../../../testing';
import { createTestApp, type TestApp } from '../../../testing/test-app';
import { MigrationModule } from '../../migration/migration.module';
import { createAuthorityAssignmentFixture } from '../../migration/testing/migration-fixtures';
import { IdentityModule } from '../identity.module';
import { PeopleService, verifiedContactClaims } from '../services/people.service';
import {
  authHeaderForAccount,
  authHeaderForPerson,
  createAccountFixture,
  createContactPointFixture,
  createOrganizationPeople,
  createPersonFixture,
  createStaffMemberFixture,
} from '../testing/identity-fixtures';

const key = () => `k-${newId()}`;
const validBody = {
  givenName: 'Taylor',
  familyName: 'Register',
  dateOfBirth: '1989-05-12',
};

describe('self-registration (SPK-IAM-001, SPK-IAM-002, SPK-IAM-007, SPK-UX-001)', () => {
  let t: TestApp;
  let slug: string;

  beforeAll(async () => {
    t = await createTestApp({
      imports: [IdentityModule],
      principalResolver: 'module',
      clockStart: '2026-10-23T12:00:00Z',
    });
    const organization = await t.db
      .selectFrom('organizations')
      .select('slug')
      .where('id', '=', t.organizationId)
      .executeTakeFirstOrThrow();
    slug = organization.slug;
  });
  afterAll(async () => {
    await t.close();
  });

  /** A token the identity provider signed for a subject that has no account yet. */
  const verified = async (claims: Record<string, unknown> = {}, subject = `sub-${newId()}`) => ({
    subject,
    header: {
      Authorization: `Bearer ${await t.identityProvider.mint({ subject, sessionId: newId(), extra: claims })}`,
    },
  });

  const register = (header: { Authorization: string }, organizationSlug = slug) =>
    t.http.post('/v1/accounts/register').set(header).send({ organizationSlug });

  const createOwn = (
    header: { Authorization: string },
    body: Record<string, unknown> = {
      givenName: 'Nora',
      familyName: 'Newcomer',
      dateOfBirth: '1990-02-03',
    },
    idempotencyKey = key(),
  ) => t.http.post('/v1/me/person').set(header).set('Idempotency-Key', idempotencyKey).send(body);

  it('SPK-IAM-002: a verified identity with no account is refused everywhere until it registers', async () => {
    const who = await verified();
    const before = await t.http.get('/v1/me').set(who.header);
    expect(before.status).toBe(401);
    expect(before.body.code).toBe('AUTHENTICATION_REQUIRED');

    const registered = await register(who.header);
    expect(registered.status).toBe(200);
    expect(registered.body).toMatchObject({
      issuer: t.config.AUTH_ISSUER,
      subject: who.subject,
      personId: null,
      status: 'active',
      revision: 1,
    });

    const me = await t.http.get('/v1/me').set(who.header);
    expect(me.status).toBe(200);
    expect(me.body.principal).toMatchObject({
      kind: 'customer',
      organizationId: t.organizationId,
      accountId: registered.body.id,
      personId: null,
      staffRoles: [],
    });
    expect(me.body.person).toBeNull();
    expect(me.body.authorities).toEqual([]);
  });

  it('SPK-IAM-002: registration needs the signed token; a body alone, a forged token or an unknown organization registers nothing', async () => {
    const none = await t.http.post('/v1/accounts/register').send({ organizationSlug: slug });
    expect(none.status).toBe(401);

    const forged = await register({ Authorization: 'Bearer not-a-token' });
    expect(forged.status).toBe(401);

    const who = await verified();
    const elsewhere = await register(who.header, 'no-such-organization');
    expect(elsewhere.status).toBe(404);
    const invalid = await t.http.post('/v1/accounts/register').set(who.header).send({});
    expect(invalid.status).toBe(400);
    const chosen = await t.http
      .post('/v1/accounts/register')
      .set(who.header)
      .send({ organizationSlug: slug, personId: newId(), subject: 'someone-else' });
    expect(chosen.status).toBe(400);
    const count = await t.db
      .selectFrom('accounts')
      .select((eb) => eb.fn.countAll<number>().as('n'))
      .where('subject', '=', who.subject)
      .executeTakeFirstOrThrow();
    expect(Number(count.n)).toBe(0);
  });

  it('§4.9: registering again, or twice at once, answers the same account and writes one audit record and one event', async () => {
    const who = await verified();
    const [a, b] = await Promise.all([register(who.header), register(who.header)]);
    expect(a.status).toBe(200);
    expect(b.status).toBe(200);
    expect(b.body.id).toBe(a.body.id);
    const again = await register(who.header);
    expect(again.body.id).toBe(a.body.id);

    const accounts = await t.db
      .selectFrom('accounts')
      .select('id')
      .where('subject', '=', who.subject)
      .execute();
    expect(accounts).toHaveLength(1);
    const audits = await t.db
      .selectFrom('audit_records')
      .select(['action', 'actor'])
      .where('target_id', '=', a.body.id)
      .execute();
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({ action: 'identity.register_account' });
    const events = await t.db
      .selectFrom('outbox_events')
      .select('event_type')
      .where('aggregate_id', '=', a.body.id)
      .execute();
    expect(events.map((e) => e.event_type)).toEqual(['identity.account_registered']);
  });

  it('§4.3, §4.14: an identity whose account is disabled or belongs to another organization gets no account here', async () => {
    const disabled = await createAccountFixture(t, { personId: null, status: 'disabled' });
    const disabledToken = await t.identityProvider.mint({ subject: disabled.subject });
    const refused = await register({ Authorization: `Bearer ${disabledToken}` });
    expect(refused.status).toBe(401);

    const other = await seedOrganization(t.db, { slug: `other-${newId()}` });
    const foreign = await createAccountFixture(t, {
      personId: null,
      organizationId: other.organizationId,
    });
    const foreignToken = await t.identityProvider.mint({ subject: foreign.subject });
    const crossed = await register({ Authorization: `Bearer ${foreignToken}` });
    expect(crossed.status).toBe(401);
    const row = await t.db
      .selectFrom('accounts')
      .select('organization_id')
      .where('id', '=', foreign.id)
      .executeTakeFirstOrThrow();
    expect(row.organization_id).toBe(other.organizationId);
  });

  it('SPK-IAM-007: an identity whose person is no longer active is refused here as it is everywhere else', async () => {
    const inactive = await createPersonFixture(t, { kind: 'adult' });
    const account = await createAccountFixture(t, { personId: inactive });
    const header = await authHeaderForAccount(t, account.id);
    expect((await register(header)).status).toBe(200);
    await t.db
      .updateTable('persons')
      .set({ status: 'inactive' })
      .where('id', '=', inactive)
      .execute();
    expect((await t.http.get('/v1/me').set(header)).status).toBe(401);
    expect((await register(header)).status).toBe(401);
  });

  it('SPK-IAM-001: the account holder creates their own adult record; the provider-verified email becomes a verified contact point and nothing else is granted', async () => {
    const email = `nora.${newId()}@example.test`;
    const who = await verified({ email: `  ${email.toUpperCase()} `, email_verified: true });
    const account = await register(who.header);

    const created = await createOwn(who.header);
    expect(created.status).toBe(201);
    expect(created.body).toMatchObject({
      kind: 'adult',
      givenName: 'Nora',
      familyName: 'Newcomer',
      dateOfBirth: '1990-02-03',
      status: 'active',
    });
    expect(created.body.contactPoints).toHaveLength(1);
    expect(created.body.contactPoints[0]).toMatchObject({
      kind: 'email',
      value: email,
      isPrimary: true,
    });
    expect(created.body.contactPoints[0].verifiedAt).not.toBeNull();

    const me = await t.http.get('/v1/me').set(who.header);
    expect(me.body.principal.personId).toBe(created.body.id);
    expect(me.body.person.id).toBe(created.body.id);
    expect(me.body.authorities).toEqual([]);
    expect(me.body.staffMemberships).toEqual([]);

    const person = await t.db
      .selectFrom('persons')
      .select(['source', 'created_by_person_id'])
      .where('id', '=', created.body.id)
      .executeTakeFirstOrThrow();
    expect(person).toEqual({ source: 'self_service', created_by_person_id: null });
    const grants = await t.db
      .selectFrom('access_grants')
      .select('id')
      .where('actor_person_id', '=', created.body.id)
      .execute();
    expect(grants).toEqual([]);

    const audits = await t.db
      .selectFrom('audit_records')
      .select(['action', 'details'])
      .where('target_id', 'in', [created.body.id, account.body.id])
      .orderBy('action')
      .execute();
    expect(audits.map((a) => a.action)).toEqual([
      'identity.create_own_person',
      'identity.manage_account',
      'identity.register_account',
    ]);
    const events = await t.db
      .selectFrom('outbox_events')
      .select(['event_type', 'payload'])
      .where('aggregate_id', 'in', [created.body.id, account.body.id])
      .execute();
    expect(events.map((e) => e.event_type).sort()).toEqual([
      'identity.account_linked',
      'identity.account_registered',
      'identity.person_created',
    ]);
    expect(events.find((e) => e.event_type === 'identity.account_linked')?.payload).toMatchObject({
      accountId: account.body.id,
      personId: created.body.id,
      via: 'self_registration',
    });
  });

  it('§4.14: a contact the provider did not verify is recorded unverified', async () => {
    const email = `unverified.${newId()}@example.test`;
    const who = await verified({ email, email_verified: false, phone_number: '+17025550100' });
    await register(who.header);
    const created = await createOwn(who.header, {
      givenName: 'Una',
      familyName: 'Verified',
      dateOfBirth: '1988-06-01',
    });
    expect(created.status).toBe(201);
    const contacts = created.body.contactPoints as Array<{
      kind: string;
      value: string;
      verifiedAt: string | null;
    }>;
    expect(contacts.map((c) => [c.kind, c.value, c.verifiedAt]).sort()).toEqual([
      ['email', email, null],
      ['phone', '+17025550100', null],
    ]);
  });

  it('§4.14: only a provider claim that is exactly true verifies a contact; an unusable claim is left out', () => {
    const identity = (claims: Record<string, unknown>) => ({
      issuer: 'https://identity.example.test',
      subject: 'user-1',
      sessionId: null,
      issuedAt: new Date('2026-10-23T11:00:00Z'),
      expiresAt: new Date('2026-10-23T12:00:00Z'),
      claims,
    });
    expect(
      verifiedContactClaims(
        identity({
          email: ' Una@Example.test ',
          email_verified: 'true',
          phone_number: '+1 (702) 555-0100',
          phone_number_verified: true,
        }),
      ),
    ).toEqual([
      { kind: 'email', value: 'una@example.test', isPrimary: true, verified: false },
      { kind: 'phone', value: '+17025550100', isPrimary: true, verified: true },
    ]);
    // Too short once normalised, too long, or not text: no contact point, and no failed command.
    expect(
      verifiedContactClaims(
        identity({ email: `${'x'.repeat(320)}@example.test`, phone_number: '( - )' }),
      ),
    ).toEqual([]);
    expect(verifiedContactClaims(identity({ email: 7, phone_number: null }))).toEqual([]);
  });

  it('SPK-IAM-001: the body cannot name an organization, an account, a kind, a role or a contact; nothing is created', async () => {
    const other = await seedOrganization(t.db, { slug: `registration-${newId()}` });
    const account = await createAccountFixture(t, { personId: null });
    const otherAccount = await createAccountFixture(t, {
      organizationId: other.organizationId,
      personId: null,
    });
    const header = await authHeaderForAccount(t, account.id);
    const familyName = 'CallerSelected';
    for (const extra of [
      { organizationId: other.organizationId },
      { accountId: otherAccount.id },
      { personId: newId() },
      { kind: 'child' },
      { roles: ['front_desk'] },
      { contactPoints: [{ kind: 'email', value: 'taylor@example.test', verified: true }] },
    ]) {
      const refused = await createOwn(header, { ...validBody, familyName, ...extra });
      expect(refused.status).toBe(400);
      expect(refused.body.code).toBe('VALIDATION_FAILED');
    }
    expect(
      await t.db.selectFrom('persons').select('id').where('family_name', '=', familyName).execute(),
    ).toEqual([]);
    expect(
      await t.db
        .selectFrom('accounts')
        .select(['person_id', 'revision'])
        .where('id', 'in', [account.id, otherAccount.id])
        .execute(),
    ).toEqual([
      { person_id: null, revision: 1 },
      { person_id: null, revision: 1 },
    ]);
  });

  it('SPK-IAM-001: creating a record needs a signed-in account', async () => {
    const nobody = await t.http.post('/v1/me/person').set('Idempotency-Key', key()).send(validBody);
    expect(nobody.status).toBe(401);
    // Verified by the identity provider, but not registered: still no account to link.
    const unregistered = await verified();
    expect((await createOwn(unregistered.header, validBody)).status).toBe(401);
  });

  it('SPK-IAM-001: only an adult creates their own record, and the date of birth is required', async () => {
    const who = await verified();
    await register(who.header);
    const child = await createOwn(who.header, {
      givenName: 'Young',
      familyName: 'Person',
      dateOfBirth: '2015-01-01',
    });
    expect(child.status).toBe(400);
    expect(child.body.code).toBe('VALIDATION_FAILED');
    // What the apps read to say who may register (§4.10: a reason in the details, not the words).
    expect(child.body.details).toMatchObject({ derivedKind: 'child' });
    const missing = await createOwn(who.header, { givenName: 'No', familyName: 'Birthday' });
    expect(missing.status).toBe(400);
    const malformed = await createOwn(who.header, { ...validBody, dateOfBirth: 'not-a-date' });
    expect(malformed.status).toBe(400);
    const me = await t.http.get('/v1/me').set(who.header);
    expect(me.body.person).toBeNull();
  });

  it('§4.9: one account creates one person: a retry with the same key replays, a second command conflicts', async () => {
    const who = await verified();
    await register(who.header);
    const idempotencyKey = key();
    const first = await createOwn(who.header, undefined, idempotencyKey);
    expect(first.status).toBe(201);
    const replay = await createOwn(who.header, undefined, idempotencyKey);
    expect(replay.status).toBe(201);
    expect(replay.headers['idempotent-replayed']).toBe('true');
    expect(replay.body.id).toBe(first.body.id);
    const second = await createOwn(who.header);
    expect(second.status).toBe(409);
    expect(second.body.code).toBe('RESOURCE_CONFLICT');
    const persons = await t.db
      .selectFrom('persons')
      .select('id')
      .where('family_name', '=', 'Newcomer')
      .where('given_name', '=', 'Nora')
      .where('id', '=', first.body.id)
      .execute();
    expect(persons).toHaveLength(1);
  });

  it('§4.9, §4.11: the reason and policy references reach both audit records, and nothing but the person and the link is created', async () => {
    const account = await createAccountFixture(t, { personId: null });
    const reason = 'Customer completed adult self-registration.';
    const policyReferences = ['SPK-IAM-001', 'SPK-IAM-002', 'SPK-IAM-007', '§4.9'];
    const householdsBefore = await t.db.selectFrom('households').select('id').execute();

    const created = await createOwn(await authHeaderForAccount(t, account.id), {
      givenName: ` ${validBody.givenName} `,
      familyName: ` ${validBody.familyName} `,
      dateOfBirth: validBody.dateOfBirth,
      expectedRevision: 1,
      reason,
      policyReferences,
    });
    expect(created.status).toBe(201);
    expect(created.body).toMatchObject({ kind: 'adult', ...validBody });
    const personId = created.body.id as string;
    expect(
      await t.db
        .selectFrom('accounts')
        .select(['person_id', 'revision'])
        .where('id', '=', account.id)
        .executeTakeFirstOrThrow(),
    ).toEqual({ person_id: personId, revision: 2 });

    const audits = await t.db
      .selectFrom('audit_records')
      .select(['target_id', 'action', 'before_revision', 'after_revision', 'reason', 'details'])
      .where('target_id', 'in', [account.id, personId])
      .orderBy('action')
      .execute();
    expect(audits).toEqual([
      expect.objectContaining({
        target_id: personId,
        action: 'identity.create_own_person',
        after_revision: 1,
        reason,
        details: expect.objectContaining({ policyReferences, accountId: account.id }),
      }),
      expect.objectContaining({
        target_id: account.id,
        action: 'identity.manage_account',
        before_revision: 1,
        after_revision: 2,
        reason,
        details: expect.objectContaining({ operation: 'link', personId, policyReferences }),
      }),
    ]);

    // No family, no authority over anyone, no staff membership.
    expect(await t.db.selectFrom('households').select('id').execute()).toHaveLength(
      householdsBefore.length,
    );
    for (const table of ['relationships', 'access_grants'] as const) {
      expect(
        await t.db
          .selectFrom(table)
          .select('id')
          .where((eb) =>
            eb.or([eb('actor_person_id', '=', personId), eb('subject_person_id', '=', personId)]),
          )
          .execute(),
      ).toEqual([]);
    }
    for (const table of ['household_memberships', 'staff_memberships'] as const) {
      expect(
        await t.db
          .selectFrom(table)
          .select('person_id')
          .where('person_id', '=', personId)
          .execute(),
      ).toEqual([]);
    }
  });

  it('SPK-IAM-002: a linked or a disabled account creates no person', async () => {
    const linkedPerson = await createPersonFixture(t, { kind: 'adult' });
    const linkedAccount = await createAccountFixture(t, { personId: linkedPerson });
    const disabledAccount = await createAccountFixture(t, { personId: null, status: 'disabled' });
    const body = { ...validBody, familyName: 'MustNotRegister' };
    const linked = await createOwn(await authHeaderForAccount(t, linkedAccount.id), body);
    expect(linked.status).toBe(409);
    expect(linked.body.code).toBe('RESOURCE_CONFLICT');
    const disabled = await createOwn(await authHeaderForAccount(t, disabledAccount.id), body);
    expect(disabled.status).toBe(401);
    // Staff have a record already: the command is a customer's (§2.1).
    const staff = await createStaffMemberFixture(t, { roles: ['front_desk'] });
    const asStaff = await createOwn(await authHeaderForPerson(t, staff.personId), body);
    expect(asStaff.status).toBe(403);
    expect(
      await t.db
        .selectFrom('persons')
        .select('id')
        .where('family_name', '=', body.familyName)
        .execute(),
    ).toEqual([]);
  });

  it('§4.9: a stale expected revision of the account is refused before anything is written', async () => {
    const account = await createAccountFixture(t, { personId: null });
    const body = { ...validBody, familyName: 'StaleRegistrationRevision', expectedRevision: 2 };
    const refused = await createOwn(await authHeaderForAccount(t, account.id), body);
    expect(refused.status).toBe(409);
    expect(refused.body.code).toBe('STALE_REVISION');
    expect(
      await t.db
        .selectFrom('accounts')
        .select(['person_id', 'revision'])
        .where('id', '=', account.id)
        .executeTakeFirstOrThrow(),
    ).toEqual({ person_id: null, revision: 1 });
    expect(
      await t.db
        .selectFrom('persons')
        .select('id')
        .where('family_name', '=', body.familyName)
        .execute(),
    ).toEqual([]);
    expect(
      await t.db
        .selectFrom('outbox_events')
        .select('id')
        .where('aggregate_id', '=', account.id)
        .execute(),
    ).toEqual([]);
  });

  it('§4.9: two submissions at once with different keys link one person and leave no orphan', async () => {
    const account = await createAccountFixture(t, { personId: null });
    const header = await authHeaderForAccount(t, account.id);
    const body = { ...validBody, familyName: 'ConcurrentRegistration' };
    const answers = await Promise.all([createOwn(header, body), createOwn(header, body)]);
    expect(answers.map((a) => a.status).sort()).toEqual([201, 409]);
    const created = await t.db
      .selectFrom('persons')
      .select(['id', 'source'])
      .where('family_name', '=', body.familyName)
      .execute();
    expect(created).toHaveLength(1);
    expect(created[0]?.source).toBe('self_service');
    expect(
      await t.db
        .selectFrom('accounts')
        .select(['person_id', 'revision'])
        .where('id', '=', account.id)
        .executeTakeFirstOrThrow(),
    ).toEqual({ person_id: created[0]?.id, revision: 2 });
  });

  it('§4.9, SPK-IAM-002: creating a record while a claim is being accepted leaves exactly one linked person', async () => {
    const account = await createAccountFixture(t, { personId: null });
    const existingPerson = await createPersonFixture(t, {
      kind: 'adult',
      givenName: 'Claim',
      familyName: 'RaceTarget',
    });
    const staff = await createStaffMemberFixture(t, { roles: ['front_desk'] });
    const issued = await t.http
      .post(`/v1/people/${existingPerson}/claims`)
      .set(await authHeaderForPerson(t, staff.personId))
      .set('Idempotency-Key', key())
      .send({ kind: 'self' });
    expect(issued.status).toBe(201);

    const body = { ...validBody, familyName: 'RaceRegistration' };
    const customer = await authHeaderForAccount(t, account.id);
    const [created, accepted] = await Promise.all([
      createOwn(customer, body),
      t.http
        .post('/v1/claims/accept')
        .set(customer)
        .set('Idempotency-Key', key())
        .send({ token: issued.body.token }),
    ]);

    const linked = await t.db
      .selectFrom('accounts')
      .select(['person_id', 'revision'])
      .where('id', '=', account.id)
      .executeTakeFirstOrThrow();
    const registered = await t.db
      .selectFrom('persons')
      .select('id')
      .where('family_name', '=', body.familyName)
      .execute();
    expect(linked.revision).toBe(2);
    if (created.status === 201) {
      expect(accepted.status).toBe(409);
      expect(linked.person_id).toBe(created.body.id);
      expect(registered.map((person) => person.id)).toEqual([created.body.id]);
    } else {
      expect(created.status).toBe(409);
      expect(accepted.status).toBe(200);
      expect(accepted.body.personId).toBe(existingPerson);
      expect(linked.person_id).toBe(existingPerson);
      expect(registered).toEqual([]);
    }
  });

  it('SPK-IAM-002: when staff already verified the same email on a desk-created record, no second participant is made; the person is sent to claim it', async () => {
    const email = `desk.${newId()}@example.test`;
    const deskRecord = await createPersonFixture(t, {
      kind: 'adult',
      givenName: 'Dana',
      familyName: 'Desk',
    });
    await createContactPointFixture(t, {
      personId: deskRecord,
      kind: 'email',
      value: email,
      verified: true,
    });
    const who = await verified({ email, email_verified: true });
    const account = await register(who.header);

    const refused = await createOwn(who.header, {
      givenName: 'Dana',
      familyName: 'Desk',
      dateOfBirth: '1985-04-12',
    });
    expect(refused.status).toBe(409);
    expect(refused.body.code).toBe('RESOURCE_CONFLICT');
    expect(refused.body.details).toEqual({ kind: 'email', resolution: 'claim_existing_record' });
    const persons = await t.db
      .selectFrom('persons')
      .select('id')
      .where('family_name', '=', 'Desk')
      .execute();
    expect(persons.map((p) => p.id)).toEqual([deskRecord]);

    // The way forward the answer names: staff issue a claim, the same account accepts it.
    const people = await createOrganizationPeople(t);
    const staff = await authHeaderForPerson(t, people.staff.personId);
    const issued = await t.http
      .post(`/v1/people/${deskRecord}/claims`)
      .set(staff)
      .set('Idempotency-Key', key())
      .send({ kind: 'self' });
    expect(issued.status).toBe(201);
    const accepted = await t.http
      .post('/v1/claims/accept')
      .set(who.header)
      .set('Idempotency-Key', key())
      .send({ token: issued.body.token });
    expect(accepted.status).toBe(200);
    const linked = await t.db
      .selectFrom('accounts')
      .select('person_id')
      .where('id', '=', account.body.id)
      .executeTakeFirstOrThrow();
    expect(linked.person_id).toBe(deskRecord);
  });

  it('§4.7: the database refuses a second verified primary holder of one email even without the service check', async () => {
    const email = `unique.${newId()}@example.test`;
    const first = await createPersonFixture(t, { kind: 'adult' });
    const second = await createPersonFixture(t, { kind: 'adult' });
    await createContactPointFixture(t, {
      personId: first,
      kind: 'email',
      value: email,
      verified: true,
    });
    await expect(
      createContactPointFixture(t, {
        personId: second,
        kind: 'email',
        value: email,
        verified: true,
      }),
    ).rejects.toThrow(/contact_points_verified_identifier_idx/);
  });

  it('SPK-IAM-007: a self-created record that matches an existing person by name and date of birth becomes a duplicate candidate for staff, never a merge', async () => {
    const existing = await createPersonFixture(t, {
      kind: 'adult',
      givenName: 'Pat',
      familyName: 'Twin',
      dateOfBirth: '1979-11-30',
    });
    const who = await verified();
    await register(who.header);
    const created = await createOwn(who.header, {
      givenName: 'pat',
      familyName: 'TWIN',
      dateOfBirth: '1979-11-30',
    });
    expect(created.status).toBe(201);
    const candidates = await t.db
      .selectFrom('duplicate_candidates')
      .select(['person_a_id', 'person_b_id', 'reasons', 'status'])
      .where((eb) =>
        eb.or([eb('person_a_id', '=', created.body.id), eb('person_b_id', '=', created.body.id)]),
      )
      .execute();
    expect(candidates).toHaveLength(1);
    expect(candidates[0]).toMatchObject({
      reasons: ['same_name_and_date_of_birth'],
      status: 'open',
    });
    expect([candidates[0]?.person_a_id, candidates[0]?.person_b_id].sort()).toEqual(
      [existing, created.body.id].sort(),
    );
    // The caller learns nothing about the other record, and is given nothing over it (§4.10).
    expect(JSON.stringify(created.body)).not.toContain(existing);
    expect(
      await t.db
        .selectFrom('access_grants')
        .select('id')
        .where('actor_person_id', '=', created.body.id)
        .execute(),
    ).toEqual([]);
    const both = await t.db
      .selectFrom('persons')
      .select(['id', 'status'])
      .where('id', 'in', [existing, created.body.id])
      .execute();
    expect(both.every((p) => p.status === 'active')).toBe(true);
  });

  it('SPK-IAM-001: a self-registered adult then creates a child record through the existing self-service path', async () => {
    const who = await verified();
    await register(who.header);
    const adult = await createOwn(who.header, {
      givenName: 'Gail',
      familyName: 'Guardian',
      dateOfBirth: '1984-03-09',
    });
    expect(adult.status).toBe(201);
    const child = await t.http
      .post('/v1/people')
      .set(who.header)
      .set('Idempotency-Key', key())
      .send({ kind: 'child', givenName: 'Kit', familyName: 'Guardian', dateOfBirth: '2017-05-05' });
    expect(child.status).toBe(201);
    expect(child.body.kind).toBe('child');
  });

  it('§5.6, §4.7 invariant 11: while the legacy system is the writer of accounts, a first registration is refused and no account is created', async () => {
    const legacy = await createTestApp({
      imports: [IdentityModule],
      principalResolver: 'module',
      clockStart: '2026-10-23T12:00:00Z',
      providers: [
        {
          provide: RECORD_AUTHORITY_IMPL,
          useValue: {
            assertNoLegacyAuthority: async (_organizationId: string, category: string) => {
              if (category === 'account') {
                throw errors.accessDenied('The legacy system is the writer of this record.', {
                  code: 'LEGACY_AUTHORITY',
                  recordCategory: category,
                });
              }
            },
          },
        },
      ],
    });
    try {
      const organization = await legacy.db
        .selectFrom('organizations')
        .select('slug')
        .where('id', '=', legacy.organizationId)
        .executeTakeFirstOrThrow();
      const subject = `sub-${newId()}`;
      const token = await legacy.identityProvider.mint({ subject });
      const refused = await legacy.http
        .post('/v1/accounts/register')
        .set({ Authorization: `Bearer ${token}` })
        .send({ organizationSlug: organization.slug });
      expect(refused.status).toBe(403);
      expect(refused.body.details).toMatchObject({ code: 'LEGACY_AUTHORITY' });
      const accounts = await legacy.db
        .selectFrom('accounts')
        .select('id')
        .where('subject', '=', subject)
        .execute();
      expect(accounts).toEqual([]);
    } finally {
      await legacy.close();
    }
  });

  it('§4.14: registration is rate limited per client address', async () => {
    const limited = await createTestApp({
      imports: [IdentityModule],
      principalResolver: 'module',
      clockStart: '2026-10-23T12:00:00Z',
      env: { RATE_LIMITS: 'account_registration=2/600' },
    });
    try {
      const organization = await limited.db
        .selectFrom('organizations')
        .select('slug')
        .where('id', '=', limited.organizationId)
        .executeTakeFirstOrThrow();
      const attempt = async () => {
        const token = await limited.identityProvider.mint({ subject: `sub-${newId()}` });
        return limited.http
          .post('/v1/accounts/register')
          .set({ Authorization: `Bearer ${token}` })
          .send({ organizationSlug: organization.slug });
      };
      expect((await attempt()).status).toBe(200);
      expect((await attempt()).status).toBe(200);
      const third = await attempt();
      expect(third.status).toBe(429);
      expect(third.body.code).toBe('RATE_LIMITED');
      expect(third.headers['retry-after']).toBeDefined();
    } finally {
      await limited.close();
    }
  });

  it('§4.14, SPK-IAM-002: only new accounts count: a returning person signs in after the limit of the shared address is spent', async () => {
    const limited = await createTestApp({
      imports: [IdentityModule],
      principalResolver: 'module',
      clockStart: '2026-10-23T12:00:00Z',
      env: { RATE_LIMITS: 'account_registration=2/600' },
    });
    try {
      const organization = await limited.db
        .selectFrom('organizations')
        .select('slug')
        .where('id', '=', limited.organizationId)
        .executeTakeFirstOrThrow();
      const signIn = async (subject: string) => {
        const token = await limited.identityProvider.mint({ subject });
        return limited.http
          .post('/v1/accounts/register')
          .set({ Authorization: `Bearer ${token}` })
          .send({ organizationSlug: organization.slug });
      };
      const first = await signIn('returning-person');
      expect(first.status).toBe(200);
      // Signing in again is not a registration: it leaves the allowance alone.
      for (let i = 0; i < 5; i += 1) expect((await signIn('returning-person')).status).toBe(200);
      expect((await signIn('second-person')).status).toBe(200);
      expect((await signIn('third-person')).status).toBe(429);
      const again = await signIn('returning-person');
      expect(again.status).toBe(200);
      expect(again.body.id).toBe(first.body.id);
    } finally {
      await limited.close();
    }
  });
});

describe('creating your own record while the legacy system writes it (SCR-C-01, §5.6)', () => {
  let t: TestApp;

  beforeAll(async () => {
    t = await createTestApp({
      imports: [MigrationModule],
      principalResolver: 'module',
      clockStart: '2027-01-16T20:00:00.000Z',
    });
  });
  afterAll(async () => {
    await t.close();
  });

  it.each(['person', 'account'] as const)(
    '§5.6, §4.7 invariant 11: refused while legacy authority owns %s, for an in-process caller too, with nothing written',
    async (recordCategory) => {
      const { organizationId } = await seedOrganization(t.db, {
        slug: `legacy-refusal-${recordCategory}-${newId()}`,
      });
      const account = await createAccountFixture(t, { personId: null, organizationId });
      const assignmentId = await createAuthorityAssignmentFixture(t, {
        recordCategory,
        authoritativeSystem: 'legacy',
        organizationId,
      });
      const principal = customerPrincipal(organizationId, {
        accountId: account.id,
        personId: null,
      });
      await expect(
        t.app.get(PeopleService, { strict: false }).createOwnPerson(
          principal,
          {
            issuer: account.issuer,
            subject: account.subject,
            sessionId: null,
            issuedAt: t.clock.now(),
            expiresAt: t.clock.now(),
            claims: {},
          },
          validBody,
          null,
        ),
      ).rejects.toMatchObject({
        code: 'ACCESS_DENIED',
        nextAction: 'write_in_authoritative_system',
        details: { code: 'LEGACY_AUTHORITY', recordCategory, assignmentId },
      });
      const refused = await t.http
        .post('/v1/me/person')
        .set(await authHeaderForAccount(t, account.id))
        .set('Idempotency-Key', key())
        .send(validBody);
      expect(refused.status).toBe(403);
      expect(refused.body.details).toMatchObject({ code: 'LEGACY_AUTHORITY', recordCategory });

      expect(
        await t.db
          .selectFrom('accounts')
          .select(['person_id', 'revision'])
          .where('id', '=', account.id)
          .executeTakeFirstOrThrow(),
      ).toEqual({ person_id: null, revision: 1 });
      expect(
        await t.db
          .selectFrom('persons')
          .select('id')
          .where('organization_id', '=', organizationId)
          .execute(),
      ).toEqual([]);
      expect(
        await t.db
          .selectFrom('audit_records')
          .select('id')
          .where('organization_id', '=', organizationId)
          .where('action', 'in', ['identity.create_own_person', 'identity.manage_account'])
          .execute(),
      ).toEqual([]);
      expect(
        await t.db
          .selectFrom('outbox_events')
          .select('id')
          .where('organization_id', '=', organizationId)
          .where('event_type', 'in', ['identity.person_created', 'identity.account_linked'])
          .execute(),
      ).toEqual([]);
    },
  );
});
