/* global document, window, localStorage, sessionStorage, Event -- inside the pages the browser opens */
/**
 * The session of the app in a browser, in real browsers (ADR-010; SPK-UX-001 as PA-23 proposes,
 * §4.12, §4.13, §4.14): the release export, the built API and a stand-in for the sign-in service
 * (DEC-018 leaves the service open), all on this machine and over https, as cookies need it.
 *
 *   pnpm build                                        # the API
 *   pnpm --filter @sportspark/mobile e2e:web          # about a minute; needs openssl
 *   … e2e:web --browsers chromium,webkit              # Safari's engine too (CI)
 *   … e2e:web --keep-build                            # uses the export of the last run
 *
 * It shows what the unit tests cannot: that the cookie is kept, sent and unreadable, and that the
 * lock and the messages between tabs work. It is not a check on a phone, and not of the hosted
 * service that will be chosen.
 */
import { execFile, spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import * as playwright from '@playwright/test';
import { StandInProvider } from '../../api/src/modules/identity/testing/stand-in-provider.ts';

const mobile = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const api = path.resolve(mobile, '../api');
const option = (name) => process.argv[process.argv.indexOf(name) + 1];
const browsers = process.argv.includes('--browsers')
  ? option('--browsers').split(',')
  : ['chromium'];
const SITE_PORT = 4643;
const API_PORT = 4644;
const PROVIDER_PORT = 4645;
const SITE = `https://localhost:${SITE_PORT}`;
const ISSUER_PORT = 4646;
// Another site than the app's, as the real one will be, and https: Safari's engine lets a page
// that came over https ask nothing over http, not even on the same machine.
const ISSUER = `https://127.0.0.1:${ISSUER_PORT}`;
const CLIENT = 'browser-app';
const COOKIE = '__Secure-sportspark-session';
const expect = playwright.expect.configure({ timeout: 20_000 });
const run = promisify(execFile);
const stops = [];

if (!existsSync(path.join(api, 'dist/dev-all.js'))) {
  console.error('The API is not built: run pnpm build first.');
  process.exit(2);
}

async function step(what, work) {
  const started = Date.now();
  const result = await work();
  console.log(`  ok  ${what} (${((Date.now() - started) / 1000).toFixed(1)} s)`);
  return result;
}

const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.json': 'application/json' };

function passOn(req, res, port) {
  const onward = http.request(
    { host: '127.0.0.1', port, path: req.url, method: req.method, headers: req.headers },
    (answer) => {
      res.writeHead(answer.statusCode, answer.headers);
      answer.pipe(res);
    },
  );
  onward.on('error', () => res.writeHead(502).end());
  req.pipe(onward);
}

function listen(server, port) {
  stops.push(() => {
    server.closeAllConnections();
    server.close();
  });
  return new Promise((resolve) => server.listen(port, '127.0.0.1', resolve));
}

/** One address for the app and its API, as ADR-010 asks: files, else the API, else the app's page. */
function serve(folder, tls) {
  const server = https.createServer(tls, (req, res) => {
    if (req.url.startsWith('/v1/')) {
      passOn(req, res, API_PORT);
      return;
    }
    const { pathname } = new URL(req.url, SITE);
    const asked = path.join(folder, path.normalize(decodeURIComponent(pathname)));
    const file =
      existsSync(asked) && statSync(asked).isFile() ? asked : path.join(folder, 'index.html');
    res.writeHead(200, { 'content-type': TYPES[path.extname(file)] ?? 'application/octet-stream' });
    res.end(readFileSync(file));
  });
  return listen(server, SITE_PORT);
}

async function startAll() {
  const folder = mkdtempSync(path.join(tmpdir(), 'sportspark-web-session-'));
  stops.push(() => rmSync(folder, { recursive: true, force: true }));
  const at = (name) => path.join(folder, name);
  await run('openssl', [
    ...['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2', '-subj', '/CN=localhost'],
    ...[
      '-addext',
      'subjectAltName=DNS:localhost,IP:127.0.0.1',
      '-keyout',
      at('key'),
      '-out',
      at('crt'),
    ],
  ]);

  const provider = new StandInProvider({
    clientIds: [CLIENT],
    audience: 'sportspark-api',
    port: PROVIDER_PORT,
  });
  await provider.start();
  stops.push(() => provider.stop());
  provider.issuer = ISSUER;
  const tls = { key: readFileSync(at('key')), cert: readFileSync(at('crt')) };
  await listen(
    https.createServer(tls, (req, res) => passOn(req, res, PROVIDER_PORT)),
    ISSUER_PORT,
  );

  const site = path.join(mobile, 'dist-e2e');
  if (!process.argv.includes('--keep-build') || !existsSync(site)) {
    await step('a release export of the app for the browser', () =>
      run(
        process.execPath,
        [
          path.join(mobile, 'node_modules/expo/bin/cli'),
          ...['export', '--platform', 'web', '--clear', '--output-dir', site],
        ],
        {
          cwd: mobile,
          env: {
            ...process.env,
            CI: 'true',
            EXPO_NO_TELEMETRY: '1',
            EXPO_OFFLINE: '1',
            SPORTSPARK_API_BASE_URL: `${SITE}/v1`,
            SPORTSPARK_ORGANIZATION_SLUG: 'dev',
            SPORTSPARK_AUTH_ISSUER: ISSUER,
            SPORTSPARK_AUTH_CLIENT_ID: CLIENT,
          },
          maxBuffer: 1 << 26,
        },
      ),
    );
    await step('it holds no preview, demo or development code', () =>
      run(process.execPath, [path.join(mobile, 'scripts/check-release-bundle.mjs'), site]),
    );
  }

  await serve(site, tls);

  // The development seed signs in without a service, so it runs first, on the same database.
  const database = at('database');
  await step('a database with the development seed', async () => {
    const seeding = await startApi(database, {
      AUTH_MODE: 'local',
      AUTH_LOCAL_SECRET: 'browser-session-check-local-secret-0123456789',
    });
    await seeding();
  });
  await step('the API, with the browser app on', async () => {
    stops.push(
      await startApi(database, {
        AUTH_MODE: 'oidc',
        // The API reads the service's keys and tokens itself, and trusts this run's certificate.
        NODE_EXTRA_CA_CERTS: at('crt'),
        AUTH_ISSUER: ISSUER,
        AUTH_JWKS_URL: `${ISSUER}/jwks.json`,
        AUTH_AUDIENCE: 'sportspark-api',
        PROVIDER_DECISIONS: 'identity=DEC-018',
        CUSTOMER_WEB: 'on',
        CUSTOMER_WEB_ORIGIN: SITE,
        AUTH_CUSTOMER_WEB_CLIENT_ID: CLIENT,
      }),
    );
  });
}

/** Starts the built API on this database and answers how to stop it. */
async function startApi(database, settings) {
  const child = spawn(
    process.execPath,
    ['dist/dev-all.js', ...(settings.AUTH_MODE === 'local' ? ['--seed'] : [])],
    {
      cwd: api,
      env: {
        ...process.env,
        NODE_ENV: 'development',
        PGLITE_DATA_DIR: database,
        PORT: String(API_PORT),
        LOG_LEVEL: 'warn',
        ...settings,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );
  let said = '';
  for (const stream of [child.stdout, child.stderr]) stream.on('data', (text) => (said += text));
  const stop = async () => {
    if (child.exitCode !== null) return;
    const ended = new Promise((resolve) => child.once('exit', resolve));
    child.kill('SIGTERM');
    await ended;
  };
  for (let tries = 0; ; tries += 1) {
    const ready = await fetch(`http://127.0.0.1:${API_PORT}/v1/ready`).catch(() => null);
    if (ready?.status === 200) return stop;
    if (tries > 240 || child.exitCode !== null) {
      await stop();
      throw new Error(`The API did not start:\n${said.slice(-3000)}`);
    }
    await sleep(500);
  }
}

const signInPrompt = (page) => page.getByRole('button', { name: 'Continue to sign-in' });
/** What only a signed-in person sees here: the stand-in's people have no record at the park yet. */
const signedIn = (page) => page.getByRole('button', { name: 'Sign out' }).first();

async function signIn(page, email, { keep = false } = {}) {
  await signInPrompt(page).click({ trial: true });
  if (keep) {
    const box = page.getByRole('checkbox', { name: 'Keep me signed in on this device' });
    await expect(box).not.toBeChecked();
    await box.focus();
    await page.keyboard.press('Space');
    await expect(box).toBeChecked();
  }
  await signInPrompt(page).click();
  await page.getByLabel('Email').fill(email);
  await page.getByRole('button', { name: 'Continue' }).click();
}

const stored = (page) =>
  page.evaluate(() => ({
    local: { ...localStorage },
    session: { ...sessionStorage },
    cookies: document.cookie,
    address: window.location.href,
  }));

async function rehearse(name) {
  console.log(`\n${name}`);
  /** What the browser itself complained about; shown only when a step fails. */
  const heard = [];
  const browser = await playwright[name].launch(
    // A machine with a Chromium of its own instead of the one Playwright downloads.
    name === 'chromium' && process.env.CHROMIUM_PATH
      ? { executablePath: process.env.CHROMIUM_PATH }
      : {},
  );
  try {
    const context = await browser.newContext({
      ignoreHTTPSErrors: true,
      viewport: { width: 390, height: 844 },
    });
    context.on('console', (message) => {
      if (message.type() === 'error') heard.push(message.text());
    });
    context.on('requestfailed', (request) => {
      const { origin, pathname } = new URL(request.url());
      heard.push(`${request.method()} ${origin}${pathname}: ${request.failure()?.errorText}`);
    });
    const asked = [];
    context.on('request', (request) => {
      const { pathname } = new URL(request.url());
      if (pathname.startsWith('/v1/web-session')) asked.push(`${request.method()} ${pathname}`);
    });
    const renewals = () => asked.filter((line) => line.endsWith('/renew')).length;
    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', (error) => errors.push(String(error)));

    await step(
      'a visitor who never signed in is asked nothing and has nothing stored',
      async () => {
        await page.goto(`${SITE}/discover`);
        await expect(page.getByRole('heading').first()).toBeVisible();
        expect(asked).toEqual([]);
        expect(await context.cookies()).toEqual([]);
      },
    );

    await step(
      'signing in is a visit to the sign-in page and back, with the space bar and all',
      async () => {
        await page.goto(`${SITE}/sign-in`);
        await signIn(page, 'parent@example.test', { keep: true });
        await expect(signedIn(page)).toBeVisible();
        expect(asked).toEqual(['POST /v1/web-session']);
      },
    );

    await step('§4.14: no script can read the session, and the address holds no code', async () => {
      const [cookie, ...others] = await context.cookies(`${SITE}/v1/web-session`);
      expect(others).toEqual([]);
      expect(cookie).toMatchObject({
        name: COOKIE,
        path: '/v1/web-session',
        httpOnly: true,
        secure: true,
        sameSite: 'Strict',
      });
      const days = (cookie.expires - Date.now() / 1000) / 86_400;
      expect(Math.round(days)).toBe(30);
      const seen = await stored(page);
      const all = JSON.stringify(seen);
      const secret = decodeURIComponent(cookie.value).split('.').pop();
      expect(all).not.toContain(secret);
      expect(all).not.toMatch(/eyJ|code=|codeVerifier/);
      expect(seen.cookies).toBe('');
      expect(seen.session['sportspark.sign-in-attempt']).toBeUndefined();
    });

    await step(
      'a reload and a second tab are signed in, without a sign-in page in between',
      async () => {
        await page.reload();
        await expect(signedIn(page)).toBeVisible();
        expect(renewals()).toBe(1);
      },
    );
    const second = await context.newPage();
    await second.goto(`${SITE}/onboarding`);
    await expect(signedIn(second)).toBeVisible();

    await step('two tabs whose token runs out renew once', async () => {
      // The page's clock goes on by nine and a half minutes; the token lasts ten.
      for (const tab of [page, second]) {
        await tab.clock.install();
        await tab.reload();
        await expect(signedIn(tab)).toBeVisible();
      }
      const before = renewals();
      for (const tab of [page, second]) await tab.clock.setSystemTime(Date.now() + 570_000);
      // Coming back to the app reads again what is on the screen, in both tabs at once.
      await Promise.all(
        [page, second].map((tab) =>
          tab.evaluate(() => {
            for (const state of ['hidden', 'visible']) {
              Object.defineProperty(document, 'visibilityState', {
                value: state,
                configurable: true,
              });
              document.dispatchEvent(new Event('visibilitychange', { bubbles: true }));
            }
          }),
        ),
      );
      await expect.poll(renewals).toBe(before + 1);
      await sleep(1_500);
      expect(renewals()).toBe(before + 1);
      await expect(signedIn(second)).toBeVisible();
    });

    await step(
      '§4.12: during an outage a reload does not ask to sign in, and goes on by itself',
      async () => {
        await context.route('**/v1/web-session/renew', (route) => route.abort());
        await page.goto(`${SITE}/inbox`);
        await expect(page.getByText("We can't check your sign-in right now")).toBeVisible();
        await context.unroute('**/v1/web-session/renew');
        await page.getByRole('button', { name: 'Try again' }).click();
        await expect(page.getByText("We can't check your sign-in right now")).toHaveCount(0);
      },
    );

    await step(
      'signing out reaches the other tab, ends the cookie and leaves nothing',
      async () => {
        await page.goto(`${SITE}/onboarding`);
        await signedIn(page).click();
        await expect(signedIn(second)).toHaveCount(0);
        await expect.poll(async () => (await context.cookies()).length).toBe(0);
        const seen = await stored(second);
        expect(seen.session).toEqual({});
        expect(Object.keys(seen.local).filter((key) => key !== 'sportspark.theme')).toEqual([]);
        await second.reload();
        await expect(signedIn(second)).toHaveCount(0);
      },
    );

    await step(
      'signing out without a connection holds: the next page ends the session',
      async () => {
        await page.goto(`${SITE}/sign-in`);
        await signIn(page, 'parent@example.test');
        await expect(signedIn(page)).toBeVisible();
        const [cookie] = await context.cookies(`${SITE}/v1/web-session`);
        // Without "Keep me signed in" it ends with the browser.
        expect(cookie.expires).toBe(-1);
        await context.route('**/v1/web-session', (route) => route.abort());
        await signedIn(page).click();
        await expect(signedIn(page)).toHaveCount(0);
        await context.unroute('**/v1/web-session');
        const before = renewals();
        await page.goto(`${SITE}/onboarding`);
        await expect.poll(async () => (await context.cookies()).length).toBe(0);
        expect(renewals()).toBe(before);
        await expect(signedIn(page)).toHaveCount(0);
      },
    );

    const at = () => {
      const { pathname, search } = new URL(page.url());
      return pathname + decodeURIComponent(search);
    };
    await step('a new parent sets the account up and goes on where they were', async () => {
      await page.goto(`${SITE}/inbox`);
      const call = page.waitForRequest((r) => r.url().endsWith('/v1/me') && r.method() === 'GET');
      await page.getByRole('button', { name: 'Sign in' }).click();
      await signIn(page, `parent-${name}@example.test`);
      await expect(signedIn(page)).toBeVisible();
      expect(at()).toBe('/onboarding?returnTo=/inbox');
      // Their own record, as the form on this screen makes it.
      const { authorization } = (await call).headers();
      const made = await context.request.post(`${SITE}/v1/me/person`, {
        headers: { authorization, 'idempotency-key': `browser-session-${name}-${Date.now()}` },
        data: { givenName: 'Alex', familyName: 'Morgan', dateOfBirth: '1990-04-02' },
      });
      expect(made.ok()).toBe(true);
      await page.reload();
      await page.getByRole('button', { name: 'Continue where you were' }).click();
      await expect.poll(at).toBe('/inbox');
    });

    await step(
      'NA-04: a session that ended is signed in to again, at the same screen',
      async () => {
        await context.clearCookies();
        await page.reload();
        await page.getByRole('button', { name: 'Sign in' }).click();
        await signIn(page, `parent-${name}@example.test`);
        await expect.poll(at).toBe('/inbox');
        await expect(page.getByRole('button', { name: 'Sign in' })).toHaveCount(0);
      },
    );
    expect(errors).toEqual([]);
  } catch (error) {
    const [page] = browser.contexts()[0]?.pages() ?? [];
    console.error(
      `The page showed: ${await page
        ?.locator('body')
        .innerText()
        .catch(() => '')}`,
    );
    console.error(`The browser said:\n${heard.slice(-15).join('\n')}`);
    throw error;
  } finally {
    await browser.close();
  }
}

let failed = null;
try {
  await startAll();
  for (const name of browsers) await rehearse(name);
  console.log('\nThe browser session holds.');
} catch (error) {
  failed = error;
}
for (const stop of stops.reverse()) await stop();
if (failed) {
  console.error(failed);
  process.exit(1);
}
