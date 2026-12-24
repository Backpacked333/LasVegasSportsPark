#!/usr/bin/env node
/**
 * The counts that documents used to state by hand and that went out of date (spec §6.7):
 *
 *   node scripts/status-counts.mjs          print them; exit 1 when README.md states another number
 *                                           of migrations than the folder holds
 *   node scripts/status-counts.mjs --json
 *
 * Migrations are the files in packages/db/migrations, actions the rows of the generated permission
 * matrix, and test files the spec and test files of every package.
 */
import { globSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export function statusCounts() {
  const migrations = readdirSync(path.join(root, 'packages/db/migrations'))
    .filter((f) => /^\d{4}_.*\.sql$/.test(f))
    .sort();
  const matrix = readFileSync(
    path.join(root, 'docs/package-a/permission-matrix.generated.md'),
    'utf8',
  );
  const testFiles = globSync(
    ['apps/*/{src,app,load}/**/*.{spec,test}.{ts,tsx}', 'packages/*/src/**/*.{spec,test}.ts'],
    { cwd: root },
  );
  return {
    migrations: migrations.length,
    newestMigration: migrations.at(-1),
    actions: (matrix.match(/^\| `[a-z_]+\.[a-z_]+` /gm) ?? []).length,
    testFiles: testFiles.length,
  };
}

/** Every number of migrations a text states in the present tense: "226 migrations". */
export function statedMigrationCounts(text) {
  return [
    ...text.matchAll(/\b([1-9]\d{1,3})\s+(?:SQL\s+|versioned\s+)?migrations?\b(?!\s+of)/g),
  ].map((m) => Number(m[1]));
}

function main() {
  const counts = statusCounts();
  if (process.argv.includes('--json')) console.log(JSON.stringify(counts));
  else {
    for (const [name, value] of Object.entries(counts)) console.log(`${name.padEnd(16)} ${value}`);
  }
  const stated = statedMigrationCounts(readFileSync(path.join(root, 'README.md'), 'utf8'));
  const wrong = stated.filter((n) => n !== counts.migrations);
  if (wrong.length > 0) {
    console.error(
      `README.md states ${wrong.join(' and ')} migrations; packages/db/migrations holds ${counts.migrations}. Correct the number, or leave it out and name this script.`,
    );
    process.exitCode = 1;
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) main();
