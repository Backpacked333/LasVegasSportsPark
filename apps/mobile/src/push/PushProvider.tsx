/**
 * Notices on this phone, for the signed-in account (SPK-UX-001 "Push notification registration and
 * preferences", SPK-COMMS-003, SPK-COMMS-007, SPK-IAM-006, §4.13, DEC-061).
 *
 * - Nothing is asked until the person says "Turn on notices" (`PushInvite`, Preferences); the
 *   phone's own question comes after that, and its answer is only recorded by the phone.
 * - Once on, this install is registered (`POST /v1/me/push-devices`) when the app starts, when the
 *   phone replaces its token, and after a failure when the app comes back or the connection does.
 *   The API keeps one registration per token, and moves it when another account registers it.
 * - Signing out stops it: the registration is ended while the session still works, and this
 *   install is told to forget its token, which also covers signing out with no connection and a
 *   session that ended by itself. A phone nobody is signed in on shows no notices. Turning
 *   notices off tells the phone the same way.
 * - A notice that arrives while the app is open refreshes the inbox and its badge.
 */
import { ApiError, type Schema } from '@sportspark/api-client';
import { useQueryClient } from '@tanstack/react-query';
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
import { UNREAD_COUNT_KEY } from '../api/inbox-unread';
import { useApp, useConnectivity } from '../providers/AppProviders';
import type { PushPermissionStatus } from './device-push';
import type { PushChoice } from './push-choice-store';

type PushDevice = Schema<'PushDevice'>;

export const PUSH_DEVICES_KEY = ['api', '/me/push-devices'] as const;

export interface PushState {
  /** What the phone allows; `null` until read, 'unavailable' in a build without notices. */
  status: PushPermissionStatus | null;
  /** The signed-in account's choice on this phone; `null` when it was never asked. */
  choice: 'on' | 'off' | null;
  /** This phone's registration for the signed-in account, once the API confirmed it. */
  device: PushDevice | null;
  /** Turning on or off is under way. */
  busy: boolean;
  /** The last registration did not work: the phone gave no token, or the API's answer. */
  failure: { error: ApiError | null } | null;
  /** Asks the phone if it must be asked, then registers this install. */
  turnOn(): Promise<void>;
  /** Stops notices to this phone and remembers it. Rejects when the API could not be told. */
  turnOff(): Promise<void>;
  /** "Not now": not asked again on its own; Preferences still offers it. */
  decline(): void;
  /** Registers again after a failure. */
  retry(): void;
}

const OFF: PushState = {
  status: 'unavailable',
  choice: null,
  device: null,
  busy: false,
  failure: null,
  turnOn: async () => undefined,
  turnOff: async () => undefined,
  decline: () => undefined,
  retry: () => undefined,
};

const PushContext = createContext<PushState>(OFF);

export function usePush(): PushState {
  return useContext(PushContext);
}

