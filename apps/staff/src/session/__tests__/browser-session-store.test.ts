import type { Session } from '@sportspark/api-client';
import { describe, expect, it } from 'vitest';
import { BrowserSessionStore, SESSION_STORAGE_KEY } from '../browser-session-store';
import type { OtherTabs, TabMessage } from '../other-tabs';

/** Tabs of one browser: each has a storage of its own and hears what the others tell. */
function browser() {
  const tabs: { heard: ((message: TabMessage) => void)[] }[] = [];
  const told: TabMessage[] = [];
  return {
    told,
    open(copy?: Session) {
      const values = new Map<string, string>();
      if (copy) values.set(SESSION_STORAGE_KEY, JSON.stringify(copy));
      const storage = {
        getItem: (key: string) => values.get(key) ?? null,
        setItem: (key: string, value: string) => void values.set(key, value),
        removeItem: (key: string) => void values.delete(key),
      } as unknown as Storage;
      const tab = { heard: [] as ((message: TabMessage) => void)[] };
      tabs.push(tab);
      const others: OtherTabs = {
        tell(message) {
          told.push(message);
          for (const other of tabs) if (other !== tab) other.heard.forEach((hear) => hear(message));
        },
        listen(hear) {
          tab.heard.push(hear);
          return () => undefined;
        },
      };
      return new BrowserSessionStore(storage, others);
    },
  };
}
const session = (n: number, accountId: string | null = 'account-1'): Session => ({
  token: `token-${n}`,
  expiresAt: null,
  accountId,
  refreshToken: `refresh-${n}`,
});

describe('the staff session of one tab (§4.13, §4.14)', () => {
  it('a duplicated tab gets the renewed session, so it never offers a used refresh token', async () => {
    const { open, told } = browser();
    const first = open(session(1));
    const copy = open(session(1));
    const colleague = open(session(7, 'account-2'));
    await first.save(session(2));
    await first.save(session(3));
    expect(await copy.load()).toEqual(session(3));
    expect(await colleague.load()).toEqual(session(7, 'account-2'));
    // The copy took the session over; it did not tell the others about it again.
    expect(told).toHaveLength(2);
  });

  it('a new sign-in and a sign-out are not told as a renewal', async () => {
    const { open, told } = browser();
    const first = open(session(1));
    const copy = open(session(1));
    await first.clear();
    await first.save(session(5, 'account-2'));
    await first.save(session(6, 'account-3'));
    expect(told).toHaveLength(0);
    expect(await copy.load()).toEqual(session(1));
  });

  it('works by itself in a browser whose tabs cannot talk to each other', async () => {
    const store = new BrowserSessionStore(window.sessionStorage);
    await store.save(session(1));
    expect(await store.load()).toEqual(session(1));
    await store.clear();
    expect(window.sessionStorage).toHaveLength(0);
  });
});
