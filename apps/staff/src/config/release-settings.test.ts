import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { bundleProblems, settingsProblems } from '../../scripts/check-release-bundle.mjs';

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

  it('SPK-IAM-004: names the organization a first sign-in belongs to, or no invited colleague gets in', () => {
    const api = { VITE_API_SAME_ORIGIN: 'true' };
    for (const slug of [undefined, '', ' ']) {
      expect(
        settingsProblems({ ...api, ...signIn, VITE_ORGANIZATION_SLUG: slug }),
        JSON.stringify(slug),
      ).toEqual([expect.stringMatching(/^VITE_ORGANIZATION_SLUG is not set: .*invit/)]);
    }
    // Staging with the real sign-in is there to try exactly this; with the passcode it is not used.
    expect(
      settingsProblems({ ...api, ...signIn, VITE_STAGING: 'true', VITE_ORGANIZATION_SLUG: '' }),
    ).toHaveLength(1);
    expect(settingsProblems({ ...api, VITE_STAGING: 'true' })).toEqual([]);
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
    expect(caddyfile).toMatch(/@link path \/link \/link\/\*/);
    expect(caddyfile).toContain('try_files {path} /link/index.html');
    expect(caddyfile).toContain('handle /.well-known/* {');
  });

  it('DEC-061: every setting of the page behind the links reaches the build in the image', () => {
    const script = readFileSync(path.join(root, 'apps/staff/scripts/build-link-site.mjs'), 'utf8');
    const settings = [...new Set(script.match(/\bSPORTSPARK_[A-Z_]*[A-Z]\b/gu))];
    const browser = readFileSync(path.join(root, 'apps/staff/src/config/config.ts'), 'utf8');
    const signIn = [
      ...new Set(browser.match(/\bVITE_(?:AUTH|LINK|ORGANIZATION)_[A-Z_]*[A-Z]\b/gu)),
    ];
    expect(settings).toHaveLength(8);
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
