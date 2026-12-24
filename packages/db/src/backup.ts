import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import {
  createReadStream,
  createWriteStream,
  mkdtempSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { open, rename, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Transform, type Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { newId } from '@sportspark/contracts';
import { sql, type Kysely } from 'kysely';
import {
  BackupFileError,
  decryptBackup,
  encryptBackup,
  isEncryptedBackup,
  verifyBackupFile,
} from './backup-crypto';
import { pgToolEnvironment, type DatabaseConnection } from './connection-options';
import { json } from './helpers';
import {
  closeToDataInterface,
  migrationStatus,
  type DataInterfaceAccess,
  type MigrationFile,
  type MigrationStatus,
} from './migrate';
import { pgTool, runPgTool, serverMajorVersion } from './pg-tools';
import type { Database } from './schema';

/**
 * The restore ledger (migration 0026): the one table a restore legitimately appends to, so its
 * row count is left out of the comparison with the backup manifest (a verification run after
 * `recordRestore` must still match).
 */
export const RESTORE_LEDGER_TABLE = 'database_restores';

/**
 * The extensions the migrations create. They are not part of the dump: a managed database already
 * has its own copy, often in another schema, so a restore makes sure each one exists first.
 */
export const REQUIRED_EXTENSIONS = ['btree_gist'] as const;

/**
 * What a backup contained, recorded beside it (§5.8 recovery, SPK-AT-028): the applied migrations
 * and the row count of every table, read in the same snapshot as the dump. A restore is verified
 * against it before the processes start.
 */
export interface BackupManifest {
  backupId: string;
  takenAt: string;
  schema: string;
  migrations: { count: number; latest: string | null; digest: string };
  rowCounts: Record<string, number>;
  /** Where the extensions the schema needs were installed (absent before migration 0027). */
  extensions?: Array<{ name: string; schema: string }>;
  /** The dump file as it was written (absent before migration 0027). */
  archive?: { file: string; sizeBytes: number; sha256: string; encrypted: boolean };
}

export interface RestoreVerification {
  /**
   * The restore is faithful to its backup and its schema is current for this build: the API and
   * worker of this build may start on it. A faithful restore of an older backup is not ok until
   * the pending migrations are applied (its schema would not be this build's).
   */
  ok: boolean;
  /** Rows and applied migrations equal the backup's (what the restore itself must achieve). */
  faithful: boolean;
  backupId: string;
  /** Applied migrations in the restored database equal the backup's. */
  migrationsMatch: boolean;
  /** The restored schema against this build's migration files. */
  schemaStatus: MigrationStatus;
  /** Tables whose row count differs from the backup, or that exist on one side only. */
  rowCountDifferences: Array<{ table: string; backup: number | null; restored: number | null }>;
}

async function readState(db: Kysely<Database>): Promise<Omit<BackupManifest, 'backupId'>> {
  const meta = await sql<{ now: Date | string; schema: string }>`
    select now() as now, current_schema() as schema
  `.execute(db);
  const migrations = await sql<{ version: string; checksum: string }>`
    select version, checksum from schema_migrations order by version
  `.execute(db);
  const tables = await sql<{ table_name: string }>`
    select table_name from information_schema.tables
    where table_schema = current_schema() and table_type = 'BASE TABLE'
    order by table_name
  `.execute(db);
  const rowCounts: Record<string, number> = {};
  for (const { table_name } of tables.rows) {
    const { rows } = await sql<{ count: string }>`
      select count(*) as count from ${sql.table(table_name)}
    `.execute(db);
    rowCounts[table_name] = Number(rows[0]?.count ?? 0);
  }
  const extensions = await sql<{ name: string; schema: string }>`
    select e.extname as name, n.nspname as schema
    from pg_extension e join pg_namespace n on n.oid = e.extnamespace
    where e.extname = any(${sql.val([...REQUIRED_EXTENSIONS])}::text[])
    order by e.extname
  `.execute(db);
  const digest = createHash('sha256')
    .update(migrations.rows.map((m) => `${m.version}:${m.checksum}`).join('\n'))
    .digest('hex');
  return {
    takenAt: new Date(meta.rows[0]?.now ?? Date.now()).toISOString(),
    schema: meta.rows[0]?.schema ?? 'public',
    migrations: {
      count: migrations.rows.length,
      latest: migrations.rows.at(-1)?.version ?? null,
      digest,
    },
    rowCounts,
    extensions: extensions.rows,
  };
}

/**
 * Reads the manifest of the database as `db` sees it. Run it inside the transaction whose
 * snapshot the dump uses (`pg_dump --snapshot`) so both describe the same instant.
 */
export async function takeBackupManifest(db: Kysely<Database>): Promise<BackupManifest> {
  return { backupId: `backup-${randomUUID()}`, ...(await readState(db)) };
}

/** Compares a restored database with its backup's manifest and this build's migrations. */
export async function verifyRestore(
  db: Kysely<Database>,
  manifest: BackupManifest,
  options: { dir?: string; files?: MigrationFile[] } = {},
): Promise<RestoreVerification> {
  const restored = await readState(db);
  const schemaStatus = await migrationStatus(db, options);
  const tables = new Set([...Object.keys(manifest.rowCounts), ...Object.keys(restored.rowCounts)]);
  const rowCountDifferences = [...tables]
    .sort()
    .map((table) => ({
      table,
      backup: manifest.rowCounts[table] ?? null,
      restored: restored.rowCounts[table] ?? null,
    }))
    .filter((d) => d.table !== RESTORE_LEDGER_TABLE && d.backup !== d.restored);
  const migrationsMatch = restored.migrations.digest === manifest.migrations.digest;
  const faithful = migrationsMatch && rowCountDifferences.length === 0;
  return {
    ok: faithful && schemaStatus.current,
    faithful,
    backupId: manifest.backupId,
    migrationsMatch,
    schemaStatus,
    rowCountDifferences,
  };
}

export interface RestoreRecordInput {
  manifest: BackupManifest;
  verification: RestoreVerification;
  /** Who ran the restore (`db:restore --operator`): the runbook's actor (recovery runbook §5.3). */
  operator: string;
  /** The build that restored (`APP_VERSION` or `SOURCE_COMMIT` of the image); null when unknown. */
  appVersion?: string | null;
  /** The restore instant; defaults to the database clock. */
  restoredAt?: Date;
}

export interface RestoreRecord {
  id: string;
  restoredAt: Date;
}

/** The restored schema predates migration 0026, so the restore ledger does not exist in it. */
export class RestoreRecordUnavailableError extends Error {
  constructor() {
    super(
      `the restored database has no ${RESTORE_LEDGER_TABLE} table (its backup predates migration 0026_core_database_restores): record the restore instant and backup id in the decision log (recovery runbook §5.3)`,
    );
    this.name = 'RestoreRecordUnavailableError';
  }
}

/**
 * Records a verified restore in the restored database itself (§5.8, SPK-AT-028; recovery runbook
 * §5.3): the backup it came from, when it was taken, when and by whom it was restored, the build
 * that restored it, whether the schema is current for this build, and the verification. Only a
 * restore that matches its backup (`faithful`) is recorded; one that does not is not a restore of
 * that backup and must not be started on. The row is append-only (`forbid_mutation`).
 */
export async function recordRestore(
  db: Kysely<Database>,
  input: RestoreRecordInput,
): Promise<RestoreRecord> {
  const { manifest, verification } = input;
  if (!verification.faithful) {
    throw new Error(
      `restore of ${manifest.backupId} does not match its backup (migrations ${verification.migrationsMatch ? 'equal' : 'differ'}, ${verification.rowCountDifferences.length} table(s) differ): not recorded`,
    );
  }
  const operator = input.operator.trim();
  if (operator.length === 0) throw new Error('the restore operator must be named (--operator)');
  const { rows: ledger } = await sql<{ present: string | null }>`
    select to_regclass(${RESTORE_LEDGER_TABLE}) as present
  `.execute(db);
  if (!ledger[0]?.present) throw new RestoreRecordUnavailableError();
  const restoredAt =
    input.restoredAt ??
    new Date(
      (await sql<{ now: Date | string }>`select now() as now`.execute(db)).rows[0]?.now ??
        Date.now(),
    );
  const id = newId();
  await db
    .insertInto('database_restores')
    .values({
      id,
      backup_id: manifest.backupId,
      backup_taken_at: manifest.takenAt,
      migrations_digest: manifest.migrations.digest,
      restored_at: restoredAt,
      restored_by: operator,
      app_version: input.appVersion ?? null,
      schema_current: verification.ok,
      verification: json({
        faithful: verification.faithful,
        migrationsMatch: verification.migrationsMatch,
        rowCountDifferences: verification.rowCountDifferences,
        schemaStatus: verification.schemaStatus,
        tableCount: Object.keys(manifest.rowCounts).length,
        backupMigrations: manifest.migrations,
      }),
    })
    .execute();
  return { id, restoredAt };
}

const IDENTIFIER = /^[a-z_][a-z0-9_]*$/;

export interface BackupArchive {
  manifest: BackupManifest & { archive: NonNullable<BackupManifest['archive']> };
  file: string;
  manifestFile: string;
}

/**
 * Writes one backup of `db` to `file` with its manifest beside it (§5.8, SPK-AT-028). Both come
 * from one snapshot: the manifest is read inside a repeatable-read transaction whose snapshot
 * `pg_dump` reuses, so the connection must be direct or a session pooler. With a key the dump is
 * encrypted while it is written, so no unencrypted copy ever touches the disk (§4.14). The file
 * gets its final name only when it is complete.
 *
 * Only the application's own schema is dumped: a managed database holds its provider's schemas
 * beside it, which belong to the provider and cannot be restored elsewhere.
 */
export async function writeBackup(
  db: Kysely<Database>,
  connection: DatabaseConnection,
  options: { file: string; key?: Buffer },
): Promise<BackupArchive> {
  const { file, key } = options;
  const partial = `${file}.partial`;
  const major = await serverMajorVersion(db);
  const command = pgTool('pg_dump', major);
  try {
    const manifest = await db
      .transaction()
      .setIsolationLevel('repeatable read')
      .setAccessMode('read only')
      .execute(async (trx) => {
        // The transaction waits, idle, while pg_dump reads its snapshot.
        await sql`set local idle_in_transaction_session_timeout = 0`.execute(trx);
        const { rows } = await sql<{ id: string }>`select pg_export_snapshot() as id`.execute(trx);
        const snapshot = rows[0]?.id;
        if (!snapshot) throw new Error('could not export a snapshot');
        const contents = await takeBackupManifest(trx);
        if (!IDENTIFIER.test(contents.schema)) {
          throw new Error(`unexpected schema name: ${contents.schema}`);
        }
        const archive = await dumpTo(partial, command, pgToolEnvironment(connection), key, [
          '--format=custom',
          `--snapshot=${snapshot}`,
          `--schema=${contents.schema}`,
          '--no-owner',
        ]);
        return { ...contents, archive: { file: path.basename(file), ...archive } };
      });
    // Prove the file can be read back before it counts as a backup.
    await listArchive(partial, key, major);
    const manifestFile = `${file}.manifest.json`;
    writeFileSync(manifestFile, `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o600 });
    await rename(partial, file);
    return { manifest, file, manifestFile };
  } catch (error) {
    await rm(partial, { force: true });
    throw error;
  }
}

async function dumpTo(
  file: string,
  command: string,
  env: NodeJS.ProcessEnv,
  key: Buffer | undefined,
  args: string[],
): Promise<{ sizeBytes: number; sha256: string; encrypted: boolean }> {
  const child = spawn(command, args, { env, stdio: ['ignore', 'pipe', 'pipe'] });
  let stderr = '';
  child.stderr.on('data', (chunk: Buffer) => {
    stderr = (stderr + chunk.toString()).slice(-4000);
  });
  const exited = new Promise<number | null>((resolve, reject) => {
    child.once('error', reject);
    child.once('close', resolve);
  });
  const hash = createHash('sha256');
  const measured = new Transform({
    transform(chunk: Buffer, _encoding, done) {
      hash.update(chunk);
      done(null, chunk);
    },
  });
  const target = createWriteStream(file, { mode: 0o600 });
  const written = key
    ? pipeline(child.stdout, encryptBackup(key), measured, target)
    : pipeline(child.stdout, measured, target);
  const [code] = await Promise.all([exited, written]);
  if (code !== 0) throw new Error(`pg_dump failed (exit ${code}): ${stderr.trim()}`);
  // On disk before it is called a backup: a power cut must not leave a name without the content.
  const handle = await open(file, 'r+');
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
  return { sizeBytes: statSync(file).size, sha256: hash.digest('hex'), encrypted: Boolean(key) };
}

/** The archive as a stream, decrypted when it is encrypted (which needs the key). */
async function openArchive(file: string, key: Buffer | undefined): Promise<Readable> {
  if (!(await isEncryptedBackup(file))) return createReadStream(file);
  if (!key) {
    throw new BackupFileError(`${file} is encrypted: set BACKUP_ENCRYPTION_KEY to read it`);
  }
  return decryptBackup(file, key);
}

/** The archive's table of contents (`pg_restore --list`); fails when it cannot be read. */
async function listArchive(file: string, key: Buffer | undefined, major: number): Promise<string> {
  if (key && (await isEncryptedBackup(file))) await verifyBackupFile(file, key);
  return runPgTool(pgTool('pg_restore', major), ['--list'], {
    env: process.env,
    input: await openArchive(file, key),
    collect: true,
  });
}

/**
 * Entries of an archive's table of contents a restore leaves out: the schema itself with its
 * comment and grants, and the extensions. On a managed database both already exist and belong to
 * the provider, so `CREATE SCHEMA public` or `COMMENT ON EXTENSION` would stop the whole restore.
 */
export function restorableEntries(list: string): string {
  const skipped = REQUIRED_EXTENSIONS.join('|');
  const rule = new RegExp(
    `^\\d+; \\d+ \\d+ (?:(?:SCHEMA - public|(?:COMMENT|ACL) - SCHEMA public)(?: |$)|(?:EXTENSION - (?:${skipped})|COMMENT - EXTENSION (?:${skipped}))(?: |$))`,
  );
  return list
    .split('\n')
    .filter((line) => !rule.test(line))
    .join('\n');
}

/**
 * Restores a backup file into the database behind `connection` in one transaction (§5.8): either
 * everything is there afterwards or nothing is. The target must not hold the application's tables.
 * The caller compares the result with the manifest (`verifyRestore`).
 *
 * The new tables come with the default rights of the database they are created in, which at a host
 * with a data interface of its own means open to it, so those rights are taken away before this
 * returns (§4.14). Answers what stays open all the same.
 */
export async function restoreBackup(
  db: Kysely<Database>,
  connection: DatabaseConnection,
  options: { file: string; key?: Buffer; manifest: BackupManifest },
): Promise<DataInterfaceAccess[]> {
  const { file, key, manifest } = options;
  const major = await serverMajorVersion(db);
  const command = pgTool('pg_restore', major);
  const list = await listArchive(file, key, major);
  for (const name of REQUIRED_EXTENSIONS) {
    const schema = manifest.extensions?.find((e) => e.name === name)?.schema ?? 'public';
    await sql`create schema if not exists ${sql.id(schema)}`.execute(db);
    await sql`create extension if not exists ${sql.id(name)} with schema ${sql.id(schema)}`.execute(
      db,
    );
  }
  const env = pgToolEnvironment(connection);
  const scratch = mkdtempSync(path.join(tmpdir(), 'sportspark-restore-'));
  try {
    const entries = path.join(scratch, 'entries.txt');
    writeFileSync(entries, restorableEntries(list), { mode: 0o600 });
    await runPgTool(
      command,
      [
        '--single-transaction',
        '--exit-on-error',
        '--no-owner',
        '--no-privileges',
        `--use-list=${entries}`,
        `--dbname=${env['PGDATABASE'] ?? ''}`,
      ],
      { env, input: await openArchive(file, key) },
    );
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
  return closeToDataInterface(db);
}
