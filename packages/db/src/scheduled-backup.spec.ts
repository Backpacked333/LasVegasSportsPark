import { chmodSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { newId } from '@sportspark/contracts';
import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  recordRestore,
  REQUIRED_EXTENSIONS,
  restorableEntries,
  restoreBackup,
  verifyRestore,
  writeBackup,
  type BackupManifest,
} from './backup';
import { parseBackupKey } from './backup-crypto';
import { createPgDatabase, createPgliteDatabase, type Db } from './client';
import { loadMigrationFiles, migrateToLatest } from './migrate';
import { loadArchive, runPgTool } from './pg-tools';
import {
  backupDue,
  backupFileName,
  backupTakenAt,
  checkLatestBackup,
  expiredBackups,
  lastScheduledTime,
  listBackups,
  readBackupLedger,
  backupFailureKind,
  readBackupSettings,
  recordBackupFailure,
  runScheduledBackup,
} from './scheduled-backup';

const KEY = 'ab'.repeat(32);
const at = (iso: string): Date => new Date(iso);

describe('§5.8 scheduled backup settings', () => {
  it('is off only when no destination is configured', () => {
    expect(readBackupSettings({})).toBeNull();
    expect(readBackupSettings({ BACKUP_ENCRYPTION_KEY: KEY })).toBeNull();
    expect(readBackupSettings({ BACKUP_DIR: '/b', BACKUP_ENCRYPTION_KEY: KEY })).toMatchObject({
      directory: '/b',
      storage: null,
      atMinuteUtc: 10 * 60 + 30,
      retentionDays: 30,
      minimumKept: 7,
      checkEveryDays: 30,
    });
  });

  it('§4.14: a destination without an encryption key is refused, never written in the clear', () => {
    expect(() => readBackupSettings({ BACKUP_DIR: '/b' })).toThrow(/BACKUP_ENCRYPTION_KEY must be/);
  });

  it('names the setting that is missing or wrong', () => {
    const base = { BACKUP_DIR: '/b', BACKUP_ENCRYPTION_KEY: KEY };
    expect(() => readBackupSettings({ ...base, BACKUP_AT_UTC: '24:00' })).toThrow(/BACKUP_AT_UTC/);
    expect(() => readBackupSettings({ ...base, BACKUP_RETENTION_DAYS: '0' })).toThrow(
      /BACKUP_RETENTION_DAYS must be a whole number of at least 1/,
    );
    expect(() =>
      readBackupSettings({ ...base, BACKUP_S3_ENDPOINT: 'https://storage.example.test' }),
    ).toThrow(/BACKUP_S3_BUCKET is required/);
  });
});

describe('§5.8 when a backup is due and which copies are removed', () => {
  it('is due once per day after the scheduled time, and at once after an outage', () => {
    const minute = 10 * 60 + 30;
    expect(lastScheduledTime(at('2026-12-23T10:29:59Z'), minute)).toEqual(
      at('2026-12-22T10:30:00Z'),
    );
    expect(lastScheduledTime(at('2026-12-23T10:30:00Z'), minute)).toEqual(
      at('2026-12-23T10:30:00Z'),
    );
    expect(backupDue(null, at('2026-12-23T00:00:00Z'), minute)).toBe(true);
    const yesterday = at('2026-12-22T10:31:00Z');
    expect(backupDue(yesterday, at('2026-12-23T10:29:00Z'), minute)).toBe(false);
    expect(backupDue(yesterday, at('2026-12-23T10:30:00Z'), minute)).toBe(true);
    // The server was off at the scheduled time.
    expect(backupDue(at('2026-12-20T10:31:00Z'), at('2026-12-23T03:00:00Z'), minute)).toBe(true);
  });

  it('removes copies older than the retention, never the newest ones, never another file', () => {
    const name = (iso: string): string => backupFileName(at(iso), 'abc123');
    const old = ['2026-10-01T00:00:00Z', '2026-10-02T00:00:00Z', '2026-10-03T00:00:00Z'].map(name);
    const recent = name('2026-12-22T00:00:00Z');
    const names = ['notes.txt', recent, ...old, `${old[0]}.manifest.json`];
    const now = at('2026-12-23T00:00:00Z');
    expect(expiredBackups(names, now, 30, 1).sort()).toEqual(old);
    expect(expiredBackups(names, now, 30, 2)).toEqual(old.slice(0, 2).reverse());
    // Backups stopped months ago: the last ones stay.
    expect(expiredBackups(old, now, 30, 7)).toEqual([]);
    expect(backupTakenAt(old[0] as string)).toEqual(at('2026-10-01T00:00:00Z'));
    expect(backupTakenAt('sportspark.dump')).toBeNull();
  });
});

