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
- **M2 part 8** (`e2e-web/path.mjs`, in Chromium, WebKit and Firefox): with the keyboard alone from the link
  to a reserved place; by card declined, abandoned, paid without an answer, and paid with the browser
  closed, with the number of captures counted at the stand-in each time; the calendar file; and on
  every screen the accessibility checker (WCAG 2.0 to 2.2, A and AA) and a 320 point window. The desk
  reservation charges nothing.
- **Not verified:** a real screen reader, a phone, the provider's real page. On Home, three controls have a
  spoken name that leaves out words that are shown (WCAG 2.5.3); Home is not on the path.
- **M2 part 9** (report `reviews/2026-12-27-qa-report.md`): `e2e:sign-in` signs in to the browser app too,
  against the proposed service's software, and shows that a copied session is refused after a sign-out.
  `deploy/rehearse.sh` refuses a sign-in page with another address, asks the watch about the second address and
  reads the proxy's log while the API is away.
