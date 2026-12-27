# Security: open-the-door

- **M1:** Node.js 22.24.0 in the image and the checks. The advisory gate reports nothing at or above
  its level. The deploy workflow still asks for both checks of the Security workflow by name.
- **M2:** ADR-010 holds the threats and the choices. The review of the built session is a release gate.
  To prove by test: no token in any storage or readable cookie; the staff origin, a foreign origin and
  a missing `Origin` are refused on all three routes; the cookie is not accepted by any other route; a
  code cannot be used twice; two tabs renew once; sign-out reaches every tab; nothing secret is logged.
- **M2 part 2 proved** the API's half (`identity/__tests__/web-session.spec.ts`,
  `identity/providers/oidc-web-sign-in.provider.spec.ts`). Open until part 3: storage, two tabs,
  sign-out in every tab.
