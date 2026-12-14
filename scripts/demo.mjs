#!/usr/bin/env node
// Demo launcher: `pnpm demo` starts the software in demo mode for walkthroughs.
//
//   1. Seeds a separate demo database (.pglite-demo/) with the demo dataset (ADR-007): one
//      organization, one facility in Las Vegas time, one sign-in account per role (desk, league
//      manager, administrator, coach, official, parent with a child) and a facility's worth of
//      sample data built through the modules' own services: spaces, programs and prices, families
//      and registrations, a league with results and standings, rentals, a register session and
//      message templates. Every optional module is turned on by the seed (the list is the API's
//      own `CAPABILITY_IDS`; DEC-016 keeps them off by default in real deployments).
//   2. Starts the API with its local identity provider (development only, never production) and
//      the worker's loops in the same process, so follow-ups happen while you walk through:
//      standings after a result, notices, a confirmed message being sent.
//   3. Starts the staff dashboard in demo mode with the seeded accounts and the screens the tours
//      open, so its role picker can sign in as each role. `--mobile` also starts the mobile app
//      (Expo) in demo mode. `--web` starts the mobile app's browser preview instead (Expo web on
//      http://localhost:8081, development only), allows that origin on the demo API
//      (`CORS_ALLOWED_ORIGINS`) and is what `apps/mobile/scripts/screenshots.mjs` runs against.
//
//   4. `--at HH:MM` (24-hour, the demo facility's clock, America/Los_Angeles) runs the demo at that
//      time of day: the launcher computes once how far HH:MM today is from now and passes it to
//      the seed and the API as SPORTSPARK_DEMO_TIME_SHIFT_MS (development only; the API refuses it
//      in production), so the injected clock reads HH:MM when the demo starts and keeps moving.
//      The seed, the workers and every read agree on it. The browsers keep their own clock, which
//      the apps use for "now" in places (countdowns, "Next up"): a recording tool should set the
//      browser clock to the same instant, which the banner prints, with Playwright
//      `page.clock.install({ time })` or `page.clock.setSystemTime(time)`. Without `--at`, real
//      time.
//
// The demo database is separate from the one `pnpm --filter @sportspark/api dev` uses. Delete
// .pglite-demo/ (or pass --fresh) to start the demo from an empty database again; without it the
// seed finds what it created before and adds nothing twice. Everything in the dataset is
// synthetic, and its dates are counted from the day it was seeded: after a few days, start fresh.
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { rmSync } from 'node:fs';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { DEMO_TIME_ZONE, demoTimeShift, formatDemoTime, readAtArgument } from './demo-time.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const argv = process.argv.slice(2);
const args = new Set(argv);
// DEMO_PORT_OFFSET (a whole number, development only) moves the three ports and the demo database
// together, so two checkouts of the repository can each run a demo on one machine: with 100 the
// API listens on 3100, the staff dashboard on 5273 and the browser preview on 8181, and the
// database is .pglite-demo-100/.
const portOffset = Number(process.env.DEMO_PORT_OFFSET ?? 0);
if (!Number.isInteger(portOffset) || portOffset < 0 || portOffset > 20000) {
  console.error('DEMO_PORT_OFFSET must be a whole number from 0 to 20000.');
  process.exit(1);
}
const API_PORT = 3000 + portOffset;
const STAFF_PORT = 5173 + portOffset;
const MOBILE_WEB_PORT = 8081 + portOffset;
const dataDir = path.join(root, portOffset === 0 ? '.pglite-demo' : `.pglite-demo-${portOffset}`);
const STAFF_URL = `http://localhost:${STAFF_PORT}`;
const API_URL = `http://localhost:${API_PORT}`;
const MOBILE_WEB_URL = `http://localhost:${MOBILE_WEB_PORT}`;
const mobile = args.has('--mobile');
const web = args.has('--web');

