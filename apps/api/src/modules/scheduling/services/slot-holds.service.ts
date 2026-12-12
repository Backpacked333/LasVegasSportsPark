import { Inject, Injectable, type OnModuleInit } from '@nestjs/common';
import {
  errors,
  newId,
  type CreateSlotHoldInput,
  type ExtendSlotHoldInput,
  type ListSlotHoldsQuery,
  type Principal,
  type ReleaseSlotHoldInput,
  type SlotHold,
  type SlotHoldList,
} from '@sportspark/contracts';
import { json, tstzrange, type Db, type SlotHoldsTable } from '@sportspark/db';
import { sql, type Selectable } from 'kysely';
import {
  assertExpectedRevision,
  AuditWriter,
  AuthorizationService,
  CapabilityService,
  Outbox,
  PeriodicJobRegistry,
  snapshotActor,
  UnitOfWork,
  executorFor,
  type Clock,
  type PeriodicJobContext,
  type PeriodicJobResult,
  type Trx,
} from '../../../kernel';
import { CLOCK, DATABASE } from '../../../kernel/tokens';
import { SchedulingActions } from '../scheduling.actions';
import { SlotHoldEnded } from '../scheduling.events';
import type { SlotHoldPolicy } from '../scheduling.policy';
import { SlotHoldMachine } from '../scheduling.state-machines';
import { EventWriter } from './event-writer';
import { organizationOf } from './organization';

export const EXPIRE_SLOT_HOLDS_JOB = 'scheduling.expire_slot_holds';

type SlotHoldRow = Selectable<SlotHoldsTable> & { start: string; end: string };

/** What a booking names when it takes the slot of a hold (`consume`). */
export interface SlotHoldConsumer {
  type: string;
  id: string;
  /** The booking must be for the held space: one of these resources is the hold's. */
  resourceIds: readonly string[];
  /**
   * The time the consumer takes on the space (a booking's first occurrence, buffers excluded): it
   * must lie inside the hold's range, or the hold would end for a time it never protected.
   */
  start: Date;
  end: Date;
}

/**
 * Slot holds kept by the server (SPK-SCHED-011, proposed amendment PA-18; capability
 * `slot_holds`, DEC-120; staff screens S 2b "Hold" and S 5a).
 *
 * A hold is a staff member's short claim on one space and time range while a booking is taken.
 * - It occupies the same `reservation_units` rows as an event's reservation, so the exclusion
 *   constraint of migration 0300 refuses a hold that overlaps a booking, an event or another live
 *   hold, and refuses anybody else's booking while the hold is live (§4.7 invariant 4). Two staff
 *   holding the same slot at once: the database lets one commit.
 * - It ends by itself: `expires_at` is server-owned (the injected Clock plus the policy's length).
 *   A hold whose time has passed holds nothing: reads ignore it, the next writer on its units
 *   releases its rows before inserting (`EventWriter.reserve`), and the periodic job
 *   `scheduling.expire_slot_holds` records the expiry.
 * - "Keep holding" gives a new expiry from now, as often as the policy allows.
 * - A booking created from the hold consumes it in the booking's own unit of work (`consume`,
 *   called by enrollment): the hold's rows are released and the booking's events take the units
 *   in the same transaction, so nobody can take the slot in between and a failed booking leaves
 *   the hold as it was.
 * Lengths and limits are policy (`SchedulingPolicy.slotHold`, with per-facility overrides).
 */
@Injectable()
export class SlotHoldsService implements OnModuleInit {
  constructor(
    @Inject(DATABASE) private readonly db: Db,
    @Inject(CLOCK) private readonly clock: Clock,
    private readonly uow: UnitOfWork,
    private readonly authorization: AuthorizationService,
    private readonly capabilities: CapabilityService,
    private readonly audit: AuditWriter,
    private readonly outbox: Outbox,
    private readonly writer: EventWriter,
    private readonly jobs: PeriodicJobRegistry,
  ) {}

