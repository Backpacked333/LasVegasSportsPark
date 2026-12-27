/**
 * Test harness for screens and components: real providers with deterministic services (memory
 * session store, manual connectivity, fake fetch from @sportspark/api-client/testing, fixed clock,
 * memory theme store, recorded haptics), inside the gesture-handler root and the bottom-sheet
 * provider the app's root layout has. No `MotionProvider`: motion counts as reduced in every test
 * (src/ui/motion.tsx).
 *
 *   const app = createTestApp({ routes: { 'GET /me/inbox': { status: 200, body: page } } });
 *   render(<InboxScreen />, { wrapper: app.wrapper });
 */
import { BottomSheetModalProvider } from '@gorhom/bottom-sheet';
import type { Session } from '@sportspark/api-client';
import { MemorySessionStore } from '@sportspark/api-client';
import {
  createFakeFetch,
  fakePermissions,
  sequentialKeys,
  type FakeHandler,
  type FakePermissionsOptions,
} from '@sportspark/api-client/testing';
import { QueryClient, focusManager, onlineManager } from '@tanstack/react-query';
import { act, waitFor } from '@testing-library/react-native';
import type { ReactNode } from 'react';
import { GestureHandlerRootView } from 'react-native-gesture-handler';
import type { AppConfig } from '../config/app-config';
import type { CardEntry } from '../features/money/cards/card-entry';
import { createManualSources, type Reachability } from '../connectivity/sources';
import { AppProviders, MUTATION_DEFAULTS } from '../providers/AppProviders';
import { RecordingHaptics } from '../providers/haptics';
import type { AppServices } from '../providers/services';
import type { DevicePush } from '../push/device-push';
import { MemoryPushChoiceStore, type PushChoice } from '../push/push-choice-store';
import { PushProvider } from '../push/PushProvider';
import { MemoryPersonFilterStore } from '../ui/person-filter-store';
import type { ThemeName } from '../ui/theme';
import { MemoryThemeStore } from '../ui/theme-preference';
import { ToastProvider } from '../ui/Toast';
import { MemoryKnownRecordStore } from '../session/known-record-store';
import type { ManagedSignIn } from '../session/managed-sign-in';

export const TEST_NOW = new Date('2026-10-24T12:00:00.000Z');
export const TEST_SESSION: Session = {
  token: 'test-token',
  expiresAt: null,
  accountId: '0192f1a0-0000-7000-8000-0000000000aa',
};

/**
 * `GET /v1/me/permissions` for a customer (K-05, K-12): no staff areas, no outright actions, and
 * every capability switch off, as the API starts (DEC-016). Override per test, e.g.
 * `routes: { 'GET /me/permissions': mePermissions({ enabled: ['memberships'] }) }`.
 */
export function mePermissions(options: FakePermissionsOptions = {}) {
  return {
    status: 200,
    body: fakePermissions({ principalKind: 'customer', areas: [], ...options }),
  };
}

/**
 * `GET /v1/payment-configuration` (SPK-PAY-007, §5.2). `test`: the API runs its stand-in provider,
 * as a development installation does (the default here); `page`: the provider's own card page;
 * `none`: no payment provider is selected.
 */
export const TEST_PAGE_ORIGIN = 'https://pay.example.test';
export function paymentConfiguration(entry: 'test' | 'page' | 'none') {
  return {
    status: 200,
    body: {
      cards: {
        accepted: entry !== 'none',
        entry: entry === 'none' ? null : entry === 'page' ? 'hosted_page' : 'test_token',
        publishableKey: null,
        pageOrigin: entry === 'page' ? TEST_PAGE_ORIGIN : null,
      },
    },
  };
}

export interface TestAppOptions {
  routes?: Record<string, FakeHandler>;
  /** `null` for a signed-out app. */
  session?: Session | null;
  reachable?: Reachability;
  config?: Partial<AppConfig>;
  now?: () => Date;
  /** The stored theme choice at launch (`'legends'` for Legends mode); none by default. */
  theme?: ThemeName | null;
  /** The remembered household "who" filter (a person id); "Everyone" by default. */
  personFilter?: string | null;
  /** The account id remembered as having a record; none by default, as on a first start. */
  knownRecord?: string | null;
  /** Mount the app's `ToastProvider` (as the root layout does), so toasts can be asserted. */
  toasts?: boolean;
  /** A managed sign-in double; absent as in a build that names no identity provider. */
  managedSignIn?: ManagedSignIn;
  /** The app in a browser (ADR-010); its session replaces the memory store. */
  browser?: NonNullable<AppServices['browser']>;
  /** The browser that shows a card page; absent: a test that opens one fails to open it. */
  cardEntry?: CardEntry;
  /** Notices on this phone (`src/push/testing.ts`); absent as in a build without them. */
  push?: DevicePush;
  /** The remembered choice about notices; none by default. */
  pushChoice?: PushChoice | null;
}

