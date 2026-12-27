# Security review: the customer app in a browser (open-the-door, M2)

A release gate of ADR-010. Scope: the browser session in the API and in the page, links and their one-time
codes, the way back from the card page, how the site is served, the patch of the browser library, and
where text from people could become a script or an address. At `68f91455`, before part 9.

Method: reading and small probes by a reviewer who had not built it; then each finding was traced again
in the code, and two were settled against the public image of the proposed sign-in service. No outside service
was used. Not looked at: real services, payment webhooks and the card adapter's inside, dependency
advisories (their own check in CI), how the staff site keeps its session, TLS and DNS of a real server.

**Result: nothing critical or high. Two medium and four low findings, and one fault that would have
kept everyone out. All are fixed, except low finding 5, which is accepted.**

| #   | Weight  | Finding                                                                                                                                                                                      | What was done, and what proves it                                                                                                                                                                                                      |
| --- | ------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | Medium  | Any other address under the same domain could plant a session cookie: a parent would work in a stranger's account, or could not stay signed in                                               | The name `__Host-sportspark-session` belongs to one address (ADR-015). `identity/__tests__/web-session.spec.ts`; in three browsers `apps/mobile/e2e-web`                                                                               |
| 2   | Medium  | When the API was away, the proxy wrote whole addresses into its log, private calendar addresses among them. This was there before the browser app                                            | `deploy/Caddyfile` leaves out address and headers. `deploy/rehearse.sh` asks for a private calendar while the API is stopped and reads the log                                                                                         |
| 3   | Low     | In a tab left open, a second person who signed in after a sign-out got the first one's typed name in the waiver, and their registration choices. On a phone the same without closing the app | The page starts afresh for another person, also after a sign-out; what is remembered in memory goes with its person. `browser-session.test.ts`, `personal-memory.test.ts`                                                              |
| 4   | Low     | Signing out did not end the session at a service without a revocation address, and nobody was told. The proposed service has none                                                            | The token is used up instead, so a copy is refused (ADR-015); what cannot be ended is logged. `oidc-web-sign-in.provider.spec.ts`, and against the proposed service `e2e:sign-in`                                                      |
| 5   | Low     | An access token works until it ends, up to an hour after signing out; ADR-010 said minutes                                                                                                   | Accepted. It is only in the page's memory and gone with it, and a disabled account ends it at once. A shorter life would make each short outage of the sign-in service reach the desk. ADR-015 says so                                 |
| 6   | Low     | A sign-in answer without an ID token was accepted, so its nonce was not compared. State and PKCE still protected it                                                                          | Refused. `oidc-web-sign-in.provider.spec.ts`; the proposed service sends one                                                                                                                                                           |
| 7   | Blocker | Our own sign-in page sent its answers to the phone app's address only: nobody could have signed in to the browser app with the proposed service. It failed closed                            | Each app is named with its one address (`VITE_AUTH_APP_CLIENT_IDS`); one app's answer never goes to the other's. `AccountPage.test.tsx`, `release-settings.test.ts`, `e2e:sign-in`; `release.sh` refuses an image with another address |

Two smaller points were closed on the way:

- A page that the browser brings back whole with its back button could show the last person's records for a moment
  after another one signed in. It now asks at once whose session it is (`browser-session.test.ts`).
- A carriage return in a class's name was written into the calendar file as it stood. It is escaped now.

## What was tried and held

- The three routes refuse the staff site, a foreign page, `null` and a missing `Origin`, and any other
  client; the cookie opens no other route; a code counts once; an outage signs nobody out; the rate limit
  holds (`web-session.spec.ts`).
- The API never allows a foreign page to send cookies, and logs no cookie, body, header, query or one-time code.
- A sign-in answer without its own attempt is refused, and the way back after signing in cannot leave the app.
- Another guardian cannot ask about, close or see a payment; the client header picks one of two fixed return
  addresses and nothing else; the card page opens only at the provider's address.
- No source map is served, no other page can frame the app, answers of the API are not cached, and no
  text from a person is used as HTML or opened as an address.

## Open, not verified

- A sign-in service with pages of its own that remembers a person: the next one on a shared computer
  could be let in as the last. We ask it with `prompt=login`, which the browser sends and can leave out. The
  proposed service has no such pages, and ours keeps no session. Look again if another one is chosen (DEC-018).
- The phone app's sign-out forgets its session on the phone and does not end it at the service. The
  phone keeps it in its secure store. For the review before the store release (DEC-061).
- Nothing here ran on a real server or with the real card service.
