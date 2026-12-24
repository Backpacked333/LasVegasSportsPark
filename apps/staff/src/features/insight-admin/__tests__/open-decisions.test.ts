/**
 * The open decisions page follows the decision register (§6.6, §6.7): every id it carries is a
 * record of docs/package-a/decision-register.md, none is listed twice, and the words name no code.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import { SCREEN_READS } from '../../../navigation/screen-reads';
import { OPEN_DECISIONS } from '../open-decisions';

const REGISTER = path.resolve(__dirname, '../../../../../../docs/package-a/decision-register.md');

const items = OPEN_DECISIONS.flatMap((group) => group.items);

describe('open decisions (§6.6)', () => {
  it('§6.6: every listed decision is a record of the decision register, listed once', () => {
    const register = fs.readFileSync(REGISTER, 'utf8');
    const ids = items.flatMap((item) => item.decisions);
    expect(ids.length).toBeGreaterThan(30);
    expect(ids.filter((id) => !register.includes(`\n| ${id} |`))).toEqual([]);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('SPK-UX-010: each says who decides and what happens until then, without a code', () => {
    for (const item of items) {
      const words = `${item.question} ${item.owner} ${item.untilThen} ${item.screen?.label ?? ''}`;
      expect(item.owner).not.toBe('');
      expect(item.untilThen.endsWith('.')).toBe(true);
      expect(words).not.toMatch(/\b(?:DEC|POL|PA|SPK|SCR)-|§/u);
    }
  });

  it('SPK-UX-005: each link opens a screen the navigation knows', () => {
    const unknown = items
      .flatMap((item) => (item.screen ? [item.screen.path] : []))
      .filter((screen) => !SCREEN_READS.has(screen));
    expect(unknown).toEqual([]);
  });
});
