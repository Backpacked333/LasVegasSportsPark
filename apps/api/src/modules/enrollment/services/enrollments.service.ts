import { Inject, Injectable } from '@nestjs/common';
import {
  DomainError,
  EnrollmentMachine,
  PUBLIC_PUBLICATION_STATES,
  SessionBookingMachine,
  errors,
  formatMoney,
  money,
  newId,
  type AcceptedConsequence,
  type CancelEnrollmentInput,
  type CancellationPreview,
  type CompleteEnrollmentInput,
  type EligibilityResult,
  type Enrollment,
  type FinancialConsequence,
  type Hold,
  type ListEnrollmentsQuery,
  type OfferingSession,
  type Page,
  type PolicyReferences,
  type PriceSnapshot,
  type Principal,
  type RegistrationIntent,
  type SessionBooking,
  type TransferEnrollmentInput,
  type TransferPreview,
} from '@sportspark/contracts';
import {
  isUniqueViolation,
  json,
  pgConstraintName,
  spanOverlaps,
  type Db,
  type EnrollmentsTable,
} from '@sportspark/db';
import type { Selectable } from 'kysely';
import {
  AuditWriter,
  AuthorizationService,
  CLOCK,
  DATABASE,
  OperationalExceptions,
  OperationsService,
  Outbox,
  UnitOfWork,
  assertExpectedRevision,
  type Clock,
  type Trx,
} from '../../../kernel';
import type { OfferingSnapshot } from '../../catalog';
import { ROSTER_PORT, type RosterPort } from '../../competition';
import { PERSON_DIRECTORY_PORT, personRecordIds, type PersonDirectoryPort } from '../../identity';
import { EnrollmentActions } from '../enrollment.actions';
import { EnrollmentEvents } from '../enrollment.events';
import { INTENT_CAPABILITIES } from '../enrollment.policy';
import {
  FINANCE_POLICY_PORT,
  type ConfirmEnrollmentOptions,
  type EnrollmentPort,
  type FinancePolicyPort,
  type ParticipationSummary,
} from '../enrollment.ports';
import {
  assistedBy,
  beforeCursor,
  cursorAt,
  decodeCreatedCursor,
  keysetPage,
  organizationOf,
  redactEnrollment,
  registrantSnapshot,
  toEnrollment,
  toHold,
  toSessionBooking,
  viewerOf,
  type Reader,
} from '../enrollment.shared';
import { missingAcknowledgments } from '../eligibility/registration-eligibility';
import { CapacityService, type HoldRow, type PoolRow } from './capacity.service';
import { EnrollmentViews } from './enrollment-views';
import { RegistrationEvaluator } from './registration-evaluator';
import { RegistrationExtras } from './registration-extras';
import { EnrollmentFacilityScope } from './facility-scope';
import { UniformOrdersService } from './uniform-orders.service';

export type EnrollmentRow = Selectable<EnrollmentsTable>;

export interface CreatePendingEnrollmentInput {
  offeringId: string;
  participantPersonId: string;
  intent: RegistrationIntent;
  entitlementDefinitionId: string | null;
  equivalenceKey: string | null;
  payerPersonId: string | null;
  actor: Principal;
  /**
   * R3-TRACE-A-02 (SPK-REG-009): the actor acts on a staff role at the offering's facility
   * (`EnrollmentFacilityScope.actsAsStaff`); a staff member registering their own family is
   * recorded as the customer they acted as, not as an assisted registration.
   */
  actingAsStaff: boolean;
  sourceApplicationId?: string | null;
  basketId?: string | null;
  basketLineId?: string | null;
  placementRequestId?: string | null;
  trialParticipationId?: string | null;
  /** ENR-12: the membership a renewal line continues. */
  renewedFromEnrollmentId?: string | null;
  /** SPK-PAY-014 (PA-03): the tier bought and the sessions attended (null = every session). */
  priceTierId?: string | null;
  selectedSessionIds?: string[] | null;
  priceSnapshot: PriceSnapshot | null;
  policyReferences: PolicyReferences;
  eligibilityResult: EligibilityResult | null;
  correlationId: string | null;
}

/**
 * Enrollments (§4.4 Enrollment, SPK-REG-003/010, §4.7 invariant 2, SPK-AT-004/006). An
 * enrollment is pending from the hold until payment facts confirm it; finance confirms or fails it
 * through EnrollmentPort inside its own transaction. Cancellation and transfer keep history: the
 * row is never deleted, a transfer links the old and new enrollments both ways (SPK-REG-010).
 */
/**
 * An amount in an exception title staff read (SPK-PAY-001: minor units and currency, formatted by
 * the Money helpers; tour issue 4: never "8000 USD").
 */
function consequenceAmount(amountMinor: number, currency: string | null): string {
  if (!currency) return String(amountMinor);
  try {
    return formatMoney(money(amountMinor, currency));
  } catch {
    return `${amountMinor} ${currency} (minor units)`;
  }
}

@Injectable()
export class EnrollmentsService implements EnrollmentPort {
  constructor(
    @Inject(DATABASE) private readonly db: Db,
    @Inject(CLOCK) private readonly clock: Clock,
    private readonly uow: UnitOfWork,
    private readonly authorization: AuthorizationService,
    private readonly audit: AuditWriter,
    private readonly outbox: Outbox,
    private readonly operations: OperationsService,
    private readonly capacity: CapacityService,
    private readonly evaluator: RegistrationEvaluator,
    @Inject(FINANCE_POLICY_PORT) private readonly finance: FinancePolicyPort,
    private readonly exceptions: OperationalExceptions,
    private readonly scope: EnrollmentFacilityScope,
    @Inject(ROSTER_PORT) private readonly rosters: RosterPort,
    private readonly views: EnrollmentViews,
    private readonly uniforms: UniformOrdersService,
    private readonly extras: RegistrationExtras,
    @Inject(PERSON_DIRECTORY_PORT) private readonly persons: PersonDirectoryPort,
  ) {}

  // -------------------------------------------------------------------------------------------
  // Reads
  // -------------------------------------------------------------------------------------------

  async load(
    db: Reader,
    organizationId: string,
    id: string,
    forUpdate = false,
  ): Promise<EnrollmentRow | undefined> {
    let q = db
      .selectFrom('enrollments')
      .selectAll()
      .where('organization_id', '=', organizationId)
      .where('id', '=', id);
    if (forUpdate) q = q.forUpdate();
    return q.executeTakeFirst();
  }

  async participationsOf(
    organizationId: string,
    participantPersonIds: readonly string[],
    window?: { from: Date; to: Date },
    trx?: Trx,
  ): Promise<ParticipationSummary[]> {
    const db = trx ?? this.uow.reader();
    const asked = [...new Set(participantPersonIds)];
    if (asked.length === 0) return [];
    // SPK-IAM-007: a registration made under a record merged since is the survivor's; the class
    // list names the survivor, so the desk and the coach ask about that id.
    const recordsOf = await personRecordIds(this.persons, organizationId, asked, trx);
    const ids = [...new Set(asked.flatMap(recordsOf))];
    const enrollments = await this.activeEnrollmentsOf(db, organizationId, ids);
    let bookings = db
      .selectFrom('session_bookings')
      .selectAll()
      .where('organization_id', '=', organizationId)
      .where('participant_person_id', 'in', ids)
      .where('status', 'in', ['pending', 'confirmed'])
      .orderBy('scheduled_start')
      .orderBy('id');
    if (window) {
      // SPK-ENTRY-003, §5.9: the live-booking span index (0533) answers the window.
      bookings = bookings.where(
        spanOverlaps('scheduled_start', 'scheduled_end', window.from, window.to),
      );
    }
    const bookingRows = await bookings.execute();
    return asked.map((participantPersonId) => {
      const own = new Set(recordsOf(participantPersonId));
      return {
        participantPersonId,
        enrollments: enrollments.filter((e) => own.has(e.participant_person_id)).map(toEnrollment),
        sessionBookings: bookingRows
          .filter((b) => own.has(b.participant_person_id))
          .map(toSessionBooking),
      };
    });
  }

  async getEnrollment(
    organizationId: string,
    enrollmentId: string,
    trx?: Trx,
  ): Promise<Enrollment | null> {
    const row = await this.load(trx ?? this.uow.reader(), organizationId, enrollmentId);
    return row ? toEnrollment(row) : null;
  }

  async holdsForBasket(organizationId: string, basketId: string, trx?: Trx): Promise<Hold[]> {
    const rows = await this.capacity.holdsOfBasket(
      trx ?? this.uow.reader(),
      organizationId,
      basketId,
    );
    return rows.map(toHold);
  }

