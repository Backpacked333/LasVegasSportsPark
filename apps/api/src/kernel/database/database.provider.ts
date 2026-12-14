import { readFileSync } from 'node:fs';
import {
  Inject,
  Injectable,
  Logger,
  type FactoryProvider,
  type OnApplicationShutdown,
} from '@nestjs/common';
import { createPgDatabase, createPgliteDatabase, migrateToLatest, type Db } from '@sportspark/db';
import type { Clock } from '../clock';
import type { AppConfig } from '../config';
import { APP_CONFIG, CLOCK, DATABASE } from '../tokens';
import { ClockStampPlugin, clockStampedTables } from './clock-stamp.plugin';

export interface DatabaseHandle {
  db: Db;
  close: () => Promise<void>;
}

const handles = new WeakMap<Db, () => Promise<void>>();

export async function openDatabase(config: AppConfig): Promise<DatabaseHandle> {
  const logger = new Logger('Database');
  if (config.DATABASE_URL) {
    const handle = createPgDatabase({
      connectionString: config.DATABASE_URL,
      max: config.DATABASE_POOL_MAX,
      ...(config.DATABASE_SSL ? { ssl: config.DATABASE_SSL } : {}),
      ...(config.DATABASE_SSL_CA_PATH
        ? { sslCa: readFileSync(config.DATABASE_SSL_CA_PATH, 'utf8') }
        : {}),
      ...(config.DATABASE_STATEMENT_TIMEOUT_MS
        ? { statementTimeoutMs: config.DATABASE_STATEMENT_TIMEOUT_MS }
        : {}),
      idleTimeoutMs: config.DATABASE_IDLE_TIMEOUT_MS,
      connectionTimeoutMs: config.DATABASE_CONNECTION_TIMEOUT_MS,
    });
    if (config.DB_AUTO_MIGRATE && config.NODE_ENV !== 'production') {
      const result = await migrateToLatest(handle.db, { log: (m) => logger.log(m) });
      logger.log(
        `migrations: ${result.applied.length} applied, ${result.alreadyApplied} already applied`,
      );
    }
    handles.set(handle.db, handle.close);
    return handle;
  }
  logger.warn(
    config.PGLITE_DATA_DIR
      ? `using PGlite at ${config.PGLITE_DATA_DIR} (development only)`
      : 'using in-memory PGlite (development only; data is lost on exit)',
  );
  const handle = await createPgliteDatabase({ dataDir: config.PGLITE_DATA_DIR });
  if (config.DB_AUTO_MIGRATE) {
    await migrateToLatest(handle.db, { log: (m) => logger.log(m) });
  }
  handles.set(handle.db, handle.close);
  return handle;
}

export async function closeDatabase(db: Db): Promise<void> {
  const close = handles.get(db);
  if (close) {
    handles.delete(db);
    await close();
  }
}

/**
 * Under the demo clock (`SPORTSPARK_DEMO_TIME_SHIFT_MS`, development only) the database's creation
 * stamps follow the injected clock, as every other instant does (`ClockStampPlugin`, management
 * walkthrough issue 5). Without a shift the database is returned as it is.
 */
export async function withDemoClock(db: Db, config: AppConfig, clock: Clock): Promise<Db> {
  const shift = config.SPORTSPARK_DEMO_TIME_SHIFT_MS;
  if (shift === undefined || shift === 0) return db;
  const stamped = db.withPlugin(new ClockStampPlugin(await clockStampedTables(db), clock));
  const close = handles.get(db);
  if (close) handles.set(stamped, close);
  return stamped;
}

export const databaseProvider: FactoryProvider<Db> = {
  provide: DATABASE,
  inject: [APP_CONFIG, CLOCK],
  useFactory: async (config: AppConfig, clock: Clock) =>
    withDemoClock((await openDatabase(config)).db, config, clock),
};

/**
 * Closes the database the kernel opened when the application shuts down (R3-OPERATIONS-10):
 * `app.close()` in `worker.ts` and in the API's shutdown hooks ends the pool after every module's
 * own shutdown hooks ran, instead of leaving it to the process exit. A database handed in by the
 * caller (tests) is not the kernel's to close and is left open.
 */
@Injectable()
export class DatabaseLifecycle implements OnApplicationShutdown {
  constructor(@Inject(DATABASE) private readonly db: Db) {}

  async onApplicationShutdown(): Promise<void> {
    await closeDatabase(this.db);
  }
}
