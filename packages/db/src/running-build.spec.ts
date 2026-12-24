import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { runningBuild } from './running-build';

describe('SPK-AT-028, §5.8: a restore and a backup record the build that made them', () => {
  let checkout: string;
  let elsewhere: string;
  const git = (...args: string[]): string =>
    execFileSync(
      'git',
      ['-c', 'user.name=Test', '-c', 'user.email=test@example.org', '-c', 'commit.gpgsign=false']
        .concat(['-c', 'core.hooksPath=/dev/null'])
        .concat(args),
      { cwd: checkout, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] },
    ).trim();

  beforeAll(() => {
    elsewhere = mkdtempSync(path.join(tmpdir(), 'spk-no-checkout-'));
    checkout = mkdtempSync(path.join(tmpdir(), 'spk-checkout-'));
    git('init', '--quiet');
    writeFileSync(path.join(checkout, 'a.txt'), 'one');
    git('add', '.');
    git('commit', '--quiet', '--message', 'one');
    git('tag', '--annotate', 'v1', '--message', 'v1');
  });
  afterAll(() => {
    for (const dir of [checkout, elsewhere]) rmSync(dir, { recursive: true, force: true });
  });

  it('an image says its release name, or the commit it was built from', () => {
    expect(runningBuild({ APP_VERSION: '1.4.0', SOURCE_COMMIT: 'abc' }, checkout)).toBe('1.4.0');
    expect(runningBuild({ APP_VERSION: '', SOURCE_COMMIT: ' abc ' }, checkout)).toBe('abc');
  });

  it('from a checkout it is the commit, and says when files were changed since', () => {
    const commit = git('rev-parse', 'HEAD');
    expect(runningBuild({}, checkout)).toBe(commit);
    expect(runningBuild({ APP_VERSION: ' ', SOURCE_COMMIT: 'unknown' }, checkout)).toBe(commit);
    writeFileSync(path.join(checkout, 'a.txt'), 'two');
    expect(runningBuild({}, checkout)).toBe(`${commit}-dirty`);
  });

  it('is null, never the word "unknown", when nobody can say', () => {
    expect(runningBuild({ SOURCE_COMMIT: 'unknown' }, elsewhere)).toBeNull();
    expect(runningBuild({}, path.join(elsewhere, 'not-there'))).toBeNull();
  });
});
