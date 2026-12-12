#!/usr/bin/env node
// Screenshot harness for the customer app's browser preview (development only; ADR-008).
//
//   pnpm demo --fresh --web                                  # repository root: API + Expo web
//   pnpm --filter @sportspark/mobile screenshots --label after --before <dir of a previous run>
//
// Signs in through the demo parent sign-in with role and name locators, so a run is also an
// end-to-end smoke test of the web build against the demo API, then visits the routes below in
// both themes (classic and Legends) at two phone sizes with reduced motion. Each set starts with the
// signed-out views (welcome and the code step), captures every parent-app screen of the redesign
// handoff the demo data reaches (named by its board id: "1b-home", "2e-waitlist-offer"), drives
// one registration through Who, Options and Review & pay (a spot saved on the server, then
// released again), and ends with Home offline; the first size of each theme also gets an offline
// pass over the main screens. The first signed-in target is the design system gallery
// (`/dev-gallery`, development builds only), captured page by page down its whole length. Writes
//
//   screenshots/<label>/<theme>/<width>x<height>/NN-name.png      (NN-<board id>-name.png for a handoff screen)
//   screenshots/<label>/<theme>/<width>x<height>/NN-name-PP.png   (pages 02, 03, ... of long screens)
//   screenshots/<label>/index.html          (contact sheet)
//   screenshots/<label>/before-after.html   (with --before: before beside after, both themes)
//   screenshots/<label>/before-after-NN.png (the same, rendered at scale 1 to send as images)
//
// under apps/mobile (git-ignored). Exits 1 when sign-in fails or the page reported an error, after
// writing what it captured. A browser render is not native acceptance (§6.2).
//
// Payment views: a development build shows the development payment method pickers
// (src/features/{registration,money}/dev) where a release build shows the pay-at-desk message and
// its "Details for support" fold (DEC-019, PA-11). So that the screenshots show what customers get,
// the harness serves the bundle with those two pickers switched off (`__DEV__` read as false in
// those two modules only, which also takes the Pay sheet's development methods and the stand-in for
// the provider's card fields with it); `--dev-payments` keeps the development pickers. The contact
// sheets say which was used.
//
// Options: --label <name> (default "current"), --base <url> (default http://localhost:8081),
// --api <url> (default http://localhost:3000/v1, read for the ids of the demo records),
// --themes classic,legends, --viewports 390x844,375x667, --only <name,...> (route names or board
// ids: "home", "1b" and "1b-home" are the same route; "offline" is Home offline),
// --before <dir> (a previous run's output: adds the before/after sheet), --dev-payments (also
// captures 3b, the declined card), --offline-routes <name,...> (the offline pass; "none" skips it),
// --timezone <IANA zone> (the browser's clock; default America/Los_Angeles, the demo facility's).
import { chromium } from '@playwright/test';
import { cpSync, existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const appDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function option(name, fallback) {
  const args = process.argv.slice(2);
  const index = args.indexOf(`--${name}`);
  return index >= 0 && args[index + 1] ? args[index + 1] : fallback;
}

const label = option('label', 'current');
if (!/^[A-Za-z0-9._-]+$/.test(label)) {
  console.error(`--label may contain letters, digits, ".", "-" and "_" only (got "${label}").`);
  process.exit(2);
}
const base = option('base', 'http://localhost:8081').replace(/\/$/, '');
const api = option('api', 'http://localhost:3000/v1').replace(/\/$/, '');
const themes = option('themes', 'classic,legends').split(',');
const viewports = option('viewports', '390x844,375x667')
  .split(',')
  .map((v) => {
    const [width, height] = v.split('x').map(Number);
    return { width, height, name: v };
  });
const only = option('only', '')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);
const outDir = path.join(appDir, 'screenshots', label);
const beforeDir = option('before', '');
const devPayments = process.argv.includes('--dev-payments');
const timezone = option('timezone', 'America/Los_Angeles');
const offlineRoutes = option(
  'offline-routes',
  'discover,offering,schedule,teams,team,account,payments,pass,inbox',
)
  .split(',')
  .map((s) => s.trim())
  .filter((s) => s && s !== 'none');

/**
 * The routes to capture, in order. A route with `board` is a screen of the redesign handoff
 * (`docs/design/redesign-handoff/SCREENS.md`, parent app): its captures are named
 * `<board>-<name>` ("1b-home"), and `--only` takes the name, the board id or both. A route with
 * `needs` uses an id read from the API after sign-in (`readIds`) or set by an earlier route's
 * `act`; without it the route is skipped and the contact sheet says so (`missing` gives the
 * reason in words). `act(page, ids)` runs after the screen settles (taps by role and name, or by
 * test id where a control has no name of its own), and the screen is captured after it;
 * `ids.afterCapture` set by an `act` runs once the capture is taken (to put back what the step
 * changed). A route with `pages` is captured screen by screen down its scrolling content
 * (`capturePages`; a number caps the pages). `signedOut` routes are captured before sign-in;
 * `devPaymentsOnly` routes need `--dev-payments`. Names match the earlier runs' names where the
 * screen is the same, so the before/after sheet pairs them.
 *
 * Handoff screens and where they are: 5a `sign-in`, 5b `sign-in-code`, 1b `home` (5d is the
 * Legends set's `1b-home`), 3a `home-answered`, 2b `pay-sheet`, 2c `sign-sheet`, 3c `join-sheet`,
 * 3g `home-cancelled`, 3f `home-offline`, 1d `discover`, 3d `offering`, 1e `register-who`,
 * 2a `register-options`, 1f `register-review`, 4e `last-place`, 1g `register-done`,
 * 2e `waitlist-offer`, 1h `schedule`, 1i `game-day`, 4d `message-coach`, 2f `account`,
 * 3e `child-profile`, 5c `care-notes`, 3h `add-child`, 4c `notification-settings`,
 * 4a `payments`, 3b `pay-declined`, 4b `receipt`, 1j `pass-switch`, 2d `inbox`. 1a is today's
 * main branch (not built) and 1c a variant the handoff did not recommend (not built).
 */