if (args.has('--help')) {
  console.log(
    'pnpm demo [--fresh] [--mobile | --web] [--at HH:MM]\n  --fresh   start from an empty demo database\n  --mobile  also start the mobile app in demo mode\n  --web     also start the mobile app in demo mode in a browser (development preview, port 8081)\n  --at      run the demo clock at this time of day on the facility clock (24-hour, America/Los_Angeles); set the browser clock to the instant the banner prints',
  );
  process.exit(0);
}
// --at HH:MM: one offset from now, shared by the seed and the API (SPORTSPARK_DEMO_TIME_SHIFT_MS).
let timeShiftMs = null;
try {
  const at = readAtArgument(argv);
  if (at !== null) timeShiftMs = demoTimeShift(at, new Date(), DEMO_TIME_ZONE);
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
}
if (mobile && web) {
  console.error('Pass --mobile or --web, not both: each starts the mobile development server.');
  process.exit(1);
}
if (args.has('--fresh')) rmSync(dataDir, { recursive: true, force: true });

const apiEnv = {
  ...process.env,
  NODE_ENV: 'development',
  AUTH_MODE: 'local',
  AUTH_LOCAL_SECRET: randomBytes(32).toString('hex'),
  PGLITE_DATA_DIR: dataDir,
  PORT: String(API_PORT),
  // The seed turns every capability on, the assistant's included; its deployment flag too, so the
  // assistant answers (with the deterministic fake provider; development only, walkthrough issue 9).
  AUTOMATION_ENABLED: 'true',
  // Report exports need a lifetime (the retention decision is pending); the demo keeps one for a
  // day so Reports › Exports works (a demo value, not that decision; walkthrough issue 12).
  REPORTING_EXPORT_LIFETIME_MINUTES: '1440',
  // The browser preview of the mobile app is served from another origin than the API.
  ...(web ? { CORS_ALLOWED_ORIGINS: MOBILE_WEB_URL } : {}),
};
delete apiEnv.DATABASE_URL;
// Only `--at` moves the clock; a shift left in the calling shell is not passed on.
delete apiEnv.SPORTSPARK_DEMO_TIME_SHIFT_MS;
if (timeShiftMs !== null) {
  apiEnv.SPORTSPARK_DEMO_TIME_SHIFT_MS = String(timeShiftMs);
  console.log(
    `Demo clock: ${formatDemoTime(new Date(Date.now() + timeShiftMs))} (real time ${timeShiftMs >= 0 ? '+' : '-'}${Math.round(Math.abs(timeShiftMs) / 60_000)} min).`,
  );
}
/** The demo's own time now: real time, moved by `--at`. */
const demoNow = () => new Date(Date.now() + (timeShiftMs ?? 0));

function run(command, commandArgs, env, capture) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, commandArgs, {
      cwd: root,
      env,
      stdio: capture ? ['ignore', 'pipe', 'inherit'] : 'inherit',
    });
    let out = '';
    if (capture) child.stdout.on('data', (chunk) => (out += chunk));
    child.on('error', reject);
    child.on('exit', (code) =>
      code === 0
        ? resolve(out)
        : reject(new Error(`${command} ${commandArgs.join(' ')} exited ${code}`)),
    );
  });
}

/**
 * The seed prints its summary as one JSON object whose first key is `organization`, then a
 * sign-in hint and the public links; return the summary. Anything printed before the object (the
 * package manager's banner) is skipped.
 */
