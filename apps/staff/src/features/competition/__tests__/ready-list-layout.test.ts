/**
 * Walkthrough issue 3 (SPK-UX-010): on the season home, a game with many readiness checks put
 * them in an `auto` column at their one-line width, leaving the game's name no width at all.
 * jsdom does no layout, so this guards the rule that keeps the name its column; the badges wrap.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';

const css = fs.readFileSync(path.resolve(__dirname, '../competition.css'), 'utf8');

function rule(selector: string): string {
  const at = css.indexOf(`${selector} {`);
  expect(at, selector).toBeGreaterThanOrEqual(0);
  return css.slice(at, css.indexOf('}', at));
}

describe('game readiness rows (walkthrough issue 3)', () => {
  it('SPK-UX-010: the match column keeps a minimum width and the checks wrap beside it', () => {
    expect(rule('.ready-list > li')).toMatch(
      /grid-template-columns:\s*64px minmax\(12rem, 1fr\) minmax\(0, auto\)/u,
    );
    expect(rule('.ready-checks')).toMatch(/flex-wrap:\s*wrap/u);
    expect(rule('.ready-checks')).toMatch(/min-width:\s*0/u);
  });
});
