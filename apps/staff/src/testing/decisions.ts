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
