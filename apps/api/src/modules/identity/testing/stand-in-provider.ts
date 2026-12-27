/**
 * The least of an OpenID provider, for tests of the whole sign-in path (§4.13, §5.2; DEC-018 leaves
 * the provider open): discovery, authorization with PKCE, tokens, refresh, published keys. It runs
 * on this machine only and signs in whoever the test says is at the keyboard.
 *
 * Two ways in: `signInPage(url)` answers the authorization address directly (a test without a
 * browser), and `GET /authorize` serves the page a browser opens, with one field for the email.
 */
import { createHash, randomBytes } from 'node:crypto';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { newId } from '@sportspark/contracts';
import { SignJWT, exportJWK, generateKeyPair, type CryptoKey } from 'jose';

export interface StandInPerson {
  subject: string;
  claims: Record<string, unknown>;
}

interface Answer {
  status: number;
  body: unknown;
  headers?: Record<string, string>;
}

interface Grant {
  person: StandInPerson;
  clientId: string;
  challenge: string;
  redirectUri: string;
  nonce: string;
}

const PAGE = `<!doctype html><html lang="en"><head><title>Stand-in sign-in</title></head><body>
<h1>Stand-in sign-in</h1><form method="get" action="/signed-in">__FIELDS__
<label>Email <input name="email" type="email" required></label><button>Continue</button></form>
</body></html>`;

export class StandInProvider {
  issuer = '';
  /** Who is at the keyboard of the provider's own sign-in page. */
  person: StandInPerson = { subject: 'nobody', claims: {} };
  /** Accounts the browser page signs in by email; an unknown email becomes a new account. */
  readonly byEmail = new Map<string, StandInPerson>();
  private readonly codes = new Map<string, Grant>();
  private readonly refreshTokens = new Map<string, { person: StandInPerson; clientId: string }>();
  private privateKey!: CryptoKey;
  private jwk: Record<string, unknown> = {};
  private server!: Server;

  constructor(
    private readonly options: { clientIds: readonly string[]; audience: string; port?: number },
  ) {}

  async start(): Promise<void> {
    const pair = await generateKeyPair('RS256', { extractable: true });
    this.privateKey = pair.privateKey;
    this.jwk = { ...(await exportJWK(pair.publicKey)), kid: 'key-1', alg: 'RS256', use: 'sig' };
    this.server = createServer((req, res) => {
      void this.answer(req).then(({ status, body, headers }) => {
        res.writeHead(status, {
          'content-type': 'application/json',
          'access-control-allow-origin': '*',
          'access-control-allow-headers': '*',
          ...headers,
        });
        res.end(typeof body === 'string' ? body : JSON.stringify(body));
      });
    });
    await new Promise<void>((resolve) =>
      this.server.listen(this.options.port ?? 0, '127.0.0.1', resolve),
    );
    this.issuer = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }

  async stop(): Promise<void> {
    this.server.closeAllConnections();
    await new Promise((resolve) => this.server.close(resolve));
  }

  /** The person signs in on the provider's page: the address the browser is then sent to. */
  signInPage(authorizeUrl: string): string {
    const url = new URL(authorizeUrl);
    if (`${url.origin}${url.pathname}` !== `${this.issuer}/authorize`) {
      throw new Error(`not this provider's authorization address: ${url.origin}${url.pathname}`);
    }
    return this.grant(url.searchParams, this.person);
  }

  private grant(ask: URLSearchParams, person: StandInPerson): string {
    const clientId = ask.get('client_id') ?? '';
    if (!this.options.clientIds.includes(clientId)) throw new Error(`unknown client ${clientId}`);
    if (ask.get('code_challenge_method') !== 'S256') throw new Error('PKCE with S256 is required');
    const code = randomBytes(16).toString('hex');
    this.codes.set(code, {
      person,
      clientId,
      challenge: ask.get('code_challenge') ?? '',
      redirectUri: ask.get('redirect_uri') ?? '',
      nonce: ask.get('nonce') ?? '',
    });
    const back = new URL(ask.get('redirect_uri') ?? '');
    back.searchParams.set('code', code);
    back.searchParams.set('state', ask.get('state') ?? '');
    return back.toString();
  }

  private async sign(claims: Record<string, unknown>, audience: string, subject: string) {
    const now = Math.floor(Date.now() / 1000);
    return new SignJWT(claims)
      .setProtectedHeader({ alg: 'RS256', kid: 'key-1' })
      .setIssuer(this.issuer)
      .setAudience(audience)
      .setSubject(subject)
      .setIssuedAt(now)
      .setExpirationTime(now + 600)
      .sign(this.privateKey);
  }

  private async tokens(
    person: StandInPerson,
    clientId: string,
    grant: Grant | null,
  ): Promise<Answer> {
    const refresh = randomBytes(16).toString('hex');
    this.refreshTokens.set(refresh, { person, clientId });
    return {
      status: 200,
      body: {
        token_type: 'Bearer',
        access_token: await this.sign(
          { ...person.claims, sid: newId() },
          this.options.audience,
          person.subject,
        ),
        ...(grant === null
          ? {}
          : { id_token: await this.sign({ nonce: grant.nonce }, grant.clientId, person.subject) }),
        refresh_token: refresh,
        expires_in: 600,
      },
    };
  }

