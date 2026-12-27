# Senior engineer: open-the-door

M1, faster checks:

- `ci.yml`: `verify` (format, lint, types), `builds`, `test-pglite` (6 parts), `test-postgres` (4),
  `test-mobile`, the three existing jobs, then `all-checks` with `if: always()`: without it a failed
  need skips the gate, and a skipped check counts as passed for branch protection.
- `fail-fast: false`: one failing part does not hide the others.
- Results: vitest `--reporter=json`, jest `--json`; kept a day as artifacts.
- Found while building: jest does not create the folder of its result file; the step does.
- Tricky: the parts run from source without a build, as the PostgreSQL job always did.
