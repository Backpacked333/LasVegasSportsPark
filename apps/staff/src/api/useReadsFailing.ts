/**
 * Whether what is on screen is current (SPK-UX-008, §5.8): while the service or the way to it is
 * down, the reads a page repeats fail and it goes on showing the last answers. A refusal (a missing
 * permission, a record that is gone) is an answer and does not count.
 */
import { ApiError } from '@sportspark/api-client';
import { useQueryClient, type QueryCache } from '@tanstack/react-query';
import { useCallback, useSyncExternalStore } from 'react';
import { receivedAtOf } from './useApiQuery';

const CURRENT = -1;
const NEVER_READ = 0;

const noAnswer = (error: unknown): boolean =>
  error instanceof ApiError &&
  (error.kind === 'network' || error.kind === 'timeout' || (error.status ?? 0) >= 500);

/** When the oldest answer on screen that could not be read again was received. */
function failingSince(cache: QueryCache): number {
  let since = CURRENT;
  for (const query of cache.getAll()) {
    if (!query.isActive() || !noAnswer(query.state.error)) continue;
    const received = receivedAtOf(query);
    if (received === null) {
      if (since === CURRENT) since = NEVER_READ;
    } else if (since <= NEVER_READ || received < since) since = received;
  }
  return since;
}

/** `failing` while the last try of a read on screen got no answer; `lastRead`: how old it is. */
export function useReadsFailing(): { failing: boolean; lastRead: Date | null } {
  const cache = useQueryClient().getQueryCache();
  const since = useSyncExternalStore(
    useCallback((changed: () => void) => cache.subscribe(changed), [cache]),
    () => failingSince(cache),
  );
  return { failing: since !== CURRENT, lastRead: since > NEVER_READ ? new Date(since) : null };
}