  /** Protected read: a caller without authority learns nothing about the record (§4.10). */
  async get(principal: Principal, id: string): Promise<Enrollment> {
    const organizationId = organizationOf(principal);
    const row = await this.load(this.db, organizationId, id);
    if (!row) throw errors.protectedNotFound('enrollment');
    const facilityId = await this.scope.facilityOf(organizationId, row.offering_id);
    await this.authorization.require(principal, EnrollmentActions.readEnrollment, {
      type: 'enrollment',
      id,
      organizationId,
      facilityId,
      subjectPersonIds: [row.participant_person_id],
      protected: true,
    });
    return this.views.view(
      this.db,
      organizationId,
      await this.scope.viewer(
        principal,
        EnrollmentActions.readEnrollment,
        organizationId,
        facilityId,
      ),
      row,
    );
  }

  async list(principal: Principal, query: ListEnrollmentsQuery): Promise<Page<Enrollment>> {
    const organizationId = organizationOf(principal);
    // R3-TRACE-A-02 (§4.14): only a role holding read_enrollment lists without a participant; a
    // staff member reading their own child is a family reader (NOT_FOUND when not allowed).
    const holdsReadRole = await this.scope.actsAsStaff(
      principal,
      EnrollmentActions.readEnrollment,
      organizationId,
    );
    if (!holdsReadRole && !query.participantPersonId) {
      throw errors.validation('participantPersonId is required.');
    }
    await this.authorization.require(principal, EnrollmentActions.readEnrollment, {
      type: 'enrollment',
      organizationId,
      facilityId: await this.scope.facilityOf(organizationId, query.offeringId),
      subjectPersonIds: query.participantPersonId ? [query.participantPersonId] : undefined,
      protected: !holdsReadRole,
    });
    // §4.3, §4.14: facility-scoped staff list only their facilities' registrations.
    const offerings = await this.scope.listOfferings(
      principal,
      EnrollmentActions.readEnrollment,
      organizationId,
      query.participantPersonId,
    );
    if (offerings?.length === 0) return { items: [], nextCursor: null };
    // ENR-02 (§4.5): keyset pages, newest first.
    const cursor = decodeCreatedCursor(query.cursor);
    let q = this.db
      .selectFrom('enrollments')
      .selectAll()
      .select(cursorAt('enrollments').as('cursor_at'))
      .where('organization_id', '=', organizationId)
      .orderBy('created_at', 'desc')
      .orderBy('id', 'desc')
      .limit(query.limit + 1);
    if (query.participantPersonId)
      q = q.where('participant_person_id', '=', query.participantPersonId);
    if (query.offeringId) q = q.where('offering_id', '=', query.offeringId);
    if (offerings) q = q.where('offering_id', 'in', offerings);
    if (query.status) q = q.where('status', '=', query.status);
    if (cursor) q = q.where(beforeCursor('enrollments', cursor));
    const page = keysetPage(await q.execute(), query.limit);
    return {
      items: await this.views.views(
        this.db,
        organizationId,
        await this.scope.viewersByOffering(
          principal,
          EnrollmentActions.readEnrollment,
          organizationId,
          page.rows.map((r) => r.offering_id),
        ),
        page.rows,
      ),
      nextCursor: page.nextCursor,
    };
  }

  /** Enrollments of several participants for the family calendar (authorization done by the caller). */
  async activeEnrollmentsOf(
    db: Reader,
    organizationId: string,
    participantPersonIds: readonly string[],
  ): Promise<EnrollmentRow[]> {
    if (participantPersonIds.length === 0) return [];
    return db
      .selectFrom('enrollments')
      .selectAll()
      .where('organization_id', '=', organizationId)
      .where('participant_person_id', 'in', [...participantPersonIds])
      .where('status', 'in', ['pending', 'confirmed'])
      .orderBy('created_at')
      .execute();
  }

  // -------------------------------------------------------------------------------------------
  // Creation (pending, inside a basket hold or a placement) — §4.7 invariant 2 at the database
  // -------------------------------------------------------------------------------------------

  async createPending(
    trx: Trx,
    organizationId: string,
    input: CreatePendingEnrollmentInput,
  ): Promise<EnrollmentRow> {
    // SPK-PAY-014, SPK-REG-012 (quality review M-2, M-4): the one check of what a registration
    // must have chosen, here because this is the one place an enrollment row is written. A
    // basket hold, a waitlist acceptance, a trial conversion's line and a transfer all pass it.
    await this.extras.assertComplete(trx, organizationId, {
      offeringId: input.offeringId,
      intent: input.intent,
      priceTierId: input.priceTierId ?? null,
      basketLineId: input.basketLineId ?? null,
    });
    const id = newId();
    try {
      await trx
        .insertInto('enrollments')
        .values({
          id,
          organization_id: organizationId,
          offering_id: input.offeringId,
          participant_person_id: input.participantPersonId,
          intent: input.intent,
          entitlement_definition_id: input.entitlementDefinitionId,
          equivalence_key: input.equivalenceKey,
          status: 'pending',
          payer_person_id: input.payerPersonId,
          registered_by: json(registrantSnapshot(input.actor, input.actingAsStaff)),
          registered_by_person_id: input.actor.personId,
          assisted_by_person_id: assistedBy(input.actor, input.actingAsStaff),
          source_application_id: input.sourceApplicationId ?? null,
          basket_id: input.basketId ?? null,
          basket_line_id: input.basketLineId ?? null,
          placement_request_id: input.placementRequestId ?? null,
          trial_participation_id: input.trialParticipationId ?? null,
          renewed_from_enrollment_id: input.renewedFromEnrollmentId ?? null,
          price_tier_id: input.priceTierId ?? null,
          selected_session_ids: input.selectedSessionIds ?? null,
          order_ref: null,
          last_operation_id: null,
          price_snapshot: input.priceSnapshot ? json(input.priceSnapshot) : null,
          policy_references: json(input.policyReferences),
          eligibility_result: json(input.eligibilityResult ?? {}),
          confirmed_at: null,
          canceled_at: null,
          cancellation_reason: null,
          cancellation_policy_version_id: null,
          cancellation_consequence: null,
          transferred_at: null,
          transferred_to_enrollment_id: null,
          transferred_from_enrollment_id: null,
          transfer_consequence: null,
          completed_at: null,
        })
        .execute();
    } catch (error) {
      throw this.mapDuplicate(error, input.participantPersonId, input.offeringId);
    }
    await this.outbox.enqueue(trx, EnrollmentEvents.enrollmentCreated, {
      organizationId,
      aggregateType: 'enrollment',
      aggregateId: id,
      correlationId: input.correlationId,
      payload: {
        organizationId,
        enrollmentId: id,
        offeringId: input.offeringId,
        participantPersonId: input.participantPersonId,
        intent: input.intent,
        basketId: input.basketId ?? null,
        status: 'pending',
      },
    });
    const row = await this.load(trx, organizationId, id);
    if (!row) throw errors.internal('enrollment vanished');
    return row;
  }

  /** SPK-AT-004: the message never names the other registrant or payer (payer privacy). */
  mapDuplicate(error: unknown, participantPersonId: string, offeringId: string): unknown {
    if (
      isUniqueViolation(error) &&
      pgConstraintName(error) === 'enrollments_equivalent_active_idx'
    ) {
      return errors.duplicateEntitlement(
        'An equivalent active registration already exists for this participant.',
        { participantPersonId, offeringId },
      );
    }
    return error;
  }

  /** Application-level early feedback for §4.7 invariant 2; the partial unique index is the guarantee. */
  async findEquivalentActive(
    db: Reader,
    organizationId: string,
    participantPersonId: string,
    key: string | null,
  ): Promise<EnrollmentRow | undefined> {
    if (!key) return undefined;
    return db
      .selectFrom('enrollments')
      .selectAll()
      .where('organization_id', '=', organizationId)
      .where('participant_person_id', '=', participantPersonId)
      .where('equivalence_key', '=', key)
      .where('status', 'in', ['pending', 'confirmed'])
      .executeTakeFirst();
  }

  // -------------------------------------------------------------------------------------------
  // EnrollmentPort: finance confirms or fails after payment facts (§4.11 steps 7–10)
  // -------------------------------------------------------------------------------------------

