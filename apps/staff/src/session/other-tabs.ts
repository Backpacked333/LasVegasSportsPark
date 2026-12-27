/**
 * The other tabs this browser has open on the staff site (§4.13, §4.14). A staff session belongs to
 * one tab (`BrowserSessionStore`), but a browser copies it when somebody duplicates the tab, and on a
 * shared desk several people's tabs can be open side by side. Two things then concern all of them:
 *
 * - Signing out. Whoever presses "Sign out" and walks away means this computer, so every tab of it
 *   signs out, whoever is signed in there.
 * - Renewing. The sign-in service takes a refresh token once: a copy that slept through two renewals
 *   would offer a used one, and the service then ends the session in both tabs, with whatever was
 *   typed there. So a tab that renews hands the new session to its copies.
 *
 * A message reaches only tabs of this site that are open now, and is stored nowhere.
 */
import type { Session } from '@sportspark/api-client';

export type TabMessage =
  { kind: 'signed_out' } | { kind: 'renewed'; usedRefreshToken: string; session: Session };

export interface OtherTabs {
  tell(message: TabMessage): void;
  /** Calls `heard` for what another tab tells, until the returned function is called. */
  listen(heard: (message: TabMessage) => void): () => void;
}

/** `null` in a browser that cannot do this: each tab then looks after itself. */
export function browserTabs(name = 'sportspark.staff.session'): OtherTabs | null {
  if (typeof BroadcastChannel === 'undefined') return null;
  const channel = new BroadcastChannel(name);
  return {
    tell: (message) => channel.postMessage(message),
    listen(heard) {
      const onMessage = (event: MessageEvent) => heard(event.data as TabMessage);
      channel.addEventListener('message', onMessage);
      return () => channel.removeEventListener('message', onMessage);
    },
  };
}
