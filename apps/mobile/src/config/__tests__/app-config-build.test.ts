/**
 * §4.13, DEC-061: the Expo app config follows the build environment, and a build that goes to
 * people is refused until everything only the operator can supply is set, one plain sentence each.
 */
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import type { ConfigContext, ExpoConfig } from 'expo/config';
import appConfig, { APP_VERSION, buildProblems } from '../../../app.config';
import {
  phoneOf,
  readApiBaseUrl,
  readDocuments,
  readPushProjectId,
  readStoreUrl,
} from '../app-config';

const ROOT = path.resolve(__dirname, '../../..');

/** Everything a production build needs, with example values. */
const COMPLETE = {
  SPORTSPARK_API_BASE_URL: 'https://api.example.org/v1',
  SPORTSPARK_ORGANIZATION_SLUG: 'example',
  SPORTSPARK_AUTH_ISSUER: 'https://sign-in.example.org/',
  SPORTSPARK_AUTH_CLIENT_ID: 'app-client',
  SPORTSPARK_SUPPORT_PHONE: '+17025550100',
  SPORTSPARK_PRIVACY_URL: 'https://www.example.org/privacy',
  SPORTSPARK_TERMS_URL: 'https://www.example.org/terms',
  SPORTSPARK_IOS_BUNDLE_ID: 'org.example.app',
  SPORTSPARK_ANDROID_PACKAGE: 'org.example.app',
  SPORTSPARK_EAS_PROJECT_ID: '0192f1a0-0000-7000-8000-0000000000ee',
  SPORTSPARK_EXPO_OWNER: 'example-org',
  SPORTSPARK_LINK_HOST: 'links.example.org',
  SPORTSPARK_GOOGLE_SERVICES_FILE: './google-services.json',
} as const;

function build(env: Record<string, string>): ExpoConfig {
  const saved = Object.entries(process.env).filter(([key]) => key.startsWith('SPORTSPARK_'));
  const clear = () => {
    for (const key of Object.keys(process.env)) {
      if (key.startsWith('SPORTSPARK_')) delete process.env[key];
    }
  };
  clear();
  Object.assign(process.env, env);
  try {
    return appConfig({ config: {} } as ConfigContext);
  } finally {
    clear();
    Object.assign(process.env, Object.fromEntries(saved));
  }
}

const without = (...names: string[]): Record<string, string> =>
  Object.fromEntries(Object.entries(COMPLETE).filter(([name]) => !names.includes(name)));

