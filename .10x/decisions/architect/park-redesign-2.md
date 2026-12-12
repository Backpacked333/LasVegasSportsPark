# Architecture: park-redesign-2

Decision record: ADR-009.

- **Screens change in place**; libraries are extended (`apps/mobile/src/ui`, `apps/staff/src/ui`).
- **Data:** the owning module's existing routes first; a composing read where a screen would
  otherwise make many requests; a capability-gated command for a new rule.
- **Parent app state:** the person filter is a device preference (like the theme) provided at the
  root and read by Home, Calendar and Explore; an answer, a payment or a signature invalidates the
  queries the other screens read, so Home, Calendar, the pass and You agree without a refresh.
- **Optimistic writes:** one helper per app wraps a command with apply, undo window and revert;
  payment commands never use it.
- **Offline:** reads from the query cache with the banner's time; writes disabled with a reason,
  except staff check-ins and attendance, which use the staff app's existing device queue.
- **Demo dataset:** extended through module services so the designed states exist (ADR-007).
- **Failure modes kept from the current screens:** payment recovery pinned first on Home, "do not
  pay again" for unknown outcomes, protected records read as not available.
- **Second pass:** vertical feature lanes on top of the first pass's screens; the first pass's
  `proposed.ts` switches (parent app) and purple pending controls (staff) are replaced by capability
  reads from `GET /v1/me/permissions` as each rule gains its backend.
