/**
 * Everything the dashboard needs from the outside world, injected once at the root so tests use
 * deterministic doubles (memory session store, manual connectivity, fake fetch, fixed clock).
 */
import type { FetchLike, KeyGenerator, SessionStore } from '@sportspark/api-client';
import { defaultKeyGenerator } from '@sportspark/api-client';
import { readConfig, type StaffConfig } from '../config/config';
import { browserConnectivity, type ConnectivitySource } from '../connectivity/sources';
import { BrowserSessionStore } from '../session/browser-session-store';
import { consoleCrashReporter, type CrashReporter } from './crash-report';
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
  const clock = apiFollowingClock();
  return {
    config: readConfig(),
    sessionStore: new BrowserSessionStore(),
    connectivity: browserConnectivity,
    fetch: async (input, init) => {
      const response = await globalThis.fetch(input, init);
      clock.observe(response);
      return response;
    },
    generateKey: defaultKeyGenerator,
    now: clock.now,
    crashReporter: consoleCrashReporter,
    preferences: browserPreferences(),
  };
}
