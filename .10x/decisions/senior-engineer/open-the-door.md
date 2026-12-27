# Senior engineer: open-the-door

M1, faster checks:

- `ci.yml`: `verify` (format, lint, types), `builds`, `test-pglite` (6 parts), `test-postgres` (4),
  `test-mobile`, the three existing jobs, then `all-checks` with `if: always()`: without it a failed
  need skips the gate, and a skipped check counts as passed for branch protection.
- `fail-fast: false`: one failing part does not hide the others.
- Results: vitest `--reporter=json`, jest `--json`; kept a day as artifacts.
- Found while building: jest does not create the folder of its result file; the step does.
- Tricky: the parts run from source without a build, as the PostgreSQL job always did.

M2, the tricky parts:

- **Where the code goes:** the routes belong to identity (`modules/identity/web-session/`), the port
  beside the kernel's identity provider. `packages/api-client/src/oidc.ts` splits: starting and
  checking the answer stay in the client, the exchange gets a server-side twin; one set of test
  vectors for both.
- **`Origin`:** compared as a whole string with `CUSTOMER_WEB_ORIGIN`. Missing is refused.
- **`RefreshingSessionStore`** expects a refresh token in the session. The browser store renews
  through the API instead, with the same rules: one at a time, an outage changes nothing.
- **Reload while signed in:** every screen waits for the first renewal before it decides that nobody
  is signed in; otherwise each reload flashes the sign-in page.
- **The preview** (demo, screenshots) keeps its storage. The release export must not contain it; the
  marker check runs on the web export too.
- **Card return:** the payment records which client started it. The return page reads that, never an
  address from the request.

M3, the tricky parts:

- **The read** asks catalog for the open classes of a facility in one page (a new method of its lookup port,
  with the next session and whether choices exist), then runs `RegistrationEvaluator.evaluate` for each person
  and kind. Policies repeat between classes: read each version once per request. Places come from the pools in
  one query. A class whose registration opens tomorrow is not in it.
- **"Already in":** the same check as the command (`findEquivalentActive`), so the list never offers what the
  basket refuses.
- **Kinds of registration:** one possible kind is taken silently. The words for several belong to the screen.
  `create_team_entry`, rentals and parties stay out, as on the old screen.
- **The household adult:** when a child is found first, the household's adult is taken; with two, the screen
  asks. Somebody without a household is shown alone, with "New child".
- **Payment:** hold, price and take money are three commands and three keys. After a hold that worked and a
  price that did not, "try again" starts at the price. `useSameRequest` and `outcomePending` stay the only way
  to send money again.
- **Which tests first:** the cases of `AssistedRegistrationScreen.test.tsx` and `AssistedRegistrationExtras.test.tsx`
  are copied to the new screen before it takes the address; each is ticked or explained.
- **The waiver code** for a parent without an account is the claim code the record already gives; for one who
  has an account a new link target opens the forms. A code is made only when staff ask for it.
