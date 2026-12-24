import { describe, expect, it } from 'vitest';
import { checkProvider } from '../../../../../scripts/check-sign-in-provider.mjs';

/**
 * The check of the sign-in service's settings (§4.14; DEC-018, pending). The stand-in answers as the
 * real service was measured to; `apps/staff/e2e/sign-in/run.mjs` runs the same check against it.
 */
const ISSUER = 'https://identity.example.test/auth/v1';
const PAGE = 'https://park.example.test/sign-in/provider';

const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');

function service(
  change: {
    settings?: object;
    discovery?: object;
    keys?: object[];
    location?: string | null;
    head?: object;
    claims?: object;
    factors?: number;
    tables?: number;
    down?: string;
  } = {},
) {
  const calls: Array<{ method: string; path: string; key: string | undefined }> = [];
  const answer = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
    new Response(status === 204 ? null : JSON.stringify(body), { status, headers });
  const fetchImpl = (async (address: string, init: RequestInit = {}) => {
    const url = new URL(address);
    const method = init.method ?? 'GET';
    const sent = init.headers as Record<string, string>;
    calls.push({ method, path: url.pathname, key: sent['apikey'] });
    if (change.down === url.pathname) throw new TypeError('fetch failed');
    if (sent['apikey'] !== 'public-key') return answer({ message: 'No API key' }, 401);
    switch (url.pathname.replace('/auth/v1', '')) {
      case '/settings':
        return answer({
          external: { email: true, phone: false, anonymous_users: false },
          disable_signup: false,
          mailer_autoconfirm: false,
          phone_autoconfirm: false,
          ...change.settings,
        });
      case '/.well-known/openid-configuration':
        return answer({
          issuer: ISSUER,
          authorization_endpoint: `${ISSUER}/oauth/authorize`,
          jwks_uri: `${ISSUER}/.well-known/jwks.json`,
          ...change.discovery,
        });
      case '/.well-known/jwks.json':
        return answer({ keys: change.keys ?? [{ kty: 'EC', alg: 'ES256', kid: 'now' }] });
      case '/oauth/authorize': {
        const location =
          change.location === undefined ? `${PAGE}?authorization_id=one` : change.location;
        return location ? answer({}, 302, { location }) : answer({}, 400);
      }
      case '/token': {
        const head = encode({ alg: 'ES256', kid: 'now', ...change.head });
        const claims = {
          iss: ISSUER,
          aud: 'authenticated',
          aal: 'aal1',
          email_verified: true,
          ...change.claims,
        };
        return answer({ access_token: `${head}.${encode(claims)}.signature` });
      }
      case '/factors':
        return change.factors
          ? answer({ error_code: 'mfa_totp_enroll_not_enabled' }, change.factors)
          : answer({ id: 'factor' });
      case '/factors/factor':
      case '/logout':
        return answer(null, 204);
      default:
        return answer([], change.tables ?? 404);
    }
  }) as typeof fetch;
  return { calls, fetchImpl };
}

const given = {
  issuer: ISSUER,
  jwks: `${ISSUER}/.well-known/jwks.json`,
  audience: 'authenticated',
  key: 'public-key',
  page: PAGE,
  appClient: 'app-client',
  email: 'check@example.test',
  password: 'four words make one',
};
const check = (
  change?: Parameters<typeof service>[0],
  other: Partial<Parameters<typeof checkProvider>[0]> = {},
) => checkProvider({ ...given, ...other }, service(change).fetchImpl);

