/**
 * ADR-010: the session of the app in a browser (SPK-UX-001 as PA-23 proposes, §4.12, §4.13, §4.14).
 * The tabs of one browser share a cookie jar, a lock, their messages and a note, as here.
 */
import { OidcError, awaitsRenewal, type Session } from '@sportspark/api-client';
import {
  BrowserSession,
  type SessionChange,
  type SessionNote,
  type TabMessage,
} from '../browser-session';
import type { WebSessionApi } from '../web-session-api';

const NOW = Date.parse('2026-12-27T12:00:00.000Z');
const PARENT = '0192f1a0-0000-7000-8000-0000000000aa';
const OTHER = '0192f1a0-0000-7000-8000-0000000000bb';
const START = {
  code: 'c',
  codeVerifier: 'v'.repeat(43),
  nonce: 'n'.repeat(32),
  keepSignedIn: false,
};

const outage = () => new OidcError('provider_unavailable', 'down');
const flush = async () => {
  for (let i = 0; i < 20; i += 1) await Promise.resolve();
};

/** One browser with its cookie and the API's three routes behind it. */
function browser(options: { cookie?: string | null; note?: ReturnType<SessionNote['read']> } = {}) {
  const world = {
    now: NOW,
    /** The account whose refresh token is in the cookie; null when there is none. */
    cookie: options.cookie ?? null,
    note: options.note ?? 'none',
    down: false,
    renewals: 0,
    ends: 0,
    tokens: new Map<string, string | null>(),
    forgotten: 0,
    fresh: 0,
  };
  let issued = 0;
  const issue = () => {
    issued += 1;
    const accessToken = `token-${issued}`;
    world.tokens.set(accessToken, world.cookie === 'nobody' ? null : world.cookie);
    return { accessToken, expiresAt: new Date(world.now + 600_000).toISOString() };
  };
  const api: WebSessionApi = {
    start: async () => {
      if (world.down) throw outage();
      return issue();
    },
    renew: async () => {
      world.renewals += 1;
      await flush();
      if (world.down) throw outage();
      if (world.cookie === null) throw new OidcError('session_ended', 'ended');
      return issue();
    },
    end: async () => {
      if (world.down) throw outage();
      world.ends += 1;
      world.cookie = null;
    },
    accountOf: async (token) => {
      if (world.down) throw outage();
      return world.tokens.get(token) ?? null;
    },
  };
  const heard: Array<{ tab: number; listener: (message: TabMessage) => void }> = [];
  let last: Promise<unknown> = Promise.resolve();
  let tabs = 0;
  const tab = () => {
    tabs += 1;
    const id = tabs;
    const session = new BrowserSession(api, {
      now: () => new Date(world.now),
      note: {
        read: () => world.note,
        write: (note) => {
          world.note = note;
        },
      },
      tabs: {
        tell: (message) => {
          for (const other of heard) if (other.tab !== id) other.listener(message);
        },
        listen: (listener) => void heard.push({ tab: id, listener }),
      },
      alone: (task) => {
        const run = last.then(task);
        last = run.catch(() => undefined);
        return run;
      },
      forget: () => {
        world.forgotten += 1;
      },
      startAfresh: () => {
        world.fresh += 1;
      },
    });
    const changes: SessionChange[] = [];
    session.subscribe((change) => changes.push(change));
    return { session, changes };
  };
  return { world, tab };
}

const account = (session: Session | null) => session?.accountId ?? null;