  /**
   * Converts holds to allocations atomically (§4.11 step 8): every hold is locked in id order (so two
   * coordinators never deadlock), and when any of them is not active — expired, lapsed past its
   * server-owned expiry, released or already committed — CAPACITY_UNAVAILABLE is thrown before
   * anything is written. Each allocation names the record the hold was taken for.
   */
  async commitHolds(trx: Trx, organizationId: string, holdIds: readonly string[]): Promise<Hold[]> {
    const now = this.clock.now();
    const ids = [...new Set(holdIds)].sort();
    const rows: HoldRow[] = [];
    for (const holdId of ids) {
      const hold = await this.capacity.loadHold(trx, organizationId, holdId, true);
      if (!hold) throw errors.notFound('hold', holdId);
      if (hold.status !== 'active' || this.capacity.isLapsed(hold, now)) {
        const status = hold.status === 'active' ? 'expired' : hold.status;
        throw errors.capacityUnavailable(`Hold ${holdId} is ${status}; nothing was committed.`, {
          holdId,
          status,
          poolId: hold.pool_id,
        });
      }
      rows.push(hold);
    }
    const committed = new Map<string, HoldRow>();
    for (const hold of rows) {
      const target = await this.allocationTargetOf(trx, organizationId, hold);
      committed.set(
        hold.id,
        await this.capacity.commitHold(trx, organizationId, hold.id, target, null),
      );
    }
    return holdIds
      .filter((id, index) => holdIds.indexOf(id) === index)
      .map((id) => toHold(committed.get(id) as HoldRow));
  }

  /** The record a hold reserves for: the line's enrollment, the booking or the placement request. */
  private async allocationTargetOf(
    trx: Trx,
    organizationId: string,
    hold: HoldRow,
  ): Promise<{ enrollmentId?: string; sessionBookingId?: string; placementRequestId?: string }> {
    if (hold.owner_kind === 'session_booking' && hold.owner_id) {
      return { sessionBookingId: hold.owner_id };
    }
    if (hold.owner_kind === 'placement' && hold.owner_id) {
      return { placementRequestId: hold.owner_id };
    }
    if (hold.owner_kind === 'basket' && hold.owner_id) {
      const enrollment = await trx
        .selectFrom('enrollments')
        .select('id')
        .where('organization_id', '=', organizationId)
        .where('basket_line_id', '=', hold.owner_id)
        .where('status', 'in', ['pending', 'confirmed'])
        .executeTakeFirst();
      if (enrollment) return { enrollmentId: enrollment.id };
    }
    // A waitlist offer's hold or a staff hold reserves for nobody yet: it is accepted into a
    // basket (or a booking) first, which moves the hold to that owner.
    throw errors.resourceConflict(
      `Hold ${hold.id} does not reserve for an enrollment, booking or placement yet.`,
      { code: 'HOLD_WITHOUT_TARGET', holdId: hold.id, ownerKind: hold.owner_kind },
    );
  }

  /**
   * DEC-006 (proposed `waitlistFirst`): a place that came free while people wait goes to them
   * through an offer, even before the offer handler has run, so a payment that arrives after its
   * own hold lapsed cannot take it back (SPK-AT-006).
   */
  private async assertNoneWaiting(
    trx: Trx,
    organizationId: string,
    scope: { offeringId: string; sessionId: string | null },
    participantPersonId: string,
    /** The pools the place is re-acquired in; an offering queue counts who waits on one of them. */
    poolIds?: readonly string[],
  ): Promise<void> {
    if (!this.evaluator.configuration.waitlistFirst) return;
    const waiting =
      poolIds && scope.sessionId === null
        ? await this.extras.waitingAhead(
            trx,
            organizationId,
            await this.evaluator.snapshot(trx, organizationId, scope.offeringId),
            participantPersonId,
            poolIds,
          )
        : await this.capacity.othersWaiting(trx, organizationId, scope, participantPersonId);
    if (waiting > 0) {
      throw errors.capacityUnavailable(
        'The place was released after the hold expired and is offered to the waitlist first.',
        { ...scope, waitlistFirst: true },
      );
    }
  }

  async confirmEnrollment(
    trx: Trx,
    organizationId: string,
    enrollmentId: string,
    options: ConfirmEnrollmentOptions,
  ): Promise<Enrollment> {
    const row = await this.confirmInTrx(trx, organizationId, enrollmentId, options);
    return toEnrollment(row);
  }

  /**
   * Confirms a pending enrollment: commits its active holds; when its hold expired, re-acquires
   * the place only if it is still free, so a late payment never displaces a valid waitlist offer
   * (its hold counts in `held`) — CAPACITY_UNAVAILABLE otherwise (SPK-AT-006). Replay-safe.
   */
  /** The team entry a join_team enrollment applied to (its basket line or application). */
  private async teamEntryOf(
    trx: Trx,
    organizationId: string,
    row: EnrollmentRow,
  ): Promise<string | null> {
    if (row.basket_line_id) {
      const line = await trx
        .selectFrom('basket_lines')
        .select('team_entry_id')
        .where('organization_id', '=', organizationId)
        .where('id', '=', row.basket_line_id)
        .executeTakeFirst();
      if (line?.team_entry_id) return line.team_entry_id;
    }
    if (row.source_application_id) {
      const application = await trx
        .selectFrom('applications')
        .select('team_entry_id')
        .where('organization_id', '=', organizationId)
        .where('id', '=', row.source_application_id)
        .executeTakeFirst();
      if (application?.team_entry_id) return application.team_entry_id;
    }
    return null;
  }

  private async placeOnTeam(
    trx: Trx,
    organizationId: string,
    row: EnrollmentRow,
    options: ConfirmEnrollmentOptions,
  ): Promise<string | null> {
    if (row.intent !== 'join_team') return null;
    const teamEntryId = await this.teamEntryOf(trx, organizationId, row);
    if (!teamEntryId) {
      throw errors.resourceConflict('This team registration names no team entry to join.', {
        code: 'team_entry_missing',
        enrollmentId: row.id,
      });
    }
    const placed = await this.rosters.addRegisteredMember(trx, {
      organizationId,
      teamEntryId,
      personId: row.participant_person_id,
      enrollmentId: row.id,
      correlationId: options.correlationId ?? null,
    });
    return placed.membershipId;
  }

