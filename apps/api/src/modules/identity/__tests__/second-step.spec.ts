/**
 * §4.14 "multifactor authentication for privileged staff", DEC-091: the API decides on the token's
 * claims, so a sign-in without the second step carries no privileged staff membership, however the
 * token was obtained. The claim shapes are the ones a managed identity service was measured to send:
 * a password (`amr: password`), the redirect flow the mobile app uses (`oauth_provider/...`), and
 * the same session after the authenticator code (`aal2`).
 */
import { newId, type StaffRole } from '@sportspark/contracts';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestApp, type TestApp } from '../../../testing/test-app';
import { IdentityModule } from '../identity.module';
import {
  createAccountFixture,
  createPersonFixture,
  createRelationshipFixture,
  createStaffMemberFixture,
} from '../testing/identity-fixtures';

const PASSWORD_ONLY = { aal: 'aal1', amr: [{ method: 'password', timestamp: 1798079201 }] };
const MOBILE_APP = {
  aal: 'aal1',
  amr: [{ method: 'oauth_provider/authorization_code', timestamp: 1798079207 }],
};
const SECOND_STEP = {
  aal: 'aal2',
  amr: [
    { method: 'totp', timestamp: 1798079201 },
    { method: 'password', timestamp: 1798079199 },
  ],
};