  onModuleInit(): void {
    this.jobs.register({
      name: EXPIRE_SLOT_HOLDS_JOB,
      intervalSeconds: 60,
      failureOwner: 'scheduler',
      run: (context) => this.expireDue(context),
    });
  }

  // -------------------------------------------------------------------------------------------
  // Commands
  // -------------------------------------------------------------------------------------------

  async place(
    principal: Principal,
    input: CreateSlotHoldInput,
    correlationId: string | null,
  ): Promise<SlotHold> {
    const organizationId = organizationOf(principal);
    return this.uow.run(async ({ trx }) => {
      const facility = await this.writer.loadFacility(trx, organizationId, input.facilityId);
      await this.authorization.require(principal, SchedulingActions.holdSlot, {
        type: 'slot_hold',
        organizationId,
        facilityId: facility.id,
      });
      // DEC-016, DEC-120: a new hold is a new commitment of the capability.
      await this.capabilities.require(organizationId, 'slot_holds', trx);
      const holderId = principal.personId;
      if (!holderId) {
        throw errors.validation('A slot hold is placed by a signed-in member of staff.', {
          code: 'HOLDER_REQUIRED',
        });
      }
      await this.writer.loadResources(trx, organizationId, facility.id, [input.resourceId]);
      const policy = this.writer.policyFor(facility).slotHold;
      const now = this.clock.now();
      const start = new Date(input.start);
      const end = new Date(input.end);
      if (end.getTime() <= now.getTime()) {
        throw errors.validation('The range to hold has already ended.', {
          code: 'HOLD_IN_THE_PAST',
          path: 'end',
        });
      }
      if (end.getTime() - start.getTime() > policy.maxRangeMinutes * 60_000) {
        throw errors.validation(
          `A hold covers at most ${policy.maxRangeMinutes} minutes of one space.`,
          { code: 'HOLD_RANGE_TOO_LONG', path: 'end', maxRangeMinutes: policy.maxRangeMinutes },
        );
      }
      // A hold blocks bookings, so one person's live holds are bounded. The per-holder advisory
      // lock serializes that person's placements, so two at once cannot both pass the count.
      const lockKey = `scheduling.slot_hold_holder:${organizationId}:${holderId}`;
      await sql`select pg_advisory_xact_lock(hashtextextended(${lockKey}, 0))`.execute(trx);
      const live = await trx
        .selectFrom('slot_holds')
        .select((eb) => eb.fn.countAll<string>().as('n'))
        .where('organization_id', '=', organizationId)
        .where('held_by_person_id', '=', holderId)
        .where('status', '=', 'active')
        .where('expires_at', '>', now)
        .executeTakeFirst();
      if (Number(live?.n ?? 0) >= policy.maxLivePerPerson) {
        throw errors.resourceConflict(
          `You already hold ${policy.maxLivePerPerson} slots. Release one, or finish its booking, first.`,
          { code: 'HOLD_LIMIT_REACHED', maxLivePerPerson: policy.maxLivePerPerson },
        );
      }
      const id = newId();
      const expiresAt = new Date(now.getTime() + policy.minutes * 60_000);
      await trx
        .insertInto('slot_holds')
        .values({
          id,
          organization_id: organizationId,
          facility_id: facility.id,
          resource_id: input.resourceId,
          held: tstzrange(start, end),
          purpose: input.purpose,
          held_by_person_id: holderId,
          held_by: json(snapshotActor(principal)),
          placed_at: now,
          expires_at: expiresAt,
          ended_at: null,
          end_reason: null,
          consumed_by_type: null,
          consumed_by_id: null,
          created_at: now,
          updated_at: now,
        })
        .execute();
      await this.writer.reserveForSlotHold(trx, facility, {
        id,
        organizationId,
        resourceId: input.resourceId,
        start,
        end,
        expiresAt,
      });
      await this.audit.record(trx, {
        organizationId,
        actor: principal,
        action: 'scheduling.slot_hold_placed',
        targetType: 'slot_hold',
        targetId: id,
        afterRevision: 1,
        reason: input.reason ?? null,
        correlationId,
        details: {
          facilityId: facility.id,
          resourceId: input.resourceId,
          start: start.toISOString(),
          end: end.toISOString(),
          expiresAt: expiresAt.toISOString(),
        },
      });
      return this.view(principal, await this.mustLoad(trx, organizationId, id), policy);
    });
  }

