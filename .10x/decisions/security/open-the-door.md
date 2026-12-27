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
- **For the review (part 9):** the codes of an opened link wait in `sessionStorage` during the visit
  to the sign-in page; `localStorage` keeps a note that someone is signed in, without who; the
  account is read again after each renewal, so a tab never shows one person's screens with another
  person's session. A tab opened in the moment a first sign-in is still making its account
  finds no account and ends that sign-in: safe, but the person has to sign in again.
  The card page's way back takes the client from `X-Sportspark-Client`, which a caller can write as
  they like: it picks one of two fixed addresses and nothing else. The payment's id stands in the
  address and the history of the browser; it is no secret, and only its payer can ask about it.
