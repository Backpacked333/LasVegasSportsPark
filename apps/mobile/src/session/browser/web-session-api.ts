/**
 * The three routes behind a browser session (ADR-010; SPK-UX-001 as PA-23 proposes, §4.13), as the
 * page asks them. The refresh token is in a cookie only these routes receive, so no request here
 * carries a bearer token except the one that asks whose session it is.
 *
 * Only a refusal ends a session (`session_ended`, `sign_in_refused`). Everything else, an outage, a
 * lost answer or something in front of the API, is `provider_unavailable`: nothing is known, and the
 * session stays as it is (§4.12).
 *
 * When a token runs out is told in this device's time, measured from the answer's own `Date`: a
 * computer whose clock is wrong would otherwise renew before every request, or never.
 */
import {
  CLIENT_INFO_HEADER,
  OidcError,
  formatClientInfo,
  type ClientInfo,
  type FetchLike,
  type Schema,
} from '@sportspark/api-client';

/** The API itself waits up to 8 s for the sign-in service. */
export const WEB_SESSION_TIMEOUT_MS = 12_000;

export interface WebSessionApi {
  start(body: Schema<'StartWebSessionBody'>): Promise<Schema<'WebSession'>>;
  renew(): Promise<Schema<'WebSession'>>;
  end(): Promise<void>;
  /** The login account an access token belongs to; `null` when the API knows none for it. */
  accountOf(accessToken: string): Promise<string | null>;
}

const unavailable = () => new OidcError('provider_unavailable', 'The service did not answer.');

export function createWebSessionApi(options: {
  baseUrl: string;
  clientInfo: ClientInfo;
  fetch?: FetchLike;
  now: () => Date;
  timeoutMs?: number;
}): WebSessionApi {
  const doFetch: FetchLike = options.fetch ?? ((input, init) => fetch(input, init));

  /** How far this device's clock is ahead of the API's; 0 when the answer does not say. */
  const ahead = (date: string | null) => {
    const theirs = date === null ? Number.NaN : Date.parse(date);
    return Number.isNaN(theirs) ? 0 : options.now().getTime() - theirs;
  };

  /** The status and the body, or `provider_unavailable`. */
  async function ask(
    method: string,
    path: string,
    init: { body?: unknown; bearer?: string; keepalive?: boolean } = {},
  ): Promise<{ status: number; body: Record<string, unknown> | null; clockAheadMs: number }> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? WEB_SESSION_TIMEOUT_MS);
    try {
      const response = await doFetch(`${options.baseUrl}${path}`, {
        method,
        headers: {
          Accept: 'application/json',
          [CLIENT_INFO_HEADER]: formatClientInfo(options.clientInfo),
          ...(init.bearer ? { Authorization: `Bearer ${init.bearer}` } : {}),
          ...(init.body === undefined ? {} : { 'Content-Type': 'application/json' }),
        },
        ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
        ...(init.keepalive ? { keepalive: true } : {}),
        credentials: 'same-origin',
        cache: 'no-store',
        signal: controller.signal,
      });
      const text = await response.text();
      const parsed: unknown = text === '' ? null : JSON.parse(text);
      return {
        status: response.status,
        body: parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null,
        clockAheadMs: ahead(response.headers.get('date')),
      };
    } catch {
      throw unavailable();
    } finally {
      clearTimeout(timer);
    }
  }

  function sessionIn(answer: Awaited<ReturnType<typeof ask>>): Schema<'WebSession'> {
    const { accessToken, expiresAt } = answer.body ?? {};
    if (typeof accessToken !== 'string' || accessToken === '') throw unavailable();
    const expires = typeof expiresAt === 'string' ? Date.parse(expiresAt) : Number.NaN;
    return {
      accessToken,
      expiresAt: Number.isNaN(expires)
        ? null
        : new Date(expires + answer.clockAheadMs).toISOString(),
    };
  }

  return {
    async start(body) {
      const answer = await ask('POST', '/web-session', { body });
      if (answer.status === 400 || answer.status === 401) {
        throw new OidcError('sign_in_refused', 'The sign-in service refused this sign-in.');
      }
      if (answer.status !== 200) throw unavailable();
      return sessionIn(answer);
    },
    async renew() {
      const answer = await ask('POST', '/web-session/renew');
      if (answer.status === 401) {
        throw new OidcError('session_ended', 'The session ended. Sign in again.');
      }
      if (answer.status !== 200) throw unavailable();
      return sessionIn(answer);
    },
    async end() {
      const answer = await ask('DELETE', '/web-session', { keepalive: true });
      if (answer.status !== 204) throw unavailable();
    },
    async accountOf(accessToken) {
      const answer = await ask('GET', '/me', { bearer: accessToken });
      if (answer.status === 401) return null;
      const principal = answer.body?.['principal'] as { accountId?: unknown } | undefined;
      if (answer.status !== 200 || typeof principal?.accountId !== 'string') throw unavailable();
      return principal.accountId;
    },
  };
}
