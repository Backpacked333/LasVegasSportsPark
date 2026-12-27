/**
 * Several commands behind one "Save" (§4.9): adding a family is a person, then each child, their
 * guardian's permissions and a household, and the API has one command for each. Every step keeps its
 * own idempotency key while its outcome is open, and its result once it is saved, so a save that
 * stopped half-way goes on from the first step that is not saved and never repeats one that is.
 */
import type { CommandIntent, CommandIntentTracker } from '@sportspark/api-client';
import { useCallback, useMemo, useRef, useState } from 'react';
import { useApi } from '../../providers/AppProviders';

export interface Steps {
  /** Each saved step with the id it answered. */
  saved: Readonly<Record<string, string>>;
  /** Runs the step, unless it is saved: then its id is answered at once. */
  run(
    key: string,
    request: unknown,
    send: (intent: CommandIntent) => Promise<string>,
  ): Promise<string>;
  /** The id a saved step answered, read at once (inside the same save). */
  idOf(key: string): string | undefined;
}

export function useSteps(): Steps {
  const api = useApi();
  const trackers = useRef(new Map<string, CommandIntentTracker>());
  const results = useRef<Record<string, string>>({});
  const [saved, setSaved] = useState<Record<string, string>>({});
  const run = useCallback<Steps['run']>(
    async (key, request, send) => {
      const held = results.current[key];
      if (held !== undefined) return held;
      const tracker = trackers.current.get(key) ?? api.intentTracker();
      trackers.current.set(key, tracker);
      try {
        const id = await send(tracker.current(request));
        tracker.complete();
        results.current = { ...results.current, [key]: id };
        setSaved(results.current);
        return id;
      } catch (error) {
        tracker.failed(error);
        throw error;
      }
    },
    [api],
  );
  const idOf = useCallback((key: string) => results.current[key], []);
  return useMemo(() => ({ saved, run, idOf }), [idOf, run, saved]);
}
