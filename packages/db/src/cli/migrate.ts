import { createPgDatabase } from '../client';
import { readDatabaseConnection } from '../connection-options';
import {
  migrateToLatest,
  migrationStatus,
  openRelationsOfOtherRoles,
  openToDataInterface,
  tablesWithoutRowLevelSecurity,
  viewsWithOwnerRights,
} from '../migrate';
import { failCommand } from './fail';

/**
 * Applies the repository's migrations to DATABASE_URL (§4.1 versioned migrations).
 *
 *   pnpm db:migrate              apply pending migrations (holds the migration lock)
 *   pnpm db:migrate --status     report applied, pending, changed and missing, and the tables
 *                                without row level security and the views that read around it
 *                                (§4.14), and what the database host's own data interface can
 *                                still open; exit 1 unless the schema is current and there are none.
 *                                `ownedByAnotherRole` names relations another role put in this
 *                                schema, which this role cannot change; they do not fail the check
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
      const withoutRowLevelSecurity = await tablesWithoutRowLevelSecurity(db);
      const withOwnerRights = await viewsWithOwnerRights(db);
      const dataInterface = await openToDataInterface(db);
      console.warn(
        JSON.stringify(
          {
            applied: status.applied,
            pending: status.pending,
            mismatched: status.mismatched,
            missingOnDisk: status.missingOnDisk,
            current: status.current,
            withoutRowLevelSecurity,
            viewsWithOwnerRights: withOwnerRights,
            openToDataInterface: dataInterface,
            ownedByAnotherRole: await openRelationsOfOtherRoles(db),
          },
          null,
          2,
        ),
      );
      const closed =
        withoutRowLevelSecurity.length === 0 &&
        withOwnerRights.length === 0 &&
        dataInterface.length === 0;
      process.exitCode = status.current && closed ? 0 : 1;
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
