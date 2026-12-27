# Open the door: one version, a browser app, a fast desk, a pilot (design)

**Feature:** `open-the-door` · **Date:** 2026-12-27 · **Written against:** `481ec9d7` (pull request 36)

**Verified** means checked on that commit by the command, file or walk named. **Proposed** means a
design in this document that waits for the product owner's review of it. **Pending decision** means
only the owner can answer. Nothing described as a change here is built.

## 1. The problem and the answer

The software is far ahead of its use. The customer app, the money records and the daily operations
work in the demonstration, and no family can reach them: the app is in no store, no server exists,
cards are off, and `main` has not moved since 2026-11-16. The pilot's fallback is that the desk
registers everybody, on one of the least finished screens of the staff site.

So the next work opens the door instead of adding rooms:

| Milestone            | Result                                                                              | Depends on                    |
| -------------------- | ----------------------------------------------------------------------------------- | ----------------------------- |
| M1 One version       | `main` is the product; a change is checked in minutes, not over an hour             | The owner merges PR 36        |
| M2 Browser app       | A parent taps a link, signs up, registers, signs the waiver and pays, with no store | M1; accounts (section 8)      |
| M3 Desk              | Staff register a known child from one screen; the register and reports open ready   | M1 (not M2)                   |
| M4 Pilot             | One adult league and one youth program run on it; tasks are timed                   | M2, M3; the go of `launch.md` |
| M5 Standout features | Chosen from what the pilot shows; not designed here                                 | M4                            |

M2 and M3 can be built side by side: they touch different apps. Each gets its own plan and its own
pull requests. The store apps go on in parallel; the browser app does not replace them.

### What was decided, and by whom

- **Launch before new features**, and **the customer app also ships in a browser**: chosen by the
  product owner on 2026-12-27. The second changes SPK-UX-001, which says that a web build "is not a
  substitute for native acceptance or an additional customer website requirement". The change is
  drafted in M2 as amendment PA-23 with decision record DEC-133.
- Every other choice below is **Proposed**.

### Approaches considered

| Approach                                   | Why not                                                                           |
| ------------------------------------------ | --------------------------------------------------------------------------------- |
| Polish every screen, then launch           | Guesses at what matters; nobody has used the product yet                          |
| Add features (assistant, forecasts) first  | Widens a product that nobody can reach                                            |
| App stores only                            | Business checks take weeks, and a parent must install an app before a first class |
| A separate registration website            | A second copy of registration, prices, waivers and payments to keep right         |
| **The same customer app, also in browser** | Chosen: one code base; it already renders and exports (**Verified**, section 3)   |

## 2. M1: one version

