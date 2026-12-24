import { createHash, randomBytes } from 'node:crypto';
import {
  createReadStream,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
} from 'node:fs';
import { copyFile, readFile, rename, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { newId } from '@sportspark/contracts';
import { sql, type Kysely } from 'kysely';
import {
  restoreBackup,
  verifyRestore,
  writeBackup,
  type BackupArchive,
  type BackupManifest,
} from './backup';
import { BackupFileError, ENCRYPTED_SUFFIX, parseBackupKey } from './backup-crypto';
import { createPgDatabase } from './client';
import type { DatabaseConnection } from './connection-options';
import { json } from './helpers';
import { ObjectStorage, ObjectStorageError, type StoredObject } from './object-storage';
import { newestInstalledServer, pgTool, runPgTool } from './pg-tools';
import type { Database } from './schema';
import type { BackupFailureKind } from './schema/core';

/**
 * The automatic backup (§5.8 recovery, §5.9 planning targets, SPK-AT-028): once a day an encrypted
 * logical copy of the database with its manifest, written to a directory, to private object
 * storage, or to both; copies older than the retention are removed, a minimum number is always
 * kept, and once a month a copy is restored into an empty throwaway database and compared with its
 * manifest. Every success is a row in `database_backups` and every failed attempt one in
 * `database_backup_failures`; `GET /v1/ready` reads both.
 *
 * What it can lose: everything written since the last copy, so up to a day. Point-in-time recovery
 * of a managed database loses minutes; it is the owner's choice before real money is taken
 * (docs/deploy/production.md).
 */
export interface BackupSettings {
  key: Buffer;
  directory: string | null;
  storage: ObjectStorage | null;
  /** Minutes after midnight UTC. */
  atMinuteUtc: number;
  retentionDays: number;
  minimumKept: number;
  /** Days between test restores; 0 turns them off. */
  checkEveryDays: number;
  /** Where the throwaway database lives while a copy is checked. */
  checkDirectory: string;
}

export class BackupSettingsError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BackupSettingsError';
  }
}

const DAY_MS = 86_400_000;

function integer(env: NodeJS.ProcessEnv, name: string, fallback: number, minimum: number): number {
  const text = env[name]?.trim();
  if (!text) return fallback;
  const value = Number(text);
  if (!Number.isInteger(value) || value < minimum) {
    throw new BackupSettingsError(`${name} must be a whole number of at least ${minimum}`);
  }
  return value;
}

/**
 * Reads the BACKUP_* settings; null when no destination is configured, which is the only way the
 * scheduled backup is off.
 */
export function readBackupSettings(env: NodeJS.ProcessEnv): BackupSettings | null {
  const directory = env['BACKUP_DIR']?.trim() || null;
  const endpoint = env['BACKUP_S3_ENDPOINT']?.trim() || null;
  if (!directory && !endpoint) return null;
  const at = env['BACKUP_AT_UTC']?.trim() || '10:30';
  const time = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(at);
  if (!time) throw new BackupSettingsError('BACKUP_AT_UTC must be a time such as 10:30');
  const required = (name: string): string => {
    const value = env[name]?.trim();
    if (!value) throw new BackupSettingsError(`${name} is required with BACKUP_S3_ENDPOINT`);
    return value;
  };
  return {
    key: parseBackupKey(env['BACKUP_ENCRYPTION_KEY']),
    directory,
    storage: endpoint
      ? new ObjectStorage({
          endpoint,
          region: env['BACKUP_S3_REGION']?.trim() || 'us-east-1',
          bucket: required('BACKUP_S3_BUCKET'),
          prefix: (env['BACKUP_S3_PREFIX']?.trim() || 'sportspark').replace(/^\/+|\/+$/g, ''),
          accessKeyId: required('BACKUP_S3_ACCESS_KEY_ID'),
          secretAccessKey: required('BACKUP_S3_SECRET_ACCESS_KEY'),
        })
      : null,
    atMinuteUtc: Number(time[1]) * 60 + Number(time[2]),
    retentionDays: integer(env, 'BACKUP_RETENTION_DAYS', 30, 1),
    minimumKept: integer(env, 'BACKUP_MINIMUM_KEPT', 7, 1),
    checkEveryDays: integer(env, 'BACKUP_CHECK_EVERY_DAYS', 30, 0),
    checkDirectory: env['BACKUP_CHECK_DIR']?.trim() || tmpdir(),
  };
}

