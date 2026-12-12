# DBA: index

## Features

- `glass-demo-amendments`: `glass-demo-amendments.md`.
- `park-redesign-2`, lane B: `park-redesign-2-lane-B.md` (core 0022, facilities 0976).

## Principles (from `CLAUDE.md`)

- Applied migrations are immutable; change the schema with a new file in the module's range.
- Integrity that matters is enforced in the database, and proven by a test that the database
  refuses the violation.
