import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

/**
 * SPK-UX-010, SPK-UX-011: what the API says to a person (a refusal, the explanation of what a
 * change costs, a notice, a recorded reason) is shown as it is by the family app and the desk, so
 * it carries no decision, policy, requirement or section code. Those stay in comments and in the
 * fields that name them (`pendingDecisions`, `policies.defaults`).
 *
 * Left out: reports, their metric definitions and the data import, whose sentences cite the
 * documentation on purpose; the staff screens show them without the codes (`withoutCodes`).
 */
const MODULES = join(__dirname, '../modules');
/** What the API says when a request does not fit its schema is written with the schema. */
const SCHEMAS = join(__dirname, '../../../../packages/contracts/src/api');
const CITES_DOCUMENTATION = new Set(['reporting', 'migration']);
const CODE = /\b(?:DEC|POL|PA|MET)-\d|\bSPK-[A-Z]|§/u;
const SAID = new Set(['message', 'explanation', 'title', 'body', 'reason']);

/** The texts of one file that reach a person: arguments of `errors.*()` and the fields above. */
export function saidWithCode(source: string, fileName: string): string[] {
  const file = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true);
  const found: string[] = [];
  const texts = (node: ts.Node): void => {
    if (
      (ts.isStringLiteralLike(node) ||
        ts.isTemplateHead(node) ||
        ts.isTemplateMiddleOrTemplateTail(node)) &&
      CODE.test(node.text)
    ) {
      found.push(node.text.trim());
    }
    // Decision ids handed over in a field of their own are data, not words.
    if (ts.isArrayLiteralExpression(node)) return;
    ts.forEachChild(node, texts);
  };
  const visit = (node: ts.Node): void => {
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      node.expression.expression.getText(file) === 'errors' &&
      // A programming mistake, not something a person meets.
      node.expression.name.text !== 'internal'
    ) {
      node.arguments.filter((arg) => !ts.isObjectLiteralExpression(arg)).forEach(texts);
    } else if (ts.isPropertyAssignment(node) && SAID.has(node.name.getText(file))) {
      texts(node.initializer);
    } else {
      ts.forEachChild(node, visit);
    }
  };
  visit(file);
  return found;
}

describe('SPK-UX-010, SPK-UX-011: the API speaks without internal codes', () => {
  it('no refusal, explanation, notice or reason of a module carries one', () => {
    const files = readdirSync(MODULES, { recursive: true, encoding: 'utf8' }).filter(
      (file) =>
        file.endsWith('.ts') &&
        !/(?:__tests__|testing)[\\/]|\.spec\.ts$/u.test(file) &&
        !CITES_DOCUMENTATION.has(file.split(/[\\/]/u)[0]!),
    );
    expect(files.length).toBeGreaterThan(100);
    const schemas = readdirSync(SCHEMAS).filter((file) => file.endsWith('.ts'));
    expect(schemas.length).toBeGreaterThan(20);
    const found = [
      ...files.map((file) => join(MODULES, file)),
      ...schemas.map((file) => join(SCHEMAS, file)),
    ].flatMap((path) =>
      saidWithCode(readFileSync(path, 'utf8'), path).map((text) => `${path} :: ${text}`),
    );
    expect(found).toEqual([]);
  });

  it('the guard sees a code in a refusal, a template and an explanation, not in a field of ids', () => {
    const source = `
      throw errors.validation('Not offered (POL-016).', { pendingDecisions: ['DEC-008'] });
      throw errors.resourceConflict(\`Unit \${id} is closed (§4.7).\`);
      const c = { explanation: 'It costs more (proposed, DEC-009).', key: 'DEC-009' };
      errors.validation('Not offered.');`;
    expect(saidWithCode(source, 'x.ts')).toEqual([
      'Not offered (POL-016).',
      'is closed (§4.7).',
      'It costs more (proposed, DEC-009).',
    ]);
  });
});