  /** "Keep holding": only the holder, only while the hold is live, as often as the policy allows. */
  async extend(
    principal: Principal,
    id: string,
    input: ExtendSlotHoldInput,
    correlationId: string | null,
  ): Promise<SlotHold> {
    const organizationId = organizationOf(principal);
    return this.uow.run(async ({ trx }) => {
      const hold = await this.load(trx, organizationId, id, true);
      if (!hold) throw errors.notFound('slot_hold', id);
      await this.authorization.require(principal, SchedulingActions.holdSlot, {
        type: 'slot_hold',
        id,
        organizationId,
        facilityId: hold.facility_id,
      });
      if (hold.held_by_person_id !== principal.personId) {
        throw errors.accessDenied('Only the person who placed a hold can keep it.', {
          code: 'NOT_THE_HOLDER',
        });
      }
      assertExpectedRevision(input.expectedRevision, hold.revision);
      const now = this.clock.now();
      const facility = await this.writer.loadFacility(trx, organizationId, hold.facility_id);
      const policy = this.writer.policyFor(facility).slotHold;
      // A hold whose time has passed has released its slot: it cannot be kept. Nothing is written
      // here (a refusal rolls its unit back, so an expiry written first would be undone): reads
      // already show the hold as expired, the next writer on its units releases its rows and the
      // job records the expiry, exactly as when a booking is made from a lapsed hold (`consume`).
      // A hold whose expiry is already recorded gets the same answer, so the caller reads one
      // refusal whether or not the job has run.
      const lapsed =
        hold.status === 'active' && new Date(hold.expires_at).getTime() <= now.getTime();
      if (lapsed || hold.status === 'expired') {
        throw errors.resourceConflict('This hold has expired.', {
          code: 'HOLD_EXPIRED',
          slotHoldId: id,
        });
      }
      const next = SlotHoldMachine.next(hold.status, 'extend');
      if (hold.extensions >= policy.maxExtensions) {
        throw errors.resourceConflict('This hold cannot be kept any longer.', {
          code: 'HOLD_EXTENSION_LIMIT',
          maxExtensions: policy.maxExtensions,
        });
      }
      const expiresAt = new Date(now.getTime() + policy.extensionMinutes * 60_000);
      await trx
        .updateTable('slot_holds')
        .set({
          status: next,
          expires_at: expiresAt,
          extensions: hold.extensions + 1,
          revision: hold.revision + 1,
        })
        .where('organization_id', '=', organizationId)
        .where('id', '=', id)
        .where('revision', '=', hold.revision)
        .execute();
      await trx
        .updateTable('reservation_units')
        .set({ hold_expires_at: expiresAt })
        .where('organization_id', '=', organizationId)
        .where('slot_hold_id', '=', id)
        .where('status', '=', 'active')
        .execute();
      await this.audit.record(trx, {
        organizationId,
        actor: principal,
        action: 'scheduling.slot_hold_extended',
        targetType: 'slot_hold',
        targetId: id,
        beforeRevision: hold.revision,
        afterRevision: hold.revision + 1,
        reason: input.reason ?? null,
        correlationId,
        details: { expiresAt: expiresAt.toISOString(), extensions: hold.extensions + 1 },
      });
      return this.view(principal, await this.mustLoad(trx, organizationId, id), policy);
    });
  }

