import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * §4.12, §6.7: the table "Declared events by producer" in `docs/architecture/api-and-events.md`
 * (section 9.2.1) says what the code declares: how many event types each producer has, which of
 * them another module handles, and where they are declared. Counted from the `defineEvent` calls
 * and from the committed handler manifest, so a new event without its line in the document fails.
 *
 * `UPDATE_DOCUMENTED_EVENTS=1` rewrites the table and its total; format the file afterwards
 * (`pnpm format`).
 */
const SOURCE = path.join(__dirname, '..');
const DOCUMENT = path.join(SOURCE, '../../../docs/architecture/api-and-events.md');
const HEADING = '### 9.2.1 Declared events by producer';
const DECLARATION = /\bdefineEvent\(\s*(?:'([a-z_0-9]+)\.([a-z_0-9]+)')?/g;
const TOTAL = /\((\d+) event types\)/;

interface Producer {
  types: string[];
  files: string[];
}

function sourceFiles(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      return ['__tests__', 'testing'].includes(entry.name) ? [] : sourceFiles(full);
    }
    return full.endsWith('.ts') && !full.endsWith('.spec.ts') ? [full] : [];
  });
}

/** Every declared event type by the producer its name starts with. */
function declared(): { producers: Map<string, Producer>; unnamed: string[] } {
  const producers = new Map<string, Producer>();
  const unnamed: string[] = [];
  for (const file of sourceFiles(SOURCE)) {
    const relative = path.relative(SOURCE, file).split(path.sep).join('/');
    for (const [, producer, fact] of readFileSync(file, 'utf8').matchAll(DECLARATION)) {
      if (!producer || !fact) {
        unnamed.push(relative);
        continue;
      }
      const known = producers.get(producer) ?? { types: [], files: [] };
      known.types.push(`${producer}.${fact}`);
      if (!known.files.includes(relative)) known.files.push(relative);
      producers.set(producer, known);
    }
  }
  return { producers, unnamed };
}

function rows(producers: Map<string, Producer>): string[][] {
  const manifest = JSON.parse(
    readFileSync(path.join(__dirname, 'event-handler-manifest.json'), 'utf8'),
  ) as { outbox: Record<string, string[]> };
  const code = (values: string[]) =>
    [...values]
      .sort()
      .map((value) => `\`${value}\``)
      .join(', ');
  return [...producers.entries()]
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([producer, { types, files }]) => {
      const elsewhere = types.filter((type) =>
        (manifest.outbox[type] ?? []).some((handler) => !handler.startsWith(`${producer}.`)),
      );
      return [producer, String(types.length), code(elsewhere) || 'none', code(files)];
    });
}

/** The section of the document, and the lines of its table without the two heading lines. */
function documented() {
  const text = readFileSync(DOCUMENT, 'utf8');
  const start = text.indexOf(HEADING);
  const end = text.indexOf('\n### ', start + HEADING.length);
  const section = text.slice(start, end);
  const table = section.split('\n').filter((line) => line.startsWith('|'));
  return { text, section, lines: table.slice(2) };
}

describe('declared events in the architecture document (§4.12, §6.7)', () => {
  const { producers, unnamed } = declared();
  const expected = rows(producers);
  const total = [...producers.values()].reduce((sum, p) => sum + p.types.length, 0);

  it('§4.12: every event type is declared once, with its name written out', () => {
    expect(unnamed).toEqual([]);
    const types = [...producers.values()].flatMap((p) => p.types);
    expect(types.filter((type, i) => types.indexOf(type) !== i)).toEqual([]);
  });

  it('§6.7: the document lists each producer with its number of events, their consumers elsewhere, and the total', () => {
    if (process.env['UPDATE_DOCUMENTED_EVENTS'] === '1') {
      const { text, section, lines } = documented();
      const updated = section
        .replace(lines.join('\n'), expected.map((row) => `| ${row.join(' | ')} |`).join('\n'))
        .replace(TOTAL, `(${total} event types)`);
      writeFileSync(DOCUMENT, text.replace(section, updated));
    }
    const { section, lines } = documented();
    const cells = lines.map((line) =>
      line
        .split('|')
        .slice(1, -1)
        .map((cell) => cell.trim()),
    );
    expect(cells).toEqual(expected);
    expect(section.match(TOTAL)?.[1]).toBe(String(total));
  });
});
