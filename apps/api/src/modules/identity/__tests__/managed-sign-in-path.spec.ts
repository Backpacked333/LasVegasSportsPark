/**
 * The whole sign-in path with `AUTH_MODE=oidc` (§4.13, §4.14, §5.2; SPK-IAM-001, SPK-IAM-002;
 * DEC-018 leaves the provider open): a stand-in OpenID provider on this machine, the sign-in code
 * both apps ship (`packages/api-client/src/oidc.ts`), and this API verifying the resulting tokens
 * against the provider's published keys. Nothing between them is replaced by a double.
 */
import { newId } from '@sportspark/contracts';
import { SignJWT, generateKeyPair, type CryptoKey } from 'jose';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { IDENTITY_PROVIDER, loadConfig } from '../../../kernel';
import { OidcJwksIdentityProvider } from '../../../kernel/auth/oidc-jwks.identity-provider';
import {
  createTestApp,
  OIDC_CONFIG_ENV,
  TEST_CONFIG_ENV,
  type TestApp,
} from '../../../testing/test-app';
import { IdentityModule } from '../identity.module';
import {
  createContactPointFixture,
  createPersonFixture,
  createStaffMemberFixture,
} from '../testing/identity-fixtures';
import {
  StandInProvider,
  loadOidcClient,
  oidcPlatform as platform,
  signInThrough,
  type OidcClient,
  type OidcTokens,
  type StandInPerson,
} from '../testing/stand-in-provider';

const key = () => `k-${newId()}`;
const CLIENT_ID = 'customer-app';
const REDIRECT_URI = 'sportspark://sign-in';
const AUDIENCE = 'sportspark-api';

