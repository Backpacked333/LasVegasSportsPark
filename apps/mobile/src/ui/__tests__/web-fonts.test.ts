/**
 * ADR-013: a browser gets only the icons the code names. An icon that is not in its font would be
 * shown as its name in letters, so every text in the code that the whole font draws as an icon must
 * be in the small one. When this fails: `python3 scripts/web-fonts.py` in apps/mobile.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import icons from '../../../assets/fonts/icons.json';

const APP = path.resolve(__dirname, '../../..');
const FONT =
  require.resolve('@expo-google-fonts/material-symbols/400Regular/MaterialSymbols_400Regular.ttf');

/** The words a font replaces with one drawing (OpenType `cmap` format 4 and `GSUB` type 4). */
function wordsOf(file: string): Set<string> {
  const font = readFileSync(file);
  const u16 = (at: number) => font.readUInt16BE(at);
  const u32 = (at: number) => font.readUInt32BE(at);
  const table = (tag: string): number => {
    for (let i = 0; i < u16(4); i += 1) {
      const at = 12 + i * 16;
      if (font.toString('latin1', at, at + 4) === tag) return u32(at + 8);
    }
    throw new Error(`The font has no ${tag} table.`);
  };
  const list = (at: number, count: number, step = 2) =>
    Array.from({ length: count }, (_, i) => at + i * step);

  const letters = new Map<number, string>();
  const cmap = table('cmap');
  for (const record of list(cmap + 4, u16(cmap + 2), 8)) {
    const at = cmap + u32(record + 4);
    if (u16(at) !== 4) continue;
    const size = u16(at + 6);
    for (let i = 0; i < size; i += 2) {
      const end = u16(at + 14 + i);
      const start = u16(at + 16 + size + i);
      const delta = u16(at + 16 + size * 2 + i);
      const range = at + 16 + size * 3 + i;
      // Only the letters that icons are spelled with.
      for (let code = start; code <= Math.min(end, 0x7a); code += 1) {
        const offset = u16(range);
        const glyph = offset === 0 ? code : u16(range + offset + (code - start) * 2);
        letters.set((glyph + delta) & 0xffff, String.fromCharCode(code));
      }
    }
  }

  const words = new Set<string>();
  const gsub = table('GSUB');
  const lookups = gsub + u16(gsub + 8);
  for (const entry of list(lookups + 2, u16(lookups))) {
    const lookup = lookups + u16(entry);
    for (const offset of list(lookup + 6, u16(lookup + 4))) {
      let at = lookup + u16(offset);
      let type = u16(lookup);
      if (type === 7) {
        type = u16(at + 2);
        at += u32(at + 4);
      }
      if (type !== 4) continue;
      const coverage = at + u16(at + 2);
      const firsts =
        u16(coverage) === 1
          ? list(coverage + 4, u16(coverage + 2)).map(u16)
          : list(coverage + 4, u16(coverage + 2), 6).flatMap((range) =>
              Array.from({ length: u16(range + 2) - u16(range) + 1 }, (_, i) => u16(range) + i),
            );
      firsts.forEach((first, index) => {
        const set = at + u16(at + 6 + index * 2);
        for (const ligature of list(set + 2, u16(set)).map((entry2) => set + u16(entry2))) {
          const rest = list(ligature + 4, u16(ligature + 2) - 1).map(u16);
          words.add([first, ...rest].map((glyph) => letters.get(glyph) ?? '?').join(''));
        }
      });
    }
  }
  return words;
}

function sources(folder: string): string[] {
  return readdirSync(folder, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(folder, entry.name);
    if (entry.isDirectory()) return entry.name === '__tests__' ? [] : sources(full);
    return /\.tsx?$/.test(entry.name) ? [full] : [];
  });
}

describe('the fonts of the browser app (ADR-013)', () => {
  it('SPK-UX-009: every icon the code names is in the small icon font', () => {
    const all = wordsOf(FONT);
    // The reading works: thousands of icons, one of them under its second name.
    expect(all.size).toBeGreaterThan(3000);
    expect(all.has('location_on')).toBe(true);

    const named = new Set(
      ['src', 'app'].flatMap((folder) =>
        sources(path.join(APP, folder)).flatMap((file) =>
          [...readFileSync(file, 'utf8').matchAll(/['"`]([a-z0-9_]+)['"`]/g)].map(
            (match) => match[1] ?? '',
          ),
        ),
      ),
    );
    const missing = [...named].filter((word) => all.has(word) && !icons.includes(word));
    expect(missing).toEqual([]);
  });

  it('they stay small, as they are loaded before a word is shown', () => {
    const folder = path.join(APP, 'assets/fonts');
    const files = readdirSync(folder).filter((name) => name.endsWith('.woff2'));
    expect(files).toHaveLength(5);
    const bytes = files.reduce((sum, name) => sum + statSync(path.join(folder, name)).size, 0);
    expect(bytes).toBeLessThan(200 * 1024);
  });
});