/** `sportspark-20261223T103000Z-1a2b3c.dump.enc`: sorts by time and says when it was taken. */
const FILE_NAME = /^sportspark-(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)(\d\d)Z-[0-9a-f]{6}\.dump\.enc$/;

export function backupFileName(at: Date, suffix = randomBytes(3).toString('hex')): string {
  const stamp = at.toISOString().replace(/[-:]|\.\d{3}/g, '');
  return `sportspark-${stamp}-${suffix}.dump${ENCRYPTED_SUFFIX}`;
}

export function backupTakenAt(name: string): Date | null {
  const m = FILE_NAME.exec(name);
  if (!m) return null;
  return new Date(`${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}Z`);
}

/** The copies to remove: older than the retention, and never one of the newest `minimumKept`. */
export function expiredBackups(
  names: string[],
  now: Date,
  retentionDays: number,
  minimumKept: number,
): string[] {
  const dated = names
    .map((name) => ({ name, at: backupTakenAt(name) }))
    .filter((f): f is { name: string; at: Date } => f.at !== null)
    .sort((a, b) => b.at.getTime() - a.at.getTime());
  const oldest = now.getTime() - retentionDays * DAY_MS;
  return dated
    .slice(minimumKept)
    .filter((f) => f.at.getTime() < oldest)
    .map((f) => f.name);
}

/** The latest scheduled time that has passed: a backup is due when none was taken since. */
export function lastScheduledTime(now: Date, atMinuteUtc: number): Date {
  const midnight = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  const today = midnight + atMinuteUtc * 60_000;
  return new Date(today <= now.getTime() ? today : today - DAY_MS);
}

/** Due when the last scheduled time passed without a backup after it, or there never was one. */
export function backupDue(lastTakenAt: Date | null, now: Date, atMinuteUtc: number): boolean {
  if (!lastTakenAt) return true;
  return lastTakenAt.getTime() < lastScheduledTime(now, atMinuteUtc).getTime();
}

async function tableExists(db: Kysely<Database>, name: string): Promise<boolean> {
  const { rows } = await sql<{ present: string | null }>`
    select to_regclass(${name}) as present
  `.execute(db);
  return Boolean(rows[0]?.present);
}

export interface BackupLedger {
  lastBackupAt: Date | null;
  lastCheckAt: Date | null;
}

/** What the database records about its own backups; nulls before migration 0027. */
export async function readBackupLedger(db: Kysely<Database>): Promise<BackupLedger> {
  if (!(await tableExists(db, 'database_backups')))
    return { lastBackupAt: null, lastCheckAt: null };
  const backup = await db
    .selectFrom('database_backups')
    .select((eb) => eb.fn.max('taken_at').as('at'))
    .executeTakeFirst();
  const check = await db
    .selectFrom('database_backup_checks')
    .select((eb) => eb.fn.max('checked_at').as('at'))
    .where('passed', '=', true)
    .executeTakeFirst();
  const date = (value: unknown): Date | null => (value ? new Date(value as string) : null);
  return { lastBackupAt: date(backup?.at), lastCheckAt: date(check?.at) };
}

/** What stood in the way of a backup, for a person who does not read the log. */
export function backupFailureKind(error: unknown): BackupFailureKind {
  if (error instanceof ObjectStorageError) {
    // 408 and 429: it answers, but has no time for us.
    const { status } = error;
    return status === null || status >= 500 || status === 408 || status === 429
      ? 'storage_away'
      : 'storage_refused';
  }
  if (error instanceof BackupSettingsError || error instanceof BackupFileError) return 'settings';
  const { code, message } = (error ?? {}) as { code?: unknown; message?: unknown };
  if (code === 'ENOSPC' || code === 'EDQUOT') return 'disk_full';
  if (/^(EACCES|EPERM|EROFS|ENOENT|ENOTDIR|EEXIST|EIO)$/.test(String(code))) return 'folder';
  // The dump program's own report, or a refusal by the database (an SQLSTATE).
  if (/^pg_dump failed/.test(String(message)) || /^[0-9A-Z]{5}$/.test(String(code))) {
    return 'database';
  }
  return 'other';
}

