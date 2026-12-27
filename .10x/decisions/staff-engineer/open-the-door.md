# Staff engineer: open-the-door

- Repository scripts are plain `.mjs` in `scripts/` with a `.d.mts`, tested from
  `apps/api/src/kernel/__tests__` like `status-counts`. The gate follows that.
- The gate finds test files itself, by the folders and not by the test runners' configurations, so a
  configuration that leaves a file out is noticed.
- `pnpm test` and `pnpm verify` stay what a developer runs.
