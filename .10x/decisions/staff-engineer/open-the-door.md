# Staff engineer: open-the-door

- Repository scripts are plain `.mjs` in `scripts/` with a `.d.mts`, tested from
  `apps/api/src/kernel/__tests__` like `status-counts`. The gate follows that.
- The gate finds test files itself, by the folders and not by the test runners' configurations, so a
  configuration that leaves a file out is noticed.
- `pnpm test` and `pnpm verify` stay what a developer runs.
- **Browser files of the customer app** (ADR-013): a part that differs stands behind one file with a
  `.web` file beside it, and that one takes its types from the phone's (`typeof Phone`). Never
  `Platform.OS` around an import: the library would still be loaded.
- **What two screens share does not live in a screen's file.** Importing a word or a route from a screen
  loads that screen with the page. Such helpers stand beside it, in a file named after what they are.
- **Accessibility in a browser** (ADR-014): write React Native's words in the screens, not `aria-*`. A fault in how a
  browser says them belongs in `patches/`, and a new screen on the path belongs in `path.mjs`.
- **M3:** the new desk screen is a folder of small files (family, classes, basket, payment), not one of 1,300 lines.
  What both screens use stays in `features/registration-finance`; nothing is imported from the old screen.
