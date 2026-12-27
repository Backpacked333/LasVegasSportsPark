# ADR-012: The browser app has its own address and comes with the web image

**Status:** Proposed (the product owner approved the direction with the specification on 2026-12-27;
the security review of the built code is a release gate)
**Date:** 2026-12-27
**Feature:** open-the-door (M2, part 6)
**Author:** Architect, staff engineer, security engineer and DevOps engineer

What is described here is built. **Verified** marks what `deploy/rehearse.sh` proves with the real
images on one machine; nothing runs on a public server yet.

## Context

- A family's session is a cookie that the browser sends to `/v1/web-session` on the app's own address
  (ADR-010). Staff keep their session on theirs. On one address a fault in either site could read the
  other's.
- One server runs three images from one commit, and `release.sh` replaces them together. A page and
  an API of different commits have to be made to fit; these never meet.
- What the browser app is built with (its client id, the park's documents) is fixed when it is built.
  Whether it opens is a setting (`CUSTOMER_WEB`, DEC-133, **Pending decision**).
- Links in messages, the page a phone shows without the app (`/link`) and the return from the card
  page already exist, and lead to the app only.

## Decision

1. **Two addresses.** The browser app is at `CUSTOMER_WEB_ORIGIN`, a name of its own such as
   `play.example.org`. `release.sh` refuses the staff site's name there.
2. **One image.** The `web` image holds the staff site in `/srv/staff` and the browser app in
   `/srv/customer`. A build without `SPORTSPARK_WEB_CLIENT_ID` leaves the second folder empty and takes
   no longer than before.
3. **One switch.** `CUSTOMER_WEB` chooses between two small files of the proxy
   (`deploy/customer-web/on.caddy`, `off.caddy`) and is the setting the API reads. Turning it off is a
   changed line and one run of `release.sh`, with no build.
4. **The API is at both addresses under `/v1`,** so the browser app asks its own address, the cookie
   stays first-party, and no origin is let in from outside.
5. **Links lead to the browser app while it is on:** messages say "Open it" and go to its `/link/`;
   the staff address redirects its `/link` there; `/v1/open`, for links already sent, offers both ways.
   An invitation's code stays behind the `#`, which no server sees.
6. **The page narrows its own policy.** The proxy's header allows any `https:` connection, because it
   does not know the sign-in service; the built page names that service and itself, and a browser
   keeps to both.
7. **A release proves it.** Before anything is replaced, the client id in the image must equal
   `AUTH_CUSTOMER_WEB_CLIENT_ID`. Afterwards `check-customer-site.mjs` visits the address: headers,
   page, links, missing files, the page about deleting an account, and that the API answers a browser
   from there and refuses one from elsewhere. Going back to a release without the browser app is
   allowed, with a warning.

## Alternatives Considered

| Alternative                         | Pros                         | Cons                                                                               | Why Not                                           |
| ----------------------------------- | ---------------------------- | ---------------------------------------------------------------------------------- | ------------------------------------------------- |
| One address, the app under a path   | One name, one certificate    | Both sessions share an origin: a fault in one site reads the other                 | Families' and staff's sessions must be apart      |
| A fourth image for the browser app  | Built and replaced by itself | Another image to build, pin, pull and go back to; can come from another commit     | Nothing here needs its own pace                   |
| A static host outside the server    | Near every visitor           | A vendor to choose, and either cookies between sites or a second proxy for the API | §5.2: no vendor; the cookie must stay first-party |
| Always serve it, switch in the page | No proxy files               | A closed app would be on the web, and its sign-in would fail in front of families  | Closed must mean absent                           |

## Consequences

### Positive

- One release, one rollback, one place for the headers.
- Closed means that the address does not exist.

### Negative

- The operator points a second name at the server and registers a second client at the sign-in
  service.
- A build with the browser app takes about a minute longer.
- A changed client id or privacy address needs a new build.

### Risks

- The setting and the build disagree: `release.sh` compares them first.
- While the switch is off, links go to the page as before. Links sent while it was on lead to an address
  that is gone after it is turned off. Turning it off for good is therefore announced, or the address
  kept as a redirect.
- The health watch looks at the staff address only. A fault in the second name alone (its DNS record,
  its certificate) is found by the next release, not by the watch. To be solved before the app opens
  (M2, part 9).

## Dependencies

- ADR-010 (the session), DEC-018 (the sign-in service), DEC-133 (whether it opens).
- The size of the page and the tests of the whole path follow in parts 7 and 8.
