import { Inject, Injectable, Logger } from '@nestjs/common';
import { newId, OutboxEventMachine, type DomainEvent } from '@sportspark/contracts';
import type { Db } from '@sportspark/db';
import { sql } from 'kysely';
import type { Clock } from '../clock';
import type { AppConfig } from '../config';
import { runWithTransaction } from '../database/transaction-context';
import { OperationalExceptions } from '../exceptions/operational-exceptions.service';
import { APP_CONFIG, CLOCK, DATABASE } from '../tokens';
import {
  escalateHandlerWait,
  OUTBOX_DEAD_LETTER_CATEGORY,
  OUTBOX_WAITING_CATEGORY,
  resolveHandlerWait,
  resolveReplayedDeadLetter,
} from './dead-letters';
import {
  EventHandlerRegistry,
  runAfterCommitHooks,
  type RegisteredHandler,
} from './event-handler.registry';

export interface DispatchSummary {
  claimed: number;
  dispatched: number;
  retried: number;
  dead: number;
  /** Claimed events whose lease lapsed and another worker took over; this run recorded nothing. */
  superseded: number;
  /**
   * Events left pending because the build that recorded them expected a handler this build does
   * not register (R3-OPERATIONS-01): retried after OUTBOX_MISSING_HANDLER_RETRY_SECONDS, attempts
   * not counted.
   */
  deferred: number;
  /**
   * Claimed events handed back unprocessed because the worker is stopping (R3-OPERATIONS-10):
   * their lease is cleared, so another worker takes them at once instead of after the lease.
   */
  released: number;
}

export function retryDelayMs(attempt: number): number {
  return Math.min(1000 * 2 ** attempt, 10 * 60_000);
}

/**
 * Durable worker for outbox events (§4.12). Claims pending events with a lock lease
 * (FOR UPDATE SKIP LOCKED), runs each registered handler in its own transaction together with its
 * consumption record (exactly one business effect per handler per event), retries with backoff,
 * and dead-letters to an operational exception with a failure owner after max attempts.
 * Tolerates interruption: an expired lease makes the event claimable again (SPK-AT-023).
 *
 * Each claim carries its own lease token. A run renews an event's lease before handling it and
 * skips it when another worker has taken it over, and every status write is fenced on the token,
 * so a slow run whose lease lapsed can never overwrite the outcome (dispatched, attempts, dead
 * letter) recorded by the worker that owns the event now.
 *
 * An event is dispatched only once every handler it expected (`expected_handlers`, recorded by the
 * producing build, R3-OPERATIONS-01) has run here or is retired. When this build lacks one (an
 * older build during a software rollback, a worker not yet upgraded in a rolling deploy), it runs
 * the handlers it has, leaves the event pending without counting an attempt, names the missing
 * handlers in `last_error` and tries again after OUTBOX_MISSING_HANDLER_RETRY_SECONDS, so a build
 * that has them runs them (§4.7 invariant 12, §5.8); an event type no handler of this build knows
 * is no longer settled as if it were a fact without consumers. The wait is bounded for its owner
 * (§5.11, migration 0015): the row keeps `waiting_since`, and once it has waited
 * OUTBOX_MISSING_HANDLER_ESCALATE_AFTER_SECONDS an operational exception
 * (`reliability.outbox_waiting_for_handler`, system administration) names the missing handlers;
 * the dispatch that finally settles the event resolves it. Handlers that already consumed the event
 * are not run again on a later pass, so a waiting event records no further job attempts for them.
 *
 * Stopping (R3-OPERATIONS-10, recovery runbook §4 "stop workers cleanly"): `stop()` ends the poll
 * loop, lets the event in hand finish (its handler transaction and status write), hands the rest
 * of the claimed batch back (lease cleared) and claims nothing more; it resolves once that drain
 * is over, so `worker.ts` awaits it (bounded by WORKER_SHUTDOWN_TIMEOUT_MS) before it exits.
 */
