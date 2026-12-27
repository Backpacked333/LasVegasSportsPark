/**
 * What the browser itself offers to the session (`browser-session.ts`, `browser-sign-in.ts`;
 * ADR-010): the lock and the messages between tabs, the note about whether somebody is signed in,
 * and the page's address. Used by the web build only.
 */
import type {
  BrowserSessionEnvironment,
  SessionNote,
  SessionTabs,
  TabMessage,
} from './browser-session';
import type { BrowserPage } from './browser-sign-in';

const NAME = 'sportspark.session';
export const NOTE_STORAGE_KEY = 'sportspark.session-note';
/** How long a tab waits for one that holds the lock and does not come back. */
const LOCK_WAIT_MS = 15_000;
/** After waiting for another tab: long enough to hear what that tab told before it let go. */
const HEAR_MS = 50;

function storageOf(kind: 'localStorage' | 'sessionStorage'): Storage | null {
  try {
    return globalThis[kind] ?? null;
  } catch {
    return null;
  }
}

/** `null` in a browser that cannot do this: each tab then finds out when it next asks. */
function browserTabs(): SessionTabs | null {
  if (typeof BroadcastChannel === 'undefined') return null;
  const channel = new BroadcastChannel(NAME);
  return {
    tell: (message) => channel.postMessage(message),
    listen: (heard) =>
      channel.addEventListener('message', (event) => heard(event.data as TabMessage)),
  };
}

/** The browser took a read but refused to keep something: what it answers says nothing. */
let refused = false;

export const browserNote: SessionNote = {
  read() {
    const storage = storageOf('localStorage');
    if (!storage || refused) return 'unknown';
    const value = storage.getItem(NOTE_STORAGE_KEY);
    return value === 'in' || value === 'leaving' ? value : 'none';
  },
  write(note) {
    try {
      if (note === 'none') storageOf('localStorage')?.removeItem(NOTE_STORAGE_KEY);
      else storageOf('localStorage')?.setItem(NOTE_STORAGE_KEY, note);
    } catch {
      refused = true;
    }
  },
};

/** One at a time in this tab, and across tabs where the browser has locks. */
export function oneAtATime(
  locks: Pick<LockManager, 'request'> | undefined = globalThis.navigator?.locks,
  waitMs = LOCK_WAIT_MS,
): BrowserSessionEnvironment['alone'] {
  let last: Promise<unknown> = Promise.resolve();

  async function withLock<T>(held: Pick<LockManager, 'request'>, task: () => Promise<T>) {
    const free = await held.request(NAME, { ifAvailable: true }, async (lock) =>
      lock ? { result: await task() } : null,
    );
    if (free) return free.result;
    let got = false;
    const giveUp = new AbortController();
    const timer = setTimeout(() => giveUp.abort(), waitMs);
    try {
      return await held.request(NAME, { signal: giveUp.signal }, async () => {
        got = true;
        await new Promise((resolve) => setTimeout(resolve, HEAR_MS));
        return task();
      });
    } catch (error) {
      // ADR-010: without the lock, this tab goes on at its own risk of a new sign-in.
      if (got) throw error;
      return task();
    } finally {
      clearTimeout(timer);
    }
  }

  return (task) => {
    const run = last.then(() => (locks ? withLock(locks, task) : task()));
    last = run.catch(() => undefined);
    return run;
  };
}

export function browserEnvironment(now: () => Date): BrowserSessionEnvironment {
  return {
    now,
    tabs: browserTabs(),
    note: browserNote,
    alone: oneAtATime(),
    forget() {
      const storage = storageOf('sessionStorage');
      if (!storage) return;
      for (const key of Object.keys(storage)) {
        if (key.startsWith('sportspark.')) storage.removeItem(key);
      }
    },
    startAfresh: () => globalThis.location.replace('/'),
  };
}

export const browserPage: BrowserPage = {
  href: () => globalThis.location.href,
  origin: () => globalThis.location.origin,
  visit: (url) => globalThis.location.assign(url),
  // The router keeps its own state in the history entry; it stays.
  rename: (path) => globalThis.history.replaceState(globalThis.history.state, '', path),
  storage: () => storageOf('sessionStorage'),
  keepsCookies: () => globalThis.navigator.cookieEnabled,
  onShownAgain(shown) {
    const onShow = (event: PageTransitionEvent) => {
      if (event.persisted) shown();
    };
    globalThis.addEventListener('pageshow', onShow);
    return () => globalThis.removeEventListener('pageshow', onShow);
  },
};
