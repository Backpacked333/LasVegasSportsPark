# Staff engineer: park-redesign-2

- **Conventions unchanged:** CLAUDE.md; the parent app's "Conventions for screen builders"
  (`apps/mobile/README.md`); the staff README's glass rules.
- **Tokens:** the handoff's values go into `apps/mobile/src/ui/theme.ts` and
  `apps/staff/src/ui/styles.css`; a difference from today's value is changed there, never in a
  screen. Person colours come from one helper per app, keyed by person id, with the name always shown.
- **Copy guard** (`apps/mobile/src/copy`) stays at zero exceptions.
- **Cross-lane files:** capability list, core migration that widens the capability checks,
  `docs/package-a/decision-register.md`, `proposed-specification-amendments.md`,
  `docs/api/openapi.json`, the generated client. Lanes may change them; they are reconciled and
  regenerated at merge (`node scripts/regenerate-registrations.mjs`, `pnpm openapi`,
  `pnpm api-client:generate`).
- **Tests move with the code:** a behaviour test is rewritten for the new structure in the same
  commit, never deleted to make a layout pass.
- **Second pass:** a lane removes a "proposed" presentation only together with the command that
  makes it real and the capability gate around it; with the switch off the control is absent or
  shows the plain pending state, never the purple mock.
