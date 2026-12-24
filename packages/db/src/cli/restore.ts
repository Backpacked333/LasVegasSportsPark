import { readFileSync } from 'node:fs';
import {
  recordRestore,
  restoreBackup,
  RestoreRecordUnavailableError,
  verifyRestore,
  type BackupManifest,
} from '../backup';
import { parseBackupKey } from '../backup-crypto';
import { describeDataInterfaceAccess } from '../migrate';
import { createPgDatabase } from '../client';
import { readDatabaseConnection } from '../connection-options';
import { failCommand } from './fail';

/**
 * Restores a backup taken by `db:backup` into TARGET_DATABASE_URL, verifies it against its
 * manifest and records the restore in the restored database (§5.8 recovery, SPK-AT-028; recovery
 * runbook §5.3).
 *
 *   TARGET_DATABASE_URL=... TARGET_DATABASE_SSL=require \\
 *     pnpm db:restore --in sportspark-2026-11-09.dump --operator <name>
 *
 * TARGET_DATABASE_SSL and TARGET_DATABASE_SSL_CA_PATH default to DATABASE_SSL and
 * DATABASE_SSL_CA_PATH; an encrypted file (`.enc`) needs the BACKUP_ENCRYPTION_KEY it was written
 * with. The target is an empty database, or a managed one that holds only its provider's schemas:
 * the application's tables must not be there yet.
 *
 * Restores in one transaction (pg_restore --single-transaction), then compares the applied
 * migrations and every table's row count with the manifest and the schema with this build's
 * migrations. When rows and migrations match the backup, a `database_restores` row records the
 * backup id, the restore instant, the operator (`--operator`, or RESTORE_OPERATOR) and the build
 * (APP_VERSION or SOURCE_COMMIT); a backup taken before migration 0026 has no such table, and the
 * decision log stays the record. Exit 0 only when the restore matches and the schema is current.
 * Then, before starting the API and worker on the restored database after live transactions, set
 * RECOVERY_RESTORE_REFERENCE to the printed backup id: the processes look the record up at boot,
 * financial commands stay refused until provider facts are reconciled and a general manager
 * resumes operation (POST /v1/recovery/resume).
 */
async function main(): Promise<void> {
  const inIndex = process.argv.indexOf('--in');
  const file = inIndex > 0 ? process.argv[inIndex + 1] : undefined;
  const operatorIndex = process.argv.indexOf('--operator');
  const operator =
    (operatorIndex > 0 ? process.argv[operatorIndex + 1] : undefined) ??
    process.env['RESTORE_OPERATOR'];
  if (!process.env['TARGET_DATABASE_URL'] || !file || !operator?.trim()) {
    console.error(
      'usage: TARGET_DATABASE_URL=... TARGET_DATABASE_SSL=... db:restore --in <file.dump> --operator <name> (or RESTORE_OPERATOR=<name>)',
    );
    process.exit(2);
  }
  const manifest = JSON.parse(readFileSync(`${file}.manifest.json`, 'utf8')) as BackupManifest;
  const env = process.env;
  const connection = readDatabaseConnection(
    {
      ...env,
      TARGET_DATABASE_SSL: env['TARGET_DATABASE_SSL'] || env['DATABASE_SSL'],
      TARGET_DATABASE_SSL_CA_PATH:
        env['TARGET_DATABASE_SSL_CA_PATH'] || env['DATABASE_SSL_CA_PATH'],
    },
    {
      urlVariable: 'TARGET_DATABASE_URL',
      sslVariable: 'TARGET_DATABASE_SSL',
      caVariable: 'TARGET_DATABASE_SSL_CA_PATH',
    },
  );
  const key = env['BACKUP_ENCRYPTION_KEY']
    ? parseBackupKey(env['BACKUP_ENCRYPTION_KEY'])
    : undefined;
  const { db, close } = createPgDatabase({ ...connection, max: 1 });
  try {
    const open = await restoreBackup(db, connection, { file, manifest, ...(key ? { key } : {}) });
    if (open[0]) {
      console.error(
        `${describeDataInterfaceAccess(open[0])} Such rights in all: ${open.length}; a backup from before migration 0050 is closed by pnpm db:migrate.`,
      );
    }
    const result = await verifyRestore(db, manifest);
    console.warn(JSON.stringify(result, null, 2));
    if (result.faithful) {
      try {
        const record = await recordRestore(db, {
          manifest,
          verification: result,
          operator,
          appVersion: restoringBuild(process.env),
        });
        console.warn(
          `restore recorded: database_restores ${record.id} at ${record.restoredAt.toISOString()} by ${operator.trim()}`,
        );
      } catch (error) {
        if (!(error instanceof RestoreRecordUnavailableError)) throw error;
        console.warn(`restore not recorded: ${error.message}`);
      }
    }
    if (!result.ok) {
      const { pending, mismatched, missingOnDisk } = result.schemaStatus;
      console.error(
        result.faithful && mismatched.length === 0 && missingOnDisk.length === 0
          ? `restored faithfully, but ${pending.length} migration(s) of this build are not applied: run pnpm db:migrate, then verify readiness before starting the processes`
          : 'restore verification failed: do not start the processes on this database',
      );
      process.exitCode = 1;
      return;
    }
    console.warn(
      `restore verified. Before starting the API and worker after live transactions: RECOVERY_RESTORE_REFERENCE=${manifest.backupId}`,
    );
  } finally {
    await close();
  }
}

/** The build that restored: the image's commit, or its release name; null outside an image. */
function restoringBuild(env: NodeJS.ProcessEnv): string | null {
  const named = [env['APP_VERSION'], env['SOURCE_COMMIT']].map((v) => v?.trim() ?? '');
  // An image built without a commit says `unknown`.
  return named.find((v) => v !== '' && v !== 'unknown') ?? null;
}

main().catch(failCommand);
