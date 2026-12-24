/**
 * Several independent commands on one screen (one per person, per check-in, per fee submission),
 * each its own user intent (§4.9): a retry of the same input reuses that intent's idempotency key
 * (a double click or a retry after a timeout never records twice); changed input, or a confirmed
 * success, starts a new intent. Every outcome is kept per key so partial completion is shown per
 * record (SPK-UX-008). The key is kept and ended exactly as in `useApiCommand`
 * (`CommandIntentTracker.failed`, which keeps it after IDEMPOTENCY_OUTCOME_UNAVAILABLE), decided
 * on the failure itself: a failure that is not the client's typed error (the request may still
 * have been sent) keeps the key, even though it is shown as UNEXPECTED_RESPONSE. After an answer
 * that may have taken effect the `invalidate` queries are read again, as after a success.
 * `resend(key)` is that key's "Try again": exactly the request last sent under it (same body, so
 * the same idempotency key), never one rebuilt from the records read again since, where a
 * committed command already shows the next revision.
 */
import {
  ApiError,
  mayHaveTakenEffect,
  mustNotCreateAgain,
  type CommandIntentTracker,
  type CommandMethod,
  type PathsWithMethod,
  type ResponseBody,
} from '@sportspark/api-client';
import { useQueryClient } from '@tanstack/react-query';
import { useCallback, useMemo, useRef, useState } from 'react';
import type { CommandRequest } from '../../api/useApiCommand';
import { useApi } from '../../providers/AppProviders';

export type KeyedStatus = 'idle' | 'pending' | 'success' | 'error';

export interface KeyedOutcome {
  status: KeyedStatus;
  data?: unknown;
  error?: ApiError;
}

const IDLE: KeyedOutcome = { status: 'idle' };

export function useKeyedCommands(options: { invalidate?: readonly (readonly unknown[])[] } = {}) {
  const api = useApi();
  const queryClient = useQueryClient();
  const trackers = useRef(new Map<string, CommandIntentTracker>());
  const sent = useRef(new Map<string, { method: CommandMethod; path: string; request: unknown }>());
  const [outcomes, setOutcomes] = useState<Record<string, KeyedOutcome>>({});
  const invalidate = options.invalidate;

  const run = useCallback(
    async <M extends CommandMethod, P extends PathsWithMethod<M>>(
      key: string,
      method: M,
      path: P,
      request: CommandRequest<M, P>,
    ): Promise<ResponseBody<P, M> | undefined> => {
      let tracker = trackers.current.get(key);
      if (!tracker) {
        tracker = api.intentTracker();
        trackers.current.set(key, tracker);
      }
      const intent = tracker.current(request);
      sent.current.set(key, { method, path, request });
      setOutcomes((prev) => ({ ...prev, [key]: { status: 'pending' } }));
      try {
        const send = api[method] as unknown as (
          path: P,
          options: object,
        ) => Promise<ResponseBody<P, M>>;
        const data = await send(path, { ...request, intent });
        tracker.complete();
        setOutcomes((prev) => ({ ...prev, [key]: { status: 'success', data } }));
        await Promise.all(
          (invalidate ?? []).map((queryKey) => queryClient.invalidateQueries({ queryKey })),
        );
        return data;
      } catch (cause) {
        const error =
          cause instanceof ApiError
            ? cause
            : new ApiError({
                kind: 'unexpected_response',
                status: null,
                code: 'UNEXPECTED_RESPONSE',
                message: 'The request could not be completed.',
                nextAction: 'contact_support',
                correlationId: null,
                cause,
              });
        // A definitive refusal ends this key's intent (the API replays stored 4xx answers). The
        // decision is made on what was thrown: a non-client failure keeps the key.
        tracker.failed(cause);
        setOutcomes((prev) => ({ ...prev, [key]: { status: 'error', error } }));
        if (mayHaveTakenEffect(error) || mustNotCreateAgain(error)) {
          void Promise.all(
            (invalidate ?? []).map((queryKey) => queryClient.invalidateQueries({ queryKey })),
          );
        }
        return undefined;
      }
    },
    [api, queryClient, invalidate],
  );

  const resend = useCallback(
    (key: string): Promise<unknown> => {
      const last = sent.current.get(key);
      if (!last) return Promise.resolve(undefined);
      const again = run as (
        key: string,
        method: CommandMethod,
        path: string,
        request: unknown,
      ) => Promise<unknown>;
      return again(key, last.method, last.path, last.request);
    },
    [run],
  );

  const reset = useCallback((key?: string) => {
    if (key === undefined) {
      trackers.current.clear();
      sent.current.clear();
      setOutcomes({});
      return;
    }
    trackers.current.get(key)?.reset();
    sent.current.delete(key);
    setOutcomes((prev) => {
      const next = { ...prev };
      delete next[key];
      return next;
    });
  }, []);

  return useMemo(
    () => ({
      run,
      resend,
      reset,
      outcome: (key: string): KeyedOutcome => outcomes[key] ?? IDLE,
      /** Every key whose last answer was a failure, with it. */
      failures: (): [string, ApiError][] =>
        Object.entries(outcomes).flatMap(([key, o]): [string, ApiError][] =>
          o.status === 'error' && o.error ? [[key, o.error]] : [],
        ),
      anyPending: Object.values(outcomes).some((o) => o.status === 'pending'),
    }),
    [run, resend, reset, outcomes],
  );
}