@Injectable()
export class OutboxDispatcher {
  private readonly logger = new Logger(OutboxDispatcher.name);
  private timer: NodeJS.Timeout | null = null;
  private stopping = false;
  private inFlight: Promise<void> | null = null;

  constructor(
    @Inject(DATABASE) private readonly db: Db,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Inject(CLOCK) private readonly clock: Clock,
    private readonly registry: EventHandlerRegistry,
    private readonly exceptions: OperationalExceptions,
  ) {}

  start(): void {
    if (this.timer) return;
    this.stopping = false;
    this.timer = setInterval(() => this.tick(), this.config.OUTBOX_POLL_INTERVAL_MS);
    this.tick();
  }

  /**
   * Ends the poll loop and resolves once the batch in hand is drained (the event being handled
   * finishes, the rest is handed back); nothing is claimed after it is called.
   */
  async stop(): Promise<void> {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    this.stopping = true;
    await this.inFlight;
  }

  /** One poll: drain due events batch by batch, unless a drain is still running or stopping. */
  private tick(): void {
    if (this.inFlight || this.stopping) return;
    this.inFlight = this.drain().finally(() => {
      this.inFlight = null;
    });
  }

  private async drain(): Promise<void> {
    const shouldStop = () => this.stopping;
    try {
      let summary = await this.runBatch(this.config.OUTBOX_BATCH_SIZE, shouldStop);
      while (summary.claimed > 0 && !this.stopping) {
        summary = await this.runBatch(this.config.OUTBOX_BATCH_SIZE, shouldStop);
      }
    } catch (error) {
      this.logger.error(`dispatch loop failed: ${String(error)}`);
    }
  }

  /** Processes one batch; returns counts. Safe to call concurrently from several workers. */
  runOnce(batchSize: number = this.config.OUTBOX_BATCH_SIZE): Promise<DispatchSummary> {
    return this.runBatch(batchSize, () => false);
  }

  private async runBatch(batchSize: number, shouldStop: () => boolean): Promise<DispatchSummary> {
    const summary: DispatchSummary = {
      claimed: 0,
      dispatched: 0,
      retried: 0,
      dead: 0,
      superseded: 0,
      deferred: 0,
      released: 0,
    };
    if (shouldStop()) return summary;
    // A token per claim, so overlapping runs (also in one process) are told apart.
    const lease = `${this.config.WORKER_ID}:${newId()}`;
    const events = await this.claim(batchSize, lease);
    summary.claimed = events.length;
    for (const [index, row] of events.entries()) {
      if (shouldStop()) {
        summary.released = await this.release(
          events.slice(index).map((e) => e.id),
          lease,
        );
        break;
      }
      const outcome = (await this.renewLease(row.id, lease))
        ? await this.process(row, lease)
        : 'superseded';
      summary[outcome] += 1;
    }
    return summary;
  }

  /** Hands claimed, unprocessed events back (lease cleared) so another worker takes them now. */
  private async release(ids: string[], lease: string): Promise<number> {
    if (ids.length === 0) return 0;
    const released = await this.db
      .updateTable('outbox_events')
      .set({ locked_by: null, locked_until: null })
      .where('id', 'in', ids)
      .where('status', '=', 'pending')
      .where('locked_by', '=', lease)
      .executeTakeFirst();
    return Number(released.numUpdatedRows);
  }

  /** Extends this run's lease on one event; false when another worker owns the event now. */
  private async renewLease(id: string, lease: string): Promise<boolean> {
    const leaseUntil = new Date(
      this.clock.now().getTime() + this.config.OUTBOX_LOCK_LEASE_SECONDS * 1000,
    );
    const renewed = await this.db
      .updateTable('outbox_events')
      .set({ locked_until: leaseUntil })
      .where('id', '=', id)
      .where('status', '=', 'pending')
      .where('locked_by', '=', lease)
      .executeTakeFirst();
    return Number(renewed.numUpdatedRows) > 0;
  }