function parseSeedSummary(output) {
  const start = output.search(/^\{\s*"organization"/m);
  const end = output.lastIndexOf('\nSign in:');
  if (start < 0) throw new Error(`Seed printed no summary:\n${output}`);
  return JSON.parse(output.slice(start, end > start ? end : undefined));
}

console.log('Building the API and seeding the demo database (about a minute)...');
const summary = parseSeedSummary(
  await run('pnpm', ['--filter', '@sportspark/api', 'seed:demo'], apiEnv, true),
);
// The six accounts of the development seed and the ones the dataset adds (the general manager).
const accounts = Object.fromEntries(
  [...summary.accounts, ...(summary.demo?.accounts ?? [])].map((a) => [a.subject, a.accountId]),
);
const publicLinks = summary.demo?.publicLinks ?? {};
const tourLinks = { ...(summary.demo?.tourLinks ?? {}), ...publicLinks };

const children = [];
function start(name, commandArgs, env) {
  const child = spawn('pnpm', commandArgs, { cwd: root, env, stdio: 'inherit' });
  child.on('exit', (code) => {
    console.log(`${name} stopped (${code ?? 'signal'}). Stopping the demo.`);
    stopAll();
  });
  children.push(child);
}
function stopAll() {
  for (const child of children) if (child.exitCode === null) child.kill('SIGTERM');
  process.exitCode = 0;
}
process.on('SIGINT', stopAll);
process.on('SIGTERM', stopAll);

// The API and the worker's loops in one process (PGlite allows one process to open the database).
// The demo API signs anyone in as a seeded account, so it answers this machine only. A phone
// running the customer app needs it on the local network: `--mobile` opens it there.
const apiArgs = ['--filter', '@sportspark/api', 'exec', 'node', 'dist/dev-all.js'];
if (mobile) {
  apiArgs.push('--lan');
  console.log(
    'The demo API is reachable from this network while --mobile runs (it has no real sign-in).',
  );
}
start('API', apiArgs, apiEnv);
start('Staff dashboard', ['--filter', '@sportspark/staff', 'dev:demo'], {
  ...process.env,
  VITE_DEMO_ACCOUNTS: JSON.stringify(accounts),
  VITE_DEMO_LINKS: JSON.stringify(tourLinks),
  SPORTSPARK_STAFF_PORT: String(STAFF_PORT),
  SPORTSPARK_API_ORIGIN: process.env.SPORTSPARK_API_ORIGIN ?? API_URL,
});
// The mobile app's demo environment, the same for the device (--mobile) and the browser (--web).
const mobileEnv = {
  ...process.env,
  SPORTSPARK_APP_MODE: 'demo',
  SPORTSPARK_DEMO_ACCOUNTS: JSON.stringify(accounts),
  // Discover and the public schedule start from the organization's public slug.
  SPORTSPARK_ORGANIZATION_SLUG: summary.organization.slug,
  SPORTSPARK_API_BASE_URL: process.env.SPORTSPARK_API_BASE_URL ?? `${API_URL}/v1`,
};
if (mobile) {
  // Development server only: demo mode is not in release builds of the app.
  start('Mobile app', ['--filter', '@sportspark/mobile', 'start'], mobileEnv);
}
if (web) {
  // Browser preview (development only): one page, served by Metro, no reloads (CI mode).
  // `--clear`: the web bundle embeds the app config, so a bundle cached from a run without the
  // demo environment would start in real mode.
  start(
    'Mobile app (web)',
    [
      '--filter',
      '@sportspark/mobile',
      'exec',
      'expo',
      'start',
      '--web',
      '--port',
      String(MOBILE_WEB_PORT),
      '--clear',
    ],
    { ...mobileEnv, CI: '1' },
  );
}

/** Waits until the API answers its readiness check, so the banner is the last thing printed. */
async function apiReady() {
  for (let attempt = 0; attempt < 120; attempt += 1) {
    try {
      const res = await globalThis.fetch(`${API_URL}/v1/ready`);
      if (res.ok) return true;
    } catch {
      // not listening yet
    }
    await sleep(1000);
  }
  return false;
}

const link = (name) => (publicLinks[name] ? `${STAFF_URL}${publicLinks[name]}` : 'not created');
const missing = summary.demo?.notCreated ?? [];
const ready = await apiReady();
console.log(`
${ready ? 'Demo running' : 'Demo starting (the API has not answered yet)'} with sample data (synthetic people, dated from today).
${
  timeShiftMs !== null
    ? `  Demo time:        ${formatDemoTime(demoNow())} (${demoNow().toISOString()}); the clock moves on from here. Set the browser clock to it (Playwright page.clock.install({ time })).\n`
    : ''
}  Staff dashboard:  ${STAFF_URL}  (pick a role on the sign-in screen)
  Lobby display:    ${link('lobby')}  (no sign-in)
  Public schedule:  ${link('publicSchedule')}  (no sign-in)
  Public standings: ${link('publicStandings')}  (no sign-in)
  API:              ${API_URL}
${mobile ? '  Mobile app:       see the Expo output above; sign in as the parent\n' : ''}${
  web ? `  Mobile app (web): ${MOBILE_WEB_URL}  (development preview; sign in as the parent)\n` : ''
}${
  missing.length > 0
    ? `  Not created:      ${missing.map((m) => `${m.what} (${m.why})`).join('; ')}\n`
    : ''
}Press Ctrl+C to stop.`);