describe('managed sign-in from the apps to the API, AUTH_MODE=oidc (SPK-IAM-001, SPK-IAM-002, §4.13, §4.14)', () => {
  const provider = new StandInProvider({ clientIds: [CLIENT_ID], audience: AUDIENCE });
  let t: TestApp;
  let client: OidcClient;
  let slug: string;

  beforeAll(async () => {
    await provider.start();
    client = await loadOidcClient();
    const env = {
      ...OIDC_CONFIG_ENV,
      AUTH_ISSUER: provider.issuer,
      AUTH_JWKS_URL: `${provider.issuer}/jwks.json`,
      AUTH_AUDIENCE: AUDIENCE,
    };
    t = await createTestApp({
      imports: [IdentityModule],
      principalResolver: 'module',
      env,
      configure: (builder) =>
        builder
          .overrideProvider(IDENTITY_PROVIDER)
          .useValue(new OidcJwksIdentityProvider(loadConfig({ ...TEST_CONFIG_ENV, ...env }))),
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
    await provider.stop();
  });

  const config = () => ({
    issuer: provider.issuer,
    clientId: CLIENT_ID,
    redirectUri: REDIRECT_URI,
  });

  /** What the app does when the person presses "Continue to sign-in". */
  async function signIn(person: StandInPerson): Promise<OidcTokens> {
    return signInThrough(provider, config(), person);
  }

  const bearer = (tokens: OidcTokens) => ({ Authorization: `Bearer ${tokens.bearerToken}` });
  const register = (tokens: OidcTokens) =>
    t.http.post('/v1/accounts/register').set(bearer(tokens)).send({ organizationSlug: slug });

  it('someone new signs in, is registered, makes an adult record with the verified email, and stays signed in through a renewal', async () => {
    const email = `nora.${newId()}@example.test`;
    const subject = `new-${newId()}`;
    const tokens = await signIn({ subject, claims: { email, email_verified: true } });
    expect(tokens.refreshToken).not.toBeNull();

    // Verified, but nobody here yet.
    const unknown = await t.http.get('/v1/me').set(bearer(tokens));
    expect(unknown.status).toBe(401);
    expect(unknown.body.code).toBe('AUTHENTICATION_REQUIRED');

    // The first sign-in registers the login account, which gives no person and no access.
    const account = await register(tokens);
    expect(account.status).toBe(200);
    expect(account.body).toMatchObject({ issuer: provider.issuer, subject, personId: null });
    const unlinked = await t.http.get('/v1/me').set(bearer(tokens));
    expect(unlinked.status).toBe(200);
    expect(unlinked.body).toMatchObject({
      principal: { kind: 'customer', accountId: account.body.id, personId: null, staffRoles: [] },
      person: null,
      authorities: [],
    });

    // Their own record; the contact point is the one the provider verified.
    const created = await t.http
      .post('/v1/me/person')
      .set(bearer(tokens))
      .set('Idempotency-Key', key())
      .send({ givenName: 'Nora', familyName: 'Newcomer', dateOfBirth: '1990-02-03' });
    expect(created.status).toBe(201);
    expect(created.body).toMatchObject({ kind: 'adult', givenName: 'Nora' });
    expect(created.body.contactPoints).toMatchObject([{ kind: 'email', value: email }]);
    expect(created.body.contactPoints[0].verifiedAt).not.toBeNull();

    // The renewed token is the same person; the spent refresh token is not accepted again.
    const endpoints = await client.discoverOidc(config(), platform);
    const renewed = await client.refreshTokens(
      config(),
      endpoints,
      platform,
      tokens.refreshToken as string,
    );
    expect(renewed.bearerToken).not.toBe(tokens.bearerToken);
    const linked = await t.http.get('/v1/me').set(bearer(renewed));
    expect(linked.body).toMatchObject({
      principal: { accountId: account.body.id, personId: created.body.id },
      person: { id: created.body.id },
    });
    await expect(
      client.refreshTokens(config(), endpoints, platform, tokens.refreshToken as string),
    ).rejects.toMatchObject({ code: 'session_ended' });

    // Signing in again finds the same account and record.
    const again = await signIn({ subject, claims: { email, email_verified: true } });
    expect((await register(again)).body).toMatchObject({
      id: account.body.id,
      personId: created.body.id,
    });
  });

  it('SPK-IAM-002: someone the front desk already knows is not made twice: they claim the record with the code', async () => {
    const email = `dana.${newId()}@example.test`;
    const record = await createPersonFixture(t, {
      kind: 'adult',
      givenName: 'Dana',
      familyName: 'Desk',
    });
    await createContactPointFixture(t, {
      personId: record,
      kind: 'email',
      value: email,
      verified: true,
    });
    const tokens = await signIn({
      subject: `known-${newId()}`,
      claims: { email, email_verified: true },
    });
    await register(tokens);
    const refused = await t.http
      .post('/v1/me/person')
      .set(bearer(tokens))
      .set('Idempotency-Key', key())
      .send({ givenName: 'Dana', familyName: 'Desk', dateOfBirth: '1985-04-12' });
    expect(refused.status).toBe(409);
    expect(refused.body.details).toEqual({ kind: 'email', resolution: 'claim_existing_record' });

    // Staff sign in through the same provider; their role comes from the membership here.
    const staff = await createStaffMemberFixture(t, { roles: ['front_desk'] });
    const staffAccount = await t.db
      .selectFrom('accounts')
      .select('subject')
      .where('id', '=', staff.accountId)
      .executeTakeFirstOrThrow();
    const desk = await signIn({ subject: staffAccount.subject, claims: {} });
    const staffMe = await t.http.get('/v1/me').set(bearer(desk));
    expect(staffMe.body.principal).toMatchObject({ kind: 'staff', staffRoles: ['front_desk'] });
    const issued = await t.http
      .post(`/v1/people/${record}/claims`)
      .set(bearer(desk))
      .set('Idempotency-Key', key())
      .send({ kind: 'self' });
    expect(issued.status).toBe(201);

    const claimed = await t.http
      .post('/v1/claims/accept')
      .set(bearer(tokens))
      .set('Idempotency-Key', key())
      .send({ token: issued.body.token });
    expect(claimed.status).toBe(200);
    const me = await t.http.get('/v1/me').set(bearer(tokens));
    expect(me.body.person).toMatchObject({ id: record });
  });

  it('§4.14: a role or an organization named in the token gives nothing; only the membership here does', async () => {
    const tokens = await signIn({
      subject: `hopeful-${newId()}`,
      claims: {
        role: 'system_administrator',
        staffRoles: ['system_administrator'],
        organization_id: newId(),
        email: 'hopeful@example.test',
        email_verified: 'true',
      },
    });
    await register(tokens);
    const me = await t.http.get('/v1/me').set(bearer(tokens));
    expect(me.body.principal).toMatchObject({
      kind: 'customer',
      organizationId: t.organizationId,
      staffRoles: [],
    });
  });

  it('§4.14: the ID token, a token another key signed, and a stolen code are refused', async () => {
    const subject = `target-${newId()}`;
    const otherKey = await generateKeyPair('RS256');
    const now = Math.floor(Date.now() / 1000);
    const forge = (signer: CryptoKey, audience: string) =>
      new SignJWT({})
        .setProtectedHeader({ alg: 'RS256', kid: 'key-1' })
        .setIssuer(provider.issuer)
        .setAudience(audience)
        .setSubject(subject)
        .setIssuedAt(now)
        .setExpirationTime(now + 600)
        .sign(signer);
    const forged = await t.http
      .post('/v1/accounts/register')
      .set({ Authorization: `Bearer ${await forge(otherKey.privateKey, AUDIENCE)}` })
      .send({ organizationSlug: slug });
    expect(forged.status).toBe(401);

    // The ID token is for the app, not for this API (its audience is the client).
    const idConfig = { ...config(), bearer: 'id_token' };
    provider.person = { subject, claims: {} };
    const endpoints = await client.discoverOidc(idConfig, platform);
    const own = await client.beginAuthorization(idConfig, endpoints, platform);
    const idTokens = await client.completeAuthorization(
      idConfig,
      endpoints,
      platform,
      own.pending,
      provider.signInPage(own.url),
    );
    expect((await register(idTokens)).status).toBe(401);

    // A code read from the address bar is worth nothing without the verifier the app kept.
    const victim = await client.beginAuthorization(config(), endpoints, platform);
    const stolen = new URL(provider.signInPage(victim.url));
    const thief = await client.beginAuthorization(config(), endpoints, platform);
    stolen.searchParams.set('state', new URL(thief.url).searchParams.get('state') ?? '');
    await expect(
      client.completeAuthorization(config(), endpoints, platform, thief.pending, stolen.toString()),
    ).rejects.toMatchObject({ code: 'sign_in_refused' });
    const accounts = await t.db
      .selectFrom('accounts')
      .select('id')
      .where('subject', '=', subject)
      .execute();
    expect(accounts).toEqual([]);
  });
});
