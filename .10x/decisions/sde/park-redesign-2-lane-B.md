# Implementation: park-redesign-2, lane B (game answers and game day), 2026-12-12

Plan and number ranges: `.10x/decisions/engineering-manager/park-redesign-2.md`. State per rule:
`docs/design/park-redesign-2.md`, lane B. Branch cut from `main`, fast-forwarded to the first pass
(`claude/sweet-cray-b1ffp3`) before any change, because the first pass's screens were not on `main`.

## What was built, and the choices made

1. **Players needed and "Enough to play"** (PA-15, SPK-CAP-006, DEC-112; switch `enough_to_play`).
   - The number is the season rule set's `forfeit.minimumPlayersToStart`, not a new column. The
     design spec said "a number on the fixture specification"; the competition model already holds
     "players needed to start" on the rule set, with the league manager's authority, immutable
     versions and a staff form. A second number per game would have two sources for one rule. The
     per-game number is left as an open value of DEC-112.
   - Read-side switch: off, the reads carry `playersNeeded: null` and both clients are unchanged.
     No command reads the number; readiness and forfeits are untouched.
2. **"Maybe"** (PA-14, DEC-064; switch `tentative_rsvp`).
   - The API refuses only a _new_ tentative answer while off. An existing one may be saved again
     and changed, and always reads. No migration of answers.
   - Behaviour change to state plainly: before core migration 0022 every organization accepted
     tentative answers; now the switch is off by default. Three existing suites turn it on.
   - Clients ask `GET /v1/me/permissions`; the `maybeAnswer` and `playersNeeded` switches left
     `apps/mobile/src/features/home/proposed.ts`. The staff app only reads answers.
3. **Coach on an activity** (workforce `GET /v1/offerings/{id}/coaches`).
   - Hosted in workforce because assignments are its tables; the offering's visibility is asked of
     catalog's service and the team link of competition's services. No new action: the read is
     allowed exactly where the activity page is, for a signed-in person.
   - Name and session count only; no coach person id leaves, so the read cannot be used to look a
     coach up elsewhere. A team is listed only for the reader's own people.
4. **Gates and walk times** (facilities, migration 0976; action `facilities.manage_wayfinding`).
   - Recorded facts, no switch. Gates are deleted, not retired: a removed gate has no history a
     customer could still be shown, and the audit record keeps who removed what.
   - A non-maintainer's read lists only spaces with something recorded, never the inventory.
   - The parent app matches a game by space id and a session by its place label (the calendar
     item has no space id). Debt for the enrollment module: carry the session's space ids on
     `FamilyCalendarItem`, then drop label matching.
   - "Arrive by" is not shown: POL-046 has no store and no approved content.
5. **Add to calendar** (mobile only).
   - The existing private calendar feed, opened by its link (`webcal:`, then the plain link). No
     dependency, no API change. One feed for the family; never a second beside an active one.
   - Rejected: sharing the calendar file as text (the first pass on a phone: it shares text, it
     adds nothing to a calendar); an API-served file per registration (a second token-bearing
     route for what the feed already does, and a copy that goes stale).
   - Not verified on a device: how each calendar app answers the link.

## Demo dataset

`apps/api/src/dev/demo/wayfinding.ts` (new stage), the futsal clinic's coach in
`parent-register.ts`, and the two front-desk sessions now labelled with their spaces' names
(`front-desk.ts`) so today's back-to-back shows its walk. Asserted in
`apps/api/src/dev/__tests__/seed-demo.spec.ts`.

## Found while running the demo

- Two demos started at the same time from two worktrees share the bundler's cache: the parent
  preview on this lane's port was built with the other demo's API address and accounts. The
  screenshots for this lane were taken by sending the preview's requests to this lane's API. Worth
  a separate fix in `scripts/demo.mjs` (a cache directory per port offset).