describe('app config per build environment (§4.13, DEC-061)', () => {
  it('development by default, with no store identifiers, links, updates or notices', () => {
    const config = build({});
    expect(config.extra?.environment).toBe('development');
    expect(config.extra?.apiBaseUrl).toBe('http://localhost:3000/v1');
    expect(config.owner).toBeUndefined();
    expect(config.extra?.eas).toBeUndefined();
    expect(config.ios?.bundleIdentifier).toBeUndefined();
    expect(config.ios?.associatedDomains).toBeUndefined();
    expect(config.android?.intentFilters).toBeUndefined();
    expect(config.extra?.linkHost).toBeNull();
    expect(config.runtimeVersion).toEqual({ policy: 'appVersion' });
    expect(config.updates).toEqual({ enabled: false });
    expect(config.extra?.push).toEqual({ android: false });
  });

  it('SCR-C-39: only the link page of the decided hosts opens the app', () => {
    const config = build({
      SPORTSPARK_LINK_HOST: 'links.example.org',
      SPORTSPARK_VERIFIED_LINK_HOSTS: 'app.example.org, links.example.org',
    });
    expect(config.ios?.associatedDomains).toEqual([
      'applinks:links.example.org',
      'applinks:app.example.org',
    ]);
    expect(config.android?.intentFilters?.[0]).toMatchObject({
      autoVerify: true,
      data: [
        { scheme: 'https', host: 'links.example.org', pathPrefix: '/link' },
        { scheme: 'https', host: 'app.example.org', pathPrefix: '/link' },
      ],
    });
    // New links use the first host.
    expect(config.extra?.linkHost).toBe('links.example.org');
  });

  it.each([
    ['SPORTSPARK_API_BASE_URL', /^SPORTSPARK_API_BASE_URL is not set: set the https address/],
    ['SPORTSPARK_ORGANIZATION_SLUG', /^SPORTSPARK_ORGANIZATION_SLUG is not set: set the short/],
    ['SPORTSPARK_AUTH_ISSUER', /^SPORTSPARK_AUTH_ISSUER is not set: .*nobody can sign in/],
    [
      'SPORTSPARK_AUTH_CLIENT_ID',
      /^SPORTSPARK_AUTH_CLIENT_ID is not set: set this app's client id/,
    ],
    ['SPORTSPARK_SUPPORT_PHONE', /set at least one, so people who are stuck can reach the front/],
    ['SPORTSPARK_PRIVACY_URL', /^SPORTSPARK_PRIVACY_URL is not set: .*both app stores ask for it/],
    ['SPORTSPARK_TERMS_URL', /^SPORTSPARK_TERMS_URL is not set: set the https address/],
    ['SPORTSPARK_IOS_BUNDLE_ID', /^SPORTSPARK_IOS_BUNDLE_ID is not set: set the permanent iPhone/],
    ['SPORTSPARK_ANDROID_PACKAGE', /^SPORTSPARK_ANDROID_PACKAGE is not set: set the permanent/],
    ['SPORTSPARK_EAS_PROJECT_ID', /^SPORTSPARK_EAS_PROJECT_ID is not set: .*eas init/],
    ['SPORTSPARK_EXPO_OWNER', /^SPORTSPARK_EXPO_OWNER is not set: set the Expo account/],
    ['SPORTSPARK_LINK_HOST', /^SPORTSPARK_LINK_HOST is not set: set the web host/],
    ['SPORTSPARK_GOOGLE_SERVICES_FILE', /Android phones could not receive notices/],
  ])('§4.13: preview and production are refused without %s, saying what to set', (name, says) => {
    for (const environment of ['preview', 'production'] as const) {
      const problems = buildProblems(environment, without(name));
      expect(problems).toEqual([expect.stringMatching(says)]);
      expect(() => build({ ...without(name), SPORTSPARK_ENV: environment })).toThrow(
        new RegExp(`^${environment === 'preview' ? 'Preview' : 'Production'} build refused`),
      );
    }
    expect(buildProblems('development', without(name))).toEqual([]);
  });

  it('§4.13: a complete production build carries the operator’s identifiers and addresses', () => {
    const production = build({ ...COMPLETE, SPORTSPARK_ENV: 'production' });
    expect(production.owner).toBe('example-org');
    expect(production.extra).toMatchObject({
      environment: 'production',
      apiBaseUrl: 'https://api.example.org/v1',
      eas: { projectId: COMPLETE.SPORTSPARK_EAS_PROJECT_ID },
      push: { android: true },
      documents: {
        privacy: 'https://www.example.org/privacy',
        terms: 'https://www.example.org/terms',
      },
    });
    expect(production.ios?.bundleIdentifier).toBe('org.example.app');
    expect(production.android?.package).toBe('org.example.app');
    expect(production.android?.googleServicesFile).toBe('./google-services.json');
  });

  it('§4.13: values of the wrong form are refused and quoted back', () => {
    expect(
      buildProblems('production', {
        ...COMPLETE,
        SPORTSPARK_API_BASE_URL: 'http://api.example.org/v1',
        SPORTSPARK_PRIVACY_URL: 'www.example.org/privacy',
        SPORTSPARK_ANDROID_PACKAGE: 'org.example-app.go',
        SPORTSPARK_EAS_PROJECT_ID: 'my-project',
        SPORTSPARK_LINK_HOST: 'https://links.example.org',
      }).map((problem) => problem.split(':', 1)[0]),
    ).toEqual([
      'SPORTSPARK_API_BASE_URL is "http',
      'SPORTSPARK_PRIVACY_URL is "www.example.org/privacy"',
      'SPORTSPARK_ANDROID_PACKAGE is "org.example-app.go"',
      'SPORTSPARK_EAS_PROJECT_ID is "my-project"',
      'SPORTSPARK_LINK_HOST is "https',
    ]);
  });

  it('§4.13: a preview may say it has no web address, no Android notices or an API on the LAN; production may not', () => {
    const test = {
      ...without('SPORTSPARK_GOOGLE_SERVICES_FILE'),
      SPORTSPARK_LINK_HOST: 'none',
      SPORTSPARK_ANDROID_PUSH: 'off',
      SPORTSPARK_API_BASE_URL: 'http://192.168.1.20:3000/v1',
    };
    expect(buildProblems('preview', test)).toHaveLength(1);
    const lan = { ...test, SPORTSPARK_ALLOW_LAN_API: 'true' };
    expect(buildProblems('preview', lan)).toEqual([]);
    expect(build({ ...lan, SPORTSPARK_ENV: 'preview' }).extra).toMatchObject({
      linkHost: null,
      verifiedLinkHosts: [],
      push: { android: false },
    });
    // Leaving Android notices out is a choice production may make too; the other two are not.
    expect(buildProblems('production', lan)).toEqual([
      expect.stringMatching(/^SPORTSPARK_API_BASE_URL/),
      expect.stringMatching(/^SPORTSPARK_LINK_HOST/),
    ]);
  });

  it('ADR-012: the browser app needs only what does not belong to a phone', () => {
    const phoneOnly = Object.keys(COMPLETE).filter((name) =>
      /_(API_BASE_URL|IOS_BUNDLE_ID|ANDROID_PACKAGE|EAS_PROJECT_ID|EXPO_OWNER|LINK_HOST|GOOGLE_SERVICES_FILE)$/.test(
        name,
      ),
    );
    expect(phoneOnly).toHaveLength(7);
    const browser = without(...phoneOnly);
    expect(buildProblems('browser', browser)).toEqual([]);
    for (const name of Object.keys(browser)) {
      const { [name]: _left, ...rest } = browser;
      expect(buildProblems('browser', rest).join()).toContain(name);
    }
    expect(build({ ...browser, SPORTSPARK_ENV: 'browser' }).extra).toMatchObject({
      apiBaseUrl: null,
      environment: 'browser',
    });
    // One address for all: an app that asks another one could not keep anybody signed in.
    expect(buildProblems('browser', COMPLETE)).toEqual([
      expect.stringMatching(/^SPORTSPARK_API_BASE_URL.*leave it empty/),
    ]);
    expect(() => build({ SPORTSPARK_ENV: 'browser' })).toThrow(/Browser app build refused/);
  });

  it('an unknown build environment is refused', () => {
    expect(() => build({ SPORTSPARK_ENV: 'staging' })).toThrow(/SPORTSPARK_ENV must be one of/);
  });

  it('§4.13: only a development build falls back to the API on this computer', () => {
    expect(readApiBaseUrl(null, 'development')).toBe('http://localhost:3000/v1');
    expect(readApiBaseUrl('https://api.example.org/v1', 'preview')).toBe(
      'https://api.example.org/v1',
    );
    expect(() => readApiBaseUrl(null, 'preview')).toThrow(/preview build has no API address/);
  });
});

