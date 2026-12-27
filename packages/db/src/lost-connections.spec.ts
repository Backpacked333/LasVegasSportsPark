import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { sql } from 'kysely';
import { describe, expect, it } from 'vitest';
import { createPgDatabase } from './client';

const url = process.env['TEST_DATABASE_URL'];

/** §4.12 interruption-tolerant, §5.11: a database that restarts must not stop the API or worker. */
describe.skipIf(!url)('§5.11 lost database connections (PostgreSQL)', () => {
  const connectionString = url as string;

  async function backendPid(db: ReturnType<typeof createPgDatabase>['db']): Promise<number> {
    const { rows } = await sql<{ pid: number }>`select pg_backend_pid() as pid`.execute(db);
    return Number(rows[0]?.pid);
  }

  it('an idle connection the server closes is reported and the next query succeeds', async () => {
    const lost: Error[] = [];
    const app = createPgDatabase({
      connectionString,
      max: 1,
      onConnectionError: (error) => lost.push(error),
    });
    const admin = createPgDatabase({ connectionString, max: 1 });
    try {
      const pid = await backendPid(app.db);
      await sql`select pg_terminate_backend(${pid})`.execute(admin.db);
      await expect.poll(() => lost.length, { timeout: 5_000 }).toBe(1);
      expect((lost[0] as NodeJS.ErrnoException).code).toBe('57P01');
      expect(await backendPid(app.db)).not.toBe(pid);
    } finally {
      await app.close();
      await admin.close();
    }
  });

  it('a connection closed during a transaction fails that request only', async () => {
    const lost: Error[] = [];
    const app = createPgDatabase({
      connectionString,
      max: 1,
      onConnectionError: (error) => lost.push(error),
    });
    const admin = createPgDatabase({ connectionString, max: 1 });
    try {
      await expect(
        app.db.transaction().execute(async (trx) => {
          const pid = await backendPid(trx);
          await sql`select pg_terminate_backend(${pid})`.execute(admin.db);
          await expect.poll(() => lost.length, { timeout: 5_000 }).toBeGreaterThan(0);
          await sql`select 1`.execute(trx);
        }),
      ).rejects.toThrow();
      expect(await backendPid(app.db)).toBeGreaterThan(0);
    } finally {
      await app.close();
      await admin.close();
    }
  });

  it('without a handler the process logs one line without the connection string and keeps running', () => {
    // CommonJS, as the image runs it, and loadable by every Node 22: a named ES import of a
    // TypeScript file is refused by some of them.
    const program = `
      const { sql } = require('kysely');
      const { createPgDatabase } = require(${JSON.stringify(path.join(__dirname, 'client.ts'))});
      const url = process.env.TEST_DATABASE_URL;
      const app = createPgDatabase({ connectionString: url, max: 1 });
      const admin = createPgDatabase({ connectionString: url, max: 1 });
      const pid = async () => (await sql\`select pg_backend_pid() as pid\`.execute(app.db)).rows[0].pid;
      void (async () => {
        const first = await pid();
        await sql\`select pg_terminate_backend(\${first})\`.execute(admin.db);
        await new Promise((r) => setTimeout(r, 500));
        console.error('recovered', (await pid()) !== first);
        await app.close();
        await admin.close();
      })();
    `;
    const run = spawnSync(process.execPath, ['--require', 'tsx/cjs', '-e', program], {
      env: process.env,
      encoding: 'utf8',
      cwd: __dirname,
    });
    expect(run.stderr).toContain('recovered true');
    expect(run.status).toBe(0);
    const line = run.stderr.split('\n').find((l) => l.startsWith('{'));
    expect(JSON.parse(line ?? '{}')).toMatchObject({ context: 'Database', code: '57P01' });
    expect(run.stderr).not.toContain(connectionString);
  }, 30_000);

  it('§5.9: the statement timeout is set after connecting, as a session pooler requires', async () => {
    const app = createPgDatabase({ connectionString, max: 2, statementTimeoutMs: 4_000 });
    try {
      const read = (): Promise<string | undefined> =>
        sql<{ v: string }>`select current_setting('statement_timeout') as v`
          .execute(app.db)
          .then((r) => r.rows[0]?.v);
      expect(await Promise.all([read(), read(), read()])).toEqual(['4s', '4s', '4s']);
      const { rows } = await sql<{ source: string }>`
        select source from pg_settings where name = 'statement_timeout'
      `.execute(app.db);
      // 'session' is SET; 'client' would be a start-up parameter, which a pooler refuses.
      expect(rows[0]?.source).toBe('session');
    } finally {
      await app.close();
    }
  });
});