  async confirmInTrx(
    trx: Trx,
    organizationId: string,
    enrollmentId: string,
    options: ConfirmEnrollmentOptions,
  ): Promise<EnrollmentRow> {
    const now = this.clock.now();
    const row = await this.load(trx, organizationId, enrollmentId, true);
    if (!row) throw errors.notFound('enrollment', enrollmentId);
    if (row.status === 'confirmed') return row;
    const confirmedStatus = EnrollmentMachine.next(row.status, 'confirm');
    if (row.source_application_id) {
      const application = await trx
        .selectFrom('applications')
        .select(['status', 'requires_approval'])
        .where('organization_id', '=', organizationId)
        .where('id', '=', row.source_application_id)
        .executeTakeFirst();
      if (application?.requires_approval && application.status !== 'accepted') {
        // SPK-REG-007: human approval comes before a new payment is captured and before confirmation.
        throw errors.resourceConflict(
          'This registration awaits human approval before it can be confirmed.',
          {
            code: 'APPROVAL_PENDING',
            applicationId: row.source_application_id,
            applicationStatus: application.status,
          },
        );
      }
    }
    const holds = row.basket_line_id
      ? await this.capacity.holdsOfOwner(trx, organizationId, 'basket', row.basket_line_id)
      : [];
    const reacquire: Array<{ poolId: string; quantity: number }> = [];
    for (const hold of holds) {
      if (hold.status === 'active' && this.capacity.isLapsed(hold, now)) {
        // The server-owned expiry has passed though its timer has not run yet: the hold's one
        // terminal outcome is `expired` (SPK-REG-006); the place is re-acquired below only if free.
        await this.capacity.expireHoldIfDue(
          trx,
          organizationId,
          hold.id,
          options.correlationId ?? null,
        );
        reacquire.push({ poolId: hold.pool_id, quantity: hold.quantity });
      } else if (hold.status === 'active') {
        await this.capacity.commitHold(
          trx,
          organizationId,
          hold.id,
          { enrollmentId },
          options.correlationId ?? null,
        );
      } else if (hold.status !== 'committed') {
        reacquire.push({ poolId: hold.pool_id, quantity: hold.quantity });
      }
    }
    if (reacquire.length > 0) {
      // SPK-AT-006: a late payment never displaces an offer (its hold counts in `held`) nor skips
      // the queue; otherwise it is a tracked valid fulfillment of a still-free place.
      await this.assertNoneWaiting(
        trx,
        organizationId,
        { offeringId: row.offering_id, sessionId: null },
        row.participant_person_id,
        reacquire.map((r) => r.poolId),
      );
      await this.capacity.acquireCommitted(trx, organizationId, reacquire, { enrollmentId });
    }
    // SPK-AT-002, §4.11 step 8: a join_team registration is fulfilled by the roster place it paid
    // for, in this same transaction; a refusal by the competition rules fails the confirmation, so
    // the money received with incomplete fulfillment stays visible (finance's recovery path).
    const rosterMembershipId = await this.placeOnTeam(trx, organizationId, row, options);
    await trx
      .updateTable('enrollments')
      .set({
        status: confirmedStatus,
        confirmed_at: now,
        order_ref: options.orderRef ?? row.order_ref,
        last_operation_id: options.operationId ?? row.last_operation_id,
        revision: row.revision + 1,
      })
      .where('organization_id', '=', organizationId)
      .where('id', '=', enrollmentId)
      .where('revision', '=', row.revision)
      .execute();
    if (row.basket_line_id) {
      await trx
        .updateTable('basket_lines')
        .set((eb) => ({
          outcome: 'confirmed',
          enrollment_id: enrollmentId,
          revision: eb('revision', '+', 1),
        }))
        .where('organization_id', '=', organizationId)
        .where('id', '=', row.basket_line_id)
        .execute();
    }
    // SPK-REG-012 (PA-07): the uniform ordered with the registration is paid with it.
    await this.uniforms.onEnrollmentConfirmed(
      trx,
      organizationId,
      enrollmentId,
      options.correlationId ?? null,
    );
    if (row.trial_participation_id) {
      // SPK-AT-019: the trial history stays; the paid entitlement is a separate record linked here.
      await trx
        .updateTable('trial_participations')
        .set((eb) => ({
          status: 'converted',
          converted_enrollment_id: enrollmentId,
          converted_at: now,
          revision: eb('revision', '+', 1),
        }))
        .where('organization_id', '=', organizationId)
        .where('id', '=', row.trial_participation_id)
        .where('status', 'in', ['scheduled', 'attended', 'no_show'])
        .execute();
      await this.outbox.enqueue(trx, EnrollmentEvents.trialChanged, {
        organizationId,
        aggregateType: 'trial_participation',
        aggregateId: row.trial_participation_id,
        correlationId: options.correlationId ?? null,
        payload: {
          organizationId,
          trialParticipationId: row.trial_participation_id,
          status: 'converted',
          convertedEnrollmentId: enrollmentId,
          convertedBasketId: row.basket_id,
        },
      });
    }
    await this.audit.record(trx, {
      organizationId,
      actor: options.actor,
      action: 'enrollment.confirm',
      targetType: 'enrollment',
      targetId: enrollmentId,
      beforeRevision: row.revision,
      afterRevision: row.revision + 1,
      correlationId: options.correlationId ?? null,
      operationId: options.operationId ?? null,
      details: {
        orderRef: options.orderRef ?? null,
        reacquired: reacquire.length > 0,
        ...(rosterMembershipId ? { rosterMembershipId } : {}),
      },
    });
    await this.outbox.enqueue(trx, EnrollmentEvents.enrollmentConfirmed, {
      organizationId,
      aggregateType: 'enrollment',
      aggregateId: enrollmentId,
      correlationId: options.correlationId ?? null,
      operationId: options.operationId ?? null,
      payload: {
        organizationId,
        enrollmentId,
        offeringId: row.offering_id,
        participantPersonId: row.participant_person_id,
        orderRef: options.orderRef ?? null,
      },
    });
    const updated = await this.load(trx, organizationId, enrollmentId);
    if (!updated) throw errors.internal('enrollment vanished');
    return updated;
  }

  async failConfirmation(
    trx: Trx,
    organizationId: string,
    enrollmentId: string,
    reason: string,
    actor: Principal,
    correlationId: string | null = null,
    operationId: string | null = null,
  ): Promise<Enrollment> {
    const row = await this.load(trx, organizationId, enrollmentId, true);
    if (!row) throw errors.notFound('enrollment', enrollmentId);
    if (row.status === 'canceled') return toEnrollment(row);
    // A confirmation that failed concerns a pending enrollment only; a confirmed participation
    // ends through cancellation with its policy and financial consequence (SPK-REG-010).
    if (row.status !== 'pending') {
      throw errors.invalidTransition('Enrollment', row.status, 'fail_confirmation');
    }
    const updated = await this.cancelInTrx(
      trx,
      organizationId,
      row,
      reason,
      actor,
      correlationId,
      null,
      'failed',
      operationId,
    );
    return toEnrollment(updated);
  }

  async confirmSessionBooking(
    trx: Trx,
    organizationId: string,
    bookingId: string,
    options: ConfirmEnrollmentOptions,
  ): Promise<SessionBooking> {
    const now = this.clock.now();
    const row = await trx
      .selectFrom('session_bookings')
      .selectAll()
      .where('organization_id', '=', organizationId)
      .where('id', '=', bookingId)
      .forUpdate()
      .executeTakeFirst();
    if (!row) throw errors.notFound('session_booking', bookingId);
    if (row.status === 'confirmed') return toSessionBooking(row);
    const status = SessionBookingMachine.next(row.status, 'confirm');
    const reacquire: Array<{ poolId: string; quantity: number }> = [];
    for (const hold of await this.capacity.holdsOfOwner(
      trx,
      organizationId,
      'session_booking',
      bookingId,
    )) {
      if (hold.status === 'active' && this.capacity.isLapsed(hold, now)) {
        await this.capacity.expireHoldIfDue(
          trx,
          organizationId,
          hold.id,
          options.correlationId ?? null,
        );
        reacquire.push({ poolId: hold.pool_id, quantity: hold.quantity });
      } else if (hold.status === 'active') {
        await this.capacity.commitHold(
          trx,
          organizationId,
          hold.id,
          { sessionBookingId: bookingId },
          options.correlationId ?? null,
        );
      } else if (hold.status !== 'committed') {
        reacquire.push({ poolId: hold.pool_id, quantity: hold.quantity });
      }
    }
    if (reacquire.length > 0) {
      await this.assertNoneWaiting(
        trx,
        organizationId,
        { offeringId: row.offering_id, sessionId: row.session_id },
        row.participant_person_id,
      );
      await this.capacity.acquireCommitted(trx, organizationId, reacquire, {
        sessionBookingId: bookingId,
      });
    }
    await trx
      .updateTable('session_bookings')
      .set({ status, confirmed_at: now, revision: row.revision + 1 })
      .where('organization_id', '=', organizationId)
      .where('id', '=', bookingId)
      .where('revision', '=', row.revision)
      .execute();
    await this.audit.record(trx, {
      organizationId,
      actor: options.actor,
      action: 'enrollment.confirm_session_booking',
      targetType: 'session_booking',
      targetId: bookingId,
      beforeRevision: row.revision,
      afterRevision: row.revision + 1,
      correlationId: options.correlationId ?? null,
      details: { orderRef: options.orderRef ?? null },
    });
    await this.outbox.enqueue(trx, EnrollmentEvents.sessionBookingChanged, {
      organizationId,
      aggregateType: 'session_booking',
      aggregateId: bookingId,
      correlationId: options.correlationId ?? null,
      payload: {
        organizationId,
        bookingId,
        sessionId: row.session_id,
        participantPersonId: row.participant_person_id,
        status: 'confirmed',
        reason: null,
      },
    });
    const updated = await trx
      .selectFrom('session_bookings')
      .selectAll()
      .where('id', '=', bookingId)
      .executeTakeFirstOrThrow();
    return toSessionBooking(updated);
  }

  // -------------------------------------------------------------------------------------------
  // Cancellation (SPK-REG-010): releases capacity; the finance consequence is recorded as a fact
  // -------------------------------------------------------------------------------------------