describe('what the native app declares (§4.13, §6.2)', () => {
  it('portrait, no export paperwork, no Face ID wording and no permission the app does not use', () => {
    const config = build({});
    expect(config.orientation).toBe('portrait');
    expect(config.ios?.config?.usesNonExemptEncryption).toBe(false);
    expect(config.android?.blockedPermissions).toEqual([
      'android.permission.SYSTEM_ALERT_WINDOW',
      'android.permission.READ_EXTERNAL_STORAGE',
      'android.permission.WRITE_EXTERNAL_STORAGE',
    ]);
    expect(config.plugins).toContainEqual(['expo-secure-store', { faceIDPermission: false }]);
  });

  it('SPK-UX-001: a build for people receives real notices, a development build test ones', () => {
    const mode = (env: Record<string, string>) =>
      pluginOptions(build(env), 'expo-notifications').mode;
    expect(mode({})).toBe('development');
    expect(mode({ ...COMPLETE, SPORTSPARK_ENV: 'preview' })).toBe('production');
    expect(mode({ ...COMPLETE, SPORTSPARK_ENV: 'production' })).toBe('production');
  });

  it('§6.2: a build of a decided project takes updates for its own version', () => {
    const { updates, runtimeVersion } = build({ ...COMPLETE, SPORTSPARK_ENV: 'production' });
    expect(updates).toEqual({
      url: `https://u.expo.dev/${COMPLETE.SPORTSPARK_EAS_PROJECT_ID}`,
      checkAutomatically: 'ON_LOAD',
      fallbackToCacheTimeout: 2_000,
    });
    expect(runtimeVersion).toEqual({ policy: 'appVersion' });
  });

  it('the version people see is the package version, and build numbers are not kept here', () => {
    const { version } = JSON.parse(readFileSync(path.join(ROOT, 'package.json'), 'utf8')) as {
      version: string;
    };
    expect(APP_VERSION).toBe(version);
    const config = build({ ...COMPLETE, SPORTSPARK_ENV: 'production' });
    expect(config.version).toBe(version);
    expect(config.ios?.buildNumber).toBeUndefined();
    expect(config.android?.versionCode).toBeUndefined();
  });

  it('every icon and splash picture exists, in the size and form the stores take', () => {
    const config = build({});
    const splash = pluginOptions(config, 'expo-splash-screen');
    const notices = pluginOptions(config, 'expo-notifications');
    const pictures: [string | undefined, number, 'opaque' | 'see-through'][] = [
      [config.icon, 1024, 'opaque'],
      [config.android?.adaptiveIcon?.backgroundImage, 1024, 'opaque'],
      [config.android?.adaptiveIcon?.foregroundImage, 1024, 'see-through'],
      [config.android?.adaptiveIcon?.monochromeImage, 1024, 'see-through'],
      [notices.icon as string, 96, 'see-through'],
      [splash.image as string, 768, 'see-through'],
      [(splash.dark as { image: string }).image, 768, 'see-through'],
    ];
    for (const [file, size, form] of pictures) {
      const at = path.join(ROOT, file ?? 'missing');
      expect(existsSync(at)).toBe(true);
      const png = readFileSync(at);
      expect(png.toString('latin1', 1, 4)).toBe('PNG');
      expect([png.readUInt32BE(16), png.readUInt32BE(20)]).toEqual([size, size]);
      // Colour type 2 is plain red, green and blue; 6 adds transparency (the App Store refuses it).
      expect(png[25]).toBe(form === 'opaque' ? 2 : 6);
    }
  });
});