/** Attempts closer together than this count once: a service that starts again and again. */
const FAILURE_EVERY_MINUTES = 10;

/** Records an attempt that failed; the text of the error stays in the log (§4.14). */
export async function recordBackupFailure(
  db: Kysely<Database>,
  error: unknown,
  appVersion: string | null = null,
): Promise<void> {
  // The copy before the release that adds the table.
  if (!(await tableExists(db, 'database_backup_failures'))) return;
  await sql`
    insert into database_backup_failures (id, kind, app_version)
    select ${newId()}::uuid, ${backupFailureKind(error)}, ${appVersion}
    where not exists (
      select 1 from database_backup_failures
      -- Up to now: a row written while the clock was ahead does not keep the next ones out.
      where created_at between now() - make_interval(mins => ${FAILURE_EVERY_MINUTES}::int) and now()
    )
  `.execute(db);
}

export interface ScheduledBackupResult {
  backupId: string;
  file: string;
  sizeBytes: number;
  destinations: string[];
  removed: string[];
  recorded: boolean;
}

/**
 * Takes one backup, puts it in every configured destination, records it and removes expired
 * copies. It fails when any destination could not be written: the row in `database_backups` means
 * that every configured copy exists.
 *
 * With `resume`, a complete copy of the same day that lies in the directory without a record (its
 * upload failed) is sent again. Taking a new one at every try would fill the disk.
 */
export async function runScheduledBackup(
  db: Kysely<Database>,
  connection: DatabaseConnection,
  settings: BackupSettings,
  options: { now?: () => Date; appVersion?: string | null; resume?: boolean } = {},
): Promise<ScheduledBackupResult> {
  const now = options.now ?? ((): Date => new Date());
  const waiting = options.resume ? await unrecordedCopy(db, settings, now()) : null;
  const name = waiting ? path.basename(waiting.file) : backupFileName(now());
  const scratch = settings.directory
    ? null
    : mkdtempSync(path.join(tmpdir(), 'sportspark-backup-'));
  const directory = settings.directory ?? (scratch as string);
  try {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    const backup =
      waiting ??
      (await writeBackup(db, connection, { file: path.join(directory, name), key: settings.key }));
    const destinations: string[] = [];
    if (settings.directory) destinations.push(`directory ${settings.directory}`);
    if (settings.storage) {
      await uploadBackup(settings.storage, name, backup);
      destinations.push(`object storage ${settings.storage.describe()}`);
    }
    const recorded = await recordBackup(db, backup, destinations, options.appVersion ?? null);
    const removed = await removeExpired(settings, now());
    return {
      backupId: backup.manifest.backupId,
      file: name,
      sizeBytes: backup.manifest.archive.sizeBytes,
      destinations,
      removed,
      recorded,
    };
  } finally {
    if (scratch) rmSync(scratch, { recursive: true, force: true });
  }
}

/**
 * The newest copy in the directory since the last scheduled time that no record names; null when
 * there is none or it is not what its manifest says, so that a new one is taken.
 */
async function unrecordedCopy(
  db: Kysely<Database>,
  settings: BackupSettings,
  now: Date,
): Promise<BackupArchive | null> {
  if (!settings.directory || !existsSync(settings.directory)) return null;
  const newest = (await listBackups({ ...settings, storage: null })).at(-1);
  if (!newest || backupDue(backupTakenAt(newest.name), now, settings.atMinuteUtc)) return null;
  if (!(await tableExists(db, 'database_backups'))) return null;
  const recorded = await db
    .selectFrom('database_backups')
    .select('id')
    .where('file_name', '=', newest.name)
    .executeTakeFirst();
  if (recorded) return null;
  const file = path.join(settings.directory, newest.name);
  const manifestFile = `${file}.manifest.json`;
  try {
    const manifest = JSON.parse(await readFile(manifestFile, 'utf8')) as BackupArchive['manifest'];
    const hash = createHash('sha256');
    for await (const chunk of createReadStream(file)) hash.update(chunk as Buffer);
    return hash.digest('hex') === manifest.archive.sha256 ? { file, manifestFile, manifest } : null;
  } catch {
    return null;
  }
}

