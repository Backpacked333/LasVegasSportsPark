import { spawn, spawnSync } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import path from 'node:path';
import type { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { sql, type Kysely } from 'kysely';
import type { Database } from './schema';

export type PgTool = 'pg_dump' | 'pg_restore' | 'psql' | 'initdb' | 'pg_ctl';

/** Where the PostgreSQL packages install each major version's programs (the operations image). */
const VERSIONED_TOOLS_DIR = '/usr/lib/postgresql';

export async function serverMajorVersion(db: Kysely<Database>): Promise<number> {
  const { rows } = await sql<{ version: string }>`
    select current_setting('server_version_num') as version
  `.execute(db);
  return Math.floor(Number(rows[0]?.version ?? 0) / 10_000);
}

function toolMajorVersion(command: string): number | null {
  const run = spawnSync(command, ['--version'], { encoding: 'utf8' });
  const match = /(\d+)(?:\.\d+)?/.exec(run.stdout ?? '');
  return run.status === 0 && match ? Number(match[1]) : null;
}

/**
 * The PostgreSQL program for a server of this major version (§5.8 recovery). `pg_dump` refuses a
 * newer server, and `pg_restore` 17 or newer sends a setting an older server does not know
 * ("unrecognized configuration parameter transaction_timeout"), so the version must fit: the
 * server's own version when it is installed, else the one on PATH when it can do the work.
 */
export function pgTool(name: PgTool, serverMajor: number): string {
  const exact = path.join(VERSIONED_TOOLS_DIR, String(serverMajor), 'bin', name);
  if (existsSync(exact)) return exact;
  const found = toolMajorVersion(name);
  if (found === null) {
    throw new Error(
      `${name} is not installed: run this command from the operations image, or install the PostgreSQL ${serverMajor} client tools`,
    );
  }
  const fits = name === 'pg_restore' ? found < 17 || serverMajor >= 17 : found >= serverMajor;
  if (!fits) {
    throw new Error(
      `${name} ${found} cannot work with a PostgreSQL ${serverMajor} server: install the PostgreSQL ${serverMajor} client tools, or run this command from the operations image`,
    );
  }
  return name;
}

/** The newest PostgreSQL server installed on this machine (for the throwaway database of a check). */
export function newestInstalledServer(): number {
  const versions = existsSync(VERSIONED_TOOLS_DIR)
    ? readdirSync(VERSIONED_TOOLS_DIR)
        .map(Number)
        .filter((v) => existsSync(path.join(VERSIONED_TOOLS_DIR, String(v), 'bin', 'initdb')))
    : [];
  const newest = Math.max(0, ...versions) || toolMajorVersion('initdb');
  if (!newest) {
    throw new Error(
      'initdb is not installed: run the check of a backup from the operations image, which carries a PostgreSQL server',
    );
  }
  return newest;
}

/**
 * Runs a program to its end, feeding it `input` when given; fails with its own last messages,
 * without the DETAIL and CONTEXT lines, which quote the row PostgreSQL was reading (§4.14: a name
 * or a birth date does not belong in a log).
 */
export async function runPgTool(
  command: string,
  args: string[],
  options: { env: NodeJS.ProcessEnv; input?: Readable; collect?: boolean },
): Promise<string> {
  const child = spawn(command, args, {
    env: options.env,
    stdio: [options.input ? 'pipe' : 'ignore', 'pipe', 'pipe'],
  });
  let stderr = '';
  const stdout: Buffer[] = [];
  child.stderr?.on('data', (chunk: Buffer) => {
    stderr = (stderr + chunk.toString()).slice(-4000);
  });
  child.stdout?.on('data', (chunk: Buffer) => {
    if (options.collect) stdout.push(chunk);
  });
  const exited = new Promise<number | null>((resolve, reject) => {
    child.once('error', reject);
    child.once('close', resolve);
  });
  if (options.input && child.stdin) {
    // A program that stops reading early (pg_restore --list) closes the pipe; its exit code counts.
    await Promise.all([
      pipeline(options.input, child.stdin).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'EPIPE' && error.code !== 'ERR_STREAM_PREMATURE_CLOSE') throw error;
      }),
      exited,
    ]);
  }
  const code = await exited;
  if (code !== 0) {
    const said = stderr
      .split('\n')
      .filter((line) => !/^\s*(DETAIL|CONTEXT):/.test(line))
      .join('\n');
    throw new Error(`${path.basename(command)} failed (exit ${code}): ${said.trim()}`);
  }
  return Buffer.concat(stdout).toString('utf8');
}