describe('§4.14 the check of the sign-in service', () => {
  it('finds nothing wrong with a service that is set up right, and leaves nothing behind', async () => {
    const right = service();
    expect(await checkProvider(given, right.fetchImpl)).toEqual({ wrong: [], open: [] });
    expect(right.calls).toContainEqual(
      expect.objectContaining({ method: 'DELETE', path: '/auth/v1/factors/factor' }),
    );
    expect(right.calls.at(-1)).toMatchObject({ method: 'POST', path: '/auth/v1/logout' });
  });

  const mistakes: Array<[string, Parameters<typeof service>[0], RegExp]> = [
    ['SPK-IAM-002: confirmation off', { settings: { mailer_autoconfirm: true } }, /anyone could/],
    ['no new accounts', { settings: { disable_signup: true } }, /no parent could register/],
    ['no email sign-in', { settings: { external: { email: false } } }, /password is turned off/],
    [
      'phones not confirmed',
      { settings: { external: { email: true, phone: true }, phone_autoconfirm: true } },
      /phone confirmation is off/,
    ],
    [
      'nameless sign-ins',
      { settings: { external: { email: true, anonymous_users: true } } },
      /without saying who they are/,
    ],
    [
      'open client registration',
      { discovery: { registration_endpoint: `${ISSUER}/oauth/clients/register` } },
      /anyone can register an app/,
    ],
    [
      'another issuer',
      { discovery: { issuer: 'https://project.example.test/auth/v1' } },
      /signs as "https:\/\/project.example.test\/auth\/v1"/,
    ],
    [
      'other keys',
      { discovery: { jwks_uri: 'https://elsewhere.example.test/keys' } },
      /AUTH_JWKS_URL/,
    ],
    ['no authorization path', { discovery: { authorization_endpoint: '' } }, /authorization addr/],
    ['no OAuth server', { location: null }, /does not take the app's sign-in \(400\)/],
    [
      'a refused app',
      { location: `${PAGE}?error=invalid_request&error_description=no+such+client` },
      /refuses the app's sign-in \(no such client\)/,
    ],
    [
      'another page',
      { location: 'http://localhost:3000/oauth/consent?authorization_id=one' },
      /sends the app's sign-in to http:\/\/localhost:3000\/oauth\/consent/,
    ],
    ['a token for another', { claims: { aud: 'someone' } }, /AUTH_AUDIENCE says "authenticated"/],
    ['no hook', { claims: { email_verified: undefined } }, /access token hook is not on/],
    ['nothing about the second step', { claims: { aal: undefined } }, /no second step/],
    ['no authenticator', { factors: 422 }, /nobody can set up an authenticator app/],
    ['tables open to the public key', { tables: 200 }, /Data API answers for our tables/],
    ['a service that is down', { down: '/auth/v1/settings' }, /settings does not answer/],
  ];
  it.each(mistakes)('says what is wrong: %s', async (_name, change, says) => {
    const { wrong } = await check(change);
    expect(wrong).toHaveLength(1);
    expect(wrong[0]).toMatch(says);
  });

  it('§4.14, DEC-091: says when AUTH_SECOND_STEP_CLAIMS takes a password alone for the second step', async () => {
    const amr = [{ method: 'password', timestamp: 1798079201 }];
    const with_ = async (secondStep: string) =>
      (await check({ claims: { amr } }, { secondStep })).wrong;
    expect(await with_('aal=aal2,amr=mfa')).toEqual([]);
    for (const claim of ['aal=aal1', 'amr=password', 'aud=authenticated']) {
      const wrong = await with_(`aal=aal2,${claim}`);
      expect(wrong).toHaveLength(1);
      expect(wrong[0]).toContain(`"${claim}"`);
    }
  });

  it('refuses a key both sides share, in the list and in the token', async () => {
    const { wrong } = await check({ keys: [], head: { alg: 'HS256', kid: 'old' } });
    expect(wrong.join()).toMatch(/publishes no signing key.*signed with HS256/);
    expect((await check({ keys: [{ kty: 'oct', k: 'x' }] })).wrong.join()).toMatch(/secret key/);
  });

  it('says what it did not look at, and names the key it was refused with without showing it', async () => {
    const { open } = await check(undefined, {
      email: undefined,
      password: undefined,
      page: undefined,
    });
    expect(open).toHaveLength(2);
    const refused = (await check(undefined, { key: 'sb_wrong' })).wrong.join();
    expect(refused).toMatch(/refuses the public key/);
    expect(refused).not.toContain('sb_wrong');
  });
});
