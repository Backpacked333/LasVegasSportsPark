// Release checks for the staff site, run after `vite build` (§5.2, §4.13, §4.14).
//
// The settings: a browser reads them from the bundle, so a missing one cannot be corrected after
// the build and shows up as a site nobody can sign in to. A release says where the API is
// (VITE_API_BASE_URL, or VITE_API_SAME_ORIGIN=true when the site's own address serves /v1) and
// where staff sign in (VITE_AUTH_ISSUER and VITE_AUTH_CLIENT_ID), and which organization a first
// sign-in belongs to (VITE_ORGANIZATION_SLUG): without it only an account that exists already gets in.
//
// The bundle: the development sign-in, the development card methods of the point of sale (fake
// provider tokens, DEC-019 pending) and the demo mode (src/demo: demo role picker and tours,
// `vite build --mode demo` only) must not ship, and no source map may be in the served folder.
//
// VITE_STAGING=true builds a protected staging site with the passcode sign-in and the test card
// methods; everything else is checked as for a release.
import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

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
    if (!clientId) {
      problems.push(
        'VITE_AUTH_CLIENT_ID is not set: staff could not sign in (the client id of this site)',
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
  const bundle = bundleProblems(dir, { staging });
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
