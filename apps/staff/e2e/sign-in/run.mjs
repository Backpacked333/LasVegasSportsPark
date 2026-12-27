/* global document, window -- inside the pages the browser opens */
/**
 * The sign-in rehearsal (§4.13, §4.14, SPK-IAM-001, SPK-IAM-002; DEC-018 and DEC-091, pending): the
 * whole path in a real browser, with the real identity service, a production build of this site and
 * the API in production mode, all on this machine.
 *
 *   pnpm build                                       # the API and the migrate command
 *   pnpm --filter @sportspark/staff e2e:sign-in      # about five minutes; needs Docker and openssl
 *   … -- --pictures <folder>                         # also keeps pictures of the pages
 *
 * It is not part of `pnpm test`: it needs containers, a browser and minutes. Without Docker it says
 * so and ends well, but with CI set it fails. Nothing leaves this machine, and everything it starts
 * is removed at the end.
 */
import { execFile, spawn } from 'node:child_process';
import { createHash, createHmac, randomBytes } from 'node:crypto';
import { createReadStream, existsSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath, URLSearchParams } from 'node:url';
import { promisify } from 'node:util';
import { chromium, expect as playwrightExpect } from '@playwright/test';
import { dockerWorks, listen, passOn, startSignInService } from './service.mjs';

const staff = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const root = path.resolve(staff, '../..');
// Patient: containers, the API and the browser share one machine.
const expect = playwrightExpect.configure({ timeout: 30_000 });
const PARK = 'Example Park';
const APP_ADDRESS = 'sportspark://sign-in';
/** The app in a browser, at an address of its own (ADR-012). Only its name is needed here. */
const PLAY = 'https://play.example.test';
const PLAY_ADDRESS = `${PLAY}/sign-in`;
/** Short enough to see a session renew itself after its token ran out. */
const TOKEN_SECONDS = 90;

if (!dockerWorks()) {
  // On a build server a rehearsal that did not run must not look like one that passed.
  if (process.env.CI) {
    console.error(
      'The sign-in rehearsal did not run: it needs Docker, and Docker does not answer.',
    );
    process.exit(1);
  }
  console.log('Skipped: the sign-in rehearsal needs Docker, and Docker does not answer here.');
  process.exit(0);
}
for (const built of ['apps/api/dist/main.js', 'packages/db/dist/cli/migrate.js']) {
  if (existsSync(path.join(root, built))) continue;
  console.error(`${built} is missing: run pnpm build first.`);
  process.exit(2);
}
const picturesAt = process.argv.indexOf('--pictures');
const pictures = picturesAt > 0 ? path.resolve(process.argv[picturesAt + 1]) : null;
if (pictures) mkdirSync(pictures, { recursive: true });

const stops = [];
let failed = null;
let steps = 0;
async function step(what, work) {
  const started = Date.now();
  const result = await work();
  steps += 1;
  console.log(`  ok  ${what} (${((Date.now() - started) / 1000).toFixed(1)} s)`);
  return result;
}
/** Runs one of our commands beside the servers of this process, and returns what it said. */
async function command(args, { env = {}, cwd = root } = {}) {
  try {
    const { stdout, stderr } = await promisify(execFile)(process.execPath, args, {
      cwd,
      env: { ...process.env, ...env },
      maxBuffer: 1 << 26,
    });
    return `${stdout}${stderr}`;
  } catch (error) {
    throw new Error(`${args.join(' ')} failed:\n${error.stdout}${error.stderr}`, { cause: error });
  }
}

/** Everything that must never stand in an address or a log. */
const secrets = new Set();
const secret = (value) => {
  secrets.add(value);
  return value;
};
const password = () => secret(`${randomBytes(6).toString('hex')} four words here`);

/** The code an authenticator app shows for a key (RFC 6238: SHA-1, 30 seconds, 6 digits). */
let lastCounter = 0;
async function authenticatorCode(key) {
  // A code counts once, so the next person who needs one waits for the next.
  while (Math.floor(Date.now() / 30_000) === lastCounter) await sleep(500);
  lastCounter = Math.floor(Date.now() / 30_000);
  const letters = key.replaceAll(/\s/g, '').toUpperCase();
  const bits = [...letters]
    .map((c) => 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'.indexOf(c).toString(2).padStart(5, '0'))
    .join('');
  const bytes = Buffer.from((bits.match(/.{8}/g) ?? []).map((byte) => parseInt(byte, 2)));
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(lastCounter));
  const mac = createHmac('sha1', bytes).update(counter).digest();
  const at = mac[mac.length - 1] & 15;
  return String((mac.readUInt32BE(at) & 0x7fffffff) % 1_000_000).padStart(6, '0');
}

const claimsOf = (token) => JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString());

