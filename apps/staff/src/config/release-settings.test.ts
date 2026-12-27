import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  bundleProblems,
  pageProblems,
  settingsProblems,
} from '../../scripts/check-release-bundle.mjs';
import { connectPolicy, pagePolicies } from '../../scripts/connect-policy.mjs';
import { readConfig } from './config';

const root = path.resolve(__dirname, '../../../..');
const signIn = {
  VITE_AUTH_ISSUER: 'https://identity.example.test/',
  VITE_AUTH_CLIENT_ID: 'staff-site',
  VITE_ORGANIZATION_SLUG: 'example',
};

describe('§4.13 a release of the staff site is refused unless its settings are complete', () => {
  it('says where the API is: its own https address, or the same address as the site', () => {
    expect(settingsProblems({ ...signIn, VITE_API_SAME_ORIGIN: 'true' })).toEqual([]);
    expect(
      settingsProblems({ ...signIn, VITE_API_BASE_URL: 'https://api.example.test/v1' }),
    ).toEqual([]);
    expect(settingsProblems({ ...signIn }).join()).toMatch(/VITE_API_BASE_URL is not set/);
    // The empty value a build system passes for a variable nobody filled in.
    expect(
      settingsProblems({ ...signIn, VITE_API_BASE_URL: '', VITE_API_SAME_ORIGIN: '' }),
    ).toHaveLength(1);
    for (const address of [
      'http://api.example.test/v1',
      'https://api.example.test',
      'https://api.example.test/v1/',
      '/v1',
    ]) {
      expect(settingsProblems({ ...signIn, VITE_API_BASE_URL: address }).join()).toMatch(
        /must be an https address that ends in \/v1/,
      );
    }
    expect(
      settingsProblems({
        ...signIn,
        VITE_API_SAME_ORIGIN: 'true',
        VITE_API_BASE_URL: 'https://api.example.test/v1',
      }).join(),
    ).toMatch(/not both/);
  });

  it('says where staff sign in, unless the build is explicitly one without sign-in', () => {
    const api = { VITE_API_SAME_ORIGIN: 'true' };
    expect(settingsProblems(api).join()).toMatch(/VITE_AUTH_ISSUER.*VITE_AUTH_CLIENT_ID/s);
    expect(
      settingsProblems({ ...api, ...signIn, VITE_AUTH_ISSUER: 'http://identity.example.test' }),
    ).toEqual(['VITE_AUTH_ISSUER must be an https address']);
    expect(settingsProblems({ ...api, VITE_ALLOW_NO_SIGN_IN: 'true' })).toEqual([]);
    expect(settingsProblems({ ...api, ...signIn, VITE_ALLOW_NO_SIGN_IN: 'true' })).toHaveLength(1);
  });

  const ownPage = {
    VITE_API_SAME_ORIGIN: 'true',
    VITE_SIGN_IN_PAGE: 'own',
    VITE_AUTH_ISSUER: 'https://identity.example.test/auth/v1',
    VITE_AUTH_PUBLIC_KEY: 'sb_publishable_example',
    VITE_AUTH_APP_CLIENT_IDS: 'app-client',
    VITE_ORGANIZATION_SLUG: 'example',
  };

  it('SPK-IAM-004: names the organization a first sign-in belongs to, or no invited colleague gets in', () => {
    const api = { VITE_API_SAME_ORIGIN: 'true' };
    for (const slug of [undefined, '', ' ']) {
      expect(
        settingsProblems({ ...api, ...signIn, VITE_ORGANIZATION_SLUG: slug }),
        JSON.stringify(slug),
      ).toEqual([expect.stringMatching(/^VITE_ORGANIZATION_SLUG is not set: .*invit/)]);
    }
    // The site's own sign-in page needs it just as much.
    expect(settingsProblems({ ...ownPage, VITE_ORGANIZATION_SLUG: '' })).toEqual([
      expect.stringMatching(/^VITE_ORGANIZATION_SLUG is not set: /),
    ]);
    // Staging with the real sign-in is there to try exactly this; with the passcode it is not used.
    expect(
      settingsProblems({ ...api, ...signIn, VITE_STAGING: 'true', VITE_ORGANIZATION_SLUG: '' }),
    ).toHaveLength(1);
    expect(settingsProblems({ ...api, VITE_STAGING: 'true' })).toEqual([]);
  });

  it("DEC-018: says whose sign-in page it is, and what the site's own page needs", () => {
    const api = { VITE_API_SAME_ORIGIN: 'true' };
    expect(settingsProblems(ownPage)).toEqual([]);
    expect(settingsProblems({ ...api, ...signIn, VITE_SIGN_IN_PAGE: 'provider' })).toEqual([]);
    expect(settingsProblems({ ...api, ...signIn, VITE_SIGN_IN_PAGE: 'ours' }).join()).toMatch(
      /must be "provider" .* or "own"/,
    );
    expect(
      settingsProblems({
        ...ownPage,
        VITE_AUTH_ISSUER: '',
        VITE_AUTH_PUBLIC_KEY: '',
        VITE_AUTH_APP_CLIENT_IDS: '',
      }).join(),
    ).toMatch(/VITE_AUTH_ISSUER.*VITE_AUTH_PUBLIC_KEY.*VITE_AUTH_APP_CLIENT_IDS/s);
    // A setting of the other way of signing in would do nothing: it is a mistake.
    expect(settingsProblems({ ...ownPage, VITE_AUTH_CLIENT_ID: 'x' })).toHaveLength(1);
    expect(settingsProblems({ ...api, ...signIn, VITE_AUTH_PUBLIC_KEY: 'x' }).join()).toMatch(
      /only used with VITE_SIGN_IN_PAGE=own/,
    );
  });

  it('ADR-010: the site’s own page names the browser app with the one address its answers go to', () => {
    const both = 'app-client, web-client=https://play.example.org/sign-in';
    const web = { ...ownPage, SPORTSPARK_WEB_CLIENT_ID: 'web-client' };
    expect(settingsProblems({ ...web, VITE_AUTH_APP_CLIENT_IDS: both })).toEqual([]);
    expect(settingsProblems(web).join()).toMatch(/does not name the browser app/);
    for (const address of [
      'http://play.example.org/sign-in',
      'https://play.example.org',
      'https://play.example.org/sign-in/',
      'https://a@play.example.org/sign-in',
      '',
    ]) {
      const wrong = settingsProblems({
        ...ownPage,
        VITE_AUTH_APP_CLIENT_IDS: `web-client=${address}`,
      });
      expect(wrong.join(), address).toMatch(/must be the browser app's client id and its address/);
    }
    const env = { ...ownPage, VITE_AUTH_APP_CLIENT_IDS: both } as unknown as ImportMetaEnv;
    expect(readConfig(env).ownSignIn?.apps).toEqual([
      { clientId: 'app-client', returnTo: 'sportspark://sign-in' },
      { clientId: 'web-client', returnTo: 'https://play.example.org/sign-in' },
    ]);
  });

  it('§4.14: refuses to build a secret key into the page', () => {
    const jwt = (role: string) =>
      `x.${Buffer.from(JSON.stringify({ role })).toString('base64url')}.x`;
    expect(settingsProblems({ ...ownPage, VITE_AUTH_PUBLIC_KEY: jwt('anon') })).toEqual([]);
    for (const key of ['sb_secret_example', jwt('service_role')]) {
      const problems = settingsProblems({ ...ownPage, VITE_AUTH_PUBLIC_KEY: key }).join();
      expect(problems).toMatch(/is a secret key/);
      expect(problems).not.toContain(key);
    }
  });

  it("§4.14, SPK-UX-014: the site's own sign-in page names the only places it sends data to", () => {
    expect(connectPolicy({ VITE_API_SAME_ORIGIN: 'true', ...signIn })).toBeNull();
    const policy = "connect-src 'self' https://identity.example.test/auth/v1/";
    expect(connectPolicy(ownPage)).toBe(policy);
    expect(connectPolicy({ ...ownPage, VITE_API_BASE_URL: 'https://api.example.test/v1' })).toBe(
      "connect-src 'self' https://api.example.test/v1/ https://identity.example.test/auth/v1/",
    );
    const dir = mkdtempSync(path.join(os.tmpdir(), 'spk-page-'));
    writeFileSync(path.join(dir, 'site.js'), '');
    const names = '<meta name="site-files" content="/site.js">';
    writeFileSync(path.join(dir, 'index.html'), `<head>${names}</head>`);
    expect(pageProblems(dir, ownPage)).toHaveLength(1);
    expect(pageProblems(dir, { VITE_API_SAME_ORIGIN: 'true', ...signIn })).toEqual([]);
    const page = `<head><meta http-equiv="Content-Security-Policy" content="${policy.replaceAll("'", '&#39;')}">${names}</head>`;
    writeFileSync(path.join(dir, 'index.html'), page);
    expect(pagePolicies(page)).toEqual([policy]);
    expect(pageProblems(dir, ownPage)).toEqual([]);
  });

  it('§4.15: the page names the files of the staff site, and they are there', () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'spk-page-'));
    const env = { VITE_API_SAME_ORIGIN: 'true', ...signIn };
    writeFileSync(path.join(dir, 'index.html'), '<head></head>');
    expect(pageProblems(dir, env)).toEqual([expect.stringMatching(/does not name the files/)]);
    const names = '<meta name="site-files" content="/site.js /site.css">';
    writeFileSync(path.join(dir, 'index.html'), `<head>${names}</head>`);
    writeFileSync(path.join(dir, 'site.js'), '');
    expect(pageProblems(dir, env)).toEqual(['index.html names /site.css, which is gone']);
    writeFileSync(path.join(dir, 'site.css'), '');
    expect(pageProblems(dir, env)).toEqual([]);
  });

  it('DEC-018: the build reads one way of signing in, never both', () => {
    const own = readConfig(ownPage as unknown as ImportMetaEnv);
    expect(own.auth).toBeNull();
    expect(own.ownSignIn).toEqual({
      issuer: ownPage.VITE_AUTH_ISSUER,
      publicKey: ownPage.VITE_AUTH_PUBLIC_KEY,
      apps: [{ clientId: 'app-client', returnTo: 'sportspark://sign-in' }],
    });
    const provider = readConfig(signIn as unknown as ImportMetaEnv);
    expect(provider.ownSignIn).toBeNull();
    expect(provider.auth?.clientId).toBe('staff-site');
  });

  it('refuses a source map or development code in the served folder', () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'spk-bundle-'));
    expect(bundleProblems(dir)).toHaveLength(1);
    writeFileSync(path.join(dir, 'index.js'), 'ok');
    expect(bundleProblems(dir)).toEqual([]);
    writeFileSync(path.join(dir, 'index.js.map'), '{}');
    writeFileSync(path.join(dir, 'index.html'), '<p>Demo mode</p>');
    expect(bundleProblems(dir)).toEqual([
      'index.js.map: a source map',
      'index.html: development-only code ("Demo mode")',
    ]);
  });

  it('lets a protected staging build keep the passcode sign-in, and nothing else', () => {
    expect(settingsProblems({ VITE_STAGING: 'true', VITE_API_SAME_ORIGIN: 'true' })).toEqual([]);
    expect(settingsProblems({ VITE_STAGING: 'true' }).join()).toMatch(/VITE_API_BASE_URL/);
    const dir = mkdtempSync(path.join(os.tmpdir(), 'spk-bundle-'));
    writeFileSync(path.join(dir, 'index.js'), '"/dev/tokens"');
    expect(bundleProblems(dir)).toHaveLength(1);
    expect(bundleProblems(dir, { staging: true })).toEqual([]);
    writeFileSync(path.join(dir, 'index.js'), '"sportspark.demo"');
    expect(bundleProblems(dir, { staging: true })).toHaveLength(1);
  });
});

