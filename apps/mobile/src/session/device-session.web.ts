/**
 * How the app in a browser keeps its session and signs in (ADR-010; SPK-UX-001 as PA-23 proposes,
 * §4.13): the access token in memory, what renews it in a cookie no script can read. Metro picks
 * this file on the web only.
 *
 * A development build that names no sign-in service is the preview (`pnpm demo --web`): it keeps its
 * session in `sessionStorage`. `__DEV__` is `false` in a release, Metro folds the conditional before
 * collecting dependencies, and the preview's storage is not in the bundle
 * (scripts/check-release-bundle.mjs).
 */
import { MemorySessionStore } from '@sportspark/api-client';
import type { AppConfig } from '../config/app-config';
import { BrowserSession } from './browser/browser-session';
import { createBrowserSignIn } from './browser/browser-sign-in';
import { browserEnvironment, browserPage } from './browser/environment';
import { createWebSessionApi } from './browser/web-session-api';
import type { DeviceSession } from './device-session';
import { deviceOidcPlatform } from './managed-sign-in';
import type * as PreviewModule from './secure-session-store.web';

const previewStore = __DEV__
  ? // eslint-disable-next-line @typescript-eslint/no-require-imports -- must stay a conditional require so release bundles drop the module
    () => new (require('./secure-session-store.web') as typeof PreviewModule).SecureSessionStore()
  : null;

export function createDeviceSession(config: AppConfig, now: () => Date): DeviceSession {
  if (!config.auth) return { sessionStore: previewStore?.() ?? new MemorySessionStore() };
  const session = new BrowserSession(
    createWebSessionApi({
      baseUrl: config.apiBaseUrl,
      clientInfo: { app: 'mobile', platform: config.platform, version: config.appVersion },
      now,
    }),
    browserEnvironment(now),
  );
  globalThis.addEventListener?.('pageshow', (event) => {
    if (event.persisted) void session.shownAgain();
  });
  const signIn = createBrowserSignIn(config.auth, {
    platform: deviceOidcPlatform(now),
    page: browserPage,
    session,
  });
  return { sessionStore: session, browser: { signIn, session } };
}