1. **Merge pull request 36** (the owner's action). Then close 19, 20, 29, 30, 31, 32 and 33, whose
   commits it contains. Pull request 2 (an older demo mode) is replaced by the demo that ships
   today: close it after a last look for anything not carried over.
2. **Dependency updates**, one group at a time, each with green checks: the workflow actions (5, 6,
   7, 8, 9); then the grouped minor updates (35); then the major test tools (14, 15, 16, 18) and
   `react-router` (17). The single Expo 58 updates (11, 12, 13) are closed: Expo's packages move
   together, in one planned upgrade after the pilot.
3. **Faster checks.** On the pilot commit the job "Lint, typecheck, test (PGlite)" took 72 minutes,
   of which `pnpm test` was 61; the PostgreSQL job took 36 (**Verified**, job timings of 2026-12-24).
   - Formatting, lint and types become one job; the exports and builds another; the tests are
     split over parallel jobs with vitest's and jest's own `--shard`.
   - Every test still runs, on both databases, for every pull request. No test is removed, skipped
     or moved to a nightly run.
   - One last job, "All checks", passes only when every part passed, so branch protection names one
     check. A check that counts the test files proves that the parts together ran all of them.
   - **Target:** the whole of CI in 20 minutes or less.

**Done when:** `main` holds the pilot release, no superseded pull request is open, and two pull
requests in a row had all their checks within the target.

## 3. M2: the customer app in a browser

### 3.1 What a parent experiences

1. A link (a text from the coach, the facility's website, a QR code at the desk) opens the class in
   the phone's browser. No account is needed to read it: programs, dates, places and price.
2. "Register" asks for an email address and a code, then the child, the waiver and the review: the
   screens of today's app, in the same order.
3. The parent pays by card on the payment provider's page, or reserves and pays at the desk while
   cards are off.
4. The confirmation shows the pass and offers the store app when there is one, never before.

On a phone with the app installed, a message link still opens the app. Without it, the same link now
opens the same place in the browser instead of a page that says to install an app.

### 3.2 What exists already

| Fact                                                                                                         | How it was checked                                           |
| ------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------ |
| The app's screens render in Chromium at phone size: home, discover, offering, options, review, calendar      | Demo with `--web`, screenshot run of 2026-12-27              |
| A production browser export succeeds without a code change, and its page has no inline script                | `expo export --platform web`                                 |
| First download: 1.02 MB of JavaScript compressed; about 0.80 MB when split by page                           | The same export, gzip; second run with `asyncRoutes` for web |
| The browser variants of storage (`*.web.ts`: session, pass, theme, progress, records) are marked as previews | Read in the code; `check-release-bundle.mjs` rejects them    |
| Card entry already uses the provider's own page, which returns through `GET /v1/payment-return`              | `card-payments.controller.ts`, `card-entry.ts`               |
| Published programs can be read without signing in                                                            | `GET /v1/offerings` is public in the API document            |
| The API already knows a `mobile` client on the platform `web`, and can refuse one that is too old            | `packages/contracts/src/commands.ts`; `CLIENT_MIN_VERSIONS`  |

**Not verified:** any browser on a real phone, Safari at all, and a real card page.

### 3.3 Addresses and hosting

- **Families** get the main name, for example `play.<domain>`; **staff** get their own, for example
  `staff.<domain>`. Both run on the one server of `launch.md`, behind the same proxy, and each sends
  `/v1` to the API, so neither needs cross-origin access.
- Two names, because a browser separates sites by name: a fault in one cannot read the other's
  session. `launch.md` step 1 proposes one name today and changes with this.
- The browser app is static files in the release image, served with the staff site's security
  headers. Its content policy names the API and the sign-in service only.
- The phone systems' association files move to the families' name. The app claims `/link` there and
  nothing else; `/v1/open` and `/link` lead to the browser app when the app is not installed. The
  account-deletion page keeps working without an account.
- A deployment setting, `CUSTOMER_WEB=on|off`, off by default. Off serves what is served today.

### 3.4 Sign-in and the session

This is the part that must be new. The preview keeps the whole session where any script on the page
can read it, and loses it with the tab. Three ways were compared:

| Way                                            | For                              | Against                                                        |
| ---------------------------------------------- | -------------------------------- | -------------------------------------------------------------- |
| `sessionStorage`, as the staff site does       | Exists                           | A code by email for every new tab; readable by a script        |
| `localStorage`                                 | Simple; stays signed in          | A long-lived key to a family's records, readable by any script |
| **Renewal key in a cookie no script can read** | Stays signed in; best protection | Three small endpoints to build and review                      |

Chosen, the third (**Proposed**; ADR-010 will record it):

- Sign-in stays the authorization code flow with PKCE, as a full-page visit to the sign-in page and
  back to `/sign-in`. State, verifier and nonce live in `sessionStorage` for that one attempt.
- The short-lived access token is held in memory only. The refresh token goes to the API once and
  comes back as a cookie: `HttpOnly`, `Secure`, `SameSite=Strict`, limited to `/v1/web-session`.
- `POST /v1/web-session` stores it, `POST /v1/web-session/renew` answers a new access token and
  replaces the cookie, `DELETE /v1/web-session` ends the session here and at the sign-in service.
- Only these three read the cookie. Every other request still needs the access token, so a foreign
  site cannot act for a signed-in parent. The three also require the site's own `Origin` and a
  custom header, and are rate-limited.
- The API accepts here only tokens that the sign-in service issued to the browser app, so a staff
  session can never be kept this way. Neither token is logged or stored in the database.
- The sign-in service accepts a refresh token once, so only one tab renews at a time (the browser's
  lock between tabs) and the others receive the result. Signing out reaches every open tab.
- "Keep me signed in on this device" starts unticked: without it the session ends with the browser;
  with it, after 30 days without use. The length is **Pending decision** (DEC-134).

### 3.5 Differences from the phone app

| Part                  | In the browser                                                                                   |
| --------------------- | ------------------------------------------------------------------------------------------------ |
| Notices               | Email and the in-app inbox. No browser push; the settings page says so                           |
| Pass                  | The same symbol, on request from the API and not kept on the device. The desk can search by name |
| Without a connection  | The offline banner and what is already on the screen. Nothing personal is kept for later         |
| Registration progress | Kept for the tab only, ids and choices, no names; cleared at sign-out                            |
| Card payment          | Same tab: to the provider and back, then the existing check of what became of the payment        |
| Sharing               | The browser's share sheet, or "Copy link"; a class is shared by its web address                  |
| Tablets and computers | The phone layout in a readable column, usable by keyboard; no separate desktop design            |

For the way back from a card payment, the API chooses between the app and the browser from a closed
list, by the client that started the payment. No address is taken from the request. Coming back
proves nothing: the page asks `POST /v1/payments/{id}/check`, as the app does.

### 3.6 Speed and quality

- **Budget:** 500 KB of compressed JavaScript for a class opened from a link, checked in CI. Splitting
  by page is not enough (0.80 MB), so the shared part has to shrink too. If measurement shows that
  500 KB cannot be reached without a second set of components, an ADR states the number that can.
- **Budget:** a class opened from a link is readable within 3 seconds on a mid-range phone on 4G,
  measured on the staging address.
- Current and previous major versions of Safari on iPhone, Chrome on Android, Chrome, Edge, Safari
  and Firefox on computers.
- WCAG 2.2 AA for the path from link to confirmation: keyboard, screen reader, 200% text.

### 3.7 When something goes wrong

| Situation                                        | What the parent sees                                                                    |
| ------------------------------------------------ | --------------------------------------------------------------------------------------- |
| The place is taken while signing up              | The waiting list for that class, with nothing charged                                   |
| The browser is closed on the card page           | On return, "We are checking your payment"; the place is held as today; no second charge |
| The session has ended                            | Sign-in, then back to the same step                                                     |
| Cookies are blocked                              | Sign-in works until the page is closed or reloaded, and the page says so                |
| An old page is open after a release              | "A new version is ready": one button reloads and keeps the registration                 |
| The class is not public, or the link is mistyped | "This class is not available", with the open classes; never whether a record exists     |

### 3.8 Proof

- The end-to-end path in Chromium, WebKit and Firefox in CI, against the assembled API with the fake
  payment provider: link, sign-up, child, waiver, reserve; and paid, declined, unknown and abandoned
  cards.
- Tests that no token can be read by a script, that a foreign origin cannot renew or end a session,
  that two tabs renew once, and that a signed-out browser holds nothing personal.
- The release check fails when preview storage, demo code or development payment methods are in the
  bundle, as for the phone apps today.
- By hand on a real iPhone and a real Android phone before the pilot; the results go into the
  evidence ledger. A security review of section 3.4 before release.

**Done when:** somebody who has never seen the product registers a child on their own phone from a
link, on the staging address, without help.

## 4. M3: the desk

### 4.1 Registration on one screen

Today, for a family that exists, the way to the first class in the basket has eleven actions: type a name, press Search,
choose the adult, start the basket; type the child's name, press Search, choose the child; choose a
"registration intent", a program and an offering; add (**Verified**: walked in the demo on
2026-12-27 up to the form that adds a class; the counts of the last steps are read from the form).
The screen already knows the household and does not list its children.

The new screen has three parts, visible together on the desk's computer and in order on a tablet:

1. **Family.** One search field, ready for typing or a scanned pass. Choosing the family shows its
   members as buttons, with age and what is missing. "New family" and "New child" open in place.
2. **Classes.** Tapping a child lists what is open to that child now: name, day and time, places
   left, price. What does not fit stays findable under "Other classes", with the reason. Staff never
   see "intent": one possible kind is taken silently, several are asked in plain words ("A season
   place or a trial?").
3. **Basket and payment.** Children, classes, options, credit and total, then cash, check or the
   card terminal, or "Reserve, pay later". Holding the place and pricing happen by themselves.

What stays as it is: the same commands, eligibility, price, capacity and permissions as the customer
app (SPK-REG-009); everything or nothing in one basket; the staff member recorded apart from the
payer; the unknown payment outcome that never invites a second payment; and **staff cannot sign a
waiver for a parent**. New: a missing waiver shows a QR code that opens the browser app at the
signature, so the parent signs on their own phone at the desk, and the screen notices.
The code appears once M2 is live (`CUSTOMER_WEB=on`); until then the screen says what is missing and
how to sign, as today, so M3 does not wait for M2.

One new read is needed, because today the answer costs one request per class: the offerings open at
a facility with places, price and each given child's eligibility, in pages
(`GET /v1/desk/registration-options`, owned by enrollment, for holders of
`enrollment.manage_basket`). Household members come from the existing reads. No table changes.

### 4.2 The register and the reports

- **Register.** With a session open at the facility, "Point of sale" opens the sale: products, basket,
  payment. Without one it asks for the opening float. Managing registers and products moves behind it.
- **Reports.** Every report opens with its result for the last full week and the chosen facility. The
  definitions stay, folded under "How this is counted". Changing a date runs it again.

**Done when:** in the demo, a known child is in the basket after four actions (type the name, choose
the family, tap the child, tap the class); every refusal the old screen could show is reachable in a
test on the new one; and two people who work the desk have used it. A time target is set only after
the baseline on DaySmart is measured (§6.4).

## 5. M4: the pilot

- **What:** one adult league and one youth program (§6.5, Package F), by the order in
  `docs/runbooks/launch.md`, with its go or no-go. That runbook is not repeated here; M2 adds the
  two addresses, `CUSTOMER_WEB` and the browser client at the sign-in service to it.
- **Before opening:** a rehearsal day on staging with a front desk worker, a coach, the league
  manager and a few families on their own phones.
- **Measured, on DaySmart and then here**, by the plan in `competitive-proof-plan.md`: a returning
  family registers; the desk registers a family; a captain completes a roster; the desk closes the
  day. Completion, errors, time and help needed. No result is claimed without both measurements.
- **Weekly:** the problems people met, sorted by how often and how bad; the top ones are fixed first.
- **Stop:** a wrong charge, a child's record shown to the wrong person, or a lost registration pauses
  new sign-ups until it is understood.

## 6. M5: what comes after

Not designed here. Candidates, to be ranked with pilot evidence: offers for empty field time,
re-registration in one tap when a season ends, waiting-list offers that need no staff, and a working
assistant (only a stand-in provider exists today, **Verified**: `modules/automation/providers`).

## 7. Out of scope until the pilot has run

Redesigning further staff screens, a second facility, browser push, a separate desktop design for
families, search-engine pages per class, wallet passes, text messages, moving data from DaySmart, and
the Expo 58 upgrade. A fault found on the way is fixed; a new idea goes to the list for M5.

## 8. What only the owner can provide

In the order in which it blocks. The full list is `docs/package-a/operator-questionnaire.md`.

| Needed                                                                                                 | Blocks                    | Record                             |
| ------------------------------------------------------------------------------------------------------ | ------------------------- | ---------------------------------- |
| Merge pull request 36                                                                                  | Everything                | none                               |
| The business name on the accounts and a second person; the web domain                                  | Staging, so the end of M2 | DEC-069, DEC-021                   |
| The sign-in service and the sending email address                                                      | Any real sign-up          | DEC-018, DEC-020                   |
| The approved waiver, privacy notice and terms                                                          | Opening to families       | DEC-095, DEC-012, DEC-059, DEC-060 |
| Which league and which program; fields, hours, prices, rules                                           | The pilot's content       | DEC-046, DEC-001, DEC-002, DEC-007 |
| Whether cards are taken from the first day, and the merchant account. Without: reserve and pay at desk | Card payment only         | DEC-019                            |
| The store accounts                                                                                     | The store apps only       | DEC-061, DEC-069                   |

M1, M3 and the building of M2 need none of these accounts.

## 9. Risks

| Risk                                                          | What is done about it                                                                 |
| ------------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| Children's records become reachable from any browser          | Section 3.4, no personal data kept on the device, a security review as a release gate |
| The app behaves differently in Safari, which nobody has tried | WebKit in CI from the first change of M2; real iPhones before the pilot               |
| The download stays heavy                                      | A budget that fails the check, measured from the first change                         |
| Card payment meets its real provider for the first time       | The provider's test mode on staging; the pilot can open with payment at the desk      |
| The new desk screen loses a rule of the old one               | The old screen's tests are the list; the old one stays reachable until staff agree    |
| A long pull request again                                     | One milestone part per pull request, merged to `main` when green                      |
