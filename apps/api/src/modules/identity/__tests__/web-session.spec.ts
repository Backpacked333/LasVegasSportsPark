/**
 * A family's session in a browser (SPK-UX-001 as PA-23 proposes, §4.13, §4.14; ADR-010, DEC-134):
 * the page gets a short-lived token, and what renews it stays in a cookie no script can read.
 */
import { newId } from '@sportspark/contracts';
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
import { FakeWebSignInProvider } from '../providers/fake-web-sign-in.provider';
import { WEB_SIGN_IN_PROVIDER } from '../providers/web-sign-in.provider';
import { StandInProvider, loadOidcClient, oidcPlatform } from '../testing/stand-in-provider';
import { WEB_SESSION_COOKIE } from '../web-session-cookie';

const ORIGIN = 'https://play.example.test';
const STAFF_ORIGIN = 'https://staff.example.test';
const CLIENT = 'sportspark-mobile/1.0.0 (web)';
const WEB_ENV = {
  ...OIDC_CONFIG_ENV,
  CUSTOMER_WEB: 'on',
  CUSTOMER_WEB_ORIGIN: ORIGIN,
  AUTH_CUSTOMER_WEB_CLIENT_ID: 'browser-app',
};
const ROUTES = [
  ['post', '/v1/web-session'],
  ['post', '/v1/web-session/renew'],
  ['delete', '/v1/web-session'],
] as const;

const signIn = (code: string, keepSignedIn?: boolean) => ({
  code,
  codeVerifier: 'v'.repeat(43),
  nonce: 'n'.repeat(32),
  ...(keepSignedIn === undefined ? {} : { keepSignedIn }),
});
const byApp = { Origin: ORIGIN, 'X-Sportspark-Client': CLIENT };
type Answer = { headers: Record<string, unknown> };
/** The one session cookie an answer sets, with its attributes; null when it sets none. */
function cookieOf(response: Answer): string | null {
  const set = (response.headers['set-cookie'] as string[] | undefined) ?? [];
  expect(set.length).toBeLessThanOrEqual(1);
  return set[0] ?? null;
}
const pairOf = (response: Answer) => (cookieOf(response) ?? '').split(';')[0] as string;
const isCleared = (response: Answer) =>
  cookieOf(response)?.startsWith(`${WEB_SESSION_COOKIE}=;`) === true &&
  /Expires=Thu, 01 Jan 1970/.test(cookieOf(response) ?? '');

