/**
 * ADR-010: signing in from a browser is a visit to another page and back (SPK-UX-001 as PA-23
 * proposes, §4.13, §4.14).
 */
import type { OidcPlatform, Session } from '@sportspark/api-client';
import {
  clearLinkSecrets,
  holdLinkSecret,
  linkSecretsFollowSession,
  readLinkSecret,
} from '../../../links/link-secrets';
import type { BrowserSession } from '../browser-session';
import {
  ATTEMPT_STORAGE_KEY,
  createBrowserSignIn,
  returnAddress,
  type BrowserPage,
} from '../browser-sign-in';
import { oneAtATime } from '../environment';
import { createWebSessionApi } from '../web-session-api';

const ISSUER = 'https://identity.example.test';
const ORIGIN = 'https://app.example.test';
const SESSION: Session = { token: 'access', expiresAt: null, accountId: null, renewable: true };

/** One tab: its storage outlives the page, everything else is new with every page. */
function openTab() {
  const kept = new Map<string, string>();
  const tab = { kept, address: `${ORIGIN}/sign-in`, visited: [] as string[] };
  const start = jest.fn(async () => SESSION);
  let bytes = 0;
  const platform: OidcPlatform = {
    fetch: async () =>
      new Response(
        JSON.stringify({
          issuer: ISSUER,
          authorization_endpoint: `${ISSUER}/authorize`,
          token_endpoint: `${ISSUER}/token`,
        }),
      ),
    randomBytes: (length) => new Uint8Array(length).fill((bytes += 1)),
    sha256: async () => new Uint8Array(32),
    now: () => new Date('2026-12-27T12:00:00.000Z'),
  };
  const page: BrowserPage = {
    href: () => tab.address,
    origin: () => ORIGIN,
    visit: (url) => void tab.visited.push(url),
    rename: (path) => {
      tab.address = `${ORIGIN}${path}`;
    },
    storage: () => ({
      getItem: (key) => kept.get(key) ?? null,
      setItem: (key, value) => void kept.set(key, value),
      removeItem: (key) => void kept.delete(key),
    }),
    keepsCookies: () => true,
    onShownAgain: () => () => undefined,
  };
  const openPage = () =>
    createBrowserSignIn(
      { issuer: ISSUER, clientId: 'browser-app' },
      { platform, page, session: { start } as unknown as BrowserSession },
    );
  return { tab, start, openPage };
}

beforeEach(clearLinkSecrets);

describe('signing in from a browser (ADR-010)', () => {
  it('leaves for the sign-in page, comes back, and hands code, verifier and nonce to the API', async () => {
    const { tab, start, openPage } = openTab();
    const before = openPage();
    expect(before.isReturn()).toBe(false);
    await before.begin({ keepSignedIn: true, returnTo: '/registration/offering/x?week=2' });
    const visit = new URL(tab.visited[0] as string);
    expect(visit.origin + visit.pathname).toBe(`${ISSUER}/authorize`);
    expect(visit.searchParams.get('redirect_uri')).toBe(`${ORIGIN}/sign-in`);
    expect(visit.searchParams.get('client_id')).toBe('browser-app');
    // Asks who it is every time: a shared computer is never signed in as the last person.
    expect(visit.searchParams.get('prompt')).toBe('login');

    tab.address = `${ORIGIN}/sign-in?code=the-code&state=${visit.searchParams.get('state')}`;
    const after = openPage();
    expect(after.isReturn()).toBe(true);
    const finishing = after.finish();
    // The code leaves the address, and the attempt the storage, before anything is asked.
    expect(tab.address).toBe(`${ORIGIN}/sign-in`);
    expect(tab.kept.size).toBe(0);
    expect(await finishing).toEqual({
      session: SESSION,
      returnTo: '/registration/offering/x?week=2',
    });
    expect(start).toHaveBeenCalledWith({
      code: 'the-code',
      codeVerifier: expect.stringMatching(/^[A-Za-z0-9_-]{43,}$/) as string,
      nonce: visit.searchParams.get('nonce'),
      keepSignedIn: true,
    });
  });

  it('refuses an answer nobody here asked for, another attempt’s answer, and one used twice', async () => {
    const { tab, start, openPage } = openTab();
    tab.address = `${ORIGIN}/sign-in?code=c&state=${'s'.repeat(32)}`;
    await expect(openPage().finish()).rejects.toMatchObject({ code: 'response_mismatch' });

    tab.address = `${ORIGIN}/sign-in`;
    await openPage().begin({ keepSignedIn: false, returnTo: null });
    tab.address = `${ORIGIN}/sign-in?code=c&state=${'s'.repeat(32)}`;
    await expect(openPage().finish()).rejects.toMatchObject({ code: 'response_mismatch' });
    tab.address = `${ORIGIN}/sign-in?code=c&state=${new URL(tab.visited[0] as string).searchParams.get('state')}`;
    await expect(openPage().finish()).rejects.toMatchObject({ code: 'response_mismatch' });
    expect(start).not.toHaveBeenCalled();
  });

  it('an invitation opened before signing in is there afterwards, and leaves the storage', async () => {
    const { tab, openPage } = openTab();
    holdLinkSecret('invitation', 'the-invitation-token', 'id-1');
    await openPage().begin({ keepSignedIn: false, returnTo: '/invitations/id-1' });
    expect(tab.kept.get(ATTEMPT_STORAGE_KEY)).toContain('the-invitation-token');

    clearLinkSecrets(); // The page is gone, and its memory with it.
    const state = new URL(tab.visited[0] as string).searchParams.get('state');
    tab.address = `${ORIGIN}/sign-in?code=c&state=${state}`;
    await openPage().finish();
    linkSecretsFollowSession({ accountId: 'parent' });
    expect(readLinkSecret('invitation', 'id-1')).toBe('the-invitation-token');
    expect(tab.kept.size).toBe(0);
  });

  it('back without an answer ends the attempt and keeps the invitation', async () => {
    const { tab, openPage } = openTab();
    holdLinkSecret('claim', 'the-claim-token');
    await openPage().begin({ keepSignedIn: false, returnTo: null });
    clearLinkSecrets();
    openPage();
    expect(readLinkSecret('claim')).toBe('the-claim-token');
    expect(tab.kept.size).toBe(0);
  });

  it.each([
    ['/registration/offering/x?week=2', '/registration/offering/x?week=2'],
    ['/', '/'],
    ['//elsewhere.example', null],
    ['/\\elsewhere.example', null],
    ['https://elsewhere.example/', null],
    ['/sign-in?code=1', null],
    ['/link?token=secret', null],
    ['/onboarding', null],
    [7, null],
  ])('comes back only to a place in the app: %s', (value, expected) => {
    expect(returnAddress(value)).toBe(expected);
  });
});

