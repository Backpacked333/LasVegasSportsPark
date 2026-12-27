#!/usr/bin/env node
/**
 * Reads what the sign-in service says about itself and says in words what is wrong for this
 * application (spec §4.14, SPK-IAM-001; DEC-018, pending; docs/deploy/production.md section 3d). Run
 * it after setting the service up, after every change in its console and before launch. It changes
 * nothing and needs no secret.
 *
 *   node scripts/check-sign-in-provider.mjs \
 *     --issuer https://<project>/auth/v1        AUTH_ISSUER of the API, character for character
 *     --jwks <address>                          AUTH_JWKS_URL of the API
 *     --audience authenticated                  AUTH_AUDIENCE of the API
 *     --key <public key>                        VITE_AUTH_PUBLIC_KEY of the staff site
 *     --page https://<site>/sign-in/provider    the page people sign in on
 *     --app-client <id>                         VITE_AUTH_APP_CLIENT_IDS (one of them)
 *     --second-step aal=aal2,amr=mfa            AUTH_SECOND_STEP_CLAIMS of the API
 *
 * What is left out is read from the variables named beside it (AUTH_ISSUER, AUTH_JWKS_URL,
 * AUTH_AUDIENCE, AUTH_SECOND_STEP_CLAIMS, VITE_AUTH_PUBLIC_KEY; the page from SITE_ADDRESS). With CHECK_EMAIL and
 * CHECK_PASSWORD of a test account made for this (a customer with no authenticator, never a real
 * person), it also signs in once and reads the token the API would get; only there do the hook and
 * the authenticator setting show.
 *
 * It ends with 1 when something is wrong, 2 when it was called wrongly.
 */
import { createHash, randomBytes } from 'node:crypto';
import { pathToFileURL, URLSearchParams } from 'node:url';

const APP_RETURN_ADDRESS = 'sportspark://sign-in';
/** The algorithms the API takes (AUTH_ALLOWED_ALGS); a key everyone shares is never one of them. */
const SIGNING = ['RS256', 'ES256', 'EdDSA'];

/**
 * @param {{ issuer: string, jwks?: string, audience?: string, key?: string, page?: string,
 *   appClient?: string, secondStep?: string, email?: string, password?: string }} given
 * @returns {Promise<{ wrong: string[], open: string[] }>} what is wrong, and what was not looked at
 */
