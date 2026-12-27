# DBA: index

## Features

- `glass-demo-amendments`: `glass-demo-amendments.md`.
- `park-redesign-2`, lane A: `park-redesign-2-lane-A.md` (core 0021, communications 1073, 1074).
- `park-redesign-2`, lane B: `park-redesign-2-lane-B.md` (core 0022, facilities 0976). Each
  core capability migration of this feature lists every earlier id as well (0022 carries 0021's
  `coach_messaging`).
- `park-redesign-2`, lane C: `park-redesign-2-lane-C.md` (core 0023, finance 0698, 0699).
- `park-redesign-2`, lane D: `park-redesign-2-lane-D.md` (core 0024, scheduling 0310, enrollment
  0532, support 1181, entry 0881). 0024 was made cumulative with 0023 when the lanes merged.
- `park-redesign-2`, lane E: `park-redesign-2-lane-E.md` (core 0025, identity 0182, communications
  1077). 0025 was made cumulative with 0024 when the lanes merged.
- `open-the-door`: finance 0621 (`payment_attempts.started_from`: `app` or `browser`, written once).
  0621 to 0679 are free in finance's range; 0680 to 0699 are used.

## Principles (from `CLAUDE.md`)

- Applied migrations are immutable; change the schema with a new file in the module's range.
- Integrity that matters is enforced in the database, and proven by a test that the database
  refuses the violation.