  private async claim(limit: number, lease: string) {
    const now = this.clock.now();
    const leaseUntil = new Date(now.getTime() + this.config.OUTBOX_LOCK_LEASE_SECONDS * 1000);
    return this.db.transaction().execute(async (trx) => {
      const result = await sql<ClaimedRow>`
        with claimed as (
          select id from outbox_events
          where status = 'pending'
            and available_at <= ${now}
            and (locked_until is null or locked_until < ${now})
          order by available_at, occurred_at, id
          limit ${limit}
          for update skip locked
        )
        update outbox_events o
        set locked_by = ${lease}, locked_until = ${leaseUntil}
        from claimed
        where o.id = claimed.id
        returning o.id, o.organization_id, o.event_type, o.aggregate_type, o.aggregate_id, o.payload,
                  o.occurred_at, o.correlation_id, o.causation_id, o.operation_id, o.attempts, o.max_attempts,
                  o.failure_owner, o.expected_handlers, o.replayed_at, o.waiting_since,
                  o.available_at
      `.execute(trx);
      // §4.12: an update answers its rows in any order. A game moved and then called off within
      // one batch is handled in that order, or people are not told what else was moved with it.
      const at = (value: Date | string) => new Date(value).getTime();
      return result.rows.sort(
        (a, b) =>
          at(a.available_at) - at(b.available_at) ||
          at(a.occurred_at) - at(b.occurred_at) ||
          (a.id < b.id ? -1 : 1),
      );
    });
  }