  /** The holder, or a role that manages holds, releases it; the range is free at once. */
  async release(
    principal: Principal,
    id: string,
    input: ReleaseSlotHoldInput,
    correlationId: string | null,
  ): Promise<SlotHold> {
    const organizationId = organizationOf(principal);
    return this.uow.run(async ({ trx }) => {
      const hold = await this.load(trx, organizationId, id, true);
      if (!hold) throw errors.notFound('slot_hold', id);
      const own = hold.held_by_person_id === principal.personId;
      await this.authorization.require(
        principal,
        own ? SchedulingActions.holdSlot : SchedulingActions.manageSlotHolds,
        { type: 'slot_hold', id, organizationId, facilityId: hold.facility_id },
      );
      assertExpectedRevision(input.expectedRevision, hold.revision);
      const facility = await this.writer.loadFacility(trx, organizationId, hold.facility_id);
      const policy = this.writer.policyFor(facility).slotHold;
      // Replay-safe and honest about what happened first: a hold that already ended is returned
      // as it ended; one whose time has passed is recorded as expired, not as released.
      if (hold.status !== 'active') return this.view(principal, hold, policy);
      if (await this.writer.expireSlotHoldIfDue(trx, organizationId, id, correlationId)) {
        return this.view(principal, await this.mustLoad(trx, organizationId, id), policy);
      }
      await this.end(trx, organizationId, hold, 'release', principal, {
        reason: input.reason ?? 'released',
        consumedBy: null,
        correlationId,
      });
      return this.view(principal, await this.mustLoad(trx, organizationId, id), policy);
    });
  }

  /**
   * A booking takes the slot of a hold, inside the booking's own unit of work (enrollment's
   * `BookingsService.create`): the hold must be live, placed by the acting person, on one of the
   * booking's spaces and around the booking's time (`HOLD_RANGE_MISMATCH` otherwise: a hold on
   * 3 to 4 pm is not spent on a booking at 6 pm). Its rows are released here, so the booking's
   * events can take the units in the same transaction; if the booking fails, the whole unit rolls
   * back and the hold stands. The caller must reserve the space in the same unit: a consumer that
   * reserves nothing (a booking request awaiting a decision) must not consume.
   */
  async consume(
    trx: Trx,
    principal: Principal,
    id: string,
    consumer: SlotHoldConsumer,
    correlationId: string | null,
  ): Promise<void> {
    const organizationId = organizationOf(principal);
    const hold = await this.load(trx, organizationId, id, true);
    if (!hold) throw errors.notFound('slot_hold', id);
    await this.authorization.require(principal, SchedulingActions.holdSlot, {
      type: 'slot_hold',
      id,
      organizationId,
      facilityId: hold.facility_id,
    });
    if (hold.held_by_person_id !== principal.personId) {
      throw errors.accessDenied('Only the person who placed a hold can book from it.', {
        code: 'NOT_THE_HOLDER',
      });
    }
    if (!consumer.resourceIds.includes(hold.resource_id)) {
      throw errors.validation('The hold is for another space than this booking.', {
        code: 'HOLD_SPACE_MISMATCH',
        path: 'slotHoldId',
      });
    }
    const heldFrom = new Date(hold.start).getTime();
    const heldTo = new Date(hold.end).getTime();
    if (consumer.start.getTime() < heldFrom || consumer.end.getTime() > heldTo) {
      throw errors.validation(
        'The booking is not inside the time this hold keeps. Book the held time, or release the hold.',
        {
          code: 'HOLD_RANGE_MISMATCH',
          path: 'slotHoldId',
          heldStart: new Date(heldFrom).toISOString(),
          heldEnd: new Date(heldTo).toISOString(),
        },
      );
    }
    if (
      hold.status === 'active' &&
      new Date(hold.expires_at).getTime() <= this.clock.now().getTime()
    ) {
      // The slot was released at 0: the booking does not get it through the hold. (Nothing is
      // written here: the refusal rolls the caller's unit back; the job records the expiry.)
      throw errors.resourceConflict('The hold ran out before the booking was made.', {
        code: 'HOLD_EXPIRED',
        slotHoldId: id,
      });
    }
    if (hold.status !== 'active') {
      throw errors.resourceConflict('The hold has already ended.', {
        code: hold.status === 'expired' ? 'HOLD_EXPIRED' : 'HOLD_ENDED',
        slotHoldId: id,
        status: hold.status,
      });
    }
    await this.end(trx, organizationId, hold, 'consume', principal, {
      reason: 'booking_created',
      consumedBy: { type: consumer.type, id: consumer.id },
      correlationId,
    });
  }

