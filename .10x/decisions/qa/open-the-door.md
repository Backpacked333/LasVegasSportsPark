# QA: open-the-door

- **M1:** the gate was tried with whole results, a missing part, a failed part, a file run twice and
  an unknown file (`apps/api/src/kernel/__tests__/test-parts.spec.ts`), and in CI, where a cancelled
  run failed it. No test was removed or skipped.
- **Not tested:** the actions that publish images (`deploy.yml`) run at the first deployment only.
