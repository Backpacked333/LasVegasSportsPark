import { mkdtemp, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createPgDatabase, createPgliteDatabase } from './client';
import {
  loadMigrationFiles,
  migrateToLatest,
  migrationStatus,
  openRelationsOfOtherRoles,
  tablesWithoutRowLevelSecurity,
  viewsWithOwnerRights,
} from './migrate';

describe('migration runner', () => {
  let ctx: Awaited<ReturnType<typeof createPgliteDatabase>>;

  beforeAll(async () => {
    ctx = await createPgliteDatabase();
  });
  afterAll(async () => {
    await ctx.close();
  });

  it('applies the repository migrations once and is idempotent on re-run', async () => {
    const first = await migrateToLatest(ctx.db);
    expect(first.applied.length).toBeGreaterThan(0);
    const second = await migrateToLatest(ctx.db);
    expect(second.applied).toEqual([]);
    expect(second.alreadyApplied).toBe(first.applied.length);
    const tables = await sql<{ table_name: string }>`
      select table_name from information_schema.tables where table_schema = 'public' order by 1
    `.execute(ctx.db);
    const names = tables.rows.map((r) => r.table_name);
    for (const expected of [
      'organizations',
      'facilities',
      'audit_records',
      'operations',
      'idempotency_keys',
      'outbox_events',
      'inbox_events',
      'event_consumptions',
      'job_attempts',
      'operational_exceptions',
      'schema_migrations',
    ]) {
      expect(names).toContain(expected);
    }
  });

  it('§4.14 least privilege: every table of the migrated schema has row level security and no policy, and no view reads around it', async () => {
    await migrateToLatest(ctx.db);
    expect(await tablesWithoutRowLevelSecurity(ctx.db)).toEqual([]);
    expect(await viewsWithOwnerRights(ctx.db)).toEqual([]);
    const policies = await sql<{ count: number }>`
      select count(*)::int as count from pg_policies where schemaname = current_schema()
    `.execute(ctx.db);
    expect(policies.rows[0]?.count).toBe(0);
  });

  it('§4.14 least privilege: the database refuses a role that does not own the tables, even when it holds grants', async () => {
    const fresh = await createPgliteDatabase();
    const dir = await mkdtemp(path.join(os.tmpdir(), 'spk-mig-'));
    await writeFile(
      path.join(dir, '0001_a.sql'),
      "create table rls_probe (id int primary key, note text); insert into rls_probe values (1, 'kept');",
    );
    try {
      await migrateToLatest(fresh.db, { dir });
      await sql.raw('create role rls_outsider').execute(fresh.db);
      await sql.raw('grant select, insert on rls_probe to rls_outsider').execute(fresh.db);
      const seen = await fresh.db.connection().execute(async (conn) => {
        await sql.raw('set role rls_outsider').execute(conn);
        try {
          const rows = await sql<{ id: number }>`select id from rls_probe`.execute(conn);
          await expect(
            sql`insert into rls_probe (id, note) values (2, 'refused')`.execute(conn),
          ).rejects.toThrow(/row-level security/);
          return rows.rows.length;
        } finally {
          await sql.raw('reset role').execute(conn);
        }
      });
      expect(seen).toBe(0);
      const owner = await sql<{ id: number }>`select id from rls_probe`.execute(fresh.db);
      expect(owner.rows).toEqual([{ id: 1 }]);
    } finally {
      await fresh.close();
    }
  });

  it('§4.14 least privilege: a granted view shows another role nothing, also after a later migration replaces the view', async () => {
    const fresh = await createPgliteDatabase();
    const dir = await mkdtemp(path.join(os.tmpdir(), 'spk-mig-'));
    await writeFile(
      path.join(dir, '0001_a.sql'),
      'create table rls_base (id int primary key); insert into rls_base values (1); create view rls_base_v as select id from rls_base;',
    );
    const seenByOutsider = () =>
      fresh.db.connection().execute(async (conn) => {
        await sql.raw('set role rls_view_reader').execute(conn);
        try {
          return (await sql<{ id: number }>`select id from rls_base_v`.execute(conn)).rows;
        } finally {
          await sql.raw('reset role').execute(conn);
        }
      });
    try {
      await migrateToLatest(fresh.db, { dir });
      await sql.raw('create role rls_view_reader').execute(fresh.db);
      await sql.raw('grant select on rls_base, rls_base_v to rls_view_reader').execute(fresh.db);
      expect(await seenByOutsider()).toEqual([]);
      const owner = await sql<{ id: number }>`select id from rls_base_v`.execute(fresh.db);
      expect(owner.rows).toEqual([{ id: 1 }]);

      await writeFile(
        path.join(dir, '0002_b.sql'),
        'create or replace view rls_base_v as select id, true as shown from rls_base;',
      );
      await migrateToLatest(fresh.db, { dir });
      expect(await viewsWithOwnerRights(fresh.db)).toEqual([]);
      expect(await seenByOutsider()).toEqual([]);

      await sql.raw('create view rls_by_hand_v as select id from rls_base').execute(fresh.db);
      expect(await viewsWithOwnerRights(fresh.db)).toEqual(['rls_by_hand_v']);
    } finally {
      await fresh.close();
    }
  });

  it('§4.14 least privilege: a table created outside the runner is reported, and the next run closes it', async () => {
    const fresh = await createPgliteDatabase();
    const dir = await mkdtemp(path.join(os.tmpdir(), 'spk-mig-'));
    await writeFile(path.join(dir, '0001_a.sql'), 'create table rls_a (id int);');
    try {
      await migrateToLatest(fresh.db, { dir });
      await sql.raw('create table rls_by_hand (id int)').execute(fresh.db);
      expect(await tablesWithoutRowLevelSecurity(fresh.db)).toEqual(['rls_by_hand']);
      const dryRun = await migrateToLatest(fresh.db, { dir, dryRun: true });
      expect(dryRun.applied).toEqual([]);
      expect(await tablesWithoutRowLevelSecurity(fresh.db)).toEqual(['rls_by_hand']);
      await migrateToLatest(fresh.db, { dir });
      expect(await tablesWithoutRowLevelSecurity(fresh.db)).toEqual([]);
    } finally {
      await fresh.close();
    }
  });

  it('§4.14, §4.1: a view or table another role put in the schema is named, not altered, and the run succeeds; an extension brings its own', async () => {
    const fresh = await createPgliteDatabase();
    const dir = await mkdtemp(path.join(os.tmpdir(), 'spk-mig-'));
    await writeFile(path.join(dir, '0001_a.sql'), 'create table rls_mine (id int);');
    const asMigrationRole = <T>(run: (db: typeof fresh.db) => Promise<T>) =>
      fresh.db.connection().execute(async (conn) => {
        await sql.raw('set role rls_migrator').execute(conn);
        try {
          return await run(conn as typeof fresh.db);
        } finally {
          await sql.raw('reset role').execute(conn);
        }
      });
    try {
      await sql.raw('create role rls_migrator').execute(fresh.db);
      await sql.raw('grant all on schema public to rls_migrator').execute(fresh.db);
      // As a hosting provider leaves them: a statistics view, one from an extension, and a table.
      await sql.raw('create view provider_stats as select 1 as calls').execute(fresh.db);
      await sql.raw('create table provider_table (id int)').execute(fresh.db);
      await sql.raw('create view from_extension as select 1 as calls').execute(fresh.db);
      await sql.raw('create extension if not exists btree_gist').execute(fresh.db);
      await sql.raw('alter extension btree_gist add view from_extension').execute(fresh.db);

      const messages: string[] = [];
      const result = await asMigrationRole((db) =>
        migrateToLatest(db, { dir, log: (message) => messages.push(message) }),
      );
      expect(result.applied).toHaveLength(1);
      const left = messages.filter((message) => message.includes('was left as it is'));
      expect(left).toHaveLength(2);
      expect(left.join(' ')).toMatch(/view "provider_stats".*table "provider_table"/);
      expect(left.join(' ')).not.toContain('from_extension');
      await asMigrationRole(async (db) => {
        // What this role answers for is closed, so `--status` passes; the rest is named.
        expect(await tablesWithoutRowLevelSecurity(db)).toEqual([]);
        expect(await viewsWithOwnerRights(db)).toEqual([]);
        expect(await openRelationsOfOtherRoles(db)).toMatchObject([
          { name: 'provider_stats', kind: 'view' },
          { name: 'provider_table', kind: 'table' },
        ]);
      });
      // Its own table is closed to others all the same.
      const mine = await sql<{ rls: boolean }>`
        select relrowsecurity as rls from pg_class where relname = 'rls_mine'
      `.execute(fresh.db);
      expect(mine.rows).toEqual([{ rls: true }]);
    } finally {
      await fresh.close();
    }
  });

  it('refuses to run when an applied migration changed on disk', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'spk-mig-'));
    await writeFile(path.join(dir, '0001_a.sql'), 'create table a_test (id int);');
    const fresh = await createPgliteDatabase();
    try {
      await migrateToLatest(fresh.db, { dir });
      await writeFile(path.join(dir, '0001_a.sql'), 'create table a_test (id int, extra int);');
      await expect(migrateToLatest(fresh.db, { dir })).rejects.toThrow(/checksum mismatch/);
    } finally {
      await fresh.close();
    }
  });

  it('rejects malformed file names and duplicate versions', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'spk-mig-'));
    await writeFile(path.join(dir, '0001_a.sql'), 'select 1;');
    await writeFile(path.join(dir, '0001_b.sql'), 'select 1;');
    await expect(loadMigrationFiles(dir)).rejects.toThrow(/duplicate migration version/);
    const dir2 = await mkdtemp(path.join(os.tmpdir(), 'spk-mig-'));
    await writeFile(path.join(dir2, 'bad-name.sql'), 'select 1;');
    await expect(loadMigrationFiles(dir2)).rejects.toThrow(/must match/);
  });

  it('rolls back a failing migration file as a unit', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'spk-mig-'));
    await writeFile(
      path.join(dir, '0001_partial.sql'),
      'create table ok_table (id int); create table broken_table (id int, id int);',
    );
    const fresh = await createPgliteDatabase();
    try {
      await expect(migrateToLatest(fresh.db, { dir })).rejects.toThrow();
      const tables = await sql<{ table_name: string }>`
        select table_name from information_schema.tables where table_schema = 'public'
      `.execute(fresh.db);
      expect(tables.rows.map((r) => r.table_name)).not.toContain('ok_table');
      const applied = await sql<{ version: string }>`select version from schema_migrations`.execute(
        fresh.db,
      );
      expect(applied.rows).toEqual([]);
    } finally {
      await fresh.close();
    }
  });

  it('§4.1, §5.8: migrationStatus reports pending, changed and missing migrations without changing anything', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'spk-mig-'));
    await writeFile(path.join(dir, '0001_a.sql'), 'create table status_a (id int);');
    await writeFile(path.join(dir, '0002_b.sql'), 'create table status_b (id int);');
    const fresh = await createPgliteDatabase();
    try {
      // No schema_migrations table yet: everything is pending and nothing is created.
      expect(await migrationStatus(fresh.db, { dir })).toEqual({
        applied: 0,
        pending: ['0001_a.sql', '0002_b.sql'],
        mismatched: [],
        missingOnDisk: [],
        current: false,
      });
      // A dry run applies nothing.
      const dry = await migrateToLatest(fresh.db, { dir, dryRun: true });
      expect(dry.applied.map((f) => f.fileName)).toEqual(['0001_a.sql', '0002_b.sql']);
      const tables = await sql<{ present: boolean }>`
        select to_regclass('status_a') is not null as present
      `.execute(fresh.db);
      expect(tables.rows[0]?.present).toBe(false);

      await migrateToLatest(fresh.db, { dir });
      expect(await migrationStatus(fresh.db, { dir })).toMatchObject({
        applied: 2,
        pending: [],
        current: true,
      });
      // A newer build adds a file; an older build lacks one; an edited file is reported.
      await writeFile(path.join(dir, '0003_c.sql'), 'create table status_c (id int);');
      expect(await migrationStatus(fresh.db, { dir })).toMatchObject({
        pending: ['0003_c.sql'],
        current: false,
      });
      const older = await mkdtemp(path.join(os.tmpdir(), 'spk-mig-'));
      await writeFile(path.join(older, '0001_a.sql'), 'create table status_a (id int);');
      expect(await migrationStatus(fresh.db, { dir: older })).toMatchObject({
        missingOnDisk: ['0002'],
        current: false,
      });
      // Going back to that older build: a dry run finds nothing to do and names what is newer; a
      // real run, and an older build that brings something of its own, are refused.
      expect(await migrateToLatest(fresh.db, { dir: older, dryRun: true })).toEqual({
        applied: [],
        alreadyApplied: 1,
        newer: ['0002'],
      });
      await expect(migrateToLatest(fresh.db, { dir: older })).rejects.toThrow(/missing from disk/);
      await writeFile(path.join(older, '0009_z.sql'), 'create table status_z (id int);');
      await expect(migrateToLatest(fresh.db, { dir: older, dryRun: true })).rejects.toThrow(
        /missing from disk/,
      );
      await writeFile(path.join(dir, '0002_b.sql'), 'create table status_b (id bigint);');
      expect(await migrationStatus(fresh.db, { dir })).toMatchObject({
        mismatched: ['0002_b.sql'],
        current: false,
      });
    } finally {
      await fresh.close();
    }
  });

  it.skipIf(!process.env['TEST_DATABASE_URL'])(
    '§4.1: two runners started at once against one database apply each migration once',
    async () => {
      const url = process.env['TEST_DATABASE_URL'] as string;
      const dir = await mkdtemp(path.join(os.tmpdir(), 'spk-mig-'));
      const table = `lock_${Date.now()}`;
      await writeFile(path.join(dir, '0001_a.sql'), `create table ${table} (id int);`);
      await writeFile(path.join(dir, '0002_b.sql'), `select pg_sleep(0.3);`);
      const schema = `mig_lock_${Date.now()}`;
      const admin = createPgDatabase({ connectionString: url, max: 1 });
      await sql.raw(`create schema "${schema}"`).execute(admin.db);
      const scoped = new URL(url);
      scoped.searchParams.set('options', `-c search_path=${schema}`);
      const a = createPgDatabase({ connectionString: scoped.toString(), max: 2 });
      const b = createPgDatabase({ connectionString: scoped.toString(), max: 2 });
      try {
        const [first, second] = await Promise.all([
          migrateToLatest(a.db, { dir }),
          migrateToLatest(b.db, { dir }),
        ]);
        expect(first.applied.length + second.applied.length).toBe(2);
        expect(await migrationStatus(a.db, { dir })).toMatchObject({ current: true, applied: 2 });
      } finally {
        await a.close();
        await b.close();
        await sql.raw(`drop schema "${schema}" cascade`).execute(admin.db);
        await admin.close();
      }
    },
  );
});