const ROUTES = [
  // Signed out (J7; handoff 5a, 5b): welcome, the code step, onboarding, and the two tabs that
  // work without an account.
  { name: 'sign-in', board: '5a', path: '/sign-in', signedOut: true },
  { name: 'sign-in-code', board: '5b', path: '/sign-in', signedOut: true, act: askForCode },
  { name: 'onboarding-signed-out', path: '/onboarding', signedOut: true },
  { name: 'home-signed-out', path: '/', signedOut: true },
  { name: 'discover-signed-out', path: '/discover', signedOut: true },
  // The design system gallery (src/dev-gallery, ADR-008): every component, in the set's theme.
  { name: 'gallery', path: '/dev-gallery', pages: true },
  // Home (handoff 1b) and what its controls open in place: an answer with its toast (3a), the
  // Pay sheet (2b), the Sign sheet (2c), the Join sheet (3c), a game cancelled today (3g).
  { name: 'home', board: '1b', path: '/', pages: 4 },
  { name: 'home-answered', board: '3a', path: '/', act: answerGoing },
  { name: 'pay-sheet', board: '2b', path: '/', act: (page) => tapNamed(page, /^Pay \$/) },
  { name: 'sign-sheet', board: '2c', path: '/', act: (page) => tapNamed(page, /^Sign, /) },
  {
    name: 'join-sheet',
    board: '3c',
    needs: 'invitation',
    missing: 'no team invitation waiting in the demo data',
    path: '/',
    act: (page) => tapNamed(page, /^Answer, /),
  },
  {
    name: 'home-cancelled',
    board: '3g',
    needs: 'cancelledToday',
    missing: 'no game cancelled today in the demo data',
    path: '/',
  },
  { name: 'onboarding', path: '/onboarding' },
  // Explore (J2; handoff 1d): the list, a filter, the two filter sheets and a search with no results.
  // 1d is Explore for one child: the first child in "Looking for" (remembered on the device).
  {
    name: 'discover',
    board: '1d',
    path: '/discover',
    act: (page) => tapRadioIn(page, 'Looking for', 0),
    pages: 2,
  },
  {
    name: 'discover-filtered',
    path: '/discover',
    act: (page) => tapIn(page, 'Activity type', 'Camps'),
  },
  { name: 'discover-filters-sheet', path: '/discover', act: (page) => tap(page, 'Filters') },
  { name: 'discover-no-results', path: '/discover', act: searchNothing },
  // Activity details (J2; handoff 3d): a term program, a camp and a rental.
  {
    name: 'offering',
    board: '3d',
    needs: 'offering',
    path: (ids) => `/registration/offering/${ids.offering}`,
    pages: 3,
  },
  {
    name: 'offering-camp',
    needs: 'camp',
    path: (ids) => `/registration/offering/${ids.camp}`,
    pages: 3,
  },
  {
    name: 'offering-rental',
    needs: 'rental',
    path: (ids) => `/registration/offering/${ids.rental}`,
  },
  // Register (J3; handoff 1e Who, 2a Options, 1f Review & pay, 1g Done): one camp taken through
  // its steps for the first child who can join. Review saves the spot (a cart held on the
  // server); the cart is captured with its saved spot and then releases it, so the next set
  // starts from nothing.
  { name: 'register-who', board: '1e', needs: 'camp', path: (ids) => registerPath(ids) },
  {
    name: 'register-options',
    board: '2a',
    needs: 'camp',
    path: (ids) => registerPath(ids),
    act: (page) => registerTo(page, 'options'),
  },
  {
    name: 'register-review',
    board: '1f',
    needs: 'camp',
    path: (ids) => registerPath(ids),
    act: reviewAndRemember,
    pages: 2,
  },
  // The same Review & pay, opened again from its cart (the route a notice or the cart leads to).
  {
    name: 'register-review-sign',
    needs: 'basket',
    missing: 'Review saved no spot',
    path: (ids) => `/registration/review/${ids.basket}`,
    act: async (page) => {
      await page.getByTestId('register-review').waitFor({ timeout: 30_000 });
      await settle(page);
      await tapNamed(page, /^Sign /);
    },
  },
  {
    name: 'register-review-support',
    needs: 'basket',
    missing: 'Review saved no spot',
    path: (ids) => `/registration/review/${ids.basket}`,
    act: async (page) => {
      await page.getByTestId('register-review').waitFor({ timeout: 30_000 });
      await settle(page);
      await tapIfThere(page, 'Details for support');
    },
  },
  {
    name: 'cart-spots-saved',
    needs: 'basket',
    missing: 'Review saved no spot',
    path: (ids) => `/registration/basket/${ids.basket}`,
    act: releaseAfter,
  },
  {
    name: 'last-place',
    board: '4e',
    needs: 'lastPlaceTaken',
    missing:
      'needs another family to take the last place during payment: not reachable in one browser',
    path: (ids) => registerPath(ids),
  },
  {
    name: 'register-done',
    board: '1g',
    needs: 'checkout',
    path: (ids) => `/registration/outcome/${ids.checkout}`,
    pages: 2,
  },
  // A waitlist place offered to the family (handoff 2e), and the list it comes from.
  {
    name: 'waitlist-offer',
    board: '2e',
    needs: 'waitlistOffer',
    missing: 'no waitlist place on offer in the demo data',
    path: (ids) => `/registration/waitlist/${ids.waitlistOffer}`,
  },
  { name: 'waitlists', path: '/registration/waitlists' },
  // Calendar (J4; handoff 1h): the week, one person, and the old family calendar route (now a redirect).
  { name: 'schedule', board: '1h', path: '/schedule', pages: 3 },
  {
    name: 'schedule-one-person',
    path: '/schedule',
    act: async (page, ids) => {
      await tapRadioIn(page, 'Show activities for', 1);
      ids.afterCapture = () => tapRadioIn(page, 'Show activities for', 0);
    },
  },
  { name: 'family-calendar', path: '/family-calendar' },
  // Teams (J5; handoff 1i Game day, 4d Message the coach, the team thread).
  { name: 'teams', path: '/teams' },
  { name: 'team', needs: 'team', path: (ids) => `/team/${ids.team}`, pages: 2 },
  {
    name: 'game-day',
    board: '1i',
    needs: 'fixture',
    missing: 'no game ahead in the demo data',
    path: (ids) => `/fixtures/${ids.fixture}`,
    pages: 3,
  },
  {
    name: 'message-coach',
    board: '4d',
    needs: 'fixture',
    missing: 'no game ahead in the demo data',
    path: (ids) => `/messages/coach?fixtureId=${ids.fixture}`,
  },
  {
    name: 'team-thread',
    needs: 'team',
    path: (ids) => `/messages/team?teamEntryId=${ids.fixtureTeam ?? ids.team}`,
  },
  {
    name: 'message-thread',
    needs: 'thread',
    missing: 'no notice about a conversation in the demo data',
    path: (ids) => `/messages/thread/${ids.thread}`,
  },
  // You and the family (J6; handoff 2f, 3e, 5c, 3h, 4c).
  { name: 'account', board: '2f', path: '/account', pages: 3 },
  {
    name: 'child-profile',
    board: '3e',
    needs: 'child',
    path: (ids) => `/people/${ids.child}`,
    pages: 3,
  },
  {
    name: 'care-notes',
    board: '5c',
    needs: 'child',
    path: (ids) => `/people/${ids.child}/care-notes`,
    pages: 2,
  },
  { name: 'add-child', board: '3h', path: '/people/new' },
  { name: 'notification-settings', board: '4c', path: '/notifications', pages: 2 },
  // Money (handoff 4a, 2b from Payments, 3b, 4b; PA-16, PA-17). The Pay sheet shows the saved
  // card in a development build and the pay-at-desk notice in a release build.
  { name: 'payments', board: '4a', path: '/payments', pages: 2 },
  {
    name: 'payment-due',
    needs: 'obligation',
    path: (ids) => `/payments/${ids.obligation}`,
    pages: 2,
  },
  {
    name: 'pay-sheet-payments',
    path: '/payments',
    act: (page) => tapIfThere(page, 'Pay now'),
  },
  {
    name: 'pay-sheet-plan',
    path: '/payments',
    act: async (page) => {
      await tapIfThere(page, 'Pay now');
      try {
        await page
          .getByRole('radiogroup', { name: 'How to pay' })
          .getByRole('radio')
          .nth(1)
          .click({ timeout: 5_000 });
      } catch {
        // A release build offers no plan: the sheet as it is.
      }
      await settle(page);
    },
  },
  {
    name: 'pay-declined',
    board: '3b',
    devPaymentsOnly: true,
    path: '/',
    act: payDeclined,
  },
  { name: 'manage-plan', path: '/payments', act: (page) => tapIfThere(page, 'Manage plan') },
  { name: 'tax-summary', path: '/payments', act: (page) => tapIfThere(page, 'Tax summary') },
  { name: 'saved-cards', path: '/payments/methods' },
  {
    name: 'receipt',
    board: '4b',
    needs: 'payment',
    path: (ids) => `/payments/receipt/${ids.payment}`,
    pages: 2,
  },
  { name: 'credits', path: '/credits' },
  { name: 'forms', path: '/forms' },
  { name: 'family', path: '/family' },
  { name: 'enrollments', path: '/enrollments' },
  {
    name: 'enrollments-child',
    path: '/enrollments',
    act: (page) => tapRadioIn(page, 'Show registrations for', 1),
  },
  { name: 'preferences', path: '/preferences' },
  { name: 'support', path: '/support' },
  // Pass and inbox (J7; handoff 1j, 2d).
  { name: 'pass', path: '/pass' },
  { name: 'pass-issued', path: '/pass', act: (page) => tapIfThere(page, 'Get my pass') },
  {
    name: 'pass-switch',
    board: '1j',
    needs: 'child',
    path: (ids) => `/pass?person=${ids.child}`,
    act: (page) => tapIfThere(page, 'Get my pass'),
  },
  { name: 'inbox', board: '2d', path: '/inbox', pages: 2 },
  {
    name: 'inbox-changes',
    path: '/inbox',
    act: (page) => tapTabNamed(page, /^Changes/),
  },
  {
    name: 'child-edit',
    needs: 'child',
    path: (ids) => `/people/${ids.child}`,
    act: async (page) => {
      await page
        .getByRole('button', { name: /^Edit .+ details$/ })
        .first()
        .click({ timeout: 15_000 });
      await settle(page);
    },
  },
  // Empty states the demo data reaches.
  { name: 'empty-invitations', path: '/invitations' },
  { name: 'empty-bookings', path: '/bookings' },
  { name: 'empty-memberships', path: '/memberships' },
  { name: 'empty-class-packs', path: '/session-packages' },
  { name: 'empty-team-shares', path: '/team/contributions' },
  { name: 'empty-feedback', path: '/youth-feedback' },
];

