/**
 * What a store build would declare to the phone (§4.13, §6.2), read from the native files the
 * configuration makes without making them (`expo config --type introspect`; works offline). It fails
 * when a new package or setting asks for a permission, a purpose text or a link that the app does not
 * use, so that is noticed here and not by the store's reviewer. The settings below are examples.
 */
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const HOST = 'links.example.org';
const settings = {
  SPORTSPARK_ENV: 'production',
  SPORTSPARK_API_BASE_URL: 'https://api.example.org/v1',
  SPORTSPARK_ORGANIZATION_SLUG: 'example',
  SPORTSPARK_AUTH_ISSUER: 'https://sign-in.example.org/',
  SPORTSPARK_AUTH_CLIENT_ID: 'example-app',
  SPORTSPARK_SUPPORT_EMAIL: 'desk@example.org',
  SPORTSPARK_PRIVACY_URL: 'https://example.org/privacy',
  SPORTSPARK_TERMS_URL: 'https://example.org/terms',
  SPORTSPARK_IOS_BUNDLE_ID: 'org.example.app',
  SPORTSPARK_ANDROID_PACKAGE: 'org.example.app',
  SPORTSPARK_EAS_PROJECT_ID: '00000000-0000-4000-8000-000000000000',
  SPORTSPARK_EXPO_OWNER: 'example',
  SPORTSPARK_LINK_HOST: HOST,
  SPORTSPARK_ANDROID_PUSH: 'off',
};

/** Only the example settings: a developer's own must not decide the result. */
const env = Object.fromEntries(
  Object.entries(process.env).filter(([name]) => !name.startsWith('SPORTSPARK_')),
);
const expo = path.join(
  path.dirname(createRequire(path.join(ROOT, 'package.json')).resolve('expo/package.json')),
  'bin/cli',
);
const output = execFileSync(process.execPath, [expo, 'config', '--type', 'introspect', '--json'], {
  cwd: ROOT,
  env: { ...env, ...settings, EXPO_NO_TELEMETRY: '1', EXPO_OFFLINE: '1' },
  encoding: 'utf8',
  maxBuffer: 64 * 1024 * 1024,
});
const { ios, android } = JSON.parse(output.slice(output.indexOf('{')))._internal.modResults;
const manifest = android.manifest.manifest;
const application = manifest.application[0];

const permissions = (manifest['uses-permission'] ?? [])
  .filter((entry) => entry.$['tools:node'] !== 'remove')
  .map((entry) => entry.$['android:name'].replace('android.permission.', ''))
  .sort();
const purposes = Object.keys(ios.infoPlist).filter((key) => /^NS.*UsageDescription$/u.test(key));
const verified = application.activity
  .flatMap((activity) => activity['intent-filter'] ?? [])
  .filter((filter) => filter.$?.['android:autoVerify'] === 'true')
  .flatMap((filter) => filter.data)
  .map(({ $ }) => `${$['android:scheme']}://${$['android:host']}${$['android:pathPrefix']}`);

const expected = [
  // The notice permission is added by the notifications package's own manifest when it is built.
  ['Android permissions', permissions, ['INTERNET', 'VIBRATE']],
  ['iPhone purpose texts', purposes, []],
  ['Android links', verified, [`https://${HOST}/link`]],
  [
    'iPhone links',
    ios.entitlements['com.apple.developer.associated-domains'],
    [`applinks:${HOST}`],
  ],
  ['iPhone notices', ios.entitlements['aps-environment'], 'production'],
  ['Encryption paperwork', ios.infoPlist.ITSAppUsesNonExemptEncryption, false],
  ['Android http', application.$['android:usesCleartextTraffic'] ?? 'refused', 'refused'],
];
const wrong = expected.filter(([, is, should]) => JSON.stringify(is) !== JSON.stringify(should));
for (const [what, is, should] of wrong) {
  console.error(`${what}: is ${JSON.stringify(is)}, expected ${JSON.stringify(should)}`);
}
if (wrong.length > 0) process.exit(1);
console.log(`Native declarations of a store build are as expected (${expected.length} checked).`);
