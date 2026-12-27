/**
 * Everything the app needs from the outside world, injected once at the root so tests replace it
 * with deterministic doubles (memory session store, manual connectivity, fake fetch, fixed clock,
 * recorded haptics).
 */
import {
  RefreshingSessionStore,
  type FetchLike,
  type KeyGenerator,
  type SessionStore,
} from '@sportspark/api-client';
import { randomUUID } from 'expo-crypto';
import { readAppConfig, type AppConfig } from '../config/app-config';
import {
  createManagedSignIn,
  deviceOidcPlatform,
  openDeviceAuthSession,
  type ManagedSignIn,
} from '../session/managed-sign-in';
import { SecureKnownRecordStore, type KnownRecordStore } from '../session/known-record-store';
import { openRoute } from '../navigation/RouteNote';
import type { CardEntry } from '../features/money/cards/card-entry';
import type { DevicePush } from '../push/device-push';
import { createExpoPush } from '../push/expo-push';
import { SecurePushChoiceStore, type PushChoiceStore } from '../push/push-choice-store';
import { SecureSessionStore } from '../session/secure-session-store';
import { SecurePersonFilterStore, type PersonFilterStore } from '../ui/person-filter-store';
import { SecureThemeStore } from '../ui/secure-theme-store';
import type { ThemePreferenceStore } from '../ui/theme-preference';
import { consoleCrashReporter, type CrashReporter } from './crash-report';
import { platformHaptics, type Haptics } from './haptics';
import { apiCrashReporter, SecureReportQueueStore } from './report-queue';
import {
  expoNetworkSource,
  reactNativeAppStateSource,
  type AppStateSource,
  type ConnectivitySource,
} from '../connectivity/sources';

export interface AppServices {
  config: AppConfig;
  sessionStore: SessionStore;
  /** Which account is known to have a record (absent: nothing is remembered). */
  knownRecordStore?: KnownRecordStore;
  connectivity: ConnectivitySource;
  appState: AppStateSource;
  /** Defaults to the platform fetch. */
  fetch?: FetchLike;
  /** Secure random idempotency keys (React Native has no `crypto.randomUUID`). */
  generateKey: KeyGenerator;
  now: () => Date;
  /** Where unexpected failures are reported (console when absent). */
  crashReporter?: CrashReporter;
  /** Where the Legends mode choice is kept (absent: it lasts until the app closes). */
  themeStore?: ThemePreferenceStore;
  /** Where the household "who" filter is remembered (absent: until the app closes). */
  personFilterStore?: PersonFilterStore;
  /** Selection, impact and outcome haptics (ADR-008): the device's engine, silent on the web. */
  haptics: Haptics;
  /** Managed sign-in at the identity provider; absent when the build names no provider (DEC-018). */
  managedSignIn?: ManagedSignIn | null;
  /** Shows the payment provider's page; the system browser when absent (SPK-PAY-007). */
  cardEntry?: CardEntry;
  /** Notices on this phone (DEC-061); absent where this build cannot receive them. */
  push?: DevicePush | null;
  /** What the account chose about notices on this phone (absent: until the app closes). */
  pushChoiceStore?: PushChoiceStore;
}

export function createDeviceServices(): AppServices {
  const config = readAppConfig();
  const now = () => new Date();
  const managedSignIn = config.auth
    ? createManagedSignIn(config.auth, {
        platform: deviceOidcPlatform(now),
        openAuthSession: openDeviceAuthSession,
      })
    : null;
  const stored = new SecureSessionStore();
  return {
    config,
    // §4.13: with managed sign-in the bearer token is renewed shortly before it expires.
    sessionStore: managedSignIn
      ? new RefreshingSessionStore(stored, (token) => managedSignIn.renew(token), now)
      : stored,
    knownRecordStore: new SecureKnownRecordStore(),
    connectivity: expoNetworkSource,
    appState: reactNativeAppStateSource,
    generateKey: randomUUID,
    now,
    // §5.11: a build families install tells the API; a development build only the console.
    crashReporter: __DEV__
      ? consoleCrashReporter
      : apiCrashReporter({ config, store: new SecureReportQueueStore(), route: openRoute }),
    themeStore: new SecureThemeStore(),
    personFilterStore: new SecurePersonFilterStore(),
    haptics: platformHaptics(),
    managedSignIn,
    push:
      config.pushProjectId && config.platform !== 'web'
        ? createExpoPush(config.pushProjectId, config.platform)
        : null,
    pushChoiceStore: new SecurePushChoiceStore(),
  };
}
