/**
 * Root providers: session (§4.13), the typed API client (§4.8 to §4.10), connectivity and
 * foreground refresh (SPK-UX-001, SCR-C-40), the TanStack Query data layer, and the theme in use
 * (classic or Legends mode, `ui/ThemeProvider`).
 */
import {
  ApiError,
  PERMISSIONS_QUERY_PREFIX,
  apiQueryKey,
  createApiClient,
  type ApiClient,
  type ApiResponse,
  type Schema,
  type Session,
  type UpdateRequiredError,
} from '@sportspark/api-client';
import {
  QueryClient,
  QueryClientProvider,
  focusManager,
  onlineManager,
} from '@tanstack/react-query';
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import type { Reachability } from '../connectivity/sources';
import { linkSecretsFollowSession, linkSecretsSessionExpired } from '../links/link-secrets';
import { personalMemoryFollowsSession } from '../session/personal-memory';
import { PersonFilterProvider } from '../ui/PersonFilter';
import { ThemeProvider } from '../ui/ThemeProvider';
import type { AppServices } from './services';

export type SessionStatus = 'loading' | 'signed_out' | 'signed_in';

export interface SessionState {
  status: SessionStatus;
  session: Session | null;
  /** The API rejected the stored session (expired or revoked); the user must sign in again. */
  expired: boolean;
  /**
   * Signed out as far as this page knows, because nobody could be asked (ADR-010: the app in a
   * browser finds out from the API). It is asked again until there is an answer.
   */
  undecided?: boolean;
}

export interface AppContextValue {
  services: AppServices;
  api: ApiClient;
  session: SessionState;
  /**
   * Starts a session. `known.me` is the account as `GET /v1/me` just answered it for this session
   * (managed sign-in reads it first), so the gate for accounts with no record knows it at once.
   */
  signIn(session: Session, known?: { me: ApiResponse<Schema<'Me'>> }): Promise<void>;
  signOut(): Promise<void>;
  /**
   * `GET /v1/me` last answered this account with a person (`session/known-record-store`). False
   * means it said there is none, or that nothing is known.
   */
  recordKnown: boolean;
  /** Remembers what `GET /v1/me` just answered for the signed-in account. */
  rememberRecord(hasRecord: boolean): void;
  /**
   * Registers what has to be told to the API while the session still works; `signOut` runs it
   * first, for at most `SIGN_OUT_GRACE_MS`, and signs out whatever comes of it. Returns the way
   * to take it back.
   */
  beforeSignOut(task: () => Promise<unknown>): () => void;
  /** Set when the API says this build is below the minimum supported version (SCR-C-39). */
  updateRequired: UpdateRequiredError | null;
}

export interface ConnectivityState {
  /** `null` until the first reading; never shown as offline. */
  reachable: Reachability;
}

const AppContext = createContext<AppContextValue | null>(null);
const ConnectivityContext = createContext<ConnectivityState>({ reachable: null });

/**
 * R3-SCREEN-STATES-01 (§4.15, journeys.md section 3 "never pretend a queued action is committed"):
 * a command is never retried by the data layer and never paused while the device is offline to be
 * sent by itself on reconnection (TanStack's default `networkMode: 'online'` would do both). A
 * command sent offline fails at once and its failure view says what is known; the failure views'
 * retry controls are disabled while offline.
 */
export const MUTATION_DEFAULTS = { retry: false, networkMode: 'always' } as const;

/** How long signing out waits for `beforeSignOut` tasks; without a connection they fail at once. */
export const SIGN_OUT_GRACE_MS = 4_000;

/** How often a page in a browser asks again whether somebody is signed in, after an outage. */
export const UNDECIDED_RETRY_MS = 10_000;

/** Resolves when every task has ended, however it ended, or after `ms`. */
async function settledWithin(tasks: Promise<unknown>[], ms: number): Promise<void> {
  if (tasks.length === 0) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, ms);
  });
  await Promise.race([Promise.allSettled(tasks), late]);
  clearTimeout(timer);
}

/** What is kept in memory for one person changes hands, or goes, before any screen sees the session. */
function followSession(session: Session | null): void {
  linkSecretsFollowSession(session);
  personalMemoryFollowsSession(session);
}

