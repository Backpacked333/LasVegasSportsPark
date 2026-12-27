# SDE: open-the-door

## M1, built

- **Checks in parts** (ADR-011, pull request 37): 15 minutes from the first job to "All checks" on
  2026-12-27, against 72 before. The gate counted 756 vitest files on each database and 221 jest
  suites.
- **Workflow actions** on their current major versions (pull request 37).
- **23 minor and patch updates**, and Node.js 22.24.0 with jsdom 31. The pinned Node.js 22.22.0 was
  behind on security releases.

## M2, built

- **Part 2, the API's browser session** (ADR-010): `POST /v1/web-session`, `POST /v1/web-session/renew`
  and `DELETE /v1/web-session` in identity, the port `WEB_SIGN_IN_PROVIDER` with its adapter for any
  OpenID Connect service and a fake. Off unless `CUSTOMER_WEB=on`; no migration, no dependency.
  - Only the service's refusal ends a session. Our own wrong settings there (`invalid_client`) read
    as an outage, so a typing mistake signs nobody out.
  - Two cookies of our name count as none: a neighboring address can add one.
  - The stand-in sign-in service of the tests now binds codes and refresh tokens to the client they
    were issued to, as RFC 6749 asks.
- **Part 3, sign-in and session in the app** (ADR-010): `apps/mobile/src/session/browser/`, the
  browser sign-in view, storage for a release build and `export:web`. No dependency added. The
  rehearsal in a real browser (`e2e:web`, CI job `e2e-app-web`) found what the unit tests had not:
  - A device with a wrong clock renewed too early and ended a sign-in that was still being made. The
    end of a token is now measured from the answer's `Date`, and a session without an account waits.
  - The router wrote the sign-in code back into the address. It is told to forget it.
  - A new parent lost the class they came for. Account setup now leads back to it.
- **Part 4, a class by its address and what a browser cannot do:** `apps/mobile/src/links/share-sheet`,
  `useShare` and `save-file` (each with its browser file), one column on a computer, tab names. The
  rehearsal runs on the demo's classes. No dependency added. What it found in the browser:
  - "Share" did nothing on a computer: there is no share sheet, and the refusal was dropped. Every
    share now copies instead, and says so.
  - On a computer the photo of a class filled the window and pushed its dates off the screen.
  - An invitation link would have read as damaged, because only the phone reads the part after `#`.
  - Every tab was called "Sportspark".
- **Part 5, back from the card page:** a payment records the client it was started with
  (`payment_attempts.started_from`, migration 0621), and `paymentReturnUrl` picks the phone app's or
  the browser app's address by it. In a browser the card page opens in the same tab
  (`cards/hosted-page.web.ts`) and `PaymentReturnScreen` asks the API before it goes on. The
  rehearsal has a stand-in for the card service and saves a card. No dependency added.
- **Part 6, serving it** (ADR-012): the Dockerfile's `customer` stage, `deploy/customer-web/{on,off}.caddy`,
  `scripts/check-customer-site.mjs`, the refusals in `release.sh`, `SPORTSPARK_ENV=browser` and
  `build-browser-app.mjs`. Links in messages and emails lead to the browser app while it is on
  (`browserAppAddress` in the kernel's settings is the one place that says so). The confirmation offers
  the store app on a phone. The browser rehearsal now sends the server's security headers and fails when
  a browser refuses something because of them. No dependency and no migration added.
- **Part 7, its size** (ADR-013): `asyncRoutes`, browser files for `moving`, `sheet-native`,
  `SwipeAction` and `font-assets`, about fifteen helpers moved out of large screens without a change to
  what they do, `.br` files and first files in `build-browser-app.mjs`, `MissingPart` and
  `SuspenseFallback`. No dependency added; the font script needs `fonttools` on the machine of whoever
  runs it. What the rehearsal found:
  - The first small icon font lacked `location_on`: some icons have a second name, which is no icon's
    own in the font. The script now reads the words from the font, and checks its own result.
  - A screen that failed to load took the whole app with it, and the address went back to the first
    page. The failure is now held by the screen's place.

- **M2 part 8, the whole path (ADR-014).** `e2e-web/path.mjs` walks it in three engines. What the walk found
  and is now put right:
  - The browser said none of the states and hints the screens hold, and the space bar pressed no
    checkbox. The library that draws them is patched.
  - Home offered "Pay $96" for a class that had been paid a minute before, when the browser was closed on
    the card page. It says "Check" now, on phones too.
  - A payment opened again within a minute told its payer to enter the card. The step now asks the
    provider unless this page started the payment itself.
  - When the provider gave no answer, the API said "enter your card" as if nothing had been paid. It says
    503 now, and the app offers to ask again and nothing else.
  - A child added from "Who's playing?" had to be ticked once more. A date is entered in a date field.
  - In a low or enlarged window the sign-in button was below the picture.

- **M2 part 9, the review's findings and the watch.** The cookie is `__Host-`, a session is used up where
  the service cannot end it (ADR-015), the sign-in page of our own knows both apps by their one address,
  the proxy logs no address, what is remembered in memory goes with its person
  (`apps/mobile/src/session/personal-memory.ts`: anything new of that kind registers there), and the watch
  looks at `WATCH_APP_URL`. No dependency and no migration. What the runs found:
  - The proposed service publishes no address that ends a session, and goes on accepting the last token
    before the current one: one renewal at sign-out would have proved nothing.
  - A step of the server rehearsal sent its own test alert into the inbox that the next step reads.

## Deviations from the specification

- **Part 5:** the address the browser comes back to names the payment by its id, so the way back also
  works in another tab (a bank's app may open one). A whole payment, and closing the browser on the
  card page, run in unit tests and, since part 8, in three browser engines.
- **Part 4:** a class that is not available leads to the open ones with a button; it does not list
  them on the same page. The app says "activity", as it does everywhere.
- **Part 8:** the way with the keyboard ends at the reserved place, because the card page is the
  provider's own. The checks with a real screen reader and on a phone are left to the pilot.
- **Part 8, left as it is:** after signing, the waiver's sheet stays open and says so; a class says "Mia is
  already in" while her place is only in the cart.
- **Not taken from the grouped update (35):** React, React Native and their packages. Expo 57 names
  their versions and the app is on them; React Native 0.89 is not among them. `dependabot.yml` now
  leaves these packages alone.
- **Wait for the Expo upgrade after the pilot:** jest 30 (14; `jest-expo` 57 brings jest 29),
  `react-router` 8 (17; needs React 19.2.7, Expo 57 names 19.2.3) and React Native Testing Library
  14 (18; another renderer, for all 221 suites).
- **Waits for Node.js 26:** its types (15). The types follow the release that runs.

## Learnt

- `@tanstack/react-query` 5.108 can deliver two answers in one render. A test that looks for text in
  the moment between them fails; look for the element that is meant.
- NestJS 12.7 hands the filters a body parser's refusal inside an `HttpException`, with the original
  as its cause. The error filter reads the cause, so a client still gets `body_too_large` with the
  limit, and not a retry it can never win.
- PGlite 0.6 returns rows without `order by` in another order: a test that checks an order asks for
  one.
