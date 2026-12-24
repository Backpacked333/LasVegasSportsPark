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
  };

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
    writeFileSync(path.join(dir, 'index.html'), '<head></head>');
    expect(pageProblems(dir, ownPage)).toHaveLength(1);
    expect(pageProblems(dir, { VITE_API_SAME_ORIGIN: 'true', ...signIn })).toEqual([]);
    const page = `<head><meta http-equiv="Content-Security-Policy" content="${policy.replaceAll("'", '&#39;')}"></head>`;
    writeFileSync(path.join(dir, 'index.html'), page);
    expect(pagePolicies(page)).toEqual([policy]);
    expect(pageProblems(dir, ownPage)).toEqual([]);
  });

  it('DEC-018: the build reads one way of signing in, never both', () => {
    const own = readConfig(ownPage as unknown as ImportMetaEnv);
    expect(own.auth).toBeNull();
    expect(own.ownSignIn).toEqual({
      issuer: ownPage.VITE_AUTH_ISSUER,
      publicKey: ownPage.VITE_AUTH_PUBLIC_KEY,
      appClientIds: ['app-client'],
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
    rewrites: Array<{ source: string }>;
  };
  const caddyfile = readFileSync(path.join(root, 'deploy/Caddyfile'), 'utf8');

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
});