/** The name a route's captures carry: "1b-home" for a handoff screen, else the route's name. */
const shotName = (route) => (route.board ? `${route.board}-${route.name}` : route.name);

/** Whether `token` (from `--only` or `--offline-routes`) names the route: name, board id or both. */
const routeIs = (route, token) =>
  token === route.name || token === route.board || token === shotName(route);

/** Taps the button named `name` (the first one). */
async function tap(page, name) {
  await page.getByRole('button', { name, exact: true }).first().click({ timeout: 15_000 });
  await settle(page);
}

/** Taps the first button whose name matches `pattern`. */
async function tapNamed(page, pattern) {
  await page.getByRole('button', { name: pattern }).first().click({ timeout: 15_000 });
  await settle(page);
}

/** Chooses the first tab whose name matches `pattern` (a segmented control of views). */
async function tapTabNamed(page, pattern) {
  await page.getByRole('tab', { name: pattern }).first().click({ timeout: 15_000 });
  await settle(page);
}

/** Taps the button named `name` when the screen has one (a capability may be off). */
async function tapIfThere(page, name) {
  try {
    await page.getByRole('button', { name, exact: true }).first().click({ timeout: 8_000 });
  } catch {
    // Captured as it is.
  }
  await settle(page);
}

/** Taps a button inside the toolbar (chip row) named `group`: by name, or by position. */
async function tapIn(page, group, which) {
  const buttons = page.getByRole('toolbar', { name: group }).getByRole('button');
  const button =
    typeof which === 'number' ? buttons.nth(which) : buttons.filter({ hasText: which }).first();
  await button.click({ timeout: 15_000 });
  await settle(page);
}

/** Chooses the radio at `index` in the radio group named `group`. */
async function tapRadioIn(page, group, index) {
  await page
    .getByRole('radiogroup', { name: group })
    .getByRole('radio')
    .nth(index)
    .click({ timeout: 15_000 });
  await settle(page);
}

async function searchNothing(page) {
  // The search field is the `search` role itself on the web (SearchField).
  const field = page.getByRole('search', { name: 'Search activities' }).first();
  await field.fill('zzqx');
  await field.press('Enter');
  await settle(page);
}

/**
 * 5b: a made-up phone number in "Phone or email", then "Send me a code" (the development
 * stand-in sends nothing; no code is entered, so nobody is signed in by this step).
 */
