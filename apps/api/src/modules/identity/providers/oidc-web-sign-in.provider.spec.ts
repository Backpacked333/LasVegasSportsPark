/**
 * The three endings of a call to the sign-in service (ADR-010, §4.12, §5.2): only a refusal ends a
 * family's session. The service is a small server on this machine that answers as each test says.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Logger } from '@nestjs/common';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FixedClock } from '../../../kernel';
import { OidcWebSignInProvider } from './oidc-web-sign-in.provider';

const NONCE = 'n'.repeat(32);
const jwt = (claims: object) =>
  `${Buffer.from('{"alg":"none"}').toString('base64url')}.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.x`;

describe('OidcWebSignInProvider (ADR-010, §4.12, §5.2)', () => {
  const clock = new FixedClock('2026-12-27T12:00:00.000Z');
  let server: Server;
  let issuer: string;
  /** What the token and revocation endpoints answer; `null` hangs. */
  let answer: { status: number; body: unknown; headers?: Record<string, string> } | null;
  /** Answers one call at a time instead of `answer`. */
  let respond: (() => { status: number; body: unknown }) | null;
  let discovery: Record<string, unknown> | null;
  let asked: Array<{ path: string; form: URLSearchParams }>;
  let lines: unknown[];

  beforeEach(async () => {
    asked = [];
    lines = [];
    respond = null;
    vi.spyOn(Logger.prototype, 'warn').mockImplementation((line: unknown) => void lines.push(line));
    const handle = async (req: IncomingMessage, res: ServerResponse) => {
      let text = '';
      for await (const chunk of req) text += String(chunk);
      asked.push({ path: req.url ?? '', form: new URLSearchParams(text) });
      const reply: typeof answer =
        req.url === '/.well-known/openid-configuration'
          ? documentOf()
          : respond
            ? respond()
            : answer;
      if (reply === null) return;
      res.writeHead(reply.status, { 'content-type': 'application/json', ...reply.headers });
      res.end(typeof reply.body === 'string' ? reply.body : JSON.stringify(reply.body));
    };
    const documentOf = () =>
      discovery ? { status: 200, body: discovery, headers: {} } : { status: 503, body: {} };
    server = createServer((req, res) => void handle(req, res));
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    issuer = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    discovery = {
      issuer,
      token_endpoint: `${issuer}/token`,
      revocation_endpoint: `${issuer}/revoke`,
    };
    answer = {
      status: 200,
      body: {
        access_token: 'opaque',
        id_token: jwt({ nonce: NONCE }),
        expires_in: 600,
        refresh_token: 'r2',
      },
    };
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });

  const provider = (timeoutMs = 2_000) =>
    new OidcWebSignInProvider(
      {
        issuer,
        clientId: 'browser-app',
        redirectUri: 'https://play.example.test/sign-in',
        timeoutMs,
      },
      clock,
    );
  const exchange = (p = provider()) =>
    p.exchange({ code: 'the-code', codeVerifier: 'v'.repeat(43), nonce: NONCE });

  it('exchanges a code as the browser app, for its one address, with the verifier', async () => {
    const outcome = await exchange();
    expect(outcome).toEqual({
      kind: 'granted',
      tokens: {
        accessToken: 'opaque',
        refreshToken: 'r2',
        expiresAt: new Date('2026-12-27T12:10:00.000Z'),
      },
    });
    expect(Object.fromEntries(asked.at(-1)?.form ?? [])).toEqual({
      grant_type: 'authorization_code',
      code: 'the-code',
      code_verifier: 'v'.repeat(43),
      redirect_uri: 'https://play.example.test/sign-in',
      client_id: 'browser-app',
    });
  });

  it("the token's own expiry wins over the answer's", async () => {
    const exp = Date.parse('2026-12-27T12:05:00.000Z') / 1000;
    answer = {
      status: 200,
      body: { access_token: jwt({ exp }), id_token: jwt({ nonce: NONCE }), expires_in: 9_999 },
    };
    expect(await exchange()).toMatchObject({
      tokens: { expiresAt: new Date(exp * 1000), refreshToken: null },
    });
  });

  it('§4.14: an ID token with another nonce belongs to another sign-in and is refused', async () => {
    const withNonce = (nonce: string) => ({
      status: 200,
      body: { access_token: 'a', id_token: jwt({ nonce }), refresh_token: 'r' },
    });
    answer = withNonce('m'.repeat(32));
    expect(await exchange()).toEqual({ kind: 'refused' });
    answer = withNonce(NONCE);
    expect(await exchange()).toMatchObject({ kind: 'granted' });
  });

  it('a spent code or an ended session is refused', async () => {
    answer = { status: 400, body: { error: 'invalid_grant' } };
    expect(await exchange()).toEqual({ kind: 'refused' });
    expect(await provider().renew('r1')).toEqual({ kind: 'refused' });
  });

  it('§4.12: an outage, a busy service or our own wrong settings never read as a refusal', async () => {
    const cases: Array<[string, typeof answer]> = [
      ['down', { status: 503, body: {} }],
      ['busy', { status: 429, body: { error: 'too_many_requests' } }],
      ['a gateway page', { status: 403, body: '<html>blocked</html>' }],
      ['our client id is wrong', { status: 401, body: { error: 'invalid_client' } }],
      ['no token in the answer', { status: 200, body: {} }],
      ['an endless answer', { status: 200, body: `"${'x'.repeat(300 * 1024)}"` }],
      ['sent elsewhere', { status: 307, body: {}, headers: { location: `${issuer}/other` } }],
    ];
    for (const [what, reply] of cases) {
      answer = reply;
      expect(await provider().renew('r1'), what).toEqual({ kind: 'unavailable' });
    }
    // The redirect was not followed: the refresh token went to no other address.
    expect(asked.map((a) => a.path)).not.toContain('/other');
    answer = null;
    expect(await provider(100).renew('r1'), 'no answer in time').toEqual({ kind: 'unavailable' });
  });

  it("the service's published addresses must be its own and encrypted", async () => {
    for (const wrong of [
      null,
      { ...discovery, issuer: 'https://elsewhere.example.test' },
      { ...discovery, token_endpoint: 'http://identity.example.test/token' },
    ]) {
      const before = discovery;
      discovery = wrong;
      expect(await provider().renew('r1')).toEqual({ kind: 'unavailable' });
      discovery = before;
    }
    expect(asked.every((a) => a.path === '/.well-known/openid-configuration')).toBe(true);
  });

  it('reads the addresses again after ten minutes and keeps the last known ones in an outage', async () => {
    const p = provider();
    const reads = () => asked.filter((a) => a.path.startsWith('/.well-known')).length;
    await p.renew('r1');
    await p.renew('r1');
    expect(reads()).toBe(1);
    clock.advance(11 * 60_000);
    discovery = null;
    expect(await p.renew('r1')).toMatchObject({ kind: 'granted' });
    expect(reads()).toBe(2);
  });

  it('RFC 7009: ends the session at the service, and says when it could not', async () => {
    expect(await provider().revoke('r1')).toBe(true);
    expect(asked.at(-1)?.path).toBe('/revoke');
    expect(asked.at(-1)?.form.get('token')).toBe('r1');
    answer = { status: 500, body: {} };
    expect(await provider().revoke('r1')).toBe(false);
  });

  it('§4.13: without a revocation address the token is used up, so a copy of it is worthless', async () => {
    discovery = { issuer, token_endpoint: `${issuer}/token` };
    const answers = ['r2', 'r3'];
    respond = () => ({ status: 200, body: { access_token: 'a', refresh_token: answers.shift() } });
    expect(await provider().revoke('r1')).toBe(true);
    // Twice: a service may still take the last token before the current one.
    expect(asked.map((call) => call.form.get('refresh_token')).filter(Boolean)).toEqual([
      'r1',
      'r2',
    ]);
    expect(lines).toEqual([]);

    respond = () => ({ status: 400, body: { error: 'invalid_grant' } });
    expect(await provider().revoke('r1')).toBe(true);

    // One that keeps the token, or does not answer: the copy is still good, and that is said.
    for (const status of [200, 503]) {
      lines.length = 0;
      respond = () => ({ status, body: { access_token: 'a', refresh_token: 'r1' } });
      expect(await provider().revoke('r1')).toBe(false);
      expect(lines.at(-1)).toMatchObject({ call: 'revoke', error: 'session_not_ended' });
    }
  });

  it('§4.14: what is logged holds no code, verifier, token or free text', async () => {
    answer = { status: 400, body: { error: 'no such user nora@example.test', token: 'r1' } };
    await exchange();
    await provider().renew('secret-refresh');
    await provider().revoke('secret-refresh');
    expect(lines).toHaveLength(3);
    expect(JSON.stringify(lines)).not.toMatch(/the-code|vvv|secret-refresh|nora/);
    expect(lines[0]).toEqual({
      message: 'sign-in service',
      call: 'exchange',
      status: 400,
      error: null,
    });
  });
});