  /** SPK-REG-010: shows what a cancellation would mean before it is committed; writes nothing. */
  async cancellationPreview(principal: Principal, id: string): Promise<CancellationPreview> {
    const organizationId = organizationOf(principal);
    const row = await this.load(this.db, organizationId, id);
    if (!row) throw errors.protectedNotFound('enrollment');
    await this.authorization.require(principal, EnrollmentActions.cancelEnrollment, {
      type: 'enrollment',
      id,
      organizationId,
      facilityId: await this.scope.facilityOf(organizationId, row.offering_id),
      subjectPersonIds: [row.participant_person_id],
      protected: true,
    });
    const now = this.clock.now();
    const snapshot = await this.evaluator.snapshot(undefined, organizationId, row.offering_id, now);
    const released = await this.db
      .selectFrom('allocations')
      .innerJoin('capacity_pools', (join) =>
        join
          .onRef('capacity_pools.id', '=', 'allocations.pool_id')
          .onRef('capacity_pools.organization_id', '=', 'allocations.organization_id'),
      )
      .select([
        'allocations.pool_id as pool_id',
        'capacity_pools.unit as unit',
        'allocations.quantity as quantity',
      ])
      .where('allocations.organization_id', '=', organizationId)
      .where('allocations.enrollment_id', '=', id)
      .where('allocations.status', '=', 'active')
      .execute();
    const cancellationPolicyVersionId =
      (row.policy_references['cancellationPolicyVersionId'] as string | null) ?? null;
    const consequence = await this.finance.cancellationConsequence(organizationId, {
      enrollmentId: id,
      participantPersonId: row.participant_person_id,
      offeringId: row.offering_id,
      cancellationPolicyVersionId,
      price: this.priceOf(row),
      at: now,
    });
    return {
      enrollmentId: id,
      status: row.status,
      existing: this.participation(
        snapshot,
        (row.price_snapshot as unknown as PriceSnapshot) ?? null,
      ),
      affectedDates: { startsOn: snapshot.offering.startsOn, endsOn: snapshot.offering.endsOn },
      capacity: {
        released: released.map((r) => ({ poolId: r.pool_id, unit: r.unit, quantity: r.quantity })),
      },
      cancellationPolicyVersionId,
      financialConsequence: consequence,
      // Cancelling needs no human approval under the proposed defaults (DEC-009 governs money).
      requiredApproval: false,
      permitted: EnrollmentMachine.can(row.status, 'cancel'),
    };
  }

  async cancel(
    principal: Principal,
    id: string,
    input: CancelEnrollmentInput,
    correlationId: string | null,
  ): Promise<Enrollment> {
    const organizationId = organizationOf(principal);
    return this.uow.run(async ({ trx }) => {
      const row = await this.load(trx, organizationId, id, true);
      if (!row) throw errors.protectedNotFound('enrollment');
      const facilityId = await this.scope.facilityOf(organizationId, row.offering_id, trx);
      await this.authorization.require(principal, EnrollmentActions.cancelEnrollment, {
        type: 'enrollment',
        id,
        organizationId,
        facilityId,
        subjectPersonIds: [row.participant_person_id],
        protected: true,
      });
      assertExpectedRevision(input.expectedRevision, row.revision);
      if (row.status === 'pending' && row.basket_id) {
        const basket = await trx
          .selectFrom('baskets')
          .select(['status', 'order_ref'])
          .where('organization_id', '=', organizationId)
          .where('id', '=', row.basket_id)
          .forUpdate()
          .executeTakeFirst();
        if (basket?.status === 'checking_out') {
          // §4.11, SPK-PAY-007: finance's checkout owns this pending enrollment while money may be
          // moving; it confirms or fails it. The customer cancels the checkout instead.
          throw errors.resourceConflict(
            'A checkout is in progress for this registration; cancel the checkout instead.',
            { code: 'CHECKOUT_IN_PROGRESS', orderRef: basket.order_ref },
          );
        }
      }
      const consequence = await this.finance.cancellationConsequence(
        organizationId,
        {
          enrollmentId: id,
          participantPersonId: row.participant_person_id,
          offeringId: row.offering_id,
          cancellationPolicyVersionId:
            (row.policy_references['cancellationPolicyVersionId'] as string | null) ?? null,
          price: this.priceOf(row),
          at: this.clock.now(),
        },
        trx,
      );
      // ENR-03: the consequence recomputed now is committed only as the customer accepted it.
      this.assertConsequenceAccepted(consequence, input.acceptedConsequence);
      const updated = await this.cancelInTrx(
        trx,
        organizationId,
        row,
        input.reason,
        principal,
        correlationId,
        consequence,
        'released',
      );
      if (consequence.kind !== 'none') {
        // MONEY-04 (§4.7 invariant 12, §4.12): the money side of an accepted cancellation has an
        // owner, as for a transfer. How finance settles it (a refund, a credit, a charge or a
        // review) is DEC-009 (pending); until then finance resolves it from this follow-up. Finance
        // separately holds an installment plan of the order (finance.installment_registration_canceled).
        await this.exceptions.raise(trx, {
          organizationId,
          category: 'enrollment.cancellation_consequence_pending',
          severity: 'warning',
          title:
            consequence.amountMinor === null
              ? 'Registration canceled: decide what goes back to the family'
              : `Cancellation accepted with a ${consequence.kind} of ${consequenceAmount(consequence.amountMinor, consequence.currency)} to settle`,
          affectedType: 'enrollment',
          affectedId: id,
          ownerQueue: 'finance_operator',
          dedupeKey: `cancellation_consequence:${id}`,
          details: {
            consequence,
            enrollmentId: id,
            orderRef: row.order_ref,
            payerPersonId: row.payer_person_id,
            previousStatus: row.status,
          },
        });
      }
      return this.views.view(
        trx,
        organizationId,
        await this.scope.viewer(
          principal,
          EnrollmentActions.cancelEnrollment,
          organizationId,
          facilityId,
        ),
        updated,
      );
    });
  }

  /** EnrollmentMachine `complete` (staff): the participation ended as planned; capacity stays history. */
  async complete(
    principal: Principal,
    id: string,
    input: CompleteEnrollmentInput,
    correlationId: string | null,
  ): Promise<Enrollment> {
    const organizationId = organizationOf(principal);
    return this.uow.run(async ({ trx }) => {
      const row = await this.load(trx, organizationId, id, true);
      if (!row) throw errors.protectedNotFound('enrollment');
      await this.authorization.require(principal, EnrollmentActions.completeEnrollment, {
        type: 'enrollment',
        id,
        organizationId,
        facilityId: await this.scope.facilityOf(organizationId, row.offering_id, trx),
        subjectPersonIds: [row.participant_person_id],
        protected: true,
      });
      assertExpectedRevision(input.expectedRevision, row.revision);
      await this.completeInTrx(
        trx,
        organizationId,
        row,
        principal,
        input.reason ?? null,
        correlationId,
      );
      return toEnrollment((await this.load(trx, organizationId, id))!);
    });
  }

  /**
   * Completes a confirmed enrollment (EnrollmentMachine confirmed → completed): the staff command
   * and the membership lifecycle job (ENR-12, a membership whose term ended).
   */
  async completeInTrx(
    trx: Trx,
    organizationId: string,
    row: EnrollmentRow,
    actor: Principal,
    reason: string | null,
    correlationId: string | null,
  ): Promise<EnrollmentRow> {
    const now = this.clock.now();
    const id = row.id;
    const status = EnrollmentMachine.next(row.status, 'complete');
    await trx
      .updateTable('enrollments')
      .set({ status, completed_at: now, revision: row.revision + 1 })
      .where('organization_id', '=', organizationId)
      .where('id', '=', id)
      .where('revision', '=', row.revision)
      .execute();
    await this.audit.record(trx, {
      organizationId,
      actor,
      action: EnrollmentActions.completeEnrollment.id,
      targetType: 'enrollment',
      targetId: id,
      beforeRevision: row.revision,
      afterRevision: row.revision + 1,
      reason,
      correlationId,
    });
    await this.outbox.enqueue(trx, EnrollmentEvents.enrollmentCompleted, {
      organizationId,
      aggregateType: 'enrollment',
      aggregateId: id,
      correlationId,
      payload: {
        organizationId,
        enrollmentId: id,
        offeringId: row.offering_id,
        participantPersonId: row.participant_person_id,
      },
    });
    const updated = await this.load(trx, organizationId, id);
    if (!updated) throw errors.internal('enrollment vanished');
    return updated;
  }

