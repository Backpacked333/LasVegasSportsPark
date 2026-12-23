import { writeBackup } from '../backup';
import { ENCRYPTED_SUFFIX, parseBackupKey } from '../backup-crypto';
import { createPgDatabase } from '../client';
import { readDatabaseConnection } from '../connection-options';
import { failCommand } from './fail';

/**
 * Takes one logical backup of DATABASE_URL with its manifest (§5.8 recovery, SPK-AT-028).
 *
 *   DATABASE_URL=... DATABASE_SSL=require pnpm db:backup --out sportspark-2026-11-09.dump
 *
 * Writes `<out>` (pg_dump custom format) and `<out>.manifest.json` (applied migrations and the row
 * count of every table), both from one snapshot. With BACKUP_ENCRYPTION_KEY set the file is
 * encrypted and `.enc` is added to its name (§4.14). DATABASE_SSL and DATABASE_SSL_CA_PATH apply to
 * pg_dump as well. Needs the PostgreSQL client tools for the server's version (the operations
 * image has them), and a direct or session connection (a transaction pooler cannot share a
 * snapshot). The scheduled backup is `backup-service`; this command is the copy before a risky
 * change and the exit path (§5.12).
 */
async function main(): Promise<void> {
  const outIndex = process.argv.indexOf('--out');
  const out = outIndex > 0 ? process.argv[outIndex + 1] : undefined;
  if (!process.env['DATABASE_URL'] || !out) {
    console.error('usage: DATABASE_URL=... DATABASE_SSL=... db:backup --out <file.dump>');
    process.exit(2);
  }
  const connection = readDatabaseConnection(process.env);
  const key = process.env['BACKUP_ENCRYPTION_KEY']
    ? parseBackupKey(process.env['BACKUP_ENCRYPTION_KEY'])
    : undefined;
  const { db, close } = createPgDatabase({ ...connection, max: 1 });
  try {
    const { manifest, file } = await writeBackup(db, connection, {
      file: key && !out.endsWith(ENCRYPTED_SUFFIX) ? `${out}${ENCRYPTED_SUFFIX}` : out,
      ...(key ? { key } : {}),
    });
    console.warn(
      `backup ${manifest.backupId}: ${file} (${Object.keys(manifest.rowCounts).length} tables, ${manifest.migrations.count} migrations${key ? ', encrypted' : ', NOT encrypted: BACKUP_ENCRYPTION_KEY is not set'})`,
    );
  } finally {
    await close();
  }
}

main().catch(failCommand);