async function uploadBackup(
  storage: ObjectStorage,
  name: string,
  backup: BackupArchive,
): Promise<void> {
  await storage.upload(name, backup.file, backup.manifest.archive.sha256);
  const manifestHash = createHash('sha256').update(readFileSync(backup.manifestFile)).digest('hex');
  // The manifest goes last: a copy counts only when both files are there.
  await storage.upload(`${name}.manifest.json`, backup.manifestFile, manifestHash);
}

async function recordBackup(
  db: Kysely<Database>,
  backup: BackupArchive,
  destinations: string[],
  appVersion: string | null,
): Promise<boolean> {
  // A copy taken just before the release that adds the ledger has nowhere to be recorded.
  if (!(await tableExists(db, 'database_backups'))) return false;
  const { manifest } = backup;
  await db
    .insertInto('database_backups')
    .values({
      id: newId(),
      backup_id: manifest.backupId,
      taken_at: manifest.takenAt,
      file_name: manifest.archive.file,
      size_bytes: manifest.archive.sizeBytes,
      sha256: manifest.archive.sha256,
      encrypted: manifest.archive.encrypted,
      destinations,
      migrations_digest: manifest.migrations.digest,
      app_version: appVersion,
    })
    // A release's own copy and the daily run may finish sending the same file at the same time.
    .onConflict((oc) => oc.column('backup_id').doNothing())
    .execute();
  return true;
}

async function removeExpired(settings: BackupSettings, now: Date): Promise<string[]> {
  const { retentionDays, minimumKept } = settings;
  const removed: string[] = [];
  if (settings.directory) {
    const names = readdirSync(settings.directory);
    for (const name of expiredBackups(names, now, retentionDays, minimumKept)) {
      await rm(path.join(settings.directory, name), { force: true });
      await rm(path.join(settings.directory, `${name}.manifest.json`), { force: true });
      removed.push(name);
    }
    for (const name of names.filter((n) => n.endsWith('.partial'))) {
      const file = path.join(settings.directory, name);
      if (existsSync(file) && now.getTime() - statSync(file).mtimeMs > DAY_MS) {
        await rm(file, { force: true });
      }
    }
  }
  if (settings.storage) {
    const names = (await settings.storage.list()).map((o) => o.name);
    for (const name of expiredBackups(names, now, retentionDays, minimumKept)) {
      await settings.storage.remove(name);
      await settings.storage.remove(`${name}.manifest.json`);
      if (!removed.includes(name)) removed.push(name);
    }
  }
  return removed;
}

/** Every complete copy (dump and manifest) in one destination, oldest first. */
export async function listBackups(settings: BackupSettings): Promise<StoredObject[]> {
  const objects = settings.directory
    ? readdirSync(settings.directory).map((name) => ({
        name,
        sizeBytes: statSync(path.join(settings.directory as string, name)).size,
      }))
    : ((await settings.storage?.list()) ?? []);
  const names = new Set(objects.map((o) => o.name));
  return objects
    .filter((o) => backupTakenAt(o.name) !== null && names.has(`${o.name}.manifest.json`))
    .sort((a, b) => a.name.localeCompare(b.name));
}

/** Copies one backup and its manifest from object storage into a directory; returns the dump. */
export async function fetchBackup(
  storage: ObjectStorage,
  name: string,
  directory: string,
): Promise<string> {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const target = path.join(directory, name);
  for (const file of [name, `${name}.manifest.json`]) {
    const partial = path.join(directory, `${file}.partial`);
    await storage.download(file, partial);
    await rename(partial, path.join(directory, file));
  }
  return target;
}

export interface BackupCheckResult {
  backupId: string;
  file: string;
  passed: boolean;
  tables: number;
  detail: Record<string, unknown>;
}

