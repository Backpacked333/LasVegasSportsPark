# Security: open-the-door

- **M1:** Node.js 22.24.0 in the image and the checks. The advisory gate reports nothing at or above
  its level. The deploy workflow still asks for both checks of the Security workflow by name.
- **M2:** ADR-010 holds the threats and the choices. The review of the built session is a release gate.
  To prove by test: no token in any storage or readable cookie; the staff origin, a foreign origin and
  a missing `Origin` are refused on all three routes; the cookie is not accepted by any other route; a
  code cannot be used twice; two tabs renew once; sign-out reaches every tab; nothing secret is logged.
- **M2 part 2 proved** the API's half (`identity/__tests__/web-session.spec.ts`,
  `identity/providers/oidc-web-sign-in.provider.spec.ts`).
- **M2 part 3 proved** the page's half in a real browser (`apps/mobile/e2e-web/session.mjs`): no token
  or code in storage, the address or a readable cookie; two tabs renew once; sign-out reaches every
  tab and holds without a connection.
- **M2 part 6 proved** (`scripts/check-customer-site.mjs`, run by `release.sh` and `deploy/rehearse.sh`): the
  API answers a browser at the app's address and refuses one from elsewhere; every header is there; the
  page names itself and the sign-in service as the only places it sends data to. The two sites cannot
  be given one name.
- **For the review (part 9):** the codes of an opened link wait in `sessionStorage` during the visit
  to the sign-in page; `localStorage` keeps a note that someone is signed in, without who; the
  account is read again after each renewal, so a tab never shows one person's screens with another
  person's session. A tab opened in the moment a first sign-in is still making its account
  finds no account and ends that sign-in: safe, but the person has to sign in again.
  The card page's way back takes the client from `X-Sportspark-Client`, which a caller can write as
  they like: it picks one of two fixed addresses and nothing else. The payment's id stands in the
  address and the history of the browser; it is no secret, and only its payer can ask about it.
  The staff address redirects links of the app: the target is fixed by a setting, only the path and the
  query go along, and a one-time code behind the `#` reaches no server. The proxy's own policy allows any
  https connection; the page's narrows it, so a changed page would lose that.
- **M2 part 9, the review** (`reviews/2026-12-27-security-review.md`): nothing critical or high; two medium
  and three low findings fixed, one low accepted (an access token outlives a sign-out by up to an hour).
  ADR-015 replaces the cookie's name and says how a session ends at a service that cannot be told to.
  The points in the paragraph above were looked at and hold.
- **Look again** when the sign-in service is chosen (DEC-018), and before the store release: the phone
  app's sign-out does not end the session at the service.
- **M2 part 8:** "Check" can only ask about a payment, never start one; the money captured was counted in every
  case. `axe-core` is a development dependency and in no build.
- **M3, what must be proved:** the desk's new read answers only holders of `enrollment.manage_basket` at that
  facility, says nothing about a person of another organization that differs from an unknown one, and holds and
  writes nothing. Typed names stay out of addresses and logs. A code on the desk's screen never lets the desk sign.
