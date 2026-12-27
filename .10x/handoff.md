# Handoff

## Open the door (`open-the-door`, branch `claude/peaceful-albattani-7k5n37`)

- **State:** M1 is complete (`e33fc353`). M2 is designed: ADR-010, and nine parts in
  `decisions/engineering-manager/open-the-door.md`. All nine are built and off
  (`CUSTOMER_WEB`): the session in the API and in the app, a class that opens from its address,
  what differs in a browser, the way back from the card page, and serving it at its own address with
  the links and the switch (ADR-012), the size of the page (ADR-013), and the whole path in three engines
  with keyboard and accessibility checks (ADR-014). The security review and the quality report are in
  `reviews/`; what they changed is ADR-015. **Next: M3, the desk**: ADR-016, nine parts in the same plan, tricky points in
  `decisions/senior-engineer/open-the-door.md`. Part 1 (the plan) is done.
- **Opening the browser app:** step 11a of `docs/runbooks/launch.md`. **When it breaks:** `docs/runbooks/alerts.md`.
- **Another sign-in service** (DEC-018): run `pnpm --filter @sportspark/staff e2e:sign-in` against it first.
- **A new icon** in the customer app needs `python3 scripts/web-fonts.py` in `apps/mobile`; a test says so.
- **Rehearse the server on your own machine:** the commands are at the top of `deploy/rehearse.sh`.
- **Decided by the owner, 2026-12-27:** launch before new features; the customer app also ships in a
  browser (changes SPK-UX-001).
- **Tricky parts of M2:** `decisions/senior-engineer/open-the-door.md`; what must be proved:
  `decisions/security/open-the-door.md`.
- Measured on 2026-12-27: a class opened from a link loads 427 KB of scripts and 131 KB of fonts (1,032 KB
  and 1.4 MB before); CI 15
  minutes (72 before).

---

## Park redesign 2 (`park-redesign-2`, branch `claude/sweet-cray-b1ffp3`)

### For whoever continues

- The design: `docs/design/redesign-handoff/` (text). The HTML boards came with the owner's handoff
  archive and are not in the repository.
- The rules for building from it: ADR-009; the specification in `specs/`; lanes and number ranges
  in `decisions/engineering-manager/park-redesign-2.md`; approach in
  `decisions/senior-engineer/park-redesign-2.md`.
- The first pass (every screen, on the existing API) is draft pull request 30, merged into this
  branch; its state per screen is in the two app READMEs.
- What the second pass builds, rule by rule: `docs/design/park-redesign-2.md`. Update its rows
  with each lane.
- Two demos can run on one machine: `DEMO_PORT_OFFSET=100 pnpm demo --fresh --web`.

---

## Customer app redesign (`customer-redesign`, branch `claude/jolly-johnson-gd61vv`)

### For the product owner

- **See it**: `pnpm demo --fresh --web`, then `pnpm --filter @sportspark/mobile screenshots --label
<name>` for every screen in both themes at two phone sizes (a browser render, not a phone).
- **Decide**: PA-11 / DEC-107 (tab labels Explore, Calendar, You; the vocabulary; codes in "Details
  for support"); the visual system is ADR-008 (**Proposed**). Open values are listed in
  `docs/package-a/customer-visual-system.md`, section 4.
- **Check on phones** before release: VoiceOver and TalkBack, the largest text sizes, glass,
  haptics, sheets and the native pickers. None of it was run on a device.

### For whoever continues

- The system and its rules: `apps/mobile/README.md` ("Visual system", "Conventions for screen
  builders") and `docs/package-a/customer-visual-system.md`.
- What the finish pass changed and why: `decisions/sde/customer-redesign.md`; the test approach:
  `decisions/qa/customer-redesign.md`.
- Known follow-ups (**Proposed**): move the paged lists inside card sections to `Screen` list mode;
  ask the API to state the facility zone on money and pass records.

---

## Feature `glass-demo-amendments`

Feature `glass-demo-amendments` is complete on branch `claude/jolly-johnson-gd61vv` (draft pull
request 21).

## For the product owner

- **Try it**: `pnpm install && pnpm demo --fresh`, then open the address it prints and pick a role.
  The public standings, schedule and lobby links it prints need no sign-in. `--mobile` also starts
  the customer app (development build only).
- **Decide**: each of the ten features is a Proposed amendment behind its own switch, with its open
  values listed as Pending decision in the module READMEs (DEC-095 to DEC-104). Nothing is on in a
  real organization until it is turned on.
- **Check on phones** before release: the customer app was not run on a device.

## For whoever continues

- What was built, per track: `decisions/sde/track-a.md` to `track-h.md`; the whole in
  `decisions/sde/glass-demo-amendments.md`.
- Schema changes: `decisions/dba/glass-demo-amendments.md`.
- Reviews and their resolutions: `reviews/2026-11-14-qa-report.md`,
  `reviews/2026-11-14-security-review.md`; summaries in `decisions/qa` and `decisions/security`.
- Deploy and operations: `decisions/devops/glass-demo-amendments.md` (`TRUST_PROXY`, migration
  0525's check on existing data, rollback), `decisions/sre/glass-demo-amendments.md`.
- Known gaps worth a next piece of work: the transfer screens cannot pick a tier, days or uniform
  size (the API instruction is shown instead); no screen converts a trial; two desk users can each
  enter up to their ceiling on one sale; contact invitations to a rental roster are not matched to
  a verified contact; the staff queue across offerings (`GET /v1/waitlist-queue`) is still closed
  to the front desk.