  private async end(
    trx: Trx,
    organizationId: string,
    hold: SlotHoldRow,
    event: 'release' | 'consume',
    actor: Principal,
    options: {
      reason: string;
      consumedBy: { type: string; id: string } | null;
      correlationId: string | null;
    },
  ): Promise<void> {
    const status = SlotHoldMachine.next(hold.status, event);
    await trx
      .updateTable('slot_holds')
      .set({
        status,
        ended_at: this.clock.now(),
        end_reason: options.reason,
        consumed_by_type: options.consumedBy?.type ?? null,
        consumed_by_id: options.consumedBy?.id ?? null,
        revision: hold.revision + 1,
      })
      .where('organization_id', '=', organizationId)
      .where('id', '=', hold.id)
      .where('revision', '=', hold.revision)
      .execute();
    await this.writer.releaseSlotHoldUnits(trx, organizationId, hold.id);
    await this.audit.record(trx, {
      organizationId,
      actor,
      action:
        event === 'consume' ? 'scheduling.slot_hold_consumed' : 'scheduling.slot_hold_released',
      targetType: 'slot_hold',
      targetId: hold.id,
      beforeRevision: hold.revision,
      afterRevision: hold.revision + 1,
      reason: options.reason,
      correlationId: options.correlationId,
      details: options.consumedBy ? { consumedBy: options.consumedBy } : {},
    });
    await this.outbox.enqueue(trx, SlotHoldEnded, {
      organizationId,
      aggregateType: 'slot_hold',
      aggregateId: hold.id,
      correlationId: options.correlationId,
      payload: {
        slotHoldId: hold.id,
        facilityId: hold.facility_id,
        resourceId: hold.resource_id,
        outcome: event === 'consume' ? 'consumed' : 'released',
        consumedBy: options.consumedBy,
      },
    });
  }

  // -------------------------------------------------------------------------------------------
  // Reads (never capability-gated: a hold placed while the switch was on still shows and ends)
  // -------------------------------------------------------------------------------------------

  async get(principal: Principal, id: string): Promise<SlotHold> {
    const organizationId = organizationOf(principal);
    const db = executorFor(this.db);
    const hold = await this.load(db, organizationId, id);
    if (!hold) throw errors.notFound('slot_hold', id);
    await this.authorization.require(principal, SchedulingActions.readSchedule, {
      type: 'slot_hold',
      id,
      organizationId,
      facilityId: hold.facility_id,
    });
    const facility = await this.writer.loadFacility(db, organizationId, hold.facility_id);
    return this.view(principal, hold, this.writer.policyFor(facility).slotHold);
  }