export function PushProvider({ children }: { children: ReactNode }) {
  const { services, api, session, beforeSignOut } = useApp();
  const offline = useConnectivity().reachable === false;
  const queryClient = useQueryClient();
  const push = services.push ?? null;
  const accountId = session.session?.accountId ?? null;
  const signedIn = session.status === 'signed_in';
  const token = session.session?.token ?? null;

  const [status, setStatus] = useState<PushPermissionStatus | null>(push ? null : 'unavailable');
  const [stored, setStored] = useState<PushChoice | null>(
    () => services.pushChoiceStore?.read() ?? null,
  );
  const [device, setDevice] = useState<PushDevice | null>(null);
  const [failure, setFailure] = useState<PushState['failure']>(null);
  const [busy, setBusy] = useState(false);
  /** Raised to register again: the app came back, the token changed, "Try again". */
  const [round, setRound] = useState(0);
  const again = useCallback(() => setRound((r) => r + 1), []);

  const choice =
    stored && signedIn && stored.accountId === accountId ? (stored.on ? 'on' : 'off') : null;
  const choose = useCallback(
    (on: boolean) => {
      services.pushChoiceStore?.write({ on, accountId });
      setStored({ on, accountId });
    },
    [services.pushChoiceStore, accountId],
  );

  // Registering and forgetting never overlap: signing in again right after signing out waits.
  const work = useRef<Promise<unknown>>(Promise.resolve());
  const inTurn = useCallback(<T,>(task: () => Promise<T>): Promise<T> => {
    const next = work.current.then(task, task);
    work.current = next.catch(() => undefined);
    return next;
  }, []);

  /** This install's registration, for the session it was made in. */
  const registered = useRef<{ device: PushDevice; session: string; round: number } | null>(null);

  // The phone's setting can change in its own settings app: read again on return, which is also
  // when a registration that did not work is tried again.
  useEffect(() => {
    if (!push) return;
    let active = true;
    const read = () =>
      void push.status().then((s) => {
        if (active) setStatus(s);
      });
    read();
    const stop = services.appState.subscribe((foreground) => {
      if (!foreground) return;
      read();
      if (registered.current === null) again();
    });
    return () => {
      active = false;
      stop();
    };
  }, [push, services.appState, again]);

  useEffect(() => push?.onTokenChange(again), [push, again]);
  useEffect(
    () =>
      push?.onReceived(() => {
        void queryClient.invalidateQueries({ queryKey: ['api', '/me/inbox'] });
        void queryClient.invalidateQueries({ queryKey: UNREAD_COUNT_KEY });
      }),
    [push, queryClient],
  );

  useEffect(() => {
    if (!push || session.status === 'loading') return;
    if (token === null) {
      registered.current = null;
      setDevice(null);
      setFailure(null);
      if (status === 'granted') void inTurn(() => push.forget());
      return;
    }
    if (status !== 'granted' || choice !== 'on' || offline) return;
    let active = true;
    void inTurn(async () => {
      const known = registered.current;
      if (!active || (known?.session === token && known.round === round)) return;
      const pushToken = await push.token();
      if (!active) return;
      if (pushToken === null) {
        setFailure({ error: null });
        return;
      }
      try {
        const next = await api.post('/me/push-devices', {
          body: {
            platform: services.config.platform,
            token: pushToken,
            appVersion: services.config.appVersion,
          },
          intent: api.newIntent(),
        });
        // Kept even when this pass was overtaken: signing out has to end it.
        registered.current = { device: next, session: token, round };
        setDevice(next);
        setFailure(null);
        void queryClient.invalidateQueries({ queryKey: PUSH_DEVICES_KEY });
      } catch (error) {
        if (active) setFailure({ error: error instanceof ApiError ? error : null });
      }
    });
    return () => {
      active = false;
    };
  }, [
    push,
    session.status,
    token,
    status,
    choice,
    offline,
    round,
    api,
    inTurn,
    queryClient,
    services.config.platform,
    services.config.appVersion,
  ]);

  const end = useCallback(
    async (reason: string) => {
      const known = registered.current?.device;
      if (!known) return;
      const revoke = (expectedRevision: number) =>
        api.post('/me/push-devices/{id}/revoke', {
          path: { id: known.id },
          body: { reason, expectedRevision },
          intent: api.newIntent(),
        });
      try {
        await revoke(known.revision);
      } catch (error) {
        if (!(error instanceof ApiError) || error.code !== 'STALE_REVISION') throw error;
        // Changed since, for example stopped from another phone: ended unless it still is active.
        const { devices } = await api.get('/me/push-devices');
        const now = devices.find((d) => d.id === known.id);
        if (now?.status === 'active') await revoke(now.revision);
      }
      registered.current = null;
    },
    [api],
  );

  useEffect(
    () => (push ? beforeSignOut(() => inTurn(() => end('Signed out on this phone'))) : undefined),
    [push, beforeSignOut, inTurn, end],
  );

  const turnOn = useCallback(async () => {
    if (!push) return;
    setBusy(true);
    try {
      const answer = await push.request();
      setStatus(answer);
      if (answer === 'granted') {
        choose(true);
        again();
      }
    } finally {
      setBusy(false);
    }
  }, [push, choose, again]);

  const turnOff = useCallback(async () => {
    setBusy(true);
    try {
      await inTurn(async () => {
        await end('Turned off in the app');
        // Also when this start has no registration to end: an earlier one may still be there.
        await push?.forget();
      });
      choose(false);
      setDevice(null);
      setFailure(null);
      void queryClient.invalidateQueries({ queryKey: PUSH_DEVICES_KEY });
    } finally {
      setBusy(false);
    }
  }, [push, inTurn, end, choose, queryClient]);

  const decline = useCallback(() => choose(false), [choose]);

  const value = useMemo<PushState>(
    () => ({
      status,
      choice,
      device,
      busy,
      failure,
      turnOn,
      turnOff,
      decline,
      retry: again,
    }),
    [status, choice, device, busy, failure, turnOn, turnOff, decline, again],
  );
  return <PushContext.Provider value={value}>{children}</PushContext.Provider>;
}