  /** Shared cancellation body: machine guard, capacity release, line outcome, audit, events. */
  async cancelInTrx(
    trx: Trx,
    organizationId: string,
    row: EnrollmentRow,
    reason: string,
    actor: Principal,
    correlationId: string | null,
    consequence: FinancialConsequence | null,
    lineOutcome: 'failed' | 'released',
    /** ENR-06 (§4.11 step 4): the checkout or compensation operation that ended it, if any. */
    operationId: string | null = null,
  ): Promise<EnrollmentRow> {
    const now = this.clock.now();
    const canceledStatus = EnrollmentMachine.next(row.status, 'cancel');
    const freed = await this.capacity.releaseAllocationsFor(
      trx,
      organizationId,
      { enrollmentId: row.id },
      reason,
    );
    if (row.basket_line_id) {
      for (const hold of await this.capacity.holdsOfOwner(
        trx,
        organizationId,
        'basket',
        row.basket_line_id,
      )) {
        if (hold.status === 'active')
          await this.capacity.releaseHoldRow(trx, organizationId, hold.id, reason, correlationId);
      }
      await trx
        .updateTable('basket_lines')
        .set((eb) => ({
          outcome: lineOutcome,
          outcome_reason: reason,
          revision: eb('revision', '+', 1),
        }))
        .where('organization_id', '=', organizationId)
        .where('id', '=', row.basket_line_id)
        .execute();
    }
    await trx
      .updateTable('enrollments')
      .set({
        status: canceledStatus,
        canceled_at: now,
        cancellation_reason: reason,
        cancellation_policy_version_id:
          (row.policy_references['cancellationPolicyVersionId'] as string | null) ?? null,
        cancellation_consequence: consequence ? json(consequence) : null,
        last_operation_id: operationId ?? row.last_operation_id,
        revision: row.revision + 1,
      })
      .where('organization_id', '=', organizationId)
      .where('id', '=', row.id)
      .where('revision', '=', row.revision)
      .execute();
    // SPK-REG-012 (PA-07): a uniform not yet handed over ends with its registration.
    await this.uniforms.onEnrollmentCanceled(trx, organizationId, row.id, reason, correlationId);
    await this.audit.record(trx, {
      organizationId,
      actor,
      action: EnrollmentActions.cancelEnrollment.id,
      targetType: 'enrollment',
      targetId: row.id,
      beforeRevision: row.revision,
      afterRevision: row.revision + 1,
      reason,
      correlationId,
      details: { previousStatus: row.status, consequence: consequence?.kind ?? null },
    });
    await this.outbox.enqueue(trx, EnrollmentEvents.enrollmentCanceled, {
      organizationId,
      aggregateType: 'enrollment',
      aggregateId: row.id,
      correlationId,
      payload: {
        organizationId,
        enrollmentId: row.id,
        offeringId: row.offering_id,
        participantPersonId: row.participant_person_id,
        reason,
        previousStatus: row.status,
      },
    });
    await this.capacity.enqueueCapacityReleased(
      trx,
      organizationId,
      freed,
      'enrollment_canceled',
      correlationId,
    );
    const updated = await this.load(trx, organizationId, row.id);
    if (!updated) throw errors.internal('enrollment vanished');
    return updated;
  }

  // -------------------------------------------------------------------------------------------
  // Transfer (§4.8 POST /enrollments/{id}/transfer, SPK-REG-010): preview, then commit
  // -------------------------------------------------------------------------------------------

  /**
   * ENR-03 (SPK-REG-010): the read-only transfer preview against the target offering as it is now
   * (never a replayed answer), with the transfer's own authorization. Nothing is written: pools
   * the target does not have yet are shown from its catalog limits (`poolId` null).
   */
  async transferPreview(
    principal: Principal,
    id: string,
    target: TransferChoice,
  ): Promise<TransferPreview> {
    const organizationId = organizationOf(principal);
    const row = await this.load(this.db, organizationId, id);
    if (!row) throw errors.protectedNotFound('enrollment');
    await this.requireTransferAuthority(principal, organizationId, row, target.targetOfferingId);
    const offeringSessions = await this.extras.sessionsBefore(
      organizationId,
      target.targetOfferingId,
    );
    // A read: the price and the pools are worked out in a transaction that writes nothing, so
    // the preview and the commit read the same facts through the same functions.
    return this.uow.run(async ({ trx }) => {
      const facts = await this.transferFacts(
        trx,
        organizationId,
        principal,
        row,
        target,
        offeringSessions,
        this.clock.now(),
        'read',
      );
      return facts.preview;
    });
  }

  private async requireTransferAuthority(
    principal: Principal,
    organizationId: string,
    row: EnrollmentRow,
    targetOfferingId: string,
    trx?: Trx,
  ): Promise<void> {
    // §4.3: a transfer acts at the source and the target offering's facility.
    await this.scope.requireAt(
      principal,
      EnrollmentActions.transferEnrollment,
      {
        type: 'enrollment',
        id: row.id,
        organizationId,
        subjectPersonIds: [row.participant_person_id],
        protected: true,
      },
      await this.scope.facilitiesOf(organizationId, [row.offering_id, targetOfferingId], trx),
    );
    if (targetOfferingId === row.offering_id) {
      throw errors.validation('The target offering must differ from the current one.');
    }
    // K-12/DEC-016, SPK-COND-001..003: a membership, session package, rental or party carries a
    // lifecycle a transfer does not move (term start, credits issued and revoked, the booking's
    // reservation), and a new one is a commitment behind its capability switch. Transfer rules for
    // them are not decided (DEC-009): refuse rather than confirm a target with none of it.
    if (INTENT_CAPABILITIES[row.intent]) {
      throw errors.resourceConflict(
        'A membership, session package, rental or party is not transferred; cancel it and buy or book the new one.',
        { code: 'NOT_TRANSFERABLE', intent: row.intent },
      );
    }
    // §4.10/§4.14: a customer moves only into an offering the public catalog shows. An unpublished
    // target answers NOT_FOUND before any of its facts (name, dates, price, capacity, waitlist)
    // are computed, as registration options do; staff who may transfer at the target's facility
    // on their role see it.
    const target = await this.evaluator
      .snapshot(trx, organizationId, targetOfferingId)
      .catch((error: unknown) => {
        if (DomainError.is(error) && error.code === 'NOT_FOUND') {
          throw errors.protectedNotFound('offering');
        }
        throw error;
      });
    if (!PUBLIC_PUBLICATION_STATES.includes(target.offering.publicationState)) {
      const staffMayTransfer = await this.scope.actsAsStaff(
        principal,
        EnrollmentActions.transferEnrollment,
        organizationId,
        target.offering.facilityId,
      );
      if (!staffMayTransfer) throw errors.protectedNotFound('offering');
    }
  }

