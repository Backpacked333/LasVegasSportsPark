# DBA: park-redesign-2, lane E (people and account)

Every file is a new migration; no applied migration was edited.

| File                                                  | Module         | What                                                                                                                                                      |
| ----------------------------------------------------- | -------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `0025_core_people_and_account_capabilities.sql`       | core           | `notification_topics`, `person_colours`, `care_note_flags`, `pass_symbol` in the capability check with their applicability decisions (DEC-124 to DEC-127) |
| `0182_identity_person_colour_and_care_note_flags.sql` | identity       | `persons.colour`; `person_care_notes.flag_at_check_in`                                                                                                    |
| `1077_communications_notification_settings.sql`       | communications | `notification_topic_preferences`, `notification_participant_mutes`, `notification_quiet_hours`, `delivery_preference_decisions`                           |

## Rules kept

- Every new table has `organization_id`; references to persons, facilities, notifications and
  delivery attempts are composite `(organization_id, id)`
  (`notification-settings-schema.spec.ts` "a choice cannot point at another organization's
  person or facility").
- `persons.colour` is null or one of five names (`persons_colour_check`); it rides on the person's
  existing `revision`.
- `person_care_notes.flag_at_check_in` is `not null default true`, so every existing note keeps
  flagging; a retired note cannot be changed (the table's existing rule, proven again for the flag).
- Topics that can be stored are `reminders`, `coach_requests`, `results` only: `changes` is always
  on and `new_programs` is the promotional category, so neither can be a row. One row per person
  and topic, and per person and participant; nobody mutes themself (check); one quiet-hours row
  per person, start and end minutes 0 to 1439 and different (checks).
- `delivery_preference_decisions` is append-only (`forbid_mutation`). A `held` row must be for
  `quiet_hours`, name its attempt and a release time after the decision, and is never for the
  in-app channel (checks). Partial unique indexes make each fact single under replay: one hold
  per attempt and release time, one `not_sent` per notification, recipient and channel, or per
  attempt.
- Each rule above is proven against the database, not only the service, by
  `notification-settings-schema.spec.ts` and `person-colours-and-care-flags.spec.ts`.

## Integration note

`0025` copies the two capability checks as `0023` left them and adds this lane's four ids. Core
`0024` belongs to the desk lane and was not on this branch: when both are merged, whichever of
`0024` and `0025` runs second must list the other's capability ids too, in a new migration if both
are already applied anywhere.
