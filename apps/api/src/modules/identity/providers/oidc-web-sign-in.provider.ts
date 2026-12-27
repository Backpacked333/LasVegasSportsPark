import { Logger } from '@nestjs/common';
import { decodeJwt } from 'jose';
import type { Clock } from '../../../kernel';
import type { SignInOutcome, WebSignInProviderPort } from './web-sign-in.provider';

/** The longest one call may take before the person is told to try again (technical value). */
const CALL_TIMEOUT_MS = 8_000;
/** How long the service's published addresses are used before they are read again. */
const DISCOVERY_MAX_AGE_MS = 10 * 60_000;
/** Longest answer read, so a misbehaving host cannot fill the process's memory. */
const MAX_ANSWER_BYTES = 256 * 1024;

/**
 * RFC 6749 §5.2: errors that say this deployment is set up wrongly, not that the person's session
 * ended. Treating them as a refusal would sign every family out over a typing mistake.
 */
const OUR_FAULT = new Set([
  'invalid_client',
  'unauthorized_client',
  'unsupported_grant_type',
  'invalid_scope',
]);

interface Endpoints {
  token: string;
  revocation: string | null;
}

type Answer = { status: number; body: Record<string, unknown> | null } | null;

/**
 * The managed sign-in service behind `WebSignInProviderPort` (ADR-010, §5.2, DEC-018): the token
 * and revocation endpoints of any OpenID Connect provider, as the browser app's public client. It
 * names no vendor. The clients' half (starting a sign-in, checking the state) is
 * `packages/api-client/src/oidc.ts`.
 *
 * Nothing secret is logged: only which call failed, the status and the service's error code (§4.14).
 */
export class OidcWebSignInProvider implements WebSignInProviderPort {
  private readonly logger = new Logger('WebSignIn');
  private discovered: { endpoints: Endpoints; at: number } | null = null;

  constructor(
    private readonly settings: {
      issuer: string;
      clientId: string;
      /** Where the service sends the browser back: fixed here, never taken from a request. */
      redirectUri: string;
      timeoutMs?: number;
    },
    private readonly clock: Clock,
  ) {}

  async exchange(request: {
    code: string;
    codeVerifier: string;
    nonce: string;
  }): Promise<SignInOutcome> {
    return this.grant(
      'exchange',
      {
        grant_type: 'authorization_code',
        code: request.code,
        redirect_uri: this.settings.redirectUri,
        code_verifier: request.codeVerifier,
      },
      { nonce: request.nonce },
    );
  }

  renew(refreshToken: string): Promise<SignInOutcome> {
    return this.grant('renew', { grant_type: 'refresh_token', refresh_token: refreshToken }, null);
  }

  async revoke(refreshToken: string): Promise<boolean> {
    const endpoints = await this.endpoints();
    if (!endpoints) return false; // reported there
    if (!endpoints.revocation) return this.useUp(refreshToken);
    const answer = await this.call(endpoints.revocation, {
      token: refreshToken,
      token_type_hint: 'refresh_token',
      client_id: this.settings.clientId,
    });
    const ended = answer !== null && answer.status >= 200 && answer.status < 300;
    if (!ended) this.report('revoke', answer);
    return ended;
  }

  /**
   * A service without a revocation address (RFC 7009) still takes each refresh token once: renewing
   * and throwing the answer away leaves a copy of the token worthless. Twice, because a service may
   * go on accepting the last one before the current, for an answer that got lost.
   */
  private async useUp(refreshToken: string): Promise<boolean> {
    let token = refreshToken;
    for (let time = 0; time < 2; time += 1) {
      const outcome = await this.renew(token);
      if (outcome.kind === 'refused') return true; // it had ended already
      const next = outcome.kind === 'granted' ? outcome.tokens.refreshToken : null;
      if (next === null || next === token) {
        this.report('revoke', { status: 200, body: { error: 'session_not_ended' } });
        return false;
      }
      token = next;
    }
    return true;
  }

  private async grant(
    call: 'exchange' | 'renew',
    form: Record<string, string>,
    signIn: { nonce: string } | null,
  ): Promise<SignInOutcome> {
    const endpoints = await this.endpoints();
    if (!endpoints) return { kind: 'unavailable' };
    const answer = await this.call(endpoints.token, {
      ...form,
      client_id: this.settings.clientId,
    });
    const body = answer?.body;
    if (!answer || !body) {
      this.report(call, answer);
      return { kind: 'unavailable' };
    }
    if (answer.status >= 200 && answer.status < 300) return this.granted(call, body, signIn);
    this.report(call, answer);
    const busy = answer.status === 408 || answer.status === 429;
    const refused =
      answer.status >= 400 &&
      answer.status < 500 &&
      !busy &&
      !OUR_FAULT.has(String(body['error'] ?? ''));
    return { kind: refused ? 'refused' : 'unavailable' };
  }

