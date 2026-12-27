/**
 * Expo app configuration (spec §4.1, §4.13). What only the operator can supply is not invented
 * here: the store identifiers, the Expo project, the addresses and the support contact are read from
 * the environment, and a build that goes to people (preview, production) refuses to be made without
 * them (`buildProblems`), naming what to set. docs/runbooks/app-release.md explains every variable;
 * a test keeps that list complete.
 */
import type { ConfigContext, ExpoConfig } from 'expo/config';
import { AndroidConfig, withAndroidManifest } from 'expo/config-plugins';

/**
 * The version people see and the API is told in the client identification header. It decides which
 * phones an over-the-air update reaches (`runtimeVersion`) and which builds the API can turn away
 * (`CLIENT_MIN_VERSIONS`), so it rises, here and in package.json, with every store release.
 */
export const APP_VERSION = '0.1.0';

/** Build environments (eas.json profiles set SPORTSPARK_ENV). */
export const BUILD_ENVIRONMENTS = ['development', 'preview', 'production'] as const;
/**
 * The browser app's release (scripts/build-browser-app.mjs; ADR-012) is no phone build: it has no
 * store identifiers, no link host and no address of the API, which it finds at its own address.
 */
export const BROWSER_BUILD = 'browser';
export type BuildEnvironment = (typeof BUILD_ENVIRONMENTS)[number] | typeof BROWSER_BUILD;

/** The one path of the link host that opens the app; its page is link-site/ (SCR-C-39). */
export const LINK_PATH = '/link';
/** The Android notification channel (src/push/expo-push.ts creates it). */
export const NOTICES_CHANNEL = 'notices';

type Env = Readonly<Record<string, string | undefined>>;

const list = (value: string | undefined): string[] =>
  value
    ? value
        .split(',')
        .map((item) => item.trim())
        .filter(Boolean)
    : [];