async function askForCode(page) {
  await page.getByRole('textbox', { name: 'Phone or email' }).fill('702 555 0142');
  await tap(page, 'Send me a code');
}

/**
 * 3a: answers "Going" for the first game Home's hero offers an answer for (the family's next
 * activity may be a class, so each person's Home is tried), and captures the toast with Undo.
 * Afterwards the answer is taken back with Undo and Home shows everyone again.
 */
async function answerGoing(page, ids) {
  const people = page.getByRole('radiogroup', { name: 'Show activities for' }).getByRole('radio');
  const going = page.getByRole('radio', { name: 'Going', exact: true }).first();
  const count = await people.count();
  let found = (await going.count()) > 0;
  for (let index = 1; index < count && !found; index += 1) {
    await people.nth(index).click({ timeout: 15_000 });
    await settle(page);
    found = (await going.count()) > 0;
  }
  if (found) {
    await going.click({ timeout: 15_000 });
    // The toast is captured while it shows: no wait for the network to go quiet here.
    await page.waitForTimeout(700);
    await hideDemoOverlay(page);
  }
  ids.afterCapture = async () => {
    try {
      await page.getByRole('button', { name: 'Undo', exact: true }).click({ timeout: 3_000 });
    } catch {
      // The toast has gone: the answer stays, as a tap by a person would.
    }
    await settle(page);
    if (count > 0) await tapRadioIn(page, 'Show activities for', 0);
  };
}

/**
 * 3b: the Pay sheet after the development payment method that is declined (`--dev-payments`
 * only; a release build has no payment method to decline).
 */
async function payDeclined(page, ids) {
  await tapNamed(page, /^Pay \$/);
  ids.expectRefusal = true;
  try {
    await page
      .getByRole('radio', { name: /declined/i })
      .first()
      .click({ timeout: 8_000 });
    await page
      .getByRole('button', { name: /^Pay \$/ })
      .last()
      .click({ timeout: 8_000 });
    await page.waitForTimeout(2_500);
  } catch {
    // Captured as it is: this build offers no declined method.
  }
  await settle(page);
}

/** Register starts at Who for the camp with the most weeks to choose from. */
const registerPath = (ids) => `/registration/start/${ids.camp}`;

/**
 * Register: ticks the first person who can join on Who, then "Continue" (Options, when the
 * activity has something to choose), and for `review` the price bar's "Review" (Review & pay:
 * the spot is saved and priced on the server).
 */
async function registerTo(page, step) {
  await page.getByRole('checkbox', { disabled: false }).first().click({ timeout: 15_000 });
  await page.getByTestId('who-continue').click({ timeout: 15_000 });
  await settle(page);
  if (step === 'options') return;
  const review = page.getByRole('button', { name: 'Review', exact: true });
  if ((await review.count()) > 0) await review.first().click({ timeout: 15_000 });
  await page.getByTestId('register-review').waitFor({ timeout: 30_000 });
  await settle(page);
}

/** 1f: Review & pay, and the id of the cart it saved the spot in (for the cart step). */
async function reviewAndRemember(page, ids) {
  await registerTo(page, 'review');
  const held = await readHeldBasket(page);
  ids.basket = held?.id ?? null;
  ids.basketStatus = held?.status ?? null;
}

/** The customer's cart in progress, as the API lists it now. */
async function readHeldBasket(page) {
  const baskets = await page.evaluate(async (apiBase) => {
    const session = JSON.parse(globalThis.sessionStorage.getItem('sportspark.session') ?? 'null');
    const response = await globalThis.fetch(`${apiBase}/me/baskets?limit=20`, {
      headers: { Authorization: `Bearer ${session?.token ?? ''}` },
    });
    return response.ok ? response.json() : null;
  }, api);
  return itemsOf(baskets).find(inProgress) ?? null;
}

/** After the held cart is captured, its spots are released so the next set starts a fresh cart. */
function releaseAfter(page, ids) {
  ids.afterCapture = async () => {
    try {
      await tap(page, 'Release my saved spots');
    } catch {
      // Captured as it is; the end of the set releases what is still held.
    }
    ids.basket = null;
    ids.basketStatus = null;
  };
}

/** The items of an API answer that is a page (`{ items }`) or a list. */
const itemsOf = (body) =>
  Array.isArray(body) ? body : Array.isArray(body?.items) ? body.items : [];

/** First item id of an API answer, preferring items `prefer` accepts. */
function firstId(body, pick = (item) => item?.id, prefer = () => true) {
  const ids = itemsOf(body).filter((item) => typeof pick(item) === 'string');
  return pick(ids.find(prefer) ?? ids[0]) ?? null;
}

/** A basket the customer can still act on (src/features/registration/in-progress.ts). */
const inProgress = (b) =>
  (b.status === 'open' && b.lines?.length > 0) ||
  b.status === 'held' ||
  b.status === 'checking_out';

/**
 * Reads, as the signed-in parent, the ids the dynamic routes need: published offerings by kind (a
 * term program, the camp with the most weeks, a rental), the first team entry, the next game and
 * its team, a game cancelled today, a child of the household, a waitlist place on offer, a team
 * invitation waiting, a notice about a conversation, a cart in progress, an open amount due, a
 * completed registration and a payment. The page asks the API itself, with the session the app
 * stored (src/session/secure-session-store.web.ts).
 */