  /**
   * Everything a transfer decision rests on, computed once for the preview and the commit:
   * eligibility, capacity (with the waitlist ahead, DEC-006), the price and the financial
   * consequence finance answers (DEC-009). `read` never writes; `commit` creates the target pools.
   */
  private async transferFacts(
    trx: Trx,
    organizationId: string,
    principal: Principal,
    row: EnrollmentRow,
    choice: TransferChoice,
    offeringSessions: readonly OfferingSession[],
    now: Date,
    mode: 'read' | 'commit',
  ) {
    const db: Reader = trx;
    const targetOfferingId = choice.targetOfferingId;
    const source = await this.evaluator.snapshot(trx, organizationId, row.offering_id, now);
    const target = await this.evaluator.snapshot(trx, organizationId, targetOfferingId, now);
    const person = await this.evaluator.participant(trx, organizationId, row.participant_person_id);
    const evaluation = await this.evaluator.evaluate(
      trx,
      organizationId,
      { snapshot: target, person, intent: row.intent },
      now,
    );
    // SPK-PAY-014 (PA-03; quality review M-2, M-8): the tier and days of the target, with the
    // rules of a basket line. An offering sold by tier is moved into under a tier (TIER_REQUIRED
    // names them); the uniform is decided where the enrollment is created (`assertComplete`).
    const selection = await this.extras.resolve(
      trx,
      organizationId,
      {
        offeringId: targetOfferingId,
        priceTierId: choice.priceTierId,
        selectedSessionIds: choice.selectedSessionIds,
        quantity: 1,
      },
      offeringSessions,
      { requireUniform: false, forTransfer: true },
    );
    const stored = {
      id: null,
      offering_id: target.offering.id,
      price_tier_id: selection.tier?.id ?? null,
      selected_session_ids: selection.selectedSessionIds,
      addons: [],
    };
    let targetPools: Array<
      Pick<PoolRow, 'unit' | 'constraint_kind' | 'capacity' | 'committed' | 'held'> & {
        id: string | null;
      }
    >;
    if (mode === 'commit') {
      // Quality review M-3: the place moves onto every pool a basket line with the same choices
      // would hold, the seat pool of each session attended included.
      const extra = await this.extras.selectionPools(
        trx,
        organizationId,
        stored,
        target,
        offeringSessions,
        principal,
      );
      const offeringPools = extra.replacesOfferingPools
        ? []
        : this.capacity.poolsForIntent(
            await this.capacity.ensurePoolsForOffering(trx, organizationId, target, principal),
            row.intent,
          );
      const extraPools: PoolRow[] = [];
      for (const poolId of extra.extraPoolIds) {
        const pool = await this.capacity.loadPool(trx, organizationId, poolId);
        if (pool) extraPools.push(pool);
      }
      targetPools = [...offeringPools, ...extraPools];
    } else {
      const requested = await this.extras.poolsOfRequest(db, organizationId, target, {
        offering_id: target.offering.id,
        intent: row.intent,
        price_tier_id: stored.price_tier_id,
        selected_session_ids: stored.selected_session_ids,
        requested_extras: null,
      });
      const offeringWide = new Set(
        this.capacity
          .poolsForIntent(
            await this.capacity.poolRowsForOffering(db, organizationId, target.offering.id),
            row.intent,
          )
          .map((p) => p.id),
      );
      const virtual =
        stored.selected_session_ids && requested.pools.every((p) => !offeringWide.has(p.id))
          ? []
          : (
              await this.capacity.previewPoolsForIntent(db, organizationId, target, row.intent)
            ).filter((p) => p.id === null);
      targetPools = [...requested.pools, ...virtual];
    }
    const released = await db
      .selectFrom('allocations')
      .innerJoin('capacity_pools', (join) =>
        join
          .onRef('capacity_pools.id', '=', 'allocations.pool_id')
          .onRef('capacity_pools.organization_id', '=', 'allocations.organization_id'),
      )
      .select([
        'allocations.pool_id as pool_id',
        'capacity_pools.unit as unit',
        'allocations.quantity as quantity',
      ])
      .where('allocations.organization_id', '=', organizationId)
      .where('allocations.enrollment_id', '=', row.id)
      .where('allocations.status', '=', 'active')
      .execute();
    // SPK-PAY-013, SPK-PAY-014, SPK-PAY-015 (quality review M-8): the target's price from the
    // facts a quote uses (the tier named, the participant's membership, the sessions still to
    // attend), never the rule's base price where the place is not a plain term price. It is
    // stored on the new enrollment, so a later cancellation is worked out on it.
    const targetPrice = await this.extras.priceSnapshot(
      trx,
      organizationId,
      {
        offering_id: target.offering.id,
        participant_person_id: row.participant_person_id,
        session_id: null,
        price_tier_id: stored.price_tier_id,
        selected_session_ids: stored.selected_session_ids,
      },
      now,
    );
    const fromPrice = this.priceOf(row);
    const consequence = await this.finance.transferConsequence(
      organizationId,
      {
        enrollmentId: row.id,
        participantPersonId: row.participant_person_id,
        fromOfferingId: row.offering_id,
        toOfferingId: target.offering.id,
        fromPrice,
        toPrice: priceOfSnapshot(targetPrice),
        at: now,
      },
      trx,
    );
    const required = targetPools.map((p) => ({
      poolId: p.id,
      unit: p.unit,
      constraintKind: p.constraint_kind,
      available: p.capacity - p.committed - p.held,
    }));
    // DEC-006 (proposed `waitlistFirst`): a transfer does not skip people waiting for the target.
    const waitlistAhead = this.evaluator.configuration.waitlistFirst
      ? await this.extras.waitingAhead(
          db,
          organizationId,
          target,
          row.participant_person_id,
          targetPools.flatMap((p) => (p.id ? [p.id] : [])),
        )
      : 0;
    const preview: TransferPreview = {
      enrollmentId: row.id,
      existing: this.participation(
        source,
        fromPrice ? (row.price_snapshot as unknown as PriceSnapshot) : null,
      ),
      proposed: this.participation(target, targetPrice),
      affectedDates: {
        existingRange: { startsOn: source.offering.startsOn, endsOn: source.offering.endsOn },
        proposedRange: { startsOn: target.offering.startsOn, endsOn: target.offering.endsOn },
        overlapping:
          source.offering.startsOn <= target.offering.endsOn &&
          target.offering.startsOn <= source.offering.endsOn,
      },
      capacity: {
        released: released.map((r) => ({ poolId: r.pool_id, unit: r.unit })),
        required,
        waitlistAhead,
        sufficient: waitlistAhead === 0 && required.every((r) => r.available >= 1),
      },
      eligibility: evaluation.result,
      financialConsequence: consequence,
      requiredApproval: evaluation.requiresApproval,
      committed: false,
      newEnrollment: null,
      previousEnrollment: null,
    };
    return {
      preview,
      target,
      evaluation,
      targetPools,
      targetPrice,
      consequence,
      waitlistAhead,
      selection,
    };
  }

  /**
   * ENR-03 (SPK-REG-010, §4.9, §4.11): a refund, credit or charge is committed only as the customer
   * accepted it. The consequence was recomputed in the command's transaction; when it is not
   * `none`, the accepted one must be present and equal in kind, amount and currency, or nothing is
   * committed and the caller gets the current consequence to review again.
   */
  private assertConsequenceAccepted(
    consequence: FinancialConsequence,
    accepted: AcceptedConsequence | undefined,
  ): void {
    if (consequence.kind === 'none') return;
    if (!accepted) {
      throw errors.resourceConflict(
        'Review and accept the financial consequence before committing.',
        { code: 'CONSEQUENCE_ACCEPTANCE_REQUIRED', consequence },
      );
    }
    if (
      accepted.kind !== consequence.kind ||
      accepted.amountMinor !== consequence.amountMinor ||
      accepted.currency !== consequence.currency
    ) {
      throw errors.resourceConflict(
        'The financial consequence changed since it was previewed; review and accept it again.',
        { code: 'CONSEQUENCE_CHANGED', consequence },
      );
    }
  }

