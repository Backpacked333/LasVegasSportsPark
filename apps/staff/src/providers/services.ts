/**
 * Everything the dashboard needs from the outside world, injected once at the root so tests use
 * deterministic doubles (memory session store, manual connectivity, fake fetch, fixed clock).
 */
import type { FetchLike, KeyGenerator, SessionStore } from '@sportspark/api-client';
import { RefreshingSessionStore, defaultKeyGenerator } from '@sportspark/api-client';
import { createGotrueAccountService } from '../account/gotrue-account-service';
import { readConfig, type StaffConfig } from '../config/config';
import { browserConnectivity, type ConnectivitySource } from '../connectivity/sources';
import { BrowserSessionStore } from '../session/browser-session-store';
import { createDirectSignIn, type DirectSignIn } from '../session/direct-sign-in';
import {
  browserOidcPlatform,
  createManagedSignIn,
  type ManagedSignIn,
} from '../session/managed-sign-in';
import { browserTabs, type OtherTabs } from '../session/other-tabs';
import { apiCrashReporter, consoleCrashReporter, type CrashReporter } from './crash-report';
import { browserPreferences, type PreferenceStore } from './preferences';

export interface StaffServices {
  config: StaffConfig;
  sessionStore: SessionStore;
  connectivity: ConnectivitySource;
  fetch?: FetchLike;
  generateKey: KeyGenerator;
  now: () => Date;
  /** Where unexpected client failures are reported (console when absent). */
  crashReporter?: CrashReporter;
  /** Display preferences of this browser (theme, sidebar); in memory when absent. */
  preferences?: PreferenceStore;
  /** Managed sign-in at the identity provider; absent when the build names no provider (DEC-018). */
  managedSignIn?: ManagedSignIn | null;
  /** Sign-in on this site's own page instead (`VITE_SIGN_IN_PAGE=own`); never both. */
  directSignIn?: DirectSignIn | null;
  /** The other tabs of this browser, which sign out together; absent where there are none. */
  otherTabs?: OtherTabs | null;
}

/** How far the device clock may be from the API's before the dashboard follows the API's. */
export const FOLLOW_API_CLOCK_AFTER_MS = 2 * 60_000;

/**
 * "Now" for the dashboard: the device clock, unless the API's own clock (its `Date` header, the
 * injected clock) is more than two minutes away, as under the demo clock or on a device set wrong.
 * Screens compare the API's stored instants with this now, never with a clock the API does not
 * keep (management walkthrough issue 5). `observe` reads each response's `Date` header.
 */
export function apiFollowingClock(real: () => number = Date.now) {
  let skew = 0;
  return {
    now: (): Date => new Date(real() + skew),
    observe(response: Pick<Response, 'headers'>): void {
      const header = response.headers.get('Date');
      const at = header ? Date.parse(header) : Number.NaN;
      if (Number.isNaN(at)) return;
      const diff = at - real();
      skew = Math.abs(diff) > FOLLOW_API_CLOCK_AFTER_MS ? diff : 0;
    },
  };
}

export function createBrowserServices(): StaffServices {
  const config = readConfig();
  const clock = apiFollowingClock();
  const managedSignIn = config.auth
    ? createManagedSignIn(config.auth, {
        platform: browserOidcPlatform(clock.now),
        storage: window.sessionStorage,
        origin: window.location.origin,
        leave: (url) => window.location.assign(url),
      })
    : null;
  const otherTabs = browserTabs();
  const stored = new BrowserSessionStore(window.sessionStorage, otherTabs);
  const directSignIn = config.ownSignIn
    ? createDirectSignIn(
        createGotrueAccountService({
          url: config.ownSignIn.issuer,
          key: config.ownSignIn.publicKey,
          now: clock.now,
        }),
        stored,
        clock.now,
      )
    : null;
  const renewer = directSignIn ?? managedSignIn;
  return {
    config,
    // §4.13: with managed sign-in the bearer token is renewed shortly before it expires.
    sessionStore: renewer
      ? new RefreshingSessionStore(stored, (token) => renewer.renew(token), clock.now)
      : stored,
    connectivity: browserConnectivity,
    fetch: async (input, init) => {
      const response = await globalThis.fetch(input, init);
      clock.observe(response);
      return response;
    },
    generateKey: defaultKeyGenerator,
    now: clock.now,
    // §5.11: a build the staff use tells the API; a development server only the console.
    crashReporter: import.meta.env.PROD ? apiCrashReporter(config) : consoleCrashReporter,
    preferences: browserPreferences(),
    managedSignIn,
    directSignIn,
    otherTabs,
  };
}