describe('browser session of the customer app (ADR-010, SPK-UX-001, §4.13, §4.14)', () => {
  const expiresAt = new Date('2026-12-27T12:10:00.000Z');
  const service = new FakeWebSignInProvider(expiresAt);
  let t: TestApp;
  beforeAll(async () => {
    t = await createTestApp({
      imports: [IdentityModule],
      env: WEB_ENV,
      configure: (builder) => builder.overrideProvider(WEB_SIGN_IN_PROVIDER).useValue(service),
    });
  });
  afterAll(() => t.close());

  const start = (code: string, keep?: boolean) =>
    t.http.post('/v1/web-session').set(byApp).send(signIn(code, keep));
  const renew = (cookie: string) =>
    t.http.post('/v1/web-session/renew').set(byApp).set('Cookie', cookie);
  const end = (cookie: string) => t.http.delete('/v1/web-session').set(byApp).set('Cookie', cookie);

  it('the page receives the access token; the refresh token is only in a cookie no script can read', async () => {
    const answer = await start('good-first');
    expect(answer.status).toBe(200);
    expect(answer.body).toEqual({
      accessToken: expect.stringMatching(/^access-/),
      expiresAt: expiresAt.toISOString(),
    });
    expect(JSON.stringify(answer.body)).not.toContain('refresh');
    expect(answer.headers['cache-control']).toBe('no-store');
    const cookie = cookieOf(answer) ?? '';
    expect(cookie).toMatch(/^__Secure-sportspark-session=visit\.refresh-/);
    for (const part of ['HttpOnly', 'Secure', 'SameSite=Strict', 'Path=/v1/web-session']) {
      expect(cookie.split('; ')).toContain(part);
    }
    expect(cookie).not.toContain('Domain');
  });

  it('DEC-134: the session ends with the browser unless the person asked to stay signed in, then after 30 days without use', async () => {
    const visit = await start('good-visit');
    expect(cookieOf(visit)).not.toMatch(/Max-Age|Expires/);
    expect(cookieOf(await renew(pairOf(visit)))).not.toMatch(/Max-Age|Expires/);

    const stay = await start('good-stay', true);
    expect(cookieOf(stay)).toContain(`Max-Age=${30 * 86_400}`);
    // Every use starts the 30 days again.
    expect(cookieOf(await renew(pairOf(stay)))).toContain(`Max-Age=${30 * 86_400}`);
  });

  it('a renewal answers a new token and replaces the cookie; the spent one ends the session', async () => {
    const first = await start('good-renew');
    const second = await renew(pairOf(first));
    expect(second.status).toBe(200);
    expect(second.body.accessToken).not.toBe(first.body.accessToken);
    expect(pairOf(second)).not.toBe(pairOf(first));

    const spent = await renew(pairOf(first));
    expect(spent.status).toBe(401);
    expect(spent.body.code).toBe('AUTHENTICATION_REQUIRED');
    expect(isCleared(spent)).toBe(true);
  });

  it('a code signs in once, and a refused code changes nothing about who is signed in', async () => {
    expect((await start('good-once')).status).toBe(200);
    const again = await start('good-once');
    expect(again.status).toBe(401);
    expect(cookieOf(again)).toBeNull();
  });

  it('nobody signed in: a renewal asks the sign-in service nothing', async () => {
    const before = service.calls.length;
    const answer = await t.http.post('/v1/web-session/renew').set(byApp);
    expect(answer.status).toBe(401);
    expect(service.calls).toHaveLength(before);
  });

  it('§4.12: an outage of the sign-in service signs nobody out', async () => {
    const session = await start('good-outage', true);
    service.down = true;
    const during = await renew(pairOf(session));
    const newcomer = await start('good-newcomer');
    service.down = false;
    expect(during.status).toBe(503);
    expect(during.body.code).toBe('INTEGRATION_UNAVAILABLE');
    expect(cookieOf(during)).toBeNull();
    expect(newcomer.status).toBe(503);
    expect((await renew(pairOf(session))).status).toBe(200);
  });

  it('signing out ends the session here and at the service, also when the service cannot be told', async () => {
    const session = await start('good-out');
    const out = await end(pairOf(session));
    expect(out.status).toBe(204);
    expect(isCleared(out)).toBe(true);
    // A copy of the cookie is worth nothing afterwards.
    expect((await renew(pairOf(session))).status).toBe(401);

    const other = await start('good-out-2');
    service.down = true;
    const offline = await end(pairOf(other));
    service.down = false;
    expect(offline.status).toBe(204);
    expect(isCleared(offline)).toBe(true);

    expect((await t.http.delete('/v1/web-session').set(byApp)).status).toBe(204);
  });

  it('without a refresh token the sign-in still works, and an earlier person’s cookie does not stay', async () => {
    service.givesRefreshTokens = false;
    const answer = await start('good-short', true);
    service.givesRefreshTokens = true;
    expect(answer.status).toBe(200);
    expect(isCleared(answer)).toBe(true);
  });

  it('§4.14: only the browser app on its own address is answered, on all three routes', async () => {
    const session = pairOf(await start('good-target'));
    const before = service.calls.length;
    const strangers: Array<[string, Record<string, string>]> = [
      ['no origin', { 'X-Sportspark-Client': CLIENT }],
      ['the staff site, same domain', { ...byApp, Origin: STAFF_ORIGIN }],
      ['another site', { ...byApp, Origin: 'https://elsewhere.example' }],
      ['a hidden page', { ...byApp, Origin: 'null' }],
      ['a longer name', { ...byApp, Origin: `${ORIGIN}.elsewhere.example` }],
      ['another port', { ...byApp, Origin: `${ORIGIN}:8443` }],
      ['not encrypted', { ...byApp, Origin: ORIGIN.replace('https', 'http') }],
      ['no client header, as a form sends', { Origin: ORIGIN }],
      ['the staff client', { ...byApp, 'X-Sportspark-Client': 'sportspark-staff/1.0.0 (web)' }],
      ['the phone app', { ...byApp, 'X-Sportspark-Client': 'sportspark-mobile/1.0.0 (ios)' }],
    ];
    for (const [who, headers] of strangers) {
      for (const [method, path] of ROUTES) {
        const answer = await t.http[method](path)
          .set(headers)
          .set('Cookie', session)
          .send(method === 'post' ? signIn('good-stolen') : undefined);
        expect(answer.status, `${who}: ${method} ${path}`).toBe(403);
        expect(cookieOf(answer), `${who}: ${method} ${path}`).toBeNull();
      }
    }
    expect(service.calls).toHaveLength(before);
    expect((await renew(session)).status).toBe(200);
  });

  it('§4.14: the cookie opens no other route', async () => {
    const session = pairOf(await start('good-elsewhere'));
    const me = await t.http.get('/v1/me').set(byApp).set('Cookie', session);
    expect(me.status).toBe(401);
  });

  it('§4.8: a sign-in without its secret parts, or with parts nobody asked for, is refused', async () => {
    const before = service.calls.length;
    for (const body of [
      {},
      { ...signIn('good-x'), codeVerifier: 'short' },
      { ...signIn('good-x'), nonce: '' },
      { ...signIn('good-x'), code: '' },
      { ...signIn('good-x'), redirectUri: 'https://elsewhere.example/' },
    ]) {
      const answer = await t.http.post('/v1/web-session').set(byApp).send(body);
      expect(answer.status).toBe(400);
    }
    expect(service.calls).toHaveLength(before);
  });
});

