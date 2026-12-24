/**
 * A facility runs its own access (SPK-IAM-001 to SPK-IAM-004, SPK-UX-005, §4.13, §4.14) on the
 * assembled application with `AUTH_MODE=oidc`: every person signs in through a stand-in OpenID
 * provider with the sign-in code the apps ship, every step is a request the apps make, and the
 * emails are the ones the worker hands to the email service. The first administrator's record is
 * the only fixture.
 */
import { newId } from '@sportspark/contracts';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { IDENTITY_PROVIDER, loadConfig } from '../../kernel';
import { OidcJwksIdentityProvider } from '../../kernel/auth/oidc-jwks.identity-provider';
import type { ChannelSendRequest } from '../../modules/communications/ports';
import { CodeMailSenderWorker } from '../../modules/communications/services/code-mail-sender';
import { fakeProviders } from '../../modules/communications/testing/communications-fixtures';
import { createStaffMemberFixture } from '../../modules/identity';
import {
  StandInProvider,
  signInThrough,
  type StandInPerson,
} from '../../modules/identity/testing/stand-in-provider';
import { OIDC_CONFIG_ENV, TEST_CONFIG_ENV, type TestApp } from '../../testing/test-app';
import { journeyApp, key } from './support';

const STAFF_SITE = { clientId: 'staff-site', redirectUri: 'https://staff.example.test/callback' };
const PHONE_APP = { clientId: 'customer-app', redirectUri: 'sportspark://sign-in' };
const AUDIENCE = 'sportspark-api';

type Header = { Authorization: string };
type Json = Record<string, unknown>;

