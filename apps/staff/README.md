# @sportspark/staff

Staff dashboard and the coach and referee workspace: React, Vite and React Router (spec §2.3, §2.4,
§4.1, SPK-UX-005 to SPK-UX-007). Every staff and workspace screen of the inventory
(`docs/package-a/screen-and-journey-inventory.md` sections 5 and 6) is built or shows its pending
state; see "Screen coverage" below.

Status legend (§6.7): **Verified** = implemented and asserted by a test here. **Proposed** =
engineering proposal awaiting operator approval. **Pending decision** = needs an operator answer;
owners are in `docs/package-a/decision-register.md`. Staff acceptance on the actual workstation,
tablet and scanner configurations (§6.3) has not happened; jsdom tests are not staff acceptance.

## Run against a local API

```bash
pnpm install
# API in development mode (local identity provider, PGlite kept in PGLITE_DATA_DIR). NODE_ENV has
# no default: the API refuses to start without it.
export NODE_ENV=development AUTH_LOCAL_SECRET=$(openssl rand -hex 32) PGLITE_DATA_DIR=.pglite
pnpm --filter @sportspark/api seed:dev   # synthetic accounts to sign in with (root README "Local sign-in")
pnpm --filter @sportspark/api dev        # API on :3000
pnpm --filter @sportspark/staff dev      # http://localhost:5173
```

- The development server proxies `/v1` to `SPORTSPARK_API_ORIGIN` (default `http://localhost:3000`),
  so the browser talks to one origin and the API needs no CORS configuration. `VITE_API_BASE_URL`
  points the build at another API base URL.
- A build that names an identity provider (`VITE_AUTH_ISSUER`, `VITE_AUTH_CLIENT_ID`; optional
  `VITE_AUTH_AUDIENCE`, `VITE_AUTH_SCOPE`, `VITE_AUTH_BEARER`, `VITE_ORGANIZATION_SLUG`) offers
  **managed sign-in**: the OpenID Connect authorization code flow with PKCE
  (`src/session/managed-sign-in.ts`, `/sign-in/callback`). The provider must have
  `<site origin>/sign-in/callback` registered and allow this origin on its token endpoint. Which
  provider it is remains **Pending decision** DEC-018. Without these variables a release build says
  plainly that staff sign-in is not available yet.
- Signing in gives no staff access by itself. An administrator invites a colleague by email in
  Accounts, roles and permissions (SCR-S-46). The invitation link opens `/accept-invitation`, where
  the colleague signs in, gives their name and date of birth (or a claim code when the desk already
  has their record) and accepts; a verified person without a staff role lands on the same page when
  they simply sign in. It works only in a build that names the organization
  (`VITE_ORGANIZATION_SLUG`), because a first sign-in registers a login account there. The link
  keeps its code in the address fragment, which is never sent to a server and is removed at once.
- The links behind the customer app live on this site unless another host is chosen
  (`docs/runbooks/app-release.md`): `VITE_LINK_HOST` makes invitation links here
  `https://<host>/link` (unset: links that only an installed app opens), and `pnpm build` writes that
  page, the page about deleting an account (`/delete-account/`, which the stores ask for) and the two
  association files into `dist/` (`scripts/build-link-site.mjs`; the `SPORTSPARK_*` settings of the
  app). The web server must answer `/link`, `/delete-account/` and `/.well-known/*` from these files,
  not with the dashboard's page.
- A release build tells the park's own API when a page fails (`POST /v1/client-reports`,
  `src/providers/crash-report.ts`): what failed, where and in which version, with ids, addresses and
  numbers taken out and nobody named. The API counts and logs it and stores nothing.
- Development builds offer **Development sign-in** (`POST /v1/dev/tokens` with an existing local
  account id; the route exists only when the API runs with `AUTH_MODE=local` outside production).
  Use a staff `accountId` that `pnpm --filter @sportspark/api seed:dev` prints (`dev-admin`,
  `dev-desk`, `dev-league`, `dev-coach`, `dev-official`); keep the same `AUTH_LOCAL_SECRET` and
  `PGLITE_DATA_DIR` (or `DATABASE_URL`) for the seed and the API.
- A checkout whose payment succeeds at once is finalized in the request. Every other follow-up
  (notices, expiries, exceptions raised by periodic jobs, cross-module reactions, the finalization
  of a payment whose outcome arrives later) runs only in the API's worker process, so with the
  commands above none of them runs. Never start the worker, a second seed run or another API on the
  same `PGLITE_DATA_DIR` while the API runs: PGlite takes no lock and committed data is lost. To
  exercise follow-ups, run the API and `pnpm --filter @sportspark/api start:worker` against one
  PostgreSQL database (`DATABASE_URL`; root README "Follow-ups need the worker").
- `VITE_STALE_DATA_THRESHOLD_MINUTES` sets when shown data is called stale; pending DEC-032/DEC-033,
  unset by default.
- `VITE_OFFLINE_ROSTER_MAX_AGE_MINUTES` sets the maximum roster age for queuing offline arrival and
  attendance observations; pending DEC-033, unset by default (see `src/features/operations/README.md`).
- `VITE_OFFLINE_PAGE=false` builds without the page kept for a Wi-Fi drop: `/sw.js` is then not
  registered, and a browser that kept a page before forgets it on its next visit. Unset, a
  production build keeps the page (`src/providers/offline-page.ts`, `public/sw.js`). Development and
  demo builds never do. The web server must answer `/sw.js` with the file itself and without a long
  cache time.

## Commands

| Command                                       | What it checks                                                                                                                                                                                                                                                                       |
| --------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `pnpm --filter @sportspark/staff test`        | vitest, jsdom, Testing Library (also a project of the root `pnpm test`)                                                                                                                                                                                                              |
| `pnpm --filter @sportspark/staff typecheck`   | TypeScript strict (also run by the root `pnpm typecheck`)                                                                                                                                                                                                                            |
| `pnpm --filter @sportspark/staff lint`        | Root ESLint config, including React hooks rules                                                                                                                                                                                                                                      |
| `pnpm --filter @sportspark/staff build`       | Typecheck, `vite build`, then `scripts/check-release-bundle.mjs` (no development sign-in; CI)                                                                                                                                                                                        |
| `pnpm --filter @sportspark/staff e2e`         | Playwright smoke in Chromium against `dev:all` with the seed (after `pnpm build`; CI job "Staff dashboard in a browser"): sign-in, Today, one command with its Idempotency-Key, the not-found screen. A browser smoke, not §6.3 acceptance on the actual workstations                |
| `pnpm --filter @sportspark/staff e2e:sign-in` | The whole sign-in with the real service and PostgreSQL from their public images, the production build and the API (after `pnpm build`): parent, administrator, second step, refusals. Needs Docker: without it the run says so, and fails where `CI` is set; not part of `pnpm test` |

## What is here and how it is verified