  async transfer(
    principal: Principal,
    id: string,
    input: TransferEnrollmentInput,
    correlationId: string | null,
  ): Promise<TransferPreview> {
    const organizationId = organizationOf(principal);
    const now = this.clock.now();
    // SPK-PAY-014: the target's sessions, for a day selection; read before the transaction and
    // only while `price_tiers_addons` is on.
    const offeringSessions = await this.extras.sessionsBefore(
      organizationId,
      input.targetOfferingId,
    );
    return this.uow.run(async ({ trx }) => {
      const row = await this.load(trx, organizationId, id, input.commit);
      if (!row) throw errors.protectedNotFound('enrollment');
      await this.requireTransferAuthority(
        principal,
        organizationId,
        row,
        input.targetOfferingId,
        trx,
      );
      assertExpectedRevision(input.expectedRevision, row.revision);
      const facts = await this.transferFacts(
        trx,
        organizationId,
        principal,
        row,
        input,
        offeringSessions,
        now,
        input.commit ? 'commit' : 'read',
      );
      const { preview, target, evaluation, targetPrice, consequence, waitlistAhead, selection } =
        facts;
      // Deprecated (ENR-03): `commit: false` still previews; GET .../transfer-preview is read-only.
      if (!input.commit) return preview;
      const targetPools = facts.targetPools.filter(
        (p): p is (typeof facts.targetPools)[number] & { id: string } => p.id !== null,
      );

      // ---- commit -------------------------------------------------------------------------
      const transferredStatus = EnrollmentMachine.next(row.status, 'transfer');
      if (!evaluation.result.eligible) {
        throw errors.eligibility('The participant is not eligible for the target offering.', {
          reasons: evaluation.result.reasons,
          alternatives: evaluation.result.alternatives,
        });
      }
      const missing = missingAcknowledgments(evaluation.result);
      if (missing.length > 0) {
        throw errors.missingAcknowledgment(
          'Required forms of the target offering are not acknowledged.',
          {
            policyVersionIds: missing,
          },
        );
      }
      // R3-TRACE-A-02 (SPK-REG-009): the transfer is staff-assisted only for a staff role that may
      // transfer at both offerings' facilities; a staff member moving their own child through
      // `register` is a customer here.
      const staffTransfer = await this.scope.actsAsStaff(
        principal,
        EnrollmentActions.transferEnrollment,
        organizationId,
        await this.scope.facilitiesOf(organizationId, [row.offering_id, target.offering.id], trx),
      );
      // SPK-REG-007, SPK-REG-010, §2.1: a required approval is the human review the registration
      // path reserves for `enrollment.review_application` (program administration). Committing the
      // transfer is that decision only for a staff role that holds it at the target offering's
      // facility, on top of transferring on its role; desk staff, like a family (or a staff member
      // acting for their own child), get APPROVAL_REQUIRED and ask an approver.
      const approvedBy =
        evaluation.requiresApproval &&
        staffTransfer &&
        (await this.scope.actsAsStaff(
          principal,
          EnrollmentActions.reviewApplication,
          organizationId,
          target.offering.facilityId,
        ))
          ? principal
          : null;
      if (evaluation.requiresApproval && !approvedBy) {
        throw errors.resourceConflict(
          'The target offering requires approval by program administration; ask an approver to transfer.',
          {
            code: 'APPROVAL_REQUIRED',
            action: EnrollmentActions.reviewApplication.id,
          },
        );
      }
      if (waitlistAhead > 0) {
        throw errors.capacityUnavailable(
          'Places of the target offering are offered to its waitlist first.',
          { offeringId: target.offering.id, waitlistFirst: true, waitlistAhead },
        );
      }
      this.assertConsequenceAccepted(consequence, input.acceptedConsequence);
      const operationId = await this.operations.create(trx, {
        organizationId,
        kind: 'enrollment.transfer',
        requestedBy: principal,
        correlationId,
        input: { enrollmentId: id, targetOfferingId: target.offering.id },
        status: 'running',
      });
      const equivalence = this.evaluator.equivalence(target, row.participant_person_id);
      // The new record starts without its equivalence key so a program-scoped key can move from the
      // old enrollment (released below) to the new one without tripping the active-entitlement index.
      const created = await this.createPending(trx, organizationId, {
        offeringId: target.offering.id,
        participantPersonId: row.participant_person_id,
        intent: row.intent,
        entitlementDefinitionId: target.entitlementDefinition?.id ?? null,
        equivalenceKey: null,
        payerPersonId: row.payer_person_id,
        actor: principal,
        actingAsStaff: staffTransfer,
        sourceApplicationId: row.source_application_id,
        // The tier and days named for the target: what the place attends and was priced under.
        priceTierId: selection.tier?.id ?? null,
        selectedSessionIds: selection.selectedSessionIds,
        priceSnapshot: targetPrice,
        policyReferences: this.evaluator.policyReferences(target, evaluation.approvalPolicy),
        eligibilityResult: evaluation.result,
        correlationId,
      });
      const freed = await this.capacity.releaseAllocationsFor(
        trx,
        organizationId,
        { enrollmentId: id },
        'transferred',
      );
      await trx
        .updateTable('enrollments')
        .set({
          status: transferredStatus,
          transferred_at: now,
          transferred_to_enrollment_id: created.id,
          // SPK-REG-010, §4.7 invariant 12: the accepted refund, credit or charge is a recorded fact.
          transfer_consequence: json(consequence),
          last_operation_id: operationId,
          revision: row.revision + 1,
        })
        .where('organization_id', '=', organizationId)
        .where('id', '=', id)
        .where('revision', '=', row.revision)
        .execute();
      await this.capacity.acquireCommitted(
        trx,
        organizationId,
        targetPools.map((p) => ({ poolId: p.id, quantity: 1 })),
        { enrollmentId: created.id },
      );
      try {
        await trx
          .updateTable('enrollments')
          .set({
            status: EnrollmentMachine.next(created.status, 'confirm'),
            confirmed_at: now,
            equivalence_key: equivalence,
            transferred_from_enrollment_id: id,
            order_ref: row.order_ref,
            last_operation_id: operationId,
            revision: created.revision + 1,
          })
          .where('organization_id', '=', organizationId)
          .where('id', '=', created.id)
          .where('revision', '=', created.revision)
          .execute();
      } catch (error) {
        throw this.mapDuplicate(error, row.participant_person_id, target.offering.id);
      }
      await this.audit.record(trx, {
        organizationId,
        actor: principal,
        action: EnrollmentActions.transferEnrollment.id,
        targetType: 'enrollment',
        targetId: id,
        beforeRevision: row.revision,
        afterRevision: row.revision + 1,
        reason: input.reason ?? null,
        correlationId,
        operationId,
        details: {
          toEnrollmentId: created.id,
          toOfferingId: target.offering.id,
          consequence,
          consequenceAccepted: consequence.kind !== 'none',
          acceptedConsequence: input.acceptedConsequence ?? null,
          // SPK-REG-007: who gave the required approval this transfer stands on.
          approvalRequired: evaluation.requiresApproval,
          approvedBy: approvedBy
            ? {
                personId: approvedBy.personId,
                actorLabel: approvedBy.actorLabel,
                staffRoles: [...approvedBy.staffRoles],
                action: EnrollmentActions.reviewApplication.id,
              }
            : null,
        },
      });
      await this.audit.record(trx, {
        organizationId,
        actor: principal,
        action: EnrollmentActions.transferEnrollment.id,
        targetType: 'enrollment',
        targetId: created.id,
        afterRevision: created.revision + 1,
        correlationId,
        operationId,
        details: {
          fromEnrollmentId: id,
          fromOfferingId: row.offering_id,
          // Quality review M-8: the price the place was moved in at, stored on the enrollment.
          priceBasis: targetPrice
            ? {
                priceRuleId: targetPrice.priceRuleId,
                unitPriceMinor: priceOfSnapshot(targetPrice)?.amountMinor ?? null,
                currency: targetPrice.currency,
                priceTierId: selection.tier?.id ?? null,
                selectedSessionIds: selection.selectedSessionIds,
                estimate: targetPrice.estimate ?? null,
              }
            : null,
        },
      });
      await this.outbox.enqueue(trx, EnrollmentEvents.enrollmentTransferred, {
        organizationId,
        aggregateType: 'enrollment',
        aggregateId: id,
        correlationId,
        operationId,
        payload: {
          organizationId,
          fromEnrollmentId: id,
          toEnrollmentId: created.id,
          fromOfferingId: row.offering_id,
          toOfferingId: target.offering.id,
          participantPersonId: row.participant_person_id,
          financialConsequence: consequence,
        },
      });
      if (consequence.kind !== 'none') {
        // §4.7 invariant 12, §4.12: the money side of the transfer has an owner. How finance settles
        // it (an obligation, a credit or a refund, or keeping the new place pending until paid) is
        // DEC-009 (pending); until then finance resolves it from this follow-up.
        await this.exceptions.raise(trx, {
          organizationId,
          category: 'enrollment.transfer_consequence_pending',
          severity: 'warning',
          title:
            consequence.amountMinor === null
              ? 'Registration changed: decide what the family pays or gets back'
              : `Transfer accepted with a ${consequence.kind} of ${consequenceAmount(consequence.amountMinor, consequence.currency)} to settle`,
          affectedType: 'enrollment',
          affectedId: id,
          ownerQueue: 'finance_operator',
          dedupeKey: `transfer_consequence:${id}`,
          details: {
            consequence,
            fromEnrollmentId: id,
            toEnrollmentId: created.id,
            orderRef: row.order_ref,
            payerPersonId: row.payer_person_id,
            operationId,
          },
        });
      }
      await this.capacity.enqueueCapacityReleased(
        trx,
        organizationId,
        freed,
        'enrollment_transferred',
        correlationId,
      );
      await this.operations.transition(trx, operationId, 'succeeded', {
        result: {
          fromEnrollmentId: id,
          toEnrollmentId: created.id,
          financialConsequence: consequence,
        },
      });
      const previous = await this.load(trx, organizationId, id);
      const next = await this.load(trx, organizationId, created.id);
      if (!previous || !next) throw errors.internal('enrollment vanished');
      return {
        ...preview,
        committed: true,
        previousEnrollment: redactEnrollment(
          viewerOf(principal, staffTransfer),
          toEnrollment(previous),
        ),
        newEnrollment: redactEnrollment(viewerOf(principal, staffTransfer), toEnrollment(next)),
      };
    });
  }

  private participation(
    snapshot: OfferingSnapshot,
    price: PriceSnapshot | null,
  ): TransferPreview['existing'] {
    return {
      offeringId: snapshot.offering.id,
      offeringName: snapshot.offering.name,
      startsOn: snapshot.offering.startsOn,
      endsOn: snapshot.offering.endsOn,
      entitlementDefinitionId: snapshot.entitlementDefinition?.id ?? null,
      price,
    };
  }

  private priceOf(row: EnrollmentRow): { amountMinor: number; currency: string } | null {
    return priceOfSnapshot(row.price_snapshot as unknown as PriceSnapshot | null);
  }
}

/** A transfer's target: the offering, and the tier and days where it is sold by tier. */
export type TransferChoice = Pick<
  TransferEnrollmentInput,
  'targetOfferingId' | 'priceTierId' | 'selectedSessionIds'
>;

/**
 * What a place costs, from the price snapshot its enrollment stores (SPK-PAY-013, SPK-PAY-014,
 * SPK-PAY-015): where the place is not a plain term price, the unit price worked out from the
 * tier, the member price and the sessions counted (recorded at the hold, or at the transfer that
 * created the enrollment), not the rule's base price. Finance still prefers what its own order
 * line charged.
 */
export function priceOfSnapshot(
  snapshot: PriceSnapshot | null,
): { amountMinor: number; currency: string } | null {
  if (!snapshot || typeof snapshot.basePriceMinor !== 'number' || !snapshot.currency) return null;
  const amountMinor =
    typeof snapshot.estimate?.unitPriceMinor === 'number'
      ? snapshot.estimate.unitPriceMinor
      : snapshot.basePriceMinor;
  return { amountMinor, currency: snapshot.currency };
}
