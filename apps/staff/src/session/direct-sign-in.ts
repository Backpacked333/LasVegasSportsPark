/**
 * The staff session of a build that shows its own sign-in page (§4.13, §4.14; DEC-018, pending).
 * It is a session of the sign-in service itself, not one handed on by a redirect: only this one
 * keeps the proof of the second step (the redirect's token says one step, whatever the person did).
 *
 * Kept and renewed by the same rules as every staff session (`BrowserSessionStore`,
 * `RefreshingSessionStore`): it ends with the tab, is renewed shortly before it expires, and a
 * renewal keeps the proof the session has and never adds one.
 */
import {
  OidcError,
  type OidcTokens,
  type Session,
  type SessionStore,
} from '@sportspark/api-client';
import {
  accountErrorCode,
  type AccountService,
  type AccountSession,
} from '../account/account-service';

export interface DirectSignIn {
  accounts: AccountService;
  /** A new bearer token from the refresh token (`RefreshingSessionStore`). */
  renew(refreshToken: string): Promise<OidcTokens>;
  /** What this browser holds now, read without renewing it. */
  held(): Promise<Session | null>;
  /**
   * Ends `session` at the service, so that a copy of it is worth nothing. Signing out here never
   * waits for it or fails with it: the browser's own copy is already gone.
   */
  end(session: Session): Promise<void>;
}

export const tokensOf = (session: AccountSession): OidcTokens => ({
  bearerToken: session.accessToken,
  expiresAt: session.expiresAt,
  refreshToken: session.refreshToken,
});

export const accountSessionOf = (session: Session): AccountSession => ({
  accessToken: session.token,
  refreshToken: session.refreshToken ?? null,
  expiresAt: session.expiresAt,
  authenticatorId: null,
  email: null,
});

export function createDirectSignIn(
  accounts: AccountService,
  stored: Pick<SessionStore, 'load'>,
  now: () => Date,
): DirectSignIn {
  return {
    accounts,
    async renew(refreshToken) {
      try {
        return tokensOf(await accounts.renew(refreshToken));
      } catch (error) {
        // Only the service's own word ends a session; anything else may be a passing fault.
        throw accountErrorCode(error) === 'session_ended'
          ? new OidcError('session_ended', 'The session has ended. Sign in again.')
          : new OidcError('provider_unavailable', 'The sign-in service could not be reached.');
      }
    },
    held: () => stored.load(),
    async end(session) {
      try {
        let ending = accountSessionOf(session);
        const lapsed = session.expiresAt && Date.parse(session.expiresAt) <= now().getTime();
        // The service only takes a token that is still valid, and the refresh token outlives it.
        if (lapsed && session.refreshToken) ending = await accounts.renew(session.refreshToken);
        await accounts.signOut(ending);
      } catch {
        // Not reached: the session ends at the service when its own limit passes.
      }
    },
  };
}