async function readIds(page) {
  const answers = await page.evaluate(async (apiBase) => {
    const session = JSON.parse(globalThis.sessionStorage.getItem('sportspark.session') ?? 'null');
    const read = async (path) => {
      const response = await globalThis.fetch(`${apiBase}${path}`, {
        headers: { Authorization: `Bearer ${session?.token ?? ''}` },
      });
      return response.ok ? response.json() : null;
    };
    const me = await read('/me');
    const personId = me?.person?.id ?? '';
    const from = new Date(Date.now() - 24 * 3_600_000).toISOString();
    const to = new Date(Date.now() + 60 * 24 * 3_600_000).toISOString();
    return {
      me,
      now: Date.now(),
      offerings: await read('/offerings?limit=50'),
      teamEntries: await read('/me/team-entries'),
      fixtures: await read(`/me/fixtures?from=${from}&to=${to}`),
      baskets: await read('/me/baskets?limit=20'),
      obligations: await read(`/obligations?debtorPersonId=${personId}`),
      checkouts: await read('/me/registration-checkouts?limit=20'),
      payments: await read('/me/payments?status=succeeded&limit=5'),
      // The first person the account acts for (ids are in creation order).
      child:
        (me?.authorities ?? [])
          .map((a) => a.subjectPersonId)
          .filter((id) => id && id !== personId)
          .sort()[0] ?? null,
      waitlist: await read('/me/waitlist-entries'),
      invitations: await read('/me/team-invitations?status=pending&limit=50'),
      inbox: await read('/me/inbox?limit=50'),
    };
  }, api);
  const open = (o) => o.publicationState === 'registration_open';
  const ofKind = (kind) => firstId(answers.offerings, undefined, (o) => open(o) && o.kind === kind);
  // Register is driven for the camp with the most weeks (camps of one program are its weeks).
  const camps = itemsOf(answers.offerings).filter((o) => open(o) && o.kind === 'camp');
  const weeksOf = (camp) => camps.filter((o) => o.programId === camp.programId).length;
  const camp = [...camps].sort((a, b) => weeksOf(b) - weeksOf(a))[0] ?? null;
  const basket = itemsOf(answers.baskets).find(inProgress) ?? null;
  const fixtures = itemsOf(answers.fixtures)
    .filter((f) => typeof f.scheduledStart === 'string')
    .sort((a, b) => a.scheduledStart.localeCompare(b.scheduledStart));
  const ahead = fixtures.find(
    (f) => f.status === 'scheduled' && new Date(f.scheduledStart).getTime() > answers.now,
  );
  // The team entry of the household in that game (the team thread's), when the read says which.
  const entries = itemsOf(answers.teamEntries).map((e) => e?.teamEntry?.id);
  const fixtureTeam = ahead
    ? ([ahead.home?.teamEntryId, ahead.away?.teamEntryId].find((id) => entries.includes(id)) ??
      null)
    : null;
  const day = (instant) => new Date(instant).toDateString();
  const cancelled = fixtures.find(
    (f) => f.status === 'canceled' && day(f.scheduledStart) === day(answers.now),
  );
  const thread = itemsOf(answers.inbox).find(
    (n) => n.kind === 'thread_message' && n.subject?.type === 'message_thread',
  );
  return {
    offering: ofKind('term'),
    camp: camp?.id ?? null,
    rental: ofKind('rental'),
    team: firstId(answers.teamEntries, (e) => e?.teamEntry?.id),
    fixture: ahead?.id ?? null,
    fixtureTeam,
    cancelledToday: cancelled?.id ?? null,
    child: answers.child ?? answers.me?.authorities?.[0]?.subjectPersonId ?? null,
    waitlistOffer: itemsOf(answers.waitlist).find((e) => e.status === 'offered')?.id ?? null,
    invitation: firstId(answers.invitations),
    thread: thread?.subject?.id ?? null,
    basket: basket?.id ?? null,
    basketStatus: basket?.status ?? null,
    obligation: firstId(answers.obligations, undefined, (o) => o.totals?.remainingMinor > 0),
    checkout: firstId(answers.checkouts, undefined, (c) => c.status === 'completed'),
    payment: firstId(answers.payments),
    child: answers.child,
  };
}

/** Waits until the screen has no loading indicator (or gives up after a while) and fonts are in. */
async function settle(page) {
  try {
    await page.waitForLoadState('networkidle', { timeout: 8_000 });
  } catch {
    // Polling reads can keep the network busy; the progress check below still applies.
  }
  try {
    await page.waitForFunction(
      () => globalThis.document.querySelectorAll('[role="progressbar"]').length === 0,
      undefined,
      { timeout: 10_000 },
    );
  } catch {
    // Captured as it is: a screen still loading is what the person would see.
  }
  await page.evaluate(() => globalThis.document.fonts.ready);
  await hideDemoOverlay(page);
  await page.waitForTimeout(600);
}

/** At most this many screens of one route with `pages`. */
const MAX_PAGES = 40;
/** Each page after the first repeats this much of the one before, so nothing falls between. */
const PAGE_OVERLAP = 48;

/**
 * Captures a long screen as consecutive screenshots: finds the screen's main scroll view (the
 * scrollable element that scrolls furthest), then scrolls it one viewport at a time. Returns the
 * files written (`<stem>.png`, `<stem>-02.png`, ...).
 */
async function capturePages(page, dir, stem, max = MAX_PAGES) {
  const count = await page.evaluate(
    ({ overlap, max }) => {
      const scrollers = [...globalThis.document.querySelectorAll('*')].filter((el) => {
        const overflow = globalThis.getComputedStyle(el).overflowY;
        return (overflow === 'auto' || overflow === 'scroll') && el.scrollHeight > el.clientHeight;
      });
      const main = scrollers.sort(
        (a, b) => b.scrollHeight - b.clientHeight - (a.scrollHeight - a.clientHeight),
      )[0];
      if (!main) return 1;
      main.setAttribute('data-screenshot-scroller', '');
      const step = Math.max(1, main.clientHeight - overlap);
      return Math.min(max, Math.ceil((main.scrollHeight - main.clientHeight) / step) + 1);
    },
    { overlap: PAGE_OVERLAP, max },
  );
  const files = [];
  for (let index = 0; index < count; index += 1) {
    if (index > 0) {
      await page.evaluate(
        ({ index: i, overlap }) => {
          const main = globalThis.document.querySelector('[data-screenshot-scroller]');
          if (main) main.scrollTop = i * Math.max(1, main.clientHeight - overlap);
        },
        { index, overlap: PAGE_OVERLAP },
      );
      // Lists render what scrolled into view, and images decode, after the scroll.
      await page.waitForTimeout(400);
    }
    const file = index === 0 ? `${stem}.png` : `${stem}-${String(index + 1).padStart(2, '0')}.png`;
    await page.screenshot({ path: path.join(dir, file) });
    files.push(file);
  }
  return files;
}

/**
 * The demo banner and tour card (src/demo/DemoOverlay.tsx) sit over every screen in demo mode;
 * they are not part of the app customers get, so they are hidden from the screenshots.
 */
async function hideDemoOverlay(page) {
  await page.evaluate(() => {
    const bar = globalThis.document.querySelector('[aria-label="Demo mode"]');
    if (bar?.parentElement) bar.parentElement.style.display = 'none';
  });
}