describe('browser session, limits and the switch (ADR-010, §4.14)', () => {
  it('off by default: the routes are not there', async () => {
    const t = await createTestApp({ imports: [IdentityModule] });
    try {
      for (const [method, path] of ROUTES) {
        expect((await t.http[method](path).set(byApp)).status, `${method} ${path}`).toBe(404);
      }
    } finally {
      await t.close();
    }
  });

  it('the three routes share one limit per address', async () => {
    const t = await createTestApp({
      imports: [IdentityModule],
      env: { ...WEB_ENV, RATE_LIMITS: 'web_sessions=2/60' },
      configure: (builder) =>
        builder.overrideProvider(WEB_SIGN_IN_PROVIDER).useValue(new FakeWebSignInProvider()),
      clockStart: '2026-12-27T12:00:05.000Z',
    });
    try {
      const statuses: number[] = [];
      for (const [method, path] of ROUTES) {
        statuses.push((await t.http[method](path).set(byApp).send(signIn('good-1'))).status);
      }
      expect(statuses).toEqual([200, 401, 429]);
    } finally {
      await t.close();
    }
  });
});

describe('browser session against a sign-in service (ADR-010, SPK-IAM-001, §4.13; DEC-018)', () => {
  const provider = new StandInProvider({
    clientIds: ['browser-app', 'staff-site'],
    audience: 'sportspark-api',
  });
  let t: TestApp;
  beforeAll(async () => {
    await provider.start();
    const env = {
      ...WEB_ENV,
      AUTH_ISSUER: provider.issuer,
      AUTH_JWKS_URL: `${provider.issuer}/jwks.json`,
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
  });
  afterAll(async () => {
    await t.close();
    await provider.stop();
  });

  /** What the page does: leaves for the service, comes back, and hands the code to the API. */
  async function backFromTheService(clientId = 'browser-app') {
    const client = await loadOidcClient();
    const config = { issuer: provider.issuer, clientId, redirectUri: `${ORIGIN}/sign-in` };
    const endpoints = await client.discoverOidc(config, oidcPlatform);
    const { url, pending } = await client.beginAuthorization(config, endpoints, oidcPlatform);
    provider.person = {
      subject: `web-${newId()}`,
      claims: { email: 'w@example.test', email_verified: true },
    };
    const code = new URL(provider.signInPage(url)).searchParams.get('code') ?? '';
    const { codeVerifier, nonce } = pending as { codeVerifier: string; nonce: string };
    return { code, codeVerifier, nonce };
  }
  const send = (body: object) => t.http.post('/v1/web-session').set(byApp).send(body);

  it('a parent signs in, is registered, renews after a reload, and signs out everywhere', async () => {
    const signedIn = await send(await backFromTheService());
    expect(signedIn.status).toBe(200);
    const slug = await t.db
      .selectFrom('organizations')
      .select('slug')
      .where('id', '=', t.organizationId)
      .executeTakeFirstOrThrow();
    const registered = await t.http
      .post('/v1/accounts/register')
      .set('Authorization', `Bearer ${signedIn.body.accessToken}`)
      .send({ organizationSlug: slug.slug });
    expect(registered.status).toBe(200);

    const renewed = await t.http
      .post('/v1/web-session/renew')
      .set(byApp)
      .set('Cookie', pairOf(signedIn));
    expect(renewed.status).toBe(200);
    const me = await t.http
      .get('/v1/me')
      .set('Authorization', `Bearer ${renewed.body.accessToken}`);
    expect(me.body.principal).toMatchObject({ kind: 'customer', accountId: registered.body.id });

    await t.http.delete('/v1/web-session').set(byApp).set('Cookie', pairOf(renewed)).expect(204);
    await t.http
      .post('/v1/web-session/renew')
      .set(byApp)
      .set('Cookie', pairOf(renewed))
      .expect(401);
  });

  it('§4.14: a stolen code, a spent code, and a sign-in at the staff site are refused', async () => {
    const victim = await backFromTheService();
    const thief = await backFromTheService();
    expect((await send({ ...thief, code: victim.code })).status).toBe(401);

    const own = await backFromTheService();
    expect((await send({ ...own, nonce: 'x'.repeat(32) })).status).toBe(401);

    const once = await backFromTheService();
    expect((await send(once)).status).toBe(200);
    expect((await send(once)).status).toBe(401);

    expect((await send(await backFromTheService('staff-site'))).status).toBe(401);
  });
});
