# ADR-009: The second redesign is built on the existing screens, reads and commands

**Status:** Accepted (the product owner supplied the design and asked for it to be built, 2026-12-12)
**Date:** 2026-12-12
**Feature:** park-redesign-2
**Author:** Architect and staff engineer

## Context

On 2026-12-12 the product owner handed over a finished design for both front ends
(`docs/design/redesign-handoff/`): 33 parent-app screens, 24 staff screens, eight further staff
screens specified in words, an interaction specification per control and a phased build plan. The
owner asked for all of it to be built, with whatever backend it needs.

The designer worked from the screens and four reads, so the handoff marks most data "to build" and
proposes endpoint names. Inspection of the API on the same day (**Verified**: `docs/api/openapi.json`,
587 paths) shows that most of that data is already served under other routes: availability answers,
waitlist offers, team invitations, passes and scans, attendance observations, releases, care notes,
candidates for an unassigned slot, event move and cancel, obligations and checkouts, assessments,
incidents, maintenance tasks. The design also shows product rules nobody has decided (its own list
of eight open decisions, and others such as saved cards and one-time sign-in codes).

The same handoff had already been built once: branch `claude/funny-archimedes-nkunow` (draft pull
request 30, 2026-11-21) restructured every drawn screen and the eight specified ones on the existing
reads, added a few reads and three small tables, and left every undecided rule in its drawn
"proposed" state without backend (its READMEs list them: messaging, the tentative answer, saved
cards and instalments at pay time, slot holds, offer extension and auto-offer, players needed,
profile photos, notification categories and quiet hours, walk times and gates, receipts as
documents, the scannable code). The owner's request of 2026-12-12 comes after that work and asks
for the improvements to be implemented with the backend they need. This record therefore covers a
second pass: it starts from that branch (merged here) and builds what it left proposed.

Both apps already have the visual system the design refines (ADR-001, ADR-008): the tokens match to
within a few values, and every screen is built from `apps/mobile/src/ui` or `apps/staff/src/ui`.

## Decision

1. **Restructure in place.** Each designed screen is built by changing the existing screen that
   serves the same job, with the existing component libraries extended where a part is missing.
   There is no second component set and no parallel route tree. Screen ids from the handoff
   (`M 1b`, `S 2a`) are cited in code comments and tests next to the `SCR-` and `SPK-` ids.
2. **Real reads only.** A control reads and writes through the route that already owns the data,
   whatever name the handoff proposed. Nothing is drawn from invented data; a part whose data does
   not exist is left out or shows its pending state (§6.7), as before.
3. **New backend goes in the owning module, behind a capability switch when it is a new rule.** A
   missing read that only composes existing facts is added as a plain read. A new commitment or
   product rule (for example a tentative answer, a slot hold, a message thread, a shift swap) is a
   **Proposed** amendment: its own capability id (ADR-002), its decision record in
   `docs/package-a/decision-register.md`, off by default, turned on by the demo seed. Existing
   behaviour is unchanged while a switch is off.
4. **Providers stay ports.** Saved cards, wallet passes, text messages, sign-in codes and photo
   storage are vendor questions (DEC-018 to DEC-020, DEC-023). Where the design needs one, the code
   is written against a port with a deterministic fake adapter, or the control is hidden, as the
   handoff itself says for the wallet button. No vendor SDK is added.
5. **Client behaviour rules of the handoff become shared primitives, once per app:** optimistic
   writes with Undo (never for money), the person filter remembered per device, one toast at a
   time, sheets that lock while a payment runs, the offline banner with the time of the last good
   data, and the device queue for check-ins and attendance (the staff app already has one).
6. **Order.** The first pass's screens stay. The second pass runs as feature lanes, each a vertical
   slice (module, contracts, both clients, demo data): messaging; game answers and game day; money
   at the point of paying; desk and schedule rules; people and account. A fidelity pass against the
   boards follows the lanes. Shared generated files are regenerated when a lane is merged.

## Alternatives Considered

| Alternative                                        | Pros                              | Cons                                                                                  | Why Not                                                   |
| -------------------------------------------------- | --------------------------------- | ------------------------------------------------------------------------------------- | --------------------------------------------------------- |
| Port the HTML boards as new screens beside the old | Pixel match quickly               | Two systems; loses every state, announcement and authorization rule the screens carry | The handoff forbids it; SPK-UX-008 and -009 would regress |
| Build the handoff's proposed endpoints as drawn    | Matches the interaction spec text | Duplicates routes that exist; new writers for tables other modules own                | Breaks module ownership (§4.2)                            |
| Build every undecided rule always on               | Less code                         | Ships undecided rules to every operator                                               | Contradicts §6.7 and ADR-002                              |
| Wait for the eight open decisions before building  | Nothing built twice               | The owner asked for it now; most screens do not depend on them                        | Switches let the decided and undecided parts ship apart   |

## Consequences

### Positive

- The screens keep their tested states, accessible names, authorization and offline rules.
- An operator who accepts none of the new rules sees only the new layout.

### Negative

- Changing a screen in place means changing its tests in the same commit; the suites are large.
- Each new rule has two paths (switch on, switch off) to test.

### Risks

- A layout change could drop a state the old screen had (recovery pinned on Home, "do not pay
  again"). Mitigation: existing behaviour tests stay and are moved to the new structure, not deleted.
- Several lanes add capability ids and migrations at once. Mitigation: number ranges per lane
  (`decisions/engineering-manager/park-redesign-2.md`); the lists are reconciled at each merge.
- Nothing here is run on a phone or a facility tablet (§6.2, §6.3); a browser render is not acceptance.

## Dependencies

- ADR-001, ADR-002, ADR-008; PA-11 (DEC-107) for the tab labels the design uses.
- The handoff's open decisions: DEC-064 (tentative answer), DEC-019 (paying in the app, instalments),
  DEC-023 (pass symbol, wallet), DEC-012 and DEC-062 (messaging channels), and the new records
  each lane adds for its amendments.
