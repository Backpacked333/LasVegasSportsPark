/**
 * §4.13, §6.2: eas.json holds only keys the build service knows; one it does not know makes every
 * build, submit and update command fail before it starts. The lists are the parts of its schema
 * this file uses (JSON has no comments: explanations are in docs/runbooks/app-release.md).
 */
import easJson from '../../../eas.json';
import { BUILD_ENVIRONMENTS } from '../../../app.config';

const PROFILE_KEYS = [
  'extends',
  'distribution',
  'environment',
  'channel',
  'autoIncrement',
  'env',
  'ios',
  'android',
];
const PLATFORM_KEYS = {
  ios: ['simulator', 'buildConfiguration'],
  android: ['buildType', 'gradleCommand'],
};
const SUBMIT_ANDROID_KEYS = ['track', 'releaseStatus'];

const keys = (value: object) => Object.keys(value);
const profiles = easJson.build as Record<string, Record<string, unknown>>;

describe('eas.json (§4.13, §6.2)', () => {
  it('has the known top-level parts and nothing else', () => {
    expect(keys(easJson).sort()).toEqual(['build', 'cli', 'submit']);
    expect(keys(easJson.cli).sort()).toEqual(['appVersionSource', 'version']);
  });

  it('uses only known keys in every build and submit profile', () => {
    for (const profile of Object.values(profiles)) {
      expect(PROFILE_KEYS).toEqual(expect.arrayContaining(keys(profile)));
      for (const platform of ['ios', 'android'] as const) {
        expect(PLATFORM_KEYS[platform]).toEqual(
          expect.arrayContaining(keys(profile[platform] ?? {})),
        );
      }
    }
    expect(keys(easJson.submit.production)).toEqual(['android']);
    expect(SUBMIT_ANDROID_KEYS).toEqual(
      expect.arrayContaining(keys(easJson.submit.production.android)),
    );
  });

  it('gives every environment a profile that names it, so its checks run', () => {
    for (const environment of BUILD_ENVIRONMENTS) {
      expect(profiles[environment]).toMatchObject({
        environment,
        env: { SPORTSPARK_ENV: environment },
      });
    }
  });

  it('counts build numbers at the build service, up by one for every build that goes to people', () => {
    expect(easJson.cli.appVersionSource).toBe('remote');
    expect(profiles.preview?.autoIncrement).toBe(true);
    expect(profiles.production?.autoIncrement).toBe(true);
  });

  it('previews install without a store: an APK for Android, a simulator build for iPhone', () => {
    expect(profiles.preview).toMatchObject({
      distribution: 'internal',
      android: { buildType: 'apk' },
    });
    expect(profiles['preview-simulator']).toMatchObject({
      extends: 'preview',
      ios: { simulator: true },
    });
  });
});