  /** The live holds of a facility in a window: what every staff user sees on the schedule. */
  async list(principal: Principal, query: ListSlotHoldsQuery): Promise<SlotHoldList> {
    const organizationId = organizationOf(principal);
    const db = executorFor(this.db);
    const facility = await this.writer.loadFacility(db, organizationId, query.facilityId);
    await this.authorization.require(principal, SchedulingActions.readSchedule, {
      type: 'slot_hold',
      organizationId,
      facilityId: facility.id,
    });
    const policy = this.writer.policyFor(facility).slotHold;
    const rows = await db
      .selectFrom('slot_holds')
      .selectAll()
      .select([sql<string>`lower(held)`.as('start'), sql<string>`upper(held)`.as('end')])
      .where('organization_id', '=', organizationId)
      .where('facility_id', '=', facility.id)
      .where('status', '=', 'active')
      .where('expires_at', '>', this.clock.now())
      .where(sql<boolean>`held && ${tstzrange(new Date(query.start), new Date(query.end))}`)
      .orderBy(sql`lower(held)`)
      .orderBy('id')
      .execute();
    return {
      items: rows.map((row) => this.view(principal, row as SlotHoldRow, policy)),
      policy: {
        minutes: policy.minutes,
        extensionMinutes: policy.extensionMinutes,
        maxExtensions: policy.maxExtensions,
        warnSeconds: policy.warnSeconds,
      },
    };
  }

  // -------------------------------------------------------------------------------------------
  // Expiry job (never capability-gated: expiry is lifecycle work, DEC-016)
  // -------------------------------------------------------------------------------------------

  async expireDue({ now, batchSize }: PeriodicJobContext): Promise<PeriodicJobResult> {
    const due = await this.db
      .selectFrom('slot_holds')
      .select(['id', 'organization_id'])
      .where('status', '=', 'active')
      .where('expires_at', '<=', now)
      .orderBy('expires_at')
      .orderBy('id')
      .limit(batchSize)
      .execute();
    let processed = 0;
    for (const row of due) {
      const expired = await this.uow.run(({ trx }) =>
        this.writer.expireSlotHoldIfDue(trx, row.organization_id, row.id),
      );
      if (expired) processed += 1;
    }
    return { processed, remaining: processed > 0 && due.length === batchSize ? 1 : 0 };
  }

  // -------------------------------------------------------------------------------------------
  // Rows and views
  // -------------------------------------------------------------------------------------------

  private async load(
    db: Db | Trx,
    organizationId: string,
    id: string,
    forUpdate = false,
  ): Promise<SlotHoldRow | undefined> {
    let query = db
      .selectFrom('slot_holds')
      .selectAll()
      .select([sql<string>`lower(held)`.as('start'), sql<string>`upper(held)`.as('end')])
      .where('organization_id', '=', organizationId)
      .where('id', '=', id);
    if (forUpdate) query = query.forUpdate();
    return (await query.executeTakeFirst()) as SlotHoldRow | undefined;
  }

  private async mustLoad(db: Db | Trx, organizationId: string, id: string): Promise<SlotHoldRow> {
    const row = await this.load(db, organizationId, id);
    if (!row) throw errors.internal('slot hold vanished');
    return row;
  }

  private view(principal: Principal, row: SlotHoldRow, policy: SlotHoldPolicy): SlotHold {
    const expiresAt = new Date(row.expires_at);
    const passed = row.status === 'active' && expiresAt.getTime() <= this.clock.now().getTime();
    const status = passed ? 'expired' : row.status;
    return {
      id: row.id,
      facilityId: row.facility_id,
      resourceId: row.resource_id,
      start: new Date(row.start).toISOString(),
      end: new Date(row.end).toISOString(),
      purpose: row.purpose,
      heldByPersonId: row.held_by_person_id,
      mine: principal.personId !== null && principal.personId === row.held_by_person_id,
      placedAt: new Date(row.placed_at).toISOString(),
      expiresAt: expiresAt.toISOString(),
      status,
      endedAt: row.ended_at
        ? new Date(row.ended_at).toISOString()
        : passed
          ? expiresAt.toISOString()
          : null,
      extensions: row.extensions,
      extensionsRemaining:
        status === 'active' ? Math.max(0, policy.maxExtensions - row.extensions) : 0,
      warnSeconds: policy.warnSeconds,
      consumedBy:
        row.consumed_by_type && row.consumed_by_id
          ? { type: row.consumed_by_type, id: row.consumed_by_id }
          : null,
      revision: row.revision,
    };
  }
}
