import { Controller, Get, Inject, Logger, Res } from '@nestjs/common';
import type { ReadyResponseValue } from '@sportspark/contracts';
import {
  loadMigrationFiles,
  migrationStatus,
  openToDataInterface,
  type BackupFailureKind,
  type Db,
  type MigrationFile,
  type MigrationStatus,
} from '@sportspark/db';
import type { Response } from 'express';
import { sql } from 'kysely';
import { Public } from '../auth/public.decorator';
import { AnyClientVersion } from '../http/client-compatibility.guard';
import type { Clock } from '../clock';
import { backupArrangement, type AppConfig } from '../config';
import { APP_CONFIG, CLOCK, DATABASE } from '../tokens';
import { ReadinessState } from './readiness-state';

interface QueueBacklog {
  due: number;
  dead: number;
  oldestDueSeconds: number | null;
}

type BackupActivity = NonNullable<ReadyResponseValue['backups']> & {
  lastCheckPassed: boolean | null;
  /** Attempts that failed since the last copy, and what stood in the way of the newest one. */
  failedInARow: number;
  failureKind: BackupFailureKind | null;
};

/** The backup service tries again every 15 minutes, so this is about an hour (§5.11). */
const BACKUP_FAILURES_TOLD = 4;

/** The words the watch tells a person (scripts/watch.mjs has the first step for each). */
const BACKUP_FAILURE_WORDS: Record<BackupFailureKind, string> = {
  disk_full: 'the disk of the server is full',
  folder: 'the backup folder cannot be written',
  storage_refused: 'the storage for the copies refuses them',
  storage_away: 'the storage for the copies does not answer',
  database: 'the database could not be read to its end',
  settings: 'a backup setting is missing or wrong',
  other: 'the log of the backup service says why',
};

/**
 * Liveness and readiness answer every client build (SPK-AT-027 step 2).
 *
 * `GET /v1/health` is liveness: the process answers. `GET /v1/ready` is readiness (§5.11, §5.8):
 *
 * - 503 `not_ready` while the database is unavailable, while a migration of this build is not
 *   applied or was changed after it was applied (a deploy ahead of its migrations), while the
 *   migration status cannot be read, or while the process drains for a stop.
 * - 200 `degraded` while it serves but an operator should look: a backlog in the outbox or inbox,
 *   a worker that has not finished a periodic job recently (or never did since this process
 *   started), a missing, failing or old backup, tables a database host's own data interface can open
 *   (§4.14), or migrations applied by a newer release. The last one is
 *   every release: migrations run before the new processes start, and every migration must keep
 *   working with the release before it (docs/deploy/production.md §2), so the running release must
 *   not leave rotation, and the previous image can be put back without touching the database.
 *
 * Ages are measured by the database clock.
 */
@AnyClientVersion()
@Controller()
export class HealthController {
  private readonly logger = new Logger('Readiness');
  private migrationFiles: Promise<MigrationFile[]> | null = null;
  private readonly startedAt: Date;

  constructor(
    @Inject(DATABASE) private readonly db: Db,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    private readonly readiness: ReadinessState,
    @Inject(CLOCK) private readonly clock: Clock,
  ) {
    this.startedAt = clock.now();
  }

  private async databaseStatus(): Promise<'ok' | 'unavailable'> {
    try {
      await sql`select 1`.execute(this.db);
      return 'ok';
    } catch {
      return 'unavailable';
    }
  }

  @Public()
  @Get('health')
  async health(): Promise<{ status: 'ok'; version: string; database: 'ok' | 'unavailable' }> {
    return {
      status: 'ok',
      version: this.config.APP_VERSION,
      database: await this.databaseStatus(),
    };
  }

  @Public()
  @Get('ready')
  async ready(@Res() res: Response): Promise<void> {
    const body = await this.readinessReport();
    res.status(body.status === 'not_ready' ? 503 : 200).json(body);
  }

