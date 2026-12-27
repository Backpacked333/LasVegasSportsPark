# ADR-010: A family's browser session is kept in a cookie no script can read

**Status:** Proposed (the product owner approved the direction with the specification on 2026-12-27;
the security review of the built code is a release gate). Item 2 is replaced by ADR-015
**Date:** 2026-12-27
**Feature:** open-the-door (M2)
**Author:** Architect, staff engineer and security engineer

Nothing described as a decision here is built. **Verified** marks what was read in the code on
`e33fc353`.

## Context

The customer app will also ship in a browser (amendment PA-23). A parent's session opens children's
records, so where the browser keeps it decides what a fault on the page can cost.

- The app signs in with the authorization code flow and PKCE. A phone keeps the refresh token in its
  secure store; a browser has none. The web build keeps the whole session in `sessionStorage`, marked
  as a preview, and the release check refuses it (**Verified**: `secure-session-store.web.ts`,
  `check-release-bundle.mjs`).
- The sign-in service accepts a refresh token once; a second use ends the session.
- The API reads bearer tokens and no cookies (**Verified**), so no foreign page can act for a
  signed-in person today. That must stay true.
- Families and staff get addresses under one domain. A browser counts these as the same site.

## Decision

1. **The API finishes the sign-in, not the page.** The page starts it as a full-page visit with
   state, PKCE verifier and nonce kept in `sessionStorage` for that attempt. Back on `/sign-in` it
   checks the state and sends code, verifier and nonce to `POST /v1/web-session`. The API exchanges
   them at the token endpoint and checks the nonce. The refresh token never reaches a script. This is
   stricter than section 3.4 of the specification, where the page received it once.
2. **The cookie:** `__Secure-sportspark-session`, `HttpOnly`, `Secure`, `SameSite=Strict`,
   `Path=/v1/web-session`, no `Domain`. It holds the refresh token and whether to stay signed in.
   Without "Keep me signed in on this device" it is a session cookie; with it, it lasts 30 days from
   the last renewal (proposed; DEC-134).
3. **Three routes, the only readers of the cookie:**

   | Route                        | Does                                                        | Answers                                  |
   | ---------------------------- | ----------------------------------------------------------- | ---------------------------------------- |
   | `POST /v1/web-session`       | Exchanges the code, sets the cookie                         | Access token, its expiry                 |
   | `POST /v1/web-session/renew` | Renews at the sign-in service, replaces the cookie          | Access token, its expiry; 401 when ended |
   | `DELETE /v1/web-session`     | Revokes at the sign-in service if it can, clears the cookie | 204, also without a session              |

   Each needs the exact `Origin` of the customer site and the client header, which another origin
   cannot send without a permission this API does not give. Each has the rate limit of public routes.

4. **Every other route stays as it is:** bearer token only. The access token is in memory and gone
   with the page; a reload renews.
5. **One renewal at a time** across tabs, under the browser's named lock; the others receive the
   token by `BroadcastChannel`. Where the lock is missing, one tab renews at its own risk of a new
   sign-in.
6. **An outage is not a sign-out.** When the sign-in service does not answer, the cookie stays and
   the page says it will try again. Only its refusal ends the session.
7. **Off by default.** The routes answer 404 unless `CUSTOMER_WEB=on`, which needs
   `CUSTOMER_WEB_ORIGIN` and `AUTH_CUSTOMER_WEB_CLIENT_ID`; the process refuses to start with one
   missing. The client id is the browser app's own, so its sessions can be ended apart from the
   phones'.
8. **The sign-in service is a port** with a fake that succeeds, refuses, times out and sees a token
   twice (§5.2). It is called outside any database transaction. Nothing is stored in the database.
   Code, verifier, tokens and cookie are never logged.

## Alternatives Considered

| Alternative                                 | Pros                            | Cons                                                                   | Why Not                                               |
| ------------------------------------------- | ------------------------------- | ---------------------------------------------------------------------- | ----------------------------------------------------- |
| `sessionStorage`, as the staff site         | Exists                          | A code by email for every new tab; a script can read the refresh token | Wrong for a parent who opens a link once a week       |
| `localStorage`                              | Simple; stays signed in         | A lasting key to a family's records for any script                     | The cost of one fault is too high                     |
| The page receives the token, then stores it | Smaller change in the API       | The refresh token passes through the page once                         | The exchange in the API costs little more             |
| A session table and an opaque cookie        | Can be listed and ended by us   | A second session store beside the sign-in service, with its own expiry | Not needed for the pilot; can replace the value later |
| A cookie for every request                  | No token in the page at all     | Every command of the API needs protection against foreign pages        | Changes the guard of 683 paths for one client         |
| `__Host-` name with `Path=/`                | A sibling address cannot set it | The key travels with every request, also to the static files           | `Origin` and `Path` cover it; both sites are ours     |

## Consequences

### Positive

- A script on the page can never read the lasting key; a stolen access token ends within minutes.
- Phones, staff and every existing route are untouched.

### Negative

- The API now depends on the sign-in service's token endpoint for browser sign-in and renewal, not
  only on its published keys. When that service is down, open pages work until their token lapses.
- A script running on the page can still act while the page is open. The content policy
  (`script-src 'self'`), no foreign scripts and the size of the bundle's dependencies stay the first
  defence.

### Risks

| Risk                                                          | What is done                                                             |
| ------------------------------------------------------------- | ------------------------------------------------------------------------ |
| A renewal's answer is lost and the old token was already used | The parent signs in again and lands on the same step; no data is lost    |
| Blocked cookies                                               | Works until the page closes or the token lapses, and says so             |
| A shared computer                                             | "Keep me signed in" starts unticked; sign-in asks who it is every time   |
| The staff address is under the same domain                    | `Origin` is compared exactly, not by site; a test sends the staff origin |

## Dependencies

- DEC-018 (the sign-in service: it must offer PKCE and refresh tokens to a public browser client),
  DEC-021 (the domain), DEC-133, DEC-134.
- Constrains: no page of the customer site may load a script from another origin.
