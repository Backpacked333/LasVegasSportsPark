import { defineEvent, newId, z, type DomainEvent } from '@sportspark/contracts';
import { json } from '@sportspark/db';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { staffPrincipal } from '../../testing/principals';
import { createTestApp, type TestApp } from '../../testing/test-app';
import { currentTransaction } from '../database/transaction-context';
import { UnitOfWork } from '../database/unit-of-work';
import { OperationalExceptions } from '../exceptions/operational-exceptions.service';
import { EventHandlerRegistry } from '../outbox/event-handler.registry';
import { Outbox } from '../outbox/outbox';
import { OutboxDispatcher, retryDelayMs } from '../outbox/outbox-dispatcher';

const Pinged = defineEvent('test.pinged', z.object({ n: z.number() }));

describe('transactional outbox and durable dispatch (§4.12, SPK-AT-023)', () => {
  let t: TestApp;
  let uow: UnitOfWork;
  let outbox: Outbox;
  let registry: EventHandlerRegistry;
  let dispatcher: OutboxDispatcher;
  const received: Array<{ handler: string; event: DomainEvent }> = [];
  let failuresLeft = 0;

  beforeAll(async () => {
    t = await createTestApp();
    uow = t.app.get(UnitOfWork);
    outbox = t.app.get(Outbox);
    registry = t.app.get(EventHandlerRegistry);
    dispatcher = t.app.get(OutboxDispatcher);
    registry.on(Pinged.type, 'recorder', async (event, ctx) => {
      // handler effects commit together with the consumption record
      await ctx.trx
        .insertInto('audit_records')
        .values({
          id: event.id,
          organization_id: event.organizationId,
          actor: JSON.stringify({ kind: 'system', actorLabel: 'recorder' }),
          action: 'test.recorded',
          target_type: 'ping',
          target_id: event.aggregateId,
          before_revision: null,
          after_revision: null,
          reason: null,
          correlation_id: event.correlationId,
          operation_id: null,
        })
        .execute();
      received.push({ handler: 'recorder', event });
    });
    registry.on(Pinged.type, 'flaky', async (event) => {
      received.push({ handler: 'flaky', event });
      if (failuresLeft > 0) {
        failuresLeft -= 1;
        throw new Error('transient failure');
      }
    });
  });
  afterAll(async () => {
    await t?.close();
  });

  it('validates payloads against the event definition and rolls back with the transaction', async () => {
    await expect(
      uow.run((ctx) =>
        outbox.enqueue(ctx.trx, Pinged, {
          organizationId: t.organizationId,
          aggregateType: 'ping',
          aggregateId: 'bad',
          payload: { n: 'x' } as never,
        }),
      ),
    ).rejects.toThrow();
    await expect(
      uow.run(async (ctx) => {
        await outbox.enqueue(ctx.trx, Pinged, {
          organizationId: t.organizationId,
          aggregateType: 'ping',
          aggregateId: 'rolled-back',
          payload: { n: 0 },
        });
        throw new Error('business failure after enqueue');
      }),
    ).rejects.toThrow(/business failure/);
    const rows = await t.db
      .selectFrom('outbox_events')
      .select('id')
      .where('aggregate_id', '=', 'rolled-back')
      .execute();
    expect(rows).toEqual([]);
  });

  it('§4.12: events of one batch are handled in the order they happened, whatever order they are stored in', async () => {
    const at = t.clock.now().getTime();
    // Twelve changes, each a moment after the last, written to the table in a shuffled order.
    const ids = Array.from({ length: 12 }, (_, i) => newId(at + i));
    for (const i of [7, 2, 11, 0, 5, 9, 1, 10, 3, 8, 6, 4]) {
      await t.db
        .insertInto('outbox_events')
        .values({
          id: ids[i]!,
          organization_id: t.organizationId,
          event_type: Pinged.type,
          aggregate_type: 'ping',
          aggregate_id: `ordered-${i}`,
          payload: json({ n: i }),
          occurred_at: t.clock.now(),
          available_at: t.clock.now(),
          max_attempts: 5,
        })
        .execute();
    }
    expect(await dispatcher.runOnce()).toMatchObject({ claimed: 12, dispatched: 12 });
    expect(
      received
        .filter((r) => r.handler === 'recorder' && ids.includes(r.event.id))
        .map((r) => r.event.aggregateId),
    ).toEqual(ids.map((_, i) => `ordered-${i}`));
  });

  it('dispatches each event to every handler exactly once, even when redelivered', async () => {
    const event = await uow.run((ctx) =>
      outbox.enqueue(ctx.trx, Pinged, {
        organizationId: t.organizationId,
        aggregateType: 'ping',
        aggregateId: 'p1',
        payload: { n: 1 },
        correlationId: 'corr-p1',
      }),
    );
    const summary = await dispatcher.runOnce();
    expect(summary).toMatchObject({ claimed: 1, dispatched: 1 });
    expect(
      received
        .filter((r) => r.event.id === event.id)
        .map((r) => r.handler)
        .sort(),
    ).toEqual(['flaky', 'recorder']);
    const audit = await t.db
      .selectFrom('audit_records')
      .select('id')
      .where('id', '=', event.id)
      .execute();
    expect(audit).toHaveLength(1);

    // Simulate a lost acknowledgement: the event is marked pending again (redelivery).
    await t.db
      .updateTable('outbox_events')
      .set({ status: 'pending', locked_until: null })
      .where('id', '=', event.id)
      .execute();
    const again = await dispatcher.runOnce();
    expect(again).toMatchObject({ claimed: 1, dispatched: 1 });
    expect(received.filter((r) => r.event.id === event.id)).toHaveLength(2);
    // Handlers that already consumed the event are not run again, and (stage-7 review of
    // R3-OPERATIONS-01) the redelivery records no further job attempts for them.
    const attempts = await t.db
      .selectFrom('job_attempts')
      .select(['handler', 'outcome'])
      .where('source_id', '=', event.id)
      .orderBy('handler')
      .execute();
    expect(attempts).toEqual([
      { handler: 'flaky', outcome: 'succeeded' },
      { handler: 'recorder', outcome: 'succeeded' },
    ]);
  });

  it('§4.12: a handler racing another worker for the same event is skipped through its consumption record', async () => {
    const event = await uow.run((ctx) =>
      outbox.enqueue(ctx.trx, Pinged, {
        organizationId: t.organizationId,
        aggregateType: 'ping',
        aggregateId: 'race',
        payload: { n: 7 },
      }),
    );
    // Another worker consumed `recorder` after this run read the consumptions.
    const spy = vi
      .spyOn(dispatcher as unknown as { consumedBy: () => Promise<Set<string>> }, 'consumedBy')
      .mockImplementationOnce(async () => {
        await t.db
          .insertInto('event_consumptions')
          .values({ handler: 'recorder', event_id: event.id })
          .execute();
        return new Set();
      });
    expect(await dispatcher.runOnce()).toMatchObject({ dispatched: 1 });
    spy.mockRestore();
    const attempts = await t.db
      .selectFrom('job_attempts')
      .select(['handler', 'outcome'])
      .where('source_id', '=', event.id)
      .orderBy('handler')
      .execute();
    expect(attempts).toEqual([
      { handler: 'flaky', outcome: 'succeeded' },
      { handler: 'recorder', outcome: 'skipped' },
    ]);
    expect(received.filter((r) => r.event.id === event.id).map((r) => r.handler)).toEqual([
      'flaky',
    ]);
  });

  it('§4.12: events of one instant are handled in the order they were recorded', async () => {
    const Counted = defineEvent('test.counted', z.object({ n: z.number() }));
    const order: number[] = [];
    registry.on(Counted.type, 'counter', async (event) => {
      order.push((event.payload as { n: number }).n);
    });
    // The clock stands still, and the rows are stored from the last to the first.
    const recorded = Date.UTC(2026, 0, 1);
    for (let n = 40; n > 0; n -= 1) {
      const { id } = await uow.run((ctx) =>
        outbox.enqueue(ctx.trx, Counted, {
          organizationId: t.organizationId,
          aggregateType: 'count',
          aggregateId: String(n),
          payload: { n },
        }),
      );
      await t.db
        .updateTable('outbox_events')
        .set({ id: newId(recorded + n) })
        .where('id', '=', id)
        .execute();
    }
    await dispatcher.runOnce(100);
    expect(order).toEqual(Array.from({ length: 40 }, (_, i) => i + 1));
  });

  it('§4.12: facts recorded within one millisecond are handled in the order they were recorded', async () => {
    const Quick = defineEvent('test.quick', z.object({ n: z.number() }));
    const order: number[] = [];
    registry.on(Quick.type, 'quick', async (event) => {
      order.push((event.payload as { n: number }).n);
    });
    const instant = vi.spyOn(Date, 'now').mockReturnValue(Date.now());
    await uow.run(async (ctx) => {
      for (let n = 1; n <= 40; n += 1) {
        await outbox.enqueue(ctx.trx, Quick, {
          organizationId: t.organizationId,
          aggregateType: 'count',
          aggregateId: String(n),
          payload: { n },
        });
      }
    });
    instant.mockRestore();
    await dispatcher.runOnce(100);
    expect(order).toEqual(Array.from({ length: 40 }, (_, i) => i + 1));
  });

  it('retries a failing handler with backoff without re-running handlers that succeeded', async () => {
    failuresLeft = 1;
    const event = await uow.run((ctx) =>
      outbox.enqueue(ctx.trx, Pinged, {
        organizationId: t.organizationId,
        aggregateType: 'ping',
        aggregateId: 'p2',
        payload: { n: 2 },
      }),
    );
    const first = await dispatcher.runOnce();
    expect(first).toMatchObject({ claimed: 1, retried: 1 });
    const row = await t.db
      .selectFrom('outbox_events')
      .selectAll()
      .where('id', '=', event.id)
      .executeTakeFirstOrThrow();
    expect(row.status).toBe('pending');
    expect(row.attempts).toBe(1);
    expect(row.last_error).toMatch(/flaky: Error: transient failure/);
    expect(new Date(row.available_at).getTime()).toBe(t.clock.now().getTime() + retryDelayMs(1));

    const tooEarly = await dispatcher.runOnce();
    expect(tooEarly.claimed).toBe(0);

    t.clock.advance(retryDelayMs(1) + 1);
    const second = await dispatcher.runOnce();
    expect(second).toMatchObject({ claimed: 1, dispatched: 1 });
    const recorderRuns = received.filter(
      (r) => r.event.id === event.id && r.handler === 'recorder',
    );
    const flakyRuns = received.filter((r) => r.event.id === event.id && r.handler === 'flaky');
    expect(recorderRuns).toHaveLength(1);
    expect(flakyRuns).toHaveLength(2);
  });

  it('dead-letters after max attempts and raises an owned operational exception', async () => {
    failuresLeft = 99;
    const event = await uow.run((ctx) =>
      outbox.enqueue(ctx.trx, Pinged, {
        organizationId: t.organizationId,
        aggregateType: 'ping',
        aggregateId: 'p3',
        payload: { n: 3 },
        maxAttempts: 2,
      }),
    );
    expect(await dispatcher.runOnce()).toMatchObject({ retried: 1 });
    t.clock.advance(retryDelayMs(1) + 1);
    expect(await dispatcher.runOnce()).toMatchObject({ dead: 1 });
    const row = await t.db
      .selectFrom('outbox_events')
      .selectAll()
      .where('id', '=', event.id)
      .executeTakeFirstOrThrow();
    expect(row).toMatchObject({ status: 'dead', failure_owner: 'system_administrator' });
    const exception = await t.db
      .selectFrom('operational_exceptions')
      .selectAll()
      .where('dedupe_key', '=', `outbox:${event.id}`)
      .executeTakeFirstOrThrow();
    expect(exception).toMatchObject({
      category: 'reliability.outbox_dead_letter',
      severity: 'high',
      owner_queue: 'system_administrator',
      status: 'open',
    });
    failuresLeft = 0;
  });

  describe('failure owner (§4.12, SPK-UX-006)', () => {
    const Owned = defineEvent('test.owned_followup_requested', z.object({ n: z.number() }));
    let ownedFailing = false;
    let producerFailing = false;
    beforeAll(() => {
      registry.on(Owned.type, 'owned_ok', async () => undefined, {
        failureOwner: 'front_desk',
      });
      registry.on(
        Owned.type,
        'owned_failing',
        async () => {
          if (ownedFailing) throw new Error('owned handler failed');
        },
        { failureOwner: 'program_manager' },
      );
      registry.on(Owned.type, 'unowned_failing', async () => {
        if (producerFailing) throw new Error('unowned handler failed');
      });
    });
    const deadLetter = async (failureOwner?: string) => {
      const event = await uow.run((ctx) =>
        outbox.enqueue(ctx.trx, Owned, {
          organizationId: t.organizationId,
          aggregateType: 'owned',
          aggregateId: 'o1',
          payload: { n: 1 },
          maxAttempts: 1,
          ...(failureOwner ? { failureOwner } : {}),
        }),
      );
      const pending = await t.db
        .selectFrom('outbox_events')
        .select('failure_owner')
        .where('id', '=', event.id)
        .executeTakeFirstOrThrow();
      expect(pending.failure_owner).toBe(failureOwner ?? null);
      expect(await dispatcher.runOnce()).toMatchObject({ dead: 1 });
      const row = await t.db
        .selectFrom('outbox_events')
        .select(['status', 'failure_owner'])
        .where('id', '=', event.id)
        .executeTakeFirstOrThrow();
      const exception = await t.db
        .selectFrom('operational_exceptions')
        .select(['owner_queue', 'details'])
        .where('dedupe_key', '=', `outbox:${event.id}`)
        .executeTakeFirstOrThrow();
      return { row, exception };
    };

    it('dead-letters to the failing handler failure owner (§4.12, SPK-UX-006)', async () => {
      ownedFailing = true;
      producerFailing = false;
      const { row, exception } = await deadLetter('finance_operator');
      expect(row).toEqual({ status: 'dead', failure_owner: 'program_manager' });
      expect(exception.owner_queue).toBe('program_manager');
      expect(exception.details).toMatchObject({
        failingHandlers: [{ handler: 'owned_failing', failureOwner: 'program_manager' }],
      });
      ownedFailing = false;
    });

    it('uses the producer failure owner when the failing handler declares none', async () => {
      ownedFailing = false;
      producerFailing = true;
      const { row, exception } = await deadLetter('finance_operator');
      expect(row).toEqual({ status: 'dead', failure_owner: 'finance_operator' });
      expect(exception.owner_queue).toBe('finance_operator');
      producerFailing = false;
    });

    it('falls back to system_administrator when nobody declares an owner', async () => {
      producerFailing = true;
      const { row, exception } = await deadLetter();
      expect(row).toEqual({ status: 'dead', failure_owner: 'system_administrator' });
      expect(exception.owner_queue).toBe('system_administrator');
      producerFailing = false;
    });
  });

  it('reclaims events whose worker died (expired lease)', async () => {
    const event = await uow.run((ctx) =>
      outbox.enqueue(ctx.trx, Pinged, {
        organizationId: t.organizationId,
        aggregateType: 'ping',
        aggregateId: 'p4',
        payload: { n: 4 },
      }),
    );
    // another worker claimed it and crashed
    await t.db
      .updateTable('outbox_events')
      .set({ locked_by: 'dead-worker', locked_until: new Date(t.clock.now().getTime() + 5000) })
      .where('id', '=', event.id)
      .execute();
    expect((await dispatcher.runOnce()).claimed).toBe(0);
    t.clock.advance(6000);
    expect(await dispatcher.runOnce()).toMatchObject({ claimed: 1, dispatched: 1 });
  });

  it('§4.12: handlers run in the transaction context, so ports and the reader see their own writes', async () => {
    const Probe = defineEvent('test.context_probe', z.object({ slug: z.string() }));
    const seen: Array<Record<string, boolean>> = [];
    let continuation: Promise<{ current: boolean; reader: boolean; readOk: boolean }> | null = null;
    let resume!: () => void;
    const resumed = new Promise<void>((resolve) => {
      resume = resolve;
    });
    registry.on(Probe.type, 'context_probe', async (event, ctx) => {
      const { slug } = event.payload as { slug: string };
      await ctx.trx
        .insertInto('organizations')
        .values({ id: event.id, slug, name: 'probe' })
        .execute();
      const own = await uow
        .reader()
        .selectFrom('organizations')
        .select('id')
        .where('slug', '=', slug)
        .executeTakeFirst();
      seen.push({
        current: currentTransaction() === ctx.trx,
        reader: uow.reader() === ctx.trx,
        ownWrite: own !== undefined,
      });
      // Work that outlives the handler (a worker nudge) must not use its finished transaction.
      continuation = resumed.then(async () => {
        const reader = uow.reader();
        const row = await reader
          .selectFrom('organizations')
          .select('id')
          .where('slug', '=', slug)
          .executeTakeFirst();
        return {
          current: currentTransaction() !== undefined,
          reader: reader === t.db,
          readOk: !!row,
        };
      });
    });
    await uow.run((ctx) =>
      outbox.enqueue(ctx.trx, Probe, {
        organizationId: t.organizationId,
        aggregateType: 'probe',
        aggregateId: 'ctx',
        payload: { slug: 'outbox-ctx-probe' },
      }),
    );
    expect(await dispatcher.runOnce()).toMatchObject({ claimed: 1, dispatched: 1 });
    expect(seen).toEqual([{ current: true, reader: true, ownWrite: true }]);
    resume();
    expect(await continuation).toEqual({ current: false, reader: true, readOk: true });
  });

  it('§4.12: after-commit hooks run only after the handler committed, never on a failed attempt or a replay', async () => {
    const Hooked = defineEvent('test.hooked', z.object({ n: z.number() }));
    const hooks: string[] = [];
    let failNext = true;
    registry.on(Hooked.type, 'hooked', async (_event, ctx) => {
      ctx.afterCommit(() => {
        hooks.push(`attempt-${ctx.attempt}`);
      });
      if (failNext) {
        failNext = false;
        throw new Error('transient');
      }
    });
    const event = await uow.run((ctx) =>
      outbox.enqueue(ctx.trx, Hooked, {
        organizationId: t.organizationId,
        aggregateType: 'hooked',
        aggregateId: 'h1',
        payload: { n: 1 },
      }),
    );
    expect(await dispatcher.runOnce()).toMatchObject({ retried: 1 });
    expect(hooks).toEqual([]);
    t.clock.advance(retryDelayMs(1) + 1);
    expect(await dispatcher.runOnce()).toMatchObject({ dispatched: 1 });
    expect(hooks).toEqual(['attempt-2']);
    await t.db
      .updateTable('outbox_events')
      .set({ status: 'pending', locked_until: null })
      .where('id', '=', event.id)
      .execute();
    expect(await dispatcher.runOnce()).toMatchObject({ dispatched: 1 });
    expect(hooks).toEqual(['attempt-2']);
  });

  it('events without handlers are dispatched (facts are recorded even before consumers exist)', async () => {
    await uow.run((ctx) =>
      outbox.enqueue(ctx.trx, 'test.unhandled', {
        organizationId: t.organizationId,
        aggregateType: 'x',
        aggregateId: 'y',
        payload: {},
      }),
    );
    expect(await dispatcher.runOnce()).toMatchObject({ claimed: 1, dispatched: 1 });
  });

  describe('R3-OPERATIONS-01 / §4.7 invariant 12 / §5.8: an event waits for the handlers its producing build expected', () => {
    const rowOf = (id: string) =>
      t.db.selectFrom('outbox_events').selectAll().where('id', '=', id).executeTakeFirstOrThrow();
    // Stands in for the newer build that produced the event: it registered `handlers`.
    const producedByNewerBuild = async (type: string, aggregateId: string, handlers: string[]) => {
      const event = await uow.run((ctx) =>
        outbox.enqueue(ctx.trx, type, {
          organizationId: t.organizationId,
          aggregateType: 'rollback',
          aggregateId,
          payload: {},
        }),
      );
      await t.db
        .updateTable('outbox_events')
        .set({ expected_handlers: handlers })
        .where('id', '=', event.id)
        .execute();
      return event;
    };

    it('R3-OPERATIONS-01: the outbox records the handlers this build registers for the event type', async () => {
      const event = await uow.run((ctx) =>
        outbox.enqueue(ctx.trx, Pinged, {
          organizationId: t.organizationId,
          aggregateType: 'ping',
          aggregateId: 'expected',
          payload: { n: 9 },
        }),
      );
      expect((await rowOf(event.id)).expected_handlers).toEqual(['flaky', 'recorder']);
      const fact = await uow.run((ctx) =>
        outbox.enqueue(ctx.trx, 'test.fact_only', {
          organizationId: t.organizationId,
          aggregateType: 'x',
          aggregateId: 'fact',
          payload: {},
        }),
      );
      expect((await rowOf(fact.id)).expected_handlers).toEqual([]);
      await dispatcher.runOnce();
    });

    it('R3-OPERATIONS-01: a build that knows no handler of a newer event type leaves it pending, uncounted, until a build that has the handler runs it', async () => {
      const ran: string[] = [];
      const event = await producedByNewerBuild('test.added_in_newer_build', 'f1', ['newer.notice']);
      expect(await dispatcher.runOnce()).toMatchObject({ claimed: 1, dispatched: 0, deferred: 1 });
      const waiting = await rowOf(event.id);
      expect(waiting).toMatchObject({ status: 'pending', attempts: 0, locked_by: null });
      expect(waiting.last_error).toContain('newer.notice');
      expect(new Date(waiting.available_at).getTime()).toBe(
        t.clock.now().getTime() + t.config.OUTBOX_MISSING_HANDLER_RETRY_SECONDS * 1000,
      );
      // Before the retry time nothing is claimed again (the outbox does not report it drained).
      expect(await dispatcher.runOnce()).toMatchObject({ claimed: 0 });
      t.clock.advance(t.config.OUTBOX_MISSING_HANDLER_RETRY_SECONDS * 1000);
      expect(await dispatcher.runOnce()).toMatchObject({ deferred: 1 });

      // The newer build's worker (rolled forward) registers the handler and runs it.
      registry.on('test.added_in_newer_build', 'newer.notice', async (e) => {
        ran.push(e.id);
      });
      t.clock.advance(t.config.OUTBOX_MISSING_HANDLER_RETRY_SECONDS * 1000);
      expect(await dispatcher.runOnce()).toMatchObject({ claimed: 1, dispatched: 1 });
      expect(ran).toEqual([event.id]);
      expect(await rowOf(event.id)).toMatchObject({
        status: 'dispatched',
        attempts: 1,
        last_error: null,
      });
    });

    it('R3-OPERATIONS-01: a build with only the older handlers runs them once and leaves the event for the newer handler', async () => {
      const ran: string[] = [];
      registry.on('test.handler_added', 'existing.handler', async (e) => {
        ran.push(`existing:${e.id}`);
      });
      const event = await producedByNewerBuild('test.handler_added', 'f2', [
        'added.handler',
        'existing.handler',
      ]);
      expect(await dispatcher.runOnce()).toMatchObject({ deferred: 1 });
      expect(ran).toEqual([`existing:${event.id}`]);
      expect((await rowOf(event.id)).status).toBe('pending');

      registry.on('test.handler_added', 'added.handler', async (e) => {
        ran.push(`added:${e.id}`);
      });
      t.clock.advance(t.config.OUTBOX_MISSING_HANDLER_RETRY_SECONDS * 1000);
      expect(await dispatcher.runOnce()).toMatchObject({ dispatched: 1 });
      // The handler that already ran is skipped through its consumption record.
      expect(ran).toEqual([`existing:${event.id}`, `added:${event.id}`]);
    });

    it('R3-OPERATIONS-01: a retired handler is not waited for, and a retired name cannot be registered again', async () => {
      const event = await producedByNewerBuild('test.handler_removed', 'f3', ['removed.handler']);
      registry.retire('test.handler_removed', 'removed.handler', 'replaced by a periodic job');
      expect(await dispatcher.runOnce()).toMatchObject({ dispatched: 1 });
      expect((await rowOf(event.id)).status).toBe('dispatched');
      expect(() =>
        registry.on('test.handler_removed', 'removed.handler', async () => undefined),
      ).toThrow(/retired/);
      expect(() => registry.retire(Pinged.type, 'recorder', 'x')).toThrow(/registered/);
    });

    const waitExceptionsOf = (id: string) =>
      t.db
        .selectFrom('operational_exceptions')
        .selectAll()
        .where('dedupe_key', '=', `outbox-wait:${id}`)
        .orderBy('opened_at')
        .execute();
    const escalateAfterMs = () => t.config.OUTBOX_MISSING_HANDLER_ESCALATE_AFTER_SECONDS * 1000;

    it('§5.11 / R3-OPERATIONS-01: an event that waits past OUTBOX_MISSING_HANDLER_ESCALATE_AFTER_SECONDS opens one owned exception naming the missing handlers, and the dispatch that settles it resolves it', async () => {
      const event = await producedByNewerBuild('test.wait_escalated', 'w1', ['renamed.handler']);
      const startedAt = t.clock.now();
      expect(await dispatcher.runOnce()).toMatchObject({ deferred: 1 });
      expect(new Date((await rowOf(event.id)).waiting_since!).getTime()).toBe(startedAt.getTime());
      expect(await waitExceptionsOf(event.id)).toEqual([]);

      // Waiting passes before the bound: still no exception, and waiting_since keeps its start.
      t.clock.advance(escalateAfterMs() - 1000);
      expect(await dispatcher.runOnce()).toMatchObject({ deferred: 1 });
      expect(await waitExceptionsOf(event.id)).toEqual([]);
      t.clock.advance(1000 + t.config.OUTBOX_MISSING_HANDLER_RETRY_SECONDS * 1000);
      expect(await dispatcher.runOnce()).toMatchObject({ deferred: 1 });
      const [opened, ...more] = await waitExceptionsOf(event.id);
      expect(more).toEqual([]);
      expect(opened).toMatchObject({
        category: 'reliability.outbox_waiting_for_handler',
        owner_queue: 'system_administrator',
        status: 'open',
        severity: 'high',
        affected_type: 'rollback',
        affected_id: 'w1',
        organization_id: t.organizationId,
      });
      expect(opened!.details).toMatchObject({
        eventId: event.id,
        eventType: 'test.wait_escalated',
        missingHandlers: ['renamed.handler'],
        waitingSince: startedAt.toISOString(),
      });
      const waiting = await rowOf(event.id);
      expect(waiting).toMatchObject({ status: 'pending', attempts: 0 });
      expect(new Date(waiting.waiting_since!).getTime()).toBe(startedAt.getTime());

      // Later passes keep the one exception (deduplicated), and it cannot be resolved by hand.
      t.clock.advance(t.config.OUTBOX_MISSING_HANDLER_RETRY_SECONDS * 1000);
      expect(await dispatcher.runOnce()).toMatchObject({ deferred: 1 });
      expect(await waitExceptionsOf(event.id)).toHaveLength(1);
      const exceptions = t.app.get(OperationalExceptions);
      await expect(
        uow.run(({ trx }) =>
          exceptions.transition(
            trx,
            staffPrincipal(t.organizationId, ['general_manager']),
            opened!.id,
            'resolved',
            { reason: 'looked at it' },
          ),
        ),
      ).rejects.toMatchObject({
        code: 'INVALID_TRANSITION',
        details: { code: 'handler_wait_unsettled', eventId: event.id, eventStatus: 'pending' },
      });

      // A build that declares the handler retired (or registers it) settles the event; the
      // dispatch resolves the exception in the same transaction.
      registry.retire('test.wait_escalated', 'renamed.handler', 'renamed to handler.v2');
      t.clock.advance(t.config.OUTBOX_MISSING_HANDLER_RETRY_SECONDS * 1000);
      expect(await dispatcher.runOnce()).toMatchObject({ dispatched: 1 });
      expect(await rowOf(event.id)).toMatchObject({ status: 'dispatched', waiting_since: null });
      expect(await waitExceptionsOf(event.id)).toEqual([
        expect.objectContaining({ id: opened!.id, status: 'resolved' }),
      ]);
      const audit = await t.db
        .selectFrom('audit_records')
        .select(['action', 'reason'])
        .where('target_type', '=', 'operational_exception')
        .where('target_id', '=', opened!.id)
        .execute();
      expect(audit).toEqual([expect.objectContaining({ action: 'exceptions.resolved' })]);
    });

    it('§5.11: a wait exception closed by hand is not raised again during the same wait', async () => {
      const event = await producedByNewerBuild('test.wait_closed', 'w2', ['gone.handler']);
      expect(await dispatcher.runOnce()).toMatchObject({ deferred: 1 });
      t.clock.advance(escalateAfterMs());
      expect(await dispatcher.runOnce()).toMatchObject({ deferred: 1 });
      const [opened] = await waitExceptionsOf(event.id);
      const exceptions = t.app.get(OperationalExceptions);
      await uow.run(({ trx }) =>
        exceptions.transition(
          trx,
          staffPrincipal(t.organizationId, ['system_administrator']),
          opened!.id,
          'closed',
          { reason: 'Known: the next release declares gone.handler retired' },
        ),
      );
      t.clock.advance(t.config.OUTBOX_MISSING_HANDLER_RETRY_SECONDS * 1000);
      expect(await dispatcher.runOnce()).toMatchObject({ deferred: 1 });
      expect((await waitExceptionsOf(event.id)).map((e) => e.status)).toEqual(['closed']);
      // The retire declaration lands: the event settles; the closed exception stays closed.
      registry.retire('test.wait_closed', 'gone.handler', 'removed with the old notice flow');
      t.clock.advance(t.config.OUTBOX_MISSING_HANDLER_RETRY_SECONDS * 1000);
      expect(await dispatcher.runOnce()).toMatchObject({ dispatched: 1 });
      expect((await rowOf(event.id)).status).toBe('dispatched');
      expect((await waitExceptionsOf(event.id)).map((e) => e.status)).toEqual(['closed']);
    });

    it('§5.11 / R3-OPERATIONS-01: the handlers that already ran are not run or recorded again while the event waits', async () => {
      const ran: string[] = [];
      registry.on('test.wait_attempts', 'present.handler', async (e) => {
        ran.push(e.id);
      });
      const event = await producedByNewerBuild('test.wait_attempts', 'w3', [
        'missing.handler',
        'present.handler',
      ]);
      for (let pass = 0; pass < 4; pass += 1) {
        expect(await dispatcher.runOnce()).toMatchObject({ deferred: 1 });
        t.clock.advance(t.config.OUTBOX_MISSING_HANDLER_RETRY_SECONDS * 1000);
      }
      expect(ran).toEqual([event.id]);
      const attempts = await t.db
        .selectFrom('job_attempts')
        .select(['handler', 'attempt_number', 'outcome'])
        .where('source_id', '=', event.id)
        .execute();
      expect(attempts).toEqual([
        { handler: 'present.handler', attempt_number: 1, outcome: 'succeeded' },
      ]);
      registry.on('test.wait_attempts', 'missing.handler', async (e) => {
        ran.push(`missing:${e.id}`);
      });
      expect(await dispatcher.runOnce()).toMatchObject({ dispatched: 1 });
      expect(ran).toEqual([event.id, `missing:${event.id}`]);
    });

    it('R3-OPERATIONS-01: a row recorded before expectations existed (null) is settled by the handlers this build has', async () => {
      const event = await producedByNewerBuild('test.legacy_row', 'f4', []);
      await t.db
        .updateTable('outbox_events')
        .set({ expected_handlers: null })
        .where('id', '=', event.id)
        .execute();
      expect(await dispatcher.runOnce()).toMatchObject({ dispatched: 1 });
    });
  });

  describe('§4.12: status writes are fenced on the claim lease', () => {
    const Leased = defineEvent('test.leased', z.object({ n: z.number() }));
    const enqueueLeased = (n: number, maxAttempts = 10) =>
      uow.run((ctx) =>
        outbox.enqueue(ctx.trx, Leased, {
          organizationId: t.organizationId,
          aggregateType: 'leased',
          aggregateId: `l${n}`,
          payload: { n },
          maxAttempts,
        }),
      );
    // Stands in for worker B, which re-claimed the event after this run's lease lapsed.
    const takeOver = (id: string, set: { status?: 'pending' | 'dispatched'; attempts?: number }) =>
      t.db
        .updateTable('outbox_events')
        .set({
          locked_by: 'worker-b:claim',
          locked_until: new Date(t.clock.now().getTime() + 60_000),
          ...set,
        })
        .where('id', '=', id)
        .execute();
    beforeAll(() => {
      registry.on(Leased.type, 'leased', async () => undefined);
    });
    const rowOf = (id: string) =>
      t.db.selectFrom('outbox_events').selectAll().where('id', '=', id).executeTakeFirstOrThrow();

    it('a run whose lease lapsed cannot dead-letter an event another worker dispatched', async () => {
      const event = await enqueueLeased(1, 1);
      const spy = vi
        .spyOn(dispatcher as unknown as { runHandler: () => Promise<string | null> }, 'runHandler')
        .mockImplementationOnce(async () => {
          // the handler failed here while worker B handled the event and dispatched it
          await takeOver(event.id, { status: 'dispatched' });
          return 'transient failure';
        });
      expect(await dispatcher.runOnce()).toMatchObject({ claimed: 1, dead: 0, superseded: 1 });
      spy.mockRestore();
      expect(await rowOf(event.id)).toMatchObject({ status: 'dispatched', failure_owner: null });
      const exception = await t.db
        .selectFrom('operational_exceptions')
        .select('id')
        .where('dedupe_key', '=', `outbox:${event.id}`)
        .executeTakeFirst();
      expect(exception).toBeUndefined();
    });

    it('a run whose lease lapsed cannot overwrite the attempts and lease of the new owner', async () => {
      const event = await enqueueLeased(2);
      const spy = vi
        .spyOn(dispatcher as unknown as { runHandler: () => Promise<string | null> }, 'runHandler')
        .mockImplementationOnce(async () => {
          await takeOver(event.id, { attempts: 4 });
          return null;
        });
      expect(await dispatcher.runOnce()).toMatchObject({
        claimed: 1,
        dispatched: 0,
        superseded: 1,
      });
      spy.mockRestore();
      expect(await rowOf(event.id)).toMatchObject({
        status: 'pending',
        attempts: 4,
        locked_by: 'worker-b:claim',
      });
    });

    it('skips claimed events another worker took over before this run reached them', async () => {
      const first = await enqueueLeased(3);
      const second = await enqueueLeased(4);
      const calls: string[] = [];
      const spy = vi
        .spyOn(
          dispatcher as unknown as { runHandler: (e: DomainEvent) => Promise<string | null> },
          'runHandler',
        )
        .mockImplementation(async (e: DomainEvent) => {
          calls.push(e.id);
          // the batch is slow: while the first event runs, worker B re-claims the tail
          if (e.id === first.id) await takeOver(second.id, {});
          return null;
        });
      const summary = await dispatcher.runOnce();
      spy.mockRestore();
      expect(summary).toMatchObject({ claimed: 2, dispatched: 1, superseded: 1 });
      expect(calls).toEqual([first.id]);
      expect(await rowOf(second.id)).toMatchObject({
        status: 'pending',
        locked_by: 'worker-b:claim',
      });
    });
  });
});