  async readinessReport(): Promise<ReadyResponseValue> {
    const reasons: string[] = [];
    const database = await this.databaseStatus();
    let migrations: MigrationStatus | null = null;
    let outbox: QueueBacklog | null = null;
    let inbox: QueueBacklog | null = null;
    let worker: ReadyResponseValue['worker'] = null;
    let backups: BackupActivity | null = null;
    if (database === 'unavailable') {
      reasons.push('database unavailable');
    } else {
      try {
        this.migrationFiles ??= loadMigrationFiles();
        migrations = await migrationStatus(this.db, { files: await this.migrationFiles });
        if (migrations.pending.length > 0) {
          reasons.push(`migrations pending: ${migrations.pending.join(', ')}`);
        }
        if (migrations.mismatched.length > 0) {
          reasons.push(
            `migrations changed after they were applied: ${migrations.mismatched.join(', ')}`,
          );
        }
        if (migrations.missingOnDisk.length > 0) {
          reasons.push(
            `migrations applied but missing from this build: ${migrations.missingOnDisk.join(', ')}`,
          );
        }
      } catch (error) {
        this.migrationFiles = null;
        // Anyone may read this answer, so the database's own words go to the log only (§4.14).
        this.logger.error(`migration status unreadable: ${String(error)}`);
        reasons.push('migration status unreadable (see the log of the API)');
      }
      let exposed: string | null;
      [outbox, inbox, worker, backups, exposed] = await Promise.all([
        this.backlog('outbox'),
        this.backlog('inbox'),
        this.workerActivity(),
        this.backupActivity(),
        this.dataInterfaceReason(),
      ]);
      if (exposed) reasons.push(exposed);
    }
    if (this.readiness.draining) reasons.push('draining for shutdown');
    const notReady =
      database === 'unavailable' ||
      migrations === null ||
      migrations.pending.length > 0 ||
      migrations.mismatched.length > 0 ||
      this.readiness.draining;

    const lag = this.config.READY_QUEUE_LAG_SECONDS;
    const outboxAge = outbox?.oldestDueSeconds ?? 0;
    if (outboxAge > lag) reasons.push(`outbox backlog: oldest due event waited ${outboxAge}s`);
    const inboxAge = inbox?.oldestDueSeconds ?? 0;
    if (inboxAge > lag) reasons.push(`inbox backlog: oldest due event waited ${inboxAge}s`);
    // Dead letters are counted, never a reason: each is an owned operational exception (§4.12),
    // alerted on through the metrics, not by taking the API out.
    const workerLimit = this.config.READY_WORKER_STALE_SECONDS;
    const upSeconds = (this.clock.now().getTime() - this.startedAt.getTime()) / 1000;
    if (worker?.lastSucceededAt === null) {
      // The first periodic job may not have run on a fresh deployment; later, no worker runs.
      if (upSeconds > workerLimit) {
        reasons.push('no periodic job has ever succeeded: is the worker running?');
      }
    } else if ((worker?.secondsSinceSuccess ?? 0) > workerLimit) {
      reasons.push(`no periodic job succeeded for ${worker?.secondsSinceSuccess}s`);
    }
    if (backups) reasons.push(...this.backupReasons(backups));
    return {
      status: notReady ? 'not_ready' : reasons.length > 0 ? 'degraded' : 'ready',
      version: this.config.APP_VERSION,
      database,
      migrations: migrations
        ? {
            current: migrations.current,
            applied: migrations.applied,
            pending: migrations.pending.length,
            mismatched: migrations.mismatched.length,
            missingOnDisk: migrations.missingOnDisk.length,
          }
        : null,
      outbox,
      inbox,
      worker,
      backups: backups && {
        arrangement: backups.arrangement,
        lastSucceededAt: backups.lastSucceededAt,
        secondsSinceSuccess: backups.secondsSinceSuccess,
      },
      draining: this.readiness.draining,
      reasons,
    };
  }

  /** The names go to the log only: anyone may read this answer (§4.14). */
  private async dataInterfaceReason(): Promise<string | null> {
    try {
      const open = await openToDataInterface(this.db);
      if (open.length === 0) return null;
      this.logger.error(
        `open to the database host's data interface: ${open.map((o) => `${o.kind} ${o.name} (${o.role})`).join(', ')}`,
      );
      return "the database host's data interface has rights on this application's tables: run the migrate command and turn that interface off (names in the log of the API)";
    } catch (error) {
      this.logger.error(`database rights unreadable: ${String(error)}`);
      return 'database rights unreadable (see the log of the API)';
    }
  }

