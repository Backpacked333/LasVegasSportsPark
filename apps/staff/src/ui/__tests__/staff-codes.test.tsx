/**
 * Tour issue 4-4 (PA-11 and SPK-UX-011 **Proposed**, applied to staff screens; SPK-UX-010): staff
 * screens name a pending decision or a requirement in words. Decision, policy, amendment,
 * requirement and screen codes ("DEC-039", "POL-046", "PA-19", "SPK-PAY-007", "SCR-S-10") and
 * numbered decisions ("Pending decision 8") are not words: they stay in the documentation, in code
 * comments, and on the element (`data-decisions`) for support and tests.
 *
 * The guard reads every `.tsx` file of the dashboard (not tests, test helpers, the demo or the
 * development screens) with the TypeScript compiler and collects the text staff see or hear: JSX
 * text, string attributes (not `className`, `data-*`, ids, routes or keys) and the string and
 * template literals written inside JSX. `staff-copy.baseline.json` lists what still carries a
 * code, as `path :: text`: a ratchet. A new finding fails; an entry no longer found must be
 * removed. Never add a line. Its one entry is the administrator's Capability switches screen,
 * where a switch is turned on by recording the decision that settles it, so the record names it.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { render, screen } from '@testing-library/react';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { StateView } from '../StateView';

const SRC = path.resolve(__dirname, '../..');
const BASELINE = path.join(SRC, 'ui/staff-copy.baseline.json');

/** A code that is not a word. */
export const STAFF_CODE =
  /\b(?:DEC|POL|PA|MET)-\d|\bSPK-[A-Z]|\bSCR-[A-Z]|Pending decision \d|§\s?\d/u;

/**
 * Attributes that never reach the screen or a screen reader as words. `decisions` is the list of
 * codes the shared pending components keep on their element (`data-decisions`), never as text.
 */
const NOT_SHOWN =
  /^(?:className|key|to|href|id|htmlFor|name|type|role|path|data-.*|aria-(?:controls|describedby|labelledby|owns)|form|list|src|value|defaultValue|decisions)$/u;

function snippet(text: string): string {
  return text.replace(/\s+/gu, ' ').trim().slice(0, 100);
}