describe('the three routes as the page asks them', () => {
  const answers = (status: number, body?: unknown, headers: Record<string, string> = {}) => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const api = createWebSessionApi({
      baseUrl: `${ORIGIN}/v1`,
      clientInfo: { app: 'mobile', platform: 'web', version: '0.1.0' },
      now: () => new Date('2026-12-27T12:00:00.000Z'),
      fetch: async (url, init) => {
        calls.push({ url, init });
        return new Response(body === undefined ? null : JSON.stringify(body), { status, headers });
      },
    });
    return { api, calls };
  };

  it('name the client, carry no bearer token, and send the cookie to this site only', async () => {
    const { api, calls } = answers(200, { accessToken: 'a', expiresAt: null });
    expect(await api.renew()).toEqual({ accessToken: 'a', expiresAt: null });
    expect(calls[0]?.url).toBe(`${ORIGIN}/v1/web-session/renew`);
    expect(calls[0]?.init).toMatchObject({ method: 'POST', credentials: 'same-origin' });
    const headers = calls[0]?.init.headers as Record<string, string>;
    expect(headers['X-Sportspark-Client']).toContain('web');
    expect(headers).not.toHaveProperty('Authorization');
  });

  it.each([
    ['right', '12:00:00', '2026-12-27T12:10:00.000Z'],
    ['nine minutes fast', '11:51:00', '2026-12-27T12:19:00.000Z'],
    ['an hour slow', '13:00:00', '2026-12-27T11:10:00.000Z'],
  ])('a device whose clock is %s knows when the token runs out', async (_clock, time, expected) => {
    const { api } = answers(
      200,
      { accessToken: 'a', expiresAt: '2026-12-27T12:10:00.000Z' },
      { date: `Sun, 27 Dec 2026 ${time} GMT` },
    );
    expect((await api.renew()).expiresAt).toBe(expected);
  });

  it.each([404, 403, 429, 500, 503])('%s says nothing about the session', async (status) => {
    await expect(answers(status, {}).api.renew()).rejects.toMatchObject({
      code: 'provider_unavailable',
    });
  });

  it('401 ends a session, refuses a sign-in and names no account', async () => {
    const { api } = answers(401, {});
    await expect(api.renew()).rejects.toMatchObject({ code: 'session_ended' });
    await expect(
      api.start({ code: 'c', codeVerifier: 'v', nonce: 'n', keepSignedIn: false }),
    ).rejects.toMatchObject({ code: 'sign_in_refused' });
    expect(await api.accountOf('a')).toBeNull();
    await expect(answers(204).api.end()).resolves.toBeUndefined();
  });
});

describe('one tab at a time (ADR-010)', () => {
  it('goes on without the lock when the tab that holds it does not come back', async () => {
    const stuck = {
      request: async (
        _name: string,
        options: LockOptions,
        granted: LockGrantedCallback<unknown>,
      ) =>
        options.ifAvailable
          ? granted(null)
          : new Promise((_resolve, reject) =>
              options.signal?.addEventListener('abort', () => reject(new Error('aborted'))),
            ),
    } as unknown as Pick<LockManager, 'request'>;
    expect(await oneAtATime(stuck, 5)(async () => 'done')).toBe('done');
  });

  it('keeps the order in this tab without locks, and a failure stops nobody', async () => {
    const alone = oneAtATime(undefined);
    const order: string[] = [];
    const first = alone(async () => {
      await Promise.resolve();
      order.push('first');
      throw new Error('no');
    });
    const second = alone(async () => void order.push('second'));
    await expect(first).rejects.toThrow('no');
    await second;
    expect(order).toEqual(['first', 'second']);
  });
});