async function rehearse() {
  // The site's address has to be known before the service starts: take a free port and keep it.
  const site = https.createServer();
  const reserve = http.createServer();
  const port = await listen(reserve);
  await new Promise((resolve) => reserve.close(resolve));
  const siteAddress = `https://localhost:${port}`;

  console.log('Starting the identity service and its database');
  const service = await startSignInService({
    site: siteAddress,
    settings: { GOTRUE_JWT_EXP: String(TOKEN_SECONDS) },
  });
  stops.push(() => service.stop());
  const trust = { NODE_EXTRA_CA_CERTS: service.tls.ca };
  const appClient = await service.registerApp('Customer app', APP_ADDRESS);
  const playClient = await service.registerApp('Customer app in a browser', PLAY_ADDRESS);
  const strangerClient = await service.registerApp(
    'Another app',
    'https://elsewhere.example.test/',
  );

  console.log('Our database, API and site');
  const database = { DATABASE_URL: service.databaseUrl };
  await step(
    '§4.14: the migrate command closes our tables to the roles of the data interface',
    async () => {
      await command(['packages/db/dist/cli/migrate.js'], { env: database });
      await command(['packages/db/dist/cli/migrate.js', '--status'], { env: database });
    },
  );
  await step('§4.14: with the public key nobody reads a table, a view or the hook', async () => {
    for (const role of ['anon', 'authenticated', 'service_role']) {
      for (const read of [
        'select count(*) from persons',
        'select count(*) from accounts',
        'select count(*) from audit_records',
        "select identity_hooks.verified_contacts('{}'::jsonb)",
      ]) {
        await expect(service.sql(`set role ${role}; ${read}`)).rejects.toThrow(/permission denied/);
      }
      const open = await service.sql(
        `select c.relname from pg_class c join pg_namespace n on n.oid = c.relnamespace
         where n.nspname = 'public' and c.relkind in ('r','v','m','p')
           and has_table_privilege('${role}', c.oid, 'select, insert, update, delete')`,
      );
      expect(open).toBe('');
    }
  });

  const adminEmail = 'ada.admin@example.test';
  const adminPassword = password();
  const { id: adminSubject } = await service.admin('POST', '/admin/users', {
    email: adminEmail,
    password: adminPassword,
    email_confirm: true,
  });
  const apiPort = await (async () => {
    const free = http.createServer();
    const number = await listen(free);
    await new Promise((resolve) => free.close(resolve));
    return number;
  })();
  const apiSettings = {
    ...database,
    ...trust,
    NODE_ENV: 'production',
    HOST: '127.0.0.1',
    PORT: String(apiPort),
    AUTH_MODE: 'oidc',
    AUTH_ISSUER: service.issuer,
    AUTH_JWKS_URL: `${service.issuer}/.well-known/jwks.json`,
    AUTH_AUDIENCE: 'authenticated',
    AUTH_SECOND_STEP_CLAIMS: 'aal=aal2,amr=mfa',
    TRUST_PROXY: '1',
    PROVIDER_DECISIONS: 'identity=DEC-018',
    PAYMENT_PROVIDER: 'none',
    ACCOUNTING_PROVIDER: 'none',
    ACCESS_DEVICE_PROVIDER: 'none',
    MESSAGING_PUSH_PROVIDER: 'none',
    MESSAGING_EMAIL_PROVIDER: 'none',
    MESSAGING_SMS_PROVIDER: 'none',
    CUSTOMER_WEB: 'on',
    CUSTOMER_WEB_ORIGIN: PLAY,
    AUTH_CUSTOMER_WEB_CLIENT_ID: playClient,
  };
  await step("first-run setup with the administrator's user id from the service", () =>
    command(
      [
        ...['dist/cli/bootstrap.js', '--org-slug', 'example', '--org-name', PARK],
        ...['--currency', 'USD', '--facility-slug', 'main', '--facility-name', 'Main hall'],
        ...['--timezone', 'America/Los_Angeles', '--admin-given-name', 'Ada'],
        ...['--admin-family-name', 'Admin', '--admin-email', adminEmail],
        ...['--admin-subject', adminSubject],
      ],
      { cwd: path.join(root, 'apps/api'), env: apiSettings },
    ),
  );
  const api = spawn(process.execPath, ['dist/main.js'], {
    cwd: path.join(root, 'apps/api'),
    env: { ...process.env, ...apiSettings },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let apiSaid = '';
  api.stdout.on('data', (text) => (apiSaid += text));
  api.stderr.on('data', (text) => (apiSaid += text));
  stops.push(async () => {
    // Not its start-up list of settings left to their defaults.
    const said = apiSaid.split('\n').filter((line) => !line.includes('"level":"warn"'));
    if (failed) console.error(`The API said:\n${said.slice(-25).join('\n')}`);
    if (api.exitCode === null) {
      const ended = new Promise((resolve) => api.once('exit', resolve));
      api.kill('SIGTERM');
      await ended;
    }
  });
  const apiAddress = `http://127.0.0.1:${apiPort}`;
  await step('the API starts in production mode and is ready', async () => {
    for (let tries = 0; ; tries += 1) {
      const ready = await fetch(`${apiAddress}/v1/ready`).catch(() => null);
      if (ready?.status === 200) {
        expect(JSON.stringify(await ready.json())).not.toContain('data interface');
        return;
      }
      if (tries > 240 || api.exitCode !== null) throw new Error('the API did not start');
      await sleep(500);
    }
  });

  const built = path.join(service.folder, 'site');
  const buildSettings = {
    VITE_API_SAME_ORIGIN: 'true',
    VITE_ORGANIZATION_SLUG: 'example',
    VITE_PARK_NAME: PARK,
    VITE_SIGN_IN_PAGE: 'own',
    VITE_AUTH_ISSUER: service.issuer,
    VITE_AUTH_PUBLIC_KEY: service.publishableKey,
    VITE_AUTH_APP_CLIENT_IDS: `${appClient},${playClient}=${PLAY_ADDRESS}`,
    SPORTSPARK_WEB_CLIENT_ID: playClient,
    VITE_AUTH_CLIENT_ID: '',
    VITE_API_BASE_URL: '',
  };
  await step('a production build of the site, and the check of what was built', async () => {
    const vite = path.join(staff, 'node_modules/vite/bin/vite.js');
    await command([vite, 'build', '--outDir', built, '--emptyOutDir', '--logLevel', 'error'], {
      cwd: staff,
      env: buildSettings,
    });
    await command([path.join(staff, 'scripts/build-link-site.mjs'), built]);
    await command([path.join(staff, 'scripts/check-release-bundle.mjs'), built], {
      env: buildSettings,
    });
  });
  serveSite(site, { built, apiAddress, tls: service.tls });
  await listen(site, port);
  stops.push(() => {
    site.closeAllConnections();
    site.close();
  });
  await step('SPK-UX-014: the check of the deployed site passes', () =>
    command(['scripts/check-staff-headers.mjs', siteAddress], { env: trust }),
  );

  // --- The browser ---------------------------------------------------------------------------------
  // The small shared memory of a container is not enough for a page.
  const browser = await chromium.launch({ args: ['--disable-dev-shm-usage'] });
  stops.push(() => browser.close());
  const pages = [];
  stops.push(async () => {
    if (!failed) return;
    for (const page of pages) {
      const said = await page
        .locator('body')
        .innerText({ timeout: 5_000 })
        .catch(() => '(nothing)');
      console.error(`A page showed, at ${page.url()}:\n${said.slice(0, 1500)}\n`);
    }
  });
  const addresses = [];
  const complaints = [];
  /** One person's browser. `phone`: 360 px wide, touch, dark. */
  const open = async ({ phone = false } = {}) => {
    const context = await browser.newContext({
      ignoreHTTPSErrors: true,
      viewport: phone ? { width: 360, height: 740 } : { width: 1280, height: 900 },
      colorScheme: phone ? 'dark' : 'light',
    });
    const page = await context.newPage();
    pages.push(page);
    page.on('request', (request) => addresses.push(request.url()));
    page.on('console', (message) => {
      if (/Content Security Policy|violates/.test(message.text())) complaints.push(message.text());
      for (const value of secrets) {
        if (message.text().includes(value)) complaints.push('a secret in the console');
      }
    });
    page.on('pageerror', (error) => complaints.push(String(error)));
    return { context, page };
  };
  /** Every page of the rehearsal passes here once: nothing sticks out sideways, a picture if asked. */
  const picture = async (page, name) => {
    const [content, screen] = await page.evaluate(() => [
      document.documentElement.scrollWidth,
      window.innerWidth,
    ]);
    expect(content).toBeLessThanOrEqual(screen);
    if (pictures)
      await page.screenshot({ path: path.join(pictures, `${name}.png`), fullPage: true });
  };

  /** The customer app's part (packages/api-client/src/oidc.ts): the request it makes. */
  const appRequest = async (clientId = appClient, redirect = APP_ADDRESS) => {
    const verifier = secret(randomBytes(32).toString('base64url'));
    const state = randomBytes(16).toString('hex');
    const nonce = randomBytes(16).toString('hex');
    const address = `${service.issuer}/oauth/authorize?${new URLSearchParams({
      response_type: 'code',
      client_id: clientId,
      redirect_uri: redirect,
      scope: 'openid email profile offline_access',
      state,
      nonce,
      code_challenge: createHash('sha256').update(verifier).digest('base64url'),
      code_challenge_method: 'S256',
      prompt: 'login',
    })}`;
    return { address, verifier, state, nonce };
  };
  /** What the phone does with an address of the app: it opens the app, not a page. */
  const appOpened = async (page) => {
    const session = await page.context().newCDPSession(page);
    await session.send('Page.enable');
    const opened = new Promise((resolve) => {
      const look = ({ url }) => {
        if (url.startsWith(APP_ADDRESS)) resolve(new URL(url));
      };
      session.on('Page.frameRequestedNavigation', look);
      session.on('Page.frameScheduledNavigation', look);
    });
    const late = sleep(60_000, null, { ref: false }).then(() => {
      throw new Error('the app was not opened');
    });
    return Promise.race([opened, late]);
  };
  /** The app exchanges the code it was given; the calls leave from the app, not from the page. */
  const serviceCall = (where, body, headers = {}, method = 'POST') =>
    new Promise((resolve, reject) => {
      const form = body instanceof URLSearchParams;
      const call = https.request(
        `${service.issuer}${where}`,
        {
          method,
          ca: readFileSync(service.tls.ca),
          headers: {
            apikey: service.publishableKey,
            'content-type': form ? 'application/x-www-form-urlencoded' : 'application/json',
            ...headers,
          },
        },
        (answer) => {
          let text = '';
          answer.on('data', (part) => (text += part));
          answer.on('end', () =>
            resolve({ status: answer.statusCode, body: text ? JSON.parse(text) : null }),
          );
        },
      );
      call.on('error', reject);
      call.end(form ? body.toString() : JSON.stringify(body));
    });
  const kept = (answer) => {
    expect(answer.status, JSON.stringify(answer.body)).toBe(200);
    secret(answer.body.access_token);
    secret(answer.body.refresh_token);
    return answer.body;
  };
  const exchange = async (callback, request) => {
    expect(callback.searchParams.get('state')).toBe(request.state);
    const code = secret(callback.searchParams.get('code'));
    const fields = {
      grant_type: 'authorization_code',
      client_id: appClient,
      redirect_uri: APP_ADDRESS,
      code_verifier: request.verifier,
      code,
    };
    return kept(await serviceCall('/oauth/token', new URLSearchParams(fields)));
  };

  /** Our API over plain HTTP, as anyone could call it. */
  const ask = async (token, method, where, body) => {
    const answer = await fetch(`${apiAddress}/v1${where}`, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        'x-forwarded-proto': 'https',
        ...(method === 'GET'
          ? {}
          : {
              'content-type': 'application/json',
              'idempotency-key': randomBytes(12).toString('hex'),
            }),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    const text = await answer.text();
    return { status: answer.status, body: text ? JSON.parse(text) : null };
  };
  const done = (answer, status) => {
    expect(answer.status, JSON.stringify(answer.body)).toBe(status);
    return answer.body;
  };

  // --- An administrator ----------------------------------------------------------------------------
  console.log('The administrator, on the staff site');
  const desk = await open();
  const admin = desk.page;
  const storedToken = () =>
    admin.evaluate(() =>
      Object.values(window.sessionStorage)
        .map((value) => {
          try {
            return JSON.parse(value);
          } catch {
            return null;
          }
        })
        .find((value) => value?.token),
    );
  const signInHere = async (page, email, word) => {
    const form = page.getByRole('form', { name: 'Sign in' });
    await form.getByLabel('Email address').fill(email);
    await form.getByLabel('Password', { exact: true }).fill(word);
    await form.getByRole('button', { name: 'Sign in' }).click();
  };
  let key = '';
  await step('a wrong password is answered in plain words', async () => {
    await admin.goto(`${siteAddress}/people`);
    await signInHere(admin, adminEmail, 'not the right password');
    await expect(admin.getByRole('alert')).toHaveText(
      'The email address or the password is not right.',
    );
    // SPK-UX-009: the keyboard is still where it was, though the button rested meanwhile.
    const form = admin.getByRole('form', { name: 'Sign in' });
    await expect(form.getByRole('button', { name: 'Sign in' })).toBeFocused();
    await picture(admin, 'staff-wrong-password');
  });
  await step(
    'SPK-IAM-001, §4.14: the password alone leads to the second step, and to nothing else',
    async () => {
      await signInHere(admin, adminEmail, adminPassword);
      await expect(admin.getByRole('heading', { name: 'One more step' })).toBeVisible();
      await admin.goto(`${siteAddress}/admin/accounts`);
      await expect(admin.getByRole('heading', { name: 'One more step' })).toBeVisible();
      secret((await storedToken()).token);
    },
  );
  await step('they set up an authenticator app and work', async () => {
    await admin.getByRole('button', { name: 'Set up my authenticator app' }).click();
    key = secret((await admin.getByTestId('authenticator-key').innerText()).replaceAll(/\s/g, ''));
    await picture(admin, 'staff-second-step');
    await admin.getByRole('textbox', { name: 'Code' }).fill(await authenticatorCode(key));
    await admin.getByRole('button', { name: 'Finish' }).click();
    await expect(admin.getByRole('heading', { name: /Accounts, roles/ }).first()).toBeVisible();
    const { token } = await storedToken();
    expect(claimsOf(secret(token))).toMatchObject({ aal: 'aal2', email_verified: true });
  });
  await step('a reload keeps them in', async () => {
    await admin.reload();
    await expect(admin.getByRole('heading', { name: /Accounts, roles/ }).first()).toBeVisible();
    await expect(admin.getByText('Ada Admin').first()).toBeVisible();
  });
  const beforeRest = await storedToken();

  let passwordOnly = '';
  await step(
    '§4.14: a token for the same administrator with the password alone is refused by the API',
    async () => {
      const answer = kept(
        await serviceCall('/token?grant_type=password', {
          email: adminEmail,
          password: adminPassword,
        }),
      );
      passwordOnly = answer.access_token;
      expect(claimsOf(passwordOnly).aal).toBe('aal1');
      const refused = await ask(passwordOnly, 'GET', '/staff-memberships');
      expect([refused.status, refused.body.code]).toEqual([403, 'SECOND_STEP_REQUIRED']);
      const me = done(await ask(passwordOnly, 'GET', '/me'), 200);
      expect(me.principal).toMatchObject({ staffRoles: [], secondStepRequired: true });
      // A renewal does not add the step.
      const renewed = kept(
        await serviceCall('/token?grant_type=refresh_token', {
          refresh_token: answer.refresh_token,
        }),
      );
      expect((await ask(renewed.access_token, 'GET', '/staff-memberships')).status).toBe(403);
    },
  );

  // --- Records the desk made -------------------------------------------------------------------------
  const boss = beforeRest.token;
  const parentEmail = 'pat.parent@example.test';
  let claimToken = '';
  let childId = '';
  await step("the park has a child's record and invites the parent's address to it", async () => {
    const child = done(
      await ask(boss, 'POST', '/people', {
        kind: 'child',
        givenName: 'Kit',
        familyName: 'Parent',
        dateOfBirth: '2017-05-04',
      }),
      201,
    );
    childId = child.id;
    const claim = done(
      await ask(boss, 'POST', `/people/${childId}/claims`, {
        kind: 'guardian',
        requestedPermissions: ['view'],
        recipientContact: { kind: 'email', value: parentEmail },
      }),
      201,
    );
    claimToken = secret(claim.token);
  });

  // --- A new parent, on a phone ----------------------------------------------------------------------
  console.log('A new parent, on a phone');
  const parentPassword = password();
  const handset = await open({ phone: true });
  const phone = handset.page;
  let parentTokens = null;
  await step(
    "SPK-IAM-001: the app's sign-in opens our page, with the park's name and not the service's",
    async () => {
      const request = await appRequest();
      await phone.goto(request.address);
      await expect(phone).toHaveURL(
        new RegExp(`^${siteAddress}/sign-in/provider\\?authorization_id=`),
      );
      await expect(phone.getByText(`Sign in to the ${PARK} app.`)).toBeVisible();
      expect(await phone.content()).not.toMatch(/supabase|gotrue/i);
      await picture(phone, 'phone-sign-in');
      await phone.getByRole('button', { name: 'Create an account' }).click();
      const form = phone.getByRole('form', { name: 'Create your account' });
      await form.getByLabel('Email address').fill(parentEmail);
      await form.getByLabel('Password', { exact: true }).fill(parentPassword);
      await form.getByRole('button', { name: 'Create account' }).click();
      await expect(phone.getByRole('heading', { name: 'Check your email' })).toBeVisible();
      await picture(phone, 'phone-code');
      await phone.getByRole('textbox', { name: 'Code' }).fill('000000');
      await phone.getByRole('button', { name: 'Confirm and continue' }).click();
      await expect(phone.getByRole('alert')).toContainText('This code is not right');
      const opened = appOpened(phone);
      // Pasted with a space, as a phone's mail app copies it.
      const code = secret(await service.code(parentEmail));
      await phone
        .getByRole('textbox', { name: 'Code' })
        .fill(`${code.slice(0, 3)} ${code.slice(3)}`);
      await phone.getByRole('button', { name: 'Confirm and continue' }).click();
      parentTokens = await exchange(await opened, request);
      await expect(phone.getByRole('heading', { name: 'You are signed in' })).toBeVisible();
      await picture(phone, 'phone-signed-in');
      expect(claimsOf(parentTokens.access_token)).toMatchObject({
        aud: 'authenticated',
        email: parentEmail,
        email_verified: true,
      });
    },
  );
  await step(
    "SPK-IAM-002: the API takes the app's token, and the confirmed address opens the child's record",
    async () => {
      const token = parentTokens.access_token;
      done(await ask(token, 'POST', '/accounts/register', { organizationSlug: 'example' }), 200);
      const own = done(
        await ask(token, 'POST', '/me/person', {
          givenName: 'Pat',
          familyName: 'Parent',
          dateOfBirth: '1988-01-02',
        }),
        201,
      );
      expect(own.contactPoints).toMatchObject([{ kind: 'email', value: parentEmail }]);
      expect(own.contactPoints[0].verifiedAt).not.toBeNull();
      expect((await ask(token, 'GET', `/people/${childId}`)).status).toBe(404);
      done(await ask(token, 'POST', '/claims/accept', { token: claimToken }), 200);
      done(await ask(token, 'GET', `/people/${childId}`), 200);
    },
  );
  await step('the page kept no session: the next person on this phone is asked again', async () => {
    expect(
      await service.sql(`select count(*) from auth.sessions s join auth.users u on u.id = s.user_id
      where u.email = '${parentEmail}' and s.oauth_client_id is null`),
    ).toBe('0');
    await phone.goto((await appRequest()).address);
    await expect(phone.getByRole('form', { name: 'Sign in' })).toBeVisible();
  });
  await step('a known person signs in and is back in the app at once', async () => {
    const request = await appRequest();
    await phone.goto(request.address);
    const opened = appOpened(phone);
    await signInHere(phone, parentEmail, parentPassword);
    const tokens = await exchange(await opened, request);
    done(await ask(tokens.access_token, 'GET', `/people/${childId}`), 200);
  });
  const newPassword = password();
  await step('a forgotten password is replaced with a code from the email', async () => {
    const request = await appRequest();
    await phone.goto(request.address);
    await phone.getByRole('button', { name: 'Forgot your password?' }).click();
    await phone.getByLabel('Email address').fill(parentEmail);
    await phone.getByRole('button', { name: 'Send me a code' }).click();
    await phone
      .getByRole('textbox', { name: 'Code' })
      .fill(secret(await service.code(parentEmail)));
    await phone.getByRole('button', { name: 'Continue' }).click();
    await expect(phone.getByRole('heading', { name: 'Choose a new password' })).toBeVisible();
    await picture(phone, 'phone-new-password');
    const opened = appOpened(phone);
    await phone.getByLabel('New password', { exact: true }).fill(newPassword);
    await phone.getByRole('button', { name: 'Save and sign in' }).click();
    await exchange(await opened, request);
    const old = { email: parentEmail, password: parentPassword };
    expect((await serviceCall('/token?grant_type=password', old)).status).toBe(400);
  });
  await step('a stranger who types a known address learns nothing', async () => {
    const mails = service.mails.length;
    await phone.goto((await appRequest()).address);
    await phone.getByRole('button', { name: 'Create an account' }).click();
    await phone.getByLabel('Email address').fill(parentEmail);
    await phone.getByLabel('Password', { exact: true }).fill(password());
    await phone.getByRole('button', { name: 'Create account' }).click();
    await expect(phone.getByRole('heading', { name: 'Check your email' })).toBeVisible();
    expect(service.mails.length).toBe(mails);
  });
  await step(
    'SPK-IAM-002: a password typed before the address was proven opens nothing after the proof',
    async () => {
      // A stranger, straight at the service: somebody else's address, a password of their own.
      const claimed = { email: 'olga.owner@example.test', password: password() };
      expect((await serviceCall('/signup', claimed)).status).toBe(200);
      // The owner's code, and no further: the page was closed before it set the owner's password.
      const { email } = claimed;
      const token = secret(await service.code(email));
      kept(await serviceCall('/verify', { type: 'signup', email, token }));
      const stranger = await serviceCall('/token?grant_type=password', claimed);
      expect([stranger.status, stranger.body.error_code]).toEqual([400, 'invalid_credentials']);
      // "Forgot your password?" is the owner's way on.
      const request = await appRequest();
      await phone.goto(request.address);
      await phone.getByRole('button', { name: 'Forgot your password?' }).click();
      await phone.getByLabel('Email address').fill(email);
      await phone.getByRole('button', { name: 'Send me a code' }).click();
      await phone.getByRole('textbox', { name: 'Code' }).fill(secret(await service.code(email)));
      await phone.getByRole('button', { name: 'Continue' }).click();
      const opened = appOpened(phone);
      await phone.getByLabel('New password', { exact: true }).fill(password());
      await phone.getByRole('button', { name: 'Save and sign in' }).click();
      await exchange(await opened, request);
    },
  );
  await step(
    '§4.14: no email the public key can have sent holds a link, whatever the service is asked for',
    async () => {
      const before = service.mails.length;
      for (const email of [parentEmail, 'nobody.yet@example.test']) {
        const asked = await serviceCall('/otp', { email, create_user: true });
        expect([asked.status, asked.body.error_code]).toEqual([422, 'email_provider_disabled']);
      }
      const { access_token: token } = kept(
        await serviceCall('/token?grant_type=password', {
          email: parentEmail,
          password: newPassword,
        }),
      );
      const change = await serviceCall(
        '/user',
        { email: 'someone.else@example.test' },
        { authorization: `Bearer ${token}` },
        'PUT',
      );
      expect(change.status, JSON.stringify(change.body)).toBe(200);
      await expect
        .poll(() => new Set(service.mails.slice(before).map((mail) => mail.to)).size)
        .toBeGreaterThanOrEqual(2);
      for (const mail of service.mails) expect(mail.text).not.toMatch(/https?:|href|token/i);
    },
  );
  await step(
    "§4.14: an app that is not ours gets nothing, though its sign-in is the service's",
    async () => {
      const request = await appRequest(strangerClient, 'https://elsewhere.example.test/');
      await phone.goto(request.address);
      await signInHere(phone, parentEmail, newPassword);
      await expect(phone.getByRole('heading', { name: 'This app is not ours' })).toBeVisible();
      await picture(phone, 'phone-not-ours');
      expect(addresses.some((address) => address.startsWith('https://elsewhere.'))).toBe(false);
    },
  );

  // --- The app in a browser -------------------------------------------------------------------------
  /** What its page asks the API (apps/mobile/src/session/browser/web-session-api.ts). */
  const browserSession = async (method, where = '', { cookie, body } = {}) => {
    const answer = await fetch(`${apiAddress}/v1/web-session${where}`, {
      method,
      headers: {
        origin: PLAY,
        'x-sportspark-client': 'sportspark-mobile/1.0.0 (web)',
        'x-forwarded-proto': 'https',
        ...(cookie ? { cookie } : {}),
        ...(body ? { 'content-type': 'application/json' } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    const text = await answer.text();
    const set = answer.headers.getSetCookie()[0] ?? '';
    const [pair] = set.split(';');
    const token = decodeURIComponent(pair.split('=').slice(1).join('=')).split('.')[1];
    if (token) secret(token);
    return { status: answer.status, body: text ? JSON.parse(text) : null, cookie: pair, token };
  };
  await step(
    'ADR-010, ADR-015: the page also signs in to the app in a browser, and signing out there ends the session',
    async () => {
      await phone.route(`${PLAY}/**`, (route) =>
        route.fulfill({ contentType: 'text/html', body: '<p>The app in a browser</p>' }),
      );
      const request = await appRequest(playClient, PLAY_ADDRESS);
      await phone.goto(request.address);
      await signInHere(phone, parentEmail, newPassword);
      await expect(phone.getByText('The app in a browser')).toBeVisible();
      const back = new URL(phone.url());
      expect(back.origin + back.pathname).toBe(PLAY_ADDRESS);
      expect(back.searchParams.get('state')).toBe(request.state);
      const started = await browserSession('POST', '', {
        body: {
          code: secret(back.searchParams.get('code')),
          codeVerifier: request.verifier,
          nonce: request.nonce,
          keepSignedIn: true,
        },
      });
      expect(started.status, JSON.stringify(started.body)).toBe(200);
      done(await ask(secret(started.body.accessToken), 'GET', `/people/${childId}`), 200);
      const renewed = await browserSession('POST', '/renew', { cookie: started.cookie });
      expect(renewed.status, JSON.stringify(renewed.body)).toBe(200);
      expect(renewed.token).not.toBe(started.token);
      expect((await browserSession('DELETE', '', { cookie: renewed.cookie })).status).toBe(204);
      // Somebody who copied the cookie before the sign-out has nothing. This service has no address
      // that ends an app's session.
      const copied = await browserSession('POST', '/renew', { cookie: renewed.cookie });
      expect(copied.status).toBe(401);
    },
  );

  // --- A finance operator in the customer app ------------------------------------------------------
  await step(
    '§4.14: a finance operator has no finance rights through the app, also after a renewal',
    async () => {
      const email = 'fin.finance@example.test';
      const word = password();
      await service.admin('POST', '/admin/users', { email, password: word, email_confirm: true });
      const request = await appRequest();
      await phone.goto(request.address);
      const opened = appOpened(phone);
      await signInHere(phone, email, word);
      const tokens = await exchange(await opened, request);
      const token = tokens.access_token;
      done(await ask(token, 'POST', '/accounts/register', { organizationSlug: 'example' }), 200);
      const person = done(
        await ask(token, 'POST', '/me/person', {
          givenName: 'Fin',
          familyName: 'Finance',
          dateOfBirth: '1980-06-07',
        }),
        201,
      );
      const fresh = await storedTokenFor(boss);
      done(
        await ask(fresh, 'POST', '/staff-memberships', {
          personId: person.id,
          roles: ['finance_operator'],
        }),
        201,
      );
      const renewed = kept(
        await serviceCall(
          '/oauth/token',
          new URLSearchParams({
            grant_type: 'refresh_token',
            client_id: appClient,
            refresh_token: tokens.refresh_token,
          }),
        ),
      );
      for (const each of [token, renewed.access_token]) {
        expect(claimsOf(each).aal).toBe('aal1');
        const me = done(await ask(each, 'GET', '/me'), 200);
        expect(me.principal).toMatchObject({ staffRoles: [], secondStepRequired: true });
        expect(me.person.id).toBe(person.id);
        const refused = await ask(each, 'GET', '/finance/ledger-balances');
        expect([refused.status, refused.body.code]).toEqual([403, 'SECOND_STEP_REQUIRED']);
      }
      // Nor can the app's token be turned into one that has the step.
      const enrol = await serviceCall(
        '/factors',
        { factor_type: 'totp', friendly_name: 'x' },
        { authorization: `Bearer ${renewed.access_token}` },
      );
      if (enrol.status === 200) {
        const tried = await serviceCall(
          `/factors/${enrol.body.id}/challenge`,
          {},
          { authorization: `Bearer ${renewed.access_token}` },
        );
        expect(tried.status).toBe(403);
      }
    },
  );

  /** The administrator's token of the moment, renewed when it has run out. */
  async function storedTokenFor(token) {
    if (claimsOf(token).exp * 1000 > Date.now() + 5_000) return token;
    return secret((await workedAfterExpiry()).token);
  }
  let checkedAfterExpiry = null;
  async function workedAfterExpiry() {
    if (checkedAfterExpiry) return checkedAfterExpiry;
    // The service cannot be reached until after the token ran out: that ends no session (§4.13,
    // SPK-UX-008).
    let cut = 0;
    const renewal = '**/auth/v1/token**';
    await admin.route(renewal, async (route) => {
      cut += 1;
      await route.abort();
    });
    const { token: held } = await storedToken();
    await sleep(Math.max(0, claimsOf(secret(held)).exp * 1000 + 2_000 - Date.now()));
    cut = 0;
    await admin.getByRole('link', { name: 'Audit records', exact: true }).click();
    await expect.poll(() => cut).toBeGreaterThan(0);
    await expect(admin.getByRole('heading', { name: 'Audit records' })).toBeVisible();
    expect((await storedToken()).token).toBe(held);
    await admin.unroute(renewal);
    await admin.reload();
    await expect(admin.getByRole('heading', { name: 'Audit records' })).toBeVisible();
    await admin.getByRole('button', { name: 'Show records' }).click();
    await expect
      .poll(async () => claimsOf((await storedToken()).token).exp)
      .toBeGreaterThan(claimsOf(beforeRest.token).exp);
    await expect(admin.getByRole('region', { name: 'Records', exact: true })).toContainText(
      'Ada Admin',
    );
    checkedAfterExpiry = await storedToken();
    return checkedAfterExpiry;
  }

  console.log('The administrator again');
  await step(
    'past the end of their token the session renews itself, with the second step',
    async () => {
      const after = await workedAfterExpiry();
      expect(claimsOf(after.token).exp).toBeGreaterThan(claimsOf(beforeRest.token).exp);
      expect(claimsOf(secret(after.token)).aal).toBe('aal2');
    },
  );
  await step('signing out ends the session at the service too, and in every tab', async () => {
    // A tab opened from this one gets a copy of its session, as a duplicated tab does.
    const [copy] = await Promise.all([
      desk.context.waitForEvent('page'),
      admin.evaluate(() => void window.open('/admin/accounts')),
    ]);
    await expect(copy.getByRole('heading', { name: /Accounts, roles/ }).first()).toBeVisible();
    const sessions = () =>
      service.sql(
        `select count(*) from auth.sessions where user_id = '${adminSubject}' and aal = 'aal2'`,
      );
    expect(await sessions()).toBe('1');
    const { refreshToken } = await storedToken();
    await admin.getByRole('button', { name: 'Sign out' }).first().click();
    await expect(admin.getByRole('form', { name: 'Sign in' })).toBeVisible();
    await expect(copy.getByRole('form', { name: 'Sign in' })).toBeVisible();
    await copy.close();
    await expect.poll(sessions).toBe('0');
    expect(await storedToken()).toBeUndefined();
    const again = await serviceCall('/token?grant_type=refresh_token', {
      refresh_token: refreshToken,
    });
    expect(again.status).toBe(400);
  });
  await step('the next sign-in asks for the code of the app', async () => {
    await signInHere(admin, adminEmail, adminPassword);
    await expect(admin.getByText(/Enter the 6 digits your authenticator app shows/)).toBeVisible();
    await admin.getByRole('textbox', { name: 'Code' }).fill('000000');
    await admin.getByRole('button', { name: 'Continue' }).click();
    await expect(admin.getByRole('alert')).toContainText('This code is not right');
    await admin.getByRole('textbox', { name: 'Code' }).fill(await authenticatorCode(key));
    await admin.getByRole('button', { name: 'Continue' }).click();
    await expect(admin.getByRole('heading', { name: 'One more step' })).toBeHidden();
    await expect.poll(async () => claimsOf((await storedToken()).token).aal).toBe('aal2');
  });
  await step(
    'a lost phone: another administrator removes the factor, and it is set up again',
    async () => {
      const { factors } = await service.admin('GET', `/admin/users/${adminSubject}`);
      const [factor] = factors.filter((each) => each.status === 'verified');
      await service.admin('DELETE', `/admin/users/${adminSubject}/factors/${factor.id}`);
      // The session that is open keeps no proof of the step: its next renewal says one step only.
      const left = await service.sql(
        `select distinct aal from auth.sessions where user_id = '${adminSubject}'`,
      );
      expect(left).toBe('aal1');
      const other = (await open()).page;
      await other.goto(`${siteAddress}/admin/accounts`);
      await signInHere(other, adminEmail, adminPassword);
      await expect(
        other.getByRole('button', { name: 'Set up my authenticator app' }),
      ).toBeVisible();
    },
  );

  // --- The commands and the traces ---------------------------------------------------------------------
  await step('§4.14: the check command finds nothing wrong with this service', async () => {
    const email = 'check@example.test';
    const word = password();
    await service.admin('POST', '/admin/users', { email, password: word, email_confirm: true });
    const said = await command(
      [
        ...['scripts/check-sign-in-provider.mjs', '--issuer', service.issuer],
        ...['--jwks', apiSettings.AUTH_JWKS_URL, '--audience', 'authenticated'],
        ...['--key', service.publishableKey, '--app-client', appClient],
        ...['--page', `${siteAddress}/sign-in/provider`],
      ],
      { env: { ...trust, CHECK_EMAIL: email, CHECK_PASSWORD: word } },
    );
    expect(said).toContain('nothing wrong was found');
    expect(said).not.toContain('Not looked at');
  });
  await step(
    '§4.14: no password, code or token in an address, a log or the console, and no rule of the page broken',
    () => {
      expect(complaints).toEqual([]);
      const decoded = addresses.map((address) => decodeURIComponent(address));
      for (const value of secrets) {
        // The app's own code comes back in the address of the app, which is how it is given to it.
        const seen = decoded.filter(
          (address) =>
            address.includes(value) &&
            ![APP_ADDRESS, PLAY_ADDRESS].some((own) => address.startsWith(own)),
        );
        expect(seen).toEqual([]);
        expect(apiSaid).not.toContain(value);
      }
      const hosts = new Set(addresses.map((address) => new URL(address).origin));
      hosts.delete('null');
      expect([...hosts].sort()).toEqual([new URL(service.issuer).origin, siteAddress, PLAY].sort());
    },
  );
}

/** The site as the web server serves it (deploy/Caddyfile), with the headers of vercel.json. */
function serveSite(server, { built, apiAddress, tls }) {
  server.setSecureContext({ key: tls.key, cert: tls.cert });
  const { headers } = JSON.parse(
    readFileSync(path.join(staff, 'vercel.json'), 'utf8'),
  ).headers.find((each) => each.source === '/(.*)');
  const TYPES = {
    '.html': 'text/html; charset=utf-8',
    '.js': 'text/javascript',
    '.css': 'text/css',
    '.svg': 'image/svg+xml',
    '.woff2': 'font/woff2',
    '.png': 'image/png',
    '.webmanifest': 'application/manifest+json',
  };
  server.on('request', (request, response) => {
    const { pathname, search } = new URL(request.url ?? '/', 'https://localhost');
    if (pathname.startsWith('/v1/')) {
      request.headers['x-forwarded-for'] = '127.0.0.1';
      request.headers['x-forwarded-proto'] = 'https';
      passOn(request, response, `${apiAddress}${pathname}${search}`);
      return;
    }
    for (const { key, value } of headers) response.setHeader(key, value);
    const file = path.join(built, path.normalize(pathname));
    const there = file.startsWith(built) && existsSync(file) && statSync(file).isFile();
    if (!there && /^\/(assets|\.well-known)\//.test(pathname)) {
      response.writeHead(404);
      response.end();
      return;
    }
    const page = /^\/link(\/|$)/.test(pathname) ? 'link/index.html' : 'index.html';
    const send = there ? file : path.join(built, page);
    response.setHeader('content-type', TYPES[path.extname(send)] ?? 'application/octet-stream');
    createReadStream(send).pipe(response);
  });
}

const interrupted = () => {
  failed = new Error('interrupted');
  void finish();
};
process.once('SIGINT', interrupted);
process.once('SIGTERM', interrupted);
async function finish() {
  for (const stop of stops.splice(0).reverse()) await stop();
  if (failed) {
    console.error(`\nThe sign-in rehearsal failed after ${steps} steps: ${failed.stack ?? failed}`);
    process.exit(1);
  }
  console.log(`\nThe sign-in rehearsal passed: ${steps} steps.`);
  process.exit(0);
}
try {
  await rehearse();
} catch (error) {
  failed = error;
}
await finish();