/** The visible text of one source file that holds a code, one entry per text. */
export function scanStaffSource(source: string, fileName: string): string[] {
  const file = ts.createSourceFile(
    fileName,
    source,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TSX,
  );
  const found: string[] = [];
  const literal = (node: ts.Node): string | null => {
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text;
    if (ts.isTemplateExpression(node)) {
      return [node.head.text, ...node.templateSpans.map((s) => s.literal.text)].join('…');
    }
    return null;
  };
  const inJsxExpression = (node: ts.Node, visit: (n: ts.Node) => void) => {
    const text = literal(node);
    if (text !== null) {
      if (STAFF_CODE.test(text)) found.push(snippet(text));
      return;
    }
    // Calls and property reads inside JSX are code; only their literal arguments of display
    // helpers are text, which the screens do not pass codes through.
    if (ts.isJsxElement(node) || ts.isJsxSelfClosingElement(node) || ts.isJsxFragment(node)) {
      visit(node);
      return;
    }
    if (ts.isCallExpression(node) || ts.isPropertyAccessExpression(node)) return;
    ts.forEachChild(node, (child) => inJsxExpression(child, visit));
  };
  const visit = (node: ts.Node): void => {
    if (ts.isJsxText(node)) {
      if (STAFF_CODE.test(node.text)) found.push(snippet(node.text));
      return;
    }
    if (ts.isJsxAttribute(node)) {
      if (NOT_SHOWN.test(node.name.getText(file))) return;
      const init = node.initializer;
      if (!init) return;
      if (ts.isStringLiteral(init)) {
        if (STAFF_CODE.test(init.text)) found.push(snippet(init.text));
        return;
      }
      if (ts.isJsxExpression(init) && init.expression) inJsxExpression(init.expression, visit);
      return;
    }
    if (ts.isJsxExpression(node)) {
      if (node.expression) inJsxExpression(node.expression, visit);
      return;
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return found;
}

/**
 * Management walkthrough issues 4 and 7: fields that carry a reference or a machine word, never
 * words: who did something (`actorLabel`, "staff:facilities_operator+…:01a26d…"), a queue or role
 * id (`ownerQueue`, `responsibleRole`, `reviewOwnerRole`), a lifecycle state (`status`, `state`,
 * `phase`: "registration_open") and decision ids (`PENDING.x.ids`). Rendered as JSX text, or inside
 * a template literal there, each goes through a words helper (`actorWords`/`ActorName`,
 * `queueLabel`, `plainWords` or a label map); passed to a prop (`decisions`) it stays on the
 * element.
 */
const RAW_FIELD =
  /^(?:actorLabel|ownerQueue|responsibleRole|reviewOwnerRole|status|state|phase|ids)$/u;

export function scanRawFields(source: string, fileName: string): string[] {
  const file = ts.createSourceFile(
    fileName,
    source,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TSX,
  );
  const found: string[] = [];
  const check = (x: ts.Expression): void => {
    if (ts.isPropertyAccessExpression(x) && RAW_FIELD.test(x.name.text)) {
      found.push(x.getText(file));
    } else if (ts.isConditionalExpression(x)) {
      check(x.whenTrue);
      check(x.whenFalse);
    } else if (
      ts.isBinaryExpression(x) &&
      (x.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken ||
        x.operatorToken.kind === ts.SyntaxKind.BarBarToken)
    ) {
      check(x.left);
    } else if (ts.isTemplateExpression(x)) {
      for (const span of x.templateSpans) check(span.expression);
    } else if (ts.isParenthesizedExpression(x)) {
      check(x.expression);
    } else if (
      ts.isCallExpression(x) &&
      ts.isPropertyAccessExpression(x.expression) &&
      x.expression.name.text === 'join'
    ) {
      check(x.expression.expression);
    }
  };
  const visit = (node: ts.Node): void => {
    if (
      ts.isJsxExpression(node) &&
      node.expression &&
      (ts.isJsxElement(node.parent) || ts.isJsxFragment(node.parent))
    ) {
      check(node.expression);
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return found;
}

/**
 * Walkthrough issue 7: a sentence (a string with a space) that carries a code, in any file of the
 * dashboard, a label map or a constant included: the JSX guard above reads JSX only, and such a
 * sentence reached the screen through a constant ("Card payments wait for the payment provider
 * (DEC-019)."). A code alone ('DEC-016', a list of ids) is a reference, not a sentence.
 */
/** Properties that hold references for the documentation and tests, never shown. */
const REFERENCE_KEYS = /^(?:requirements|screenIds|screenId|decisions|ids|references|id)$/u;
/** One code token, removed before looking for words. */
const CODE_TOKEN = /\b(?:DEC|POL|PA|MET)-\d+|\bSPK-[A-Z]+(?:-\d+)?|\bSCR-[A-Z]-\d+|§\s?[\d.]+/gu;

export function scanCodeSentences(source: string, fileName: string): string[] {
  const file = ts.createSourceFile(
    fileName,
    source,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TSX,
  );
  const found: string[] = [];
  const visit = (node: ts.Node): void => {
    let text: string | null = null;
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) text = node.text;
    else if (ts.isTemplateExpression(node)) {
      text = [node.head.text, ...node.templateSpans.map((s) => s.literal.text)].join('…');
    }
    const parent = node.parent;
    const referenceField =
      parent !== undefined &&
      ts.isPropertyAssignment(parent) &&
      REFERENCE_KEYS.test(parent.name.getText(file));
    if (
      text !== null &&
      !referenceField &&
      STAFF_CODE.test(text) &&
      // Words besides the codes: a list of references ("DEC-012 DEC-062") is not a sentence.
      /[A-Za-z]{3,}/u.test(text.replace(CODE_TOKEN, ' '))
    ) {
      found.push(snippet(text));
    }
    if (!ts.isTemplateExpression(node)) ts.forEachChild(node, visit);
  };
  visit(file);
  return found;
}

function staffFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (['__tests__', 'testing', 'demo', 'dev'].includes(entry.name)) continue;
      out.push(...staffFiles(full));
    } else if (entry.name.endsWith('.tsx') && !entry.name.includes('.test.')) {
      out.push(full);
    }
  }
  return out;
}

/** Every `.ts` and `.tsx` source of the dashboard (not tests, test helpers, demo or dev). */
function allSourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (['__tests__', 'testing', 'demo', 'dev'].includes(entry.name)) continue;
      out.push(...allSourceFiles(full));
    } else if (/\.tsx?$/u.test(entry.name) && !/\.(test|spec)\./u.test(entry.name)) {
      if (!entry.name.endsWith('.d.ts') && entry.name !== 'testing.tsx') out.push(full);
    }
  }
  return out;
}

function findingsOf(files: string[], scan: (source: string, file: string) => string[]): string[] {
  return files
    .flatMap((file) => {
      const rel = path.relative(SRC, file).split(path.sep).join('/');
      return scan(fs.readFileSync(file, 'utf8'), file).map((t) => `${rel} :: ${t}`);
    })
    .sort();
}

function currentFindings(): string[] {
  return staffFiles(SRC)
    .flatMap((file) => {
      const rel = path.relative(SRC, file).split(path.sep).join('/');
      return scanStaffSource(fs.readFileSync(file, 'utf8'), file).map((t) => `${rel} :: ${t}`);
    })
    .sort();
}

