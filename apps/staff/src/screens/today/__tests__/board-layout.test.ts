/**
 * Walkthrough issue 16 (SPK-UX-010): the field board header's "Now" ran over the timeline's first
 * hour label: its column was `minmax(0, 1fr)`, which a narrow board squeezes to nothing. Measured
 * in Chrome on the demo at 1280 px with the stylesheet: the column holds its minimum (77 px) and
 * the word ends before the first hour label. jsdom does no layout, so this guards the rule.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';

const css = fs.readFileSync(path.resolve(__dirname, '../today.css'), 'utf8');

describe('field board columns (walkthrough issue 16)', () => {
  it('SPK-UX-010: the "Now" column keeps room for its word; the timeline gives way first', () => {
    const at = css.indexOf('.board-head,\n.board > li {');
    expect(at).toBeGreaterThanOrEqual(0);
    const rule = css.slice(at, css.indexOf('}', at));
    expect(rule).toMatch(
      /grid-template-columns:\s*110px minmax\(5\.5rem, 1fr\) minmax\(120px, 300px\) 130px/u,
    );
  });
});