  private async process(
    row: ClaimedRow,
    lease: string,
  ): Promise<'dispatched' | 'retried' | 'dead' | 'superseded' | 'deferred'> {
    const event: DomainEvent = {
      id: row.id,
      type: row.event_type,
      organizationId: row.organization_id,
      aggregateType: row.aggregate_type,
      aggregateId: row.aggregate_id,
      occurredAt: new Date(row.occurred_at).toISOString(),
      payload: row.payload,
      correlationId: row.correlation_id,
      causationId: row.causation_id,
      operationId: row.operation_id,
    };
    const attempt = row.attempts + 1;
    const handlers = this.registry.handlersFor(event.type);
    const consumed = await this.consumedBy(event.id, handlers);
    const failures: string[] = [];
    const failing: RegisteredHandler[] = [];
    for (const handler of handlers) {
      // Already ran for this event (a redelivery, a pass while it waits for a missing handler):
      // nothing to do and nothing to record. The consumption insert in runHandler still guards a
      // handler that another worker runs at the same moment.
      if (consumed.has(handler.name)) continue;
      const error = await this.runHandler(event, handler, attempt);
      if (error) {
        failures.push(`${handler.name}: ${error}`);
        failing.push(handler);
      }
    }

    const now = this.clock.now();
    const missing = this.registry.missingFor(event.type, row.expected_handlers);
    if (failures.length === 0 && missing.length > 0) {
      // R3-OPERATIONS-01: the handlers this build has ran (their consumptions keep them from running
      // again); the event waits, uncounted, for a build that registers the missing ones.
      const waitingSince = row.waiting_since ? new Date(row.waiting_since) : now;
      const waiting = `waiting for handler(s) ${missing.join(', ')}: the build that recorded this event registers them and build ${this.config.APP_VERSION} (worker ${this.config.WORKER_ID}) does not`;
      // §5.11: past the bounded wait the owner is told (once per wait, deduplicated).
      const escalate =
        now.getTime() - waitingSince.getTime() >=
        this.config.OUTBOX_MISSING_HANDLER_ESCALATE_AFTER_SECONDS * 1000;
      const defer = async (executor: Db) => {
        const updated = await executor
          .updateTable('outbox_events')
          .set({
            last_error: waiting.slice(0, 4000),
            available_at: new Date(
              now.getTime() + this.config.OUTBOX_MISSING_HANDLER_RETRY_SECONDS * 1000,
            ),
            waiting_since: waitingSince,
            locked_by: null,
            locked_until: null,
          })
          .where('id', '=', row.id)
          .where('locked_by', '=', lease)
          .executeTakeFirst();
        return Number(updated.numUpdatedRows) > 0;
      };
      let outcome: 'superseded' | 'deferred' | 'escalated';
      if (!escalate) {
        outcome = (await defer(this.db)) ? 'deferred' : 'superseded';
      } else {
        outcome = await this.db.transaction().execute(async (trx) => {
          if (!(await defer(trx))) return 'superseded' as const;
          const raised = await escalateHandlerWait(trx, this.exceptions, {
            organizationId: row.organization_id,
            source: 'outbox',
            eventId: row.id,
            eventType: event.type,
            affectedType: row.aggregate_type,
            affectedId: row.aggregate_id,
            missingHandlers: missing,
            waitingSince,
            appVersion: this.config.APP_VERSION,
            workerId: this.config.WORKER_ID,
          });
          return raised ? ('escalated' as const) : ('deferred' as const);
        });
      }
      if (outcome === 'superseded') return 'superseded';
      if (outcome === 'escalated') {
        this.logger.error(
          `event ${row.id} (${event.type}) has waited since ${waitingSince.toISOString()} for handler(s) ${missing.join(', ')}, which build ${this.config.APP_VERSION} does not register; raised ${OUTBOX_WAITING_CATEGORY} for system administration`,
        );
      } else {
        this.logger.warn(`event ${row.id} (${event.type}) left pending: ${waiting}`);
      }
      return 'deferred';
    }
    if (failures.length === 0) {
      const settle = async (executor: Db) => {
        const updated = await executor
          .updateTable('outbox_events')
          .set({
            status: OutboxEventMachine.next('pending', 'dispatch'),
            dispatched_at: now,
            attempts: attempt,
            locked_by: null,
            locked_until: null,
            last_error: null,
            waiting_since: null,
          })
          .where('id', '=', row.id)
          .where('locked_by', '=', lease)
          .executeTakeFirst();
        return Number(updated.numUpdatedRows) > 0;
      };
      if (!row.replayed_at && !row.waiting_since) {
        return (await settle(this.db)) ? 'dispatched' : 'superseded';
      }
      // R3-OPERATIONS-03: a replayed dead letter's follow-up happened now; its exception is
      // resolved with the dispatch, never before. Likewise the exception of an event that waited
      // for a missing handler (migration 0015).
      const settled = await this.db.transaction().execute(async (trx) => {
        if (!(await settle(trx))) return false;
        const resolve = {
          organizationId: row.organization_id,
          source: 'outbox' as const,
          eventId: row.id,
          actorLabel: 'kernel.outbox_dispatcher',
        };
        if (row.replayed_at) await resolveReplayedDeadLetter(trx, this.exceptions, resolve);
        if (row.waiting_since) await resolveHandlerWait(trx, this.exceptions, resolve);
        return true;
      });
      return settled ? 'dispatched' : 'superseded';
    }
    const lastError = failures.join(' | ').slice(0, 4000);
    if (attempt >= row.max_attempts) {
      // §4.12, SPK-UX-006: the module whose handler failed owns the follow-up; then the
      // producer's owner; system administration only when neither declared one.
      const owner =
        failing.find((h) => h.failureOwner)?.failureOwner ??
        row.failure_owner ??
        'system_administrator';
      const deadLettered = await this.db.transaction().execute(async (trx) => {
        const updated = await trx
          .updateTable('outbox_events')
          .set({
            status: OutboxEventMachine.next('pending', 'dead_letter'),
            attempts: attempt,
            last_error: lastError,
            locked_by: null,
            locked_until: null,
            failure_owner: owner,
          })
          .where('id', '=', row.id)
          .where('locked_by', '=', lease)
          .executeTakeFirst();
        // A run whose lease lapsed (another worker owns the event now) records nothing.
        if (Number(updated.numUpdatedRows) === 0) return false;
        await this.exceptions.raise(trx, {
          organizationId: row.organization_id,
          category: OUTBOX_DEAD_LETTER_CATEGORY,
          severity: 'high',
          title: `Follow-up for ${event.type} could not be delivered after ${attempt} attempts`,
          affectedType: row.aggregate_type,
          affectedId: row.aggregate_id,
          ownerQueue: owner,
          dedupeKey: `outbox:${row.id}`,
          details: {
            eventId: row.id,
            eventType: event.type,
            failingHandlers: failing.map((h) => ({
              handler: h.name,
              failureOwner: h.failureOwner ?? null,
            })),
            lastError,
            correlationId: row.correlation_id,
          },
        });
        return true;
      });
      if (!deadLettered) return 'superseded';
      this.logger.error(`event ${row.id} (${event.type}) dead-lettered: ${lastError}`);
      return 'dead';
    }
    const updated = await this.db
      .updateTable('outbox_events')
      .set({
        attempts: attempt,
        last_error: lastError,
        available_at: new Date(now.getTime() + retryDelayMs(attempt)),
        locked_by: null,
        locked_until: null,
      })
      .where('id', '=', row.id)
      .where('locked_by', '=', lease)
      .executeTakeFirst();
    return Number(updated.numUpdatedRows) > 0 ? 'retried' : 'superseded';
  }

