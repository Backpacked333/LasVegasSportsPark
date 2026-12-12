# DBA: index

## Features

- `glass-demo-amendments`: `glass-demo-amendments.md`.
- `park-redesign-2`, lane A: `park-redesign-2-lane-A.md` (core 0021, communications 1073, 1074).
- `park-redesign-2`, lane B: `park-redesign-2-lane-B.md` (core 0022, facilities 0976). Each
  core capability migration of this feature lists every earlier id as well (0022 carries 0021's
  `coach_messaging`).
- `park-redesign-2`, lane D: `park-redesign-2-lane-D.md` (core 0024, scheduling 0310, enrollment
  0532, support 1181, entry 0881). 0024 was written without lane C's 0023 on the branch.

## Principles (from `CLAUDE.md`)

- Applied migrations are immutable; change the schema with a new file in the module's range.
- Integrity that matters is enforced in the database, and proven by a test that the database
  refuses the violation.
