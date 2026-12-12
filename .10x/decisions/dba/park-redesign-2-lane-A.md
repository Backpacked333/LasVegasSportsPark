# DBA: park-redesign-2, lane A (messaging)

Every file is a new migration; no applied migration was edited.

| File                                          | Module         | What                                                                                      |
| --------------------------------------------- | -------------- | ----------------------------------------------------------------------------------------- |
| `0021_core_coach_messaging_capability.sql`    | core           | `coach_messaging` in the capability check and its applicability decision (DEC-108)        |
| `1073_communications_message_threads.sql`     | communications | `message_threads`, `thread_messages`, `thread_message_withdrawals`, `thread_read_cursors` |
| `1074_communications_thread_message_kind.sql` | communications | `thread_message` added to `notifications_kind_check`                                      |

## Rules kept

- Every table has `organization_id`; references between them are composite `(organization_id, id)`.
  A message also carries its thread's kind with a composite key to `(organization_id, id, kind)`,
  so the kind-specific checks cannot be bypassed.
- Ids are application-generated UUID v7; times are `timestamptz` from the injected clock.
- `thread_messages` and `thread_message_withdrawals` are append-only (`forbid_mutation`). A
  withdrawal is a correction row, unique per message. A thread is never deleted, and a guard
  trigger refuses a change of its kind, context or parties and a counter that moves back. A read
  cursor never moves back.
- One team thread per team entry and one direct conversation per (team entry, adult, participant):
  partial unique indexes. Only the coach side writes in a team thread, and only a direct message
  may answer a post: check constraints. Each is proven by `message-threads-schema.spec.ts`
  against the database, not only the service.
- The message body is checked 1 to 4,000 characters in the database; the policy's limit (1,000)
  is applied by the service.

## Notes for the merge

- `0021` and `1074` each replace a whole check list (capabilities; notification kinds). A parallel
  lane that widens the same list must merge both lists into the later migration.
- `message_threads.context_type` allows `team_entry` only; a session context needs a new migration
  that widens the check.
- Person ids on these tables are not rewritten by a person merge (debt, see the SDE note).
- No retention job exists: nothing is deleted until DEC-109 sets a period.