describe('§4.14, SPK-UX-014 the server stack sends the security headers of the static host', () => {
  const site = JSON.parse(readFileSync(path.join(root, 'apps/staff/vercel.json'), 'utf8')) as {
    headers: Array<{ source: string; headers: Array<{ key: string; value: string }> }>;
    rewrites: Array<{ source: string; destination: string }>;
  };
  const caddyfile = readFileSync(path.join(root, 'deploy/Caddyfile'), 'utf8');
  const customerWeb = (mode: 'on' | 'off') =>
    readFileSync(path.join(root, `deploy/customer-web/${mode}.caddy`), 'utf8');

  it('every header in vercel.json is in deploy/Caddyfile with the same value', () => {
    const listed = site.headers.find((h) => h.source === '/(.*)')?.headers ?? [];
    expect(listed.length).toBeGreaterThanOrEqual(6);
    for (const { key, value } of listed) {
      const line = caddyfile.split('\n').find((l) => l.trim().startsWith(`${key} "`));
      expect(line?.trim(), key).toBe(`${key} "${value}"`);
    }
  });

  it('a static host never answers an API or asset address with the page', () => {
    const source = site.rewrites[0]?.source ?? '';
    const rewritten = new RegExp(`^${source}$`);
    expect(rewritten.test('/schedule/today')).toBe(true);
    expect(rewritten.test('/')).toBe(true);
    expect(rewritten.test('/v1/ready')).toBe(false);
    expect(rewritten.test('/assets/gone.js')).toBe(false);
  });

  it('SCR-C-39: a link of the customer app opens its own page on both, never the dashboard', () => {
    const links = site.rewrites.filter(({ source }) =>
      new RegExp(`^${source}$`).test('/link/of-another-version'),
    );
    expect(links.map((rewrite) => rewrite.destination)).toEqual(['/link/index.html']);
    expect(customerWeb('off')).toMatch(/@link path \/link \/link\/\*/);
    expect(customerWeb('off')).toContain('try_files {path} /link/index.html');
    expect(caddyfile).toContain('import customer-web/{$CUSTOMER_WEB:off}.caddy');
    expect(caddyfile).toMatch(/\n\t\timport link_page\n/);
    expect(caddyfile).toContain('handle /.well-known/* {');
  });

  it("ADR-012: the browser app's address sends the same headers, but no page there may use a camera", () => {
    const listed = site.headers.find((h) => h.source === '/(.*)')?.headers ?? [];
    const lines = customerWeb('on')
      .split('\n')
      .map((line) => line.trim());
    for (const { key, value } of listed) {
      const sent =
        key === 'Permissions-Policy' ? value.replace('camera=(self)', 'camera=()') : value;
      expect(lines, key).toContain(`${key} "${sent}"`);
    }
  });

  it('ADR-012: every setting of the browser app reaches its build in the image', () => {
    const dockerfile = readFileSync(path.join(root, 'Dockerfile'), 'utf8');
    const deploy = readFileSync(path.join(root, '.github/workflows/deploy.yml'), 'utf8');
    const stage = dockerfile.slice(
      dockerfile.indexOf('AS customer\n'),
      dockerfile.indexOf('AS web\n'),
    );
    const names = [...stage.matchAll(/^ARG (.+)$/gmu)].flatMap(([, list = '']) =>
      list.split(' ').map((entry) => entry.replace(/=$/u, '')),
    );
    expect(names).toContain('SPORTSPARK_WEB_CLIENT_ID');
    for (const name of names) {
      expect(deploy, name).toContain(
        `${name}=\${{ vars[format('{0}_${name}', inputs.environment)] }}`,
      );
    }
    // What belongs to a phone or a preview, or has another name here (the client id).
    const app = readFileSync(path.join(root, 'apps/mobile/app.config.ts'), 'utf8');
    const phone =
      /_(API_BASE_URL|ALLOW_LAN_API|ANDROID_PUSH|APP_MODE|DEMO_ACCOUNTS|AUTH_CLIENT_ID|ENV|IOS_BUNDLE_ID|ANDROID_PACKAGE|EAS_PROJECT_ID|EXPO_OWNER|LINK_HOST|VERIFIED_LINK_HOSTS|GOOGLE_SERVICES_FILE)$/u;
    for (const name of new Set(app.match(/\bSPORTSPARK_[A-Z_]*[A-Z]\b/gu))) {
      if (phone.test(name)) continue;
      expect(stage, name).toMatch(new RegExp(`\\b${name}=`, 'u'));
    }
  });

  it('DEC-061: every setting of the page behind the links reaches the build in the image', () => {
    const script = readFileSync(path.join(root, 'apps/staff/scripts/build-link-site.mjs'), 'utf8');
    const settings = [...new Set(script.match(/\b(?:SPORTSPARK|IDENTITY)_[A-Z_]*[A-Z]\b/gu))];
    const browser = readFileSync(path.join(root, 'apps/staff/src/config/config.ts'), 'utf8');
    const signIn = [
      ...new Set(browser.match(/\bVITE_(?:AUTH|LINK|ORGANIZATION)_[A-Z_]*[A-Z]\b/gu)),
    ];
    expect(settings).toHaveLength(12);
    expect(signIn).toContain('VITE_LINK_HOST');
    const dockerfile = readFileSync(path.join(root, 'Dockerfile'), 'utf8');
    const deploy = readFileSync(path.join(root, '.github/workflows/deploy.yml'), 'utf8');
    for (const name of [...settings, ...signIn]) {
      expect(dockerfile, name).toMatch(new RegExp(`^ARG (?:\\S+ )*${name}=`, 'mu'));
      expect(deploy, name).toContain(
        `${name}=\${{ vars[format('{0}_${name}', inputs.environment)] }}`,
      );
    }
  });
});
