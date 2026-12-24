import { expect } from 'vitest';

/**
 * The decision and requirement codes a screen keeps on its elements (`data-decisions`), never in
 * its words (tour issue 4-4, PA-11 applied to staff screens): the root's own and its descendants'.
 */
export function decisionsShown(root: ParentNode = document): string[] {
  const own = root instanceof Element && root.hasAttribute('data-decisions') ? [root] : [];
  return [...own, ...root.querySelectorAll('[data-decisions]')].flatMap((e) =>
    (e.getAttribute('data-decisions') ?? '').split(/[\s,]+/u).filter(Boolean),
  );
}

/** The pending state under `root` names these decisions on its element. */
export function expectDecisions(root: ParentNode, ...ids: string[]): void {
  expect(decisionsShown(root)).toEqual(expect.arrayContaining(ids));
}

/**
 * Text that tells staff what is undecided instead of what to do (SPK-UX-010, §6.6). "Proposed" as a
 * state of a record (a proposed suspension, a proposed game) and "waiting for a decision" on an
 * application are ordinary words of the work and stay.
 */
export const UNDECIDED_WORDING =
  /decisions? pending|pending (?:a |an |the )?(?:policy )?decision|◷\s*Proposed|\(proposed\)|^\s*proposed,|\bproposed (?:rule|default|limit|threshold|policy|value)\b|shown as proposed|wait(?:s|ing)? on (?:a|the) (?:\w+ )?decision|\bundecided\b|no (?:approved )?policy (?:yet|decides)|has no approved policy|\b(?:decision|rules?|polic(?:y|ies)) (?:is |are )?(?:still )?pending\b|\bopen (?:product|policy|owner) (?:decision|question)|[;:] no [\w ]{3,30} (?:is|are) approved\b/iu;

/** The rendered screen says what to do today: no undecided point, and no state for one. */
export function expectNothingUndecided(root: HTMLElement = document.body): void {
  expect(root.textContent?.replace(/\s+/gu, ' ') ?? '').not.toMatch(UNDECIDED_WORDING);
  expect(root.querySelector('[data-testid="state-not-set-up"]')).toBeNull();
}
