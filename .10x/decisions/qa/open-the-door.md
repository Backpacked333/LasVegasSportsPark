# QA: open-the-door

- **M1:** the gate was tried with whole results, a missing part, a failed part, a file run twice and
  an unknown file (`apps/api/src/kernel/__tests__/test-parts.spec.ts`), and in CI, where a cancelled
  run failed it. No test was removed or skipped.
- **Not tested:** the actions that publish images (`deploy.yml`) run at the first deployment only.
- **M2 part 7:** `e2e:web` measures a class in a new browser (427 KB of scripts, 131 KB of fonts) and opens a
  screen whose file is slow, gone and out of reach. Unit tests: `MissingPart`, `SuspenseFallback`,
  `web-fonts` (every icon the code names is in the small font). The browser files for movement and sheets
  run in the rehearsal only, because the unit tests run the phone's.
- **Measured once, not a check:** 2.95 seconds until a class can be read, with a slowed processor and
  connection on one machine. **Not verified** on a phone.
