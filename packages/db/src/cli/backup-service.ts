import { writeFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { BackupFileError } from '../backup-crypto';
import { createPgDatabase } from '../client';
import { readDatabaseConnection } from '../connection-options';
import { runningBuild } from '../running-build';
import {
  backupDue,
  BackupSettingsError,
  checkLatestBackup,
  fetchBackup,
  listBackups,
  readBackupLedger,
  readBackupSettings,
  recordBackupFailure,
  runScheduledBackup,
  type BackupSettings,
} from '../scheduled-backup';
import { failCommand } from './fail';

/**
 * The automatic backup of DATABASE_URL (§5.8, §5.9, SPK-AT-028), run by the `backup` service of the
 * deployment stack:
 *
 *   backup-service                    every day at BACKUP_AT_UTC; catches up after an outage
 *   backup-service --once             one backup now, recorded and copied like the daily one
 *   backup-service --check            restore the newest copy into a throwaway database and compare
 *   backup-service --list             the copies in the first configured destination
 *   backup-service --fetch <name> <directory>   one copy and its manifest from object storage
 *
 * Settings: docs/deploy/production.md ("Backups"). Without BACKUP_DIR or BACKUP_S3_ENDPOINT nothing
 * is backed up: the service says so every hour and GET /v1/ready reports it as degraded.
 */
const HEARTBEAT_FILE = '/tmp/backup-heartbeat';
const POLL_MS = 60_000;
const RETRY_MS = 15 * 60_000;
const DAY_MS = 86_400_000;

function log(level: 'info' | 'warn' | 'error', message: string, extra: object = {}): void {
  console.error(
    JSON.stringify({ at: new Date().toISOString(), level, context: 'Backup', message, ...extra }),
  );
}

const reason = (error: unknown): string => (error instanceof Error ? error.message : String(error));

async function withDatabase<T>(
  work: (
    db: ReturnType<typeof createPgDatabase>['db'],
    connection: ReturnType<typeof readDatabaseConnection>,
  ) => Promise<T>,
): Promise<T> {
  const connection = readDatabaseConnection(process.env);
  // One connection for the snapshot; pg_dump opens the second.
  const { db, close } = createPgDatabase({
    ...connection,
    max: 1,
    connectionTimeoutMs: 30_000,
  });
  try {
    return await work(db, connection);
  } finally {
    await close();
  }
}

async function once(settings: BackupSettings, resume = false): Promise<void> {
  const appVersion = runningBuild();
  try {
    const result = await withDatabase((db, connection) =>
      runScheduledBackup(db, connection, settings, { appVersion, resume }),
    );
    log('info', 'backup written', result);
  } catch (error) {
    await failed(error);
    throw error;
  }
}

/** Tells GET /v1/ready, on a connection of its own: the one of the attempt may be the reason. */
async function failed(error: unknown): Promise<void> {
  await withDatabase((db) => recordBackupFailure(db, error, runningBuild())).catch(
    (unrecorded: unknown) => {
      log('warn', 'the failed backup could not be recorded', { error: reason(unrecorded) });
    },
  );
}

async function check(settings: BackupSettings): Promise<boolean> {
  const result = await withDatabase((db) => checkLatestBackup(db, settings));
  log(
    result.passed ? 'info' : 'error',
    result.passed
      ? 'the newest backup was restored and matches its manifest'
      : 'the newest backup could NOT be restored completely: take a new one and find out why',
    result,
  );
  return result.passed;
}

async function schedule(settings: BackupSettings, stopping: AbortSignal): Promise<void> {
  let notBefore = 0;
  let checkNotBefore = 0;
  for (;;) {
    if (stopping.aborted) return;
    writeFileSync(HEARTBEAT_FILE, new Date().toISOString());
    const now = new Date();
    try {
      if (now.getTime() >= notBefore) {
        const ledger = await withDatabase((db) => readBackupLedger(db));
        if (backupDue(ledger.lastBackupAt, now, settings.atMinuteUtc)) {
          // Before the attempt, so a crash loop cannot hammer the database.
          notBefore = now.getTime() + RETRY_MS;
          await once(settings, true);
        } else if (
          settings.checkEveryDays > 0 &&
          now.getTime() >= checkNotBefore &&
          now.getTime() - (ledger.lastCheckAt?.getTime() ?? 0) > settings.checkEveryDays * DAY_MS
        ) {
          checkNotBefore = now.getTime() + DAY_MS;
          await check(settings);
        }
      }
    } catch (error) {
      notBefore = Date.now() + RETRY_MS;
      log('error', 'backup work failed; it is tried again in 15 minutes', { error: reason(error) });
    }
    await sleep(POLL_MS, undefined, { signal: stopping }).catch(() => undefined);
  }
}

async function idle(stopping: AbortSignal): Promise<void> {
  const managed = process.env['BACKUP_ARRANGEMENT'] === 'managed';
  let saidAt = 0;
  while (!stopping.aborted) {
    writeFileSync(HEARTBEAT_FILE, new Date().toISOString());
    if (Date.now() - saidAt >= 60 * 60_000) {
      saidAt = Date.now();
      if (managed) log('info', 'the database provider makes the backups (BACKUP_ARRANGEMENT)');
      else {
        log(
          'error',
          'NO BACKUPS ARE BEING MADE: set BACKUP_DIR or BACKUP_S3_ENDPOINT, and BACKUP_ENCRYPTION_KEY',
        );
      }
    }
    await sleep(POLL_MS, undefined, { signal: stopping }).catch(() => undefined);
  }
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const command = args.find((a) => a.startsWith('--')) ?? '--schedule';
  let settings: BackupSettings | null;
  try {
    settings = readBackupSettings(process.env);
  } catch (error) {
    // The service ends and is started again and again: nobody would hear of it for a day.
    if (command === '--schedule' || command === '--once') await failed(error);
    throw error;
  }
  if (command === '--schedule') {
    const stop = new AbortController();
    for (const signal of ['SIGTERM', 'SIGINT'] as const) process.on(signal, () => stop.abort());
    if (settings) await schedule(settings, stop.signal);
    else await idle(stop.signal);
    return;
  }
  if (!settings) {
    throw new BackupSettingsError(
      'no backup destination is configured: set BACKUP_DIR or BACKUP_S3_ENDPOINT, and BACKUP_ENCRYPTION_KEY',
    );
  }
  switch (command) {
    case '--once':
      return once(settings);
    case '--check':
      if (!(await check(settings))) process.exitCode = 1;
      return;
    case '--list':
      for (const { name, sizeBytes } of await listBackups(settings)) {
        process.stdout.write(`${name}\t${sizeBytes}\n`);
      }
      return;
    case '--fetch': {
      const [name, directory] = args.slice(args.indexOf('--fetch') + 1);
      if (!name || !directory || !settings.storage) {
        throw new BackupSettingsError(
          'usage: backup-service --fetch <name> <directory>, with the BACKUP_S3_* settings',
        );
      }
      process.stdout.write(`${await fetchBackup(settings.storage, name, directory)}\n`);
      return;
    }
    default:
      throw new BackupSettingsError(`unknown option ${command}`);
  }
}

main().catch((error: unknown) => {
  if (error instanceof BackupSettingsError || error instanceof BackupFileError) {
    log('error', error.message);
    process.exit(error instanceof BackupSettingsError ? 2 : 1);
  }
  failCommand(error);
});