export async function checkProvider(given, fetchImpl = globalThis.fetch) {
  const wrong = [];
  const open = [];
  const issuer = given.issuer;
  const base = issuer.replace(/\/+$/, '');
  const call = async (address, init = {}) => {
    const response = await fetchImpl(address, {
      redirect: 'manual',
      signal: AbortSignal.timeout(20_000),
      ...init,
      headers: {
        ...(given.key ? { apikey: given.key } : {}),
        ...(init.body ? { 'content-type': 'application/json' } : {}),
        ...init.headers,
      },
    });
    const text = await response.text();
    let body = null;
    try {
      body = JSON.parse(text);
    } catch {
      // Not JSON: said by whoever needs it.
    }
    return { response, body };
  };
  const reached = async (address, init) => {
    try {
      return await call(address, init);
    } catch (error) {
      wrong.push(
        `${address.split('?')[0]} does not answer: ${error.cause?.message ?? error.message}`,
      );
      return null;
    }
  };

  if (!issuer.startsWith('https://')) wrong.push('the issuer must be an https address');

  // --- What it says about signing in ---------------------------------------------------------------
  const settings = await reached(`${base}/settings`);
  if (settings && settings.response.status === 401) {
    wrong.push('the service refuses the public key (VITE_AUTH_PUBLIC_KEY)');
  } else if (settings && (!settings.response.ok || !settings.body?.external)) {
    wrong.push(
      `${base}/settings answers ${settings.response.status} and not its settings: is this the issuer?`,
    );
  } else if (settings) {
    const { body } = settings;
    if (body.external.email !== true) {
      wrong.push('signing in with an email address and a password is turned off');
    }
    if (body.mailer_autoconfirm !== false) {
      wrong.push(
        'email confirmation is off: anyone could take the records of a person by typing their address. Turn "Confirm email" on',
      );
    }
    if (body.external.phone === true && body.phone_autoconfirm !== false) {
      wrong.push('phone confirmation is off: turn it on, or turn sign-in by phone off');
    }
    if (body.disable_signup !== false) {
      wrong.push('new accounts are turned off: no parent could register');
    }
    if (body.external.anonymous_users === true) {
      wrong.push('people can sign in without saying who they are: turn anonymous sign-ins off');
    }
  }

  // --- Who it says it is, and the keys it signs with ------------------------------------------------
  const discovery = await reached(`${base}/.well-known/openid-configuration`);
  let jwksAddress = given.jwks;
  if (discovery && (!discovery.response.ok || typeof discovery.body?.issuer !== 'string')) {
    wrong.push(
      `the service has no discovery document (${discovery.response.status}): turn its OAuth server on, or the app cannot sign in`,
    );
  } else if (discovery) {
    const { body } = discovery;
    if (body.issuer !== issuer) {
      wrong.push(
        `the service signs as "${body.issuer}" and the setting says "${issuer}": the API would refuse every sign-in. AUTH_ISSUER must be the same, character for character`,
      );
    }
    if (typeof body.authorization_endpoint !== 'string' || body.authorization_endpoint === '') {
      wrong.push('the service names no authorization address: turn its OAuth server on');
    }
    if (body.registration_endpoint) {
      wrong.push(
        'anyone can register an app at the service: turn dynamic client registration off, only our apps belong there',
      );
    }
    if (given.jwks && body.jwks_uri !== given.jwks) {
      wrong.push(
        `the service publishes its keys at ${body.jwks_uri} and the setting says ${given.jwks} (AUTH_JWKS_URL)`,
      );
    }
    jwksAddress ??= body.jwks_uri;
  }
  let keyIds = [];
  const keys = await reached(jwksAddress ?? `${base}/.well-known/jwks.json`);
  if (keys) {
    const listed = Array.isArray(keys.body?.keys) ? keys.body.keys : [];
    const usable = listed.filter((key) => ['RSA', 'EC', 'OKP'].includes(key?.kty));
    keyIds = usable.map((key) => key.kid);
    if (usable.length === 0) {
      wrong.push(
        'the service publishes no signing key: it still signs with a secret both sides share, which the API refuses. Make an asymmetric signing key (ES256) and make it the current one',
      );
    }
    if (listed.some((key) => key?.kty === 'oct' || key?.d)) {
      wrong.push('the service publishes a secret key: replace it now');
    }
  }

  // --- The page it sends the app's sign-in to -------------------------------------------------------
  if (!given.page || !given.appClient) {
    open.push("where it sends the app's sign-in (give --page and --app-client)");
  } else {
    const challenge = createHash('sha256').update(randomBytes(32)).digest('base64url');
    const query = new URLSearchParams({
      response_type: 'code',
      client_id: given.appClient,
      redirect_uri: APP_RETURN_ADDRESS,
      scope: 'openid email profile offline_access',
      state: randomBytes(16).toString('hex'),
      nonce: randomBytes(16).toString('hex'),
      code_challenge: challenge,
      code_challenge_method: 'S256',
    });
    const asked = await reached(`${base}/oauth/authorize?${query}`);
    if (asked) {
      const target = asked.response.headers.get('location');
      const sent = target ? new URL(target, base) : null;
      const page = new URL(given.page);
      if (!sent) {
        wrong.push(
          `the service does not take the app's sign-in (${asked.response.status}): is the OAuth server on, the client id right, and "${APP_RETURN_ADDRESS}" its return address?`,
        );
      } else if (!sent.searchParams.get('authorization_id')) {
        wrong.push(
          `the service refuses the app's sign-in (${sent.searchParams.get('error_description') ?? sent.searchParams.get('error') ?? 'it does not say why'})`,
        );
      } else if (sent.origin !== page.origin || sent.pathname !== page.pathname) {
        wrong.push(
          `the service sends the app's sign-in to ${sent.origin}${sent.pathname}, and the page is ${page.origin}${page.pathname}: correct the site address or the authorization path in its console`,
        );
      }
    }
  }

  // --- What the same project shows of our tables ----------------------------------------------------
  if (/\/auth\/v1$/.test(base) && given.key) {
    const table = `${base.replace(/\/auth\/v1$/, '')}/rest/v1/organizations?select=id&limit=1`;
    try {
      const rows = await call(table, { headers: { authorization: `Bearer ${given.key}` } });
      if (rows.response.status === 200) {
        wrong.push(
          "the project's Data API answers for our tables with the public key: turn it off, and run the migrate command, which takes its rights away",
        );
      }
    } catch {
      // Nothing answers there, which is what is wanted.
    }
  }

  // --- A token as the API would get it --------------------------------------------------------------
  if (!given.email || !given.password) {
    open.push(
      'a token: the hook, the audience and the authenticator (give CHECK_EMAIL and CHECK_PASSWORD)',
    );
    return { wrong, open };
  }
  const signedIn = await reached(`${base}/token?grant_type=password`, {
    method: 'POST',
    body: JSON.stringify({ email: given.email, password: given.password }),
  });
  if (!signedIn) return { wrong, open };
  const token = signedIn.body?.access_token;
  if (typeof token !== 'string') {
    wrong.push(
      `the test account cannot sign in (${signedIn.body?.error_code ?? signedIn.response.status})`,
    );
    return { wrong, open };
  }
  const [head, claims] = token
    .split('.')
    .slice(0, 2)
    .map((part) => JSON.parse(Buffer.from(part, 'base64url').toString('utf8')));
  if (!SIGNING.includes(head.alg) || !keyIds.includes(head.kid)) {
    wrong.push(
      `tokens are signed with ${head.alg} and a key that is not published: make the asymmetric signing key the current one`,
    );
  }
  if (claims.iss !== issuer) {
    wrong.push(`tokens name the issuer "${claims.iss}" and the setting says "${issuer}"`);
  }
  const audiences = [claims.aud].flat();
  if (given.audience && !audiences.includes(given.audience)) {
    wrong.push(
      `tokens are meant for "${audiences.join(', ')}" and AUTH_AUDIENCE says "${given.audience}"`,
    );
  }
  if (claims.email_verified !== true) {
    wrong.push(
      'the token does not say that the address is confirmed: the access token hook is not on (deploy/sign-in/access-token-hook.sql), so nobody could claim their record',
    );
  }
  if (typeof claims.aal !== 'string') {
    wrong.push('the token does not say how the person signed in, so no second step could be seen');
  }
  // The test account signed in with a password alone: whatever its token says proves no second step.
  for (const proof of (given.secondStep ?? '').split(',').map((entry) => entry.trim())) {
    const at = proof.indexOf('=');
    const says = [claims[proof.slice(0, at)]]
      .flat()
      .some((entry) => (entry?.method ?? entry) === proof.slice(at + 1));
    if (at > 0 && says) {
      wrong.push(
        `AUTH_SECOND_STEP_CLAIMS names "${proof}", which a password alone already gives: administrators would work without the second step`,
      );
    }
  }
  const bearer = { authorization: `Bearer ${token}` };
  const factor = await reached(`${base}/factors`, {
    method: 'POST',
    headers: bearer,
    body: JSON.stringify({ factor_type: 'totp', friendly_name: `check ${Date.now()}` }),
  });
  if (factor && !factor.response.ok) {
    wrong.push(
      `nobody can set up an authenticator app (${factor.body?.error_code ?? factor.response.status}): turn it on, or administrators cannot work`,
    );
  } else if (factor) {
    await reached(`${base}/factors/${factor.body.id}`, { method: 'DELETE', headers: bearer });
  }
  await reached(`${base}/logout?scope=local`, { method: 'POST', headers: bearer });
  return { wrong, open };
}

