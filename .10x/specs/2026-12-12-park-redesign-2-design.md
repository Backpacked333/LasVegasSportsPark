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

All phases of `BUILD_PLAN.md`:

| Phase | Lane   | Screens (handoff ids)                                                                                |
| ----- | ------ | ---------------------------------------------------------------------------------------------------- |
| 0     | both   | Tokens, shared primitives, offline write queue, cached reads                                         |
| 1     | parent | M 1b, 3a, 2b, 3b, 2c, 1j, 3f, 3g, 3c; child switcher and tab shell                                   |
| 2     | parent | M 1d, 3d, 1e, 2a, 1f, 4e, 1g, 2e                                                                     |
| 3     | parent | M 1h, 1i, 2d, 4d, 2f, 3e, 5c, 3h, 4a, 4b, 4c, 5a, 5b, 5d                                             |
| 4     | staff  | Shell, S 1a, 3a, 1d, 3h                                                                              |
| 5     | staff  | S 2a, 3c, 3d, 4a, 4c, 4b                                                                             |
| 6     | staff  | S 1b, 3e, 2b, 5a, 3b, 1c, 3f, 2c                                                                     |
| 7     | staff  | S 2d, 3g, 4d, 5c, 5b, 4e                                                                             |
| 8     | staff  | Coach week, lineup, live game, team messages, referee home and report, field crew, maintenance board |

Out of scope, as the handoff says: the screens it lists under "Not yet specified", M 1a (today's
Home, shown for comparison) and M 1c (a variant not recommended).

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

Two lanes change `apps/mobile` and `apps/staff` separately. Shared primitives named in phase 0 are
added to `apps/mobile/src/ui` and `apps/staff/src/ui`. Backend additions follow the command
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

| Handoff question                                    | Default built                                                                                        |
| --------------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| "Maybe" as an answer (DEC-064)                      | Built behind a capability switch; off, the control shows Going and Not going only                    |
| Instalment plans on fees                            | The existing `installments` capability; the plan choice shows only when the price rule allows it     |
| Wallet passes (DEC-023)                             | Hidden, as the handoff says; no vendor SDK                                                           |
| Offer a waitlist place to the next family by itself | A facility setting behind a capability switch, off by default                                        |
| Slot holds and prices on the staff side             | Holds behind a capability switch; prices only where the API states them                              |
| Players needed per game                             | A number on the fixture specification; "Enough to play" is hidden until it is set                    |
| One icon set for both apps                          | Each app keeps its set for now (**Pending decision**): changing it is a pure asset swap              |
| A messaging API                                     | Threads behind a capability switch, in-app only; text-message fallback waits for DEC-020 and DEC-062 |
