# ADR-015: The session cookie belongs to one address, and signing out makes a copy worthless

**Status:** Proposed (within the direction the product owner approved with the specification on
2026-12-27)
**Date:** 2026-12-27
**Feature:** open-the-door (M2, part 9)
**Author:** Security engineer and architect

Replaces item 2 of ADR-010 (the cookie's name and path), its rejected alternative "`__Host-` name with
`Path=/`", and what it says about a refresh token at sign-out. The rest of ADR-010 stands. What is
described here is built; **Verified** marks what a check of every pull request proves.

## Context

The security review of the built session (`reviews/2026-12-27-security-review.md`) found two places where
ADR-010 was wrong.

- **A neighbor could sign a family in as somebody else.** Any address under the facility's domain can
  set a cookie for the whole domain. The name `__Secure-sportspark-session` allowed that. A fault in the
  facility's marketing site was enough to put a stranger's session into a parent's browser; the parent
  would then have entered children's records into the stranger's account. `Origin` does not help: the
  request comes from our own page. ADR-010 said that both sites are ours. The domain has more than two.
- **Signing out did not end the session at the service.** The API called the service's revocation
  address. The proposed service has none, and refuses an app's token on its own sign-out call
  (**Verified** on 2026-12-27 against its public image). A copy of the cookie would have worked for as long
  as the service keeps an unused session.

## Decision

1. **The cookie is `__Host-sportspark-session` with `Path=/`.** A browser accepts that name only from
   this exact address, over an encrypted connection and without a `Domain`. Everything else stays:
   `HttpOnly`, `Secure`, `SameSite=Strict`, the three routes as its only readers.
2. **The proxy hands cookies to those three routes only** and drops them from every other call to the
   API, because `Path=/` makes the browser send them everywhere.
3. **Without a revocation address the API uses the token up:** it renews twice and throws the answers
   away. The service takes each token once, but goes on accepting the last one before the current; after
   two renewals the copy is refused, and using it ends the whole session. A service that hands back the
   same token cannot be treated like this; the API then logs `session_not_ended`.
4. **An answer without an ID token is no sign-in:** the nonce cannot be compared.

## Alternatives Considered

| Alternative                                          | Pros                         | Cons                                                          | Why Not                                     |
| ---------------------------------------------------- | ---------------------------- | ------------------------------------------------------------- | ------------------------------------------- |
| Keep the name; sign the cookie's value               | The cookie travels less      | A neighbor can still plant a whole cookie the API once signed | Does not close it                           |
| Bind the cookie to a value the page keeps            | Works with any name          | A second secret in storage, and a rule for when it is lost    | More to get wrong                           |
| The facility promises to have no other address there | Nothing to build             | Nobody can keep that promise for years                        | The marketing site is likely there already  |
| End the session with the service's administrator key | Ends it at once, for certain | A key to every account on the server, and one vendor's call   | ADR-010 and the documents forbid such a key |
| Leave it: a copy lives until the service forgets it  | Nothing to build             | "Sign out" on a shared computer would not mean it             | Not what the button says                    |

## Consequences

### Positive

- No other address can start, replace or hide a family's session.
- Signing out holds against a copy, with a service that offers revocation and with one that does not.

### Negative

- The browser sends the cookie with every file it asks this address for. The proxy writes no access log and
  no headers into its other log (**Verified**, `deploy/rehearse.sh`).
- Signing out costs two calls instead of one with such a service. The page waits four seconds at most.

### Risks

| Risk                                                 | What is done                                                                |
| ---------------------------------------------------- | --------------------------------------------------------------------------- |
| An access token outlives the sign-out, up to an hour | It is only in the page's memory; an account that is disabled ends it now    |
| A service that treats renewed tokens in another way  | `e2e:sign-in` proves it against the proposed service; its warning is logged |

## Dependencies

- DEC-018: a new choice of service runs `pnpm --filter @sportspark/staff e2e:sign-in` against it.
