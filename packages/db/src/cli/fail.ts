import {
  DatabaseConnectionSettingsError,
  explainConnectionError,
  type DatabaseSslMode,
} from '../connection-options';

/**
 * Ends a database command: exit 2 for a setting to correct (nothing was connected), 1 for a
 * failure. A connection failure an operator can fix says what to set; no message contains the
 * connection string.
 */
export function failCommand(error: unknown): never {
  if (error instanceof DatabaseConnectionSettingsError) {
    console.error(error.message);
    process.exit(2);
  }
  const hint = explainConnectionError(
    error,
    (process.env['DATABASE_SSL'] || undefined) as DatabaseSslMode | undefined,
  );
  if (hint) console.error(`could not connect to the database: ${hint}`);
  console.error(error);
  process.exit(1);
}
