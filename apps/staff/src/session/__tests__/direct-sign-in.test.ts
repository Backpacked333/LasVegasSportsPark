import { MemorySessionStore, RefreshingSessionStore, type OidcError } from '@sportspark/api-client';
import { describe, expect, it } from 'vitest';
import { createGotrueAccountService } from '../../account/gotrue-account-service';
import { createSignInService } from '../../testing/sign-in-service';
import { createDirectSignIn, tokensOf } from '../direct-sign-in';

const EMAIL = 'alex@example.test';
const PASSWORD = 'four words make one';

async function signedIn() {
  const service = createSignInService();
  service.addUser(EMAIL, PASSWORD);
  const accounts = createGotrueAccountService(service.options);
  const stored = new MemorySessionStore();
  const direct = createDirectSignIn(accounts, stored, service.now);
  const tokens = tokensOf(await accounts.signIn(EMAIL, PASSWORD));
  const session = {
    token: tokens.bearerToken,
    expiresAt: tokens.expiresAt,
    accountId: 'account',
    refreshToken: tokens.refreshToken,
  };
  await stored.save(session);
  const store = new RefreshingSessionStore(stored, (token) => direct.renew(token), service.now);
  return { service, direct, stored, store, session };
}

describe('the staff session of the sign-in service (§4.13, §4.14, DEC-018)', () => {
  it('is renewed shortly before it expires, by the rules of every stored session', async () => {
    const { service, store, session } = await signedIn();
    expect((await store.load())?.token).toBe(session.token);
    service.later(3_580_000);
    const renewed = await store.load();
    expect(renewed?.token).not.toBe(session.token);
    expect(renewed?.accountId).toBe('account');
    expect(renewed?.refreshToken).not.toBe(session.refreshToken);
  });

  it('is kept through an outage and cleared when the service has ended it', async () => {
    const { service, store, stored } = await signedIn();
    service.later(3_580_000);
    service.setDown(true);
    expect(await store.load()).not.toBeNull();
    service.setDown(false);
    service.sessions.length = 0;
    expect(await store.load()).toBeNull();
    expect(await stored.load()).toBeNull();
  });

  it('only the word of the service ends a session', async () => {
    const { service, direct } = await signedIn();
    const codeOf = () =>
      direct.renew('refresh-of-nobody').then(
        () => null,
        (error: unknown) => (error as OidcError).code,
      );
    expect(await codeOf()).toBe('session_ended');
    service.refuseWith(429, 'over_request_rate_limit');
    expect(await codeOf()).toBe('provider_unavailable');
    service.refuseWith(503);
    expect(await codeOf()).toBe('provider_unavailable');
    // Somebody was shut out at the service: that is its word too, and no fault that passes.
    service.refuseWith(403, 'user_banned');
    expect(await codeOf()).toBe('session_ended');
  });

  it('§4.14: is ended at the service on sign-out, also when its token has just expired', async () => {
    const first = await signedIn();
    await first.direct.end(first.session);
    expect(first.service.sessions).toHaveLength(0);

    const late = await signedIn();
    late.service.later(3_700_000);
    await late.direct.end(late.session);
    expect(late.service.sessions).toHaveLength(0);
    expect(late.service.calls.at(-1)?.path).toBe('/logout?scope=local');
  });

  it('signing out never fails with the service', async () => {
    const { service, direct, session } = await signedIn();
    service.setDown(true);
    await expect(direct.end(session)).resolves.toBeUndefined();
  });
});
