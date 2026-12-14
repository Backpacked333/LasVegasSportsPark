# Implementation: park-redesign-2, lane F (fidelity against the boards), 2026-12-12

Plan: `.10x/decisions/engineering-manager/park-redesign-2.md`. State per screen:
`docs/design/park-redesign-2.md`, lane F. No backend, migration, capability or decision record:
layout, order, wording and styling only. Nothing here changes what a command does, who may do it,
or a money rule.

## How the comparison was made

- The demo in the browser preview (`DEMO_PORT_OFFSET=600 pnpm demo --fresh --web`). Parent app:
  `apps/mobile/scripts/screenshots.mjs` at 390×844 (classic; Legends for 1b, 5a and 1g). Staff app:
  Playwright signing in by role at 1440×900, 1180×820 and 390×844.
- Each capture beside its board on one contact sheet, scaled so the phone frames have the same
  width (the board images draw a 390-point phone in about 370 pixels). Board images and contact
  sheets stay outside the repository.
- A browser render is not native or facility acceptance (§6.2, §6.3).

## What was changed, and why

1. **Parent screenshot harness** (`8774e60b`): follows the redesigned flows, names each capture by
   board id, lists what the demo data cannot reach as skipped (3c, 3g, 4e; 3b with
   `--dev-payments` only). README section updated.
2. **Home, Explore, Calendar, Inbox** (`2bbd32b0`): first-screen content and order as on the
   boards (M 1b, 1d, 1h, 2d).
3. **Welcome and code** (M 5a, 5b): the title bar is gone. The welcome step sets a transparent
   header through the screen's navigation (null outside a navigator, so the tests that render the
   flow alone still run) and keeps the back arrow when there is somewhere to go back to; the code
   and family steps hide the header and draw their own back, as before. The field's hint is the
   phone number only; the label above it still says "Phone or email".
4. **Register · Done** (M 1g): "Add to phone", the board's words, opens the unchanged "Add to
   calendar" sheet. "Add to calendar" wrapped to two lines in the half-width button. The
   confirmation leaves out "Updated just now" through the existing `hideUpdated` of
   `QueryBoundary` (the data-age line stays wherever the page is offline or stale).
5. **Message the coach** (M 4d): quick replies scroll in one row instead of wrapping.
6. **Today on a phone** (S 1d): `PHONE_ISSUES = 2` issues before "Show all N", so the tiles and
   the field board are on the first screen; the order of issues is unchanged. The compact field
   board, which lists only spaces in use or needing a hand, says "All N spaces are free and ready."
   when that is none of them, instead of an empty card. With one facility there is no switcher
   (shell row 3); on a phone the menu group named nothing and showed an empty pill, so it names
   the facility, cut with an ellipsis. The demo banner is one row on a phone: its two details are
   visually hidden there but stay in the text (demo builds only).
7. **Consistency**: a turned-off waitlist offer rule (lane D) read "switched off"; every other
   switch in both apps reads "turned off" (`turnedOffLabel`, `CapabilityGate`, `StateView`). The
   staff avatar and placement column colours were literals in two screens; they are identity
   tokens (`--identity-1` to `--identity-8`, `--identity-none`, `--on-identity`) in
   `apps/staff/src/ui/styles.css`. The parent app has no colour outside its theme files; its copy
   guard keeps zero exceptions.

## Seen and left, with the reason

- **M 1i Game day**: under the board's sections the first pass's game details follow. For a
  parent not on the roster, "Your availability" says "You are not on this game's roster…" right
  under "Is Maya going?". The sections carry SPK-CAP-002, SPK-RESULT-001 and dispute rules with
  their tests; hiding the viewer's own answer when a child's is offered is a product choice for
  the owner, not a fidelity fix.
- **"Updated …" under titles** (You, Payments, Calendar, Receipt): the boards never show it; it
  is the data age every list and record carries (SPK-UX-008, §4.15). Kept.
- **M 1b Home**: one line for a schedule change sits above the hero; the board has none. Kept as
  the previous step left it: a material change must be seen (SPK-COMMS-005).
- **M 4b Receipt**: the provider's raw reference where the board shows a short one; the API has no
  short reference.
- **S 1d**: the Legends toggle shares the phone header with Live, so a long facility name is cut
  short ("Devel…" in the demo). Moving the toggle is a shell change for the owner.
- **Proposed tags still in place** where their decision is open: Apple and Google sign-in
  (DEC-018), in-app payment (DEC-019), extras on Options (no API), Manage plan and documents while
  their switches are off (DEC-117, DEC-118). The inline "proposed" markers in the staff app use
  several class names (`team-proposed`, `desk-proposed`, `crew-proposed`, `coach-tag`,
  `proposed-tag`) with the same glyph and tone; one shared component would be tidier. Not done:
  each sits in another lane's screen and its tests.
- **Other lanes' parent screens** (not edited): M 4c and 5c show "Proposed" for quiet hours and
  check-in flags (lane E is building them); M 3e and 3h show initials where the boards show photos
  (lane E); M 1j matched in structure.

## What a board shows that no read supports

- Walk times between spaces on the Calendar's back-to-back line (M 1h): the sentence names the
  places only.
- "usually replies in 2 h" on the coach's thread (M 4d), and the coach's photo.
- The "In short" summary over a form's text (M 2c).
- A short receipt reference such as "LV-8Q2K-7731" (M 4b).
- "Arrive by 8:40" on Home's hero (M 1b): an arrival time is POL-046, pending.

## Not compared (remaining)

M 3c, 3g, 4e and 3b (not reachable with the demo in one browser); staff S 3a to 3h, 4a to 4d, 5a
and 5c (time). S 2a (another lane's) was captured but not compared in detail.
