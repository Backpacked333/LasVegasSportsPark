import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { sql, type Kysely } from 'kysely';

export interface MigrationFile {
  version: string;
  name: string;
  fileName: string;
  sql: string;
  checksum: string;
}

export interface MigrationResult {
  applied: MigrationFile[];
  alreadyApplied: number;
  /** A dry run of an older build: the versions a newer build applied. */
  newer?: string[];
}

const FILE_RE = /^(\d{4})_([a-z0-9_]+)\.sql$/;

export const MIGRATIONS_DIR = path.resolve(__dirname, '..', 'migrations');

/** Reads `NNNN_name.sql` files in lexical (= version) order. Versions must be unique. */
export async function loadMigrationFiles(dir: string = MIGRATIONS_DIR): Promise<MigrationFile[]> {
  const entries = (await readdir(dir)).filter((f) => f.endsWith('.sql')).sort();
  const files: MigrationFile[] = [];
  const seen = new Set<string>();
  for (const fileName of entries) {
    const match = FILE_RE.exec(fileName);
    if (!match) {
      throw new Error(`migration file name "${fileName}" must match NNNN_snake_case_name.sql`);
    }
    const [, version, name] = match as unknown as [string, string, string];
    if (seen.has(version)) {
      throw new Error(`duplicate migration version ${version} (${fileName})`);
    }
    seen.add(version);
    const content = await readFile(path.join(dir, fileName), 'utf8');
    files.push({
      version,
      name,
      fileName,
      sql: content,
      checksum: createHash('sha256').update(content).digest('hex'),
    });
  }
  return files;
}

async function ensureMigrationsTable<DB>(db: Kysely<DB>): Promise<void> {
  await sql`
    create table if not exists schema_migrations (
      version text primary key,
      name text not null,
      checksum text not null,
      applied_at timestamptz not null default now()
    )
  `.execute(db);
}

/**
 * The advisory lock every migration run holds (§4.1 versioned migrations), together with a hash of
 * the schema being migrated: two runners started at once against the same schema (a deploy job
 * and a second replica, two deploys) apply each file once, the second waiting for the first and
 * then finding nothing pending. Runners migrating different schemas (parallel test files) do not
 * wait for each other.
 */
export const MIGRATION_LOCK_KEY = 412_058_133;

export interface MigrationStatus {
  /** Applied migrations whose file exists with the same content. */
  applied: number;
  /** Files on disk not applied yet, in order. */
  pending: string[];
  /** Applied migrations whose file changed after it was applied. */
  mismatched: string[];
  /** Versions applied in the database with no file on disk (a rollback to an older build). */
  missingOnDisk: string[];
  /** True when nothing is pending, changed or missing: the schema matches this build. */
  current: boolean;
}

/**
 * Compares the database's applied migrations with the files of this build (§4.1, §5.8 restore
 * verification), without changing anything. A database without `schema_migrations` has every
 * file pending.
 */
export async function migrationStatus<DB>(
  db: Kysely<DB>,
  options: { dir?: string; files?: MigrationFile[] } = {},
): Promise<MigrationStatus> {
  const files = options.files ?? (await loadMigrationFiles(options.dir));
  const exists = await sql<{ present: boolean }>`
    select to_regclass('schema_migrations') is not null as present
  `.execute(db);
  const rows = exists.rows[0]?.present
    ? (
        await sql<{ version: string; checksum: string }>`
          select version, checksum from schema_migrations order by version
        `.execute(db)
      ).rows
    : [];
  return compareMigrations(files, rows);
}

