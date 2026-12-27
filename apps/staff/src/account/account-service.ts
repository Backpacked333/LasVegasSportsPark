/**
 * What the site's own sign-in page and the staff site need from the sign-in service (§4.13, §4.14;
 * SPK-IAM-001; DEC-018, pending): a port, so that no screen knows which service it is. One adapter
 * speaks to a service that has no page of its own (`gotrue-account-service.ts`). A provider that
 * shows its own pages needs none of this: the build then uses the redirect (`VITE_SIGN_IN_PAGE`).
 *
 * Every refusal is an `AccountError` with a code. Its words are written here, never taken from the
 * service's answer, and hold no address, password, code or token, so one can be logged (§4.14).
 */

/** A signed-in person as the service answers it. Kept in memory or in a `SessionStore`, never in an address. */
export interface AccountSession {
  accessToken: string;
  refreshToken: string | null;
  /** ISO timestamp, when the service states it. */
  expiresAt: string | null;
  /** The person's authenticator app is set up; its code can be asked for. */
  authenticatorId: string | null;
  /** The address the person signs in with, when the answer names it. */
  email: string | null;
}

/** An app waits for this sign-in: who it is and where the answer goes. */
export type AppRequest =
  | { kind: 'ask'; clientId: string; returnTo: string }
  /** The service already holds an approval of this app by this person and answers at once. */
  | { kind: 'approved'; returnTo: string };

export type AccountErrorCode =
  /** The address or the password is not right; the service never says which. */
  | 'wrong_password'
  /** The password is right, but the address was never confirmed. */
  | 'not_confirmed'
  /** A code from an email or an authenticator app that is wrong, old or already used. */
  | 'wrong_code'
  | 'weak_password'
  /** The new password is the one in use. */
  | 'same_password'
  | 'address_refused'
  | 'sign_up_closed'
  | 'too_many'
  /** The person has an authenticator app: its code comes first. */
  | 'second_step_needed'
  | 'session_ended'
  /** The app's request is unknown, used or too old. */
  | 'request_ended'
  | 'unavailable'
  | 'unexpected';

const MESSAGES: Record<AccountErrorCode, string> = {
  wrong_password: 'The address or the password was refused.',
  not_confirmed: 'The address is not confirmed.',
  wrong_code: 'The code was refused.',
  weak_password: 'The password is too weak.',
  same_password: 'The password is the one already in use.',
  address_refused: 'The address was refused.',
  sign_up_closed: 'New accounts are turned off at the sign-in service.',
  too_many: 'Too many tries.',
  second_step_needed: 'The second step is needed first.',
  session_ended: 'The session has ended.',
  request_ended: 'The sign-in request has ended.',
  unavailable: 'The sign-in service could not be reached.',
  unexpected: 'The sign-in service gave an answer this site does not know.',
};

export class AccountError extends Error {
  readonly code: AccountErrorCode;
  constructor(code: AccountErrorCode) {
    super(MESSAGES[code]);
    this.name = 'AccountError';
    this.code = code;
  }
}

/** The code of any failure; one that is not an `AccountError` is a fault of this site. */
export const accountErrorCode = (error: unknown): AccountErrorCode =>
  error instanceof AccountError ? error.code : 'unexpected';

export interface AccountService {
  signIn(email: string, password: string): Promise<AccountSession>;
  /**
   * Asks for an account. The answer is the same whether or not the address has one, so nobody
   * learns who has an account here; a code goes to an address that is new or not confirmed yet.
   */
  createAccount(email: string, password: string): Promise<void>;
  sendConfirmationCode(email: string): Promise<void>;
  /**
   * The typed code proves the address. Whoever proves it sets the password (`setPassword`); one that
   * was typed before the proof, by whoever that was, no longer opens the account.
   */
  confirmAddress(email: string, code: string): Promise<AccountSession>;
  sendPasswordCode(email: string): Promise<void>;
  checkPasswordCode(email: string, code: string): Promise<AccountSession>;
  setPassword(session: AccountSession, password: string): Promise<void>;
  /** The session with its state read again, for a page that was opened with a stored one. */
  current(session: AccountSession): Promise<AccountSession>;
  renew(refreshToken: string): Promise<AccountSession>;
  /** Ends this one session; a session that has already ended counts as done. */
  signOut(session: AccountSession): Promise<void>;
  /** Starts setting up an authenticator app; `secret` is shown once and kept nowhere. */
  beginAuthenticator(session: AccountSession): Promise<{ id: string; secret: string }>;
  /** Checks a code of the app: finishes the set-up, or is the second step of a sign-in. */
  checkAuthenticator(session: AccountSession, id: string, code: string): Promise<AccountSession>;
  readAppRequest(session: AccountSession, requestId: string): Promise<AppRequest>;
  /** Approves once and gives the app's return address with its one-time code. */
  approveAppRequest(session: AccountSession, requestId: string): Promise<{ returnTo: string }>;
}