  /** The handlers of `handlers` that already consumed the event (event_consumptions). */
  private async consumedBy(eventId: string, handlers: RegisteredHandler[]): Promise<Set<string>> {
    if (handlers.length === 0) return new Set();
    const rows = await this.db
      .selectFrom('event_consumptions')
      .select('handler')
      .where('event_id', '=', eventId)
      .where(
        'handler',
        'in',
        handlers.map((h) => h.name),
      )
      .execute();
    return new Set(rows.map((r) => r.handler));
  }

  private async runHandler(
    event: DomainEvent,
    handler: RegisteredHandler,
    attempt: number,
  ): Promise<string | null> {
    const attemptId = newId();
    await this.db
      .insertInto('job_attempts')
      .values({
        id: attemptId,
        organization_id: event.organizationId,
        source: 'outbox',
        source_id: event.id,
        handler: handler.name,
        attempt_number: attempt,
        worker_id: this.config.WORKER_ID,
        started_at: this.clock.now(),
        finished_at: null,
        outcome: null,
        error: null,
        correlation_id: event.correlationId,
      })
      .execute();
    let outcome: 'succeeded' | 'failed' | 'skipped' = 'succeeded';
    let errorText: string | null = null;
    const hooks: Array<() => void | Promise<void>> = [];
    try {
      const ran = await this.db.transaction().execute(async (trx) => {
        const consumed = await trx
          .insertInto('event_consumptions')
          .values({ handler: handler.name, event_id: event.id })
          .onConflict((oc) => oc.columns(['handler', 'event_id']).doNothing())
          .returning('event_id')
          .executeTakeFirst();
        if (!consumed) return false;
        // The handler runs in the transaction context, so ports read through its transaction and
        // a command it calls joins it (UnitOfWork.run), deferring its hooks to this commit.
        const afterCommit = (hook: () => void | Promise<void>) => {
          hooks.push(hook);
        };
        await runWithTransaction(trx, () => handler.handler(event, { trx, attempt, afterCommit }), {
          afterCommit,
        });
        return true;
      });
      if (!ran) outcome = 'skipped';
      else
        await runAfterCommitHooks(hooks, (error) =>
          this.logger.warn(`after-commit hook of ${handler.name} failed: ${String(error)}`),
        );
    } catch (error) {
      outcome = 'failed';
      errorText = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
    }
    await this.db
      .updateTable('job_attempts')
      .set({ finished_at: this.clock.now(), outcome, error: errorText })
      .where('id', '=', attemptId)
      .execute();
    return errorText;
  }
}

interface ClaimedRow {
  id: string;
  organization_id: string;
  event_type: string;
  aggregate_type: string;
  aggregate_id: string;
  payload: unknown;
  occurred_at: Date | string;
  available_at: Date | string;
  correlation_id: string | null;
  causation_id: string | null;
  operation_id: string | null;
  attempts: number;
  max_attempts: number;
  failure_owner: string | null;
  expected_handlers: string[] | null;
  replayed_at: Date | string | null;
  waiting_since: Date | string | null;
}
