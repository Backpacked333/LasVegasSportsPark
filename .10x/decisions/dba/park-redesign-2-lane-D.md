# Data: park-redesign-2, lane D (desk and schedule rules), 2026-12-12

## Migrations

- `0024_core_desk_schedule_capabilities.sql` (core, lane D's number): widens the two capability
  checks with `slot_holds`, `waitlist_offer_rules`, `contact_log` and `expected_absence`. It lists
  every id that existed on this branch when written (through 0022) plus these four. Lane C's 0023
  is not on this branch: the lists are made cumulative when the lanes merge.
- `0310_scheduling_slot_holds.sql`: `slot_holds`; `reservation_units` may belong to a hold.
- `0532_enrollment_waitlist_offer_rules.sql`: two columns on `waitlist_offers`;
  `waitlist_settings`.
- `1181_support_contact_log.sql`: `contact_log_entries` (append-only).
- `0881_entry_expected_absences.sql`: `expected_absences` (append-only).
- Not used: 0311 to 0313 (scheduling), 0533 to 0535 (enrollment), 0882 and 0883 (entry).

## Integrity (each proven by a test in which the database refuses the violation)

| Rule                                                                                   | Constraint                                                                                                                                                                                 | Test                                                                     |
| -------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------ |
| A hold never overlaps a reservation or another hold on a shared conflict unit          | `reservation_units_no_overlap` (migration 0300), which hold rows share                                                                                                                     | `slot-holds.spec.ts` "§4.7 invariant 4: the database itself rejects ..." |
| A unit row has exactly one owner, an event's reservation or a hold                     | check `reservation_units_one_owner`                                                                                                                                                        | the same test                                                            |
| A hold's space is of its facility; its holder is a person of the organization          | composite keys to `resources` and `persons`                                                                                                                                                | by construction; the service tests                                       |
| A hold ends once, and a consumed hold names what consumed it                           | checks `slot_holds_end_fact`, `slot_holds_consumed_names_record`                                                                                                                           | the same spec                                                            |
| An offer's extension count and minutes agree                                           | check `waitlist_offers_extension_shape`                                                                                                                                                    | `waitlist-offer-rules.spec.ts`                                           |
| One place is never offered twice                                                       | existing `waitlist_offers_hold_idx`, `waitlist_offers_open_idx`, `capacity_pools_within_capacity`                                                                                          | `waitlist-offer-rules.spec.ts`, direct statements                        |
| A contact entry is never changed or removed; one retraction per entry                  | `forbid_mutation` trigger; unique `contact_log_one_retraction_idx`; checks `contact_log_kind_shape`, `contact_log_subject_whole`                                                           | `contact-log.spec.ts`                                                    |
| A "not coming" chain is linear, about one person and one activity, and never rewritten | `forbid_mutation`; unique `expected_absences_one_chain_idx` and `expected_absences_linear_idx`; composite key `expected_absences_chain_same_subject`; check `expected_absences_kind_shape` | `expected-absences.spec.ts`                                              |

`forbid_mutation` raises SQLSTATE 23001; the tests assert that code.

## Choices

- **Holds reuse `reservation_units`.** `reservation_id` and `event_id` became nullable and
  `slot_hold_id`, `hold_expires_at` were added. One constraint guards bookings and holds, at the
  cost of a wider table. The constraint cannot see the clock, so a writer deletes lapsed hold rows
  on the units it is about to take, inside its own transaction, before inserting.
- **`waitlist_settings` has one row per organization**, created on first change. No row means
  automatic offers are on, which is the behaviour before the migration; nothing is backfilled.
- **The contact log and expected absences carry no free text** and are append-only: a correction
  is a new row that references the one it corrects (`corrects_id`).
- **Concurrency.** The hold race, the offer-extension race and the two append-only chains were run
  under PostgreSQL (`TEST_DATABASE_URL`) as well as PGlite.

## Retention

None set for the two new logs (open under DEC-122 and DEC-123, with DEC-012).