describe('staff copy guard (tour issue 4-4, PA-11 applied to staff screens)', () => {
  it('PA-11: catches a code in JSX text, a shown attribute and a literal written in JSX', () => {
    const source = `const A = () => (
      <>
        <p>Pending DEC-039 (owner: Finance).</p>
        <Tag label="Pending decision 8" />
        <span>{ok ? 'Proposed (DEC-121)' : \`Rule \${x} (SPK-PAY-007)\`}</span>
      </>
    );`;
    expect(scanStaffSource(source, 'A.tsx')).toEqual([
      'Pending DEC-039 (owner: Finance).',
      'Pending decision 8',
      'Proposed (DEC-121)',
      'Rule … (SPK-PAY-007)',
    ]);
  });

  it('PA-11: comments, data attributes, ids, class names and non-display calls are not text', () => {
    const source = `// SPK-PAY-007, DEC-039
      const A = () => (
        <section data-decisions="DEC-039" className="x" id="SPK-1">
          {/* DEC-121 */}
          <StateView decisions={['DEC-039']} />
          <p>{words(['DEC-016'])}</p>
          <p>A pending decision in words, and a PA-system.</p>
        </section>
      );`;
    expect(scanStaffSource(source, 'A.tsx')).toEqual([]);
  });

  it('SPK-UX-011: the shared pending and turned-off states say the decision in words; the codes stay on the element', () => {
    const { container, unmount } = render(
      <StateView
        variant="pending-decision"
        subject="Refunds by cash"
        decisions={['DEC-039']}
        owner="Finance"
      />,
    );
    expect(
      screen.getByText(
        'Refunds by cash is not available yet: it waits on a decision that has not been made (owner: Finance).',
      ),
    ).toBeInTheDocument();
    expect(container.querySelector('[data-decisions="DEC-039"]')).not.toBeNull();
    expect(container.textContent).not.toMatch(STAFF_CODE);
    unmount();
    const off = render(
      <StateView variant="turned-off" subject="Rentals" decisions={['DEC-016', 'DEC-076']} />,
    );
    expect(off.container.textContent).toMatch(/turned off for this organization/);
    expect(off.container.textContent).not.toMatch(STAFF_CODE);
    expect(off.container.querySelector('[data-decisions="DEC-016 DEC-076"]')).not.toBeNull();
  });

  it('PA-11: the screens the tour read show no code (payment attempts, waitlist offers, publication, lineup, messages)', () => {
    for (const file of [
      'ui/StateView.tsx',
      'features/insight-admin/feedback.tsx',
      'screens/crew/crew-ui.tsx',
      'screens/finance/FinanceScreen.tsx',
      'screens/finance/PaymentExceptionsScreen.tsx',
      'screens/registrations/WaitlistOffersTab.tsx',
      'features/competition/PublicationPanel.tsx',
      'screens/crew/LineupScreen.tsx',
      'screens/crew/TeamMessagesScreen.tsx',
    ]) {
      const source = fs.readFileSync(path.join(SRC, file), 'utf8');
      expect([file, scanStaffSource(source, file)]).toEqual([file, []]);
    }
  });

  it('walkthrough issues 4 and 7: catches a raw actor label, queue, state or decision id in JSX text', () => {
    const source = `const A = () => (
      <p>
        by {r.actor.actorLabel} · owner {c.ownerQueue} · {x.phase} phase
        {\`Competition \${update.data.status}\`} pending {PENDING.x.ids.join(', ')}
        <Badge label={s.status} decisions={PENDING.x.ids} /> {plainWords(x.status)} {actorWords(r.actorLabel)}
      </p>
    );`;
    expect(scanRawFields(source, 'A.tsx')).toEqual([
      'r.actor.actorLabel',
      'c.ownerQueue',
      'x.phase',
      'update.data.status',
      'PENDING.x.ids',
    ]);
  });

  it('walkthrough issues 4 and 7: no screen renders an actor label, a queue id, a raw state or a decision id as text', () => {
    expect(findingsOf(staffFiles(SRC), scanRawFields)).toEqual([]);
  });

  it('walkthrough issue 7: catches a sentence with a code in any source file, not a bare reference', () => {
    const source = `const A = 'Card payments wait for the payment provider (DEC-019).';
      const ids = ['DEC-016', 'POL-018']; const m = v.metric === 'MET-004';
      const T = \`Owner: Finance (§4.11)\`;`;
    expect(scanCodeSentences(source, 'a.ts')).toEqual([
      'Card payments wait for the payment provider (DEC-019).',
      'Owner: Finance (§4.11)',
    ]);
  });

  it('walkthrough issue 7: no source file of the dashboard keeps a sentence carrying a code (beyond the copy baseline)', () => {
    const baseline = JSON.parse(fs.readFileSync(BASELINE, 'utf8')) as string[];
    expect(
      findingsOf(allSourceFiles(SRC), scanCodeSentences).filter((f) => !baseline.includes(f)),
    ).toEqual([]);
  });

  it('PA-11: no screen adds a code; the list of screens still carrying one only shrinks', () => {
    const baseline = JSON.parse(fs.readFileSync(BASELINE, 'utf8')) as string[];
    const current = currentFindings();
    const added = current.filter((f) => !baseline.includes(f));
    const gone = baseline.filter((f) => !current.includes(f));
    expect({ added, gone }).toEqual({ added: [], gone: [] });
  });
});