const IOS_BUNDLE_ID = /^[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$/;
const ANDROID_PACKAGE = /^[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z][A-Za-z0-9_]*)+$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HOST = /^(?=.{4,253}$)([a-z0-9]([a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}$/i;

const WEB_ADDRESS = /^https:\/\/[^\s"<>]+$/i;

/** `SPORTSPARK_LINK_HOST=none`: a preview made before the complex has a web address. */
const NO_LINK_HOST = 'none';

/**
 * What a build for people may not be made without (§4.13, DEC-061), as sentences that say what to
 * set; the browser app needs only what does not belong to a phone. Expo evaluates this file for every build, export and update, so a forgotten value stops here
 * instead of on a parent's phone. Empty means buildable; a development build needs nothing.
 */
export function buildProblems(environment: BuildEnvironment, env: Env): string[] {
  if (environment === 'development') return [];
  const problems: string[] = [];
  const need = (name: string, ok: boolean, set: string) => {
    if (!ok) problems.push(`${name} ${env[name] ? `is "${env[name]}"` : 'is not set'}: ${set}`);
  };

  const api = env.SPORTSPARK_API_BASE_URL ?? '';
  const lan = environment === 'preview' && env.SPORTSPARK_ALLOW_LAN_API === 'true';
  if (environment === BROWSER_BUILD) {
    need(
      'SPORTSPARK_API_BASE_URL',
      api === '',
      'leave it empty: the browser app asks the API at its own address',
    );
  } else {
    need(
      'SPORTSPARK_API_BASE_URL',
      (lan ? /^https?:\/\/[^/]+\/v1$/ : /^https:\/\/[^/]+\/v1$/).test(api),
      environment === 'preview'
        ? 'set the https address of the API, ending in /v1 (http only for a test on your own network, with SPORTSPARK_ALLOW_LAN_API=true)'
        : 'set the https address of the API, ending in /v1',
    );
  }
  need(
    'SPORTSPARK_ORGANIZATION_SLUG',
    !!env.SPORTSPARK_ORGANIZATION_SLUG,
    'set the short name of the organization in the database, so people can look around before they sign in',
  );
  need(
    'SPORTSPARK_AUTH_ISSUER',
    /^https:\/\//.test(env.SPORTSPARK_AUTH_ISSUER ?? ''),
    'set the https address of the sign-in service; without it nobody can sign in',
  );
  need(
    'SPORTSPARK_AUTH_CLIENT_ID',
    !!env.SPORTSPARK_AUTH_CLIENT_ID,
    "set this app's client id at the sign-in service",
  );
  if (!env.SPORTSPARK_SUPPORT_PHONE && !env.SPORTSPARK_SUPPORT_EMAIL) {
    problems.push(
      'SPORTSPARK_SUPPORT_PHONE and SPORTSPARK_SUPPORT_EMAIL are not set: set at least one, so people who are stuck can reach the front desk',
    );
  }
  need(
    'SPORTSPARK_PRIVACY_URL',
    WEB_ADDRESS.test(env.SPORTSPARK_PRIVACY_URL ?? ''),
    'set the https address of the privacy notice; both app stores ask for it, and people read it before they sign in',
  );
  need(
    'SPORTSPARK_TERMS_URL',
    WEB_ADDRESS.test(env.SPORTSPARK_TERMS_URL ?? ''),
    'set the https address of the terms people agree to',
  );
  if (environment === BROWSER_BUILD) return problems;
  need(
    'SPORTSPARK_IOS_BUNDLE_ID',
    IOS_BUNDLE_ID.test(env.SPORTSPARK_IOS_BUNDLE_ID ?? ''),
    "set the permanent iPhone app identifier, made from the complex's web address backwards (org.example.app)",
  );
  need(
    'SPORTSPARK_ANDROID_PACKAGE',
    ANDROID_PACKAGE.test(env.SPORTSPARK_ANDROID_PACKAGE ?? ''),
    'set the permanent Android app identifier, normally the same as on iPhone (org.example.app)',
  );
  need(
    'SPORTSPARK_EAS_PROJECT_ID',
    UUID.test(env.SPORTSPARK_EAS_PROJECT_ID ?? ''),
    'set the project id that `eas init` prints',
  );
  need(
    'SPORTSPARK_EXPO_OWNER',
    !!env.SPORTSPARK_EXPO_OWNER,
    'set the Expo account that owns the project',
  );
  const link = env.SPORTSPARK_LINK_HOST ?? '';
  need(
    'SPORTSPARK_LINK_HOST',
    HOST.test(link) || (environment === 'preview' && link === NO_LINK_HOST),
    environment === 'preview'
      ? 'set the web host that invitation links use (links.example.org, no https://), or "none" for a test before there is one'
      : 'set the web host that invitation links use (links.example.org, no https://)',
  );
  if (!env.SPORTSPARK_GOOGLE_SERVICES_FILE && env.SPORTSPARK_ANDROID_PUSH !== 'off') {
    problems.push(
      'SPORTSPARK_GOOGLE_SERVICES_FILE is not set: Android phones could not receive notices. Set the path of google-services.json, or SPORTSPARK_ANDROID_PUSH=off to build without them',
    );
  }
  return problems;
}

/** The https hosts whose links open the app: the one new links use, then any older ones. */
export function linkHosts(env: Env): string[] {
  const host = env.SPORTSPARK_LINK_HOST;
  return [
    ...new Set([
      ...(host && host !== NO_LINK_HOST ? [host] : []),
      ...list(env.SPORTSPARK_VERIFIED_LINK_HOSTS),
    ]),
  ];
}

/** Lets a preview talk to an http API on the tester's own network; Android refuses http otherwise. */
function withLanApi(config: ExpoConfig): ExpoConfig {
  return withAndroidManifest(config, (mod) => {
    const application = AndroidConfig.Manifest.getMainApplicationOrThrow(mod.modResults);
    application.$['android:usesCleartextTraffic'] = 'true';
    return mod;
  });
}

export default ({ config }: ConfigContext): ExpoConfig => {
  const env = process.env;
  const environment = (env.SPORTSPARK_ENV ?? 'development') as BuildEnvironment;
  if (environment !== BROWSER_BUILD && !BUILD_ENVIRONMENTS.includes(environment)) {
    throw new Error(
      `SPORTSPARK_ENV must be one of ${[...BUILD_ENVIRONMENTS, BROWSER_BUILD].join(', ')}`,
    );
  }
  const problems = buildProblems(environment, env);
  if (problems.length > 0) {
    throw new Error(
      `${{ preview: 'Preview', browser: 'Browser app' }[environment as string] ?? 'Production'} build refused:\n  ${problems.join('\n  ')}\nSee docs/runbooks/app-release.md.`,
    );
  }
  const hosts = linkHosts(env);
  const projectId = env.SPORTSPARK_EAS_PROJECT_ID;
  const app: ExpoConfig = {
    ...config,
    name: 'Sportspark',
    slug: 'sportspark',
    ...(env.SPORTSPARK_EXPO_OWNER ? { owner: env.SPORTSPARK_EXPO_OWNER } : {}),
    version: APP_VERSION,
    scheme: 'sportspark',
    orientation: 'portrait',
    userInterfaceStyle: 'automatic',
    // Drawn from assets/icon/*.svg by scripts/render-icons.mjs; the logo replaces them there.
    icon: './assets/icon/ios.png',
    plugins: [
      ['expo-router', { asyncRoutes: { web: 'production', default: false } }],
      // These two add their native configuration at prebuild (ADR-008).
      'expo-image',
      '@react-native-community/datetimepicker',
      // Keeps what the secure store holds out of Android backups; the app never asks for Face ID.
      ['expo-secure-store', { faceIDPermission: false }],
      [
        'expo-splash-screen',
        {
          image: './assets/icon/splash.png',
          imageWidth: 160,
          backgroundColor: '#0A7040',
          dark: { image: './assets/icon/splash.png', backgroundColor: '#0C2219' },
        },
      ],
      [
        'expo-notifications',
        {
          icon: './assets/icon/android-notification.png',
          color: '#0A7040',
          defaultChannel: NOTICES_CHANNEL,
          // Which of Apple's two notice services a signed build talks to.
          mode: environment === 'development' ? 'development' : 'production',
        },
      ],
    ],
    // The app in a browser (ADR-010, ADR-012; opening it is DEC-133, pending) and the development preview for
    // screenshots (`pnpm demo --web`, scripts/screenshots.mjs). One page, no static rendering, so
    // routes resolve in the browser as they do in the app.
    web: { bundler: 'metro', output: 'single', favicon: './assets/icon/ios.png' },
    // Over-the-air updates (docs/runbooks/app-release.md): asked for at every cold start, applied
    // at once when they arrive within two seconds and at the next start otherwise. They reach only
    // builds of the same app version, because a newer version may hold different native code.
    runtimeVersion: { policy: 'appVersion' },
    updates: projectId
      ? {
          url: `https://u.expo.dev/${projectId}`,
          checkAutomatically: 'ON_LOAD',
          fallbackToCacheTimeout: 2_000,
        }
      : { enabled: false },
    // Build numbers are counted by the build service (eas.json `appVersionSource: remote`).
    ios: {
      bundleIdentifier: env.SPORTSPARK_IOS_BUNDLE_ID,
      // Only the phone's own https and secure storage: exempt from export paperwork.
      config: { usesNonExemptEncryption: false },
      // Verified links (SCR-C-39): only these hosts open the app.
      ...(hosts.length > 0 ? { associatedDomains: hosts.map((host) => `applinks:${host}`) } : {}),
    },
    android: {
      package: env.SPORTSPARK_ANDROID_PACKAGE,
      adaptiveIcon: {
        foregroundImage: './assets/icon/android-foreground.png',
        backgroundImage: './assets/icon/android-background.png',
        monochromeImage: './assets/icon/android-monochrome.png',
        backgroundColor: '#0A5131',
      },
      // The template asks for these; the app draws over nothing and reads no shared storage.
      blockedPermissions: [
        'android.permission.SYSTEM_ALERT_WINDOW',
        'android.permission.READ_EXTERNAL_STORAGE',
        'android.permission.WRITE_EXTERNAL_STORAGE',
      ],
      // Firebase's public client file; Android push goes through it. Never in the repository.
      ...(env.SPORTSPARK_GOOGLE_SERVICES_FILE
        ? { googleServicesFile: env.SPORTSPARK_GOOGLE_SERVICES_FILE }
        : {}),
      ...(hosts.length > 0
        ? {
            intentFilters: [
              {
                action: 'VIEW',
                autoVerify: true,
                // Only the link page: the host may also serve the staff dashboard.
                data: hosts.map((host) => ({ scheme: 'https', host, pathPrefix: LINK_PATH })),
                category: ['BROWSABLE', 'DEFAULT'],
              },
            ],
          }
        : {}),
    },
    extra: {
      environment,
      // The Expo project: builds, updates and push tokens belong to it.
      ...(projectId ? { eas: { projectId } } : {}),
      // Development default; Android emulators reach the host at http://10.0.2.2:3000/v1.
      apiBaseUrl:
        env.SPORTSPARK_API_BASE_URL ??
        (environment === 'development' ? 'http://localhost:3000/v1' : null),
      // Age after which shown data counts as stale (SCR-C-40). Pending DEC-032/DEC-033: unset means
      // the app shows the age of data but does not call it stale.
      staleDataThresholdMinutes: env.SPORTSPARK_STALE_DATA_THRESHOLD_MINUTES
        ? Number(env.SPORTSPARK_STALE_DATA_THRESHOLD_MINUTES)
        : null,
      // Organization whose public catalog signed-out visitors browse (deployment setting, SCR-C-07).
      organizationSlug: env.SPORTSPARK_ORGANIZATION_SLUG ?? null,
      // Approved placement fields (SCR-C-10). Pending DEC-051: unset until the operator approves them.
      placementFields: env.SPORTSPARK_PLACEMENT_FIELDS
        ? env.SPORTSPARK_PLACEMENT_FIELDS.split(',').map((f: string) => f.trim())
        : null,
      // Managed sign-in (§4.13, DEC-018): the identity provider's issuer and this app's public
      // client id there. Unset: the sign-in screen says sign-in is pending. No secret belongs here.
      auth: env.SPORTSPARK_AUTH_ISSUER
        ? {
            issuer: env.SPORTSPARK_AUTH_ISSUER,
            clientId: env.SPORTSPARK_AUTH_CLIENT_ID ?? null,
            audience: env.SPORTSPARK_AUTH_AUDIENCE ?? null,
            scope: env.SPORTSPARK_AUTH_SCOPE ?? null,
            bearer: env.SPORTSPARK_AUTH_BEARER ?? null,
          }
        : null,
      // The host of the links this app shares; null shares `sportspark://` links (SCR-C-39).
      linkHost: hosts[0] ?? null,
      verifiedLinkHosts: hosts,
      // Where "Update the app" leads (SPK-AT-027): the store page, or a TestFlight link.
      storeUrls: {
        ios: env.SPORTSPARK_IOS_STORE_URL ?? null,
        android: env.SPORTSPARK_ANDROID_STORE_URL ?? null,
      },
      // Phones this build can send notices to: Android only with its Firebase file.
      push: { android: !!env.SPORTSPARK_GOOGLE_SERVICES_FILE },
      // `demo` turns on demo mode (src/demo) in development builds: a parent sign-in with sample
      // data and a guided tour. Set by `pnpm demo --mobile` with the seeded accounts.
      appMode: env.SPORTSPARK_APP_MODE === 'demo' ? 'demo' : 'real',
      demoAccounts: env.SPORTSPARK_DEMO_ACCOUNTS ?? null,
      // How customers reach the facility for help (SCR-C-38): facility facts from the operator
      // (support coverage is DEC-015).
      supportContact: {
        phone: env.SPORTSPARK_SUPPORT_PHONE ?? null,
        email: env.SPORTSPARK_SUPPORT_EMAIL ?? null,
        hours: env.SPORTSPARK_SUPPORT_HOURS ?? null,
      },
      // The operator's privacy notice and terms (§4.14): links before the sign-in and under You.
      // Unset in a development build: no link is shown.
      documents: {
        privacy: env.SPORTSPARK_PRIVACY_URL ?? null,
        terms: env.SPORTSPARK_TERMS_URL ?? null,
      },
    },
  };
  const lanApi = environment === 'preview' && env.SPORTSPARK_API_BASE_URL?.startsWith('http://');
  return lanApi ? withLanApi(app) : app;
};
