/**
 * `AccountService` for GoTrue, the open source sign-in service behind the recorded proposal for
 * DEC-018 (pending). Plain HTTPS calls, no vendor library; everything that is particular to this
 * service is in this file, in `deploy/sign-in/` and in `scripts/check-sign-in-provider.mjs`. The
 * answers below were measured on the real service; `apps/staff/e2e/sign-in/run.mjs` walks them again.
 *
 * - `key` is the public key of the project that a hosted service asks for with every call. It says
 *   which project is meant and gives no rights (production.md section 3d closes what it could open).
 * - A second `signup` for an address that waits for its code answers as the first one, but keeps the
 *   first password; one for a confirmed address answers with a made-up person. Neither is told.
 *   `deploy/sign-in/access-token-hook.sql` ends that first password when the address is confirmed.
 * - A `logout` after an approval does not take the code back that the app is about to exchange.
 */
import {
  AccountError,
  type AccountErrorCode,
  type AccountService,
  type AccountSession,
  type AppRequest,
} from './account-service';

export interface GotrueOptions {
  /** The service's address, which is also its issuer: `https://<project>/auth/v1`. */
  url: string;
  /** The public key a hosted project asks for with every call; none for a service of your own. */
  key?: string;
  fetch?: (input: string, init: RequestInit) => Promise<Response>;
  now?: () => Date;
}

const TIMEOUT_MS = 15_000;
/** The name the service lists the authenticator under; there is one per person. */
const AUTHENTICATOR_NAME = 'Authenticator app';

type Json = Record<string, unknown>;
const isObject = (value: unknown): value is Json =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const text = (value: unknown): string | null =>
  typeof value === 'string' && value.length > 0 ? value : null;

/** The service's codes, in this site's words. */
const CODES: Record<string, AccountErrorCode> = {
  invalid_credentials: 'wrong_password',
  user_banned: 'wrong_password',
  email_not_confirmed: 'not_confirmed',
  otp_expired: 'wrong_code',
  mfa_verification_failed: 'wrong_code',
  mfa_verification_rejected: 'wrong_code',
  mfa_challenge_expired: 'wrong_code',
  weak_password: 'weak_password',
  same_password: 'same_password',
  email_address_invalid: 'address_refused',
  email_address_not_authorized: 'address_refused',
  signup_disabled: 'sign_up_closed',
  email_provider_disabled: 'sign_up_closed',
  over_request_rate_limit: 'too_many',
  insufficient_aal: 'second_step_needed',
  session_not_found: 'session_ended',
  session_expired: 'session_ended',
  refresh_token_not_found: 'session_ended',
  refresh_token_already_used: 'session_ended',
  bad_jwt: 'session_ended',
  no_authorization: 'session_ended',
  user_not_found: 'session_ended',
  oauth_authorization_not_found: 'request_ended',
};

/** The one refusal that tells a stranger something: see `sendMail`. */
const EMAIL_SENT_A_MOMENT_AGO = 'over_email_send_rate_limit';

const codeOf = (body: unknown): string | null =>
  isObject(body) ? (text(body.error_code) ?? text(body.code)) : null;

function errorCode(status: number, body: unknown, fallback?: AccountErrorCode): AccountErrorCode {
  const known = CODES[codeOf(body) ?? ''];
  if (known) return known;
  if (status === 429) return 'too_many';
  if (status >= 500) return 'unavailable';
  // Without a code of the service it is the gateway in front that refuses the call, not the person.
  if (status === 401) return 'unexpected';
  return fallback ?? 'unexpected';
}

/** The verified authenticator of the person an answer describes, and what is left of a set-up. */
function authenticators(user: unknown): { verified: string | null; unfinished: string[] } {
  const factors =
    isObject(user) && Array.isArray(user.factors) ? user.factors.filter(isObject) : [];
  const apps = factors.filter((f) => f.factor_type === 'totp' && text(f.id));
  return {
    verified: text(apps.find((f) => f.status === 'verified')?.id),
    unfinished: apps.filter((f) => f.status !== 'verified').map((f) => f.id as string),
  };
}

