#!/usr/bin/env node
/**
 * CI runs the test suite in parts (ADR-011; spec §6.7: evidence says what was run). This proves that
 * the parts together were the whole suite:
 *
 *   node scripts/check-test-parts.mjs <folder with the parts' result files>
 *
 * The folder holds one JSON result per part, named <lane>-<part>.json (`pglite-3.json`). Every lane
 * must have run every test file it is there for exactly once, with no failure. The files are found by
 * folder, not by the test runners' configurations, so a file that a configuration leaves out fails.
 */
import { globSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** What each lane runs: everything but the customer app twice, once per database, and that app once. */
export const LANES = ['pglite', 'postgres', 'mobile'];

/** Every test file of the repository, by the lanes that must run it. */
export function expectedFiles(cwd = root) {
  const all = globSync(
    ['apps/*/{src,app,load}/**/*.{spec,test}.{ts,tsx}', 'packages/*/src/**/*.{spec,test}.{ts,tsx}'],
    { cwd },
  ).map((file) => file.split(path.sep).join('/'));
  const mobile = all.filter((file) => file.startsWith('apps/mobile/'));
  const rest = all.filter((file) => !file.startsWith('apps/mobile/'));
  return { pglite: rest, postgres: rest, mobile };
}

/**
 * What is wrong with the parts, in words; empty when they were the whole suite.
 * `parts` are `{ name, result }`, the result as vitest's and jest's JSON reporters write it.
 */
export function partProblems(expected, parts, cwd = root) {
  const problems = [];
  const ran = Object.fromEntries(LANES.map((lane) => [lane, new Map()]));
  for (const { name, result } of parts) {
    const lane = LANES.find((l) => new RegExp(`^${l}-\\d+\\.json$`).test(name));
    if (!lane) {
      problems.push(`${name}: not a result of a known lane (${LANES.join(', ')})`);
      continue;
    }
    if (result.success !== true) problems.push(`${name}: the part did not succeed`);
    for (const { name: file } of result.testResults ?? []) {
      const known = path.relative(cwd, file).split(path.sep).join('/');
      ran[lane].set(known, [...(ran[lane].get(known) ?? []), name]);
    }
  }
  for (const lane of LANES) {
    const wanted = new Set(expected[lane]);
    // Nothing found is a broken search, never a suite without tests.
    if (wanted.size === 0) problems.push(`${lane}: no test file was found in the repository`);
    for (const file of wanted) {
      if (!ran[lane].has(file)) problems.push(`${lane}: ${file} was run by no part`);
    }
    for (const [file, names] of ran[lane]) {
      if (names.length > 1) problems.push(`${lane}: ${file} was run by ${names.join(' and ')}`);
      if (!wanted.has(file)) {
        problems.push(`${lane}: ${file} was run and is not among the known test files`);
      }
    }
  }
  return problems;
}

function main() {
  const folder = process.argv[2];
  if (!folder) {
    console.error('Usage: node scripts/check-test-parts.mjs <folder with the result files>');
    process.exitCode = 2;
    return;
  }
  const parts = readdirSync(folder)
    .filter((name) => name.endsWith('.json'))
    .map((name) => ({ name, result: JSON.parse(readFileSync(path.join(folder, name), 'utf8')) }));
  const expected = expectedFiles();
  const problems = partProblems(expected, parts);
  for (const lane of LANES) {
    const results = parts.filter((part) => part.name.startsWith(`${lane}-`));
    const passed = results.reduce((sum, part) => sum + (part.result.numPassedTests ?? 0), 0);
    console.log(
      `${lane}: ${expected[lane].length} test files expected, ${results.length} parts, ${passed} tests passed`,
    );
  }
  if (problems.length > 0) {
    console.error(problems.map((problem) => `- ${problem}`).join('\n'));
    process.exitCode = 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
