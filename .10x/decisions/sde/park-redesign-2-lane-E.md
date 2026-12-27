# SDE: park-redesign-2, lane E (people and account)

Feature: `park-redesign-2` · Amendments PA-20 (SPK-COMMS-011), PA-21 (SPK-IAM-008, SPK-IAM-009)
and PA-22 (SPK-ENTRY-010), all **Proposed** · Capabilities `notification_topics` (DEC-124),
`person_colours` (DEC-125), `care_note_flags` (DEC-126), `pass_symbol` (DEC-127). Unused from the
lane's ranges: DEC-128 (reserved for profile photos, not built), identity migrations 0183 to 0185,
communications 1078 and 1079, entry 0884 to 0886.

## What was built

- **Notification topics, mute, quiet hours (communications):** `NotificationSettingsService`
  (`getMine`, `updateMine`, `rulingFor`), `GET`/`PATCH /v1/me/notification-settings`, the ruling
  in `NotificationsService.dispatch`, the re-check in `DeliveryWorker` and
  `DeliveryRetryService`, `preferenceDecisions` on the deliveries read. Parent app M 4c.
- **A person's colour (identity):** `colour` on create, update, the person, the names read and the
  `displayNames` port; entry's attendance names carry it. Parent app M 3e and M 3h
  (`PersonColourPicker`), `personColorSlots` with chosen colours; staff `person-colours.tsx`
  feeding `Avatar`.
- **Which care notes flag (identity, entry):** `flagAtCheckIn` when recording,
  `POST /v1/care-notes/{id}/check-in-flag`, flagged-only scan notes and coach flags. Parent app
  M 5c; staff S 2a, S 2d detail marks and the lookup card.
- **The pass symbol (parent app):** `src/screens/pass/qr-code.ts` and `PassCard`.

## Decisions taken here

1. **The in-app notice is never withheld or delayed.** SPK-COMMS-007 and the database
   (migration 1000) require an operational notice to have an in-app record. Topics, mutes and
   quiet hours act on push, email and text only.
2. **Only notices with a switchable topic are affected.** Changes, cancellations and every kind
   outside the topic map always pass. A new notice kind is unaffected until someone maps it.
3. **A mute needs every subject muted.** A notice about two children still arrives when one is
   muted; the recipient is never muted about themself.
4. **`new_programs` is not stored twice.** It reads and writes the promotional rows; switching it
   on restores the policy's default promotional channels.
5. **`CHANNEL_DISABLED` is reused** for an attempt suppressed at the hand-off; the precise reason
   is the `delivery_preference_decisions` fact. No new failure code.
6. **The API returns a stored colour whether or not the switch is on; the clients use it only
   when it is on.** Turning the switch off therefore restores derived colours without losing what
   families chose.
7. **Staff colour lookup is a store, not a prop.** About thirty call sites pass `personKey` to
   `Avatar`; the store reads the colours of the ids on screen in one names read. The coach's list
   hands colours over from the attendance read, because a coach may not read person names.
8. **A coach's audited read still returns unflagged notes**, marked. Only the unasked-for flag is
   withheld. A child with no flagged note shows no control on the tile.
9. **A small QR encoder in the app, no dependency.** Byte mode, level M, versions 1 to 6. Checked
   module for module against an independent encoder for 172 texts in all 8 masks, and read back
   by an independent decoder for 312 texts, outside the repository; in the repository by fixtures
   and by a decoder written in the test.
10. **The switch for the symbol is remembered with the stored pass**, so the symbol shows offline.
11. **Brightness is not built.** It needs a native module (and a new native build); none added.
12. **Requirement id SPK-ENTRY-010** was used for the pass symbol, leaving SPK-ENTRY-009 to the
    desk lane; renumber at integration if that lane did not use it.

## Not built, and why

- **Profile photos.** Left in the first-pass state (initials everywhere, "Photo: Proposed"). The
  API has no image decoder to validate and re-encode an upload by content, no media port, and the
  parent app has no picker module; a slice without those would serve bytes it had not checked.
- **Each tab keeps its own stack.** Changes route paths that deep links and navigation tests name;
  see `docs/design/park-redesign-2.md`, lane E.
- **A staff screen for delivery decisions**, and **a staff control to change a note's flag**.

## Changed outside the lane's modules and screens

`packages/contracts/src/capabilities.ts`, `packages/api-client/src/capabilities.ts`, core
migration 0025; `packages/contracts/src/api/entry.ts` (optional `colour` on two attendance
schemas) and `apps/api/src/modules/entry/services/attendance.service.ts` (`nameFields`);
`apps/staff/src/providers/AppProviders.tsx` (mounts `PersonColoursProvider`),
`apps/staff/src/ui/Avatar.tsx`; `apps/mobile/src/ui/person-colors.ts`,
`src/features/home/household.ts`, `src/features/today/queries.ts`, two test fixtures (`colour`);
`apps/api/src/dev/seed-demo.ts` and its spec (one sign-in per account in the spec's helper, since
the token route is rate limited); `apps/api/src/modules/identity/__tests__/person-reads.spec.ts`
(the names read now has `colour`); generated `docs/api/openapi.json`,
`packages/api-client/src/generated/paths.ts`, `docs/package-a/permission-matrix.generated.md`,
`packages/contracts/src/api/index.ts`, `packages/db/src/schema/index.ts`.