describe('what the app reads from its build (§4.13)', () => {
  it('SPK-COMM-001: notices need a project, and on Android its Firebase file', () => {
    const eas = { projectId: 'p' };
    expect(readPushProjectId(eas, { android: false }, 'ios')).toBe('p');
    expect(readPushProjectId(eas, { android: true }, 'android')).toBe('p');
    expect(readPushProjectId(eas, { android: false }, 'android')).toBeNull();
    expect(readPushProjectId(undefined, { android: true }, 'ios')).toBeNull();
    expect(readPushProjectId(eas, { android: true }, 'web')).toBeNull();
  });

  it('§4.14: only a document with a web address is a link; there is never an empty one', () => {
    const privacy = 'https://www.example.org/privacy';
    expect(readDocuments({ privacy, terms: null })).toEqual([
      { document: 'privacy', url: privacy },
    ]);
    expect(readDocuments({ privacy: '', terms: 'http://www.example.org/terms' })).toEqual([]);
    expect(readDocuments(undefined)).toEqual([]);
  });

  it('SPK-AT-027: the store page is this phone’s, and only a web address', () => {
    const urls = { ios: 'https://apps.example.org/1', android: 'market://details?id=x' };
    expect(readStoreUrl(urls, 'ios')).toBe('https://apps.example.org/1');
    expect(readStoreUrl(urls, 'android')).toBeNull();
    expect(readStoreUrl(undefined, 'ios')).toBeNull();
  });

  it('SPK-UX-001: a browser says which phone it runs on; a computer has no store page', () => {
    const iphone = 'Mozilla/5.0 (iPhone; CPU iPhone OS 19_0 like Mac OS X) AppleWebKit/605.1.15';
    const android = 'Mozilla/5.0 (Linux; Android 16; Pixel 10) AppleWebKit/537.36 Chrome/140';
    const computer = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15';
    expect([iphone, android, computer, ''].map(phoneOf)).toEqual(['ios', 'android', 'web', 'web']);
    expect(readStoreUrl({ ios: 'https://apps.example.org/1' }, 'web')).toBeNull();
  });
});

function pluginOptions(config: ExpoConfig, name: string): Record<string, unknown> {
  const entry = config.plugins?.find((plugin) => Array.isArray(plugin) && plugin[0] === name);
  if (!Array.isArray(entry)) throw new Error(`${name} is not configured`);
  return entry[1] as Record<string, unknown>;
}
