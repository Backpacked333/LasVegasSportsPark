import { createPgDatabase } from '../client';
import { readDatabaseConnection } from '../connection-options';
import { migrateToLatest, migrationStatus } from '../migrate';
import { failCommand } from './fail';

/**
 * Applies the repository's migrations to DATABASE_URL (§4.1 versioned migrations).
 *
 *   pnpm db:migrate              apply pending migrations (holds the migration lock)
 *   pnpm db:migrate --status     report applied, pending, changed and missing; exit 1 unless current
 *   pnpm db:migrate --dry-run    list what would be applied; apply nothing
 *
 * DATABASE_SSL (disable | require | verify-full) and DATABASE_SSL_CA_PATH configure transport
 * encryption (§4.14); a database on another host is refused without it (exit 2, nothing connects).
 */
async function main(): Promise<void> {
  const connection = readDatabaseConnection(process.env);
  const args = new Set(process.argv.slice(2));
  const { db, close } = createPgDatabase({ ...connection, max: 2 });
  try {
    if (args.has('--status')) {
      const status = await migrationStatus(db);
      console.warn(
        JSON.stringify(
          {
            applied: status.applied,
            pending: status.pending,
            mismatched: status.mismatched,
            missingOnDisk: status.missingOnDisk,
            current: status.current,
          },
          null,
          2,
        ),
      );
      process.exitCode = status.current ? 0 : 1;
      return;
    }
    const dryRun = args.has('--dry-run');
    const result = await migrateToLatest(db, { log: (m) => console.warn(m), dryRun });
    console.warn(
      dryRun
        ? `dry run: ${result.applied.length} migration(s) would be applied; ${result.alreadyApplied} already applied${result.newer ? `; the database also holds ${result.newer.length} of a newer build (${result.newer.join(', ')})` : ''}`
        : `applied ${result.applied.length} migration(s); ${result.alreadyApplied} already applied`,
    );
  } finally {
    await close();
  }
}

main().catch(failCommand);
