import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import path from 'node:path';
import type { Readable, Writable } from 'node:stream';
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
  // psql only sends the SQL it is given, so any version will do.
  const fits =
    name === 'psql' ||
    (name === 'pg_restore' ? found < 17 || serverMajor >= 17 : found >= serverMajor);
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
 * What a program said, without its DETAIL and CONTEXT, which quote the row PostgreSQL was reading
 * (§4.14: a name or a birth date does not belong in a log). Both can run over several lines: a
 * constraint that fails inside a function names the function first and the row below it.
 */
function withoutRows(stderr: string): string {
  let quoting = false;
  return stderr
    .split('\n')
    .filter((line) => {
      if (/^\s*(DETAIL|CONTEXT):/.test(line)) quoting = true;
      else if (/^(pg_\w+|psql|initdb)[: ]|^\s*(ERROR|WARNING|NOTICE|HINT|QUERY):/.test(line)) {
        quoting = false;
      }
      return !quoting;
    })
    .join('\n')
    .trim();
}

/** The last messages of a program, and its exit code once it has ended. */
function watched(child: ChildProcess): { said: () => string; exited: Promise<number | null> } {
  let stderr = '';
  child.stderr?.on('data', (chunk: Buffer) => {
    stderr = (stderr + chunk.toString()).slice(-4000);
  });
  const exited = new Promise<number | null>((resolve, reject) => {
    child.once('error', reject);
    child.once('close', resolve);
  });
  return { said: () => withoutRows(stderr), exited };
}

/**
 * Gives a program its input. One that stops reading early, or dies, closes the pipe: which error a
 * write then gets (EPIPE, ECONNRESET, ECANCELED) is chance, and only its exit code and its own
 * words say why. An input that cannot be read is an error of its own.
 */
async function feed(input: Readable, stdin: Writable): Promise<void> {
  await pipeline(input, stdin).catch((error: NodeJS.ErrnoException) => {
    if (error.syscall !== 'write' && !error.code?.startsWith('ERR_STREAM_')) throw error;
  });
}

/** Runs a program to its end, feeding it `input` when given; fails with its own last messages. */
export async function runPgTool(
  command: string,
  args: string[],
  options: { env: NodeJS.ProcessEnv; input?: Readable; collect?: boolean },
): Promise<string> {
  const child = spawn(command, args, {
    env: options.env,
    stdio: [options.input ? 'pipe' : 'ignore', 'pipe', 'pipe'],
  });
  const { said, exited } = watched(child);
  const stdout: Buffer[] = [];
  child.stdout?.on('data', (chunk: Buffer) => {
    if (options.collect) stdout.push(chunk);
  });
  if (options.input && child.stdin) await Promise.all([feed(options.input, child.stdin), exited]);
  const code = await exited;
  if (code !== 0) {
    throw new Error(`${path.basename(command)} failed (exit ${code}): ${said()}`);
  }
  return Buffer.concat(stdout).toString('utf8');
}

const NO_SEARCH_PATH = "SELECT pg_catalog.set_config('search_path', '', false);";

/**
 * Loads an archive's `entries` into the database behind `env` in one transaction: psql runs the
 * SQL that pg_restore writes, and the commit is sent only once pg_restore has ended well.
 *
 * pg_restore cannot do it alone: it loads the rows with an empty search path, where a check
 * constraint whose function calls another one of ours by its plain name (migration 0209: rentals,
 * memberships, credit packs, parties) fails on the first such row, and with it the whole restore.
 * Every name an archive writes carries its schema, so the path changes nothing else.
 */
export async function loadArchive(options: {
  serverMajor: number;
  entries: string;
  input: Readable;
  env: NodeJS.ProcessEnv;
}): Promise<void> {
  const { serverMajor, entries, input, env } = options;
  const [restore, psql] = [pgTool('pg_restore', serverMajor), pgTool('psql', serverMajor)];
  const reader = spawn(
    restore,
    ['--no-owner', '--no-privileges', `--use-list=${entries}`, '--file=-'],
    { env: process.env, stdio: ['pipe', 'pipe', 'pipe'] },
  );
  const read = watched(reader);
  const writer = spawn(
    psql,
    // Terse: the message without its DETAIL, HINT and CONTEXT, which may quote a row.
    ['--no-psqlrc', '--quiet', '--set=ON_ERROR_STOP=1', '--set=VERBOSITY=terse', '--file=-'],
    { env, stdio: ['pipe', 'ignore', 'pipe'] },
  );
  const written = watched(writer);
  // Once psql has ended nobody takes what pg_restore writes, and it would wait for that for ever.
  writer.once('close', () => reader.kill());
  const fed = feed(input, reader.stdin);

  async function* script(): AsyncGenerator<Buffer | string> {
    yield 'BEGIN;\n';
    let head = Buffer.alloc(0);
    let started = false;
    for await (const chunk of reader.stdout) {
      if (started) {
        yield chunk as Buffer;
        continue;
      }
      head = Buffer.concat([head, chunk as Buffer]);
      const at = head.indexOf(NO_SEARCH_PATH);
      if (at < 0) continue;
      started = true;
      yield head.subarray(0, at);
      yield NO_SEARCH_PATH.replace("''", "'public'");
      yield head.subarray(at + NO_SEARCH_PATH.length);
    }
    if ((await read.exited) !== 0) throw new Error('pg_restore did not finish');
    if (!started) throw new Error('the archive does not set its search path as expected');
    await fed;
    yield 'COMMIT;\n';
  }

  // All four, so that no program is still at work when this answers.
  const failure = (work: Promise<unknown>): Promise<unknown> =>
    work.then(
      () => null,
      (error: unknown) => error,
    );
  const [unreadable, loading, readCode, writeCode] = await Promise.all([
    failure(fed),
    failure(pipeline(script, writer.stdin)),
    read.exited,
    written.exited,
  ]);
  if (unreadable) throw unreadable;
  // The one that failed first has the reason. When psql stops, pg_restore only complains that
  // nobody reads what it writes; when pg_restore stops, psql complains about half a row.
  const unread =
    reader.killed ||
    reader.signalCode === 'SIGPIPE' ||
    /broken pipe|connection reset by peer/i.test(read.said());
  if (readCode !== 0 && !(writeCode !== 0 && unread)) {
    throw new Error(`pg_restore failed (exit ${readCode}): ${read.said()}`);
  }
  if (writeCode !== 0) throw new Error(`psql failed (exit ${writeCode}): ${written.said()}`);
  if (loading) throw loading;
}