  private granted(
    call: 'exchange' | 'renew',
    body: Record<string, unknown>,
    signIn: { nonce: string } | null,
  ): SignInOutcome {
    const accessToken = body['access_token'];
    if (typeof accessToken !== 'string' || accessToken === '') {
      this.report(call, { status: 200, body: { error: 'no_access_token' } });
      return { kind: 'unavailable' };
    }
    // OpenID Connect Core §3.1.3.7: the ID token came straight from the token endpoint, so only its
    // nonce is read: it must be the one this browser's sign-in was started with.
    // An answer without an ID token proves nothing about that, so it counts as another one's.
    const idToken = body['id_token'];
    const named = typeof idToken === 'string';
    if (signIn && (!named || claimsOf(idToken)['nonce'] !== signIn.nonce)) {
      const error = named ? 'nonce_mismatch' : 'no_id_token';
      this.report(call, { status: 200, body: { error } });
      return { kind: 'refused' };
    }
    const refresh = body['refresh_token'];
    return {
      kind: 'granted',
      tokens: {
        accessToken,
        expiresAt: this.expiryOf(accessToken, body['expires_in']),
        refreshToken: typeof refresh === 'string' && refresh !== '' ? refresh : null,
      },
    };
  }

  private expiryOf(accessToken: string, expiresIn: unknown): Date | null {
    const exp = claimsOf(accessToken)['exp'];
    if (typeof exp === 'number') return new Date(exp * 1000);
    return typeof expiresIn === 'number'
      ? new Date(this.clock.now().getTime() + expiresIn * 1000)
      : null;
  }

  /** The service's addresses; the last known ones while it does not answer for new ones. */
  private async endpoints(): Promise<Endpoints | null> {
    const now = this.clock.now().getTime();
    if (this.discovered && Math.abs(now - this.discovered.at) < DISCOVERY_MAX_AGE_MS) {
      return this.discovered.endpoints;
    }
    const issuer = trimSlash(this.settings.issuer);
    const answer = await this.call(`${issuer}/.well-known/openid-configuration`, null);
    const document = answer?.status === 200 ? answer.body : null;
    const token = document?.['token_endpoint'];
    const revocation = document?.['revocation_endpoint'];
    if (
      typeof document?.['issuer'] !== 'string' ||
      // OpenID Connect Discovery §4.3: a document of another issuer is not this service's.
      trimSlash(document['issuer']) !== issuer ||
      !encrypted(token)
    ) {
      this.report('discovery', answer);
      return this.discovered?.endpoints ?? null;
    }
    const endpoints = { token, revocation: encrypted(revocation) ? revocation : null };
    this.discovered = { endpoints, at: now };
    return endpoints;
  }

  /** One call; null when no answer could be read. `form` null reads, otherwise posts. */
  private async call(url: string, form: Record<string, string> | null): Promise<Answer> {
    try {
      const response = await fetch(url, {
        headers: { accept: 'application/json' },
        ...(form ? { method: 'POST', body: new URLSearchParams(form) } : {}),
        signal: AbortSignal.timeout(this.settings.timeoutMs ?? CALL_TIMEOUT_MS),
        // A redirect would send a family's session to a host nobody configured.
        redirect: 'manual',
      });
      const text = await readLimited(response);
      return { status: response.status, body: jsonObject(text) };
    } catch {
      return null;
    }
  }

  private report(call: string, answer: Answer): void {
    const error = answer?.body?.['error'];
    this.logger.warn({
      message: 'sign-in service',
      call,
      status: answer?.status ?? null,
      // Only a code in the form RFC 6749 gives it; free text could name a person.
      error: typeof error === 'string' && /^[a-z_]{1,60}$/.test(error) ? error : null,
    });
  }
}

const trimSlash = (value: string) => value.replace(/\/+$/, '');

function encrypted(url: unknown): url is string {
  if (typeof url !== 'string' || !URL.canParse(url)) return false;
  const { protocol, hostname } = new URL(url);
  const local = hostname === 'localhost' || hostname === '127.0.0.1';
  return protocol === 'https:' || (protocol === 'http:' && local);
}

function claimsOf(jwt: string): Record<string, unknown> {
  try {
    return decodeJwt(jwt);
  } catch {
    return {}; // an opaque token
  }
}

function jsonObject(text: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(text);
    return value !== null && typeof value === 'object' && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

async function readLimited(response: Response): Promise<string> {
  if (!response.body) return '';
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of response.body) {
    const bytes = chunk as Uint8Array;
    size += bytes.byteLength;
    if (size > MAX_ANSWER_BYTES) throw new Error('answer too large');
    chunks.push(bytes);
  }
  return Buffer.concat(chunks).toString('utf8');
}
