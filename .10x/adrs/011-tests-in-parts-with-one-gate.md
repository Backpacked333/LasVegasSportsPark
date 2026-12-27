# ADR-011: The test suite runs in parts, and one check proves it was whole

**Status:** Accepted (part of the specification the product owner approved on 2026-12-27)
**Date:** 2026-12-27
**Feature:** open-the-door (M1)
**Author:** Architect and staff engineer

(ADR-010 is kept for the browser session of milestone M2.)

## Context

A pull request waited 72 minutes for its checks. Of these, 61 were one step, `pnpm test`: 755 vitest
files on PGlite (58 minutes) and then 221 jest suites (3 minutes). The PostgreSQL job ran the same
in 36. The machines have four processors and vitest already uses them, so only more machines help.
The repository is public, so parallel jobs cost nothing more; about twenty run at once.

The deploy workflow lets a commit into production by the **names** of its checks.

## Decision

1. The vitest suite runs in 6 parts on PGlite and 4 on PostgreSQL, by vitest's own `--shard`. The
   split is by a hash of the file name: nobody keeps a list.
2. The customer app's jest suite, which uses no database, runs once in a job of its own.
3. Formatting, lint and types are one job; the generated files, builds and exports another.
4. Every part writes its results. The job **All checks** fails unless every job succeeded and the
   parts together ran every test file in the repository exactly once per database
   (`scripts/check-test-parts.mjs`).
5. The deploy workflow asks for "All checks" and the two checks of the Security workflow.

## Alternatives Considered

| Alternative                                  | Pros                | Cons                                            | Why Not                                   |
| -------------------------------------------- | ------------------- | ----------------------------------------------- | ----------------------------------------- |
| PostgreSQL on pull requests only             | Halves the work     | Drops the default mode developers use           | The approved specification keeps both     |
| The slow suite nightly                       | Fast pull requests  | A fault is found after the merge                | Same                                      |
| One larger machine                           | No change of layout | Costs money; the suite does not scale perfectly | Parallel jobs are free here               |
| Parts by module                              | Readable names      | Uneven, and a new module can be forgotten       | The hash needs no care and spreads evenly |
| Branch protection and deploy name every part | No gate job         | Changing the number of parts blocks releases    | One name that stays                       |

## Consequences

### Positive

- By the timings of 2026-12-24 the slowest part takes about 12 minutes; the server rehearsal (14)
  becomes the longest check.
- A part that silently ran nothing, or a test file outside every configuration, is now a failure.

### Negative

- More jobs to read; a failing test is in one of ten parts.
- About twenty jobs per pull request: a second one at the same time waits for free machines.

### Risks

- Parts grow uneven as tests are added: raise the numbers in `ci.yml` (the gate reads no count).
- A renamed job would block a release: `test-parts.spec.ts` compares the names in the two workflows.

## Dependencies

- vitest `--shard` and its JSON reporter; jest `--json`.