/**
 * Restores the newest copy into an empty PostgreSQL server that exists only for the check, and
 * compares it with its manifest (§5.8: a backup counts once it has been restored). The server
 * listens on a socket in `checkDirectory`, never on the network, and is deleted afterwards.
 *
 * A copy that cannot be restored at all (a damaged file, a wrong key, no answer from the storage)
 * is recorded as a failed check with the reason, so GET /v1/ready reports it and a person is told.
 */
export async function checkLatestBackup(
  db: Kysely<Database>,
  settings: BackupSettings,
  options: { now?: () => Date } = {},
): Promise<BackupCheckResult> {
  const now = options.now ?? ((): Date => new Date());
  const latest = (await listBackups(settings)).at(-1);
  if (!latest) throw new Error('there is no backup to check yet');
  const result = await restoreAndCompare(settings, latest.name).catch(
    (error: unknown): BackupCheckResult => ({
      backupId: latest.name,
      file: latest.name,
      passed: false,
      tables: 0,
      detail: { error: (error instanceof Error ? error.message : String(error)).slice(0, 1000) },
    }),
  );
  if (await tableExists(db, 'database_backup_checks')) {
    await db
      .insertInto('database_backup_checks')
      .values({
        id: newId(),
        backup_id: result.backupId,
        checked_at: now(),
        passed: result.passed,
        detail: json({ file: result.file, tables: result.tables, ...result.detail }),
      })
      .execute();
  }
  return result;
}

async function restoreAndCompare(
  settings: BackupSettings,
  name: string,
): Promise<BackupCheckResult> {
  const scratch = mkdtempSync(path.join(settings.checkDirectory, 'restore-check-'));
  try {
    const file = path.join(scratch, name);
    if (settings.directory) {
      await copyFile(path.join(settings.directory, name), file);
      await copyFile(
        path.join(settings.directory, `${name}.manifest.json`),
        `${file}.manifest.json`,
      );
    } else if (settings.storage) await fetchBackup(settings.storage, name, scratch);
    const manifest = JSON.parse(await readFile(`${file}.manifest.json`, 'utf8')) as BackupManifest;
    const verification = await withThrowawayDatabase(scratch, async (target, connection) => {
      await restoreBackup(target, connection, { file, key: settings.key, manifest });
      return verifyRestore(target, manifest);
    });
    return {
      backupId: manifest.backupId,
      file: name,
      passed: verification.faithful,
      tables: Object.keys(manifest.rowCounts).length,
      detail: {
        migrationsMatch: verification.migrationsMatch,
        rowCountDifferences: verification.rowCountDifferences,
      },
    };
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

async function withThrowawayDatabase<T>(
  scratch: string,
  work: (db: Kysely<Database>, connection: DatabaseConnection) => Promise<T>,
): Promise<T> {
  const data = path.join(scratch, 'data');
  const env = { ...process.env, PGPASSWORD: undefined, PGHOST: undefined };
  // The newest server installed here: it reads a copy of any older version.
  const version = newestInstalledServer();
  await runPgTool(
    pgTool('initdb', version),
    ['--pgdata', data, '--username=check', '--auth=trust', '--encoding=UTF8', '--locale=C'],
    { env },
  );
  const control = pgTool('pg_ctl', version);
  await runPgTool(
    control,
    [
      'start',
      '--pgdata',
      data,
      '--wait',
      '--log',
      path.join(scratch, 'server.log'),
      '--options',
      `-c listen_addresses='' -c unix_socket_directories='${scratch}' -c fsync=off -c full_page_writes=off -c max_connections=10`,
    ],
    { env },
  );
  try {
    const connection: DatabaseConnection = {
      connectionString: `postgres://check@/postgres?host=${encodeURIComponent(scratch)}`,
    };
    const handle = createPgDatabase({ ...connection, max: 1 });
    try {
      return await work(handle.db, connection);
    } finally {
      await handle.close();
    }
  } finally {
    await runPgTool(control, ['stop', '--pgdata', data, '--mode=immediate'], { env });
  }
}