async function signIn(page) {
  await page.goto(`${base}/sign-in`, { waitUntil: 'load', timeout: 300_000 });
  const button = page.getByRole('button', { name: 'Sign in as the parent' });
  await button.waitFor({ timeout: 120_000 });
  await button.click();
  await page.waitForFunction(
    () => globalThis.sessionStorage.getItem('sportspark.session') !== null,
    undefined,
    { timeout: 60_000 },
  );
}

/**
 * The development payment method pickers are switched off in the served bundle (see the header);
 * the patched bundle is kept for the run. `patched` says whether both modules were found.
 */
const DEV_PICKER = 'const DevPaymentMethodPicker = __DEV__ ?';
/**
 * The other development-only payment exports of `src/features/money/dev` (the Pay sheet's method
 * list and its captions, and the stand-in for the provider's card fields): null in a release
 * build, so the Pay sheet, Manage plan and Saved cards show what a release build shows.
 */
const DEV_MONEY = ['DEV_PAYMENT_METHODS', 'DEV_PAYMENT_CAPTIONS', 'DEV_CARD_SETUPS'];
let bundleCache = null;
const paymentPatch = { patched: null };
async function servePatchedBundle(route) {
  if (!bundleCache) {
    // The first request of a cold development server builds the bundle: allow it the time.
    const response = await route.fetch({ timeout: 300_000 });
    const text = await response.text();
    const count = text.split(DEV_PICKER).length - 1;
    let body = text.replaceAll(DEV_PICKER, 'const DevPaymentMethodPicker = false ?');
    let found = count === 2;
    for (const name of DEV_MONEY) {
      const marker = `const ${name} = __DEV__ ?`;
      found = found && body.split(marker).length - 1 === 1;
      body = body.replaceAll(marker, `const ${name} = false ?`);
    }
    paymentPatch.patched = found;
    bundleCache = { headers: response.headers(), body };
  }
  await route.fulfill({ status: 200, headers: bundleCache.headers, body: bundleCache.body });
}

async function captureSet(browser, theme, viewport, withOfflinePass) {
  const dir = path.join(outDir, theme, viewport.name);
  mkdirSync(dir, { recursive: true });
  const context = await browser.newContext({
    viewport: { width: viewport.width, height: viewport.height },
    deviceScaleFactor: 2,
    reducedMotion: 'reduce',
    isMobile: true,
    hasTouch: true,
    // The phone is on the facility's clock, as a family at the park is: "today" is the same day
    // on the device and at the facility.
    timezoneId: timezone,
  });
  if (!devPayments) await context.route(/\/entry\.bundle\?/, servePatchedBundle);
  // The web theme store reads localStorage (src/ui/secure-theme-store.web.ts).
  await context.addInitScript((name) => {
    globalThis.localStorage.setItem('sportspark.theme', name);
  }, theme);
  const page = await context.newPage();
  await page.emulateMedia({ reducedMotion: 'reduce' });
  const errors = [];
  page.on('pageerror', (error) => errors.push(`${page.url()}: ${error.message}`));
  // A refused command (not a read) is reported with the API's error code.
  page.on('response', async (response) => {
    const method = response.request().method();
    if (!response.url().startsWith(api) || method === 'GET' || method === 'OPTIONS') return;
    if (response.status() < 400) return;
    const body = await response.json().catch(() => null);
    // A step that shows a refusal on purpose (a declined card) says so before it acts.
    if (ids.expectRefusal) return;
    errors.push(
      `${method} ${response.url().replace(api, '')} answered ${response.status()} ${body?.code ?? ''} ${body?.message ?? ''}`.trim(),
    );
  });
  let ids = {};
  const shots = [];
  const wanted = (route) => only.length === 0 || only.some((token) => routeIs(route, token));
  const wantedOffline = only.length === 0 || only.includes('offline') || only.includes('3f');

  /** Visits one route, runs its `act`, captures it; a route that cannot be reached is skipped. */
  const capture = async (route, file) => {
    const name = shotName(route);
    if (route.devPaymentsOnly && !devPayments) {
      shots.push({
        name,
        skipped: 'shown with --dev-payments only (a release build has no card to decline)',
      });
      return;
    }
    if (route.needs && !ids[route.needs]) {
      shots.push({ name, skipped: route.missing ?? `no ${route.needs} in the demo data` });
      return;
    }
    const target = typeof route.path === 'function' ? route.path(ids) : route.path;
    try {
      await page.goto(`${base}${target}`, { waitUntil: 'load', timeout: 120_000 });
      await settle(page);
      if (route.act) await route.act(page, ids);
    } catch (error) {
      errors.push(`${name}: ${error.message.split('\n')[0]}`);
    }
    const shown = page.url().replace(base, '');
    if (route.pages) {
      const stem = file.replace(/\.png$/, '');
      const max = route.pages === true ? MAX_PAGES : route.pages;
      const files = await capturePages(page, dir, stem, max);
      files.forEach((pageFile, index) =>
        shots.push({
          name: index === 0 ? name : `${name} ${index + 1}`,
          route: route.name,
          file: pageFile,
          path: shown,
        }),
      );
    } else {
      await page.screenshot({ path: path.join(dir, file) });
      shots.push({ name, route: route.name, file, path: shown });
    }
    if (ids.afterCapture) {
      const after = ids.afterCapture;
      ids.afterCapture = null;
      try {
        await after();
      } catch (error) {
        errors.push(`${name} (putting back): ${error.message.split('\n')[0]}`);
      }
    }
    ids.expectRefusal = false;
  };
  const fileOf = (route, index) => `${String(index).padStart(2, '0')}-${shotName(route)}.png`;

  let n = 0;
  for (const route of ROUTES.filter((r) => r.signedOut)) {
    n += 1;
    if (wanted(route)) await capture(route, fileOf(route, n));
  }
  let signedIn = true;
  try {
    await signIn(page);
    ids = await readIds(page);
  } catch (error) {
    signedIn = false;
    errors.push(`Sign-in failed: ${error.message.split('\n')[0]}`);
    await page.screenshot({ path: path.join(dir, '00-sign-in-failed.png') });
    shots.push({ name: 'sign-in-failed', file: '00-sign-in-failed.png' });
  }
  for (const route of signedIn ? ROUTES.filter((r) => !r.signedOut) : []) {
    n += 1;
    if (wanted(route)) await capture(route, fileOf(route, n));
  }
  // A cart left with saved spots (Review without the cart step, or a failed step) is released, so
  // the next set and the next run start from nothing.
  if (signedIn) {
    try {
      const held = await readHeldBasket(page);
      if (held?.status === 'held') {
        await page.goto(`${base}/registration/basket/${held.id}`, { waitUntil: 'load' });
        await settle(page);
        await tap(page, 'Release my saved spots');
      }
    } catch (error) {
      errors.push(`releasing the saved spots: ${error.message.split('\n')[0]}`);
    }
  }
  if (signedIn && wantedOffline) {
    // Offline (handoff 3f; SCR-C-40): Home with the connection dropped after it loaded.
    await page.goto(`${base}/`, { waitUntil: 'load', timeout: 120_000 });
    await settle(page);
    await context.setOffline(true);
    await page.waitForTimeout(1_500);
    await page.screenshot({ path: path.join(dir, '99-3f-home-offline.png') });
    shots.push({
      name: '3f-home-offline',
      route: 'offline-home',
      file: '99-3f-home-offline.png',
      path: '/ (offline)',
    });
    await context.setOffline(false);
  }
  if (signedIn && withOfflinePass && wantedOffline) {
    // The offline pass: each screen loaded, then the connection dropped.
    let k = 0;
    for (const token of offlineRoutes) {
      const route = ROUTES.find((r) => routeIs(r, token) && !r.act && !r.signedOut);
      if (!route || (route.needs && !ids[route.needs])) continue;
      const name = route.name;
      k += 1;
      const target = typeof route.path === 'function' ? route.path(ids) : route.path;
      const file = `O${String(k).padStart(2, '0')}-offline-${name}.png`;
      try {
        await page.goto(`${base}${target}`, { waitUntil: 'load', timeout: 120_000 });
        await settle(page);
        await context.setOffline(true);
        await page.waitForTimeout(1_500);
        await page.screenshot({ path: path.join(dir, file) });
        shots.push({
          name: `offline-${name}`,
          route: `offline-${name}`,
          file,
          path: `${target} (offline)`,
        });
      } catch (error) {
        errors.push(`offline ${name}: ${error.message.split('\n')[0]}`);
      } finally {
        await context.setOffline(false);
      }
    }
  }
  await context.close();
  return { theme, viewport: viewport.name, shots, errors, signedIn };
}