  private async backlog(queue: 'outbox' | 'inbox'): Promise<QueueBacklog | null> {
    try {
      const due =
        queue === 'outbox' ? sql`status = 'pending'` : sql`status in ('received', 'failed')`;
      const table = queue === 'outbox' ? sql`outbox_events` : sql`inbox_events`;
      const { rows } = await sql<{ due: string; dead: string; oldest: string | null }>`
        select
          count(*) filter (where ${due} and available_at <= now()) as due,
          count(*) filter (where status = 'dead') as dead,
          extract(epoch from now() - min(available_at) filter (where ${due} and available_at <= now()))::bigint as oldest
        from ${table}
      `.execute(this.db);
      const row = rows[0];
      return {
        due: Number(row?.due ?? 0),
        dead: Number(row?.dead ?? 0),
        oldestDueSeconds: seconds(row?.oldest),
      };
    } catch {
      return null;
    }
  }

  /** The scheduled backup's own records (migration 0027), written by the backup service. */
  private async backupActivity(): Promise<BackupActivity | null> {
    const arrangement = backupArrangement(this.config);
    const none = {
      lastSucceededAt: null,
      secondsSinceSuccess: null,
      lastCheckPassed: null,
      failedInARow: 0,
      failureKind: null,
    };
    if (arrangement !== 'scheduled') return { arrangement, ...none };
    try {
      const { rows } = await sql<{
        last: Date | string | null;
        age: string | null;
        passed: boolean | null;
        failed: string | number;
        kind: BackupFailureKind | null;
      }>`
        select max(taken_at) as last,
               extract(epoch from now() - max(taken_at))::bigint as age,
               (select passed from database_backup_checks
                order by checked_at desc, id desc limit 1) as passed,
               -- When it was recorded, not when it was taken: a copy whose upload failed is sent
               -- again and then recorded with the time it was taken, before those failures.
               -- Rows written while the clock was ahead count for neither side until then.
               (select count(*) from database_backup_failures
                where created_at <= now() and created_at > coalesce(
                  max(database_backups.created_at) filter (where database_backups.created_at <= now()),
                  '-infinity')) as failed,
               (select kind from database_backup_failures where created_at <= now()
                order by created_at desc, id desc limit 1) as kind
        from database_backups
      `.execute(this.db);
      const row = rows[0];
      return {
        arrangement,
        lastSucceededAt: row?.last ? new Date(row.last).toISOString() : null,
        secondsSinceSuccess: seconds(row?.age),
        lastCheckPassed: row?.passed ?? null,
        failedInARow: Number(row?.failed ?? 0),
        failureKind: row?.kind ?? null,
      };
    } catch {
      return null;
    }
  }

  /** A missing backup must reach a person (§5.8, §5.11); a developer's database has none. */
  private backupReasons(backups: BackupActivity): string[] {
    if (backups.arrangement === 'managed') return [];
    if (backups.arrangement === 'none') {
      return this.config.NODE_ENV === 'production' ? ['no database backups are configured'] : [];
    }
    const reasons: string[] = [];
    if (backups.failedInARow >= BACKUP_FAILURES_TOLD) {
      reasons.push(
        `the database backup failed ${backups.failedInARow} times in a row: ${BACKUP_FAILURE_WORDS[backups.failureKind ?? 'other']}`,
      );
    }
    const age = backups.secondsSinceSuccess;
    if (age === null) reasons.push('no database backup has succeeded yet');
    else if (age > this.config.BACKUP_MAX_AGE_HOURS * 3600) {
      reasons.push(`the last database backup succeeded ${Math.floor(age / 3600)}h ago`);
    }
    if (backups.lastCheckPassed === false) {
      reasons.push('the last test restore of a database backup failed');
    }
    return reasons;
  }

  private async workerActivity(): Promise<ReadyResponseValue['worker']> {
    try {
      const { rows } = await sql<{ last: Date | string | null; age: string | null }>`
        select max(last_succeeded_at) as last,
               extract(epoch from now() - max(last_succeeded_at))::bigint as age
        from periodic_job_leases
      `.execute(this.db);
      const row = rows[0];
      const last = row?.last ? new Date(row.last) : null;
      return {
        lastSucceededAt: last ? last.toISOString() : null,
        secondsSinceSuccess: seconds(row?.age),
      };
    } catch {
      return null;
    }
  }
}

/** A non-negative whole number of seconds from a database interval epoch; null when absent. */
export function seconds(value: string | number | null | undefined): number | null {
  return value === null || value === undefined ? null : Math.max(0, Number(value));
}
