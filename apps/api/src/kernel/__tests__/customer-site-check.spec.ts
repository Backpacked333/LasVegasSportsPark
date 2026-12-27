import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { brotliCompressSync } from 'node:zlib';
import { afterEach, describe, expect, it } from 'vitest';
import {
  checkCustomerSite,
  customerSiteHeaders,
} from '../../../../../scripts/check-customer-site.mjs';

/**
 * §4.14, ADR-012 The check of the browser app's deployed address, against a small site that can be
 * wrong in one way at a time. deploy/rehearse.sh runs it against the real proxy and API over TLS.
 */
describe('§4.14, ADR-012 the check of the deployed browser app', () => {
  const servers: http.Server[] = [];
  afterEach(() => {
    for (const server of servers.splice(0)) server.close();
  });

  const SCRIPT = '/_expo/static/js/web/entry-1.js';
  const POLICY =
    '<meta http-equiv="Content-Security-Policy" content="connect-src &#39;self&#39; https://identity.example.test/">';

  interface Wrong {
    drop?: string;
    policy?: string;
    /** Another page than the app's at an address of the app. */
    links?: 'own-page';
    /** What a missing built file answers with. */
    missing?: 'page' | 'kept';
    /** The answers of `POST /v1/web-session/renew`. */
    session?: 'off' | 'anyone';
    deletion?: 'page';
    /** The built script may be kept by a browser: not when false. */
    kept?: boolean;
    /** The built script is sent in its smallest form: not when false. */
    small?: boolean;
    /** The built script is sent as a part of itself, which a browser may not keep. */
    partial?: boolean;
  }

  async function problems(wrong: Wrong = {}): Promise<string[]> {
    const page = `<head>${wrong.policy ?? POLICY}</head><div id="root"></div><script src="${SCRIPT}" defer></script>`;
    let own = '';
    const server = http.createServer((request, response) => {
      const { pathname } = new URL(request.url ?? '/', 'http://site');
      const answer = (status: number, type: string, body: string): void => {
        response.statusCode = status;
        response.setHeader('content-type', type);
        response.end(body);
      };
      for (const { key, value } of customerSiteHeaders()) {
        if (key !== wrong.drop) response.setHeader(key, value);
      }
      if (pathname === '/v1/ready') return answer(200, 'application/json', '{"status":"ready"}');
      if (pathname === '/v1/web-session/renew') {
        if (wrong.session === 'off') return answer(404, 'application/json', '{}');
        const allowed = wrong.session === 'anyone' || request.headers.origin === own;
        return answer(allowed ? 401 : 403, 'application/json', '{}');
      }
      if (pathname === SCRIPT) {
        if (wrong.kept !== false) response.setHeader('cache-control', 'max-age=1, immutable');
        if (wrong.small === false) return answer(200, 'text/javascript', 'ok');
        expect(request.headers['accept-encoding']).toMatch(/\bbr\b/);
        response.setHeader('content-type', 'text/javascript');
        response.setHeader('content-encoding', 'br');
        response.statusCode = wrong.partial ? 206 : 200;
        return void response.end(brotliCompressSync('ok'));
      }
      if (/^\/(_expo|assets)\//.test(pathname)) {
        if (wrong.missing === 'page') return answer(200, 'text/html', page);
        if (wrong.missing === 'kept') response.setHeader('cache-control', 'max-age=9, immutable');
        return answer(404, 'text/plain', '');
      }
      if (pathname.startsWith('/.well-known/')) return answer(404, 'text/plain', '');
      if (pathname.startsWith('/delete-account') && wrong.deletion !== 'page') {
        return answer(200, 'text/html', '<h1>Delete your account</h1>');
      }
      if (pathname.startsWith('/link') && wrong.links === 'own-page') {
        return answer(200, 'text/html', '<title>A link</title>');
      }
      return answer(200, 'text/html', page);
    });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    own = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    // Plain http is itself refused; the rehearsal checks the real thing over TLS.
    return (await checkCustomerSite(own)).filter((w) => w !== 'the site must be served over https');
  }

  it('passes when all is well, and names the header that is missing', async () => {
    expect(await problems()).toEqual([]);
    const missing = await problems({ drop: 'Content-Security-Policy' });
    // The page, three addresses of the app, and its script.
    expect(missing).toHaveLength(5);
    expect(missing[0]).toMatch(/^\/: Content-Security-Policy is missing/);
    expect(customerSiteHeaders()).toContainEqual({
      key: 'Permissions-Policy',
      value: 'camera=(), microphone=(), geolocation=(), payment=()',
    });
  });

  it('fails when the page does not say where it sends data, or says anywhere', async () => {
    expect(await problems({ policy: ' ' })).toEqual([
      '/: the page does not name the places it sends data to',
    ]);
    const wide = POLICY.replace('https://identity.example.test/', 'https:');
    expect(await problems({ policy: wide })).toHaveLength(1);
  });

  it('SCR-C-39: fails when a link does not open the app', async () => {
    expect(await problems({ links: 'own-page' })).toEqual([
      '/link/?to=inbox: must open the browser app (answers 200)',
    ]);
  });

  it('fails when a missing file answers with the page or is kept, or a built file is not', async () => {
    expect(await problems({ missing: 'page' })).toHaveLength(2);
    expect((await problems({ missing: 'kept' })).join()).toMatch(/told to keep the answer/);
    expect((await problems({ kept: false })).join()).toMatch(/loads it again every time/);
  });

  it('ADR-013: fails when a script is not sent in its smallest form', async () => {
    expect((await problems({ small: false })).join()).toMatch(/not sent in its smallest form/);
    expect((await problems({ partial: true })).join()).toMatch(/script is not served \(206\)/);
  });

  it('ADR-010: fails when nobody can sign in here, or somebody can from another site', async () => {
    expect((await problems({ session: 'off' }))[0]).toMatch(/must know the browser app at .* 404/);
    expect(await problems({ session: 'anyone' })).toEqual([
      '/v1/web-session: another site must be refused (answers 401, not 403)',
    ]);
  });

  it('§4.14: fails when asking to delete an account needs the app', async () => {
    expect((await problems({ deletion: 'page' })).join()).toMatch(/must say how to delete/);
  });
});