export function createQueryClient(): QueryClient {
  return new QueryClient({
    defaultOptions: {
      queries: {
        // Retry only what the error contract says is retryable; never retry a denial or a 404.
        retry: (failureCount, error) =>
          error instanceof ApiError && error.retryable && failureCount < 2,
        staleTime: 30_000,
        refetchOnWindowFocus: true,
        refetchOnReconnect: true,
      },
      mutations: MUTATION_DEFAULTS,
    },
  });
}

export interface AppProvidersProps {
  services: AppServices;
  queryClient?: QueryClient;
  children: ReactNode;
}

export function AppProviders({ services, queryClient, children }: AppProvidersProps) {
  const client = useMemo(() => queryClient ?? createQueryClient(), [queryClient]);
  const [session, setSession] = useState<SessionState>({
    status: 'loading',
    session: null,
    expired: false,
  });
  const [updateRequired, setUpdateRequired] = useState<UpdateRequiredError | null>(null);
  const records = services.knownRecordStore;
  const [knownRecord, setKnownRecordState] = useState<string | null>(() => records?.read() ?? null);
  const setKnownRecord = useCallback(
    (accountId: string | null) => {
      records?.write(accountId);
      setKnownRecordState(accountId);
    },
    [records],
  );
  const [reachable, setReachable] = useState<Reachability>(null);

  useEffect(() => {
    let active = true;
    services.sessionStore
      .load()
      .then((loaded) => {
        if (!active) return;
        // A link opened while the stored session was loading belongs to whoever it is.
        followSession(loaded);
        setSession({
          status: loaded ? 'signed_in' : 'signed_out',
          session: loaded,
          expired: false,
          undecided: services.browser?.session.undecided ?? false,
        });
      })
      .catch(() => {
        if (!active) return;
        followSession(null);
        setSession({ status: 'signed_out', session: null, expired: false });
      });
    return () => {
      active = false;
    };
  }, [services.sessionStore, services.browser]);

  const browserSession = services.browser?.session;
  useEffect(
    () =>
      // The app in a browser: another tab signed in or out, or an answer came after an outage.
      browserSession?.subscribe((change) => {
        if (change.kind === 'ended') linkSecretsSessionExpired();
        else followSession(change.kind === 'signed_in' ? change.session : null);
        client.clear();
        setKnownRecord(null);
        setSession(
          change.kind === 'signed_in'
            ? { status: 'signed_in', session: change.session, expired: false }
            : { status: 'signed_out', session: null, expired: change.kind === 'ended' },
        );
      }),
    [browserSession, client, setKnownRecord],
  );
  const undecided = session.undecided === true;
  useEffect(() => {
    if (!undecided || !browserSession || reachable === false) return;
    const timer = setInterval(() => void browserSession.retry(), UNDECIDED_RETRY_MS);
    return () => clearInterval(timer);
  }, [undecided, browserSession, reachable]);

  const api = useMemo(
    () =>
      createApiClient({
        baseUrl: services.config.apiBaseUrl,
        session: services.sessionStore,
        clientInfo: {
          app: 'mobile',
          platform: services.config.platform,
          version: services.config.appVersion,
        },
        fetch: services.fetch,
        generateKey: services.generateKey,
        now: services.now,
        // The first answer is kept: the gate never lifts in this session, and the app under it
        // keeps reading (polls, foreground refetches), so every later 426 would otherwise replace
        // the error and the update screen would be announced again with a new reference
        // (SPK-UX-009, R4-CLIENTS-A11Y-COPY-04: announced once).
        onUpdateRequired: (error) => setUpdateRequired((current) => current ?? error),
        onAuthenticationRequired: () => {
          // Session expiry and recovery (§4.13): drop the secret and keep nothing cached for the
          // user. Link secrets are no longer offered, but wait for the same account to sign in
          // again (NA-04); another account never gets them (R3-SECURITY-07).
          linkSecretsSessionExpired();
          void services.sessionStore.clear().finally(() => {
            client.clear();
            setKnownRecord(null);
            setSession({ status: 'signed_out', session: null, expired: true });
          });
        },
        // A command refused because its capability is turned off (K-12): re-read the switches so
        // every CapabilityGate shows them as they are now (DEC-016).
        onCapabilityDisabled: () => {
          void client.invalidateQueries({ queryKey: PERMISSIONS_QUERY_PREFIX });
        },
      }),
    [services, client, setKnownRecord],
  );

  // Connectivity drives the banner and pauses queries while offline (TanStack onlineManager); a
  // query paused offline resumes on reconnect and keeps showing its last data meanwhile.
  useEffect(() => {
    let active = true;
    const apply = (r: Reachability) => {
      if (!active) return;
      setReachable(r);
      onlineManager.setOnline(r !== false);
    };
    void services.connectivity.current().then(apply);
    const unsubscribe = services.connectivity.subscribe(apply);
    return () => {
      active = false;
      unsubscribe();
    };
  }, [services.connectivity]);

  // Foreground refresh (SPK-UX-001): coming back to the app refetches what is on screen, which is
  // how an interrupted registration or payment is found and shown in its current state.
  useEffect(() => {
    focusManager.setEventListener((handleFocus) => services.appState.subscribe(handleFocus));
  }, [services.appState]);

  const signIn = useCallback(
    async (next: Session, known?: { me: ApiResponse<Schema<'Me'>> }) => {
      await services.sessionStore.save(next);
      // Another account's link secrets are dropped; one opened while signed out is now theirs.
      followSession(next);
      client.clear();
      if (known) client.setQueryData(apiQueryKey('/me', {}), known.me);
      setKnownRecord(null);
      setSession({ status: 'signed_in', session: next, expired: false });
    },
    [services.sessionStore, client, setKnownRecord],
  );

  const leaving = useRef(new Set<() => Promise<unknown>>());
  const beforeSignOut = useCallback((task: () => Promise<unknown>) => {
    leaving.current.add(task);
    return () => {
      leaving.current.delete(task);
    };
  }, []);

  const signOut = useCallback(async () => {
    // The next person on this device never sees this account's claim or invitation codes
    // (R3-SECURITY-07): dropped first, whatever the store answers.
    followSession(null);
    await settledWithin(
      [...leaving.current].map((task) => task()),
      SIGN_OUT_GRACE_MS,
    );
    await services.sessionStore.clear();
    client.clear();
    // Together with the session, never before it: the gate would remember the account again.
    setKnownRecord(null);
    setSession({ status: 'signed_out', session: null, expired: false });
  }, [services.sessionStore, client, setKnownRecord]);

  const accountId = session.session?.accountId ?? null;
  const recordKnown = accountId !== null && knownRecord === accountId;
  const rememberRecord = useCallback(
    (hasRecord: boolean) => {
      if (accountId === null) return;
      if (hasRecord && knownRecord !== accountId) setKnownRecord(accountId);
      if (!hasRecord && knownRecord === accountId) setKnownRecord(null);
    },
    [accountId, knownRecord, setKnownRecord],
  );

  const value = useMemo<AppContextValue>(
    () => ({
      services,
      api,
      session,
      signIn,
      signOut,
      beforeSignOut,
      recordKnown,
      rememberRecord,
      updateRequired,
    }),
    [
      services,
      api,
      session,
      signIn,
      signOut,
      beforeSignOut,
      recordKnown,
      rememberRecord,
      updateRequired,
    ],
  );

  return (
    <QueryClientProvider client={client}>
      <AppContext.Provider value={value}>
        <ConnectivityContext.Provider value={{ reachable }}>
          <ThemeProvider store={services.themeStore}>
            {/* The household "who" filter, shared by Home, Calendar and Explore (ui/PersonFilter). */}
            <PersonFilterProvider store={services.personFilterStore}>
              {children}
            </PersonFilterProvider>
          </ThemeProvider>
        </ConnectivityContext.Provider>
      </AppContext.Provider>
    </QueryClientProvider>
  );
}

export function useApp(): AppContextValue {
  const value = useContext(AppContext);
  if (!value) throw new Error('useApp must be used inside <AppProviders>');
  return value;
}

export function useApi(): ApiClient {
  return useApp().api;
}

export function useConnectivity(): ConnectivityState {
  return useContext(ConnectivityContext);
}

/**
 * The injected clock, read on every render and re-read every `refreshMs`, so "updated <time>"
 * stays current on screen and is deterministic in tests.
 */
export function useNow(refreshMs = 30_000): Date {
  const { services } = useApp();
  const [, setTick] = useState(0);
  useEffect(() => {
    const id = setInterval(() => setTick((t) => t + 1), refreshMs);
    return () => clearInterval(id);
  }, [refreshMs]);
  return services.now();
}
