/**
 * Staff screens say what to do today, never what is undecided (SPK-UX-010, SPK-UX-006, §6.6): the
 * open decisions live on one page (`/admin/decisions`), a control that cannot work is absent, and a
 * screen that needs something the park has not set up says what staff do instead.
 *
 * The guard reads every source file of the dashboard (not tests, test helpers, the demo or the
 * development screens) with the TypeScript compiler:
 * - text that names an undecided point ("Decision pending", "◷ Proposed", "waits on a decision");
 * - a button that is always disabled;
 * - `StateView variant="not-set-up"` outside the short list below.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { UNDECIDED_WORDING } from '../../testing/decisions';

const SRC = path.resolve(__dirname, '../..');

/**
 * Screens where something the park must set up is really missing, each with what staff do today.
 * Add a file only for a control that cannot exist without the setup, never for an open question.
 */
const NOT_SET_UP_ALLOWED = [
  'screens/package-g/accounting-exports/AccountingExportsScreen.tsx', // no accounting system
  'screens/package-g/point-of-sale/SaleForms.tsx', // card payment at the register
  'screens/reports/ExportsScreen.tsx', // report exports without a configured lifetime
  'screens/sign-in/SignInScreen.tsx', // staff sign-in without an identity service
];

/** The one page that lists the open decisions, and the words it is made of. */
const DECISIONS_PAGE = [
  'features/insight-admin/open-decisions.ts',
  'screens/admin/OpenDecisionsScreen.tsx',
];

function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (['__tests__', 'testing', 'demo', 'dev'].includes(entry.name)) continue;
      out.push(...sourceFiles(full));
    } else if (/\.tsx?$/u.test(entry.name) && !/\.(?:test|spec|d)\./u.test(entry.name)) {
      out.push(full);
    }
  }
  return out;
}

const parsed = new Map<string, ts.SourceFile>();

function parse(source: string): ts.SourceFile {
  const known = parsed.get(source);
  if (known) return known;
  const file = ts.createSourceFile(
    'a.tsx',
    source,
    ts.ScriptTarget.Latest,
    false,
    ts.ScriptKind.TSX,
  );
  parsed.set(source, file);
  return file;
}

/** Every text and string of a source file that matches (comments are not text). */
export function scanWording(source: string, pattern: RegExp = UNDECIDED_WORDING): string[] {
  const found: string[] = [];
  const visit = (node: ts.Node): void => {
    if (
      ts.isJsxText(node) ||
      ts.isStringLiteral(node) ||
      ts.isNoSubstitutionTemplateLiteral(node) ||
      ts.isTemplateHead(node) ||
      ts.isTemplateMiddle(node) ||
      ts.isTemplateTail(node)
    ) {
      const text = node.text.replace(/\s+/gu, ' ').trim();
      if (pattern.test(text)) found.push(text.slice(0, 120));
    }
    ts.forEachChild(node, visit);
  };
  visit(parse(source));
  return found;
}

/** Buttons and links written with a `disabled` that nothing can change. */
export function scanDeadButtons(source: string): string[] {
  const file = parse(source);
  const found: string[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
      const tag = node.tagName.getText(file);
      const dead = node.attributes.properties.some(
        (attribute) =>
          ts.isJsxAttribute(attribute) &&
          /^(?:disabled|aria-disabled)$/u.test(attribute.name.getText(file)) &&
          (!attribute.initializer ||
            /^(?:\{true\}|"true")$/u.test(attribute.initializer.getText(file))),
      );
      if (dead && /button|link|^a$/iu.test(tag)) {
        found.push(node.getText(file).replace(/\s+/gu, ' ').slice(0, 120));
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return found;
}

const files = sourceFiles(SRC).map((file) => ({
  name: path.relative(SRC, file).split(path.sep).join('/'),
  source: fs.readFileSync(file, 'utf8'),
}));

describe('staff words guard (SPK-UX-010, §6.6)', () => {
  it('SPK-UX-010: catches the wording it forbids and leaves comments and ordinary words alone', () => {
    expect(
      scanWording(`// Decision pending
        const A = () => (<div>
          <Tag label="Decision pending" /><i>◷ Proposed</i><b>{\`Proposed, \${x}\`}</b>
          <p>This waits on a decision that has not been made.</p>
          <p>Applications waiting for a decision to check today.</p>
          <p>The proposed time is free.</p>
          <p>Fee rates are set by the park (a decision still pending).</p>
          <p>No date set (expiry rules pending)</p>
          <p>Nothing checks it; whether it should is itself an open product decision.</p>
          <p>A difference is raised for finance; no tolerance is approved.</p>
          <a>Open decisions</a><p>No refund policy is approved, so check the amount.</p>
        </div>);`),
    ).toEqual([
      'Decision pending',
      '◷ Proposed',
      'Proposed,',
      'This waits on a decision that has not been made.',
      'Fee rates are set by the park (a decision still pending).',
      'No date set (expiry rules pending)',
      'Nothing checks it; whether it should is itself an open product decision.',
      'A difference is raised for finance; no tolerance is approved.',
    ]);
  });

  it('SPK-UX-010: no screen tells staff what is undecided; the open decisions page does', () => {
    expect(
      files
        .filter((f) => !DECISIONS_PAGE.includes(f.name))
        .flatMap((f) => scanWording(f.source).map((t) => `${f.name} :: ${t}`)),
    ).toEqual([]);
  });

  it('SPK-UX-006: catches a button that is always disabled, not one with a condition or a field', () => {
    expect(
      scanDeadButtons(`const A = () => (<div>
        <button type="button" disabled>Send reminder</button>
        <Button aria-disabled="true">Add</Button>
        <Button disabled={busy}>Save</Button>
        <TextField label="Currency" disabled />
      </div>);`),
    ).toEqual(['<button type="button" disabled>', '<Button aria-disabled="true">']);
  });

  it('SPK-UX-006: a control that cannot work is absent, not dead', () => {
    expect(files.flatMap((f) => scanDeadButtons(f.source).map((t) => `${f.name} :: ${t}`))).toEqual(
      [],
    );
  });

  it('SPK-UX-010: only the listed screens say that something is not set up', () => {
    const uses = files
      .filter((f) => /variant="not-set-up"|variant: 'not-set-up',/u.test(f.source))
      .map((f) => f.name)
      .sort();
    expect(uses).toEqual(NOT_SET_UP_ALLOWED);
  });
});
