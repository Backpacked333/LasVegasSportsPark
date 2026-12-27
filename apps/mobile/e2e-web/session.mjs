/* global document, window, navigator, localStorage, sessionStorage, Event -- inside the pages the browser opens */
/**
 * The session of the app in a browser and the path to a paid place (`path.mjs`), in real browsers
 * (ADR-010; SPK-UX-001 as PA-23 proposes,
 * §4.12, §4.13, §4.14): the release export, the built API and a stand-in for the sign-in service
 * (DEC-018 leaves the service open) and one for the card page (DEC-019 likewise), all on this
 * machine and over https, as cookies need it.
 *
 *   pnpm build                                        # the API
 *   pnpm --filter @sportspark/mobile e2e:web          # about two minutes; needs openssl
 *   … e2e:web --browsers chromium,webkit,firefox      # all three engines (CI)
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
import { customerSiteHeaders } from '../../../scripts/check-customer-site.mjs';
import { StandInProvider } from '../../api/src/modules/identity/testing/stand-in-provider.ts';
import { walkThePath } from './path.mjs';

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
const CARD_SERVICE_PORT = 4647;
const CARD_PAGE_PORT = 4648;
const CARD_PAGES = `https://127.0.0.1:${CARD_PAGE_PORT}`;
const CLIENT = 'browser-app';
/** The release export this run makes. */
const DIST = path.join(mobile, 'dist-e2e');
/** What a class opened from a link may cost in compressed scripts (ADR-013, section 3.6). */
const MOST_KB = 500;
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

const TYPES = {
  '.html': 'text/html',
  '.js': 'text/javascript',
  '.json': 'application/json',
  '.webp': 'image/webp',
  '.png': 'image/png',
  '.woff2': 'font/woff2',
  '.ico': 'image/x-icon',
};
/** What deploy/customer-web/on.caddy sends, so a browser refuses here what it refuses there. */
const HEADERS = Object.fromEntries(customerSiteHeaders().map(({ key, value }) => [key, value]));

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
    const there = existsSync(asked) && statSync(asked).isFile();
    if (!there && /^\/(_expo|assets)\//.test(pathname)) {
      res.writeHead(404, HEADERS).end();
      return;
    }
    const file = there ? asked : path.join(folder, 'index.html');
    const type = TYPES[path.extname(file)] ?? 'application/octet-stream';
    const small = existsSync(`${file}.br`);
    res.writeHead(200, {
      ...HEADERS,
      'content-type': type,
      ...(small ? { 'content-encoding': 'br' } : {}),
    });
    res.end(readFileSync(small ? `${file}.br` : file));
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

  // The built stand-in: its source uses what only the compiler understands.
  const { CardServiceStub, ...keys } =
    await import('../../api/dist/modules/finance/testing/card-service-stub.js');
  const cards = await CardServiceStub.start(CARD_SERVICE_PORT);
  stops.push(() => cards.stop());
  // The API asks it directly; people see its page over https, as the real one.
  const cardService = cards.url;
  cards.url = CARD_PAGES;
  await listen(
    https.createServer(tls, (req, res) => passOn(req, res, CARD_SERVICE_PORT)),
    CARD_PAGE_PORT,
  );

  const site = DIST;
  if (!process.argv.includes('--keep-build') || !existsSync(site)) {
    await step('the release build of the browser app, without preview or demo code', () =>
      run(process.execPath, [path.join(mobile, 'scripts/build-browser-app.mjs'), site], {
        cwd: mobile,
        env: {
          ...process.env,
          EXPO_OFFLINE: '1',
          SPORTSPARK_ORGANIZATION_SLUG: 'dev',
          SPORTSPARK_AUTH_ISSUER: ISSUER,
          SPORTSPARK_AUTH_CLIENT_ID: CLIENT,
          SPORTSPARK_SUPPORT_PHONE: '+17025550100',
          SPORTSPARK_PRIVACY_URL: 'https://park.example.test/privacy',
          SPORTSPARK_TERMS_URL: 'https://park.example.test/terms',
        },
        maxBuffer: 1 << 26,
      }),
    );
  }

  await serve(site, tls);

  // The demo's seed signs in without a service, so it runs first, on the same database.
  const database = at('database');
  await step('a database with the demo’s classes and people', () =>
    run(path.join(api, '../../node_modules/.bin/tsx'), ['scripts/seed-demo.ts'], {
      cwd: api,
      env: {
        ...process.env,
        NODE_ENV: 'development',
        PGLITE_DATA_DIR: database,
        LOG_LEVEL: 'warn',
        AUTH_MODE: 'local',
        AUTH_LOCAL_SECRET: 'browser-session-check-local-secret-0123456789',
      },
      maxBuffer: 1 << 26,
    }),
  );
  await step('the API, with the browser app on', async () => {
    stops.push(
      await startApi(database, {
        AUTH_MODE: 'oidc',
        // The API reads the service's keys and tokens itself, and trusts this run's certificate.
        NODE_EXTRA_CA_CERTS: at('crt'),
        AUTH_ISSUER: ISSUER,
        AUTH_JWKS_URL: `${ISSUER}/jwks.json`,
        AUTH_AUDIENCE: 'sportspark-api',
        PROVIDER_DECISIONS: 'identity=DEC-018,payments=DEC-019',
        PAYMENT_PROVIDER: 'stripe',
        PAYMENT_SECRET_KEY: keys.STUB_SECRET_KEY,
        PAYMENT_WEBHOOK_SECRET: keys.STUB_WEBHOOK_SECRET,
        PAYMENT_PUBLISHABLE_KEY: keys.STUB_PUBLISHABLE_KEY,
        PAYMENT_API_URL: cardService,
        PAYMENT_PAGE_ORIGIN: CARD_PAGES,
        CUSTOMER_WEB: 'on',
        CUSTOMER_WEB_ORIGIN: SITE,
        PUBLIC_LINK_BASE_URL: SITE,
        AUTH_CUSTOMER_WEB_CLIENT_ID: CLIENT,
      }),
    );
  });
  return cards;
}