describe('the second sign-in step for privileged staff (§4.14, DEC-091, SPK-IAM-001)', () => {
  let t: TestApp;

  const start = (env: NodeJS.ProcessEnv) =>
    createTestApp({ imports: [IdentityModule], principalResolver: 'module', env });

  beforeAll(async () => {
    t = await start({ AUTH_SECOND_STEP_CLAIMS: 'aal=aal2,amr=mfa' });
  });
  afterAll(async () => {
    await t?.close();
  });

  async function headers(accountId: string, claims: Record<string, unknown>, app = t) {
    const { subject } = await app.db
      .selectFrom('accounts')
      .select('subject')
      .where('id', '=', accountId)
      .executeTakeFirstOrThrow();
    const token = await app.identityProvider.mint({ subject, sessionId: newId(), extra: claims });
    return { Authorization: `Bearer ${token}` };
  }
  const me = async (accountId: string, claims: Record<string, unknown>, app = t) =>
    (await app.http.get('/v1/me').set(await headers(accountId, claims, app))).body.principal;

  it.each<[StaffRole]>([['system_administrator'], ['finance_operator'], ['general_manager']])(
    '§4.14: %s with a password only has no staff authority; with the second step it does',
    async (role) => {
      const staff = await createStaffMemberFixture(t, { roles: [role] });
      for (const claims of [PASSWORD_ONLY, MOBILE_APP, {}]) {
        const principal = await me(staff.accountId, claims);
        expect(principal).toMatchObject({
          kind: 'customer',
          staffRoles: [],
          facilityIds: [],
          secondStepRequired: true,
        });
      }
      const whole = await me(staff.accountId, SECOND_STEP);
      expect(whole).toMatchObject({ kind: 'staff', staffRoles: [role] });
      expect(whole).not.toHaveProperty('secondStepRequired');
    },
  );

  it('§4.10: the refusal has its own code and next action, and a role without the need is refused as before', async () => {
    const admin = await createStaffMemberFixture(t, { roles: ['system_administrator'] });
    const refused = await t.http
      .get('/v1/staff-memberships')
      .set(await headers(admin.accountId, PASSWORD_ONLY));
    expect(refused.status).toBe(403);
    expect(refused.body).toMatchObject({
      code: 'SECOND_STEP_REQUIRED',
      nextAction: 'complete_second_step',
    });
    const allowed = await t.http
      .get('/v1/staff-memberships')
      .set(await headers(admin.accountId, SECOND_STEP));
    expect(allowed.status).toBe(200);

    // Finance holds no right to this list with any sign-in: the second step is not the answer.
    const finance = await createStaffMemberFixture(t, { roles: ['finance_operator'] });
    const other = await t.http
      .get('/v1/staff-memberships')
      .set(await headers(finance.accountId, PASSWORD_ONLY));
    expect(other.body.code).toBe('ACCESS_DENIED');
  });

  it('§4.10: a command refused for the missing step answers a repeat of the same request the same way', async () => {
    const admin = await createStaffMemberFixture(t, { roles: ['system_administrator'] });
    const target = await createPersonFixture(t, { kind: 'adult' });
    const auth = await headers(admin.accountId, PASSWORD_ONLY);
    const send = () =>
      t.http
        .post('/v1/staff-memberships')
        .set(auth)
        .set('Idempotency-Key', `second-step-${admin.accountId}`)
        .send({ personId: target, roles: ['front_desk'], reason: 'New at the desk' });
    const first = await send();
    expect([first.status, first.body.code]).toEqual([403, 'SECOND_STEP_REQUIRED']);
    const again = await send();
    expect([again.status, again.body.code]).toEqual([403, 'SECOND_STEP_REQUIRED']);
  });

  it('§4.10, §4.14: a protected record stays "not found" for a password alone', async () => {
    const admin = await createStaffMemberFixture(t, { roles: ['system_administrator'] });
    const stranger = await createPersonFixture(t, { kind: 'child' });
    const read = async (claims: Record<string, unknown>) =>
      t.http.get(`/v1/people/${stranger}`).set(await headers(admin.accountId, claims));
    const unknown = await t.http
      .get(`/v1/people/${newId()}`)
      .set(await headers(admin.accountId, PASSWORD_ONLY));
    const refused = await read(PASSWORD_ONLY);
    expect([refused.status, refused.body.code]).toEqual([unknown.status, unknown.body.code]);
    expect(refused.body.code).toBe('NOT_FOUND');
    expect((await read(SECOND_STEP)).status).toBe(200);
  });

  it('SPK-IAM-001: the person keeps their own family and the roles that need no second step', async () => {
    const staff = await createStaffMemberFixture(t, { roles: ['general_manager'] });
    await createStaffMemberFixture(t, {
      personId: staff.personId,
      roles: ['coach'],
      facilityIds: [t.facilityId],
    });
    const child = await createPersonFixture(t, { kind: 'child' });
    await createRelationshipFixture(t, {
      actorPersonId: staff.personId,
      subjectPersonId: child,
      permissions: ['view'],
    });
    expect(await me(staff.accountId, PASSWORD_ONLY)).toMatchObject({
      kind: 'staff',
      staffRoles: ['coach'],
      facilityIds: [t.facilityId],
      secondStepRequired: true,
    });
    const own = await t.http
      .get(`/v1/people/${child}`)
      .set(await headers(staff.accountId, PASSWORD_ONLY));
    expect(own.status).toBe(200);
  });

  it('§4.14: one membership with a privileged role is withheld whole', async () => {
    const both = await createStaffMemberFixture(t, {
      roles: ['front_desk', 'finance_operator'],
    });
    expect((await me(both.accountId, PASSWORD_ONLY)).staffRoles).toEqual([]);
    expect((await me(both.accountId, SECOND_STEP)).staffRoles).toEqual([
      'finance_operator',
      'front_desk',
    ]);
  });

  it('§4.14: only top-level claims of the provider count, whatever a person can write about themselves', async () => {
    const admin = await createStaffMemberFixture(t, { roles: ['system_administrator'] });
    for (const claims of [
      { ...PASSWORD_ONLY, user_metadata: { aal: 'aal2', amr: ['mfa'] } },
      { aal: ['aal1'], amr: { method: 'mfa' } },
      { aal: true, amr: [{ aal: 'aal2' }, { mfa: true }] },
      { AAL: 'aal2', acr: 'aal2' },
    ]) {
      expect(await me(admin.accountId, claims)).toMatchObject({ staffRoles: [] });
    }
    // Another provider's way to say it: a plain list.
    expect(await me(admin.accountId, { amr: ['pwd', 'mfa'] })).toMatchObject({
      staffRoles: ['system_administrator'],
    });
  });

  it('DEC-091: which roles need it is a setting, and none asks nobody', async () => {
    const strict = await start({
      AUTH_SECOND_STEP_CLAIMS: 'aal=aal2',
      AUTH_SECOND_STEP_ROLES: 'front_desk',
    });
    try {
      const desk = await createStaffMemberFixture(strict, { roles: ['front_desk'] });
      const admin = await createStaffMemberFixture(strict, { roles: ['system_administrator'] });
      expect((await me(desk.accountId, PASSWORD_ONLY, strict)).staffRoles).toEqual([]);
      expect((await me(admin.accountId, PASSWORD_ONLY, strict)).staffRoles).toEqual([
        'system_administrator',
      ]);
    } finally {
      await strict.close();
    }
    const off = await start({
      AUTH_SECOND_STEP_CLAIMS: 'aal=aal2',
      AUTH_SECOND_STEP_ROLES: 'none',
    });
    try {
      const admin = await createStaffMemberFixture(off, { roles: ['system_administrator'] });
      expect((await me(admin.accountId, PASSWORD_ONLY, off)).staffRoles).toEqual([
        'system_administrator',
      ]);
    } finally {
      await off.close();
    }
  }, 240_000);

  it('SPK-IAM-002: an email is proven only by the top-level claim, never by what a person wrote in their profile', async () => {
    const addOwnRecord = async (claims: Record<string, unknown>) => {
      const account = await createAccountFixture(t, { personId: null });
      const answer = await t.http
        .post('/v1/me/person')
        .set(await headers(account.id, claims))
        .set('Idempotency-Key', `own-${account.id}`)
        .send({ givenName: 'Nora', familyName: 'Newcomer', dateOfBirth: '1990-02-03' });
      expect(answer.status).toBe(201);
      return answer.body.contactPoints[0].verifiedAt as string | null;
    };
    const email = () => `${newId()}@example.test`;
    // As the service sends it without the hook of deploy/sign-in/access-token-hook.sql.
    expect(
      await addOwnRecord({ email: email(), user_metadata: { email_verified: true } }),
    ).toBeNull();
    expect(await addOwnRecord({ email: email(), email_verified: 'true' })).toBeNull();
    expect(await addOwnRecord({ email: email(), email_verified: false })).toBeNull();
    expect(await addOwnRecord({ email: email(), email_verified: true })).not.toBeNull();
  });
});
