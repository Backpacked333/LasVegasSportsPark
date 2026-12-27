# ADR-013: What a browser loads before it shows a class

**Status:** Proposed (within the direction the product owner approved with the specification on
2026-12-27)
**Date:** 2026-12-27
**Feature:** open-the-door (M2, part 7)
**Author:** Architect, staff engineer and senior engineer

What is described here is built. **Verified** marks what a check of every pull request proves; the
time on a phone is measured on this machine only.

## Context

- A family opens a class from a link, often on a phone away from home. The specification (section 3.6)
  allows 500 KB of compressed scripts for it, and 3 seconds until it can be read on a mid-range phone
  on 4G.
- The first export was one file of 1,032 KB, with every screen in it. On top of that came 1.4 MB of fonts
  that must be there before a word is shown: the icon font holds some 4,000 icons, and the app names 180
  words of it.
- The parts that make a phone feel right (gestures, sheets, movement on the drawing thread) are large, and
  a browser does the same with what it has.
- On a phone everything comes with the app. Nothing here may change what a phone gets.

## Decision

1. **Each screen is loaded when it is first opened** (`asyncRoutes` of the router, on for the browser's
   release build only). Small helpers that other screens borrowed from a large screen's file live in files
   of their own, or that screen would be loaded with them.
2. **The large phone parts stay behind three small files with a browser file beside each:**
   `src/ui/moving`, `src/ui/sheet-native` and `src/ui/SwipeAction`. Screens use the same components on
   both; no screen is written twice.
3. **The browser has its own font files** (`assets/fonts`, made by `scripts/web-fonts.py` and kept in the
   repository): the text fonts whole, the icon font with the icons the code names.
4. **Compression happens once, in the build.** Beside each script stands its `.br` file, made with the
   highest setting, and the proxy sends that one. This needs Caddy 2.11: version 2.10 answers such a file
   with 206 (a part) instead of 200, and a browser may then load it again at every visit. The page asks at once for the fonts and for the frame
   around each screen.
5. **A screen that is not there yet, or never comes, says so in its own place.** The router's empty stand-in
   is replaced by the app's loading state (`metro.config.js`). When a file does not come, the page asks the
   site for it: a 404 means that a release took its place ("A new version is ready"), anything else that
   the connection failed. The address stays the screen's own, so a reload opens it.
6. **The numbers are checks.** `e2e:web` opens a class in a new browser and fails above 500 KB of scripts or
   200 KB of fonts. `check-customer-site.mjs` fails a release whose scripts are not sent as `.br`.

## Result

| What a class opened from a link loads | Before   | Now    |
| ------------------------------------- | -------- | ------ |
| Scripts, compressed                   | 1,032 KB | 427 KB |
| Fonts                                 | 1.4 MB   | 131 KB |

**Verified** for the sizes, in every pull request. The time until the class could be read was 2.95 seconds
once, in Chromium on this machine with a processor slowed four times and a 9 Mbit/s connection with 170 ms
of delay; at 1.6 Mbit/s it was 4.9 seconds. **Not verified** on a phone or on a server: that is measured on
the staging address (specification, section 3.6).

## Alternatives Considered

| Alternative                                     | Pros                         | Cons                                                                  | Why Not                                                       |
| ----------------------------------------------- | ---------------------------- | --------------------------------------------------------------------- | ------------------------------------------------------------- |
| Pages apart, and nothing else                   | No code of our own           | 0.80 MB: the shared part held the phone's gestures and half the forms | Misses the budget                                             |
| A second set of components for the browser      | The smallest pages           | Every change made and tested twice; the two drift apart               | The three files give enough                                   |
| The bundler's experimental removal of dead code | A switch                     | Marked unstable; little gained when tried                             | Risk without a gain                                           |
| Icons as drawings (SVG)                         | Only those used, no font     | Every icon of the app changes, on phones too                          | The small font needs no change to a screen                    |
| A font made at every build                      | Never out of date            | A Python tool in the image build                                      | A test notices a new icon just as well                        |
| The proxy compresses at each visit (as so far)  | Nothing to build             | The entry alone is 60 KB larger, and work at every visit              | The build can take the time a visitor cannot                  |
| Old files stay on the server after a release    | An open page needs no reload | Files of several releases in one image, and a rule to remove them     | One reload after a release is small; the registration is kept |

## Consequences

### Positive

- A class costs less than half of what it did, and the second screen a few KB.
- A page that was open during a release tells its reader what to do, instead of staying empty.

### Negative

- A new icon needs `python3 scripts/web-fonts.py` once, by the person who adds it. The test says so.
- The three browser files have to offer what their phone files offer. Their types are taken from the phone
  files, so a difference fails the type check.
- The first visit to each screen waits a moment.

### Risks

- A library that finds its way into the shared part makes every page larger: the check fails and prints
  the number.
- A new version of the router may move the file that is replaced: a unit test and the rehearsal notice.
- A reload after a release needs the new page, which is never kept by the browser (ADR-012).

## Dependencies

- ADR-012 (how the files are served), ADR-008 (the visual system the fonts and movement belong to).
- The time on a real phone needs the staging address, and that needs the owner's items (specification,
  section 8).