/** Starts the built API on this database and answers how to stop it. */
async function startApi(database, settings) {
  const child = spawn(process.execPath, ['dist/dev-all.js'], {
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
  });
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

async function rehearse(name, cards) {
  console.log(`\n${name}`);
  /** What the browser itself complained about; shown only when a step fails. */
  const heard = [];
  /** What the site's own security headers kept from happening: nothing the app needs. */
  const refused = [];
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
    const watch = (visited) => {
      visited.on('console', (message) => {
        if (message.type() !== 'error') return;
        const text = message.text();
        heard.push(text);
        // Firefox looks for an icon by itself on the API's one plain page, which allows nothing.
        if (text.includes('FaviconLoader') && text.includes("default-src 'none'")) return;
        if (/Content.Security.Policy/i.test(text)) refused.push(text);
      });
      visited.on('requestfailed', (request) => {
        const { origin, pathname } = new URL(request.url());
        heard.push(`${request.method()} ${origin}${pathname}: ${request.failure()?.errorText}`);
      });
    };
    watch(context);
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

    // The demo's first open class, as a neighbour would send it.
    const listed = await context.request.get(`${SITE}/v1/offerings?organization=dev&limit=50`);
    const open = (await listed.json()).items.find(
      (o) => o.publicationState === 'registration_open' && o.name.startsWith('Mini kickers'),
    );
    const classPage = `/registration/offering/${open.id}`;

    await step('SPK-UX-001: a shared class opens for somebody without an account', async () => {
      await page.goto(SITE + classPage);
      await expect(page.getByRole('heading', { name: open.name })).toBeVisible();
      await expect(page.getByRole('button', { name: 'Sign in to register' })).toBeVisible();
      await expect(page).toHaveTitle(`${open.name} · Sportspark`);
      // The machine's browsers differ in having a share sheet: take it away, and it is copied.
      await page.evaluate(() => {
        Object.defineProperty(navigator, 'share', { value: undefined, configurable: true });
        // A browser that refuses the clipboard copies the older way: both ways end in this event
        // or this call.
        document.addEventListener('copy', () => {
          window.copied = document.activeElement.value;
        });
        const write = navigator.clipboard.writeText.bind(navigator.clipboard);
        navigator.clipboard.writeText = async (text) => {
          await write(text);
          window.copied = text;
        };
      });
      await page.getByRole('button', { name: /^(Share|Copy link)$/ }).click();
      await expect(page.getByText('Copied. Paste it into a message.')).toBeVisible();
      expect(await page.evaluate(() => window.copied)).toContain(SITE + classPage);
      expect(asked).toEqual([]);
    });

    await step(
      `a shared class needs at most ${MOST_KB} KB of scripts and no large font`,
      async () => {
        const first = await browser.newContext({ ignoreHTTPSErrors: true });
        const sent = new Map();
        first.on('response', (answer) => {
          const { pathname } = new URL(answer.url());
          const file = path.join(DIST, pathname);
          if (!/\.(js|woff2)$/.test(pathname)) return;
          sent.set(pathname, statSync(existsSync(`${file}.br`) ? `${file}.br` : file).size / 1024);
        });
        const visit = await first.newPage();
        await visit.goto(SITE + classPage);
        await expect(visit.getByRole('heading', { name: open.name })).toBeVisible();
        await visit.waitForLoadState('networkidle');
        await first.close();
        const total = (type) =>
          [...sent].reduce((sum, [name, size]) => sum + (name.endsWith(type) ? size : 0), 0);
        console.log(
          `      scripts ${total('.js').toFixed(0)} KB, fonts ${total('.woff2').toFixed(0)} KB`,
        );
        expect(total('.js')).toBeGreaterThan(100);
        expect(total('.js')).toBeLessThanOrEqual(MOST_KB);
        expect(total('.woff2')).toBeLessThanOrEqual(200);
      },
    );

    await step('a screen whose file is slow, gone or out of reach says so', async () => {
      const other = await browser.newContext({ ignoreHTTPSErrors: true });
      const visit = await other.newPage();
      const file = /\/_expo\/static\/js\/web\/sign-in-/;
      const openSignIn = async () => {
        await visit.goto(SITE + classPage);
        await visit.getByRole('button', { name: 'Sign in to register' }).click();
      };
      let answer = null;
      let held = () => undefined;
      await visit.route(file, async (route) => {
        if (answer === 'slow') await new Promise((resolve) => (held = resolve));
        if (answer === 'gone') await route.fulfill({ status: 404 });
        else if (answer === 'unreachable') await route.abort('internetdisconnected');
        else await route.continue();
      });
      answer = 'slow';
      await openSignIn();
      await expect(visit.getByText('Loading the page')).toBeVisible();
      held();
      await expect(visit.getByRole('button', { name: /^Continue|^Sign in/ }).first()).toBeVisible();
      // A release took the file's place while the page was open.
      answer = 'gone';
      await openSignIn();
      await expect(visit.getByRole('heading', { name: 'A new version is ready' })).toBeVisible();
      // Only that screen is missing: the way back is there, and the address is the screen's own.
      await expect.poll(() => new URL(visit.url()).pathname).toBe('/sign-in');
      await visit.goBack();
      await expect(visit.getByRole('heading', { name: open.name })).toBeVisible();
      await visit.goForward();
      await expect(visit.getByRole('heading', { name: 'A new version is ready' })).toBeVisible();
      answer = null;
      await visit.getByRole('button', { name: 'Reload' }).click();
      await expect(visit.getByRole('button', { name: /^Continue|^Sign in/ }).first()).toBeVisible();
      await expect.poll(() => new URL(visit.url()).pathname).toBe('/sign-in');
      answer = 'unreachable';
      await openSignIn();
      await expect(visit.getByRole('heading', { name: 'This page did not load' })).toBeVisible();
      await visit.getByRole('button', { name: 'Try again' }).click();
      await expect(visit.getByRole('heading', { name: 'This page did not load' })).toBeVisible();
      answer = null;
      await visit.getByRole('button', { name: 'Try again' }).click();
      await expect(visit.getByRole('button', { name: /^Continue|^Sign in/ }).first()).toBeVisible();
      await other.close();
    });

    await step(
      'a link in a message opens the app here, and an older one offers both ways',
      async () => {
        await page.goto(`${SITE}/link/?to=activity&id=${open.id}`);
        await expect(page.getByRole('heading', { name: open.name })).toBeVisible();
        await expect.poll(() => new URL(page.url()).pathname).toBe(classPage);
        await page.goto(`${SITE}/v1/open?to=activity&id=${open.id}`);
        await expect(page.getByRole('link', { name: 'Open the app' })).toBeVisible();
        await page.getByRole('link', { name: 'Continue in the browser' }).click();
        await expect(page.getByRole('heading', { name: open.name })).toBeVisible();
      },
    );

    await step('on a computer the app stands in one readable column', async () => {
      await page.setViewportSize({ width: 1280, height: 800 });
      const box = await page.getByTestId('app-column').boundingBox();
      expect(box).toMatchObject({ x: 340, width: 600 });
      await page.setViewportSize({ width: 390, height: 844 });
    });

    await step('§4.10: a mistyped class shows the way to the open ones', async () => {
      for (const id of ['mini-kickers', '0192f1a0-0000-7000-8000-00000000ffff']) {
        await page.goto(`${SITE}/registration/offering/${id}`);
        await expect(page.getByText('This activity is not available')).toBeVisible();
      }
      await page.getByRole('button', { name: 'See what is open' }).click();
      await expect.poll(() => new URL(page.url()).pathname).toBe('/discover');
      await expect(page).toHaveTitle('Explore · Sportspark');
    });

    await step('§4.14: an invitation link leaves its code out of the address', async () => {
      const token = 'AbCdEfGhIjKlMnOpQrStUvWxYz_0123456789-abcd';
      const id = '0192f1a0-0000-7000-8000-00000000c001';
      await page.goto(`${SITE}/link/?to=invitation&id=${id}#token=${token}`);
      await expect.poll(() => new URL(page.url()).pathname).toBe(`/invitations/${id}`);
      expect(JSON.stringify(await stored(page))).not.toContain(token);
    });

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
        expect((await stored(second)).session).toEqual({});
        // The browser drops the cookie a moment before the page reads the answer and removes its
        // note that somebody is leaving, and another tab sees that a moment later still.
        await expect
          .poll(async () =>
            Object.keys((await stored(second)).local).filter((key) => key !== 'sportspark.theme'),
          )
          .toEqual([]);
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
    await step(
      'a new parent signs in from the class, sets the account up and is back at it',
      async () => {
        await page.goto(SITE + classPage);
        const call = page.waitForRequest((r) => r.url().endsWith('/v1/me') && r.method() === 'GET');
        await page.getByRole('button', { name: 'Sign in to register' }).click();
        await signIn(page, `parent-${name}@example.test`);
        await expect(signedIn(page)).toBeVisible();
        expect(at()).toBe(`/onboarding?returnTo=${classPage}`);
        // Their own record, as the form on this screen makes it.
        const { authorization } = (await call).headers();
        const made = await context.request.post(`${SITE}/v1/me/person`, {
          headers: { authorization, 'idempotency-key': `browser-session-${name}-${Date.now()}` },
          data: { givenName: 'Alex', familyName: 'Morgan', dateOfBirth: '1990-04-02' },
        });
        expect(made.ok()).toBe(true);
        await page.reload();
        await page.getByRole('button', { name: 'Continue where you were' }).click();
        await expect.poll(at).toBe(classPage);
        await expect(page.getByRole('button', { name: /^Register/ })).toBeVisible();
      },
    );

    await step(
      'NA-04: a session that ended is signed in to again, at the same screen',
      async () => {
        await context.clearCookies();
        await page.goto(`${SITE}/inbox`);
        await page.getByRole('button', { name: 'Sign in' }).click();
        await signIn(page, `parent-${name}@example.test`);
        await expect.poll(at).toBe('/inbox');
        await expect(page.getByRole('button', { name: 'Sign in' })).toHaveCount(0);
      },
    );

    await step(
      'SPK-PAY-017: the card page opens in the same tab and leads back, saved or not',
      async () => {
        const add = page.getByRole('button', { name: 'Continue to the card page' });
        const kept = () => page.evaluate(() => sessionStorage.getItem('sportspark.card-page-from'));
        const leave = async () => {
          await add.click();
          await expect(page.getByRole('heading', { name: 'Test card page' })).toBeVisible();
          expect(new URL(page.url()).origin).toBe(CARD_PAGES);
        };
        await page.goto(`${SITE}/payments/methods`);
        // The browser's own way back finds the app usable, whether it was kept or is loaded again.
        await leave();
        await page.goBack();
        await expect(add).toBeEnabled();
        await leave();
        await page.getByRole('button', { name: 'Go back' }).click();
        await expect(page.getByText(/The card isn't saved yet/)).toBeVisible();
        await expect.poll(at).toBe('/payments/methods');
        await leave();
        await page.getByRole('button', { name: 'Pay with a card that works' }).click();
        await expect(page.getByText('Visa ending 4242 was saved.')).toBeVisible();
        await expect.poll(at).toBe('/payments/methods');
        await expect(page.getByRole('button', { name: /^Remove Visa/ })).toBeVisible();
        expect(await kept()).toBeNull();
        expect(context.pages()).toHaveLength(2);
      },
    );
    expect(errors).toEqual([]);
    await context.close();

    await walkThePath({ browser, name, site: SITE, cards, step, expect, watch });
    expect(refused).toEqual([]);
  } catch (error) {
    const page = browser.contexts()[0]?.pages().at(-1);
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
  const cards = await startAll();
  for (const name of browsers) await rehearse(name, cards);
  console.log('\nThe browser session and the path to a paid place hold.');
} catch (error) {
  failed = error;
}
for (const stop of stops.reverse()) await stop();
if (failed) {
  console.error(failed);
  process.exit(1);
}
