// Release checks for the staff site, run after `vite build` (§5.2, §4.13, §4.14).
//
// The settings: a browser reads them from the bundle, so a missing one cannot be corrected after
// the build and shows up as a site nobody can sign in to. A release says where the API is
// (VITE_API_BASE_URL, or VITE_API_SAME_ORIGIN=true when the site's own address serves /v1) and
// where people sign in: VITE_AUTH_ISSUER, and with it whose page they do it on (VITE_SIGN_IN_PAGE).
// `provider` (also when nothing is said): the identity provider's page; it needs the site's client
// id, VITE_AUTH_CLIENT_ID. `own`: this site's page, for a provider that has none; it needs the
// provider's public key (VITE_AUTH_PUBLIC_KEY) and the client ids of our apps that the page approves
// (VITE_AUTH_APP_CLIENT_IDS), and its page names the only places it may send a password to. Either
// way it says which organization a first sign-in belongs to (VITE_ORGANIZATION_SLUG): without it only
// an account that exists already gets in.
//
// The bundle: the development sign-in, the development card methods of the point of sale (fake
// provider tokens, DEC-019 pending) and the demo mode (src/demo: demo role picker and tours,
// `vite build --mode demo` only) must not ship, and no source map may be in the served folder.
//
// VITE_STAGING=true builds a protected staging site with the passcode sign-in and the test card
// methods; everything else is checked as for a release.
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { connectPolicy, pagePolicies } from './connect-policy.mjs';

const STAGING_ONLY = ['Development sign-in', '/dev/tokens', 'pm_fake_'];
const NEVER = ['Demo mode', 'sportspark.demo'];

function httpsUrl(value) {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && !url.search && !url.hash ? url : null;
  } catch {
    return null;
  }
}

/** A key that gives rights: a browser would show it to everyone. */
function isSecretKey(key) {
  if (/^sb_secret_/.test(key)) return true;
  const [, payload] = key.split('.');
  if (!payload) return false;
  try {
    return JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')).role !== 'anon';
  } catch {
    return false;
  }
}

/** What is missing or wrong in the settings a release is built with; empty when complete. */
export function settingsProblems(env) {
  const value = (name) => env[name]?.trim() ?? '';
  const problems = [];
  const api = value('VITE_API_BASE_URL');
  const sameOrigin = value('VITE_API_SAME_ORIGIN') === 'true';
  if (api && sameOrigin) {
    problems.push('set either VITE_API_BASE_URL or VITE_API_SAME_ORIGIN=true, not both');
  } else if (!api && !sameOrigin) {
    problems.push(
      "VITE_API_BASE_URL is not set: give the API's address (https://<api>/v1), or set VITE_API_SAME_ORIGIN=true when the site's own address serves /v1",
    );
  } else if (api && !httpsUrl(api)?.pathname.endsWith('/v1')) {
    problems.push('VITE_API_BASE_URL must be an https address that ends in /v1');
  }
  const issuer = value('VITE_AUTH_ISSUER');
  const clientId = value('VITE_AUTH_CLIENT_ID');
  const page = value('VITE_SIGN_IN_PAGE') || 'provider';
  const own = page === 'own';
  if (!own && page !== 'provider') {
    problems.push(
      'VITE_SIGN_IN_PAGE must be "provider" (the identity provider shows its own sign-in page) or "own" (this site shows it)',
    );
  }
  if (!own) {
    for (const name of ['VITE_AUTH_PUBLIC_KEY', 'VITE_AUTH_APP_CLIENT_IDS']) {
      if (value(name)) problems.push(`${name} is only used with VITE_SIGN_IN_PAGE=own`);
    }
  }
  if (value('VITE_STAGING') === 'true' && !issuer && !clientId) return problems;
  if (value('VITE_ALLOW_NO_SIGN_IN') === 'true') {
    if (issuer || clientId)
      problems.push('VITE_ALLOW_NO_SIGN_IN is only for a build without VITE_AUTH_*');
  } else {
    if (!issuer) {
      problems.push(
        "VITE_AUTH_ISSUER is not set: staff could not sign in (the identity provider's issuer address)",
      );
    } else if (!httpsUrl(issuer)) problems.push('VITE_AUTH_ISSUER must be an https address');
    if (own) problems.push(...ownPageProblems(value));
    else if (!clientId) {
      problems.push(
        'VITE_AUTH_CLIENT_ID is not set: staff could not sign in (the client id of this site; or set VITE_SIGN_IN_PAGE=own when the provider has no sign-in page)',
      );
    }
    if (!value('VITE_ORGANIZATION_SLUG')) {
      problems.push(
        'VITE_ORGANIZATION_SLUG is not set: nobody could sign in for the first time, so no invited colleague gets in (the short name of the organization, --org-slug in the first-run setup)',
      );
    }
  }
  return problems;
}

