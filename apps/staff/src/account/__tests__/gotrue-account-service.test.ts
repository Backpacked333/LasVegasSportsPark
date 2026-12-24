import { describe, expect, it } from 'vitest';
import {
  APP_CLIENT,
  APP_CODE,
  createSignInService,
  PUBLIC_KEY,
  SIGN_IN_SERVICE,
} from '../../testing/sign-in-service';
import { AccountError } from '../account-service';
import { createGotrueAccountService } from '../gotrue-account-service';

const EMAIL = 'pat@example.test';
const PASSWORD = 'four words make one';

const codeOf = (work: Promise<unknown>) =>
  work.then(
    () => 'done',
    (error: unknown) => (error instanceof AccountError ? error.code : error),
  );

function start() {
  const service = createSignInService();
  return { service, accounts: createGotrueAccountService(service.options) };
}

describe('the sign-in service behind AccountService (§4.14, SPK-IAM-001, DEC-018)', () => {
  it('sends the public key with every call, and nothing personal in an address', async () => {
    const { service, accounts } = start();
    await accounts.createAccount(EMAIL, PASSWORD);
    const session = await accounts.confirmAddress(EMAIL, service.code(EMAIL));
    await accounts.setPassword(session, 'another four words here');
    await accounts.renew(session.refreshToken as string).catch(() => undefined);
    for (const call of service.calls) {
      expect(call.headers.get('apikey')).toBe(PUBLIC_KEY);
      expect(call.path).not.toContain('pat');
      expect(call.path).not.toContain(session.accessToken);
      expect(call.path).not.toMatch(/code=|token=/);
    }
  });

  it('answers alike for an address that is new, waits for its code or has an account', async () => {
    const { service, accounts } = start();
    service.addUser('known@example.test', PASSWORD);
    expect(await codeOf(accounts.createAccount('known@example.test', PASSWORD))).toBe('done');
    expect(await codeOf(accounts.createAccount(EMAIL, PASSWORD))).toBe('done');
    // At once again: the service refuses the second email, for a waiting address only.
    expect(await codeOf(accounts.createAccount(EMAIL, PASSWORD))).toBe('done');
    expect(await codeOf(accounts.sendConfirmationCode(EMAIL))).toBe('done');
    for (const address of ['known@example.test', EMAIL, 'nobody@example.test']) {
      expect(await codeOf(accounts.sendPasswordCode(address))).toBe('done');
      expect(await codeOf(accounts.sendPasswordCode(address))).toBe('done');
    }
  });

  it('gives each refusal a code of its own, with no word of the service in it', async () => {
    const { service, accounts } = start();
    await accounts.createAccount(EMAIL, PASSWORD);
    expect(await codeOf(accounts.signIn(EMAIL, 'not this one'))).toBe('wrong_password');
    expect(await codeOf(accounts.signIn('nobody@example.test', PASSWORD))).toBe('wrong_password');
    expect(await codeOf(accounts.signIn(EMAIL, PASSWORD))).toBe('not_confirmed');
    expect(await codeOf(accounts.confirmAddress(EMAIL, '000000'))).toBe('wrong_code');
    expect(await codeOf(accounts.createAccount('new@example.test', 'short'))).toBe('weak_password');
    const session = await accounts.confirmAddress(EMAIL, service.code(EMAIL));
    // A code works once.
    expect(await codeOf(accounts.confirmAddress(EMAIL, service.code(EMAIL)))).toBe('wrong_code');
    // Once the address is proven the password typed before is gone, so its owner can choose it again.
    expect(await codeOf(accounts.signIn(EMAIL, PASSWORD))).toBe('wrong_password');
    expect(await codeOf(accounts.setPassword(session, PASSWORD))).toBe('done');
    expect(await codeOf(accounts.setPassword(session, PASSWORD))).toBe('same_password');
    service.refuseWith(429, 'over_request_rate_limit');
    expect(await codeOf(accounts.signIn(EMAIL, PASSWORD))).toBe('too_many');
    service.refuseWith(500, 'unexpected_failure');
    expect(await codeOf(accounts.signIn(EMAIL, PASSWORD))).toBe('unavailable');
    service.refuseWith(422, 'something_new');
    expect(await codeOf(accounts.setPassword(session, PASSWORD))).toBe('unexpected');
    service.refuseWith(null);
    service.setDown(true);
    expect(await codeOf(accounts.signIn(EMAIL, PASSWORD))).toBe('unavailable');
    service.setDown(false);
    const failure = await accounts.signIn(EMAIL, 'not this one').catch((e: unknown) => e);
    expect(String(failure)).not.toMatch(/service's own words|example\.test|not this one/);
  });

  it('a wrong public key is a fault of the site, never "wrong password"', async () => {
    const { service } = start();
    const accounts = createGotrueAccountService({ ...service.options, key: 'old-key' });
    expect(await codeOf(accounts.signIn(EMAIL, PASSWORD))).toBe('unexpected');
    expect(await codeOf(accounts.renew('refresh-1'))).toBe('unexpected');
  });

  it('counts the expiry on the clock of this device and keeps the refresh token', async () => {
    const { service, accounts } = start();
    service.addUser(EMAIL, PASSWORD);
    const session = await accounts.signIn(EMAIL, PASSWORD);
    expect(session).toMatchObject({
      expiresAt: '2026-10-24T13:00:00.000Z',
      refreshToken: expect.stringMatching(/^refresh-/),
      authenticatorId: null,
      email: EMAIL,
    });
    const renewed = await accounts.renew(session.refreshToken as string);
    expect(renewed.accessToken).not.toBe(session.accessToken);
    expect(await codeOf(accounts.renew(session.refreshToken as string))).toBe('session_ended');
  });

  it('§4.14: sets up an authenticator, also after one that was left halfway, and checks its code', async () => {
    const { service, accounts } = start();
    const user = service.addUser(EMAIL, PASSWORD);
    const first = await accounts.signIn(EMAIL, PASSWORD);
    const left = await accounts.beginAuthenticator(first);
    const key = await accounts.beginAuthenticator(first);
    expect(key.id).not.toBe(left.id);
    expect(user.factors).toEqual([{ id: key.id, status: 'unverified', factor_type: 'totp' }]);
    expect(await codeOf(accounts.checkAuthenticator(first, key.id, '000000'))).toBe('wrong_code');
    const checked = await accounts.checkAuthenticator(first, key.id, APP_CODE);
    expect(checked.accessToken).toMatch(/^aal2\./);
    // Renewing keeps the proof the session has.
    expect((await accounts.renew(checked.refreshToken as string)).accessToken).toMatch(/^aal2\./);

    const again = await accounts.signIn(EMAIL, PASSWORD);
    expect(again.accessToken).toMatch(/^aal1\./);
    expect(again.authenticatorId).toBe(key.id);
    expect((await accounts.renew(again.refreshToken as string)).accessToken).toMatch(/^aal1\./);
    // With the password alone nobody replaces the authenticator or the password.
    const passwordOnly = await accounts.signIn(EMAIL, PASSWORD);
    expect(await codeOf(accounts.beginAuthenticator(passwordOnly))).toBe('second_step_needed');
    expect(await codeOf(accounts.setPassword(passwordOnly, 'a password of a thief'))).toBe(
      'second_step_needed',
    );
  });

  it('reads and approves an app request, once', async () => {
    const { service, accounts } = start();
    service.addUser(EMAIL, PASSWORD);
    const session = await accounts.signIn(EMAIL, PASSWORD);
    const id = service.ask();
    expect(await accounts.readAppRequest(session, id)).toEqual({
      kind: 'ask',
      clientId: APP_CLIENT,
      returnTo: 'sportspark://sign-in',
    });
    const { returnTo } = await accounts.approveAppRequest(session, id);
    expect(returnTo).toMatch(/^sportspark:\/\/sign-in\?code=/);
    expect(await codeOf(accounts.approveAppRequest(session, id))).toBe('request_ended');
    expect(await codeOf(accounts.readAppRequest(session, 'authorization_unknown'))).toBe(
      'request_ended',
    );
    // The next time the service answers at once, for a person who approved this app before.
    expect(await accounts.readAppRequest(session, service.ask())).toMatchObject({
      kind: 'approved',
    });
  });

  it('ends one session; ending it again is done too', async () => {
    const { service, accounts } = start();
    service.addUser(EMAIL, PASSWORD);
    const session = await accounts.signIn(EMAIL, PASSWORD);
    const other = await accounts.signIn(EMAIL, PASSWORD);
    await accounts.signOut(session);
    await accounts.signOut(session);
    expect(service.sessions).toHaveLength(1);
    expect((await accounts.current(other)).email).toBe(EMAIL);
    expect(await codeOf(accounts.current(session))).toBe('session_ended');
  });

  it('puts the service address together the same with and without a closing slash', async () => {
    const { service } = start();
    service.addUser(EMAIL, PASSWORD);
    const accounts = createGotrueAccountService({ ...service.options, url: `${SIGN_IN_SERVICE}/` });
    expect(await codeOf(accounts.signIn(EMAIL, PASSWORD))).toBe('done');
  });
});
