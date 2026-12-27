import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  expectedFiles,
  partProblems,
  type PartResult,
} from '../../../../../scripts/check-test-parts.mjs';
import { statusCounts } from '../../../../../scripts/status-counts.mjs';

const root = path.resolve(__dirname, '../../../../..');
const workflow = (name: string) =>
  readFileSync(path.join(root, '.github/workflows', name), 'utf8').replaceAll('\r', '');

const expected = {
  pglite: ['apps/api/src/a.spec.ts', 'apps/staff/src/b.test.tsx'],
  postgres: ['apps/api/src/a.spec.ts', 'apps/staff/src/b.test.tsx'],
  mobile: ['apps/mobile/src/__tests__/c.test.tsx'],
};
const ran = (...files: string[]): PartResult => ({
  success: true,
  testResults: files.map((file) => ({ name: path.join('/work', file) })),
});
const whole = [
  { name: 'pglite-1.json', result: ran('apps/api/src/a.spec.ts') },
  { name: 'pglite-2.json', result: ran('apps/staff/src/b.test.tsx') },
  { name: 'postgres-1.json', result: ran('apps/api/src/a.spec.ts', 'apps/staff/src/b.test.tsx') },
  { name: 'mobile-1.json', result: ran('apps/mobile/src/__tests__/c.test.tsx') },
];
const problems = (parts: typeof whole) => partProblems(expected, parts, '/work');

describe('§6.7, ADR-011: the parts of the test suite are the whole suite', () => {
  it('accepts parts that ran every file once per lane', () => {
    expect(problems(whole)).toEqual([]);
  });

  it('refuses a missing part, naming the file nobody ran', () => {
    expect(problems(whole.filter((part) => part.name !== 'pglite-2.json'))).toEqual([
      'pglite: apps/staff/src/b.test.tsx was run by no part',
    ]);
  });

  it('refuses a part that failed, a file run twice and a file nobody knows', () => {
    const [first, ...others] = whole;
    expect(
      problems([{ ...first!, result: { ...first!.result, success: false } }, ...others]),
    ).toEqual(['pglite-1.json: the part did not succeed']);
    expect(
      problems([
        ...whole,
        {
          name: 'pglite-3.json',
          result: ran('apps/api/src/a.spec.ts', 'apps/api/src/new.spec.ts'),
        },
      ]),
    ).toEqual([
      'pglite: apps/api/src/a.spec.ts was run by pglite-1.json and pglite-3.json',
      'pglite: apps/api/src/new.spec.ts was run and is not among the known test files',
    ]);
  });

  it('refuses no results at all, and a search that finds no test file', () => {
    expect(problems([])).toHaveLength(5);
    expect(partProblems({ pglite: [], postgres: [], mobile: [] }, [], '/work')).toHaveLength(3);
  });

  it('expects every test file the repository counts', () => {
    const files = expectedFiles();
    expect(files.pglite.length + files.mobile.length).toBe(statusCounts().testFiles);
    expect(files.postgres).toEqual(files.pglite);
  });
});

describe('ADR-011: a release waits for checks that exist', () => {
  const jobs = (text: string) => [...text.matchAll(/^ {4}name: (.+)$/gm)].map((match) => match[1]);
  const ci = workflow('ci.yml');

  it('the names the deploy workflow asks for are jobs, and the gate is among them', () => {
    const list = /<<'CHECKS'\n([\s\S]*?)\n\s*CHECKS\n/.exec(workflow('deploy.yml'))?.[1];
    const asked = (list ?? '').split('\n').map((line) => line.trim());
    expect(asked).toContain('All checks');
    expect([...jobs(ci), ...jobs(workflow('security.yml'))]).toEqual(expect.arrayContaining(asked));
  });

  it('the gate waits for every other job of the workflow', () => {
    const ids = [...(ci.split('\njobs:\n')[1] ?? '').matchAll(/^ {2}([a-z0-9-]+):$/gm)].map(
      (m) => m[1],
    );
    const needs = /all-checks:[\s\S]*?needs:\s*\[([\s\S]*?)\]/.exec(ci)?.[1] ?? '';
    const waited = needs
      .split(',')
      .map((id) => id.trim())
      .filter(Boolean);
    expect(waited.sort()).toEqual(ids.filter((id) => id !== 'all-checks').sort());
  });
});