/** What the site's own sign-in page needs beside the issuer. */
function ownPageProblems(value) {
  const problems = [];
  if (value('VITE_AUTH_CLIENT_ID')) {
    problems.push('VITE_AUTH_CLIENT_ID is only used with VITE_SIGN_IN_PAGE=provider');
  }
  const key = value('VITE_AUTH_PUBLIC_KEY');
  if (!key) {
    problems.push(
      "VITE_AUTH_PUBLIC_KEY is not set: the provider refuses calls without it (the project's public key)",
    );
  } else if (isSecretKey(key)) {
    problems.push(
      'VITE_AUTH_PUBLIC_KEY is a secret key: everyone could read it on the page. Use the public one, and replace the secret one if it was ever built into a site',
    );
  }
  const apps = value('VITE_AUTH_APP_CLIENT_IDS');
  if (!apps) {
    problems.push(
      'VITE_AUTH_APP_CLIENT_IDS is not set: nobody could sign in to the app (its client id at the provider)',
    );
  }
  // `<client id>` for the phone app, `<client id>=<address>` for the app in a browser (app-return.ts).
  const own = apps.split(',').map((entry) => entry.trim().split('='));
  for (const [id, address] of own) {
    if (address === undefined) continue;
    const url = httpsUrl(address);
    if (!id || !url || address !== `${url.origin}/sign-in`) {
      problems.push(
        `VITE_AUTH_APP_CLIENT_IDS: "${id}=${address}" must be the browser app's client id and its address, <client id>=https://play.example.org/sign-in`,
      );
    }
  }
  const browserApp = value('SPORTSPARK_WEB_CLIENT_ID');
  if (apps && browserApp && !own.some(([id, address]) => id === browserApp && address)) {
    problems.push(
      `VITE_AUTH_APP_CLIENT_IDS does not name the browser app: nobody could sign in there (add ${browserApp}=https://<its address>/sign-in)`,
    );
  }
  return problems;
}

/**
 * The built page must name the files of the staff site, which the stored page needs for a refresh
 * without a connection (`public/sw.js`, §4.15), and carry the policy its settings ask for; empty
 * when it does.
 */
export function pageProblems(dir, env) {
  const problems = [];
  const html = readFileSync(path.join(dir, 'index.html'), 'utf8');
  const site = /<meta name="site-files" content="([^"]+)"/.exec(html)?.[1].split(' ') ?? [];
  if (!site.some((file) => file.endsWith('.js'))) {
    problems.push('index.html does not name the files of the staff site (vite.config.ts)');
  }
  for (const file of site) {
    if (!existsSync(path.join(dir, file))) problems.push(`index.html names ${file}, which is gone`);
  }
  const policy = connectPolicy(env);
  if (policy && !pagePolicies(html).includes(policy)) {
    problems.push(`index.html does not name where it may send data ("${policy}")`);
  }
  return problems;
}

function files(root) {
  return readdirSync(root).flatMap((name) => {
    const full = path.join(root, name);
    return statSync(full).isDirectory() ? files(full) : [full];
  });
}

/** What must not be in the served folder; empty when it is clean. */
export function bundleProblems(dir, { staging = false } = {}) {
  const markers = staging ? NEVER : [...STAGING_ONLY, ...NEVER];
  const all = files(dir);
  const emitted = all.filter((f) => /\.(js|mjs|html|css)$/.test(f));
  if (emitted.length === 0) return [`no bundle files found in ${dir}`];
  return [
    ...all.filter((f) => f.endsWith('.map')).map((f) => `${path.relative(dir, f)}: a source map`),
    ...emitted.flatMap((file) => {
      const text = readFileSync(file, 'utf8');
      return markers
        .filter((m) => text.includes(m))
        .map((m) => `${path.relative(dir, file)}: development-only code ("${m}")`);
    }),
  ];
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const dir = path.resolve(process.argv[2] ?? 'dist');
  const settings = settingsProblems(process.env);
  const staging = process.env.VITE_STAGING === 'true';
  const bundle = [...bundleProblems(dir, { staging }), ...pageProblems(dir, process.env)];
  if (settings.length > 0) {
    console.error(
      `This build cannot be released, its settings are not complete:\n  ${settings.join('\n  ')}`,
    );
  }
  if (bundle.length > 0) {
    console.error(`Found in the release bundle and not allowed there:\n  ${bundle.join('\n  ')}`);
  }
  if (settings.length + bundle.length > 0) process.exit(1);
  if (staging) {
    console.warn('STAGING BUILD: it has the passcode sign-in. Never serve it with real data.');
  } else if (process.env.VITE_ALLOW_NO_SIGN_IN === 'true') {
    console.warn(
      'WARNING: this build has no sign-in (VITE_ALLOW_NO_SIGN_IN); staff cannot use it.',
    );
  }
  console.log('Release bundle clean: settings complete, no development code, no source maps.');
}