const escape = (s) =>
  String(s).replace(
    /[&<>"]/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c],
  );

const paymentNote = () =>
  devPayments
    ? 'Payment views show the development payment method pickers (--dev-payments).'
    : paymentPatch.patched === false
      ? 'Payment views: the development pickers could not be switched off (bundle markers not found), so they show the development pickers.'
      : 'Payment views show the release-build wording: the development payment method pickers were switched off in the served bundle.';

const SHEET_STYLE = `
body{font-family:system-ui,sans-serif;margin:24px;background:#f4f4f1;color:#111}
h1{font-size:22px}h2{font-size:17px;margin-top:32px}
.grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(200px,1fr));gap:16px}
figure{margin:0}img{width:100%;border:1px solid #ccc;border-radius:12px;background:#fff}
figcaption{font-size:13px;margin-top:4px}code{font-size:11px;color:#555;word-break:break-all}
.skipped div{border:1px dashed #aaa;border-radius:12px;padding:24px 8px;font-size:13px;color:#555}
.errors{color:#a00;font-size:13px}`;

function contactSheet(sets) {
  const sections = sets
    .map((set) => {
      const cells = set.shots
        .map((shot) =>
          shot.file
            ? `<figure><a href="${set.theme}/${set.viewport}/${shot.file}"><img loading="lazy" src="${set.theme}/${set.viewport}/${shot.file}" alt="${escape(shot.name)}"></a><figcaption>${escape(shot.name)}${shot.path ? ` <code>${escape(shot.path)}</code>` : ''}</figcaption></figure>`
            : `<figure class="skipped"><div>Skipped: ${escape(shot.skipped)}</div><figcaption>${escape(shot.name)}</figcaption></figure>`,
        )
        .join('\n');
      const errors =
        set.errors.length > 0
          ? `<ul class="errors">${set.errors.map((e) => `<li>${escape(e)}</li>`).join('')}</ul>`
          : '';
      return `<section><h2>${escape(set.theme)} · ${escape(set.viewport)}</h2>${errors}<div class="grid">${cells}</div></section>`;
    })
    .join('\n');
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Customer app screenshots: ${escape(label)}</title>
<style>${SHEET_STYLE}</style></head><body>
<h1>Customer app screenshots: ${escape(label)}</h1>
<p>Browser preview build (development only) against the demo API, reduced motion, scale 2; the demo banner and tour card are hidden. ${escape(paymentNote())} A browser render is not native acceptance.</p>
${sections}
</body></html>
`;
}

/** Rows of the before/after sheet in one `.sheet` block each, so each renders to its own PNG. */
const ROWS_PER_SHEET = 8;
const THUMB = 180;

/**
 * The before/after sheet: a previous run (`--before`, copied next to it as `before/`) beside this
 * one. For each size, every route in both runs gets one row: classic before, classic after, Legends
 * before, Legends after (first screen of each). Then the routes only this run has, classic beside
 * Legends. Returns the HTML.
 */
function beforeAfterSheet(sets) {
  // "06-1b-home.png" and an earlier run's "06-home.png" are the same route.
  const boards = new Map(ROUTES.filter((r) => r.board).map((r) => [shotName(r), r.name]));
  boards.set('3f-home-offline', 'offline-home');
  const stemName = (file) => {
    const stem = file.replace(/^(\d\d|O\d\d)-/, '').replace(/\.png$/, '');
    return boards.get(stem) ?? stem;
  };
  const beforeFiles = (theme, size) => {
    const dir = path.join(outDir, 'before', theme, size);
    if (!existsSync(dir)) return new Map();
    return new Map(
      readdirSync(dir)
        .filter((f) => f.endsWith('.png'))
        .map((f) => [stemName(f), `before/${theme}/${size}/${f}`]),
    );
  };
  const afterFirst = (theme, size) => {
    const set = sets.find((s) => s.theme === theme && s.viewport === size);
    const map = new Map();
    for (const shot of set?.shots ?? []) {
      if (shot.file && shot.route && !map.has(shot.route)) {
        map.set(shot.route, `${theme}/${size}/${shot.file}`);
      }
    }
    return map;
  };
  const img = (src, caption) =>
    src
      ? `<figure><img src="${src}" width="${THUMB}"><figcaption>${escape(caption)}</figcaption></figure>`
      : `<figure class="none"><div>not captured</div><figcaption>${escape(caption)}</figcaption></figure>`;
  const chunk = (rows) => {
    const out = [];
    for (let i = 0; i < rows.length; i += ROWS_PER_SHEET)
      out.push(rows.slice(i, i + ROWS_PER_SHEET));
    return out;
  };
  const blocks = [];
  const sizes = [...new Set(sets.map((s) => s.viewport))];
  const themesRun = [...new Set(sets.map((s) => s.theme))];
  for (const size of sizes) {
    const after = Object.fromEntries(themesRun.map((t) => [t, afterFirst(t, size)]));
    const before = Object.fromEntries(themesRun.map((t) => [t, beforeFiles(t, size)]));
    const names = [...new Set(themesRun.flatMap((t) => [...after[t].keys()]))];
    const paired = names.filter((name) => themesRun.some((t) => before[t].has(name)));
    const afterOnly = names.filter((name) => !paired.includes(name));
    const pairedRows = paired.map(
      (name) =>
        `<div class="row"><div class="name">${escape(name)}</div>${themesRun
          .map(
            (t) => img(before[t].get(name), `${t} before`) + img(after[t].get(name), `${t} after`),
          )
          .join('')}</div>`,
    );
    chunk(pairedRows).forEach((rows, i, all) =>
      blocks.push(
        `<section class="sheet"><h2>Before and after · ${escape(size)} · ${i + 1} of ${all.length}</h2>${rows.join('')}</section>`,
      ),
    );
    const triples = [];
    for (let i = 0; i < afterOnly.length; i += 2) triples.push(afterOnly.slice(i, i + 2));
    const onlyRows = triples.map(
      (group) =>
        `<div class="row">${group
          .map(
            (name) =>
              `<div class="name">${escape(name)}</div>${themesRun.map((t) => img(after[t].get(name), t)).join('')}`,
          )
          .join('')}</div>`,
    );
    chunk(onlyRows).forEach((rows, i, all) =>
      blocks.push(
        `<section class="sheet"><h2>New in this run · ${escape(size)} · ${i + 1} of ${all.length}</h2>${rows.join('')}</section>`,
      ),
    );
  }
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Customer app: before and after</title>
<style>
body{font-family:system-ui,sans-serif;margin:0;background:#f4f4f1;color:#111}
header{padding:24px 24px 0}h1{font-size:22px;margin:0 0 8px}header p{font-size:13px;max-width:900px}
.sheet{padding:16px 24px 24px;width:max-content;background:#f4f4f1}
h2{font-size:17px;margin:8px 0 12px}
.row{display:flex;gap:10px;align-items:flex-start;margin-bottom:14px}
.name{width:120px;font-size:13px;font-weight:600;padding-top:4px;word-break:break-word}
figure{margin:0;width:${THUMB}px}img{display:block;width:${THUMB}px;border:1px solid #bbb;border-radius:10px;background:#fff}
figcaption{font-size:11px;color:#444;margin-top:2px}
.none div{width:${THUMB - 2}px;height:${Math.round(THUMB * 1.6)}px;border:1px dashed #aaa;border-radius:10px;display:flex;align-items:center;justify-content:center;font-size:12px;color:#777}
</style></head><body>
<header><h1>Customer app: before and after (${escape(label)})</h1>
<p>Before: the run copied from <code>${escape(beforeDir)}</code>. After: this run. First screen of each route, browser preview build against the demo API, reduced motion; the demo banner and tour card are hidden. ${escape(paymentNote())} A browser render is not native acceptance.</p></header>
${blocks.join('\n')}
</body></html>
`;
}

/** Renders each `.sheet` block of the before/after page to its own PNG at scale 1. */
async function renderSheets(browser, htmlFile) {
  const context = await browser.newContext({
    viewport: { width: 1400, height: 1000 },
    deviceScaleFactor: 1,
  });
  const page = await context.newPage();
  await page.goto(`file://${htmlFile}`, { waitUntil: 'load' });
  await page.evaluate(() =>
    Promise.all(
      [...globalThis.document.images].map((i) =>
        i.complete ? null : i.decode().catch(() => null),
      ),
    ),
  );
  const sheets = page.locator('.sheet');
  const count = await sheets.count();
  const files = [];
  for (let i = 0; i < count; i += 1) {
    const file = path.join(outDir, `before-after-${String(i + 1).padStart(2, '0')}.png`);
    await sheets.nth(i).screenshot({ path: file });
    files.push(file);
  }
  await context.close();
  return files;
}

rmSync(outDir, { recursive: true, force: true });
mkdirSync(outDir, { recursive: true });
const browser = await chromium.launch();
const sets = [];
let sheetFiles = [];
try {
  for (const theme of themes) {
    for (const [index, viewport] of viewports.entries()) {
      console.log(`Capturing ${theme} at ${viewport.name}...`);
      sets.push(
        await captureSet(browser, theme, viewport, index === 0 && offlineRoutes.length > 0),
      );
    }
  }
  writeFileSync(path.join(outDir, 'index.html'), contactSheet(sets));
  if (beforeDir) {
    for (const theme of themes) {
      for (const viewport of viewports) {
        const from = path.join(path.resolve(beforeDir), theme, viewport.name);
        if (existsSync(from))
          cpSync(from, path.join(outDir, 'before', theme, viewport.name), { recursive: true });
      }
    }
    const htmlFile = path.join(outDir, 'before-after.html');
    writeFileSync(htmlFile, beforeAfterSheet(sets));
    sheetFiles = await renderSheets(browser, htmlFile);
  }
} finally {
  await browser.close();
}
const captured = sets.reduce((sum, set) => sum + set.shots.filter((s) => s.file).length, 0);
const errors = sets.flatMap((set) => set.errors.map((e) => `${set.theme} ${set.viewport}: ${e}`));
console.log(`${captured} screenshot(s) in ${path.relative(process.cwd(), outDir) || outDir}`);
console.log(`Contact sheet: ${path.join(outDir, 'index.html')}`);
if (beforeDir) {
  console.log(
    `Before/after: ${path.join(outDir, 'before-after.html')} (${sheetFiles.length} PNG sheet(s))`,
  );
}
console.log(paymentNote());
for (const set of sets) {
  for (const shot of set.shots.filter((s) => s.skipped)) {
    console.log(`Skipped ${set.theme} ${set.viewport} ${shot.name}: ${shot.skipped}`);
  }
}
if (errors.length > 0) {
  console.error(`Errors:\n  ${errors.join('\n  ')}`);
  process.exitCode = 1;
}