describe('a page opens (ADR-010)', () => {
  it('a visitor who never signed in is not kept waiting: nothing is asked', async () => {
    const { world, tab } = browser();
    expect(await tab().session.load()).toBeNull();
    expect(world.renewals).toBe(0);
  });

  it('a reload finds the session again from the cookie, once for all requests', async () => {
    const { world, tab } = browser({ cookie: PARENT, note: 'in' });
    const { session, changes } = tab();
    const all = await Promise.all([session.load(), session.load(), session.load()]);
    expect(all.map(account)).toEqual([PARENT, PARENT, PARENT]);
    expect(all[0]?.refreshToken).toBeUndefined();
    expect(world.renewals).toBe(1);
    expect(changes).toEqual([]);
  });

  it('a stay that ended means signed out, and the next visit does not ask', async () => {
    const { world, tab } = browser({ cookie: null, note: 'in' });
    expect(await tab().session.load()).toBeNull();
    expect(world.note).toBe('none');
    expect(await tab().session.load()).toBeNull();
    expect(world.renewals).toBe(1);
  });

  it('a session without an account (a sign-in that broke off) is ended at the API', async () => {
    const { world, tab } = browser({ cookie: 'nobody', note: 'in' });
    expect(await tab().session.load()).toBeNull();
    expect(world.ends).toBe(1);
  });

  it('where the browser offers no storage, the API is asked', async () => {
    const { world, tab } = browser({ cookie: PARENT, note: 'unknown' });
    expect(account(await tab().session.load())).toBe(PARENT);
    expect(world.renewals).toBe(1);
  });
});

describe('§4.12: an outage is not a sign-out', () => {
  it('a page that opens during one is undecided until it can ask, then signed in', async () => {
    const { world, tab } = browser({ cookie: PARENT, note: 'in' });
    world.down = true;
    const { session, changes } = tab();
    expect(await session.load()).toBeNull();
    expect(session.undecided).toBe(true);
    await session.retry();
    expect(session.undecided).toBe(true);
    expect(changes).toEqual([]);

    world.down = false;
    await session.retry();
    expect(session.undecided).toBe(false);
    expect(changes).toEqual([
      { kind: 'signed_in', session: expect.objectContaining({ accountId: PARENT }) as Session },
    ]);
  });

  it('an open page keeps its session, and a lapsed token counts as no connection', async () => {
    const { world, tab } = browser({ cookie: PARENT, note: 'in' });
    const { session, changes } = tab();
    await session.load();
    world.down = true;
    world.now += 700_000;
    const kept = await session.load();
    expect(account(kept)).toBe(PARENT);
    expect(awaitsRenewal(kept as Session, new Date(world.now))).toBe(true);
    expect(changes).toEqual([]);
  });
});

