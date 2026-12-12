/**
 * Tour issue 4-5 (SPK-UX-010): in the desk's 330 px side column, a "Not coming" row put the state
 * and "Coming after all" beside the name, leaving the name a few pixels: one word per line.
 * Measured in a browser with the stylesheet: the name was 74 px wide over three lines before, one
 * line after. jsdom does no layout, so this guards the rules that give the name the row.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';

const css = fs.readFileSync(path.resolve(__dirname, '../desk.css'), 'utf8');

function rule(selector: string): string {
  const at = css.indexOf(`${selector} {`);
  expect(at, selector).toBeGreaterThanOrEqual(0);
  return css.slice(at, css.indexOf('}', at));
}

describe('the desk "Not coming" row (tour issue 4-5)', () => {
  it('SPK-UX-010: the name and activity take the row; the state and the button go under them on one line each', () => {
    expect(rule('.desk-away .desk-expected-row')).toMatch(/flex-wrap:\s*wrap/u);
    expect(rule('.desk-away .desk-expected-text')).toMatch(/flex:\s*1 1 calc\(100% - 40px\)/u);
    expect(rule('.desk-away .desk-expected-state')).toMatch(/white-space:\s*nowrap/u);
    expect(rule('.desk-away .desk-link-button')).toMatch(/white-space:\s*nowrap/u);
  });
});