describe('a facility runs its own access, from the first invitation to a parent who sees their child', () => {
  const provider = new StandInProvider({
    clientIds: [STAFF_SITE.clientId, PHONE_APP.clientId],
    audience: AUDIENCE,
  });
  let t: TestApp;
  let slug: string;

  beforeAll(async () => {
    await provider.start();
    const env = {
      ...OIDC_CONFIG_ENV,
      AUTH_ISSUER: provider.issuer,
      AUTH_JWKS_URL: `${provider.issuer}/jwks.json`,
      AUTH_AUDIENCE: AUDIENCE,
      IDENTITY_STAFF_SITE_URL: 'https://staff.example.test',
    };
    t = await journeyApp({
      env,
      configure: (builder) =>
        builder
          .overrideProvider(IDENTITY_PROVIDER)
          .useValue(new OidcJwksIdentityProvider(loadConfig({ ...TEST_CONFIG_ENV, ...env }))),
    });
    slug = (
      await t.db
        .selectFrom('organizations')
        .select('slug')
        .where('id', '=', t.organizationId)
        .executeTakeFirstOrThrow()
    ).slug;
  });
  afterAll(async () => {
    await t?.close();
    await provider.stop();
  });

  /** Signs in, and registers the login account as both apps do after a first sign-in. */
  async function signIn(app: typeof STAFF_SITE, person: StandInPerson): Promise<Header> {
    const tokens = await signInThrough(provider, app, person);
    const header = { Authorization: `Bearer ${tokens.bearerToken}` };
    if ((await t.http.get('/v1/me').set(header)).status === 401) {
      const registered = await t.http
        .post('/v1/accounts/register')
        .set(header)
        .send({ organizationSlug: slug });
      expect(registered.status).toBe(200);
    }
    return header;
  }
  const verified = (email: string): StandInPerson => ({
    subject: `stand-in-${newId()}`,
    claims: { email, email_verified: true },
  });
  const get = async <T = Json>(path: string, header: Header): Promise<T> => {
    const res = await t.http.get(path).set(header);
    expect(res.status, `GET ${path} ${JSON.stringify(res.body)}`).toBe(200);
    return res.body as T;
  };
  const post = async <T = Json>(path: string, header: Header, body: object): Promise<T> => {
    const res = await t.http.post(path).set(header).set('Idempotency-Key', key()).send(body);
    expect(res.status, `POST ${path} ${JSON.stringify(res.body)}`).toBeLessThan(300);
    return res.body as T;
  };
  /** What the email service got since the last look, once the worker has run. */
  const mailTo = async (address: string): Promise<ChannelSendRequest> => {
    await t.app.get(CodeMailSenderWorker).runOnce();
    const mail = fakeProviders(t.app).email.sent.find((m) => m.address === address);
    if (!mail) throw new Error(`no email to ${address}`);
    return mail;
  };

  it('SPK-IAM-004: the administrator invites by email; the colleague signs in for the first time, accepts, and gets exactly the invited areas; they add a family and hand over the claim; the parent claims it on the phone and sees the child', async () => {
    // The first administrator, already linked to their sign-in.
    const administrator = await createStaffMemberFixture(t, { roles: ['system_administrator'] });
    const { subject } = await t.db
      .selectFrom('accounts')
      .select('subject')
      .where('id', '=', administrator.accountId)
      .executeTakeFirstOrThrow();
    const admin = await signIn(STAFF_SITE, { subject, claims: {} });

    // 1. The invitation: shown once to hand over, and emailed with a link of its own.
    const deskEmail = `casey.${newId()}@example.test`;
    const invited = await post<{ id: string; token: string; emailDelivery: string }>(
      '/v1/staff-invitations',
      admin,
      { email: deskEmail, roles: ['front_desk'] },
    );
    expect(invited.token).toBeTruthy();
    expect(invited.emailDelivery).toBe('queued');
    const link =
      /https:\/\/staff\.example\.test\/accept-invitation#id=([0-9a-f-]+)&token=(\S+)/.exec(
        (await mailTo(deskEmail)).body,
      );
    expect(link?.[1]).toBe(invited.id);

    // 2. The colleague's first sign-in on the staff site: no account, no record, no access yet.
    const colleague = verified(deskEmail);
    const desk = await signIn(STAFF_SITE, colleague);
    expect(await get('/v1/me', desk)).toMatchObject({
      principal: { personId: null, staffRoles: [] },
    });
    await post('/v1/me/person', desk, {
      givenName: 'Casey',
      familyName: 'Counter',
      dateOfBirth: '1994-06-01',
    });
    expect(await get('/v1/me', desk)).toMatchObject({ principal: { kind: 'customer' } });
    await post(`/v1/staff-invitations/${invited.id}/accept`, desk, { token: link?.[2] });
    expect(await get('/v1/me', desk)).toMatchObject({
      principal: { kind: 'staff', staffRoles: ['front_desk'] },
      person: { givenName: 'Casey' },
    });
    // The dashboard lists only what the front desk may use, and those reads answer.
    const permissions = await get<{ areas: { id: string; visible: boolean }[] }>(
      '/v1/me/permissions',
      desk,
    );
    const areas = permissions.areas.filter((a) => a.visible).map((a) => a.id);
    expect(areas).toEqual(expect.arrayContaining(['today', 'people', 'registrations', 'arrival']));
    expect(areas).not.toContain('admin');
    for (const path of [`/v1/today?facilityId=${t.facilityId}`, '/v1/people?query=casey']) {
      await get(path, desk);
    }
    expect((await t.http.get('/v1/staff-memberships').set(desk)).status).toBe(403);
    expect((await t.http.get('/v1/staff-access-summary').set(desk)).status).toBe(403);
    // The invitation is spent, for both codes.
    for (const token of [invited.token, link?.[2]]) {
      const again = await t.http
        .post(`/v1/staff-invitations/${invited.id}/accept`)
        .set(desk)
        .set('Idempotency-Key', key())
        .send({ token });
      expect(again.status).not.toBe(200);
    }

    // 3. A parent and child at the desk: look first, add both, link them.
    const parentEmail = `dana.${newId()}@example.test`;
    const none = await get<{ items: unknown[] }>(
      `/v1/people?query=${encodeURIComponent(parentEmail)}`,
      desk,
    );
    expect(none.items).toEqual([]);
    const parent = await post<{ id: string; revision: number }>('/v1/people', desk, {
      kind: 'adult',
      givenName: 'Dana',
      familyName: 'Whitfield',
      contactPoints: [
        { kind: 'phone', value: '+17025550100', isPrimary: true },
        { kind: 'email', value: parentEmail, isPrimary: true },
      ],
    });
    const child = await post<{ id: string }>('/v1/people', desk, {
      kind: 'child',
      givenName: 'Riley',
      familyName: 'Whitfield',
      dateOfBirth: '2017-04-02',
    });
    await post('/v1/relationships', desk, {
      actorPersonId: parent.id,
      subjectPersonId: child.id,
      kind: 'guardian',
      permissions: ['view', 'register', 'pay', 'receive_messages', 'complete_forms', 'collect'],
    });

    // 4. The phone number was wrong, and the email is confirmed in person.
    await post(`/v1/people/${parent.id}/contact-points`, desk, {
      kind: 'phone',
      value: '+17025550123',
      isPrimary: true,
    });
    await post(`/v1/people/${parent.id}/contact-points`, desk, {
      kind: 'email',
      value: parentEmail,
      isPrimary: true,
      verified: true,
      reason: 'Confirmed with the customer in person',
    });
    const found = await get<{ items: { id: string }[] }>(
      `/v1/people?query=${encodeURIComponent('+17025550123')}`,
      desk,
    );
    expect(found.items.map((p) => p.id)).toEqual([parent.id]);

    // 5. The claim code: shown once, and emailed to the confirmed address on request.
    const claim = await post<{ token: string; emailDelivery: string }>(
      `/v1/people/${parent.id}/claims`,
      desk,
      { kind: 'self', emailCode: true },
    );
    expect(claim.emailDelivery).toBe('queued');
    expect((await mailTo(parentEmail)).body).not.toContain('Riley');

    // 6. On the phone: the parent signs in for the first time, types the code and sees the child.
    const phone = await signIn(PHONE_APP, verified(parentEmail));
    expect(await get('/v1/me', phone)).toMatchObject({
      principal: { personId: null },
      person: null,
    });
    await post('/v1/claims/accept', phone, { token: claim.token });
    const me = await get<{
      person: { id: string; givenName: string };
      authorities: { subjectPersonId: string; permissions: string[] }[];
    }>('/v1/me', phone);
    expect(me.person).toMatchObject({ id: parent.id, givenName: 'Dana' });
    expect(me.authorities).toEqual([
      expect.objectContaining({
        subjectPersonId: child.id,
        permissions: expect.arrayContaining(['view', 'register', 'collect']),
      }),
    ]);
    expect(await get(`/v1/people/${child.id}`, phone)).toMatchObject({
      givenName: 'Riley',
      dateOfBirth: '2017-04-02',
    });
    // The code works once, and the parent has no staff access.
    const someoneElse = await signIn(PHONE_APP, verified(`other.${newId()}@example.test`));
    const twice = await t.http
      .post('/v1/claims/accept')
      .set(someoneElse)
      .set('Idempotency-Key', key())
      .send({ token: claim.token });
    expect(twice.status).toBe(409);
    expect((await t.http.get('/v1/people?query=dana').set(phone)).status).toBe(403);
  });
});