export function createGotrueAccountService(options: GotrueOptions): AccountService {
  const base = options.url.replace(/\/+$/, '');
  const now = options.now ?? (() => new Date());
  const send = options.fetch ?? ((input, init) => globalThis.fetch(input, init));

  /** One call. The answer of a refusal is only read for its code: its words are never shown. */
  async function call(
    method: 'GET' | 'POST' | 'PUT' | 'DELETE',
    path: string,
    given: {
      session?: AccountSession;
      body?: Json;
      fallback?: AccountErrorCode;
      /** A code of the service that counts as done. */
      accept?: string;
      keepalive?: boolean;
    } = {},
  ): Promise<unknown> {
    let response: Response;
    let body: unknown;
    try {
      response = await send(`${base}${path}`, {
        method,
        headers: {
          Accept: 'application/json',
          ...(options.key ? { apikey: options.key } : {}),
          ...(given.session ? { Authorization: `Bearer ${given.session.accessToken}` } : {}),
          ...(given.body ? { 'Content-Type': 'application/json' } : {}),
        },
        ...(given.body ? { body: JSON.stringify(given.body) } : {}),
        // Nothing of a person's sign-in belongs in the browser's cache, and the service needs no cookie.
        cache: 'no-store',
        credentials: 'omit',
        redirect: 'error',
        ...(given.keepalive ? { keepalive: true } : {}),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      const raw = await response.text();
      body = raw ? (JSON.parse(raw) as unknown) : null;
    } catch {
      throw new AccountError('unavailable');
    }
    if (!response.ok && given.accept !== undefined && codeOf(body) === given.accept) return null;
    if (!response.ok) throw new AccountError(errorCode(response.status, body, given.fallback));
    return body;
  }

  function sessionOf(body: unknown): AccountSession {
    const accessToken = isObject(body) ? text(body.access_token) : null;
    if (!isObject(body) || !accessToken) throw new AccountError('unexpected');
    const seconds = Number(body.expires_in);
    return {
      accessToken,
      refreshToken: text(body.refresh_token),
      // Counted on this device's clock, like every other expiry the site compares with "now".
      expiresAt:
        Number.isFinite(seconds) && seconds > 0
          ? new Date(now().getTime() + seconds * 1000).toISOString()
          : null,
      authenticatorId: authenticators(body.user).verified,
      email: isObject(body.user) ? text(body.user.email) : null,
    };
  }

  const verify = async (type: 'signup' | 'recovery', email: string, code: string) =>
    sessionOf(
      await call('POST', '/verify', {
        body: { type, email, token: code },
        fallback: 'wrong_code',
      }),
    );

  /**
   * Asks for an email. A second one within the minute is refused, but only for an address that has
   * an account: the page shows the same words either way, so that refusal is not passed on.
   */
  const sendMail = async (path: string, body: Json) => {
    await call('POST', path, {
      body,
      fallback: 'address_refused',
      accept: EMAIL_SENT_A_MOMENT_AGO,
    });
  };

  const request = (requestId: string) => `/oauth/authorizations/${encodeURIComponent(requestId)}`;

  return {
    async signIn(email, password) {
      return sessionOf(
        await call('POST', '/token?grant_type=password', {
          body: { email, password },
          fallback: 'wrong_password',
        }),
      );
    },
    createAccount: (email, password) => sendMail('/signup', { email, password }),
    sendConfirmationCode: (email) => sendMail('/resend', { type: 'signup', email }),
    confirmAddress: (email, code) => verify('signup', email, code),
    sendPasswordCode: (email) => sendMail('/recover', { email }),
    checkPasswordCode: (email, code) => verify('recovery', email, code),
    async setPassword(session, password) {
      await call('PUT', '/user', { session, body: { password } });
    },
    async current(session) {
      const user = await call('GET', '/user', { session, fallback: 'session_ended' });
      return {
        ...session,
        authenticatorId: authenticators(user).verified,
        email: isObject(user) ? text(user.email) : null,
      };
    },
    async renew(refreshToken) {
      return sessionOf(
        await call('POST', '/token?grant_type=refresh_token', {
          body: { refresh_token: refreshToken },
          fallback: 'session_ended',
        }),
      );
    },
    async signOut(session) {
      try {
        // `keepalive`: it is sent even when the page is left in the same moment.
        await call('POST', '/logout?scope=local', { session, keepalive: true });
      } catch (error) {
        if (error instanceof AccountError && error.code === 'session_ended') return;
        throw error;
      }
    },
    async beginAuthenticator(session) {
      // A set-up that was left halfway holds the name; its key was shown on a page long gone.
      const user = await call('GET', '/user', { session, fallback: 'session_ended' });
      const found = authenticators(user);
      if (found.verified) throw new AccountError('second_step_needed');
      for (const id of found.unfinished) {
        await call('DELETE', `/factors/${encodeURIComponent(id)}`, { session });
      }
      const body = await call('POST', '/factors', {
        session,
        body: { factor_type: 'totp', friendly_name: AUTHENTICATOR_NAME },
      });
      const id = isObject(body) ? text(body.id) : null;
      const secret = isObject(body) && isObject(body.totp) ? text(body.totp.secret) : null;
      if (!id || !secret) throw new AccountError('unexpected');
      return { id, secret };
    },
    async checkAuthenticator(session, id, code) {
      const factor = `/factors/${encodeURIComponent(id)}`;
      const challenge = await call('POST', `${factor}/challenge`, { session, body: {} });
      const challengeId = isObject(challenge) ? text(challenge.id) : null;
      if (!challengeId) throw new AccountError('unexpected');
      const checked = sessionOf(
        await call('POST', `${factor}/verify`, {
          session,
          body: { challenge_id: challengeId, code },
          fallback: 'wrong_code',
        }),
      );
      return { ...checked, authenticatorId: checked.authenticatorId ?? id };
    },
    async readAppRequest(session, requestId): Promise<AppRequest> {
      const body = await call('GET', request(requestId), { session, fallback: 'request_ended' });
      if (!isObject(body)) throw new AccountError('unexpected');
      const approved = text(body.redirect_url);
      if (approved) return { kind: 'approved', returnTo: approved };
      const clientId = isObject(body.client) ? text(body.client.id) : null;
      const returnTo = text(body.redirect_uri);
      if (!clientId || !returnTo) throw new AccountError('unexpected');
      return { kind: 'ask', clientId, returnTo };
    },
    async approveAppRequest(session, requestId) {
      const body = await call('POST', `${request(requestId)}/consent`, {
        session,
        body: { action: 'approve' },
        fallback: 'request_ended',
      });
      const returnTo = isObject(body) ? text(body.redirect_url) : null;
      if (!returnTo) throw new AccountError('unexpected');
      return { returnTo };
    },
  };
}