function compareMigrations(
  files: readonly MigrationFile[],
  rows: ReadonlyArray<{ version: string; checksum: string }>,
): MigrationStatus {
  const applied = new Map(rows.map((r) => [r.version, r.checksum]));
  const byVersion = new Map(files.map((f) => [f.version, f]));
  const mismatched: string[] = [];
  const missingOnDisk: string[] = [];
  let matching = 0;
  for (const [version, checksum] of applied) {
    const file = byVersion.get(version);
    if (!file) missingOnDisk.push(version);
    else if (file.checksum !== checksum) mismatched.push(file.fileName);
    else matching += 1;
  }
  const pending = files.filter((f) => !applied.has(f.version)).map((f) => f.fileName);
  return {
    applied: matching,
    pending,
    mismatched,
    missingOnDisk,
    current: pending.length === 0 && mismatched.length === 0 && missingOnDisk.length === 0,
  };
}

/**
 * The relations of the current schema the row level security step answers for (`c` is `pg_class`):
 * not the ones an extension brought (`pg_stat_statements` and the like, which a provider may put
 * in this schema and own), and only those this role may alter. A relation of another role is
 * reported by `openRelationsOfOtherRoles` instead of making the run fail on "must be owner".
 */
const NOT_FROM_AN_EXTENSION = `not exists (
  select 1 from pg_depend d
  where d.classid = 'pg_class'::regclass and d.objid = c.oid and d.deptype = 'e'
)`;
const MAY_ALTER = `pg_has_role(current_user, c.relowner, 'USAGE')`;
const TABLE_IS_OPEN = `(c.relkind in ('r', 'p') and not c.relrowsecurity)`;
const VIEW_IS_OPEN = `(c.relkind = 'v'
  and not coalesce(c.reloptions @> array['security_invoker=true'], false))`;

/**
 * Turns row level security on for every table of the current schema that does not have it (§4.14
 * least privilege). No policy is created, so a table answers only its owner, which is the role the
 * API, the worker and this runner connect as; any other role that reaches the database (a hosted
 * data interface's public roles, a reporting login) reads and writes nothing until a policy says
 * otherwise. The runner does this rather than each migration file, so a table added by a later
 * migration cannot be left open by omission. The owner is not subject to the policies of its own
 * tables, so the application's queries are unchanged.
 *
 * A view reads its tables with its owner's rights unless it says otherwise, which would read
 * around all of that for any role granted the view (the `reporting_*_v` views). So every view is
 * set to read with the rights of the role that asks. `create or replace view` drops the setting;
 * the next statement of the runner puts it back.
 */
const ENABLE_ROW_LEVEL_SECURITY = `
  do $$
  declare target regclass;
  begin
    for target in
      select c.oid::regclass
      from pg_class c
      join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = current_schema() and ${TABLE_IS_OPEN}
        and ${NOT_FROM_AN_EXTENSION} and ${MAY_ALTER}
    loop
      execute format('alter table %s enable row level security', target);
    end loop;
    for target in
      select c.oid::regclass
      from pg_class c
      join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = current_schema() and ${VIEW_IS_OPEN}
        and ${NOT_FROM_AN_EXTENSION} and ${MAY_ALTER}
    loop
      execute format('alter view %s set (security_invoker = true)', target);
    end loop;
  end
  $$
`;

async function openRelations<DB>(
  db: Kysely<DB>,
  condition: string,
): Promise<{ name: string; kind: 'table' | 'view'; owner: string }[]> {
  const result = await sql<{ name: string; kind: 'table' | 'view'; owner: string }>`
    select c.relname as name, case c.relkind when 'v' then 'view' else 'table' end as kind,
      pg_get_userbyid(c.relowner) as owner
    from pg_class c
    join pg_namespace n on n.oid = c.relnamespace
    where n.nspname = current_schema() and ${sql.raw(NOT_FROM_AN_EXTENSION)}
      and ${sql.raw(condition)}
    order by c.relname
  `.execute(db);
  return result.rows;
}

/**
 * The tables of the current schema without row level security, by name (§4.14). Empty after
 * `migrateToLatest`; a name here means a table was created outside the runner.
 */
export async function tablesWithoutRowLevelSecurity<DB>(db: Kysely<DB>): Promise<string[]> {
  return (await openRelations(db, `${TABLE_IS_OPEN} and ${MAY_ALTER}`)).map((row) => row.name);
}