/** The phone app's client id; the app in a browser stands there with its address behind an "=". */
const phoneApp = (ids) =>
  ids
    ?.split(',')
    .map((id) => id.trim())
    .find((id) => id && !id.includes('='));

function read(argv, env) {
  const value = (flag, ...names) => {
    const at = argv.indexOf(flag);
    if (at >= 0) return argv[at + 1];
    return names.map((name) => env[name]?.trim()).find(Boolean);
  };
  const site = env.SITE_ADDRESS?.trim();
  return {
    issuer: value('--issuer', 'AUTH_ISSUER', 'VITE_AUTH_ISSUER'),
    jwks: value('--jwks', 'AUTH_JWKS_URL'),
    audience: value('--audience', 'AUTH_AUDIENCE'),
    key: value('--key', 'VITE_AUTH_PUBLIC_KEY'),
    page: value('--page') ?? (site ? `https://${site}/sign-in/provider` : undefined),
    secondStep: value('--second-step', 'AUTH_SECOND_STEP_CLAIMS'),
    appClient: value('--app-client') ?? phoneApp(env.VITE_AUTH_APP_CLIENT_IDS),
    email: env.CHECK_EMAIL,
    password: env.CHECK_PASSWORD,
  };
}

async function main() {
  const given = read(process.argv.slice(2), process.env);
  if (!given.issuer) {
    console.error(
      'usage: check-sign-in-provider.mjs --issuer <https address> [--jwks <address>] [--audience <name>] [--key <public key>] [--page <address>] [--app-client <id>] [--second-step <claims>]',
    );
    process.exit(2);
  }
  const { wrong, open } = await checkProvider(given);
  if (open.length > 0) console.log(`Not looked at:\n  ${open.join('\n  ')}`);
  if (wrong.length > 0) {
    console.error(`${given.issuer} is not set up right:\n  ${wrong.join('\n  ')}`);
    process.exit(1);
  }
  console.log(`${given.issuer}: nothing wrong was found.`);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) await main();