export function createTestApp(options: TestAppOptions = {}) {
  // A default for the permissions read (only screens that need it read it).
  const fake = createFakeFetch({
    'GET /me/permissions': mePermissions(),
    'GET /payment-configuration': paymentConfiguration('test'),
    ...options.routes,
  });
  // TanStack's managers are process-wide: start every test from the state it asks for.
  onlineManager.setOnline(options.reachable !== false);
  focusManager.setFocused(undefined);
  const sources = createManualSources(options.reachable ?? true);
  const sessionStore = new MemorySessionStore(
    options.session === undefined ? TEST_SESSION : options.session,
  );
  const themeStore = new MemoryThemeStore(options.theme ?? null);
  const personFilterStore = new MemoryPersonFilterStore(options.personFilter ?? null);
  const knownRecordStore = new MemoryKnownRecordStore(options.knownRecord ?? null);
  const pushChoiceStore = new MemoryPushChoiceStore(options.pushChoice ?? null);
  const haptics = new RecordingHaptics();
  const services: AppServices = {
    config: {
      apiBaseUrl: 'http://api.test/v1',
      appVersion: '0.1.0',
      platform: 'ios',
      staleDataThresholdMs: null,
      ...options.config,
    },
    sessionStore: options.browser?.session ?? sessionStore,
    knownRecordStore,
    connectivity: sources.connectivity,
    appState: sources.appState,
    fetch: fake.fetch,
    generateKey: sequentialKeys(),
    now: options.now ?? (() => TEST_NOW),
    themeStore,
    personFilterStore,
    haptics,
    ...(options.managedSignIn ? { managedSignIn: options.managedSignIn } : {}),
    ...(options.browser ? { browser: options.browser } : {}),
    cardEntry: options.cardEntry ?? {
      open: () => Promise.reject(new Error('This test opens no browser.')),
    },
    push: options.push ?? null,
    pushChoiceStore,
  };
  // No retries and no cache time in tests: each assertion sees the API's first answer.
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: { retry: false, gcTime: Infinity },
      mutations: { ...MUTATION_DEFAULTS, gcTime: Infinity },
    },
  });
  function wrapper({ children }: { children: ReactNode }) {
    return (
      <GestureHandlerRootView style={{ flex: 1 }}>
        <AppProviders services={services} queryClient={queryClient}>
          <PushProvider>
            <BottomSheetModalProvider>
              {options.toasts ? <ToastProvider>{children}</ToastProvider> : children}
            </BottomSheetModalProvider>
          </PushProvider>
        </AppProviders>
      </GestureHandlerRootView>
    );
  }
  return {
    services,
    fake,
    sources,
    sessionStore,
    themeStore,
    personFilterStore,
    knownRecordStore,
    pushChoiceStore,
    haptics,
    queryClient,
    wrapper,
  };
}

/**
 * Makes the next `times` requests of `method` to a URL matching `url` reach the fake API (recorded
 * and answered there, as the API would commit them) and then lose the answer: fetch rejects with
 * the `TypeError` React Native's fetch raises when the connection drops while it waits for the
 * response. The client reports NETWORK_UNAVAILABLE (`kind: 'network'`): the request was sent, so
 * the outcome is unknown, exactly as after a timeout (§4.9, SPK-PAY-007). Call it before rendering.
 */
export function dropAnswers(
  app: { services: AppServices },
  method: string,
  url: RegExp,
  times = 1,
) {
  const answer = app.services.fetch;
  if (!answer) throw new Error('The test app has no fake fetch.');
  let left = times;
  app.services.fetch = async (input, init) => {
    if (left > 0 && (init.method ?? 'GET').toUpperCase() === method && url.test(input)) {
      left -= 1;
      await answer(input, init);
      throw new TypeError('Network request failed');
    }
    return answer(input, init);
  };
}

/**
 * Waits until `query()` finds nothing (`screen.queryByTestId(...)`, `within(row).queryByRole(...)`).
 * Use it instead of `waitFor(() => expect(query()).toBeNull())`: every failing poll of that
 * assertion prints the element it found, React fiber included, which on a full screen takes seconds
 * per poll, so the wait can outlast its limit on a loaded machine although the screen is correct.
 * This fails each poll with a short message instead.
 */
export async function waitForAbsent(query: () => unknown, what = 'The element'): Promise<void> {
  await waitFor(() => {
    if (query() !== null) throw new Error(`${what} is still shown.`);
  });
}

/**
 * Waits until no query or command is in flight and the screen shows it, so no update lands after
 * the test and what the test presses next is in the state the cache is in.
 *
 * An idle cache is not yet an idle screen. TanStack Query stores an answer at once but hands it to
 * the components watching the query in a timer task of its own (`notifyManager`, a zero timeout),
 * and only then does React render it. Until that task has run the cache says "nothing in flight"
 * while the screen still shows the read as running: a button that is busy during the read is still
 * disabled, and a press on it does nothing (the intermittent "Check again" failures of the
 * contribution screen tests). So after the cache is idle this lets the due timer tasks run and
 * React render, inside `act`, and repeats until a whole pass went by without any query or command
 * changing state: a render may itself start a read.
 */
export async function settleQueries(queryClient: QueryClient): Promise<void> {
  // Every change of a query's or a command's state (a fetch started, an answer stored, ...).
  let stateChanges = 0;
  const count = (event: { type: string }) => {
    if (event.type === 'updated') stateChanges += 1;
  };
  const stop = [
    queryClient.getQueryCache().subscribe(count),
    queryClient.getMutationCache().subscribe(count),
  ];
  const idle = () => queryClient.isFetching() + queryClient.isMutating() === 0;
  try {
    for (;;) {
      await waitFor(() => expect(idle()).toBe(true));
      const seen = stateChanges;
      await act(async () => {
        await dueTimerTasks();
      });
      if (idle() && stateChanges === seen) return;
    }
  } finally {
    for (const unsubscribe of stop) unsubscribe();
  }
}

/**
 * Resolves after the timer tasks that are due now have run: with real timers a zero timeout set
 * after them (timers of one delay run in the order they were set); with Jest's fake timers, which
 * a real timeout would never leave, the due timers are run without moving the clock.
 */
function dueTimerTasks(): Promise<void> {
  const fake =
    (setTimeout as { _isMockFunction?: boolean })._isMockFunction === true ||
    Object.prototype.hasOwnProperty.call(setTimeout, 'clock');
  if (fake) {
    jest.advanceTimersByTime(0);
    return Promise.resolve();
  }
  return new Promise((resolve) => setTimeout(resolve, 0));
}