/**
 * The views of the current schema that read their tables with the owner's rights, by name, and so
 * around row level security (§4.14). Empty after `migrateToLatest`.
 */
export async function viewsWithOwnerRights<DB>(db: Kysely<DB>): Promise<string[]> {
  return (await openRelations(db, `${VIEW_IS_OPEN} and ${MAY_ALTER}`)).map((row) => row.name);
}

export interface OtherRolesRelation {
  name: string;
  kind: 'table' | 'view';
  owner: string;
}

/**
 * Tables without row level security, and views that read with their owner's rights, which another
 * role put in this schema (§4.14). The runner cannot change them, so it names them: their owner
 * closes them or moves them to a schema of their own.
 */
export function openRelationsOfOtherRoles<DB>(db: Kysely<DB>): Promise<OtherRolesRelation[]> {
  return openRelations(db, `(${TABLE_IS_OPEN} or ${VIEW_IS_OPEN}) and not ${MAY_ALTER}`);
}

/**
 * The roles a hosted database's own data interface reads with (§4.14). The list is also in
 * `close_data_interface()` (migration 0050), which takes their rights away.
 */
export const DATA_INTERFACE_ROLES = ['anon', 'authenticated', 'service_role'] as const;

/** Takes every right on the current schema from those roles; the function comes with file 0050. */
const CLOSE_DATA_INTERFACE = `
  do $$
  begin
    if to_regprocedure('close_data_interface()') is not null then
      perform close_data_interface();
    end if;
  end
  $$
`;

export interface DataInterfaceAccess {
  role: string;
  name: string;
  kind: 'table' | 'view' | 'function';
}

/**
 * What the data interface's roles can still read or change in the current schema (§4.14): tables
 * and views they hold any right on, directly, by column or through another role, and functions that
 * run with their owner's rights. Row level security is not counted as a protection, because
 * `service_role` is not subject to it. Empty after `migrateToLatest` unless another role owns the
 * object, and always empty where the roles do not exist.
 */
export async function openToDataInterface<DB>(db: Kysely<DB>): Promise<DataInterfaceAccess[]> {
  const result = await sql<DataInterfaceAccess>`
    with outside as (
      select oid, rolname from pg_roles where rolname in (${sql.join(DATA_INTERFACE_ROLES)})
    )
    select o.rolname as role, c.relname as name,
      case when c.relkind in ('v', 'm') then 'view' else 'table' end as kind
    from outside o cross join pg_class c
    where c.relnamespace = current_schema()::regnamespace
      and c.relkind in ('r', 'p', 'v', 'm', 'f')
      and ${sql.raw(NOT_FROM_AN_EXTENSION)}
      and (has_table_privilege(o.oid, c.oid, 'SELECT, INSERT, UPDATE, DELETE, TRUNCATE')
        or has_any_column_privilege(o.oid, c.oid, 'SELECT, INSERT, UPDATE'))
    union all
    select o.rolname, p.proname, 'function'
    from outside o cross join pg_proc p
    where p.pronamespace = current_schema()::regnamespace and p.prosecdef
      and not exists (select 1 from pg_depend d
        where d.classid = 'pg_proc'::regclass and d.objid = p.oid and d.deptype = 'e')
      and has_function_privilege(o.oid, p.oid, 'EXECUTE')
    order by 2, 1
  `.execute(db);
  return result.rows;
}

/**
 * Takes the rights of the data interface's roles away again (§4.14) and answers what is still open,
 * as `openToDataInterface` does. For work that creates objects without the migration runner: a
 * restore into a new hosted database gives every table the default rights of that database.
 * Closes nothing while file 0050 is not applied; the next run of the migrate command does.
 */
export async function closeToDataInterface<DB>(db: Kysely<DB>): Promise<DataInterfaceAccess[]> {
  await sql.raw(CLOSE_DATA_INTERFACE).execute(db);
  return openToDataInterface(db);
}

