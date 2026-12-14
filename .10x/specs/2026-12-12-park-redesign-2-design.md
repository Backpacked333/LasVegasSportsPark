# Park redesign 2: parent app and staff app (design)

**Feature:** `park-redesign-2` · **Date:** 2026-12-12 · **Decision record:** ADR-009

## Source and approval

The design is the product owner's handoff of 2026-12-12, kept in `docs/design/redesign-handoff/`
(`README.md` tokens and global behaviour, `SCREENS.md` inventory, `INTERACTIONS.md` per-control
behaviour, `BUILD_PLAN.md` phases). The owner supplied it as the design to build and asked for all
of it, including backend, without further review rounds; that request stands as the approval of
this specification. Questions the handoff leaves open are listed at the end, each with the default
taken here.

## Goal

Parents see today first and act in place (answer, pay, sign, show the pass) without leaving Home.
Staff see what blocks the next hour and fix it where it is shown. Direction: refine the existing
visual system (ADR-008 classic theme and Legends, ADR-001 glass), not a new brand.

## Scope

The first pass (draft pull request 30, merged into this branch) built every screen of
`BUILD_PLAN.md` phases 0 to 8 on the existing reads; its state per screen is in the two app READMEs.
This second pass builds what that pass left in the drawn "proposed" state or did not build, in five
feature lanes, then checks every screen against its board:

| Lane | What it builds                                                                                                                                                                                                                           |
| ---- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A    | Messaging: a parent and a coach about an event, a team thread with private replies, the staff side (M 4d, M 1i, S 8.4)                                                                                                                   |
| B    | Game answers and game day: the tentative answer, players needed and "Enough to play", the coach on an activity, gates and walk times, adding to the device calendar (M 1b, 1i, 1h, 3d, 1g)                                               |
| C    | Money at the point of paying: saved payment methods behind the payments port, instalments chosen by the customer, a pay link, receipts and the yearly summary as documents (M 2b, 3b, 4a, 4b; S 4a, 5a)                                  |
| D    | Desk and schedule rules: slot holds, extending an offer, offering the next family by itself, the contact log, "not coming" from the desk, dragging on Today's board (S 2b, 5a, 2c, 2a, 1a)                                               |
| E    | People and account: profile photos, a child's colour, notification categories, per-child mute and quiet hours, the care-note flag choice, the scannable pass code and brightness, per-tab stacks (M 3e, 3h, 4c, 5c, 1j, shell; S 2d, 3g) |
| F    | Fidelity: each screen beside its board at the board's frame size, differences fixed (both apps)                                                                                                                                          |

Out of scope, as the handoff says: the screens it lists under "Not yet specified", M 1a and M 1c.
Left as the first pass decided, each for a stated reason: wallet passes (a vendor question,
DEC-023), one-time sign-in codes outside demo builds (DEC-018), text messages (DEC-020, DEC-062),
assigning an official without their acceptance (§4.8), the desk tablet PIN kept on the device, the
weather cancellation's delayed send, voice notes.

## Rules every screen follows

- ADR-009: change the existing screen; read and write through the routes that own the data; new
  rules behind capability switches; providers behind ports.
- Handoff global behaviour: optimistic writes with a 5 s Undo, never for money; skeletons in the
  final layout; plain-sentence errors with the code in the support fold (PA-11 keeps codes out of
  the main text in the parent app); the offline banner with the time of the last good data; one
  toast at a time; sheets lock while processing; 44 px targets (52 to 56 px at the desk tablet);
  status as glyph and word; facility time.
- The repository's rules (CLAUDE.md, SPK-UX-008, SPK-UX-009, §6.7): every state defined, every
  result announced, no colour literal outside the theme files, documentation states what is
  verified, proposed and pending.

## Architecture in one paragraph

Each lane is a vertical slice in its own checkout. Backend additions follow the command
pattern in the owning module with contracts in `packages/contracts`, migrations in the module's
range and the generated client refreshed. The demo dataset gains what the designed screens need to
be seen (a parent with two children, a game today, a fee due, a form to sign, an offer, issues on
Today) through the modules' own services (ADR-007).

## Testing

Jest (parent app) and Vitest (staff, API) as today: each changed screen keeps its behaviour tests,
moved to the new structure; each new requirement and screen id gets a named test; each new
integrity rule a database-level test. The browser previews (`pnpm demo --web`, the screenshot
harness, the staff dev server) are used to compare each screen with its board. Nothing is run on
devices in this repository (§6.2, §6.3).

## Open questions and the defaults taken

Every new rule is a **Proposed** amendment behind its own capability switch (off by default, on in
the demo), with a decision record naming who decides.

| Handoff question                                    | Default built                                                                                     |
| --------------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| "Maybe" as an answer (DEC-064)                      | Lane B: the tentative answer end to end; with the switch off only Going and Not going are offered |
| Instalment plans on fees                            | Lane C: the plan choice shows only when the price rule allows it (`installments` capability)      |
| Wallet passes (DEC-023)                             | Hidden; no vendor SDK                                                                             |
| Offer a waitlist place to the next family by itself | Lane D: a setting per organization, off by default                                                |
| Slot holds and prices on the staff side             | Lane D: holds kept by the server; prices only where the API states them                           |
| Players needed per game                             | Lane B: a number on the division's fixture specification; hidden until it is set                  |
| One icon set for both apps                          | Each app keeps its set (**Pending decision**)                                                     |
| A messaging API                                     | Lane A: in-app threads; the text-message fallback waits for DEC-020 and DEC-062                   |
