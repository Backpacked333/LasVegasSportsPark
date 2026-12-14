# Data: park-redesign-2, lane B (game answers and game day), 2026-12-12

## Migrations

- `0022_core_game_answer_capabilities.sql` (core, lane B's number): widens the two capability
  checks with `tentative_rsvp` and `enough_to_play`, as 0020 did for its ids. Lists are made
  cumulative when the lanes merge (0021 to 0025 apply in order).
- `0976_facilities_wayfinding.sql` (facilities): `facility_gates`, `space_gates`, `walk_times`.
- Not used: 0306 to 0309 (scheduling), 0476 to 0479 (competition), 0977 and 0978 (facilities).

## Why no competition migration

"Players needed" reads `rule_sets.content -> forfeit.minimumPlayersToStart` of the season's rule
set. Rule sets are immutable versions, so the number a game is compared with is the one of the
version its season points at; no column, no backfill, no second source.

## Integrity of the wayfinding tables (each proven by a database-level test)

| Rule                                            | Constraint                                                                                                                                  |
| ----------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| One gate per name in a facility                 | unique index on `(organization_id, facility_id, lower(btrim(name)))`                                                                        |
| A pin is on the globe; a name is not empty      | checks on latitude, longitude and name                                                                                                      |
| A space is reached through one gate             | `unique (organization_id, resource_id)` on `space_gates`                                                                                    |
| A gate, a space and a walk are of one facility  | composite keys `(organization_id, facility_id, id)` to `resources` and `facility_gates`                                                     |
| A walk has exactly one origin                   | check `walk_times_one_origin`                                                                                                               |
| A pair of spaces has one record, read both ways | check `walk_times_ordered_spaces` (`from_resource_id < to_resource_id`) and a partial unique index on the pair; the service orders the pair |
| One walk per gate and space                     | partial unique index                                                                                                                        |
| Minutes are whole, 1 to 120                     | check                                                                                                                                       |

Tests: `apps/api/src/modules/facilities/__tests__/wayfinding.spec.ts`, the three "refuses ..."
tests insert directly and expect the database to refuse.

## Choices

- `numeric(9,6)` for a pin: about 11 cm, exact, no floating comparison.
- Gates are removed with their links and walk times in one transaction (`ON DELETE` is not used:
  the service deletes explicitly so the audit record can say how many went). Editable rows carry
  `revision`; these are not append-only facts, so no `forbid_mutation` trigger.
- References to scheduling's `resources` are foreign keys only; facilities never writes that
  table and reads names through `ResourcesService`.
- Read volume: one read per facility per screen over small tables. Two plain indexes beside the
  ones the constraints create: `space_gates (organization_id, gate_id)` for removing a gate, and
  `walk_times (organization_id, facility_id)` for the facility's read.