/** What the command that found it says about one thing that stayed open. */
export function describeDataInterfaceAccess({ role, kind, name }: DataInterfaceAccess): string {
  return (
    `${kind} "${name}" is still open to the role "${role}", which the database host's own data interface uses. ` +
    'Take that right away as the role that granted it, and turn the data interface off.'
  );
}

/**
 * Applies pending migrations in order, each inside its own transaction, and refuses to run if an
 * already-applied migration's content changed (versioned migrations are immutable once applied).
 * The whole run holds `MIGRATION_LOCK_KEY` on one connection, so concurrent runners serialize.
 * Every table ends with row level security on (`ENABLE_ROW_LEVEL_SECURITY`): the tables a file
 * creates inside that file's transaction, and any table left without it by an earlier build in
 * one statement at the end. The rights of a hosted data interface's roles are taken away at the same
 * two points (`CLOSE_DATA_INTERFACE`). `dryRun` reports what would be applied and applies nothing.
 */
export async function migrateToLatest<DB>(
  db: Kysely<DB>,
  options: { dir?: string; log?: (message: string) => void; dryRun?: boolean } = {},
): Promise<MigrationResult> {
  const log = options.log ?? (() => undefined);
  const files = await loadMigrationFiles(options.dir);
  return db.connection().execute(async (conn) => {
    await sql`select pg_advisory_lock(${MIGRATION_LOCK_KEY}, hashtext(current_schema()))`.execute(
      conn,
    );
    try {
      if (!options.dryRun) await ensureMigrationsTable(conn);
      const status = await migrationStatus(conn, { files });
      // Going back to the release before (§5.8): this build is older than the database and brings
      // nothing itself, so a dry run says so. Applying anything on a newer schema stays refused.
      const onlyNewer =
        status.missingOnDisk.length > 0 &&
        status.pending.length === 0 &&
        status.mismatched.length === 0;
      if (options.dryRun && onlyNewer) {
        return { applied: [], alreadyApplied: status.applied, newer: status.missingOnDisk };
      }
      if (status.missingOnDisk.length > 0) {
        throw new Error(
          `migration ${status.missingOnDisk[0]} is applied in the database but missing from disk`,
        );
      }
      if (status.mismatched.length > 0) {
        throw new Error(
          `migration ${status.mismatched[0]} changed after it was applied (checksum mismatch); add a new migration instead`,
        );
      }
      const result: MigrationResult = { applied: [], alreadyApplied: status.applied };
      const pending = new Set(status.pending);
      for (const file of files) {
        if (!pending.has(file.fileName)) continue;
        if (options.dryRun) {
          log(`would apply ${file.fileName}`);
          result.applied.push(file);
          continue;
        }
        log(`applying ${file.fileName}`);
        await conn.transaction().execute(async (trx) => {
          await sql.raw(file.sql).execute(trx);
          await sql.raw(ENABLE_ROW_LEVEL_SECURITY).execute(trx);
          await sql.raw(CLOSE_DATA_INTERFACE).execute(trx);
          await sql`
            insert into schema_migrations (version, name, checksum)
            values (${file.version}, ${file.name}, ${file.checksum})
          `.execute(trx);
        });
        result.applied.push(file);
      }
      if (!options.dryRun) {
        await sql.raw(ENABLE_ROW_LEVEL_SECURITY).execute(conn);
        for (const open of await closeToDataInterface(conn)) log(describeDataInterfaceAccess(open));
        for (const { kind, name, owner } of await openRelationsOfOtherRoles(conn)) {
          log(
            `${kind} "${name}" was left as it is: it belongs to the role "${owner}", not to the role that runs the migrations. ` +
              (kind === 'table'
                ? 'Its owner should turn row level security on for it, or move it to another schema.'
                : "Its owner should set security_invoker on it, or move it to another schema, so that it cannot read this application's tables for others."),
          );
        }
      }
      return result;
    } finally {
      await sql`select pg_advisory_unlock(${MIGRATION_LOCK_KEY}, hashtext(current_schema()))`.execute(
        conn,
      );
    }
  });
}