describe('one session per browser (§4.13)', () => {
  it('two tabs renew once: the second hears the result', async () => {
    const { world, tab } = browser({ cookie: PARENT, note: 'in' });
    const a = tab();
    const b = tab();
    await a.session.load();
    await b.session.load();
    world.renewals = 0;
    world.now += 590_000;
    const [one, two] = await Promise.all([a.session.load(), b.session.load()]);
    expect(world.renewals).toBe(1);
    expect(two?.token).toBe(one?.token);
    expect(a.changes).toEqual([]);
  });

  it('a sign-in reaches a tab that was open signed out', async () => {
    const { world, tab } = browser();
    const a = tab();
    const b = tab();
    await Promise.all([a.session.load(), b.session.load()]);
    world.cookie = PARENT;
    const session = await a.session.start(START);
    expect(b.changes).toEqual([]);
    await a.session.save({ ...session, accountId: PARENT });
    expect(b.changes).toMatchObject([{ kind: 'signed_in', session: { accountId: PARENT } }]);
    expect(account(await b.session.load())).toBe(PARENT);
    expect(world.note).toBe('in');
  });

  it('signing out reaches every tab, ends the session at the API and forgets what tabs kept', async () => {
    const { world, tab } = browser({ cookie: PARENT, note: 'in' });
    const a = tab();
    const b = tab();
    await a.session.load();
    await b.session.load();
    await a.session.clear();
    expect(world).toMatchObject({ cookie: null, note: 'none', ends: 1, forgotten: 2 });
    expect(b.changes).toEqual([{ kind: 'signed_out' }]);
    expect(await b.session.load()).toBeNull();
    expect(await a.session.load()).toBeNull();
  });

  it('signing out holds without a connection: nothing renews, and the next page ends the session', async () => {
    const { world, tab } = browser({ cookie: PARENT, note: 'in' });
    const a = tab();
    await a.session.load();
    world.down = true;
    await a.session.clear();
    expect(world).toMatchObject({ cookie: PARENT, note: 'leaving' });
    world.renewals = 0;

    world.down = false;
    expect(await tab().session.load()).toBeNull();
    await flush();
    expect(world).toMatchObject({ cookie: null, note: 'none', renewals: 0 });
  });

  it('a page that slept through a sign-out finds out before its next request', async () => {
    const { world, tab } = browser({ cookie: PARENT, note: 'in' });
    const { session, changes } = tab();
    await session.load();
    world.note = 'none';
    expect(await session.load()).toBeNull();
    expect(changes).toEqual([{ kind: 'signed_out' }]);
  });

  it('somebody else signed in here: the page starts afresh and never shows their records to the other', async () => {
    const { world, tab } = browser({ cookie: PARENT, note: 'in' });
    const { session, changes } = tab();
    await session.load();
    // Another tab signed in and this one did not hear it: the cookie is now the other person's.
    world.cookie = OTHER;
    world.now += 590_000;
    expect(await session.load()).toBeNull();
    expect(world.fresh).toBe(1);
    expect(changes).toEqual([]);
  });

  it('§4.14: another person signs in after a sign-out: an open tab starts afresh, for the same person it does not', async () => {
    for (const [next, fresh] of [
      [OTHER, 1],
      [PARENT, 0],
    ] as const) {
      const { world, tab } = browser({ cookie: PARENT, note: 'in' });
      const a = tab();
      const b = tab();
      await a.session.load();
      await b.session.load();
      await b.session.clear();
      world.cookie = next;
      const session = await b.session.start(START);
      await b.session.save({ ...session, accountId: next });
      // What the first person typed is still in the memory of this tab.
      expect(world.fresh).toBe(fresh);
      expect(a.changes.map((change) => change.kind)).toEqual(
        fresh ? ['signed_out'] : ['signed_out', 'signed_in'],
      );
    }
  });

  it('§4.14: a page the browser brings back whole asks whose session it is now', async () => {
    const { world, tab } = browser({ cookie: PARENT, note: 'in' });
    const { session, changes } = tab();
    await session.load();
    await session.shownAgain();
    expect([world.renewals, world.fresh, changes]).toEqual([2, 0, []]);
    world.cookie = OTHER;
    await session.shownAgain();
    expect(world.fresh).toBe(1);

    const left = browser({ cookie: PARENT, note: 'in' });
    const slept = left.tab();
    await slept.session.load();
    left.world.note = 'none';
    await slept.session.shownAgain();
    expect(slept.changes).toEqual([{ kind: 'signed_out' }]);
    expect(left.world.renewals).toBe(1);
  });

  it('when the sign-in service ends the session, every tab says so', async () => {
    const { world, tab } = browser({ cookie: PARENT, note: 'in' });
    const a = tab();
    const b = tab();
    await a.session.load();
    await b.session.load();
    world.cookie = null;
    world.now += 590_000;
    expect(await a.session.load()).toBeNull();
    expect([a.changes, b.changes]).toEqual([[{ kind: 'ended' }], [{ kind: 'ended' }]]);
    // The person signs in again at the same step: what the tab keeps for them stays.
    expect(world.forgotten).toBe(0);
  });

  it('a renewal that comes back after the sign-out changes nothing', async () => {
    const { world, tab } = browser({ cookie: PARENT, note: 'in' });
    const { session, changes } = tab();
    await session.load();
    world.now += 590_000;
    const late = session.load();
    const leaving = session.clear();
    expect(await late).toBeNull();
    await leaving;
    expect(await session.load()).toBeNull();
    expect(world).toMatchObject({ cookie: null, note: 'none' });
    expect(changes).toEqual([]);
  });

  it('a new sign-in is not renewed, or ended, before its account is known', async () => {
    const { world, tab } = browser({ cookie: 'nobody' });
    const { session } = tab();
    await session.load();
    await session.start(START);
    world.now += 590_000;
    expect((await session.load())?.token).toBe('token-1');
    expect(world).toMatchObject({ renewals: 0, ends: 0 });
  });

  it('nobody signed in: an answer "sign in" to some other request ends nothing', async () => {
    const { world, tab } = browser({ cookie: PARENT, note: 'in' });
    world.down = true;
    const { session } = tab();
    await session.load();
    await session.clear();
    expect(world.note).toBe('in');
  });
});