  /** The browser's sign-in: the page with the form, and the redirect back once it is sent. */
  private browserPage(url: URL): Answer {
    if (url.pathname === '/authorize') {
      const fields = [...url.searchParams]
        .map(([name, value]) => {
          const safe = (text: string) => text.replaceAll('&', '&amp;').replaceAll('"', '&quot;');
          return `<input type="hidden" name="${safe(name)}" value="${safe(value)}">`;
        })
        .join('');
      return {
        status: 200,
        body: PAGE.replace('__FIELDS__', () => fields),
        headers: { 'content-type': 'text/html' },
      };
    }
    const email = (url.searchParams.get('email') ?? '').toLowerCase();
    const person = this.byEmail.get(email) ?? {
      subject: `stand-in-${newId()}`,
      claims: { email, email_verified: true },
    };
    this.byEmail.set(email, person);
    return { status: 302, body: '', headers: { location: this.grant(url.searchParams, person) } };
  }

  private async answer(req: IncomingMessage): Promise<Answer> {
    const url = new URL(req.url ?? '/', this.issuer);
    if (req.method === 'OPTIONS') return { status: 204, body: '' };
    if (url.pathname === '/authorize' || url.pathname === '/signed-in') {
      return this.browserPage(url);
    }
    if (url.pathname === '/.well-known/openid-configuration') {
      return {
        status: 200,
        body: {
          issuer: this.issuer,
          authorization_endpoint: `${this.issuer}/authorize`,
          token_endpoint: `${this.issuer}/token`,
          revocation_endpoint: `${this.issuer}/revoke`,
          jwks_uri: `${this.issuer}/jwks.json`,
        },
      };
    }
    if (url.pathname === '/jwks.json') return { status: 200, body: { keys: [this.jwk] } };
    if (url.pathname !== '/token' && url.pathname !== '/revoke') return { status: 404, body: {} };
    let text = '';
    for await (const chunk of req) text += String(chunk);
    const form = new URLSearchParams(text);
    if (url.pathname === '/revoke') {
      // RFC 7009 §2.2: 200 also for a token it does not know.
      this.refreshTokens.delete(form.get('token') ?? '');
      return { status: 200, body: {} };
    }
    const refused = { status: 400, body: { error: 'invalid_grant' } };
    if (form.get('grant_type') === 'refresh_token') {
      const session = this.refreshTokens.get(form.get('refresh_token') ?? '');
      // RFC 6749 §6: a refresh token belongs to the application it was issued to.
      if (!session || session.clientId !== form.get('client_id')) return refused;
      this.refreshTokens.delete(form.get('refresh_token') ?? '');
      return this.tokens(session.person, session.clientId, null);
    }
    const code = form.get('code') ?? '';
    const grant = this.codes.get(code);
    this.codes.delete(code); // one code, one exchange
    const proof = createHash('sha256')
      .update(form.get('code_verifier') ?? '')
      .digest('base64url');
    if (
      !grant ||
      grant.clientId !== form.get('client_id') ||
      grant.challenge !== proof ||
      grant.redirectUri !== form.get('redirect_uri')
    ) {
      return refused;
    }
    return this.tokens(grant.person, grant.clientId, grant);
  }
}

/**
 * What these tests use of the sign-in code both apps ship. The API package does not depend on the
 * clients, so the module is loaded from its source and described here.
 */
export interface OidcTokens {
  bearerToken: string;
  expiresAt: string | null;
  refreshToken: string | null;
}
export interface OidcClient {
  discoverOidc(config: object, platform: object): Promise<object>;
  beginAuthorization(
    config: object,
    endpoints: object,
    platform: object,
  ): Promise<{ url: string; pending: object }>;
  completeAuthorization(
    config: object,
    endpoints: object,
    platform: object,
    pending: object,
    callbackUrl: string,
  ): Promise<OidcTokens>;
  refreshTokens(
    config: object,
    endpoints: object,
    platform: object,
    refreshToken: string,
  ): Promise<OidcTokens>;
}
export async function loadOidcClient(): Promise<OidcClient> {
  // Looked up here: the browser check of the customer app loads this file without a bundler.
  const module = path.resolve(__dirname, '../../../../../../packages/api-client/src/oidc.ts');
  return (await import(/* @vite-ignore */ module)) as OidcClient;
}

/** What an app gives the sign-in code: this machine's network, randomness, hashing and time. */
export const oidcPlatform = {
  fetch: (url: string, init?: RequestInit) => fetch(url, init),
  randomBytes: (length: number) => new Uint8Array(randomBytes(length)),
  sha256: async (data: Uint8Array) => new Uint8Array(createHash('sha256').update(data).digest()),
  now: () => new Date(),
};

/** What an app does when `person` presses "Continue to sign-in", from discovery to the tokens. */
export async function signInThrough(
  provider: StandInProvider,
  config: { clientId: string; redirectUri: string },
  person: StandInPerson,
): Promise<OidcTokens> {
  const client = await loadOidcClient();
  const full = { ...config, issuer: provider.issuer };
  provider.person = person;
  const endpoints = await client.discoverOidc(full, oidcPlatform);
  const { url, pending } = await client.beginAuthorization(full, endpoints, oidcPlatform);
  const callback = provider.signInPage(url);
  return client.completeAuthorization(full, endpoints, oidcPlatform, pending, callback);
}
