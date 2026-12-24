import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { newId } from '@sportspark/contracts';
import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { restoreBackup, verifyRestore, writeBackup } from './backup';
import { createPgDatabase, createPgliteDatabase, type Db } from './client';
import {
  DATA_INTERFACE_ROLES,
  loadMigrationFiles,
  migrateToLatest,
  openToDataInterface,
  viewsWithOwnerRights,
} from './migrate';

/** A database as a hosting provider hands it over: its roles, and default rights for all of them. */
const AS_HOSTED = [
  'grant usage on schema public to anon, authenticated, service_role',
  ...['tables', 'sequences', 'functions'].map(
    (kind) =>
      `alter default privileges in schema public grant all on ${kind} to anon, authenticated, service_role`,
  ),
];

interface HostedDatabase {
  db: Db;
  /** Null for the database inside this process, which the PostgreSQL tools cannot reach. */
  connection: { connectionString: string } | null;
  close: () => Promise<void>;
}

async function hostedDatabase(): Promise<HostedDatabase> {
  const url = process.env['TEST_DATABASE_URL'];
  if (!url) {
    const { db, close } = await createPgliteDatabase();
    await sql.raw('create role anon; create role authenticated').execute(db);
    await sql.raw('create role service_role bypassrls').execute(db);
    for (const statement of AS_HOSTED) await sql.raw(statement).execute(db);
    return { db, connection: null, close };
  }
  // Roles belong to the whole server, so this file uses a database of its own and leaves neither.
  const name = `data_interface_${newId().replaceAll('-', '')}`;
  const server = createPgDatabase({ connectionString: url, max: 1 });
  await sql.raw(`create database ${name}`).execute(server.db);
  const made: string[] = [];
  for (const role of DATA_INTERFACE_ROLES) {
    const known = await sql`select 1 from pg_roles where rolname = ${role}`.execute(server.db);
    if (known.rows.length > 0) continue;
    await sql
      .raw(`create role ${role} ${role === 'service_role' ? 'bypassrls' : ''}`)
      .execute(server.db);
    made.push(role);
  }
  const own = new URL(url);
  own.pathname = `/${name}`;
  const connection = { connectionString: own.toString() };
  const { db, close } = createPgDatabase({ ...connection, max: 2 });
  for (const statement of AS_HOSTED) await sql.raw(statement).execute(db);
  return {
    db,
    connection,
    close: async () => {
      await close();
      await sql.raw(`drop database ${name} with (force)`).execute(server.db);
      for (const role of made) await sql.raw(`drop role ${role}`).execute(server.db);
      await server.close();
    },
  };
}

