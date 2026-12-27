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

## Deviations from the specification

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
