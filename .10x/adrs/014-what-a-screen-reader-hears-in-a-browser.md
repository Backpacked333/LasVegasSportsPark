# ADR-014: What a screen reader hears, and which keys work, in a browser

**Status:** Proposed (within the direction the product owner approved with the specification on
2026-12-27)
**Date:** 2026-12-27
**Feature:** open-the-door (M2, part 8)
**Author:** Architect, staff engineer and QA

What is described here is built. **Verified** marks what a check of every pull request proves.

## Context

- The specification (section 3.6) asks for WCAG 2.2 AA from the link to the confirmation, with a keyboard
  and with a screen reader.
- Every screen already says what it is in React Native's words: `accessibilityState`,
  `accessibilityHint`, `accessibilityRole="list"`. The library that draws these screens in a browser
  (`react-native-web` 0.21.4) drops the first two without a word. A chosen child was not said to be
  chosen, a step in progress not to be busy, and the space bar did nothing on a checkbox.
- Some 450 places in the app use these words. Its phone side is right as it is.

## Decision

1. **The library is patched in one place** (`patches/react-native-web@0.21.4.patch`, applied by the package
   manager as the `query-string` patch is). It translates React Native's words into the browser's:
   states, values and hints become `aria-*`; "list" becomes a group, because the lists have no list
   items; a named box without a role becomes a group; "selected" is said in the words its role allows;
   a sheet under another one no longer claims to be the open dialog; and the space bar presses a
   checkbox, a radio button, a switch and a tab. An `aria-*` prop in the code always wins.
2. **A date is entered in the browser's own date field** (`src/ui/DateInput.web.tsx`), not typed as
   `YYYY-MM-DD`.
3. **The whole path is walked in Chromium, WebKit and Firefox in every pull request**
   (`e2e-web/path.mjs`): from the link to the reserved place with the keyboard alone, then by card. On
   every screen of it an accessibility checker must find nothing, and at a width of 320 points
   nothing may stand beside the page.
4. The checker is `axe-core`, a new development dependency (MPL-2.0). It is in no build of the app.

## Alternatives Considered

| Alternative                                    | Pros                | Cons                                                       | Why Not                                          |
| ---------------------------------------------- | ------------------- | ---------------------------------------------------------- | ------------------------------------------------ |
| `aria-*` props in every screen                 | No patch            | Some 450 places, and each new one can be forgotten         | The mistake would come back with the next screen |
| Wrap the library's components                  | No patch            | Its lists, modals and third-party screens stay as they are | Half the app, and a second set of components     |
| Wait for a version of the library that does it | Nothing to maintain | No such version is announced to us                         | A launch cannot wait for it                      |
| Test with the checker by hand before a release | No new dependency   | Finds a mistake weeks after it was made                    | The rules hold only when every change is checked |

## Consequences

### Positive

- One word in a screen serves both phones and browsers, for screens that exist and new ones.
- **Verified** on every screen from the link to the confirmation, in three engines.

### Negative

- A new version of the library needs the patch looked at again: the package manager refuses to install when
  it no longer fits, and the walk shows what is missing.

### Risks

- A checker finds about half of what can be wrong. **Not verified:** a person using VoiceOver, TalkBack
  or NVDA. That belongs to the pilot (specification, section 5).
- Screens outside the path were not all checked. Home has three controls whose spoken name leaves out
  words that are shown.

## Dependencies

- ADR-010 and ADR-013 (the browser app and its files), ADR-008 (the visual system).