describe("§4.14 the database host's own data interface", () => {
  let ctx: HostedDatabase;
  const as = <T>(role: string, run: (db: Db) => Promise<T>) =>
    ctx.db.connection().execute(async (conn) => {
      await sql.raw(`set role ${role}`).execute(conn);
      try {
        return await run(conn as Db);
      } finally {
        await sql.raw('reset role').execute(conn);
      }
    });

  beforeAll(async () => {
    ctx = await hostedDatabase();
    // The defaults do what they do at the provider, or the test below would prove nothing.
    await sql.raw('create table before_ours (id int)').execute(ctx.db);
    expect(await openToDataInterface(ctx.db)).toHaveLength(3);
    await sql.raw('drop table before_ours').execute(ctx.db);
    await migrateToLatest(ctx.db);
  }, 180_000);
  afterAll(async () => {
    await ctx.close();
  });

  it('reads nothing, writes nothing and runs nothing after the migrations, whichever role it uses', async () => {
    expect(await openToDataInterface(ctx.db)).toEqual([]);
    for (const role of DATA_INTERFACE_ROLES) {
      for (const statement of [
        'select * from public.persons',
        'select * from public.staff_memberships',
        'select * from public.schema_migrations',
        "insert into public.organizations (id, slug, name) values (gen_random_uuid(), 'x', 'X')",
        'delete from public.audit_records',
        'select public.close_data_interface()',
      ]) {
        await expect(
          as(role, (db) => sql.raw(statement).execute(db)),
          `${role}: ${statement}`,
        ).rejects.toThrow(/permission denied/);
      }
    }
  });

  it('leaves no right on any table, view, sequence or function, and none for the next one', async () => {
    const left = await sql<{ name: string }>`
      select c.relname as name from pg_class c, aclexplode(c.relacl) a
        where c.relnamespace = 'public'::regnamespace
          and a.grantee::regrole::text in (${sql.join(DATA_INTERFACE_ROLES)})
      union all
      select p.proname from pg_proc p,
        aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
        where p.pronamespace = 'public'::regnamespace
          and not exists (select 1 from pg_depend d
            where d.classid = 'pg_proc'::regclass and d.objid = p.oid and d.deptype = 'e')
          and (a.grantee = 0 or a.grantee::regrole::text in (${sql.join(DATA_INTERFACE_ROLES)}))
      union all
      select 'default privileges' from pg_default_acl d, aclexplode(d.defaclacl) a
        where a.grantee::regrole::text in (${sql.join(DATA_INTERFACE_ROLES)})
    `.execute(ctx.db);
    expect(left.rows).toEqual([]);
    // Views read with the rights of the role that asks, so a grant on one shows it no table.
    expect(await viewsWithOwnerRights(ctx.db)).toEqual([]);
  });

  it('a right given by hand is reported, and the next run of the migrate command takes it away', async () => {
    await sql.raw('grant select on persons to anon').execute(ctx.db);
    await sql.raw('grant select (id) on organizations to authenticated').execute(ctx.db);
    await sql
      .raw(
        'create function open_door() returns bigint language sql security definer as $$ select count(*) from persons $$',
      )
      .execute(ctx.db);
    expect(await openToDataInterface(ctx.db)).toEqual([
      { role: 'anon', name: 'open_door', kind: 'function' },
      { role: 'authenticated', name: 'open_door', kind: 'function' },
      { role: 'service_role', name: 'open_door', kind: 'function' },
      { role: 'authenticated', name: 'organizations', kind: 'table' },
      { role: 'anon', name: 'persons', kind: 'table' },
    ]);
    const again = await migrateToLatest(ctx.db);
    expect(again.applied).toEqual([]);
    expect(await openToDataInterface(ctx.db)).toEqual([]);
    await sql.raw('drop function open_door()').execute(ctx.db);
  });

  it.skipIf(!process.env['TEST_DATABASE_URL'])(
    'SPK-AT-028: a backup restored into a new hosted database is as closed as the one it came from',
    async () => {
      const fresh = await hostedDatabase();
      const folder = await mkdtemp(path.join(os.tmpdir(), 'spk-restore-'));
      try {
        const file = path.join(folder, 'park.dump');
        const { manifest } = await writeBackup(ctx.db, ctx.connection!, { file });
        await restoreBackup(fresh.db, fresh.connection!, { file, manifest });
        expect(await verifyRestore(fresh.db, manifest)).toMatchObject({ ok: true });
        expect(await openToDataInterface(fresh.db)).toEqual([]);
      } finally {
        await fresh.close();
        await rm(folder, { recursive: true, force: true });
      }
    },
    120_000,
  );

  /** The real file 0050 as a small set's first, and whatever comes after it. */
  async function filesAfterClosing(...later: string[]): Promise<string> {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'spk-data-'));
    const files = await loadMigrationFiles();
    const closing = files.find((f) => f.version === '0050')?.sql ?? '';
    for (const [index, content] of [closing, ...later].entries()) {
      await writeFile(path.join(dir, `000${index + 1}_file.sql`), content);
    }
    return dir;
  }

  it('a table a later file creates is closed in the same transaction, not only when the run ends well', async () => {
    const { db, close } = await createPgliteDatabase();
    try {
      await sql.raw('create role anon').execute(db);
      // A default for every schema: the function leaves it, so closing the object is what counts.
      await sql.raw('alter default privileges grant all on tables to anon').execute(db);
      const dir = await filesAfterClosing('create table later (id int);', 'select 1 / 0;');
      await expect(migrateToLatest(db, { dir })).rejects.toThrow(/division by zero/);
      expect((await sql`select * from later`.execute(db)).rows).toEqual([]);
      expect(await openToDataInterface(db)).toEqual([]);
    } finally {
      await close();
    }
  });

  it('another role the owner once made, with default rights of its own, does not stop the migrate command', async () => {
    const { db, close } = await createPgliteDatabase();
    try {
      // As a hosted database is run: its owner is no superuser. PostgreSQL lets it manage the roles
      // it makes, which is not the right to act as them.
      for (const statement of [
        'create role anon',
        'create role park_owner createrole',
        'grant all on schema public to park_owner',
        'set role park_owner',
        'create role analyst',
        'grant analyst to park_owner with set true, inherit false',
        'set role analyst',
        'alter default privileges in schema public grant select on tables to anon',
        'set role park_owner',
      ])
        await sql.raw(statement).execute(db);
      const dir = await filesAfterClosing('create table own (id int);');
      const run = await migrateToLatest(db, { dir });
      expect(run.applied).toHaveLength(2);
      expect(await openToDataInterface(db)).toEqual([]);
    } finally {
      await close();
    }
  });

  it('changes nothing where those roles do not exist', async () => {
    const { db, close } = await createPgliteDatabase();
    try {
      await sql.raw('create role reporting').execute(db);
      const dir = await filesAfterClosing(
        'create table own (id int); grant select on own to reporting, public;',
      );
      await migrateToLatest(db, { dir });
      const kept = await sql<{ kept: boolean }>`
        select has_table_privilege('reporting', 'own', 'select') as kept
      `.execute(db);
      expect(kept.rows).toEqual([{ kept: true }]);
      expect(await openToDataInterface(db)).toEqual([]);
    } finally {
      await close();
    }
  });
});