describe('SPK-AT-028: what a restore leaves out', () => {
  it('skips the schema and the extensions a managed database already has, and nothing else', () => {
    const list = [
      ';',
      '; Archive created at 2026-12-23',
      '5; 2615 2200 SCHEMA - public pg_database_owner',
      '9999; 0 0 COMMENT - SCHEMA public pg_database_owner',
      '9998; 0 0 ACL - SCHEMA public pg_database_owner',
      '2; 3079 16385 EXTENSION - btree_gist ',
      '9997; 0 0 COMMENT - EXTENSION btree_gist ',
      '300; 1255 1 FUNCTION public forbid_mutation() postgres',
      '301; 1259 2 TABLE public organizations postgres',
      '9000; 0 0 COMMENT public TABLE organizations postgres',
      '400; 0 2 TABLE DATA public organizations postgres',
    ].join('\n');
    expect(restorableEntries(list).split('\n')).toEqual([
      ';',
      '; Archive created at 2026-12-23',
      '300; 1255 1 FUNCTION public forbid_mutation() postgres',
      '301; 1259 2 TABLE public organizations postgres',
      '9000; 0 0 COMMENT public TABLE organizations postgres',
      '400; 0 2 TABLE DATA public organizations postgres',
    ]);
  });

  it('knows every extension the migrations create', async () => {
    const created = (await loadMigrationFiles()).flatMap((f) =>
      [...f.sql.matchAll(/create extension (?:if not exists )?"?(\w+)/gi)].map((m) => m[1]),
    );
    expect([...new Set(created)]).toEqual([...REQUIRED_EXTENSIONS]);
  });
});

describe('§5.11 the backup records in the database (migration 0027)', () => {
  let ctx: Awaited<ReturnType<typeof createPgliteDatabase>>;
  beforeAll(async () => {
    ctx = await createPgliteDatabase();
    await migrateToLatest(ctx.db);
  });
  afterAll(() => ctx.close());

  it('the database refuses changed records, unencrypted backups and empty destinations', async () => {
    const insert = (id: string, encrypted: boolean, destinations: string) =>
      sql`insert into database_backups
            (id, backup_id, taken_at, file_name, size_bytes, sha256, encrypted, destinations, migrations_digest)
          values (${id}::uuid, ${`backup-${id}`}, now(), 'x.dump.enc', 10, ${'a'.repeat(64)}, ${encrypted},
                  ${destinations}::text[], 'digest')`.execute(ctx.db);
    const id = '01a1c000-0000-7000-8000-0000000000b1';
    await insert(id, true, '{directory}');
    await expect(
      insert('01a1c000-0000-7000-8000-0000000000b2', false, '{directory}'),
    ).rejects.toThrow(/database_backups_encrypted_check/);
    await expect(insert('01a1c000-0000-7000-8000-0000000000b3', true, '{}')).rejects.toThrow(
      /database_backups_destinations_check/,
    );
    await expect(sql`update database_backups set size_bytes = 11`.execute(ctx.db)).rejects.toThrow(
      /append-only|forbid/i,
    );
    await expect(sql`delete from database_backups`.execute(ctx.db)).rejects.toThrow(
      /append-only|forbid/i,
    );
    await sql`insert into database_backup_checks (id, backup_id, checked_at, passed)
              values (${id}::uuid, 'backup-1', now(), false)`.execute(ctx.db);
    await expect(sql`delete from database_backup_checks`.execute(ctx.db)).rejects.toThrow(
      /append-only|forbid/i,
    );
    const ledger = await readBackupLedger(ctx.db);
    expect(ledger.lastBackupAt).toBeInstanceOf(Date);
    // A failed check is not a check that passed.
    expect(ledger.lastCheckAt).toBeNull();
  });

  it('SPK-AT-028: a copy that cannot be restored at all is a failed check, not a missing one', async () => {
    const directory = mkdtempSync(path.join(os.tmpdir(), 'spk-damaged-'));
    const settings = readBackupSettings({ BACKUP_DIR: directory, BACKUP_ENCRYPTION_KEY: KEY });
    if (!settings) throw new Error('settings expected');
    const name = backupFileName(at('2026-12-22T10:30:00Z'), 'abc123');
    writeFileSync(path.join(directory, name), 'the disk returned something else');
    writeFileSync(path.join(directory, `${name}.manifest.json`), '{"backupId":"damaged-1"');
    const checkedAt = at('2026-12-23T11:00:00Z');
    const result = await checkLatestBackup(ctx.db, settings, { now: () => checkedAt });
    expect(result).toMatchObject({ file: name, passed: false });
    const rows = await ctx.db
      .selectFrom('database_backup_checks')
      .select(['backup_id', 'passed', 'detail'])
      .where('checked_at', '=', checkedAt)
      .execute();
    // GET /v1/ready reads this row; without it nobody is told (alerts.md: backup_check).
    expect(rows).toEqual([
      {
        backup_id: name,
        passed: false,
        detail: expect.objectContaining({ file: name, error: expect.any(String) }),
      },
    ]);
  });
});

describe('§5.11 an attempt to back up that failed is recorded (migration 0045)', () => {
  let ctx: Awaited<ReturnType<typeof createPgliteDatabase>>;
  beforeAll(async () => {
    ctx = await createPgliteDatabase();
    await migrateToLatest(ctx.db);
  });
  afterAll(() => ctx.close());

  it('says what stood in the way in one word, from the errors the attempt really ends with', async () => {
    const attempt = (env: NodeJS.ProcessEnv) => {
      const settings = readBackupSettings({ BACKUP_ENCRYPTION_KEY: KEY, ...env });
      if (!settings) throw new Error('settings expected');
      return runScheduledBackup(
        ctx.db,
        { connectionString: 'postgres://nobody@127.0.0.1:1/none' },
        settings,
      ).then(
        () => 'it worked',
        (error: unknown) => backupFailureKind(error),
      );
    };
    const file = path.join(mkdtempSync(path.join(os.tmpdir(), 'spk-folder-')), 'a-file');
    writeFileSync(file, '');
    expect(await attempt({ BACKUP_DIR: path.join(file, 'below') })).toBe('folder');
    let answer = 403;
    const server = createServer((request, response) => {
      request.resume().on('end', () => {
        response.statusCode = answer;
        response.end('<Error><Code>Refused</Code></Error>');
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const storage = readBackupSettings({
      BACKUP_ENCRYPTION_KEY: KEY,
      BACKUP_S3_ENDPOINT: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
      BACKUP_S3_BUCKET: 'copies',
      BACKUP_S3_ACCESS_KEY_ID: 'id',
      BACKUP_S3_SECRET_ACCESS_KEY: 'secret',
    })?.storage;
    const upload = () =>
      storage?.upload('x', file, 'a'.repeat(64)).then(
        () => 'it worked',
        (error: unknown) => backupFailureKind(error),
      );
    expect(await upload()).toBe('storage_refused');
    answer = 503;
    expect(await upload()).toBe('storage_away');
    await new Promise((resolve) => server.close(resolve));
    expect(await upload()).toBe('storage_away');

    const full = Object.assign(new Error('ENOSPC: no space left on device, write'), {
      code: 'ENOSPC',
    });
    expect(backupFailureKind(full)).toBe('disk_full');
    try {
      readBackupSettings({ BACKUP_DIR: '/b' });
      expect.unreachable();
    } catch (error) {
      expect(backupFailureKind(error)).toBe('settings');
    }
    expect(backupFailureKind(new Error('something new'))).toBe('other');
    expect(backupFailureKind(undefined)).toBe('other');
  }, 30_000);

  it('keeps the kind and never the text, counts a service that starts again and again once, and changes nothing', async () => {
    const rows = () => ctx.db.selectFrom('database_backup_failures').selectAll().execute();
    const error = new Error('connect to https://storage.example.test/copies failed');
    // One row from while the clock was a day ahead keeps no later failure out.
    await sql`insert into database_backup_failures (id, kind, created_at)
              values (${newId()}, 'folder', now() + interval '1 day')`.execute(ctx.db);
    await recordBackupFailure(ctx.db, error, 'abc123');
    await recordBackupFailure(ctx.db, error, 'abc123');
    expect(await rows()).toEqual([
      expect.objectContaining({ kind: 'folder' }),
      expect.objectContaining({ kind: 'other', app_version: 'abc123' }),
    ]);
    expect(JSON.stringify(await rows())).not.toContain('storage.example.test');
    await expect(
      sql`update database_backup_failures set kind = 'folder'`.execute(ctx.db),
    ).rejects.toThrow(/append-only|forbid/i);
    await expect(sql`delete from database_backup_failures`.execute(ctx.db)).rejects.toThrow(
      /append-only|forbid/i,
    );
    await expect(
      sql`insert into database_backup_failures (id, kind)
          values ('01a1c000-0000-7000-8000-0000000000c1'::uuid, 'a host name')`.execute(ctx.db),
    ).rejects.toThrow(/database_backup_failures_kind_check/);
  });
});

describe('§4.14 what a PostgreSQL program says reaches the log without the rows it was reading', () => {
  it('keeps the error and drops the lines that quote a row', async () => {
    const said = [
      'pg_restore: error: COPY failed for table "persons": ERROR:  duplicate key value',
      'DETAIL:  Key (given_name, date_of_birth)=(Robin, 2017-04-05) already exists.',
      'CONTEXT:  COPY persons, line 7: "Robin 2017-04-05"',
    ].join('\n');
    const failure = runPgTool('sh', ['-c', 'printf "%s" "$SAID" >&2; exit 1'], {
      env: { ...process.env, SAID: said },
    });
    await expect(failure).rejects.toThrow(/COPY failed for table "persons"/);
    await expect(failure).rejects.not.toThrow(/Robin|2017/);
  });

  it('drops the row also when the context names a function first', async () => {
    const said = [
      'psql:<stdin>:90: ERROR:  function is_whole(jsonb) does not exist',
      "QUERY:  is_whole(terms->'days')",
      'CONTEXT:  PL/pgSQL function terms_valid(jsonb) line 6 at RETURN',
      'COPY persons, line 7: "Robin 2017-04-05"',
      'psql:<stdin>:91: ERROR:  another one',
    ].join('\n');
    const failure = runPgTool('sh', ['-c', 'printf "%s" "$SAID" >&2; exit 1'], {
      env: { ...process.env, SAID: said },
    });
    await expect(failure).rejects.toThrow(/is_whole\(terms->'days'\)\n.*another one/);
    await expect(failure).rejects.not.toThrow(/Robin|2017/);
  });
});

describe('SPK-AT-028: a restore ends, and says why, when one of its two programs stops', () => {
  const before = process.env['PATH'];
  const dir = mkdtempSync(path.join(os.tmpdir(), 'spk-tools-'));
  const tool = (name: string, version: string, body: string): void => {
    const file = path.join(dir, name);
    writeFileSync(
      file,
      `#!/bin/sh\n[ "$1" = --version ] && { echo "${name} (PostgreSQL) ${version}"; exit 0; }\n${body}\n`,
    );
    chmodSync(file, 0o755);
  };
  const HEAD = `echo "SELECT pg_catalog.set_config('search_path', '', false);"`;
  const load = (serverMajor = 99): Promise<string> =>
    loadArchive({
      serverMajor,
      entries: 'entries.txt',
      input: Readable.from([Buffer.from('archive')]),
      env: process.env,
    }).then(
      () => 'loaded',
      (error: Error) => error.message,
    );
  beforeAll(() => {
    process.env['PATH'] = `${dir}:${before}`;
  });
  afterAll(() => {
    process.env['PATH'] = before;
  });

  it('psql that ends at once: the reader of the copy does not wait for ever', async () => {
    tool('pg_restore', '99.1', `${HEAD}\nexec head -c 3000000 /dev/zero`);
    tool('psql', '99.1', 'echo "psql: error: no such database" >&2; exit 2');
    // Whether the reader noticed by itself was chance: about one try in three hung.
    for (let i = 0; i < 25; i += 1) {
      expect(await load()).toBe('psql failed (exit 2): psql: error: no such database');
    }
  }, 30_000);

  it('a reader that is stopped is named, not the half row psql then complains about', async () => {
    tool('pg_restore', '99.1', `${HEAD}\necho "half a"\nkill -9 $$`);
    tool('psql', '99.1', 'cat > /dev/null; echo "ERROR:  missing data" >&2; exit 3');
    expect(await load()).toBe('pg_restore failed (exit null): ');
  });

  it('the commit is sent only for a whole archive, and psql may be older than the server', async () => {
    const got = path.join(dir, 'got.sql');
    tool('psql', '16.1', `cat > ${got}`);
    tool('pg_restore', '99.1', `${HEAD}\necho "select 1;"`);
    expect(await load()).toBe('loaded');
    expect(readFileSync(got, 'utf8')).toBe(
      "BEGIN;\nSELECT pg_catalog.set_config('search_path', 'public', false);\nselect 1;\nCOMMIT;\n",
    );
    tool(
      'pg_restore',
      '99.1',
      `${HEAD}\necho "select 1;"; echo "pg_restore: error: cut" >&2; exit 1`,
    );
    expect(await load()).toBe('pg_restore failed (exit 1): pg_restore: error: cut');
    expect(readFileSync(got, 'utf8')).not.toContain('COMMIT');
  });

  it('a copy that cannot be read to its end is not committed', async () => {
    const got = path.join(dir, 'got.sql');
    tool('psql', '99.1', `cat > ${got}`);
    // It has all it needs before the copy turns out to be unreadable.
    tool('pg_restore', '99.1', `${HEAD}\necho "select 1;"\ncat > /dev/null`);
    const input = Readable.from(
      (async function* () {
        yield Buffer.from('archive');
        throw new Error('the disk did not answer');
      })(),
    );
    await expect(
      loadArchive({ serverMajor: 99, entries: 'entries.txt', input, env: process.env }),
    ).rejects.toThrow('the disk did not answer');
    expect(readFileSync(got, 'utf8')).not.toContain('COMMIT');
  });
});

const url = process.env['TEST_DATABASE_URL'];

describe.skipIf(!url)('SPK-AT-028: backup and restore with the PostgreSQL tools', () => {
  const PARK = '01a1c000-0000-7000-8000-0000000000c1';
  const suffix = `${process.pid}_${Math.floor(Number(process.hrtime.bigint() % 1_000_000n))}`;
  const names = { source: `spk_backup_src_${suffix}`, target: `spk_backup_dst_${suffix}` };
  const connection = (name: string): { connectionString: string } => {
    const u = new URL(url as string);
    u.pathname = `/${name}`;
    return { connectionString: u.toString() };
  };
  let admin: ReturnType<typeof createPgDatabase>;
  let source: ReturnType<typeof createPgDatabase>;
  let target: ReturnType<typeof createPgDatabase>;

  /** What a managed project holds beside the application's schema. */
  async function providerObjects(db: Db): Promise<void> {
    await sql.raw(`create schema auth; create table auth.users (id int primary key);`).execute(db);
    await sql`insert into auth.users values (1)`.execute(db);
  }

  /** One catalog entry of every kind whose terms a constraint checks (migration 0209). */
  async function catalogEntries(db: Db): Promise<void> {
    const resource = '01a1c000-0000-7000-8000-0000000000d1';
    const resources = { count: 1, resourceIds: [resource] };
    const scopes = {
      rental_resource: {
        resources,
        staffing: [{ kind: 'supervisor', role: 'lead', count: 1, qualifications: [] }],
      },
      membership_benefit: {
        attendance: { mode: 'none' },
        term: { kind: 'from_confirmation', lengthDays: 365 },
        renewal: { noticeLeadDays: 14 },
      },
      package_credits: {
        credits: 10,
        appliesTo: { offeringIds: [resource] },
        expiry: { kind: 'days_after_issue', days: 90 },
      },
      party_package: {
        resources,
        staffing: [],
        durationMinutes: 120,
        guestLimit: 20,
        equipmentAssetIds: [],
      },
    };
    for (const [n, [kind, scope]] of Object.entries(scopes).entries()) {
      await sql`insert into entitlement_definitions
                  (id, organization_id, name, kind, scope, equivalence_scope, created_by)
                values (${`01a1c000-0000-7000-8000-0000000000e${n}`}, ${PARK}, ${kind}, ${kind},
                  ${JSON.stringify(scope)}::jsonb, 'none', '{"kind":"system"}'::jsonb)`.execute(db);
    }
  }

  beforeAll(async () => {
    admin = createPgDatabase({ connectionString: url as string, max: 1 });
    for (const name of Object.values(names)) {
      await sql.raw(`create database ${name}`).execute(admin.db);
    }
    source = createPgDatabase({ ...connection(names.source), max: 2 });
    target = createPgDatabase({ ...connection(names.target), max: 2 });
    await migrateToLatest(source.db);
    await providerObjects(source.db);
    await providerObjects(target.db);
    await sql`insert into organizations (id, slug, name)
              values (${PARK}, 'park', 'The Park')`.execute(source.db);
    await catalogEntries(source.db);
  }, 120_000);
  afterAll(async () => {
    await source?.close();
    await target?.close();
    for (const name of Object.values(names)) {
      await sql.raw(`drop database if exists ${name} with (force)`).execute(admin.db);
    }
    await admin.close();
  });

  it('the daily run writes an encrypted copy, records it, and it restores beside a provider’s schemas', async () => {
    const directory = mkdtempSync(path.join(os.tmpdir(), 'spk-daily-'));
    const settings = readBackupSettings({ BACKUP_DIR: directory, BACKUP_ENCRYPTION_KEY: KEY });
    if (!settings) throw new Error('settings expected');
    const expired = path.join(directory, backupFileName(at('2026-01-01T00:00:00Z'), 'abc123'));
    writeFileSync(expired, 'old');
    writeFileSync(`${expired}.manifest.json`, '{}');
    const result = await runScheduledBackup(
      source.db,
      connection(names.source),
      { ...settings, minimumKept: 1 },
      { now: () => at('2026-12-23T10:30:00Z'), appVersion: 'build-a' },
    );
    expect(result).toMatchObject({ recorded: true, removed: [path.basename(expired)] });
    expect(readdirSync(directory).sort()).toEqual([result.file, `${result.file}.manifest.json`]);
    expect((await listBackups(settings)).map((b) => b.name)).toEqual([result.file]);
    const file = path.join(directory, result.file);
    expect(readFileSync(file).toString('latin1')).not.toContain('The Park');

    const { rows } = await sql<Record<string, unknown>>`
      select backup_id, encrypted, app_version, destinations from database_backups
    `.execute(source.db);
    expect(rows).toEqual([
      {
        backup_id: result.backupId,
        encrypted: true,
        app_version: 'build-a',
        destinations: [`directory ${directory}`],
      },
    ]);
    expect((await readBackupLedger(source.db)).lastBackupAt).toBeInstanceOf(Date);

    const manifest = JSON.parse(readFileSync(`${file}.manifest.json`, 'utf8')) as BackupManifest;
    // Without the key, or with a damaged file, nothing is written to the target.
    await expect(
      restoreBackup(target.db, connection(names.target), { file, manifest }),
    ).rejects.toThrow(/BACKUP_ENCRYPTION_KEY/);
    await restoreBackup(target.db, connection(names.target), {
      file,
      manifest,
      key: parseBackupKey(KEY),
    });
    const verification = await verifyRestore(target.db, manifest);
    expect(verification).toMatchObject({ ok: true, faithful: true, rowCountDifferences: [] });
    await recordRestore(target.db, { manifest, verification, operator: 'test' });
    const park = await sql<{ name: string }>`select name from organizations`.execute(target.db);
    expect(park.rows).toEqual([{ name: 'The Park' }]);
    // The restored database refuses what the original refuses.
    await expect(sql`delete from database_restores`.execute(target.db)).rejects.toThrow();
    // The provider's own table was neither dumped nor touched.
    const auth = await sql<{ n: string }>`select count(*) as n from auth.users`.execute(target.db);
    expect(Number(auth.rows[0]?.n)).toBe(1);
  }, 120_000);

  it('SPK-AT-028: a copy that ends too early leaves nothing behind in the target', async () => {
    const directory = mkdtempSync(path.join(os.tmpdir(), 'spk-cut-'));
    const whole = path.join(directory, 'whole.dump');
    const { manifest } = await writeBackup(source.db, connection(names.source), { file: whole });
    const cut = path.join(directory, 'cut.dump');
    const content = readFileSync(whole);
    writeFileSync(cut, content.subarray(0, content.length - 2000));
    const name = `${names.target}_cut`;
    await sql.raw(`create database ${name}`).execute(admin.db);
    const empty = createPgDatabase({ ...connection(name), max: 1 });
    try {
      await expect(
        restoreBackup(empty.db, connection(name), { file: cut, manifest }),
      ).rejects.toThrow(/^pg_restore failed \(exit 1\): [^\n]*$/);
      const left = await sql`select 1 from pg_tables where schemaname = 'public'`.execute(empty.db);
      expect(left.rows).toEqual([]);
    } finally {
      await empty.close();
      await sql.raw(`drop database if exists ${name} with (force)`).execute(admin.db);
    }
  }, 120_000);

  /** A copy of a database that holds one table more than ours. */
  async function copyOf(
    statements: (db: string) => string,
    work: (copy: {
      file: string;
      manifest: BackupManifest;
      target: ReturnType<typeof createPgDatabase>;
      into: { connectionString: string };
    }) => Promise<void>,
  ): Promise<void> {
    const [from, to] = [`${names.source}_x`, `${names.target}_x`];
    for (const name of [from, to]) await sql.raw(`create database ${name}`).execute(admin.db);
    const filled = createPgDatabase({ ...connection(from), max: 2 });
    const empty = createPgDatabase({ ...connection(to), max: 1 });
    try {
      await sql
        .raw('create table schema_migrations (version text, checksum text)')
        .execute(filled.db);
      await sql.raw(statements(from)).execute(filled.db);
      const file = path.join(mkdtempSync(path.join(os.tmpdir(), 'spk-x-')), 'x.dump');
      const { manifest } = await writeBackup(filled.db, connection(from), { file });
      await work({ file, manifest, target: empty, into: connection(to) });
      const left = await sql`select 1 from pg_tables where schemaname = 'public'`.execute(empty.db);
      expect(left.rows).toEqual([]);
    } finally {
      await filled.close();
      await empty.close();
      for (const name of [from, to]) {
        await sql.raw(`drop database if exists ${name} with (force)`).execute(admin.db);
      }
    }
  }

  it('§4.14: a row that a restore refuses is not quoted, whatever is written in it', async () => {
    await copyOf(
      (db) => `create table notes (id int, note text check (current_database() = '${db}'));
               insert into notes values (1, E'Robin 2017-04-05\nWARNING: allergic to nuts\nHINT: call her aunt')`,
      async ({ file, manifest, target: empty, into }) => {
        const failure = await restoreBackup(empty.db, into, { file, manifest }).catch(
          (error: unknown) => String(error),
        );
        expect(failure).toMatch(/psql failed \(exit 3\): .*"notes" violates check constraint/);
        expect(failure).not.toMatch(/Robin|2017|nuts|aunt/);
      },
    );
  }, 60_000);

  it('§5.8: a copy whose upload failed is sent again, not taken again until the disk is full', async () => {
    const directory = mkdtempSync(path.join(os.tmpdir(), 'spk-upload-'));
    const stored = new Map<string, number>();
    let refuse = true;
    const server = createServer((request, response) => {
      let size = 0;
      request.on('data', (chunk: Buffer) => (size += chunk.length));
      request.on('end', () => {
        if (request.method === 'PUT' && refuse) response.statusCode = 503;
        else if (request.method === 'PUT') stored.set(path.basename(request.url ?? ''), size);
        response.end();
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const settings = readBackupSettings({
        BACKUP_DIR: directory,
        BACKUP_ENCRYPTION_KEY: KEY,
        BACKUP_S3_ENDPOINT: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
        BACKUP_S3_BUCKET: 'copies',
        BACKUP_S3_ACCESS_KEY_ID: 'id',
        BACKUP_S3_SECRET_ACCESS_KEY: 'secret',
      });
      if (!settings) throw new Error('settings expected');
      const run = (time: string) =>
        runScheduledBackup(source.db, connection(names.source), settings, {
          now: () => at(time),
          resume: true,
        });
      await expect(run('2026-12-24T10:30:00Z')).rejects.toThrow(/answered 503/);
      await expect(run('2026-12-24T10:45:00Z')).rejects.toThrow(/answered 503/);
      const waiting = readdirSync(directory).sort();
      expect(waiting).toHaveLength(2);
      refuse = false;
      const done = await run('2026-12-24T11:00:00Z');
      expect(done).toMatchObject({ file: waiting[0], recorded: true });
      expect([...stored.keys()].sort()).toEqual(waiting);
      // The next day has a copy of its own. Damaged on the disk while it waits, it is not sent.
      refuse = true;
      await expect(run('2026-12-25T10:30:00Z')).rejects.toThrow(/answered 503/);
      const next = readdirSync(directory).filter((n) => /^sportspark-20261225.*\.enc$/.test(n));
      expect(next).toHaveLength(1);
      writeFileSync(path.join(directory, next[0] as string), 'damaged');
      refuse = false;
      expect((await run('2026-12-25T10:45:00Z')).file).not.toBe(next[0]);
    } finally {
      server.close();
    }
  }, 120_000);

  it('a failed dump leaves no file with the name of a backup', async () => {
    const directory = mkdtempSync(path.join(os.tmpdir(), 'spk-failed-'));
    const file = path.join(directory, 'x.dump');
    const error = await writeBackup(
      source.db,
      { connectionString: 'postgres://nobody@127.0.0.1:1/none' },
      { file },
    ).catch((caught: unknown) => caught);
    expect(String(error)).toMatch(/pg_dump failed/);
    expect(backupFailureKind(error)).toBe('database');
    expect(readdirSync(directory)).toEqual([]);
  }, 30_000);
});