| Item                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | Status                                                                                                                                                                                        | Evidence                                                                                                                                                                                                                                                       |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The fourteen SPK-UX-005 areas in specification order, then "My assignments"; Today is the operating home (`/` redirects there); keyboard navigation, skip link, `aria-current`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | **Verified** in jsdom                                                                                                                                                                         | `src/__tests__/shell.test.tsx`                                                                                                                                                                                                                                 |
| "Visibility depends on permissions": the navigation lists the areas `GET /v1/me/permissions` marks visible for this principal (`src/layout/AreaNav.tsx`, K-05; the area mapping is the API's, **Proposed**), with its own loading, error ("Load areas again"), offline and "none available" states. `src/navigation/screen-reads.ts` names the read each menu screen opens with: a menu, tab row, quick search or area landing offers a screen only to a role that holds that read, so no role is sent to a page that answers "not available"; a page opened by address still says so. The exception queues (league results, finance) are offered to the role each is named after and to the oversight roles, as the API reads them (`readsQueue` in `src/api/permissions.ts`); an owner configured differently in the API is not reflected here. Inside a screen, a figure, list or button the role may not use is absent, and its request is not sent.                                                                                                                                                                                                                                     | **Verified** in jsdom, and per role against the generated permission matrix                                                                                                                   | `src/__tests__/shell.test.tsx`, `src/navigation/__tests__/screen-reads.test.ts`                                                                                                                                                                                |
| Facility switcher limited to the API's facility scope (`GET /v1/facilities` `inStaffScope`, within `GET /v1/me` `principal.facilityIds` when not empty; names and zones from that one cached directory read, never from the Today feed, §4.5); the choice filters Today.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | **Verified** in jsdom                                                                                                                                                                         | `src/__tests__/shell.test.tsx`                                                                                                                                                                                                                                 |
| SCR-S-01 Today shell: each issue's title, severity as text, affected record, owner queue, age, deadline, next actions; sources the viewer may not read listed as not available.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | **Verified** in jsdom                                                                                                                                                                         | `src/screens/today/__tests__/TodayScreen.test.tsx`                                                                                                                                                                                                             |
| SCR-W-01 My assignments, phone-width layout (one column below 768 px); "Accept" only where the API lists it, with `expectedRevision` and an idempotency key; STALE_REVISION offers Reload; offline "Accept" and "Try again" are disabled and nothing is queued (commands are never paused and replayed, `MUTATION_DEFAULTS`); "Try again" after an unknown outcome resends the accept that was sent, with the same key.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | **Verified** in jsdom (behaviour); the phone layout is CSS and needs real devices (SPK-UX-007, §6.3)                                                                                          | `src/screens/workspace/__tests__/WorkspaceScreen.test.tsx`                                                                                                                                                                                                     |
| State primitives (same variants and wording as the customer app) and `StatusBadge` (glyph and text).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | **Verified** in jsdom                                                                                                                                                                         | `src/ui/__tests__/primitives.test.tsx`                                                                                                                                                                                                                         |
| `usePermissions()` (`src/api/permissions.ts`): one cached `GET /v1/me/permissions` per session, re-read on window focus and after any CAPABILITY_DISABLED answer (`onCapabilityDisabled` in `AppProviders`); `actionPermission`, `isPermitted`, `isAreaVisible`, `visibleAreas`, `isCapabilityEnabled`, each `undefined` until the read answers.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | **Verified** in jsdom                                                                                                                                                                         | `src/api/__tests__/permissions.test.tsx`                                                                                                                                                                                                                       |
| `CapabilityGate` (`src/ui/CapabilityGate.tsx`) and `StateView variant="turned-off"`: children only while the switch is on; off, "<Subject> turned off" saying who decides and that an administrator turns it on in Capability switches, DEC-016 and the capability's own decision kept on the element (`data-decisions`), not in the words; `whenOff="notice"` keeps existing records under the notice; loading, error with code and "Try again", offline and "not available" for the read. A command answering ACCESS_DENIED `CAPABILITY_DISABLED` renders the same state through `StateView variant="error"`, everywhere.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | **Verified** in jsdom                                                                                                                                                                         | `src/ui/__tests__/CapabilityGate.test.tsx`                                                                                                                                                                                                                     |
| `useApiPages` (`src/api/useApiPages.ts`) and `LoadMore` (`src/ui/LoadMore.tsx`): keyset paging with the API's `nextCursor`; a failed "Load more" keeps the loaded items and shows its code; disabled offline; nothing silently cut off.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | **Verified** in jsdom                                                                                                                                                                         | `src/api/__tests__/useApiPages.test.tsx`                                                                                                                                                                                                                       |
| Package G staff screens SCR-S-51 to SCR-S-57 (`src/screens/package-g/<slug>/`) in the areas the inventory assigns (Schedule: rentals, parties; Finance: memberships, session packages, point of sale, accounting export batches; Administration: access hardware), each behind its `CapabilityGate` (`whenOff="notice"`: existing records stay readable and never-gated commands such as cancellations, reversals, retirements and closing stay offered), listed in the area's navigation. Rentals, parties, memberships and session packages: `src/screens/package-g/participation/README.md`; point of sale, access hardware and accounting export: `src/features/pos-access-accounting/README.md`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | **Verified** in jsdom; whether each is used is **Pending decision** DEC-016 and its own record (every switch starts off)                                                                      | `src/screens/package-g/*/__tests__`                                                                                                                                                                                                                            |
| Keyboard alternative to drag (SPK-UX-009): `ReorderableList` with Move buttons, Alt+Arrow keys and announcements. No screen uses drag yet.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | **Verified** in jsdom                                                                                                                                                                         | same                                                                                                                                                                                                                                                           |
| Offline banner with the age of what is shown and the actions unavailable offline (SCR-W-10, §4.15).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | **Verified** in jsdom; the offline queue is in `src/features/operations/README.md`                                                                                                            | `src/__tests__/shell.test.tsx`                                                                                                                                                                                                                                 |
| Command outcomes, the same on every screen (`src/ui/CommandOutcome.tsx`, §4.9, SPK-PAY-007, SPK-UX-008): an answer that may have taken effect (`mayHaveTakenEffect` from `@sportspark/api-client`: a timeout, a connection lost after sending, IDEMPOTENCY_IN_PROGRESS, a 5xx, a 2xx whose answer could not be read) is "Outcome not known yet" with a same-key "Try again" and the API's message when it sent one, never "Nothing changed" or "Something went wrong"; a guard's refusal before the key was claimed (restore recovery, SPK-AT-028; assistant off, SPK-AUTO-005) shows the API's message with "Nothing was changed" and locks no form; IDEMPOTENCY_OUTCOME_UNAVAILABLE is "This may already have been done" with Reload, and the hooks keep its key; IDEMPOTENCY_SECRET_WITHHELD (report exports, invitations) shows the record as created without its secret and holds back a second one; a legacy-authority refusal (K-11) says to make the change in the system of record. Money forms stay locked while the outcome is unknown, and "Start a new request" reads the record again before it unlocks (only after every shown read was fetched afresh; not offered offline). | **Verified** in jsdom                                                                                                                                                                         | `src/ui/__tests__/CommandOutcome.test.tsx`, `src/screens/finance/__tests__/RefundsScreen.test.tsx`, `src/api/__tests__/commands.test.tsx`, `src/screens/reports/__tests__/ExportsScreen.test.tsx`, `src/screens/people/__tests__/RelationshipsScreen.test.tsx` |
| Session in `sessionStorage` behind `SessionStore`; AUTHENTICATION_REQUIRED ends it; "Update required" replaces the dashboard.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | **Verified** in jsdom. How a production staff session is held depends on DEC-018 (**Pending decision**)                                                                                       | same                                                                                                                                                                                                                                                           |
| Development sign-in only in development builds.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | **Verified** (jsdom, and the build check)                                                                                                                                                     | `scripts/check-release-bundle.mjs`                                                                                                                                                                                                                             |
| Managed staff sign-in (`src/screens/sign-in/ManagedSignInPanel.tsx`, `SignInCallbackScreen.tsx`, on the shared page `SignInFrame.tsx`; §4.13, §4.14): leaves for the identity provider, exchanges the answer once, finds or registers the login account, opens the dashboard only for an account with a staff role, checks that the answer belongs to the sign-in this browser started, always asks the provider to verify the person again, removes the code from the address bar, renews the token before it expires and ends the provider session on sign-out.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            | **Verified** (jsdom); which provider **Pending decision** DEC-018 (Technical lead/account owners); the API asks privileged staff for a second step; which roles: **Pending decision** DEC-091 | `ManagedSignIn.test.tsx`, `managed-sign-in.test.ts`                                                                                                                                                                                                            |
| Sign-in on this site's own page (`VITE_SIGN_IN_PAGE=own`; `src/account/`, `DirectSignInPanel.tsx`, `SecondStepScreen.tsx`, `src/session/direct-sign-in.ts`; §4.13, §4.14): sign in, make an account, confirm the address with a typed code, set a new password; for staff the second step with an authenticator app; for the customer app the page `/sign-in/provider`, loaded without the rest of the site, which approves our own app only and keeps no session. The one file that knows the provider is `gotrue-account-service.ts`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | **Verified** (jsdom, and with the real service: `e2e/sign-in/run.mjs`); which provider **Pending decision** DEC-018                                                                           | `gotrue-account-service.test.ts`, `AccountPage.test.tsx`, `DirectSignIn.test.tsx`, `direct-sign-in.test.ts`, `release-settings.test.ts`                                                                                                                        |
| First staff sign-in (`src/screens/sign-in/AcceptInvitationScreen.tsx`, SPK-IAM-004, §4.14): invitation link, sign-in, own details or claim code, acceptance, dashboard; an invitation for another address, a used or an expired one says what to do.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | **Verified** (jsdom; against the assembled API with a stand-in provider)                                                                                                                      | `AcceptInvitation.test.tsx`, API `src/__tests__/journeys/facility-access.spec.ts`                                                                                                                                                                              |
| People at the desk (SCR-S-20, SCR-S-21, SPK-IAM-001 to SPK-IAM-004): search by name, email address or phone number; `/people/new` adds an adult with children after showing possible matches; a record can be corrected, given a phone number or email address, confirmed in person, and handed over with a claim code (shown once, as text and QR code, and emailed on request). The booking and registration forms open the same form without losing what was entered.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | **Verified** (jsdom)                                                                                                                                                                          | `NewPerson.test.tsx`, `PersonDesk.test.tsx`, `PersonRecordScreen.test.tsx`                                                                                                                                                                                     |
| Staff inbox (`src/layout/StaffInbox.tsx`, SPK-COMMS-004, SPK-UX-003): the bell in the header shows the unread count and the notices of `GET /v1/me/inbox`, each opening the record it is about when the role may read it.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | **Verified** (jsdom)                                                                                                                                                                          | `src/layout/__tests__/staff-inbox.test.tsx`                                                                                                                                                                                                                    |
| Hosting and the production origin (CORS or a same-origin proxy).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | **Pending decision** DEC-021                                                                                                                                                                  |                                                                                                                                                                                                                                                                |
| Schedule (SCR-S-03 to SCR-S-07) and Facilities (SCR-S-41, SCR-S-42) screens; SCR-S-51 and SCR-S-52 are nested in the Schedule area; details in `src/screens/schedule/README.md`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | **Verified** in jsdom                                                                                                                                                                         | `src/screens/*/__tests__`                                                                                                                                                                                                                                      |

## Visual system, Legends mode and quick navigation (SPK-UX-005, SPK-UX-008 to SPK-UX-010)

Status words follow §6.7: **Verified** means implemented and covered by the evidence named;
**Proposed** means built here as a design proposal that the product owner has not accepted in a
recorded decision; **Not verified** names what this environment could not check.

- **Two themes from one set of tokens** (`src/ui/styles.css`). Classic (default): a calm warm
  white, white cards with a soft shadow, pitch green as the one accent. Legends
  (`[data-theme='legends']`): neutral black, soft white text, gold only where something is active
  or primary; status tones are lightened for dark surfaces and warning is orange so it is never
  read as the accent. Every rule takes a token: a colour literal in a feature stylesheet does not
  follow the theme (the few left are documented where they stand: card colours in the score
  sheet, the knob of a switch). Verified: both themes rendered for every area in a browser at
  1440 px and 390 px, and every colour and background pairing of the stylesheets computed in both
  themes. Proposed: the palettes themselves.
- **Type and wording.** Archivo at its normal width, sentence case everywhere (nothing is set in
  capitals), weights from 500 to 700. A status badge shows a lifecycle's state name as plain
  words ("in service", "recovery required"; `plainWords` in `src/ui/StatusBadge.tsx`), leaving
  codes in capitals and file names as written. Internal codes are never shown as text: action
  ids and the permission a role lacks ("Your role does not include permission to manage
  registers"), exception categories, owner queues and audit actions read through `src/ui/codes.ts`;
  who did something reads as a name or a role ("Coach", "Facilities operator and 2 other roles",
  "The system"; `actorWords`, `features/operations/ActorName.tsx`), never the actor label's account
  reference; a record reference reads as its kind ("Enrollment"; `ui/RecordRef.tsx`, the id kept
  on the element for support); a membership is named by its roles; a state name offered in a
  dropdown reads as words like its badge. Inventory screen ids are neither drawn nor in a link's
  name. A staff screen says what to do today, never what the park has not settled (SPK-UX-011): a
  feature that works with what staff entered shows no notice, a control that cannot work is
  absent, and where something is really missing `StateView variant="not-set-up"` names it and what
  staff do instead ("Take cash, or record a check as External with its number."). The open
  questions are listed on one page, `/admin/decisions`, for the system administrator
  (`features/insight-admin/open-decisions.ts`). `src/ui/__tests__/staff-words.test.ts` reads every
  screen source for undecided wording and names the files that may use `not-set-up`; decision and
  requirement codes stay on the element (`data-decisions`) and in the documentation, never in the
  text. A guard
  (`src/ui/__tests__/staff-codes.test.tsx`) reads every screen's visible text; its ratchet
  (`src/ui/staff-copy.baseline.json`) holds only the Capability switches screen, where an
  administrator records the decision that turns a switch on. Times are written month first on a 12-hour clock with the facility zone ("Fri, Dec 18,
  7:00 PM PST", a block "2:00–3:30 PM"; `features/operations/format.ts`,
  `features/schedule-facilities/time.ts`); time inputs keep their 24-hour value. Verified:
  `src/ui/__tests__/primitives.test.tsx`, `src/ui/__tests__/codes.test.tsx`, the format and time
  tests and the screens' own tests.
- **The "Legends mode" switch** (`src/theme/`): in the header, on the sign-in page and in quick
  navigation. `role="switch"` with its state, keyboard operable; the choice is a display
  preference kept in this browser (`providers/preferences`, never sent to the API) and applied
  before first paint by `public/theme-init.js` (a file, because the Content-Security-Policy allows
  scripts from `'self'` only). Verified: `src/theme/__tests__/legends-mode.test.tsx`.
- **Layers** (ADR-001, glass-forward). Three of them:
  - the **backdrop** behind the whole application (`layout/shell.css`): soft fields of colour and
    the faint markings of a pitch (`public/field-lines.svg`), scrolling with the page;
  - **content** that people read at length or type into (lists, tables, forms, long text): flat,
    opaque cards;
  - **glass** (`src/ui/glass/`) for the chrome and for the headline pieces of a screen: the
    sidebar, the header groups, the quick navigation dialog, the sign-in card, the workspace's
    phone tab bar, and through the shared kit the stat tiles (`Kpi`), the hero card (`GlassCard`;
    `tone="night"` is coloured glass that keeps the dark-card tokens in both themes), the page
    toolbar (`Toolbar`, for a toolbar that stands on the page, not one inside a card) and the tab
    strip of every area (`TabTrack`; on a phone it stays on one row, scrolls sideways and brings
    the current tab into view). The dashboard has no sheets or toasts: a command's outcome stays
    where the command was given (SPK-UX-008).

  Rules every glass body follows:
  1. the backdrop bends inside a band along its edge (an SVG displacement filter through
     `backdrop-filter`; only Chromium renders it, every other engine gets the blur, fill and rim
     of the stylesheet with no bend);
  2. a thin rim, brighter towards the top left, with a faint edge line outside it;
  3. there is something behind it to bend (artwork, or content that scrolls under it);
  4. its content is flat, sharp and at full contrast, and never another glass body;
  5. capsules and continuous corners; where content passes under a bar it fades (scroll edge).
     `prefers-reduced-transparency` and `prefers-contrast: more` replace the optics with a solid
     fill; `prefers-reduced-motion` removes the transitions.
     Verified in headless Chromium at both themes: every body carries its filter, lines curve inside
     the bezel with the blur turned down, and every label on glass measures at least 4.5:1 (glyphs
     3:1) against the pixels behind it with the fills at their default, halved and doubled, at the
     scroll positions where the darkest content passes under the header. Coloured glass is the one
     exception to halving: its tint carries its labels, so it may deepen and never thins. Measured
     on Today, Finance, Schedule, Leagues, Arrival, People, the registration queue and the message
     composer.
     Not verified: Safari and Firefox on real devices (the fallback was checked by removing the
     filter in Chromium), and staff acceptance on the facility's workstations (§6.3).

- **Quick navigation** (`src/layout/CommandPalette.tsx`, `src/navigation/destinations.ts`): the
  header's "Jump to", Ctrl+K or Command+K anywhere, or "/" outside a field. It offers every screen
  that opens without first choosing a record, the facility choices, Legends mode, the sidebar and
  sign-out; the screens offered follow `GET /v1/me/permissions` exactly as the sidebar does, and
  the screen opened still renders what the API answers. Recently opened screens are remembered in
  this browser by screen path only (never a record id). Verified:
  `src/layout/__tests__/quick-navigation.test.tsx`, `src/navigation/__tests__/destinations.test.ts`.
- **Shell conveniences.** The sidebar collapses to an icon rail on wide screens (remembered) and
  is a drawer over a scrim below 900 px (Escape, the scrim or a route change closes it); the
  facility chosen in the switcher is remembered across reloads and forgotten on sign-out; a thin
  line at the top of the window while any read is in flight; each page starts at its top; the
  browser tab is titled with the screen shown; loading states draw quiet placeholder lines; error,
  offline and pending states each have their own look as well as their words and glyph; a busy
  button shows a spinner. Verified by the same tests and `src/__tests__/shell.test.tsx`.

## Today, People and families, support cases (SCR-S-01, SCR-S-02, SCR-S-20 to SCR-S-23, SCR-S-49, SCR-S-50)

Routes: `/today`, `/today/exceptions/:exceptionId`, `/people`, `/people/:personId`,
`/people/:personId/relationships`, `/people/invitations`, `/people/access-reviews` (`/new`,
`/:reviewId`), `/people/duplicates`, `/people/duplicates/:candidateId`, `/people/privacy-requests`
(`/:requestId`: deleting an account or copying a person's data, `docs/runbooks/privacy-requests.md`),
`/admin/cases` (`/new`, `/:caseId`, linked from Administration). What each screen does, its states, its status (§6.7) and
what stays open are in `src/features/people/README.md`; tests live in
`src/screens/{today,people,support}/__tests__/`.

## Front desk (redesign phase 5: S 2a, S 3c, S 3d, S 4a, S 4b, S 4c)

**Verified implementation** (tests named after the requirement in each `__tests__/`):

| Screen                    | Route                                                   | What it does                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| ------------------------- | ------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| S 2a Arrival desk         | `/arrival` (`screens/arrival/desk`)                     | Scan a pass (`POST /passes/scan`) or search by name (`GET /people`, then `POST /arrival-lookups`); one ✓ Cleared / ✕ Not cleared answer per person from the arrival checks the scan returns (a missing form is named with the activity it belongs to, "Liability waiver (the Junior Skills form) not signed", so it is not read as the waiver the family accepted); the household line counts the activities running now or starting within the hour; care-note pill re-read on tap (`GET /people/{id}/care-notes`, audited); "Check in Maya and Leo" records the arrival, the check-in and the attendance of the cleared only (a cleared child can be left out: "Not today"; a session starting more than an hour from now is shown "Later today" with its AM or PM and left out until the desk includes it, "Check Maya in early"); Sessions now (running or starting within the hour) and Later today, Still expected (names as the role may read them; a child the coach recorded absent is not still expected)                                                    |
| S 3c Tablet to the parent | overlay on `/arrival`                                   | Full-screen form, rail and staff shortcuts out of reach; finger signature (or the typed name); one digital acceptance per child for a waiver (`POST /waiver-acceptances`) or an acknowledgment for a required form (`POST /acknowledgments`), signer named, staff never sign; "Thanks, Dana. Please hand the tablet back."; the family re-opens so the verdict re-checks                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| S 3d Checked in, offline  | `/arrival`                                              | One big green answer with faces, clears in 3 s (a tap holds it). Offline, each check-in is queued as its facility arrival and attendance observation (§4.15) through the existing queue (`features/operations/offline`, `purpose: 'desk_checkin'`), counted on the rail's Arrival badge (`useQueuedCheckinCount`) and listed under "Waiting to sync"; sent in order on reconnection                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| S 4a Front desk sale      | `/finance/point-of-sale/desk?household=`                | Places the family reserved in the app, with their code, first (paid on their registration); then what they owe: every child's own fees, each adult's, the fee of a team an adult captains and a share of a team fee asked of them (`GET /obligations?payablePersonId=`), each with its due day in the facility's zone; tap to add or remove, amount editable for a part payment; family credit applied to the family's own fees as a line (`POST /credits/{id}/redeem`); fees settled by cash, check or the card terminal with the check or slip number (`POST /cash-tenders`), then a receipt to print; none of this needs the `point_of_sale` switch. With the switch on: products through a register sale, paid by cash or card. Never optimistic: after an unknown answer the cart stays locked and only the same request is sent again; a card is "Paid" only when the API answers the sale paid, a card the processor has not answered reads "Waiting for the card processor" with the sale to follow and no receipt, a declined card "The card was not charged" |
| S 4b Refund request       | `/finance/refund-requests`, `/:caseId`                  | The family's request (a support request) with the amount worked out by the cancellation preview, the add-ons bought with the place listed and what is kept taken from what the share was worked out on (the consequence's `basis`); Refund cancels, refunds through the case and resolves the request; the place goes to the next family by the queue itself (said on the screen) or, when automatic offers are paused, when ticked; Family credit; Change amount and Decline need a note; an order paid at the desk is given back the way it was paid (cash, a check the complex writes, or the card on the terminal), with its number; finance commands only                                                                                                                                                                                                                                                                                                                                                                                                         |
| S 4c Household record     | `/people/households/:id`, `/people/:personId/household` | Balance and credit of the whole household (every member's money summary added up, as the family's app counts what is owed), forms, visits; each child's activities, care flag and who may pick up; the family timeline; Take payment opens S 4a for the family                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |

The one-by-one selection (visitor categories, held check-ins, adults without a session) stays at
`/arrival/select` ("One by one" tab, "Record arrivals one by one" on the desk).

**"Not coming" (Proposed, PA-19 part 3, SPK-ENTRY-009, DEC-123; behind the switch
`expected_absence`).** With the switch on and the action `entry.record_expected_absence`, a
still-expected row offers "Mark not coming": a reason and who told the desk, each from a fixed
list (`POST /expected-absences`), with an Undo toast. Those noted leave "Still expected" and are
listed under "Not coming" with "Coming after all" (`POST /expected-absences/{id}/withdraw`). The
names come with the attendance read (`notComing`). It is not attendance: nothing is charged,
refunded or marked absent. With the switch off, or without the action, "Mark not coming" shows
disabled in the pending tone; "Coming after all" on a note already recorded stays available, since
taking a note back is a correction and is never gated. **Verified**:
`arrival/desk/__tests__/ArrivalDesk.test.tsx` ("Not coming").

**Not offered** (the screens do not show them): the "+10%" bonus on a family credit (no policy
decides one: DEC-009; the credit is issued without it); a staff note on a household. "Over $200
needs a manager" is a constant (`MANAGER_REFUND_THRESHOLD_MINOR`), not an approved policy: no
approved refund or approval policy exists, and the refund command does not enforce a threshold.
Also not offered at the desk: a saved card on file (a customer's saved cards exist
in the API for the customer's own payments only, SPK-PAY-017 **Proposed**; charging one from the
staff side is part of DEC-116).

**Pending decisions and limits:** instalment plans (a customer can choose one when paying in the
parent app, SPK-PAY-018 **Proposed**, DEC-117; staff do not create or move one, and the demo's
"instalment" fees at the desk are plain obligations); auto-offering a freed place (open decision 4: staff tick "the place goes to
the waitlist" and the offer is their command); card tenders in release builds (DEC-019); a sibling
whose waiver is current but ends soon cannot be signed for again (the API renews only a lapsed
acceptance); offline, a new pass cannot be opened (no encrypted roster on the device, DEC-032), a
family opened before the drop can still be checked in.

## Screen coverage (SCR-S-01 to SCR-S-57, SCR-W-01 to SCR-W-10)

State: **Implemented and tested** = built and asserted by vitest and Testing Library in jsdom
against a mocked API client (the fake fetch of `@sportspark/api-client/testing`); **Partial** =
built and tested, with the part a named API gap or pending decision blocks left out or shown as
"not available". This is verified only by automated tests and the production build; staff acceptance on the actual
workstation, tablet and scanner configurations (§6.3) has not happened for any screen. Rows are as
of stage 4 (2026-10-30), from the screen groups' verified coverage. Details per group are in
`src/screens/schedule/README.md`, `src/screens/package-g/participation/README.md` and
`src/features/{competition,registration-finance,operations,insight-admin,people,pos-access-accounting}/README.md`.

| Screen                                                 | State                  | What is missing, and why                                                                                                                                                                                                                                                                                                           |
| ------------------------------------------------------ | ---------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| SCR-S-01 Today workspace                               | Implemented and tested | Lifecycle steps by the API's `verb` (queue owners included); expected arrivals from the reporting module (counts only); the operating-day start is **Pending decision** DEC-001 (the report states it).                                                                                                                            |
| SCR-S-02 Exception detail                              | Implemented and tested | Record types without a single-record read say their state is kept by the owning module (listed in `src/features/people/README.md`). A dead-lettered outbox or provider event offers Replay with a reason to its queue's role or a general manager or system administrator (R3-OPERATIONS-03).                                      |
| SCR-S-03 Schedule calendar and resource view           | Implemented and tested | Sessions are listed apart from the spaces, each saying whether it holds space through its scheduling event (CAT-05, 2026-11-09); actual inventory **Pending decision** DEC-001.                                                                                                                                                    |
| SCR-S-04 Schedule draft editor                         | Partial                | No draft ownership rule or per-record actions (the role view decides); series edits become per-event changes (API gap); **Pending decision** DEC-050.                                                                                                                                                                              |
| SCR-S-05 Publication review                            | Partial                | Notice audience and channels **Pending decision** DEC-012, DEC-062.                                                                                                                                                                                                                                                                |
| SCR-S-06 Closure impact and resolution                 | Partial                | Financial adjustment for affected obligations **Pending decision** POL-041, DEC-009.                                                                                                                                                                                                                                               |
| SCR-S-07 Resource inventory and configurations         | Partial                | Conflict units are derived and read-only; staffing constraints shown, not edited, until **Pending decision** DEC-001, DEC-003 defines them.                                                                                                                                                                                        |
| SCR-S-08 Competition, season and division setup        | Partial                | Season copy has no API command (not in stage 3: shown disabled with the reason); rule values **Pending decision** DEC-002.                                                                                                                                                                                                         |
| SCR-S-09 Fixture generation                            | Implemented and tested | Saved specifications and earlier solver runs listed; hard or weighted preferences chosen explicitly (DEC-049 pending, nothing preselected).                                                                                                                                                                                        |
| SCR-S-10 Fixtures and match readiness                  | Implemented and tested | Readiness from the season summary, read per fixture only past its 100-fixture limit (the summary has no division filter); match sheet from `GET /v1/fixtures/{id}/match-sheet`.                                                                                                                                                    |
| SCR-S-11 Results review and publication                | Partial                | Publication authority **Pending decision** DEC-065 (the API decides); submitted results across fixtures and revision history are listed.                                                                                                                                                                                           |
| SCR-S-12 Disputes and discipline                       | Partial                | Disputes, disciplinary decisions and appeals listed in pages; appeals **Pending decision** DEC-010; discipline values DEC-063.                                                                                                                                                                                                     |
| SCR-S-13 Standings and brackets                        | Partial                | Tournament pools behind `tournaments` (**Pending decision** DEC-016, DEC-078); the division's pools are listed by name and each opens (2026-11-09). A division without a bracket offers "Create bracket" (single elimination from the number of qualifiers, 2026-11-09).                                                           |
| SCR-S-14 Program, offering and session setup           | Implemented and tested | Approved youth age bands, group sizes and staffing **Pending decision** DEC-003; the responsible manager comes from the staff directory.                                                                                                                                                                                           |
| SCR-S-15 Offering publication                          | Implemented and tested | The API's dry run (`GET /offerings/{id}/publication-check`) before publishing; prices and taxes **Pending decision** DEC-007.                                                                                                                                                                                                      |
| SCR-S-16 Team entry review                             | Implemented and tested |                                                                                                                                                                                                                                                                                                                                    |
| SCR-S-17 Roster management                             | Partial                | Overriding an eligibility failure **Pending decision** DEC-066; players found by name through person search; tools follow the workspace's `availableActions`.                                                                                                                                                                      |
| SCR-S-18 Placement board                               | Partial                | Placement model **Pending decision** DEC-031, DEC-051; entrants named through `GET /v1/person-names`.                                                                                                                                                                                                                              |
| SCR-S-19 Youth group placement                         | Partial                | No group membership (DEC-003, not offered); progression recommendations behind `youth_progression` (DEC-016) are listed per child (ENR-19, 2026-11-09); inputs DEC-055.                                                                                                                                                            |
| SCR-S-20 Person search and record                      | Partial                | The search term travels in the API request URL (`GET /v1/people?query`, an API issue); the field-level scope by role is **Pending decision** (DEC-012); lookup latency **Pending decision** DEC-036.                                                                                                                               |
| SCR-S-21 Household, relationships and grants           | Partial                | Guardian verification **Pending decision** DEC-004; ending relationships, ending an invitee's grants and other adults' grants over a child are not built by the API (DEC-004, DEC-089); household members are not listed for staff.                                                                                                |
| SCR-S-22 Disputed access review                        | Partial                | The disputed-access policy is **Pending decision** DEC-004 (POL-023).                                                                                                                                                                                                                                                              |
| SCR-S-23 Duplicate review and merge                    | Partial                | Fuzzy duplicate detection is not built by the API; migration duplicates **Pending decision** DEC-014, DEC-067, DEC-068.                                                                                                                                                                                                            |
| SCR-S-24 Registration queue and approvals              | Partial                | Review deadlines **Pending decision** DEC-028; approval reservation DEC-028, DEC-029; override DEC-066; no named resolver and no oldest-first order in the API.                                                                                                                                                                    |
| SCR-S-25 Assisted registration                         | Partial                | Card payment **Pending decision** DEC-019; installments DEC-073; partial fulfillment DEC-026; cash procedure DEC-009. The checkout is found from the basket; a switched-off Package G intent is shown turned off, never offered (CAPABILITIES-07).                                                                                 |
| SCR-S-26 Waitlist management                           | Partial                | Priority and offer expiry **Pending decision** DEC-006; staff offer the place with `POST /waitlist-entries/{id}/offer`.                                                                                                                                                                                                            |
| SCR-S-27 Cancellation and transfer (staff)             | Partial                | Refund, credit and transfer rules **Pending decision** DEC-009; a membership's suspensions are listed and ended from `GET /v1/enrollments/{id}/membership-suspensions` (GAPS-TRIAGE-02).                                                                                                                                           |
| SCR-S-28 Arrival scanner and selection                 | Implemented and tested | Device approval and server-issued roster **Pending decision** DEC-032, DEC-033; visitor categories DEC-071; lookup recording needs a connection.                                                                                                                                                                                   |
| SCR-S-29 Session attendance and corrections            | Implemented and tested |                                                                                                                                                                                                                                                                                                                                    |
| SCR-S-30 Supervised release                            | Partial                | Shown only while the organization checks who collects a child (`supervised_pickup`, off by default; DEC-075 **Pending decision**). The adult is found by pass or chosen from the list with their photo ID checked; a child is released once. Procedure DEC-005 and outage DEC-034 **Pending decision**.                            |
| SCR-S-31 Offline queue and synchronisation review      | Partial                | Device approval and encrypted roster **Pending decision** DEC-023, DEC-032, DEC-033; every device's batches at the facility are listed for desk readers, with a review filter (ENT-06, 2026-11-09).                                                                                                                                |
| SCR-S-32 Availability and qualifications               | Partial                | Required qualifications **Pending decision** DEC-011.                                                                                                                                                                                                                                                                              |
| SCR-S-33 Assignment management and replacement         | Implemented and tested | One assignment or every upcoming session of an offering at once, each with its own outcome; anyone at a children's session without a current background check is named before and after assigning (`screens/staff/SessionRun.tsx`). Whether that is refused is **Pending decision**.                                               |
| SCR-S-34 Fee and hours approvals                       | Partial                | Rates, payroll boundary and export target **Pending decision** DEC-011, DEC-052, DEC-022.                                                                                                                                                                                                                                          |
| SCR-S-35 Obligations and orders                        | Partial                | Team liability **Pending decision** DEC-008, DEC-073; obligations and orders paged with the payment on its way (read-only by design).                                                                                                                                                                                              |
| SCR-S-36 Payment attempts and unknown outcomes         | Partial                | Classification target **Pending decision** DEC-039; provider DEC-019; provider events have no attempt filter (linked by provider).                                                                                                                                                                                                 |
| SCR-S-37 Refunds and credits                           | Partial                | Refund and credit rules **Pending decision** DEC-009, DEC-058; a payment's earlier refunds and what is still refundable are listed.                                                                                                                                                                                                |
| SCR-S-38 Reconciliation                                | Partial                | Accounting export **Pending decision** DEC-022 (batches are SCR-S-57).                                                                                                                                                                                                                                                             |
| SCR-S-39 Message composer and audience preview         | Partial                | Teams are added by name, one or a whole division's approved teams (the API's audience has no division of its own). Channels per kind **Pending decision** DEC-012, DEC-062.                                                                                                                                                        |
| SCR-S-40 Delivery status                               | Partial                | An unknown external delivery is recorded with evidence (`POST /delivery-attempts/{id}/reconcile`, R4-COMMS-AUTOMATION-07); the escalation age is **Pending decision** DEC-041.                                                                                                                                                     |
| SCR-S-41 Assets and maintenance tasks                  | Partial                | Owners are named from the staff directory looked up by id (ID-10, 2026-11-09), former staff only where `/person-names` allows; due and lead times: **Pending decision** DEC-001.                                                                                                                                                   |
| SCR-S-42 Operating restrictions and release to service | Partial                | No per-record available actions (the role view decides); approval rule **Pending decision** DEC-001.                                                                                                                                                                                                                               |
| SCR-S-43 Operating reports                             | Implemented and tested |                                                                                                                                                                                                                                                                                                                                    |
| SCR-S-44 Utilization, economics, demand and retention  | Implemented and tested | Margin is withheld without agreed cost inputs, as the API answers.                                                                                                                                                                                                                                                                 |
| SCR-S-45 Exports                                       | Implemented and tested | Export lifetime **Pending decision** DEC-060; an earlier export is downloaded again by making a new one (the list returns no token).                                                                                                                                                                                               |
| SCR-S-46 Accounts, roles and permissions               | Implemented and tested | Says which roles need the second step (DEC-091) and never who has it. A facility-scoped administrator (from its own `system_administrator` memberships in `GET /v1/me`) is offered only its facilities, must choose one, and sees Change and End only on memberships within them (R3-SECURITY-01, `AccountsRolesScreen.test.tsx`). |
| SCR-S-47 Integrations and configuration                | Partial                | Provider selection **Pending decision** DEC-013, DEC-018 to DEC-023; settings are read-only (no API command).                                                                                                                                                                                                                      |
| SCR-S-48 Migration imports and reconciliation          | Implemented and tested | Steps offered from the role view (no per-record actions); scope and sign-off roles **Pending decision** DEC-014, DEC-067.                                                                                                                                                                                                          |
| SCR-S-49 Support cases                                 | Partial                | The refund and resend helpers (`POST /v1/cases/{id}/request-refund`, `/resend-notification`) are not built here; service levels for due times **Pending decision** DEC-015.                                                                                                                                                        |
| SCR-S-50 Operational assistant (optional)              | Partial                | Built and tested: ask, review, approve, reject, apply and settle-apply, with the switch on, off and unknown; whether it is used is **Pending decision** DEC-016 (the organization's `assistant` switch starts off); the provider is **Pending decision** DEC-013 (fake adapter only, refused in production).                       |
| SCR-S-51 Rentals                                       | Partial                | Built and tested behind the `rentals` switch, off by default (applicability **Pending decision** DEC-016, DEC-076); deposit before approval and whether approval reserves DEC-029, DEC-030; terms POL-040; no `kind` filter on `GET /v1/bookings`.                                                                                 |
| SCR-S-52 Parties                                       | Partial                | Built and tested behind the `parties` switch, off by default (applicability **Pending decision** DEC-016, DEC-077); as SCR-S-51 (DEC-029, DEC-030, POL-040); a paid party waits for its host.                                                                                                                                      |
| SCR-S-53 Memberships                                   | Partial                | Built and tested behind the `memberships` switch, off by default (applicability **Pending decision** DEC-016, DEC-072); member pricing and terms POL-038, DEC-007; suspensions listed with their revisions (GAPS-TRIAGE-02); term dates and usage shown from the staff membership read (ENR-18, 2026-11-09).                       |
| SCR-S-54 Session packages                              | Partial                | Built and tested behind the `session_packages` switch, off by default (applicability **Pending decision** DEC-016, DEC-074); redemption and reversal terms POL-039, POL-007.                                                                                                                                                       |
| SCR-S-55 Point of sale                                 | Partial                | Built and tested behind the `point_of_sale` switch, off by default; the front desk page takes fees without it (applicability **Pending decision** DEC-016, DEC-079); card tenders DEC-019 (development builds only); taxes and fees DEC-057; cash procedure POL-018.                                                               |
| SCR-S-56 Access hardware                               | Partial                | Built and tested behind the `access_hardware` switch, off by default (applicability **Pending decision** DEC-016, DEC-080); vendor DEC-023 (fake adapter); offline devices DEC-032; policy POL-043.                                                                                                                                |
| SCR-S-57 Accounting export batches                     | Partial                | Built and tested behind the `accounting` switch, off by default (applicability **Pending decision** DEC-016, DEC-081); the accounting system, format and revenue recognition DEC-022 (fake connection).                                                                                                                            |
| SCR-W-01 My assignments                                | Implemented and tested |                                                                                                                                                                                                                                                                                                                                    |
| SCR-W-02 Assignment offer and response                 | Partial                | No respond-by deadline on offers: **Pending decision** DEC-011 (workforce policy, POL-033).                                                                                                                                                                                                                                        |
| SCR-W-03 Activity detail for staff                     | Implemented and tested |                                                                                                                                                                                                                                                                                                                                    |
| SCR-W-04 Session attendance (coach)                    | Implemented and tested |                                                                                                                                                                                                                                                                                                                                    |
| SCR-W-05 Match report (official)                       | Partial                | Publication **Pending decision** DEC-065; queued submission **Pending decision** DEC-032.                                                                                                                                                                                                                                          |
| SCR-W-06 Permitted communication                       | Pending decision       | DEC-012, DEC-062; the API has no workspace message action.                                                                                                                                                                                                                                                                         |
| SCR-W-07 Assessments (coach)                           | Partial                | Behind `youth_progression` (off, DEC-016); templates DEC-054 and inputs DEC-055 **Pending decision**; the assessment form offers the program's approved templates listed by the API (ENR-19, 2026-11-09) when the program is known; from a coach's own session it is not, so templates are then given by reference.                |
| SCR-W-08 Hours and fee records                         | Implemented and tested | Never shown as "Paid" (§1.7). Completed assignments over a named 180-day period (**Proposed** length); older fee records from the viewer's own fee list, newest first (`order=desc`, said on screen), with their assignments from one paged bulk read, also newest first.                                                          |
| SCR-W-09 Supervised release (coach)                    | Partial                | As SCR-S-30, for the coach's own activity; a dispute sends the child to the desk. DEC-005, DEC-034, DEC-075 **Pending decision**.                                                                                                                                                                                                  |
| SCR-W-10 Workspace connectivity state                  | Implemented and tested |                                                                                                                                                                                                                                                                                                                                    |

## Redesign handoff: shared primitives, shell, Today (Phase 0 staff side, Phase 4)

Screen ids are the handoff's (`docs/design/redesign-handoff`, staff board): S 1a Today desktop,
S 1d Today phone, S 3a session drawer, S 3b weather cancel, S 3h locked shared tablet.
Status words follow §6.7 (Verified, Proposed, Pending decision).

### Shared primitives (`src/ui`), shown in every state at `/dev/ui` (development and demo builds)

| Primitive          | File                   | Use                                                                                                                                                                                                                                                                                                                                                                 |
| ------------------ | ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `StatusBadge`      | `StatusBadge.tsx`      | Six tones (success, warning, error = `danger`, info, neutral, pending), glyph + word; `size="sm"` for the 20 px chips of dense cards.                                                                                                                                                                                                                               |
| `Avatar`           | `Avatar.tsx`           | Photo, or initials on the person colour when there is none or it fails: the colour the family chose when the organization has `person_colours` on (**Proposed**, PA-21, DEC-125; `person-colours.tsx`, **Verified** by `ui/__tests__/person-colours.test.tsx`), else `personColour(id)` (`--person-1..5`); `ring`; `decorative` when the name is written beside it. |
| `Toast`            | `Toast.tsx`            | `useToast().show({ message, onUndo?, action?, tone?, durationMs?, countdown? })`: 2.4 s, 5 s with Undo, one at a time (the replaced one's `onClose('replaced')` runs), above the tab bar.                                                                                                                                                                           |
| `Drawer`           | `Drawer.tsx`           | Right-hand panel over a dimmed page; Escape, ✕ or the scrim close it (not while `locked`); focus moves in, stays and returns (`useFocusTrap`).                                                                                                                                                                                                                      |
| `BottomSheet`      | `BottomSheet.tsx`      | Phone sheet: drag the handle down, the scrim, ✕ or Escape; `locked` while processing.                                                                                                                                                                                                                                                                               |
| `Skeleton`         | `Skeleton.tsx`         | Blocks in the final layout; `SkeletonGroup` announces "Loading …" once.                                                                                                                                                                                                                                                                                             |
| `SegmentedControl` | `SegmentedControl.tsx` | A radio group on a sunk track; arrow keys move and choose; `size="lg"` for desk tablets.                                                                                                                                                                                                                                                                            |
| `OfflineBanner`    | `OfflineBanner.tsx`    | Amber, the time of the last good data, what needs a connection, the queued count; the shell's `ConnectivityBanner` uses it.                                                                                                                                                                                                                                         |
| `Flash`            | `Flash.tsx`            | A live number that flashes floodlight for 1 s when it changes.                                                                                                                                                                                                                                                                                                      |

People and account rules of the second pass (**Proposed**, each behind its switch; **Verified** by
`src/ui/__tests__/person-colours.test.tsx`):

- **A family's colour on every avatar** (PA-21, SPK-IAM-008, `person_colours`, DEC-125):
  `PersonColoursProvider` (in `AppProviders`) reads the colours of the people on screen with one
  `GET /v1/person-names` per moment (names only, §4.14); the coach's list hands them over from
  `GET /v1/attendance`, since a coach may not read person names. Off, nothing is read and the
  derived colour stands. The name is always beside the avatar.
- **Which care notes flag** (PA-21, SPK-IAM-009, `care_note_flags`, DEC-126): the pass scan (S 2a)
  and the coach's tile flags (S 2d) come from the API with flagged notes only. The audited detail
  reads mark a note "(not flagged for check-in)"; a looked-up person's unflagged notes are counted
  and left to the person record, which marks them too. Off, every note flags.
- **The pass symbol** (PA-22, SPK-ENTRY-010): nothing changed here. The camera scan already asks
  for `qr_code` and sends what it reads as the typed reference. Not scanned on a facility tablet
  (§6.3).

Tokens added to `styles.css` (both themes): person colours, `--toast-*`, `--shadow-drawer`,
`--shadow-sheet`, `--flash`, `--skeleton*`. Verified: `src/ui/__tests__/redesign-primitives.test.tsx`.

### Shell (`src/layout`)

- One responsive shell: the expanded glass sidebar from 1280 px, the 84 px icon rail on desk
  tablets (601-1279 px), and under 600 px a floating glass tab bar (`PhoneTabBar`: Today, Scan,
  Schedule, Report) with everything else behind Menu. The collapse button's choice is remembered
  and wins over the automatic one. Proposed (the design marks the manager's phone tab bar so).
- The rail shows shorter names (`railTitle` in `navigation/areas.ts`); each link's accessible
  name stays the area title (WCAG 2.5.3). "Bookings & parties" and "Point of sale" are shortcuts
  to their Package G screens, shown only while their capability is on.
- Rail badges: the API's attention counts, toned by what waits (red Today, amber Staff and
  officials, purple Registrations). **For other screens:** `useRailBadge(area, { count, tone,
label } | null)` (`layout/RailBadges.tsx`) shows a count that only this device knows (the
  arrival desk's offline queue) on that area's rail item and phone tab while the caller is mounted;
  it replaces the API's count for that area. The counts are read every two minutes and again
  whenever another area is opened, so a pill and the page it leads to agree.
- G then T / S / R / A opens Today, Schedule, Registrations or Arrival (`useGoShortcuts`; not
  while typing, not in a dialog, only areas the API lists). Facility switcher hidden with a single
  facility. "Live · 8:46 AM" is the facility's time. Account menu: Profile, Lock this tablet when
  idle, Lock now, Switch user, Sign out (the sign-out icon stays beside the name).
- Verified: `src/__tests__/shell.test.tsx`, `src/layout/__tests__/shell-redesign.test.tsx`.

### Locked shared tablet (S 3h): Proposed design and its security reasoning

The design asks for a 4-digit PIN that unlocks a shared desk tablet after 10 minutes idle, with
check-ins still working while locked. Chosen (Proposed, not yet accepted in a recorded decision):
a **per-device, per-staff PIN**, set when the staff member turns on "Lock this tablet when idle"
in the account menu, kept only as a **salted PBKDF2-SHA-256 hash** (150 000 iterations, 16-byte
random salt, constant-time compare) in this browser's storage (`layout/lock/pin.ts`). Reasoning:

- The lock is a **screen guard, not authentication**. The API session is not touched while
  locked (the check-ins of the locked screen are sent with it, recorded as that staff member), and
  every request still passes the API's authentication guard and authorization unchanged. Nothing
  about the PIN reaches the API, so the guard cannot be weakened by it and no API credential is
  added.
- An API-backed PIN was not chosen: it would add a credential store and a second sign-in path to
  the identity module for a device convenience, while a person holding the unlocked browser could
  use the session token anyway; it buys nothing against that person and adds attack surface.
- Brute force is limited where it matters (at the keypad): five wrong tries block the keypad for
  a minute, and the **third block in a row signs the session out** (the token is removed; a full
  sign-in is needed). The attempt count and the locked state are stored, so a reload stays locked
  and does not reset the count. A 4-digit hash is weak against someone who can read the browser's
  storage offline; such a person can read the session token too, so the PIN is not meant to
  protect against them.
- While locked the page underneath is inert (and hidden from assistive technology) and keeps its
  place, so the PIN returns exactly where the person was. The locked screen shows no care notes,
  reasons or family names: a cleared pass says "Checked in: Maya", anything else "Please wait
  for staff".
- "Switch user" signs the session out so another staff member signs in. Turning the setting off
  forgets the PIN. If browser storage is blocked, the lock lasts for the page only.
- The setting belongs to the tablet and the PIN to the person: the next staff member who signs in
  is asked to choose a PIN before anything else, or to sign out. Until they have one, ten idle
  minutes sign them out, so the tablet is never left open.
- Pending decision: whether shared tablets must lock (a facility setting instead of a per-device
  choice), and whether operators want a managed-device kiosk lock instead (DEC-018 identity).

### Today (S 1a, S 1d, S 3a, S 3b)

- Reads (no new API read was needed; existing reads are composed, `screens/today/start-checks.ts`):
  `GET /today`, `GET /events` (the facility day), `GET /facilities/{id}/operating-status`,
  `GET /sessions`, per start `GET /fixtures/{id}/readiness` and `GET /events/{id}/detail`, for
  classes the offering's required waivers, the expected children (`GET /attendance`) and their
  waivers (`GET /people/{id}/waivers`, at most 30), for bookings `GET /bookings/{id}` and its
  roster; KPIs from `GET /facilities/{id}/occupancy`, `GET /reports/expected-arrivals` and
  `GET /reports/sales-by-product-line` (read only by a role with `reporting.view_financial_reports`;
  for the others, the front desk among them, "Taken today" says "Not available to you" without
  asking); candidates from `GET /assignments/{id}/replacements` or
  `GET /assignment-requirements/{id}/candidates`; "resolved today" from `GET /exceptions`.
  Everything refreshes every 60 s and on focus; a changed number flashes for 1 s.
- Writes: Assign and Ask (`POST /assignments` with `offer: true`; Undo is
  `POST /assignments/{id}/withdraw` with the expected revision), Acknowledge
  (`POST /exceptions/{id}/acknowledge`), and the weather cancellation (`PATCH /fixtures/{id}`
  action cancel, `POST /sessions/{id}/cancel`, `POST /bookings/{id}/cancel`,
  `POST /events/{id}/cancel`), each with an idempotency key per intent.
- Snooze (30 min), "Flag at arrival" and the issues leaving the list after ✓ are kept on this
  device (`today-local.tsx`); the API stays the source of truth.
- "Open check-in" opens `/arrival?type=event&eventId=…` or
  `/arrival?type=session&offeringId=…&sessionId=…` (the query `activityFromSearch` reads).
- Verified: `src/screens/today/__tests__/TodayScreen.test.tsx`, `today-model.test.ts`.
- **Dragging a booking on the field board** (INTERACTIONS 1a row 4; `FieldBoard`, with the day
  timeline's engine `schedule/useBlockDrag` and move control `schedule/useMoveControl`): the same
  rules as S 3e. A block is dragged to another time or another space's row in 15-minute steps;
  the old place is marked "was here"; the row says "✓ Free · drop here" or "✕ Clashes with …"
  (bookings, closures, shared space and slot holds, on the schedule records read for a viewer who
  may move); a clash snaps back, Escape cancels; a free drop writes and validates a one-change
  draft and waits, "not told yet", for Notify or Undo. Offered on the full board (not the phone's
  compact list) to a viewer holding scheduling.manage_drafts and scheduling.publish_schedule, on
  the row of the booking's own space; resizing stays on the day timeline. Keyboard: the drawer's
  "Move" opens the schedule's own Move form (`DirectChange`: new times, checked and published at
  once) for a viewer who publishes; others get the way to the schedule. **Verified**:
  `TodayScreen.test.tsx` "INTERACTIONS 1a row 4: dragging a booking on the field board".
- Care flags on players are not
  read in the drawer: care notes are protected and every read is audited, so they stay at
  check-in.
- **Pending decision**: Assign. Only the assignee accepts an assignment (§4.8), so "Assign" sends
  the offer and the slot counts as covered once they accept; a manager assigning directly needs a
  product decision. There is no "Send reminder" button for missing waivers
  (DEC-012): the card offers "Flag at arrival", so the desk asks for the waiver at check-in.
- **Proposed**: the weather cancellation's 2-minute Undo is a delayed send
  (`pending-cancellations.ts`): games, sessions and events cannot be un-cancelled in the API, so
  nothing is cancelled and nobody is told until the window closes (the page warns before it is
  closed while a batch waits). The design's "Families are told within a minute" is therefore
  "within the 2-minute window". "Pick a date now" writes the make-up date into the reason; it
  does not reschedule. The added line travels as the command's reason; whether families see it
  depends on the owning modules' notices. The dialog counts people (event attendees), not
  families.

## Schedule and registrations (redesign phase 6: S 1b, S 3e, S 2b, S 5a, S 1c, S 3f, S 2c)

Status words follow §6.7 (Verified = asserted by a jsdom test here; Proposed; Pending decision).

### Schedule (`src/screens/schedule`, `/schedule/calendar`)

- **S 1b day timeline** (`ScheduleCalendarScreen`, `ResourceTimeline`, `TimelineDetail`,
  `schedule-model.ts`). 68 px rows (fields, then courts and other spaces, then rooms; a
  subdivision only on a day it is booked or closed on its own); kind chips with counts, and the
  conflict and draft chips, filter the grid (the other blocks dim; the text list "Bookings by
  space" keeps everything). Open schedule drafts are drawn on the grid: a draft "create" is a
  dashed block, a draft move or resize a dashed ghost. Conflicts are blocks holding the same ground
  at overlapping times (only a draft can overlap a published event; the exclusion constraint is
  the guarantee) and changes the API's validation flagged. Free hours of 60 min or more from now
  on are "+ Free 12–2 · book" blocks; a gap or empty time opens New booking with the space and
  time. The rail lists the readiness checks of Today (`useStartChecks`) with the first failed
  check's fix as the primary action (Assign referee in place, missing forms, the restriction,
  payment on the booking), Move (the facility-local move form, the keyboard path of a drag) and
  Message; a rental or party also shows its booking. A draft block offers Publish
  (`POST /schedule-drafts/{id}/publish`; an unpublished event outside a draft is put in a
  one-change draft first) and Delete (discard, or autosave without that change). Day and Week
  keep the date (`?date=`, `?view=week`). **Verified.**
- **S 3e drag** (`useScheduleMove`). Pointer: press and move; touch and pen: long-press 400 ms.
  The block tilts (not with reduced motion), "was here" marks its place, fitting gaps glow, a
  clash turns it red and names what it hits; dropping there snaps back; Escape cancels; edges
  resize in 15-minute steps. No new command: a drop writes a one-change schedule draft (`move`,
  `resize` or `resource_change`) and validates it; a refused validation discards it and says why.
  A valid move waits with a toast that stays until a choice: **Notify** publishes the draft (the
  move commits under the exclusion constraint and the change notice goes out; bookings follow
  their event through enrollment's handler), **Undo** discards it. Nobody is told before Notify;
  a draft left by a closed page stays in Drafts and on the grid. Shortening a booked rental
  that is paid needs a refund note (the change's reason); the refund itself is requested on the
  payment. Only roles holding scheduling.manage_drafts and scheduling.publish_schedule can drag
  (the front desk reads why). The toast counts people (event attendees), not families.
  **Verified.**
- **S 2b week by use** (`WeekHeatmap`). Space by local day (Monday to Sunday); the share of open
  hours booked comes from `GET /reports/utilization` per day (its per-resource rows), the week's
  total from `GET /reports/utilization-heatmap` (weekday by hour, summed); both need
  reporting.view_utilization, so other roles see the cells toned by bookings with a sentence that
  says so. Closures are hatched ("Closed", "Until 1 PM"), conflicts written in the cell; a cell
  opens that day. **Verified.**
- **Find a free slot** (`FreeSlotPanel`): `GET /resource-availability` over 14 days, filtered by
  space type (format or kind), length, days and hours; the earliest start per space and day, with
  the matching cells outlined; the no-match sentence of INTERACTIONS 2b row 3. **Verified.**
- **S 5a New booking** (`NewBookingDrawer`): regulars first (`GET /bookings`, with what they
  usually book), a people search once typing pauses, Enter picks the top; only the rentals and
  parties whose booking availability lists the space (a rental's availability is asked with the
  slot's length, `durationMinutes`, which the API requires for a rental; a failed check is said,
  never read as "nothing books this space"); `POST /bookings`, then the API's quote
  (`POST /registration-quotes`) and checkout in assisted registration. **Verified.**
- **Slot holds (Proposed, PA-18, SPK-SCHED-011, DEC-120; behind the switch `slot_holds`).** With
  the switch on, "Hold" asks what the hold is for and places it on the server
  (`POST /slot-holds`); the live holds of the day are drawn on their space for every staff user
  ("Hold · Chen party · expires 2:00 PM", `GET /slot-holds`), and a held range is not free. The
  holder's block reopens the booking drawer with the server's countdown, amber "Keep holding"
  near the end (`POST /slot-holds/{id}/extend`, as often as the server allows) and release
  (`POST /slot-holds/{id}/release`); a booking made from it sends `slotHoldId`, so it takes the
  slot in the same step. A colleague's hold says what it is for and until when; a role holding
  scheduling.manage_slot_holds can release it. The expiry is the server's: the screen counts
  down to it and never decides it. With the switch off "Hold" opens the booking drawer and nothing is held, as before.
  **Verified**: `ScheduleRedesign.test.tsx`.
- **Pending decision 5 (staff-side prices):** no price is shown before booking; the price shown
  after is the API's quote.
  Add-ons on a booking and payment links by text are not in the API, so neither is offered. A card on file cannot be charged by staff: saved cards are the customer's
  own (SPK-PAY-017 **Proposed**, DEC-116; provider DEC-019), so "Charge card" opens the checkout.
- The drag engine (`useBlockDrag`) and the move control (`useMoveControl`) are shared with
  Today's field board (INTERACTIONS 1a row 4), which moves bookings by the same rules.

### Registrations (`src/screens/registrations`, `/registrations`, also `/registrations/queue`)

- **S 1c triage** (`RegistrationQueueScreen`, `TriageQueue`, `TriageRail`, `triage-model.ts`):
  tabs with live counts (Needs a decision, Waitlist offers, Forms missing from
  `GET /reports/enrollment-completeness`, All). Reasons in plain words with glyph badges (age
  reasons from the date of birth: "Turns 5 on Dec 4"). Checkbox or X selects; rows sharing one
  reason get the night bulk bar (Approve N, Decline…), each command on its own record. J/K/X/A/O/D
  (not while typing or in a dialog); on narrow screens the rail is a bottom sheet. Approve is
  optimistic with a 5 s Undo; the commands go after the window (an exception is
  `override-eligibility` with the reason, then `accept` with the new revision), so the family is
  told after it; a failure brings the row back with Try again. Over capacity: "Approve and
  over-fill by 1" (`POST /capacity-pools/{id}/adjust`) or "Waitlist" (`POST /waitlist-entries`,
  then decline with that reason). Deciding is offered to roles holding
  enrollment.review_application (the front desk sees the facts). **Verified.**
- **S 3f decline**: a reason (radio) and the family's message, prefilled per reason and
  editable; the button follows the choices; when the API names an alternative offering with
  places it is ticked by default and travels in the message. **Verified.**
- **S 2c waitlist offers** (`WaitlistOffersTab`): `GET /waitlist-queue` (enrollment.manage_waitlist;
  the front desk is told who manages offers). Time left with a bar; under 2 h the row turns amber
  and suggests Call family (the payer's phone from `GET /people/{id}`); Withdraw (confirm) ends
  the offer through `POST /waitlist-entries/{id}/remove`; a passed or lapsed offer goes to the
  next family with `POST /waitlist-entries/{id}/offer`. The API does not record whether a family
  opened an offer, so "not opened" is never claimed. **Verified.**
- **Extend and "Offer the next family by itself" (Proposed, PA-19 part 1, SPK-REG-013, DEC-121;
  behind the switch `waitlist_offer_rules`).** Extend offers the steps the server allows
  (`GET /waitlist-settings`: +12 h, +24 h, with what is left of the limit) and sends
  `POST /waitlist-offers/{id}/extend` with the offer's revision; the family gets "More time to
  decide". The switch shows the organization's setting: on unless a general manager or system
  administrator paused it (`POST /waitlist-settings`, with a reason); everyone else sees it
  read-only. On, a freed place is offered by the queue itself; off, each place waits for "Offer
  to next". With the capability off the Extend choices show disabled, with the reason, and the
  queue offers by itself as it always has.
- **Call family and "Called 8:52" (Proposed, PA-19 part 2, SPK-SUPPORT-004, DEC-122; behind the
  switch `contact_log`).** Call family shows the payer's number and logs the call with its outcome
  (No answer, Left a message, Reached them: `POST /contact-log`, about the offer); the row reads
  "Called 8:52" from the log (`GET /contact-log`), so every colleague sees it, and the household
  record's timeline lists it (" · taken back" for a retracted entry). With the switch off the
  note is kept on this device only, and says so.
- The median time to accept is worked out from the settled offers listed. **Verified** for the
  three bullets above: `RegistrationQueueScreen.test.tsx`, `HouseholdRecordScreen.test.tsx`,
  `finance/refund-requests/__tests__/RefundRequestScreen.test.tsx`.
- The old area home (`RegistrationsScreen`) is replaced by the triage; its sections are linked
  under "More".

## Coach, manager and team (redesign phase 7: S 2d, S 3g, S 4d, S 5c, S 5b, S 4e)

Screen ids are the handoff's (`docs/design/redesign-handoff`, staff board). Status words follow
§6.7 (verified implementation, proposed behaviour, pending decision).

**Verified implementation** (tests named after the requirement in each `__tests__/`):

| Screen                 | Route / file                                                                                                          | What it does                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| ---------------------- | --------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| S 2d Coach attendance  | `/workspace` (`screens/workspace/coach/CoachNow.tsx`)                                                                 | The coach's session on now (or within the hour, or at pickup) opens as tap tiles; `?view=list` shows every assignment. Tap cycles Unmarked → ✓ Here → ◷ Late (time stamped) → Unmarked; a 0.5 s press (or A) marks ✕ Absent with `navigator.vibrate(15)`. A mark waits on the device during its 5 s Undo and is sent when the toast closes (`POST /attendance-observations`, then corrections with a reason: observations are append-only, so a sent mark never returns to Unmarked); offline it is queued like check-ins. Flags: ▲ form (a required waiver missing, by title), ✕ allergy / ℹ care (by kind), all from `GET /attendance/care-flags`; tapping opens a bottom sheet, care-note text read on tap (`GET /attendance/care-notes`, audited). "Call family" lists the parents and emergency contacts with a call link (`GET /attendance/contacts`: the assigned coach on the day of the activity, audited), and the injury report asks who was phoned: only an answered call says that the family knows. |
| S 3g Release at pickup | `/workspace/assignments/:id/pickup` (`coach/PickupRelease.tsx`)                                                       | Only while the organization checks who collects a child (`supervised_pickup`). Children marked here; big tiles of only the adults who may collect now (`GET /releases/authorized-collectors`); "Release Leo to Dana" (`POST /releases`, never optimistic; a refusal, or a dispute about the child, sends the coach to the desk; a child already released is shown as gone within 20 s on every other screen); "Someone else" is a dead end ("Not authorised. Call the desk."); offline unavailable (DEC-034). Full screen: the tab bar hides (`workspace-tabs.ts`).                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| S 4d Injury report     | `/workspace/issues` (Issues tab, `coach/InjuryReport.tsx`)                                                            | Who → what (where, what was done) → review; a head injury adds a concussion check. Send records one restricted `injury` incident on the session (`POST /incidents` with `offeringId`/`sessionId`): the API raises a `competition.injury_incident` issue on the managers' Today and composes an `injury_report` notice to the child's guardians. The summary carries no name (it is the Today title); concussion signs and notes go in the restricted narrative. The field problem report stays at `/workspace/report-problem` (the Issues tab stays current there).                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| S 5c Skills assessment | `/workspace/assessments` (Assess tab, `coach/SkillsAssessment.tsx`)                                                   | One child at a time on the program's approved template (plain-word levels), a note, a suggested next class (the class this coach already suggested most, else the first upcoming offering of the program). Save drafts and moves on (optimistic, "Go back" on failure); arrows or a swipe skip; "Send all to families" submits each draft and shares each suggestion. The detailed records (corrections, review, templates) moved to `/workspace/assessments/records`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| S 5b Team week         | `/staff/week` (first Staff and officials tab, where the rail opens the area; `screens/staff/team/TeamWeekScreen.tsx`) | Shifts composed from assignments (one chip per person and day, first start to last end, coloured and written by role); open shifts from `GET /reports/uncovered-assignments` as a red dashed row, each listing who is free and qualified with Ask (`POST /assignments`, `offer: true`); a swap is a declined assignment with a proposed replacement, checked by `GET /assignments/{id}/replacements` and the week's hours; Approve offers the replacement (`POST /assignments/{id}/offer`), Decline withdraws it.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| S 4e Manager week      | `/reports/week` (first Reports tab, where the rail opens the area; `screens/reports/week/ManagerWeekScreen.tsx`)      | Sales (sales by product line, against the previous period, reason = the line that moved most), fields booked (utilization, reason = the longest closure), no-shows (attendance); stacked sales by day (week) or week (month, season) in the schedule's kind colours, a day opens the schedule; Worth a look (families waiting → Add a session opens New booking on the first free hour tomorrow; applications waiting → Review; offers accepted → Details; injuries → Open; Promote → composer); Export CSV (stored run + export download) and PDF (print).                                                                                                                                                                                                                                                                                                                                                                                                                                                       |

The workspace phone tabs are one list (`screens/workspace/workspace-tabs.ts`); a future coach home
(Phase 8 "My week") or a new tab changes that file only.

**API added for these screens** (owning modules, CLAUDE.md): `GET /releases/authorized-collectors`,
`GET /attendance/care-flags`, `GET /attendance/care-notes` (entry); session incidents and the Today
issue (competition, migration 0472; workforce implements the `sessionCoverage` port); the
`injury_report` notice (communications, migration 1072).

**Proposed behaviour and what is not offered** (nothing is faked, and no screen shows a control for
it):

- Assigned coaches read the operational care notes of their own session's participants (each read
  audited), from the tiles and from the attendance list, until a day after the activity. When the
  marks cannot be read, both say so. Identity's care-note readers stay the desk
  and the managers; the family is told that the activity's coaches and officials read them too
  (`visibleToRoles`). Whether coaches should read them is a privacy decision for the operator.
- The injury report takes a typed note; no voice note is offered (the API stores no attachments).
  On the day of the activity the coach also reads whom to phone (`GET /attendance/contacts`).
- Desk check-in time on the manager week (no timing is recorded); a "past players" audience for
  Promote (the composer opens without it; a bulk-message composer is not specified yet).
- The 40-hour weekly limit of a swap check (`WEEKLY_HOURS_LIMIT`, a constant, not a policy);
  telling families of a coach change (no notice exists); "Add shift" (shifts without an activity
  are not in the API); a coach asking for a swap from the phone (the request is today the
  decline reason and the manager's proposed replacement).

**Pending decisions and limits:** text messages to families (DEC-020, DEC-062) beyond the
injury notice; assessments reach families only after a program manager approves them
(SPK-YOUTH-005); the demo's sales all fall on the seed day (payments cannot be backdated), so the
chart shows one bar; approving a swap offers the slot: the session's coach changes once the person
accepts (§4.8).

## Phase 8: coach, referee and field crew screens (specified, not yet drawn)

Built from `docs/design/redesign-handoff/BUILD_PLAN.md` "Phase 8" (no renders exist), in the
language of the drawn phone screens (S 1d, S 2d, S 3g, S 4d, S 5c): a night header band, white
20 px cards, 52 to 56 px field targets, floodlight for "now". Files: `src/screens/crew/*` (routes in
`crew/routes.tsx`, one line in `App.tsx`), `src/screens/facilities/MaintenanceBoardScreen.tsx`,
`src/screens/today/field-readiness.ts`. Status words follow §6.7.

- **Homes per role** (`crew/workspace-kind.ts`). "/" opens the coach's week, the referee's home or
  the field crew's fields (Today for anyone who runs the facility); the phone workspace tab bar
  follows the role: coach Week · Teams · Now · Messages · More, referee Home · Games · Pay · Issues ·
  More, crew Fields · Tasks · Report · Queue · More, everyone else the original tabs. This chooses
  a layout from `GET /me` staff roles, never what the viewer may do. A `Field crew` demo role
  (`demo-crew`, facilities operator) signs in to Fields. **Verified.**
- **Coach · My week** (`/workspace/week`): Needs you (Nudge the next game's players without an
  answer, `POST /fixtures/{id}/availability-requests`; a played game whose score waits for the
  referee; offers to answer), the next session's night card (countdown pill, going / no answer,
  Lineup, Start game day; Attendance and Pickup for a class), the rest of today, day chips.
  Composed from `/me/assignments`, `/me/team-entries` (a youth team's coach holds its captain
  role), `/me/fixtures` and the team sheet. **Verified.** **Pending decision:** allergy counts:
  care notes are read by the desk and managers only (`identity.read_care_notes`), so the tile says
  "At check-in".
- **Coach · Lineup** (`/workspace/fixtures/:id/lineup`): the pitch in formation (initials on the
  person colour; no photo API), the bench of Going players only, fewest minutes this season first,
  ▲ amber below the team average. Drag to place or swap (pointer, touch, pen), or choose a player
  and then a place (tap, Enter / Space; Escape lets go; each move announced). "Auto-fill fairly"
  keeps the keeper and starts the fewest minutes. Save with Undo, Share. API added (competition
  migration 0475): `GET/POST /fixtures/{id}/lineup`, `POST /fixtures/{id}/lineup/share`; minutes
  come from the coach's game logs. **Verified.** **Pending decision:** sharing is recorded and
  announced (`competition.lineup_shared`), but no notice is composed for families from it yet; the
  coach can post in the team's thread (Messages, **Proposed**, PA-12).
- **Coach · Live game day** (`/workspace/fixtures/:id/game-day`, night): ± per team (our goal
  asks the scorer and assist), the timeline, Sub, Half time, Injury, "End game · 3–1". The game is
  kept on this phone (ids and minutes only) and sent as the side's game log with every player's
  minutes (`POST /fixtures/{id}/game-log`); offline it waits and is sent when the connection is
  back. The game log is never the result: families see the score once the league publishes the
  referee's report, which is checked against it. **Verified.** **Proposed:** the Injury button
  opens `INJURY_REPORT_PATH` (`/workspace/report-problem?fixtureId=…&injury=1`), to be pointed at
  the injury report (S 4d) route when it is merged.
- **Coach · Messages** (`/workspace/messages`, `src/screens/crew/TeamMessagesScreen.tsx`):
  **Proposed** (SPK-COMMS-010, PA-12; DEC-108 to DEC-110), behind the organization's
  `coach_messaging` switch; **Verified** by `crew/__tests__/TeamMessagesScreen.test.tsx`. For each
  team the coach coaches: the team's thread and the families' conversations with what is unread
  (`GET /v1/me/message-threads?side=coach`). A family's conversation is read (and marked read) and
  answered in place. The team's thread posts to everyone, can carry a game as an event card, shows
  "Read by 7 of 9", and lists a parent's answer under the post marked "to you only"; "Answer"
  writes in that family's conversation. The writer can withdraw a message. A refused send keeps
  what was typed and shows the error with "Try again" (same idempotency key). Names only: phone
  numbers and email addresses are never read or shown. Off (the default): the turned-off state,
  history readable, nothing to send (`CrewScreens.test.tsx`). **Pending decision** DEC-020,
  DEC-062: texting families, so there is no "Text them" button and the screen says to call anyone
  who must know today. **Not built:** polls; a screen for the
  safeguarding review (`POST /v1/message-thread-reviews` exists, with no screen).
- **Referee home** (`/workspace/referee`): requests with Accept (at once, so Today's "no referee"
  issue clears on its next read; Undo withdraws) and Can't (one-tap reason, `POST
/assignments/{id}/decline`), confirmed games with their fee, availability (`GET/POST
/availability` in the facility zone) and pay totals. **Verified.** **Proposed / pending
  decision:** a reply-by time (no field in the API) and passing a declined request to the next
  candidate by itself (the league manager offers it today).
- **Referee match report** (SCR-W-05 with `crew/RefereeReportExtras.tsx`): the score is prefilled
  from the coach's game log (`GET /fixtures/{id}/game-logs`); a different score must be fixed or
  explained (the explanation goes into the report's notes); Field damage creates a crew task after
  the report; Injury adds an injury incident; conduct chips go into the notes; the payout line.
  **Verified.**
- **Field crew · Fields** (`/workspace/fields`): pitches by first use, each with its checklist;
  ticks save at once (`POST /field-preparations`), "Mark ready" only with every item ticked, shown
  at once and sent after the 5 s Undo window. It drives Today's "Field" check (S 1a / S 3a, in
  `start-checks.ts`), and a pitch not ready 15 minutes before its first use is a red Needs action
  issue (`field-readiness.ts`). "Report a problem" creates a maintenance task. API added
  (facilities migration 0975). **Verified.** **Proposed:** the photo (tasks keep evidence by
  reference only; no upload API).
- **Maintenance tasks board** (`/facilities/board`, tablet): To do / Doing / Done with the photo
  (when the evidence links an image), field, bookings affected for the rest of today and assignee;
  Assign to me, Start and Done move at once and send after the Undo window; "Close field" lists the
  affected bookings with Move (the schedule day timeline, S 3e) and Cancel these (the S 3b dialog),
  then closes the pitch for the task (`POST /maintenance-restrictions`). **Verified.**
- Tests: `src/screens/crew/__tests__/*` and the Phase 8 block of
  `src/screens/today/__tests__/TodayScreen.test.tsx`.

## Second pass: game answers and game day at the staff screens

State per rule: `docs/design/park-redesign-2.md`, lane B. Nothing here was run on a facility
workstation or a phone (§6.2, §6.3).

- **"Enough to play"** on the coach's week (`crew/CoachWeekScreen.tsx`, the next game card) and on
  the lineup (`crew/LineupScreen.tsx`): "Enough to play (7 going, 7 needed)" or "2 more needed
  (5 going, 7 needed)" as a status badge with its words, when the game's read carries
  `playersNeeded`. **Proposed** (PA-15, **Pending decision** DEC-112): the API sends the number
  only while the organization's switch `enough_to_play` is on, and it is the rule set's "Players
  needed to start" (Leagues > rule sets, a new version to change it). Without a number nothing is
  shown. **Verified**: `crew/__tests__/CrewScreens.test.tsx` ("My week: \"Enough to play\" ...").
- **"Maybe"**: the staff screens only read answers (the fixture's counts, the session drawer), so
  nothing is offered or hidden here; a recorded tentative answer always reads (PA-14, DEC-064).
- **Facilities > Gates and walk times** (`screens/facilities/WayfindingScreen.tsx`, route
  `/facilities/wayfinding`; `GET /v1/facilities/{id}/wayfinding`). Per facility: the gates (a name
  and a map pin as latitude and longitude; add, change, remove with what the removal takes with
  it), the gate each space is reached through, and walking minutes between two spaces or from a
  gate to a space. These are the facts the parent app shows; nothing is estimated. The read says
  whether the viewer may maintain them (`facilities.manage_wayfinding`: facilities operator,
  general manager, system administrator); everyone else reads only. Each change sends the revision
  read (§4.9). **Verified**: `facilities/__tests__/WayfindingScreen.test.tsx` (8 tests). A pin is typed as coordinates: choosing it on a map needs a map provider, which is
  not selected (§5.2).

## Conventions for screen builders

- **Layout.** One directory per screen under `src/screens/<area>/`, the screen in
  `<Name>Screen.tsx`, tests in `__tests__/<Name>Screen.test.tsx`. Register the route in
  `src/App.tsx` under the area's path from `src/navigation/areas.ts`. Start each component with a
  comment naming its SCR id and SPK requirements.
- **Reading.** `useApiQuery({ path: '/today', request: { query: { facilityId } } })`, typed from the
  OpenAPI document; render through `QueryBoundary` for loading, empty, error, offline with age and
  "not available". Use `useApp().facilityId` for the selected facility.
- **Commands.** `useApiCommand('post', '/assignments/{id}/accept', { invalidate: [['api', '/me/assignments']] })`
  and `submit({ path, body: { expectedRevision, reason, policyReferences } })`. One idempotency key
  per unchanged input; show `error` with `StateView variant="error"` and keep the form input.
- **Authorization.** Offer an action only when the API says it is available (`availableActions`,
  `nextActions`, sources marked `ok`, or `usePermissions().isPermitted(actionId, facilityId)` from
  `src/api/permissions.ts`); never from role names. ACCESS_DENIED and protected NOT_FOUND render as
  "not available".
- **Capabilities (Package G, DEC-016).** Wrap a conditional screen in
  `<CapabilityGate capability="point_of_sale">` (`src/ui/CapabilityGate.tsx`; several ids render
  when any is on; `whenOff="notice"` for screens of existing records the API keeps readable).
  Never decide a switch in the client. A command's CAPABILITY_DISABLED answer already renders as
  "turned off" through `StateView variant="error"` and refreshes the switches.
- **Paged lists.** `useApiPages({ path, request })` (`src/api/useApiPages.ts`) with `QueryBoundary`
  and `<LoadMore pages={...} label="bookings" />` (`src/ui/LoadMore.tsx`); pass a module-level
  `keyOf` when items have no `id`.
- **Drag.** Any drag interaction must also work with `ReorderableList` or equivalent buttons and
  keys (SPK-UX-009).
- **Status.** `StatusBadge` with the staff label from `docs/package-a/journeys.md` section 3 (machine
  state names), never colour alone.
- **Privacy.** No child data in logs, analytics or URLs; route parameters are opaque ids.
- **Open questions.** A value the park has not decided comes from configuration with a safe
  default. Add the question to `features/insight-admin/open-decisions.ts`, not to the screen; use
  `StateView variant="not-set-up"` only where a control is really missing (and add the file to the
  list in `src/ui/__tests__/staff-words.test.ts`).
- **Tests.** `createTestApp({ routes, session, online, now, config })` from
  `src/testing/test-app.tsx`; `render(app.at('/today'))` renders the whole dashboard at a path with a
  fake API (`GET /me` and `GET /today` have defaults; override with `routes`), memory session,
  manual connectivity (`act(() => app.connectivity.set(false))`) and a fixed clock. Assert on
  `app.fake.requests`. Use `userEvent` for keyboard and pointer input. `GET /me/permissions`
  defaults to every area visible and every capability off; override with
  `'GET /me/permissions': mePermissions({ enabled: ['rentals'], areas: ['today'] })` from
  `src/testing/test-app.tsx`. The navigation renders after that read: `await findByRole('link', …)`
  for a main-navigation link, never `getBy` right after another read.

## Dependencies

Exact versions published at least two weeks before 2026-10-24; transitive dependencies resolved with
the same floor. React matches the customer app (19.2.3, the version Expo SDK 57 requires), so React
Router 7 is used (React Router 8 requires React 19.2.7 or later).

| Package                             | Version | Published  | Why                                                                         |
| ----------------------------------- | ------- | ---------- | --------------------------------------------------------------------------- |
| `react`, `react-dom`                | 19.2.3  | 2025-12-11 | UI; same React as the customer app                                          |
| `react-router`                      | 7.18.4  | 2026-09-15 | Routing for the fourteen areas and the workspace                            |
| `@tanstack/react-query`             | 5.104.1 | 2026-10-02 | Data layer shared in design with the customer app                           |
| `vite` (dev)                        | 8.3.4   | 2026-10-08 | Development server with the `/v1` proxy, production build                   |
| `@vitejs/plugin-react` (dev)        | 6.1.2   | 2026-10-05 | React transform and fast refresh for `vite` (not used by the tests)         |
| `jsdom` (dev)                       | 29.1.1  | 2026-04-30 | DOM for tests (30.x needs Node 22.22.2; CI runs 22.22.0)                    |
| `@testing-library/react` (dev)      | 16.3.3  | 2026-08-27 | Component tests by role and label                                           |
| `@testing-library/dom` (dev)        | 10.4.2  | 2026-09-13 | Peer of `@testing-library/react`                                            |
| `@testing-library/user-event` (dev) | 14.6.7  | 2026-09-02 | Keyboard and pointer input in tests                                         |
| `@testing-library/jest-dom` (dev)   | 7.0.1   | 2026-08-09 | DOM matchers (types adapted to vitest 5 in `src/testing/jest-dom-types.ts`) |
| `@types/react` (dev)                | 19.2.18 | 2026-07-30 | React types                                                                 |
| `@types/react-dom` (dev)            | 19.2.7  | 2026-09-03 | React DOM types                                                             |
| `@playwright/test` (dev)            | 1.63.0  | 2026-09-04 | Browser smoke tests (`e2e/`; added 2026-11-09)                              |

The root `vitest` (5.0.5) runs these tests as the `staff` project; the root also gained
`eslint-plugin-react-hooks` 7.1.1 (2026-04-17) for the React hooks lint rules.

## Proposed amendments PA-10 and PA-06 at the staff screens (2026-11-14)

Both requirements are **Proposed** and gated on their capability switch (off by default); their
open values are **Pending decision** and each screen names the decision record.

- **Team waiting list** (SPK-COMP-006, `team_waitlist`, DEC-104), **Verified** by
  `src/screens/teams/__tests__/TeamWaitingList.test.tsx`: the team entry review (SCR-S-16) adds
  an entry to the waiting list, says when a placement made the team wait, and shows the season's
  waiting list in order with the places of each division, where league staff offer a free place
  to the team they choose and withdraw an open offer
  (`src/features/competition/WaitingListPanel.tsx`); the Teams home lists each season's waiting
  list read-only.
- **Public and lobby views** (SPK-SCHED-010, `public_schedule`, DEC-100), **Verified** by
  `src/screens/public/__tests__/PublicScreens.test.tsx`: routes OUTSIDE the session guard
  (`src/screens/public/routes.tsx`, registered in `App.tsx`): `/lobby/:organization/:code` (the
  facility's public schedule code; advances by itself, shows when it was last updated, keeps the
  last answer in this browser while its connection is down; `?seasons=<code>,<code>` adds the
  standings of public seasons, `?rows=` and `?seconds=` change the page length and time), and
  `/public/:organization/schedule/:code`, `/public/:organization/competitions/:code`,
  `/public/:organization/seasons/:code/{fixtures,results,standings,bracket}`. Their stylesheet
  (`src/screens/public/public.css`) uses theme tokens only. Staff controls: "Public pages" on the
  competition screen and "Public schedule" in the Schedule area.
- **Not verified**: neither feature was looked at in a browser in this change; the tests render
  the screens in jsdom. The lobby display has not been tried on a wall screen.
