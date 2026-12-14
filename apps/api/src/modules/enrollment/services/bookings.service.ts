import { Inject, Injectable } from '@nestjs/common';
import {
  DomainError,
  errors,
  newId,
  type ApproveBookingInput,
  type Booking,
  type BookingAvailability,
  type BookingAvailabilityQuery,
  type CancelBookingInput,
  type CapabilityId,
  type CreateBookingInput,
  type DeclineBookingInput,
  type EligibilityResult,
  type Event as SchedulingEvent,
  type ListBookingsQuery,
  type ListMyBookingsQuery,
  type Page,
  type PartyCommitment,
  type PolicyVersion,
  type Principal,
  type Restriction,
  type StaffRole,
} from '@sportspark/contracts';
import { json, type BookingsTable, type Db } from '@sportspark/db';
import type { Selectable } from 'kysely';
import { sql } from 'kysely';
import {
  AuditWriter,
  AuthorizationService,
  CLOCK,
  CapabilityService,
  DATABASE,
  FacilityDirectory,
  OperationalExceptions,
  Outbox,
  UnitOfWork,
  assertExpectedRevision,
  type Clock,
  type Trx,
} from '../../../kernel';
import {
  OFFERING_LOOKUP_PORT,
  POLICY_PORT,
  type OfferingLookupPort,
  type OfferingSnapshot,
  type PolicyPort,
} from '../../catalog';
import {
  ASSET_DIRECTORY_PORT,
  OPERATING_STATUS_PORT,
  type AssetDirectoryEntry,
  type AssetDirectoryPort,
  type OperatingStatusPort,
} from '../../facilities';
import type { PersonSummary } from '../../identity';
import {
  AVAILABILITY_PORT,
  EVENT_SCHEDULING_PORT,
  ResourcesService,
  SlotHoldsService,
  localDateOf,
  localTimeOf,
  materializeOccurrences,
  type AvailabilityPort,
  type EventSchedulingPort,
} from '../../scheduling';
import {
  ASSIGNMENT_COVERAGE_PORT,
  WORKFORCE_STAFFING_PORT,
  type AssignmentCoveragePort,
  type WorkforceStaffingPort,
} from '../../workforce';
import { EnrollmentActions } from '../enrollment.actions';
import { EnrollmentPackageGEvents } from '../enrollment.events';
import type { BookingOfPeriod, BookingQueryPort } from '../enrollment.ports';
import {
  actorSnapshot,
  beforeCursor,
  cursorAt,
  decodeCreatedCursor,
  enrollmentSystem,
  iso,
  keysetPage,
  minutesFrom,
  organizationOf,
  registrantSnapshot,
  type Reader,
  requireOverNamedPersons,
} from '../enrollment.shared';
import { BookingMachine, type BookingEvent } from '../enrollment.state-machines';
import { missingAcknowledgments } from '../eligibility/registration-eligibility';
import {
  bookingTermsContent,
  typedScope,
  type BookingTermsContent,
  type PartyPackageScope,
  type RentalResourceScope,
  type StaffingRequirement,
} from '../package-g/scopes';
import { BasketsService } from './baskets.service';
import { CapacityService } from './capacity.service';
import { CustomerScope } from './customer-scope';
import { EnrollmentsService } from './enrollments.service';
import { EnrollmentFacilityScope } from './facility-scope';
import { RegistrationEvaluator, type Evaluation } from './registration-evaluator';

export type BookingRow = Selectable<BookingsTable>;
type BookingKind = BookingRow['kind'];

/**
 * One stored occurrence. A booking written at request or creation stores its times; once it has
 * followed its scheduling events (ASYNC-01) each occurrence also names its event and the resources
 * scheduling holds for it, which can differ per occurrence after a relocation (SPK-SCHED-009).
 */
type StoredOccurrence = { start: string; end: string; eventId?: string; resourceIds?: string[] };

/** Everything a booking reserves, derived from the offering's definition, terms and the request. */
interface BookingPlan {
  kind: BookingKind;
  snapshot: OfferingSnapshot;
  terms: PolicyVersion;
  content: BookingTermsContent;
  timezone: string;
  occurrences: Array<{ start: Date; end: Date }>;
  recurrence: { interval: number; byWeekday?: number[]; count: number } | null;
  durationMinutes: number;
  resourceIds: string[];
  equipmentAssetIds: string[];
  guestCount: number | null;
  staffing: StaffingRequirement[];
}

const SOURCE_TYPE = 'enrollment.booking';
/** The far end of the window asked for when every active restriction of a facility is needed. */
const OPEN_END = '9999-12-31T00:00:00.000Z';

/** What facilities says now about the assets a booking commits (SPK-COND-003, SPK-FAC-003). */
interface EquipmentFacts {
  described: Map<string, AssetDirectoryEntry>;
  /** The facility's active restrictions that name one of the assets. */
  restrictions: Restriction[];
}

/**
 * One reason an asset cannot serve a booking's occurrences: an active restriction (its id), or the
 * asset's own state (`unknown`, `other_facility`, `out_of_service`, `retired`, or `restricted`
 * with no restriction naming it).
 */
type EquipmentCause = { assetId: string; occurrences: Array<{ start: Date; end: Date }> } & (
  | { restrictionId: string; state: null; restriction: Restriction }
  | { restrictionId: null; state: string; restriction: null }
);

/** The booking states whose equipment is still to be used (re-checked by the lifecycle job). */
const EQUIPMENT_LIVE: ReadonlyArray<BookingRow['status']> = ['held', 'awaiting_staff', 'confirmed'];
const EQUIPMENT_UNAVAILABLE = 'enrollment.booking_equipment_unavailable';
/** The resolution the lifecycle job records when the cause is gone (not a person's decision). */
const EQUIPMENT_USABLE_AGAIN = 'equipment_usable_again';

function equipmentKey(bookingId: string, cause: EquipmentCause): string {
  return cause.restrictionId
    ? `booking_equipment_unavailable:${bookingId}:restriction:${cause.restrictionId}`
    : `booking_equipment_unavailable:${bookingId}:asset:${cause.assetId}:${cause.state}`;
}

function capabilityOf(kind: BookingKind): CapabilityId {
  return kind === 'rental' ? 'rentals' : 'parties';
}

function isParty(scope: PartyPackageScope | RentalResourceScope): scope is PartyPackageScope {
  return 'guestLimit' in scope;
}

function bookingScope(
  snapshot: OfferingSnapshot,
  kind: BookingKind,
): PartyPackageScope | RentalResourceScope | null {
  return kind === 'rental'
    ? typedScope(snapshot, 'rental_resource')
    : typedScope(snapshot, 'party_package');
}

function bookingKindOf(offeringKind: string): BookingKind | null {
  if (offeringKind === 'rental') return 'rental';
  if (offeringKind === 'party') return 'party';
  return null;
}

/**
 * Rentals and parties (ENR-13; §3.16 Rentals and Parties rows, SPK-COND-003, SPK-REG-001,
 * SPK-REG-007). A booking reserves its space through scheduling events (the physical guarantee is
 * scheduling's exclusion constraint), declares its mandatory staff on every event through
 * workforce, and is paid through an ordinary basket line, server-owned hold and enrollment. In
 * instant mode all of that happens in one unit of work, so a slot that is taken writes nothing; in
 * request mode (DEC-029, POL-005) nothing is reserved until a scheduler approves. A paid booking
 * is confirmed only when every mandatory staff slot is covered, otherwise it waits in
 * `awaiting_staff` with an exception for the scheduler queue. Creating and approving need the
 * `rentals` or `parties` switch (DEC-016, DEC-076, DEC-077); decline, cancellation, expiry,
 * staffing, completion and payment outcomes never check it. Implements BOOKING_QUERY_PORT (IF-36).
 */
@Injectable()
export class BookingsService implements BookingQueryPort {
  constructor(
    @Inject(DATABASE) private readonly db: Db,
    @Inject(CLOCK) private readonly clock: Clock,
    @Inject(OFFERING_LOOKUP_PORT) private readonly offerings: OfferingLookupPort,
    @Inject(POLICY_PORT) private readonly policies: PolicyPort,
    @Inject(EVENT_SCHEDULING_PORT) private readonly events: EventSchedulingPort,
    @Inject(AVAILABILITY_PORT) private readonly availability: AvailabilityPort,
    @Inject(WORKFORCE_STAFFING_PORT) private readonly staffing: WorkforceStaffingPort,
    @Inject(ASSIGNMENT_COVERAGE_PORT) private readonly coverage: AssignmentCoveragePort,
    @Inject(ASSET_DIRECTORY_PORT) private readonly assets: AssetDirectoryPort,
    @Inject(OPERATING_STATUS_PORT) private readonly operatingStatus: OperatingStatusPort,
    private readonly uow: UnitOfWork,
    private readonly authorization: AuthorizationService,
    private readonly audit: AuditWriter,
    private readonly outbox: Outbox,
    private readonly capabilities: CapabilityService,
    private readonly facilities: FacilityDirectory,
    private readonly exceptions: OperationalExceptions,
    private readonly resources: ResourcesService,
    private readonly evaluator: RegistrationEvaluator,
    private readonly baskets: BasketsService,
    private readonly capacity: CapacityService,
    private readonly enrollments: EnrollmentsService,
    private readonly scope: EnrollmentFacilityScope,
    private readonly customers: CustomerScope,
    private readonly slotHolds: SlotHoldsService,
  ) {}

  private system(organizationId: string): Principal {
    return enrollmentSystem(organizationId, SOURCE_TYPE);
  }

  /** A resource's name for display (null when scheduling no longer knows it). */
  private async resourceName(system: Principal, resourceId: string): Promise<string | null> {
    try {
      return (await this.resources.getResource(system, resourceId)).name;
    } catch {
      return null;
    }
  }

  async load(
    db: Reader,
    organizationId: string,
    id: string,
    forUpdate = false,
  ): Promise<BookingRow | undefined> {
    let q = db
      .selectFrom('bookings')
      .selectAll()
      .where('organization_id', '=', organizationId)
      .where('id', '=', id);
    if (forUpdate) q = q.forUpdate();
    return q.executeTakeFirst();
  }

  // -------------------------------------------------------------------------------------------
  // Planning (validation shared by create and approve)
  // -------------------------------------------------------------------------------------------

  private async zone(organizationId: string, facilityId: string, trx?: Trx): Promise<string> {
    const zone = (await this.facilities.describe(organizationId, [facilityId], trx)).get(
      facilityId,
    )?.timezone;
    if (!zone) throw errors.notFound('facility', facilityId);
    return zone;
  }

  private async plan(
    trx: Trx,
    organizationId: string,
    snapshot: OfferingSnapshot,
    terms: PolicyVersion | null,
    request: {
      start: Date;
      end: Date | null;
      recurrence: BookingPlan['recurrence'];
      resourceIds: string[];
      guestCount: number | null;
    },
  ): Promise<BookingPlan> {
    const kind = bookingKindOf(snapshot.offering.kind);
    if (!kind) {
      throw errors.validation('Bookings are for rental and party offerings.', {
        path: 'offeringId',
      });
    }
    const content = bookingTermsContent(terms);
    if (!terms || !content) {
      // IF-23, POL-040: no approved booking terms, no booking (nothing is assumed).
      throw errors.resourceConflict('This offering has no approved booking terms.', {
        code: 'BOOKING_TERMS_REQUIRED',
      });
    }
    const scope = bookingScope(snapshot, kind);
    if (!scope) {
      throw errors.resourceConflict('What this offering reserves cannot be read.', {
        code: 'BOOKING_DEFINITION_INVALID',
      });
    }
    const resourceIds = [...new Set(request.resourceIds)];
    if (
      resourceIds.length !== request.resourceIds.length ||
      resourceIds.length !== scope.resources.count ||
      resourceIds.some((id) => !scope.resources.resourceIds.includes(id))
    ) {
      throw errors.validation(
        `Choose exactly ${scope.resources.count} of the offering's resources.`,
        {
          code: 'RESOURCES_NOT_ALLOWED',
          path: 'resourceIds',
          allowedResourceIds: scope.resources.resourceIds,
          count: scope.resources.count,
        },
      );
    }
    let durationMinutes: number;
    let guestCount: number | null = null;
    let equipmentAssetIds: string[] = [];
    if (isParty(scope)) {
      durationMinutes = scope.durationMinutes;
      if (request.recurrence) {
        throw errors.validation('A party is one occurrence.', { path: 'recurrence' });
      }
      if (
        request.end &&
        request.end.getTime() !== request.start.getTime() + durationMinutes * 60_000
      ) {
        throw errors.validation(`A party of this package lasts ${durationMinutes} minutes.`, {
          path: 'end',
        });
      }
      if (request.guestCount === null) {
        throw errors.validation('A party states its number of guests.', { path: 'guestCount' });
      }
      if (request.guestCount > scope.guestLimit) {
        throw errors.validation(`This package takes at most ${scope.guestLimit} guests.`, {
          code: 'GUEST_LIMIT_EXCEEDED',
          path: 'guestCount',
        });
      }
      guestCount = request.guestCount;
      equipmentAssetIds = scope.equipmentAssetIds;
    } else {
      if (!request.end) throw errors.validation('A rental states its end.', { path: 'end' });
      if (request.guestCount !== null) {
        throw errors.validation('Guests are counted for parties only.', { path: 'guestCount' });
      }
      durationMinutes = Math.round((request.end.getTime() - request.start.getTime()) / 60_000);
      if (durationMinutes <= 0) {
        throw errors.validation('A booking ends after it starts.', { path: 'end' });
      }
    }
    const now = this.clock.now();
    if (request.start.getTime() <= now.getTime()) {
      throw errors.validation('A booking starts in the future.', { path: 'start' });
    }
    const timezone = await this.zone(organizationId, snapshot.offering.facilityId, trx);
    const occurrences = request.recurrence
      ? materializeOccurrences(
          {
            frequency: 'weekly',
            interval: request.recurrence.interval,
            byWeekday: request.recurrence.byWeekday,
            startDate: localDateOf(timezone, request.start),
            count: request.recurrence.count,
          },
          {
            localStartTime: localTimeOf(timezone, request.start),
            durationMinutes,
            timezone,
            maxOccurrences: 52,
          },
        ).map((o) => ({ start: o.start, end: o.end }))
      : [
          {
            start: request.start,
            end: new Date(request.start.getTime() + durationMinutes * 60_000),
          },
        ];
    if (occurrences.length === 0) {
      throw errors.validation('The recurrence has no occurrence.', { path: 'recurrence' });
    }
    if (equipmentAssetIds.length > 0) {
      const unusable = await this.unusableEquipment(
        trx,
        organizationId,
        snapshot.offering.facilityId,
        equipmentAssetIds,
        occurrences,
      );
      if (unusable.length > 0) {
        throw errors.resourceConflict('Equipment this booking needs is not available.', {
          code: 'EQUIPMENT_UNAVAILABLE',
          assetIds: unusable,
        });
      }
    }
    return {
      kind,
      snapshot,
      terms,
      content,
      timezone,
      occurrences,
      recurrence: request.recurrence,
      durationMinutes,
      resourceIds,
      equipmentAssetIds,
      guestCount,
      staffing: scope.staffing,
    };
  }

  /**
   * The equipment the booking cannot use at its occurrences (SPK-COND-003, SPK-FAC-003,
   * SPK-FAC-004; R4-MODULE-BOUNDARIES-02). ASSET_DIRECTORY_PORT answers for the clock instant:
   * its `usable` (and the asset's `restricted` status) is set when a restriction is approved,
   * whatever the restriction's window, so it cannot decide an occurrence weeks away. The asset's
   * status rules out what is retired, out of service, unknown or at another facility; the
   * restrictions themselves (OPERATING_STATUS_PORT, active restrictions of the facility naming the
   * asset) decide the occurrences:
   *
   * - a restriction blocks every occurrence that overlaps its window;
   * - one whose window has already ended without an authorized release keeps the asset out of
   *   service (SPK-FAC-004), so it blocks every occurrence after its start;
   * - an asset in `restricted` that no active restriction names was restricted without a window
   *   and stays unusable until it is returned to service.
   *
   * A restriction whose window lies entirely before or after the occurrences no longer refuses the
   * booking (a preventive schedule's future windows refused every date before). A booking accepted
   * this way is re-checked by the lifecycle job (`recheckEquipment`) once facilities says otherwise.
   */
  private async unusableEquipment(
    trx: Trx,
    organizationId: string,
    facilityId: string,
    assetIds: string[],
    occurrences: Array<{ start: Date; end: Date }>,
  ): Promise<string[]> {
    const facts = await this.equipmentFacts(trx, organizationId, facilityId, assetIds);
    const blocked = new Set(
      this.equipmentCauses(
        facts,
        facilityId,
        assetIds,
        occurrences,
        this.clock.now().getTime(),
      ).map((c) => c.assetId),
    );
    return assetIds.filter((id) => blocked.has(id));
  }

  /** The assets as facilities describes them and the active restrictions naming them. */
  private async equipmentFacts(
    trx: Trx,
    organizationId: string,
    facilityId: string,
    assetIds: readonly string[],
  ): Promise<EquipmentFacts> {
    const described = await this.assets.describe(organizationId, assetIds, trx);
    const candidates = new Set(
      assetIds.filter((id) => {
        const asset = described.get(id);
        return (
          !!asset &&
          asset.facilityId === facilityId &&
          (asset.status === 'in_service' || asset.status === 'restricted')
        );
      }),
    );
    if (candidates.size === 0) return { described, restrictions: [] };
    const restrictions = (
      await this.operatingStatus.activeRestrictions(this.system(organizationId), facilityId, {
        start: new Date(0).toISOString(),
        end: OPEN_END,
      })
    ).filter((r) => r.assetId !== null && candidates.has(r.assetId));
    return { described, restrictions };
  }

  /** Why each asset cannot serve the occurrences (the rules of `unusableEquipment`), at `now`. */
  private equipmentCauses(
    facts: EquipmentFacts,
    facilityId: string,
    assetIds: readonly string[],
    occurrences: ReadonlyArray<{ start: Date; end: Date }>,
    now: number,
  ): EquipmentCause[] {
    const causes: EquipmentCause[] = [];
    const ownState = (assetId: string, state: string): EquipmentCause => ({
      assetId,
      occurrences: [...occurrences],
      restrictionId: null,
      state,
      restriction: null,
    });
    for (const assetId of new Set(assetIds)) {
      const asset = facts.described.get(assetId);
      if (!asset) {
        causes.push(ownState(assetId, 'unknown'));
        continue;
      }
      if (asset.facilityId !== facilityId) {
        causes.push(ownState(assetId, 'other_facility'));
        continue;
      }
      if (asset.status !== 'in_service' && asset.status !== 'restricted') {
        causes.push(ownState(assetId, asset.status));
        continue;
      }
      const own = facts.restrictions.filter((r) => r.assetId === assetId);
      if (own.length === 0) {
        if (asset.status === 'restricted') causes.push(ownState(assetId, 'restricted'));
        continue;
      }
      for (const restriction of own) {
        const from = Date.parse(restriction.interval.start);
        const to = Date.parse(restriction.interval.end);
        const met = occurrences.filter(
          (o) => from < o.end.getTime() && (to <= now || o.start.getTime() < to),
        );
        if (met.length > 0) {
          causes.push({
            assetId,
            occurrences: met,
            restrictionId: restriction.id,
            state: null,
            restriction,
          });
        }
      }
    }
    return causes;
  }

  private assertBookable(result: EligibilityResult, personId: string): void {
    if (!result.eligible) {
      throw errors.eligibility('The booker is not eligible for this offering.', {
        participantPersonId: personId,
        reasons: result.reasons,
        alternatives: result.alternatives,
      });
    }
    const missing = missingAcknowledgments(result);
    if (missing.length > 0) {
      throw errors.missingAcknowledgment('Required forms must be acknowledged before booking.', {
        participantPersonId: personId,
        policyVersionIds: missing,
      });
    }
  }

  private intentOf(kind: BookingKind) {
    return kind === 'rental' ? ('rental_request' as const) : ('party_request' as const);
  }

  /**
   * Read-only conflict detection for request mode: every resource free at every occurrence.
   *
   * R4-MODULE-BOUNDARIES-01 (DEC-029/POL-005, SPK-SCHED-003): the port is asked about the
   * occurrence itself. AVAILABILITY_PORT answers scheduled intervals (buffers excluded) and adds the
   * setup and cleanup buffers outside the window it is given, the way `bookingAvailability` calls
   * it; its candidate starts lie on the facility's step grid from the window start, so a window
   * widened by the buffers missed the occurrence start whenever setup was not a multiple of the
   * step. With the window equal to the occurrence the only candidate is the occurrence itself,
   * whatever the step, and its elapsed length is the duration asked for.
   */
  private async conflictsOf(
    organizationId: string,
    plan: BookingPlan,
  ): Promise<Array<{ occurrenceStart: string; resourceId: string }>> {
    const system = this.system(organizationId);
    const conflicts: Array<{ occurrenceStart: string; resourceId: string }> = [];
    for (const occurrence of plan.occurrences) {
      const elapsedMinutes = Math.round(
        (occurrence.end.getTime() - occurrence.start.getTime()) / 60_000,
      );
      for (const resourceId of plan.resourceIds) {
        const free = await this.availability.findAvailableSlots(system, {
          resourceId,
          interval: { start: occurrence.start.toISOString(), end: occurrence.end.toISOString() },
          durationMinutes: elapsedMinutes,
          setupMinutes: plan.content.setupMinutes,
          cleanupMinutes: plan.content.cleanupMinutes,
        });
        if (!free.some((slot) => new Date(slot.start).getTime() === occurrence.start.getTime())) {
          conflicts.push({ occurrenceStart: occurrence.start.toISOString(), resourceId });
        }
      }
    }
    return conflicts;
  }

  /**
   * The instant steps (create, or approval of a request): the events (one, or the weekly series;
   * all conflicts first, nothing written), staffing on every event, the basket line and its hold.
   */
  private async reserve(
    trx: Trx,
    organizationId: string,
    bookingId: string,
    plan: BookingPlan,
    booker: PersonSummary,
    evaluation: Evaluation,
    actor: Principal,
    /** R3-TRACE-A-02 (SPK-REG-009): the actor acts on a staff role (`actsAsStaff`). */
    actingAsStaff: boolean,
    existingBasketId: string | null,
    correlationId: string | null,
  ) {
    const system = this.system(organizationId);
    const title = plan.snapshot.offering.name;
    const commitments: PartyCommitment[] = plan.equipmentAssetIds.map((assetId) => ({
      partyType: 'equipment',
      partyId: assetId,
      role: 'equipment',
    }));
    let eventIds: string[];
    let seriesId: string | null = null;
    if (plan.recurrence) {
      const first = plan.occurrences[0]!;
      const series = await this.events.createEventSeries(system, {
        kind: plan.kind,
        title,
        facilityId: plan.snapshot.offering.facilityId,
        resourceIds: plan.resourceIds,
        recurrence: {
          frequency: 'weekly',
          interval: plan.recurrence.interval,
          byWeekday: plan.recurrence.byWeekday,
          startDate: localDateOf(plan.timezone, first.start),
          count: plan.recurrence.count,
        },
        localStartTime: localTimeOf(plan.timezone, first.start),
        durationMinutes: plan.durationMinutes,
        setupMinutes: plan.content.setupMinutes,
        cleanupMinutes: plan.content.cleanupMinutes,
        commitments,
        sourceType: SOURCE_TYPE,
        sourceId: bookingId,
        correlationId,
      });
      eventIds = series.eventIds;
      seriesId = series.seriesId;
    } else {
      const occurrence = plan.occurrences[0]!;
      const event = await this.events.createEvent(system, {
        facilityId: plan.snapshot.offering.facilityId,
        kind: plan.kind,
        title,
        scheduledStart: occurrence.start.toISOString(),
        scheduledEnd: occurrence.end.toISOString(),
        setupMinutes: plan.content.setupMinutes,
        cleanupMinutes: plan.content.cleanupMinutes,
        resourceIds: plan.resourceIds,
        commitments,
        sourceType: SOURCE_TYPE,
        sourceId: bookingId,
        correlationId,
      });
      eventIds = [event.id];
    }
    if (plan.staffing.length > 0) {
      for (const eventId of eventIds) {
        await this.staffing.declareRequirements(system, {
          targetType: 'event',
          targetId: eventId,
          facilityId: plan.snapshot.offering.facilityId,
          targetTitle: title,
          requirements: plan.staffing.map((s) => ({
            kind: s.kind,
            role: s.role as StaffRole,
            requiredCount: s.count,
            requiredQualifications: s.qualifications,
          })),
        });
      }
    }
    const { basket, lineId } = await this.baskets.openForLine(trx, organizationId, {
      owner: booker,
      payerPersonId: booker.id,
      actor,
      actingAsStaff,
      participant: booker,
      snapshot: plan.snapshot,
      intent: this.intentOf(plan.kind),
      sessionId: null,
      evaluation,
      applicationId: null,
      existingBasketId,
      noEquivalence: true,
      forBooking: true,
      correlationId,
    });
    const pool = await this.capacity.ensureBookingPool(trx, organizationId, {
      offeringId: plan.snapshot.offering.id,
      bookingId,
      actor: system,
    });
    const expiresAt = minutesFrom(this.clock.now(), this.evaluator.configuration.holdMinutes);
    const holds = await this.capacity.acquireHolds(trx, organizationId, {
      pools: [{ poolId: pool.id, quantity: 1 }],
      ownerKind: 'basket',
      ownerId: lineId,
      basketId: basket.id,
      actor,
      expiresAt,
      correlationId,
    });
    const held = await this.baskets.holdOpenedBasket(
      trx,
      organizationId,
      basket,
      lineId,
      actor,
      actingAsStaff,
      holds.map((h) => h.id),
      expiresAt,
      correlationId,
    );
    return {
      eventIds,
      seriesId,
      basketId: basket.id,
      lineId,
      enrollmentId: held.enrollmentId,
      poolId: pool.id,
    };
  }

  // -------------------------------------------------------------------------------------------
  // POST /bookings
  // -------------------------------------------------------------------------------------------

  async create(
    principal: Principal,
    input: CreateBookingInput,
    correlationId: string | null,
  ): Promise<Booking> {
    const organizationId = organizationOf(principal);
    return this.uow.run(async ({ trx }) => {
      const snapshot = await this.evaluator.snapshot(trx, organizationId, input.offeringId);
      const kind = bookingKindOf(snapshot.offering.kind);
      if (!kind) {
        throw errors.validation('Bookings are for rental and party offerings.', {
          path: 'offeringId',
        });
      }
      const bookerId = input.bookerPersonId ?? principal.personId;
      if (!bookerId) throw errors.validation('bookerPersonId is required.');
      const booker = await this.evaluator.participant(trx, organizationId, bookerId);
      // R4-PRIVACY-03 (§4.10): another household's booker reads as not found.
      await requireOverNamedPersons(
        this.authorization,
        principal,
        EnrollmentActions.requestBooking,
        {
          type: 'booking',
          organizationId,
          facilityId: snapshot.offering.facilityId,
          subjectPersonIds: [booker.id],
        },
        [booker.id],
      );
      // DEC-016, DEC-076, DEC-077: a new rental or party needs its switch.
      await this.capabilities.require(organizationId, capabilityOf(kind), trx);
      // R3-TRACE-A-02 (SPK-REG-009): staff-assisted only on a staff role at the facility; a staff
      // member booking for themselves is recorded as the customer they act as.
      const actingAsStaff = await this.scope.actsAsStaff(
        principal,
        EnrollmentActions.requestBooking,
        organizationId,
        snapshot.offering.facilityId,
      );
      const id = newId();
      const plan = await this.plan(trx, organizationId, snapshot, snapshot.bookingTerms, {
        start: new Date(input.start),
        end: input.end ? new Date(input.end) : null,
        recurrence: input.recurrence
          ? {
              interval: input.recurrence.interval,
              byWeekday: input.recurrence.byWeekday,
              count: input.recurrence.count,
            }
          : null,
        resourceIds: input.resourceIds,
        guestCount: input.guestCount ?? null,
      });
      // SPK-SCHED-011 (proposed amendment PA-18): a booking made from the caller's slot hold takes
      // the hold's range in this unit of work. Scheduling ends the hold and frees its units here,
      // before the events below ask for them; if anything later refuses the booking, the unit
      // rolls back and the hold stands. Without `slotHoldId` nothing changes.
      if (input.slotHoldId) {
        if (plan.content.confirmationMode === 'request') {
          // DEC-029, POL-005: a request reserves nothing until a scheduler approves it, so it
          // cannot take over a hold: the hold would end with the slot left open to anybody. The
          // hold stands (it ends by release or by its own clock) and the request is refused.
          throw errors.validation(
            'Bookings of this offering are requests: nothing is reserved until one is approved, so a hold cannot be booked from. Release the hold, then send the request.',
            { code: 'HOLD_NOT_FOR_REQUEST', path: 'slotHoldId' },
          );
        }
        // The first occurrence is what the hold protects: it must lie on the held space and
        // inside the held time (scheduling refuses otherwise and the hold stands). A weekly
        // series takes its later occurrences like any booking without a hold.
        const first = plan.occurrences[0]!;
        await this.slotHolds.consume(
          trx,
          principal,
          input.slotHoldId,
          {
            type: 'booking',
            id,
            resourceIds: plan.resourceIds,
            start: first.start,
            end: first.end,
          },
          correlationId,
        );
      }
      const evaluation = await this.evaluator.evaluate(trx, organizationId, {
        snapshot,
        person: booker,
        intent: this.intentOf(kind),
      });
      this.assertBookable(evaluation.result, booker.id);
      let existingBasketId: string | null = null;
      if (input.basketId) {
        const basket = await this.baskets.load(trx, organizationId, input.basketId, true);
        if (!basket || basket.owner_person_id !== booker.id) {
          throw errors.protectedNotFound('basket');
        }
        if (basket.status !== 'open') {
          throw errors.invalidTransition('Basket', basket.status, 'add_line');
        }
        if ((await this.baskets.lineRows(trx, organizationId, basket.id)).length > 0) {
          throw errors.resourceConflict('A booking is paid in a basket of its own.', {
            code: 'BASKET_NOT_EMPTY',
          });
        }
        existingBasketId = basket.id;
      }
      const base = {
        id,
        organization_id: organizationId,
        facility_id: snapshot.offering.facilityId,
        offering_id: snapshot.offering.id,
        kind,
        booker_person_id: booker.id,
        first_start: plan.occurrences[0]!.start,
        last_end: plan.occurrences[plan.occurrences.length - 1]!.end,
        occurrences: json(
          plan.occurrences.map((o) => ({ start: o.start.toISOString(), end: o.end.toISOString() })),
        ),
        recurrence: plan.recurrence ? json(plan.recurrence) : null,
        resource_ids: plan.resourceIds,
        equipment_asset_ids: plan.equipmentAssetIds,
        guest_count: plan.guestCount,
        booking_terms_policy_version_id: plan.terms.id,
        confirmation_mode: plan.content.confirmationMode,
        access_conditions: plan.content.accessConditions,
        host_responsibilities: plan.content.hostResponsibilities,
        staffing: json(plan.staffing as unknown as Array<Record<string, unknown>>),
        requested_by: json(registrantSnapshot(principal, actingAsStaff)),
        requested_by_person_id: principal.personId,
      };
      if (plan.content.confirmationMode === 'request') {
        // DEC-029, POL-005: nothing is held before approval; the conflict check only informs.
        const conflicts = await this.conflictsOf(organizationId, plan);
        if (conflicts.length > 0) {
          throw errors.resourceConflict('The requested time is not free.', { conflicts });
        }
        await trx
          .insertInto('bookings')
          .values({ ...base, status: 'requested' })
          .execute();
        await this.exceptions.raise(trx, {
          organizationId,
          facilityId: snapshot.offering.facilityId,
          category: 'enrollment.booking_request_pending',
          severity: 'warning',
          title: `A ${kind} request awaits a decision`,
          affectedType: 'booking',
          affectedId: id,
          ownerQueue: 'scheduler',
          deadlineAt: plan.occurrences[0]!.start,
          dedupeKey: `booking_request:${id}`,
          details: { bookingId: id, offeringId: snapshot.offering.id, kind },
        });
      } else {
        const reserved = await this.reserve(
          trx,
          organizationId,
          id,
          plan,
          booker,
          evaluation,
          principal,
          actingAsStaff,
          existingBasketId,
          correlationId,
        );
        await trx
          .insertInto('bookings')
          .values({
            ...base,
            status: 'held',
            basket_id: reserved.basketId,
            basket_line_id: reserved.lineId,
            enrollment_id: reserved.enrollmentId,
            pool_id: reserved.poolId,
            scheduling_series_id: reserved.seriesId,
            scheduling_event_ids: reserved.eventIds,
          })
          .execute();
      }
      const row = (await this.load(trx, organizationId, id))!;
      await this.audit.record(trx, {
        organizationId,
        actor: principal,
        action: EnrollmentActions.requestBooking.id,
        targetType: 'booking',
        targetId: id,
        afterRevision: 1,
        correlationId,
        details: {
          kind,
          status: row.status,
          offeringId: snapshot.offering.id,
          occurrences: plan.occurrences.length,
          bookingTermsPolicyVersionId: plan.terms.id,
          eventIds: row.scheduling_event_ids,
        },
      });
      await this.changed(trx, row, correlationId);
      return this.view(trx, organizationId, row);
    });
  }

  // -------------------------------------------------------------------------------------------
  // POST /bookings/{id}/approve | decline | cancel
  // -------------------------------------------------------------------------------------------

  async approve(
    principal: Principal,
    id: string,
    input: ApproveBookingInput,
    correlationId: string | null,
  ): Promise<Booking> {
    const organizationId = organizationOf(principal);
    return this.uow.run(async ({ trx }) => {
      const row = await this.load(trx, organizationId, id, true);
      if (!row) throw errors.protectedNotFound('booking');
      await this.authorization.require(principal, EnrollmentActions.decideBooking, {
        type: 'booking',
        id,
        organizationId,
        facilityId: row.facility_id,
      });
      assertExpectedRevision(input.expectedRevision, row.revision);
      const status = BookingMachine.next(row.status, 'approve');
      await this.capabilities.require(organizationId, capabilityOf(row.kind), trx);
      const snapshot = await this.evaluator.snapshot(trx, organizationId, row.offering_id);
      const terms = await this.policies.getPolicyVersion(
        organizationId,
        row.booking_terms_policy_version_id,
        trx,
      );
      const occurrences = row.occurrences as unknown as Array<{ start: string; end: string }>;
      const plan = await this.plan(trx, organizationId, snapshot, terms, {
        start: new Date(occurrences[0]!.start),
        end: row.kind === 'rental' ? new Date(occurrences[0]!.end) : null,
        recurrence: (row.recurrence as unknown as BookingPlan['recurrence']) ?? null,
        resourceIds: row.resource_ids,
        guestCount: row.guest_count,
      });
      const booker = await this.evaluator.participant(trx, organizationId, row.booker_person_id);
      const evaluation = await this.evaluator.evaluate(trx, organizationId, {
        snapshot,
        person: booker,
        intent: this.intentOf(row.kind),
      });
      // A slot taken since the request answers RESOURCE_CONFLICT and the booking stays requested.
      const reserved = await this.reserve(
        trx,
        organizationId,
        id,
        plan,
        booker,
        evaluation,
        principal,
        // `enrollment.decide_booking` is staff-only: the approver acts on their role.
        true,
        null,
        correlationId,
      );
      await trx
        .updateTable('bookings')
        .set({
          status,
          basket_id: reserved.basketId,
          basket_line_id: reserved.lineId,
          enrollment_id: reserved.enrollmentId,
          pool_id: reserved.poolId,
          scheduling_series_id: reserved.seriesId,
          scheduling_event_ids: reserved.eventIds,
          decided_by: json(actorSnapshot(principal)),
          decided_by_person_id: principal.personId,
          decided_at: this.clock.now(),
          revision: row.revision + 1,
        })
        .where('organization_id', '=', organizationId)
        .where('id', '=', id)
        .where('revision', '=', row.revision)
        .execute();
      await this.settle(trx, organizationId, 'enrollment.booking_request_pending', id, 'approved');
      return this.finish(trx, principal, organizationId, row, 'approve', null, correlationId);
    });
  }

  async decline(
    principal: Principal,
    id: string,
    input: DeclineBookingInput,
    correlationId: string | null,
  ): Promise<Booking> {
    const organizationId = organizationOf(principal);
    return this.uow.run(async ({ trx }) => {
      const row = await this.load(trx, organizationId, id, true);
      if (!row) throw errors.protectedNotFound('booking');
      await this.authorization.require(principal, EnrollmentActions.decideBooking, {
        type: 'booking',
        id,
        organizationId,
        facilityId: row.facility_id,
      });
      assertExpectedRevision(input.expectedRevision, row.revision);
      const status = BookingMachine.next(row.status, 'decline');
      const now = this.clock.now();
      await trx
        .updateTable('bookings')
        .set({
          status,
          decided_by: json(actorSnapshot(principal)),
          decided_by_person_id: principal.personId,
          decided_at: now,
          decision_reason: input.reason,
          ended_at: now,
          end_reason: input.reason,
          revision: row.revision + 1,
        })
        .where('organization_id', '=', organizationId)
        .where('id', '=', id)
        .where('revision', '=', row.revision)
        .execute();
      await this.settle(trx, organizationId, 'enrollment.booking_request_pending', id, 'declined');
      return this.finish(
        trx,
        principal,
        organizationId,
        row,
        'decline',
        input.reason,
        correlationId,
      );
    });
  }

  async cancel(
    principal: Principal,
    id: string,
    input: CancelBookingInput,
    correlationId: string | null,
  ): Promise<Booking> {
    const organizationId = organizationOf(principal);
    return this.uow.run(async ({ trx }) => {
      const row = await this.load(trx, organizationId, id, true);
      if (!row) throw errors.protectedNotFound('booking');
      await this.authorization.require(principal, EnrollmentActions.requestBooking, {
        type: 'booking',
        id,
        organizationId,
        facilityId: row.facility_id,
        subjectPersonIds: [row.booker_person_id],
        protected: true,
      });
      assertExpectedRevision(input.expectedRevision, row.revision);
      const status = BookingMachine.next(row.status, 'cancel');
      if (row.status === 'held' && row.basket_id) {
        // §4.11, SPK-PAY-007: a held booking ends as a hold only while its basket is still held.
        // While finance's checkout runs, money may be moving and finance owns the basket (as for
        // an enrollment cancel, EnrollmentsService.cancel); once the basket is fulfilled the
        // payment is taken and the enrollment confirmation moves the booking on, after which it
        // is cancelled with its previewed consequence. Refused before anything is written.
        const basket = await this.baskets.load(trx, organizationId, row.basket_id, true);
        if (basket?.status === 'checking_out') {
          throw errors.resourceConflict(
            'A checkout is in progress for this booking; cancel the checkout instead.',
            { code: 'CHECKOUT_IN_PROGRESS', orderRef: basket.order_ref },
          );
        }
        if (basket?.status === 'fulfilled') {
          throw errors.resourceConflict(
            'This booking is paid and being confirmed; cancel it once it is confirmed, with its consequence.',
            { code: 'BOOKING_CONFIRMATION_PENDING', orderRef: basket.order_ref },
          );
        }
      }
      const now = this.clock.now();
      // The booking's own state first, so the enrollment follow-up below finds it settled.
      await trx
        .updateTable('bookings')
        .set({ status, ended_at: now, end_reason: input.reason, revision: row.revision + 1 })
        .where('organization_id', '=', organizationId)
        .where('id', '=', id)
        .where('revision', '=', row.revision)
        .execute();
      await this.releaseReservations(organizationId, row, input.reason, correlationId);
      if (row.status === 'held' && row.basket_id) {
        const basket = await this.baskets.load(trx, organizationId, row.basket_id, true);
        if (basket && basket.status === 'held') {
          await this.baskets.releaseInTrx(
            trx,
            organizationId,
            basket,
            input.reason,
            principal,
            correlationId,
            'released',
          );
        }
      } else if (
        (row.status === 'awaiting_staff' || row.status === 'confirmed') &&
        row.enrollment_id
      ) {
        // The paid booking ends through the enrollment cancellation, with the consequence the
        // caller previewed and accepted (ENR-03, DEC-009).
        const enrollment = await this.enrollments.load(trx, organizationId, row.enrollment_id);
        if (enrollment && enrollment.status === 'confirmed') {
          await this.enrollments.cancel(
            principal,
            row.enrollment_id,
            {
              reason: input.reason,
              expectedRevision: enrollment.revision,
              acceptedConsequence: input.acceptedConsequence,
            } as Parameters<EnrollmentsService['cancel']>[2],
            correlationId,
          );
        }
      }
      for (const category of [
        'enrollment.booking_request_pending',
        'enrollment.booking_awaiting_staff',
      ]) {
        await this.settle(trx, organizationId, category, id, 'canceled');
      }
      return this.finish(
        trx,
        principal,
        organizationId,
        row,
        'cancel',
        input.reason,
        correlationId,
      );
    });
  }

  /**
   * Cancels the booking's future events and withdraws the staffing of exactly those occurrences.
   * An occurrence that already started keeps its identity and its staffing facts (SPK-SCHED-007,
   * §4.6): its accepted assignments stay accepted so the work done can still be completed and paid.
   */
  private async releaseReservations(
    organizationId: string,
    row: BookingRow,
    reason: string,
    correlationId: string | null,
  ): Promise<void> {
    if (row.scheduling_event_ids.length === 0) return;
    const system = this.system(organizationId);
    const now = this.clock.now();
    const canceled = new Set<string>();
    if (row.scheduling_series_id) {
      const result = await this.events.cancelEventSeries(system, row.scheduling_series_id, {
        reason,
        fromInstant: now.toISOString(),
        correlationId,
      });
      for (const eventId of result.canceledEventIds) canceled.add(eventId);
    }
    for (const eventId of row.scheduling_event_ids) {
      if (canceled.has(eventId)) continue;
      const event = await this.events.getEvent(system, eventId);
      if (event.status === 'canceled') {
        // Cancelled earlier (a closure), before or after its start: it took no place, so its
        // staffing goes too (ASYNC-01; withdrawing is idempotent).
        canceled.add(eventId);
        continue;
      }
      if (new Date(event.scheduledStart) <= now) continue;
      // A future occurrence cancelled now: its staffing goes with it.
      await this.events.cancelEvent(system, eventId, { reason, correlationId });
      canceled.add(eventId);
    }
    const staffing = row.staffing as unknown as StaffingRequirement[];
    if (staffing.length > 0) {
      for (const eventId of row.scheduling_event_ids) {
        if (!canceled.has(eventId)) continue;
        await this.staffing.withdrawRequirements(system, {
          targetType: 'event',
          targetId: eventId,
          reason,
        });
      }
    }
  }

  /** Resolves the booking's open exception of `category`, if any. */
  private async settle(
    trx: Trx,
    organizationId: string,
    category: string,
    bookingId: string,
    outcome: string,
  ): Promise<void> {
    const open = await this.exceptions.list(
      organizationId,
      {
        category,
        affectedType: 'booking',
        affectedId: bookingId,
        statuses: ['open', 'acknowledged'],
      },
      trx,
    );
    for (const exception of open.items) {
      await this.exceptions.transition(trx, this.system(organizationId), exception.id, 'resolved', {
        reason: `booking ${outcome}`,
      });
    }
  }

  private async finish(
    trx: Trx,
    principal: Principal,
    organizationId: string,
    before: BookingRow,
    event: BookingEvent,
    reason: string | null,
    correlationId: string | null,
  ): Promise<Booking> {
    const row = (await this.load(trx, organizationId, before.id))!;
    await this.audit.record(trx, {
      organizationId,
      actor: principal,
      action: `enrollment.${event}_booking`,
      targetType: 'booking',
      targetId: row.id,
      beforeRevision: before.revision,
      afterRevision: row.revision,
      reason,
      correlationId,
      details: { previousStatus: before.status, status: row.status },
    });
    await this.changed(trx, row, correlationId);
    return this.view(trx, organizationId, row);
  }

  private outstanding(row: BookingRow, covered: boolean | null): Booking['outstanding'] {
    switch (row.status) {
      case 'requested':
        return ['approval'];
      case 'held':
        return covered === false ? ['payment', 'staffing'] : ['payment'];
      case 'awaiting_staff':
        return ['staffing'];
      default:
        return [];
    }
  }

  private async changed(trx: Trx, row: BookingRow, correlationId: string | null): Promise<void> {
    if (BookingMachine.isTerminal(row.status) && row.equipment_asset_ids.length > 0) {
      // Every status change passes here: an ended booking no longer waits for its equipment.
      await this.settle(trx, row.organization_id, EQUIPMENT_UNAVAILABLE, row.id, row.status);
    }
    const covered = row.status === 'held' ? await this.covered(trx, row) : null;
    await this.outbox.enqueue(trx, EnrollmentPackageGEvents.bookingChanged, {
      organizationId: row.organization_id,
      aggregateType: 'booking',
      aggregateId: row.id,
      correlationId,
      payload: {
        bookingId: row.id,
        kind: row.kind,
        status: row.status,
        outstanding: this.outstanding(row, covered),
        revision: row.revision,
      },
    });
  }

  // -------------------------------------------------------------------------------------------
  // Staffing coverage and follow-ups (handlers)
  // -------------------------------------------------------------------------------------------

  /**
   * Whether every mandatory staff slot of every occurrence still taking place is held by an
   * accepted assignee. A cancelled occurrence (a closure, ASYNC-01) needs no staff.
   */
  async covered(trx: Trx | undefined, row: BookingRow): Promise<boolean> {
    const staffing = row.staffing as unknown as StaffingRequirement[];
    if (staffing.length === 0) return true;
    const { live } = await this.currentEvents(row);
    for (const eventId of live.map((e) => e.id)) {
      const roles = await this.coverage.coverage(row.organization_id, 'event', eventId, trx);
      for (const requirement of staffing) {
        const role = roles.find((r) => r.role === requirement.role);
        if (!role || role.uncoveredSlots.length > 0) return false;
      }
    }
    return true;
  }

  private async transition(
    trx: Trx,
    row: BookingRow,
    event: BookingEvent,
    correlationId: string | null,
    extra: Partial<{ ended_at: Date; end_reason: string }> = {},
  ): Promise<BookingRow> {
    const status = BookingMachine.next(row.status, event);
    await trx
      .updateTable('bookings')
      .set({
        status,
        ...extra,
        // ASYNC-10: a booking covered again starts a new episode; a later loss of staff after its
        // start is raised anew by the lifecycle job.
        ...(status === 'confirmed' ? { started_unstaffed_at: null } : {}),
        revision: row.revision + 1,
      })
      .where('organization_id', '=', row.organization_id)
      .where('id', '=', row.id)
      .where('revision', '=', row.revision)
      .execute();
    const after = (await this.load(trx, row.organization_id, row.id))!;
    await this.audit.record(trx, {
      organizationId: row.organization_id,
      actor: this.system(row.organization_id),
      action: `enrollment.booking_${event}`,
      targetType: 'booking',
      targetId: row.id,
      beforeRevision: row.revision,
      afterRevision: after.revision,
      reason: extra.end_reason ?? null,
      correlationId,
      details: { previousStatus: row.status, status },
    });
    await this.changed(trx, after, correlationId);
    return after;
  }

  private async raiseAwaitingStaff(trx: Trx, row: BookingRow): Promise<void> {
    await this.exceptions.raise(trx, {
      organizationId: row.organization_id,
      facilityId: row.facility_id,
      category: 'enrollment.booking_awaiting_staff',
      severity: 'high',
      title: `A paid ${row.kind} still needs its staff`,
      affectedType: 'booking',
      affectedId: row.id,
      ownerQueue: 'scheduler',
      deadlineAt: new Date(row.first_start),
      dedupeKey: `booking_awaiting_staff:${row.id}`,
      details: { bookingId: row.id, eventIds: row.scheduling_event_ids },
    });
  }

  /** enrollment.enrollment_confirmed of a booking's line: confirmed only when fully staffed. */
  async onEnrollmentConfirmed(
    trx: Trx,
    organizationId: string,
    enrollmentId: string,
    correlationId: string | null,
  ): Promise<void> {
    const row = await trx
      .selectFrom('bookings')
      .selectAll()
      .where('organization_id', '=', organizationId)
      .where('enrollment_id', '=', enrollmentId)
      .forUpdate()
      .executeTakeFirst();
    if (!row || row.status !== 'held') return;
    const covered = await this.covered(trx, row);
    const after = await this.transition(
      trx,
      row,
      covered ? 'pay_covered' : 'pay_uncovered',
      correlationId,
    );
    if (!covered) await this.raiseAwaitingStaff(trx, after);
  }

  /**
   * enrollment.enrollment_canceled of a booking's enrollment (hold expiry, an abandoned checkout or
   * a cancellation). An enrollment cancelled while still pending was never paid: the money
   * questions the schedule raised for the booking (a lost occurrence, a cancellation during
   * checkout) no longer stand, so they are settled, also for a booking the schedule already ended.
   */
  async onEnrollmentCanceled(
    trx: Trx,
    organizationId: string,
    enrollmentId: string,
    reason: string,
    previousStatus: string,
    correlationId: string | null,
  ): Promise<void> {
    const row = await trx
      .selectFrom('bookings')
      .selectAll()
      .where('organization_id', '=', organizationId)
      .where('enrollment_id', '=', enrollmentId)
      .forUpdate()
      .executeTakeFirst();
    if (!row) return;
    if (['held', 'awaiting_staff', 'confirmed'].includes(row.status)) {
      const event: BookingEvent =
        row.status === 'held' && reason === 'hold_expired' ? 'expire' : 'cancel';
      await this.transition(trx, row, event, correlationId, {
        ended_at: this.clock.now(),
        end_reason: reason,
      });
      await this.releaseReservations(organizationId, row, reason, correlationId);
      await this.settle(trx, organizationId, 'enrollment.booking_awaiting_staff', row.id, event);
    }
    if (previousStatus === 'pending') {
      for (const category of [
        'enrollment.booking_occurrence_canceled',
        'enrollment.booking_canceled_by_schedule',
      ]) {
        await this.settle(trx, organizationId, category, row.id, `ended unpaid (${reason})`);
      }
    }
  }

  /** workforce.assignment_changed on a booking event: re-evaluates staffing both ways. */
  async onAssignmentChanged(
    trx: Trx,
    organizationId: string,
    targetType: string,
    targetId: string,
    correlationId: string | null,
  ): Promise<void> {
    if (targetType !== 'event') return;
    const rows = await trx
      .selectFrom('bookings')
      .selectAll()
      .where('organization_id', '=', organizationId)
      .where(sql<boolean>`scheduling_event_ids @> array[${targetId}]::uuid[]`)
      .where('status', 'in', ['awaiting_staff', 'confirmed'])
      .forUpdate()
      .execute();
    for (const row of rows) {
      if ((await this.currentEvents(row)).live.length === 0) {
        // Nothing of it takes place any more: it follows its events, not its staffing (ASYNC-01).
        await this.followEvents(trx, row, null, null, correlationId);
        continue;
      }
      const covered = await this.covered(trx, row);
      if (row.status === 'awaiting_staff' && covered) {
        await this.transition(trx, row, 'cover', correlationId);
        await this.settle(
          trx,
          organizationId,
          'enrollment.booking_awaiting_staff',
          row.id,
          'staffed',
        );
      } else if (row.status === 'confirmed' && !covered) {
        const after = await this.transition(trx, row, 'uncover', correlationId);
        await this.raiseAwaitingStaff(trx, after);
      }
    }
  }

  // -------------------------------------------------------------------------------------------
  // Lifecycle job (enrollment.booking_lifecycle)
  // -------------------------------------------------------------------------------------------

  async lifecycleDue(now: Date, limit: number) {
    return this.db
      .selectFrom('bookings')
      .select(['id', 'organization_id'])
      .where((eb) =>
        eb.or([
          eb.and([eb('status', '=', 'requested'), eb('first_start', '<=', now)]),
          // ASYNC-10: an unstaffed booking is due once per episode, not on every run to its end.
          eb.and([
            eb('status', '=', 'awaiting_staff'),
            eb('first_start', '<=', now),
            eb('started_unstaffed_at', 'is', null),
          ]),
          eb.and([eb('status', 'in', ['confirmed', 'awaiting_staff']), eb('last_end', '<=', now)]),
        ]),
      )
      .orderBy('first_start')
      .orderBy('id')
      .limit(limit)
      .execute();
  }

  /** One row of the lifecycle job; returns whether anything changed. */
  async advance(trx: Trx, organizationId: string, id: string): Promise<boolean> {
    const row = await this.load(trx, organizationId, id, true);
    if (!row) return false;
    const now = this.clock.now();
    if (row.status === 'requested' && new Date(row.first_start) <= now) {
      await this.transition(trx, row, 'expire', null, { ended_at: now, end_reason: 'not_decided' });
      await this.settle(trx, organizationId, 'enrollment.booking_request_pending', id, 'expired');
      return true;
    }
    const ongoing = row.status === 'confirmed' || row.status === 'awaiting_staff';
    const ended = ongoing && new Date(row.last_end) <= now;
    const events =
      ongoing && (ended || new Date(row.first_start) <= now) ? await this.currentEvents(row) : null;
    if (events && events.live.length === 0) {
      // ASYNC-01: every occurrence was cancelled (a closure); it is never recorded as completed
      // or as started without its staff. It follows its events, even if their change notice has
      // not been handled yet.
      await this.followEvents(trx, row, null, null, null);
      return true;
    }
    if (ended && events) {
      // ASYNC-01: the booking ends with its events as scheduling holds them, even if their change
      // notice has not been handled yet: a later move keeps it going, and every lost occurrence
      // has its owner before the booking completes.
      const liveEnd = Math.max(...events.live.map((e) => Date.parse(e.scheduledEnd)));
      if (liveEnd > now.getTime()) {
        await this.followEvents(trx, row, null, null, null);
        return true;
      }
      await this.ownLosses(trx, row, events.canceled, null, null);
      await this.transition(trx, row, 'complete', null);
      await this.settle(trx, organizationId, 'enrollment.booking_awaiting_staff', id, 'completed');
      if (row.enrollment_id) {
        const enrollment = await this.enrollments.load(
          trx,
          organizationId,
          row.enrollment_id,
          true,
        );
        if (enrollment && enrollment.status === 'confirmed') {
          await this.enrollments.completeInTrx(
            trx,
            organizationId,
            enrollment,
            this.system(organizationId),
            'booking_completed',
            null,
          );
        }
      }
      return true;
    }
    if (
      row.status === 'awaiting_staff' &&
      new Date(row.first_start) <= now &&
      !row.started_unstaffed_at
    ) {
      await this.exceptions.raise(trx, {
        organizationId,
        facilityId: row.facility_id,
        category: 'enrollment.booking_started_unstaffed',
        severity: 'critical',
        title: `A ${row.kind} started without its staff`,
        affectedType: 'booking',
        affectedId: row.id,
        ownerQueue: 'scheduler',
        dedupeKey: `booking_started_unstaffed:${row.id}`,
        details: { bookingId: row.id, eventIds: row.scheduling_event_ids },
      });
      // Raised (or already open) for this episode: the job does not raise it again, even after
      // a scheduler resolves it, until the booking is covered and loses its staff again.
      await trx
        .updateTable('bookings')
        .set({ started_unstaffed_at: now })
        .where('organization_id', '=', organizationId)
        .where('id', '=', row.id)
        .execute();
      return true;
    }
    return false;
  }

  /**
   * The facilities that hold a live booking (held, awaiting staff or confirmed) committing
   * equipment and not yet ended: the work list of the equipment re-check.
   */
  async equipmentFacilities(
    now: Date,
  ): Promise<Array<{ organization_id: string; facility_id: string }>> {
    return this.db
      .selectFrom('bookings')
      .select(['organization_id', 'facility_id'])
      .distinct()
      .where('status', 'in', [...EQUIPMENT_LIVE])
      .where('last_end', '>', now)
      .where(sql<boolean>`cardinality(equipment_asset_ids) > 0`)
      .orderBy('organization_id')
      .orderBy('facility_id')
      .execute();
  }

  /**
   * Equipment re-check of one facility's live bookings (job `enrollment.booking_lifecycle`;
   * SPK-COND-003 "equipment reserved with the booking", SPK-FAC-003, SPK-FAC-004). A booking is
   * accepted for the equipment as facilities describes it then; afterwards a restriction can be
   * approved whose window meets one of its occurrences, a restriction's window can pass without an
   * authorized release (the asset stays out of service until it is released, so a booking accepted
   * for a date after that window now meets it), or the asset can be taken out of service or
   * retired. The booking keeps its reservation either way (what happens to it is the scheduler's
   * call), but each cause raises `enrollment.booking_equipment_unavailable` (owner `scheduler`)
   * once, decided by the rules of `unusableEquipment` for the occurrences that have not ended.
   * When the cause is gone (the restriction released, the asset back in service) the job settles
   * the exception itself; one a person resolved is not raised again for the same cause. An ended
   * booking's exceptions are settled by its own status change (`changed`). Returns how many
   * exceptions were raised or settled.
   */
  async recheckEquipment(trx: Trx, organizationId: string, facilityId: string): Promise<number> {
    const now = this.clock.now();
    const rows = await trx
      .selectFrom('bookings')
      .selectAll()
      .where('organization_id', '=', organizationId)
      .where('facility_id', '=', facilityId)
      .where('status', 'in', [...EQUIPMENT_LIVE])
      .where('last_end', '>', now)
      .where(sql<boolean>`cardinality(equipment_asset_ids) > 0`)
      .orderBy('first_start')
      .orderBy('id')
      .execute();
    const open = new Map<string, Array<{ id: string; dedupe_key: string | null }>>();
    let cursor: string | undefined;
    do {
      const page = await this.exceptions.list(
        organizationId,
        {
          category: EQUIPMENT_UNAVAILABLE,
          facilityId,
          affectedType: 'booking',
          statuses: ['open', 'acknowledged'],
          limit: 200,
          cursor,
        },
        trx,
      );
      for (const item of page.items) {
        const list = open.get(item.affected_id ?? '') ?? [];
        list.push(item);
        open.set(item.affected_id ?? '', list);
      }
      cursor = page.nextCursor ?? undefined;
    } while (cursor);
    const system = this.system(organizationId);
    let changed = 0;
    const settleAll = async (
      items: Array<{ id: string }>,
      reason: string,
      outcome: string,
    ): Promise<void> => {
      for (const item of items) {
        try {
          await this.exceptions.transition(trx, system, item.id, 'resolved', {
            reason,
            resolution: { outcome },
          });
          changed += 1;
        } catch (error) {
          // a person settled it since it was listed: nothing left to do
          if (!(DomainError.is(error) && error.code === 'INVALID_TRANSITION')) throw error;
        }
      }
    };
    const facts =
      rows.length > 0
        ? await this.equipmentFacts(trx, organizationId, facilityId, [
            ...new Set(rows.flatMap((r) => r.equipment_asset_ids)),
          ])
        : null;
    const live = new Set<string>();
    for (const row of rows) {
      live.add(row.id);
      const ahead = (row.occurrences as unknown as StoredOccurrence[])
        .filter((o) => Date.parse(o.end) > now.getTime())
        .map((o) => ({ start: new Date(o.start), end: new Date(o.end) }));
      const causes = new Map(
        this.equipmentCauses(facts!, facilityId, row.equipment_asset_ids, ahead, now.getTime()).map(
          (c) => [equipmentKey(row.id, c), c] as const,
        ),
      );
      const current = open.get(row.id) ?? [];
      await settleAll(
        current.filter((e) => !causes.has(e.dedupe_key ?? '')),
        'The equipment can serve the booking again.',
        EQUIPMENT_USABLE_AGAIN,
      );
      const flagged = new Set(current.map((e) => e.dedupe_key));
      const missing = [...causes].filter(([key]) => !flagged.has(key));
      if (missing.length === 0) continue;
      // A cause a person already resolved or closed is theirs; one the job settled because the
      // cause was gone is raised again when the cause returns.
      const handled = new Set(
        (
          await this.exceptions.list(
            organizationId,
            {
              category: EQUIPMENT_UNAVAILABLE,
              affectedType: 'booking',
              affectedId: row.id,
              statuses: ['resolved', 'closed'],
              limit: 200,
            },
            trx,
          )
        ).items
          .filter(
            (e) =>
              (e.resolution as { outcome?: string } | null)?.outcome !== EQUIPMENT_USABLE_AGAIN,
          )
          .map((e) => e.dedupe_key),
      );
      const raise = missing.filter(([key]) => !handled.has(key));
      if (raise.length === 0) continue;
      // Raised only while the booking is still live: one that ended since it was read settles its
      // own exceptions, and the lock keeps that change from passing this one.
      const locked = await this.load(trx, organizationId, row.id, true);
      if (!locked || !EQUIPMENT_LIVE.includes(locked.status)) continue;
      for (const [dedupeKey, cause] of raise) {
        const restriction = cause.restriction;
        await this.exceptions.raise(trx, {
          organizationId,
          facilityId,
          category: EQUIPMENT_UNAVAILABLE,
          severity: 'high',
          title: `Equipment a ${row.kind} needs cannot be used`,
          affectedType: 'booking',
          affectedId: row.id,
          ownerQueue: 'scheduler',
          deadlineAt: cause.occurrences[0]?.start ?? null,
          dedupeKey,
          details: {
            bookingId: row.id,
            assetId: cause.assetId,
            restrictionId: cause.restrictionId,
            assetState: cause.state,
            restrictionInterval: restriction?.interval ?? null,
            restrictionElapsedUnreleased: restriction
              ? Date.parse(restriction.interval.end) <= now.getTime()
              : null,
            affectedOccurrenceStarts: cause.occurrences.map((o) => o.start.toISOString()),
          },
        });
        changed += 1;
      }
    }
    // An open exception whose booking is no longer live and ahead (ended, or past its last end).
    for (const [bookingId, items] of open) {
      if (!live.has(bookingId)) {
        await settleAll(items, 'The booking no longer awaits its equipment.', 'booking_ended');
      }
    }
    return changed;
  }

  // -------------------------------------------------------------------------------------------
  // Following the scheduling events (ASYNC-01, SPK-SCHED-009, SPK-COND-003, §4.12)
  // -------------------------------------------------------------------------------------------

  /** The booking's scheduling events as scheduling holds them now. */
  private async currentEvents(
    row: BookingRow,
  ): Promise<{ live: SchedulingEvent[]; canceled: SchedulingEvent[] }> {
    const system = this.system(row.organization_id);
    const live: SchedulingEvent[] = [];
    const canceled: SchedulingEvent[] = [];
    for (const eventId of row.scheduling_event_ids) {
      const event = await this.events.getEvent(system, eventId);
      (event.status === 'canceled' ? canceled : live).push(event);
    }
    return { live, canceled };
  }

  /**
   * scheduling.event_changed of an event a live booking reserves (handler
   * `enrollment.booking_follow_event`). The events are read as they are now, so a late or
   * replayed change re-derives the same answer whenever it is handled (§4.12): a booking none of
   * whose occurrences takes place is cancelled; every lost occurrence of a continuing one has its
   * staffing withdrawn and an owned exception, whether it was lost before or after its start; a
   * moved, resized or relocated occurrence (SPK-SCHED-009) moves the booking's times and
   * resources. Only the creation notice of the booking's own events carries nothing to follow.
   */
  async onSchedulingEventChanged(
    trx: Trx,
    organizationId: string,
    payload: { eventId: string; change: string; reason: string | null; closureId: string | null },
    correlationId: string | null,
  ): Promise<void> {
    if (payload.change === 'created') return;
    const rows = await trx
      .selectFrom('bookings')
      .selectAll()
      .where('organization_id', '=', organizationId)
      .where(sql<boolean>`scheduling_event_ids @> array[${payload.eventId}]::uuid[]`)
      .where('status', 'in', ['held', 'awaiting_staff', 'confirmed'])
      .orderBy('id')
      .forUpdate()
      .execute();
    for (const row of rows) {
      await this.followEvents(trx, row, payload.reason, payload.closureId, correlationId);
    }
  }

  private async followEvents(
    trx: Trx,
    row: BookingRow,
    reason: string | null,
    closureId: string | null,
    correlationId: string | null,
  ): Promise<void> {
    const organizationId = row.organization_id;
    const { live, canceled } = await this.currentEvents(row);
    if (live.length === 0) {
      await this.endBySchedule(trx, row, reason, closureId, correlationId);
      return;
    }
    let current = row;
    // The booking shows what still takes place: its live occurrences in time order, each with its
    // event and the resources scheduling holds for it now (a move, resize or relocation,
    // SPK-SCHED-009), so firstStart, lastEnd, occurrences and resources always agree. A lost
    // occurrence leaves the list; it is named in the audit below and in its owned exception.
    const ordered = [...live].sort(
      (a, b) =>
        Date.parse(a.scheduledStart) - Date.parse(b.scheduledStart) || a.id.localeCompare(b.id),
    );
    const firstStart = new Date(Math.min(...ordered.map((e) => Date.parse(e.scheduledStart))));
    const lastEnd = new Date(Math.max(...ordered.map((e) => Date.parse(e.scheduledEnd))));
    const occurrences: StoredOccurrence[] = ordered.map((e) => ({
      start: iso(e.scheduledStart),
      end: iso(e.scheduledEnd),
      eventId: e.id,
      resourceIds: [...e.resourceIds],
    }));
    const resourceIds = [...new Set(ordered.flatMap((e) => e.resourceIds))];
    // Compared field by field: jsonb does not keep key order, so a replay that changes nothing
    // writes nothing.
    const shape = (list: StoredOccurrence[]) =>
      JSON.stringify(
        list.map((o) => [iso(o.start), iso(o.end), o.eventId ?? null, o.resourceIds ?? null]),
      );
    if (
      firstStart.getTime() !== new Date(row.first_start).getTime() ||
      lastEnd.getTime() !== new Date(row.last_end).getTime() ||
      shape(occurrences) !== shape(row.occurrences as unknown as StoredOccurrence[]) ||
      resourceIds.join(',') !== row.resource_ids.join(',')
    ) {
      await trx
        .updateTable('bookings')
        .set({
          first_start: firstStart,
          last_end: lastEnd,
          occurrences: json(occurrences),
          resource_ids: resourceIds,
          revision: row.revision + 1,
        })
        .where('organization_id', '=', organizationId)
        .where('id', '=', row.id)
        .where('revision', '=', row.revision)
        .execute();
      current = (await this.load(trx, organizationId, row.id))!;
      await this.audit.record(trx, {
        organizationId,
        actor: this.system(organizationId),
        action: 'enrollment.booking_follow_schedule',
        targetType: 'booking',
        targetId: row.id,
        beforeRevision: row.revision,
        afterRevision: current.revision,
        reason,
        correlationId,
        details: {
          firstStart: firstStart.toISOString(),
          lastEnd: lastEnd.toISOString(),
          previousResourceIds: row.resource_ids,
          resourceIds,
          canceledEventIds: canceled.map((e) => e.id),
        },
      });
      await this.changed(trx, current, correlationId);
    }
    await this.ownLosses(trx, current, canceled, reason, closureId);
    // Coverage is re-read without the cancelled occurrences.
    if (current.status === 'awaiting_staff' && (await this.covered(trx, current))) {
      await this.transition(trx, current, 'cover', correlationId);
      await this.settle(
        trx,
        organizationId,
        'enrollment.booking_awaiting_staff',
        current.id,
        'staffed',
      );
    }
  }

  /**
   * Every cancelled occurrence of a live booking, whenever the cancellation is handled (before
   * or after the occurrence's start, on time or replayed): its declared staffing is withdrawn
   * (idempotent, as when the booking itself cancels it, so coverage and reports no longer count
   * it) and its money, a DEC-009 decision, has an owner instead of a silent partial charge. The
   * exception is raised once per occurrence: one a finance operator already resolved is not
   * raised again by a later change of the booking.
   */
  private async ownLosses(
    trx: Trx,
    row: BookingRow,
    canceled: SchedulingEvent[],
    reason: string | null,
    closureId: string | null,
  ): Promise<void> {
    if (canceled.length === 0) return;
    const organizationId = row.organization_id;
    const system = this.system(organizationId);
    const staffing = row.staffing as unknown as StaffingRequirement[];
    const raised = new Set(
      (
        await this.exceptions.list(
          organizationId,
          {
            category: 'enrollment.booking_occurrence_canceled',
            affectedType: 'booking',
            affectedId: row.id,
            limit: 200,
          },
          trx,
        )
      ).items.map((e) => e.dedupe_key),
    );
    for (const event of canceled) {
      const why = reason ?? event.cancelReason ?? 'The occurrence was canceled by the schedule.';
      if (staffing.length > 0) {
        await this.staffing.withdrawRequirements(system, {
          targetType: 'event',
          targetId: event.id,
          reason: why,
        });
      }
      const dedupeKey = `booking_occurrence_canceled:${row.id}:${event.id}`;
      if (raised.has(dedupeKey)) continue;
      await this.exceptions.raise(trx, {
        organizationId,
        facilityId: row.facility_id,
        category: 'enrollment.booking_occurrence_canceled',
        severity: 'high',
        title: `An occurrence of a ${row.kind} was canceled by the schedule`,
        affectedType: 'booking',
        affectedId: row.id,
        ownerQueue: row.enrollment_id ? 'finance_operator' : 'scheduler',
        dedupeKey,
        details: await this.moneyFacts(trx, row, {
          eventId: event.id,
          closureId,
          reason: why,
          occurrenceStart: iso(event.scheduledStart),
          occurrenceEnd: iso(event.scheduledEnd),
          canceledAt: event.canceledAt,
        }),
      });
    }
  }

  /** None of the booking's occurrences takes place: it is cancelled and its money has an owner. */
  private async endBySchedule(
    trx: Trx,
    row: BookingRow,
    reason: string | null,
    closureId: string | null,
    correlationId: string | null,
  ): Promise<void> {
    const organizationId = row.organization_id;
    const system = this.system(organizationId);
    const endReason = reason ?? 'Every occurrence was canceled by the schedule.';
    await this.transition(trx, row, 'cancel', correlationId, {
      ended_at: this.clock.now(),
      end_reason: endReason,
    });
    await this.releaseReservations(organizationId, row, endReason, correlationId);
    // Money taken or moving: a held basket is released; a checkout under way or a paid booking
    // is an owned exception naming the order and the enrollment, so the consequence is decided
    // under DEC-009 rather than executed here.
    let moneyAtStake = row.status !== 'held';
    if (row.status === 'held' && row.basket_id) {
      const basket = await this.baskets.load(trx, organizationId, row.basket_id, true);
      if (basket?.status === 'held') {
        await this.baskets.releaseInTrx(
          trx,
          organizationId,
          basket,
          endReason,
          system,
          correlationId,
          'released',
        );
      } else if (basket && ['checking_out', 'fulfilled'].includes(basket.status)) {
        moneyAtStake = true;
      }
    }
    for (const category of [
      'enrollment.booking_request_pending',
      'enrollment.booking_awaiting_staff',
      'enrollment.booking_started_unstaffed',
      'enrollment.booking_occurrence_canceled',
    ]) {
      await this.settle(trx, organizationId, category, row.id, 'canceled by the schedule');
    }
    if (moneyAtStake) {
      await this.exceptions.raise(trx, {
        organizationId,
        facilityId: row.facility_id,
        category: 'enrollment.booking_canceled_by_schedule',
        severity: 'high',
        title: `A paid ${row.kind} was canceled by the schedule; its money needs a decision`,
        affectedType: 'booking',
        affectedId: row.id,
        ownerQueue: 'finance_operator',
        dedupeKey: `booking_canceled_by_schedule:${row.id}`,
        details: await this.moneyFacts(trx, row, { eventId: null, closureId, reason: endReason }),
      });
    }
  }

  /** The money facts an owned exception names: enrollment, order and booker (DEC-009). */
  private async moneyFacts(
    trx: Trx,
    row: BookingRow,
    extra: {
      eventId: string | null;
      closureId: string | null;
      reason: string | null;
      [fact: string]: unknown;
    },
  ): Promise<Record<string, unknown>> {
    const enrollment = row.enrollment_id
      ? await this.enrollments.load(trx, row.organization_id, row.enrollment_id)
      : undefined;
    return {
      bookingId: row.id,
      bookerPersonId: row.booker_person_id,
      enrollmentId: row.enrollment_id,
      enrollmentStatus: enrollment?.status ?? null,
      orderRef: enrollment?.order_ref ?? null,
      basketId: row.basket_id,
      eventIds: row.scheduling_event_ids,
      ...extra,
    };
  }

  // -------------------------------------------------------------------------------------------
  // Reads
  // -------------------------------------------------------------------------------------------

  async view(db: Reader, organizationId: string, row: BookingRow): Promise<Booking> {
    const trx = db === this.db ? undefined : (db as Trx);
    const snapshot = await this.offerings.getOffering(
      organizationId,
      row.offering_id,
      this.clock.now(),
      trx,
    );
    const zone = (await this.facilities.describe(organizationId, [row.facility_id], trx)).get(
      row.facility_id,
    )?.timezone;
    const names = new Map<string, string | null>();
    const system = this.system(organizationId);
    const occurrences = row.occurrences as unknown as StoredOccurrence[];
    for (const resourceId of new Set([
      ...row.resource_ids,
      ...occurrences.flatMap((o) => o.resourceIds ?? []),
    ])) {
      names.set(resourceId, await this.resourceName(system, resourceId));
    }
    // Occurrences stored before the booking followed its events name no event: matched by start.
    const eventsByStart = new Map<number, string>();
    if (occurrences.some((o) => !o.eventId)) {
      for (const eventId of row.scheduling_event_ids) {
        try {
          const event = await this.events.getEvent(system, eventId);
          eventsByStart.set(new Date(event.scheduledStart).getTime(), event.id);
        } catch {
          // an event this booking no longer reaches reads as unreserved
        }
      }
    }
    const covered = row.status === 'held' ? await this.covered(trx, row) : null;
    return {
      id: row.id,
      kind: row.kind,
      offeringId: row.offering_id,
      offeringName: snapshot?.offering.name ?? null,
      facilityId: row.facility_id,
      timezone: zone ?? null,
      bookerPersonId: row.booker_person_id,
      status: row.status,
      outstanding: this.outstanding(row, covered),
      firstStart: iso(row.first_start),
      lastEnd: iso(row.last_end),
      occurrences: occurrences.map((o) => ({
        start: iso(o.start),
        end: iso(o.end),
        eventId: o.eventId ?? eventsByStart.get(new Date(o.start).getTime()) ?? null,
        resources: (o.resourceIds ?? row.resource_ids).map((id) => ({
          id,
          name: names.get(id) ?? null,
        })),
      })),
      guestCount: row.guest_count,
      equipmentAssetIds: row.equipment_asset_ids,
      terms: {
        policyVersionId: row.booking_terms_policy_version_id,
        confirmationMode: row.confirmation_mode,
        accessConditions: row.access_conditions,
        hostResponsibilities: row.host_responsibilities,
      },
      basketId: row.basket_id,
      enrollmentId: row.enrollment_id,
      decisionReason: row.decision_reason,
      endReason: row.end_reason,
      revision: row.revision,
      createdAt: iso(row.created_at),
      updatedAt: iso(row.updated_at),
    };
  }

  /** The booker, or staff holding readBooking at its facility; anyone else learns nothing. */
  async get(principal: Principal, id: string): Promise<Booking> {
    const organizationId = organizationOf(principal);
    const row = await this.load(this.db, organizationId, id);
    if (!row) throw errors.protectedNotFound('booking');
    const own = (await this.customers.selfIds(principal).catch(() => [] as string[])).includes(
      row.booker_person_id,
    );
    if (!own) {
      await this.authorization.require(principal, EnrollmentActions.readBooking, {
        type: 'booking',
        id,
        organizationId,
        facilityId: row.facility_id,
        protected: true,
      });
      // R3-TRACE-A-02: only a staff role at the booking's facility reads another person's booking.
      if (
        !(await this.scope.actsAsStaff(
          principal,
          EnrollmentActions.readBooking,
          organizationId,
          row.facility_id,
        ))
      ) {
        throw errors.protectedNotFound('booking');
      }
    }
    return this.view(this.db, organizationId, row);
  }

  async listMine(principal: Principal, query: ListMyBookingsQuery): Promise<Page<Booking>> {
    const organizationId = organizationOf(principal);
    const ids = await this.customers.selfIds(principal);
    return this.page(organizationId, query, { bookerIds: ids });
  }

  async list(principal: Principal, query: ListBookingsQuery): Promise<Page<Booking>> {
    const organizationId = organizationOf(principal);
    // R3-TRACE-A-02: a staff view for a role holding read_booking, never a label on the principal.
    if (!(await this.scope.actsAsStaff(principal, EnrollmentActions.readBooking, organizationId))) {
      throw errors.accessDenied('Booking lists are a staff view.');
    }
    await this.authorization.require(principal, EnrollmentActions.readBooking, {
      type: 'booking',
      organizationId,
      facilityId: query.facilityId,
    });
    const offerings = query.facilityId
      ? null
      : await this.scope.listOfferings(principal, EnrollmentActions.readBooking, organizationId);
    if (offerings?.length === 0) return { items: [], nextCursor: null };
    return this.page(organizationId, query, {
      facilityId: query.facilityId,
      offeringIds: offerings ?? undefined,
      kind: query.kind,
      status: query.status,
      from: query.from ? new Date(query.from) : undefined,
      to: query.to ? new Date(query.to) : undefined,
    });
  }

  private async page(
    organizationId: string,
    query: { limit: number; cursor?: string; status?: BookingRow['status'] },
    filter: {
      bookerIds?: readonly string[];
      facilityId?: string;
      offeringIds?: readonly string[];
      kind?: BookingRow['kind'];
      status?: BookingRow['status'];
      from?: Date;
      to?: Date;
    },
  ): Promise<Page<Booking>> {
    const cursor = decodeCreatedCursor(query.cursor);
    let q = this.db
      .selectFrom('bookings')
      .selectAll()
      .select(cursorAt('bookings').as('cursor_at'))
      .where('organization_id', '=', organizationId)
      .orderBy('created_at', 'desc')
      .orderBy('id', 'desc')
      .limit(query.limit + 1);
    if (filter.bookerIds) q = q.where('booker_person_id', 'in', [...filter.bookerIds]);
    if (filter.facilityId) q = q.where('facility_id', '=', filter.facilityId);
    if (filter.offeringIds) q = q.where('offering_id', 'in', [...filter.offeringIds]);
    if (filter.kind) q = q.where('kind', '=', filter.kind);
    const status = filter.status ?? query.status;
    if (status) q = q.where('status', '=', status);
    if (filter.from) q = q.where('last_end', '>', filter.from);
    if (filter.to) q = q.where('first_start', '<', filter.to);
    if (cursor) q = q.where(beforeCursor('bookings', cursor));
    const page = keysetPage(await q.execute(), query.limit);
    const items: Booking[] = [];
    for (const row of page.rows) items.push(await this.view(this.db, organizationId, row));
    return { items, nextCursor: page.nextCursor };
  }

  /** BOOKING_QUERY_PORT (IF-36): bookings whose first occurrence lies in [from, to). */
  async bookingsOfPeriod(
    organizationId: string,
    query: { facilityId?: string; from: string; to: string; kinds?: readonly BookingKind[] },
    trx?: Trx,
  ): Promise<BookingOfPeriod[]> {
    let q = (trx ?? this.uow.reader())
      .selectFrom('bookings')
      .select(['id', 'kind', 'booker_person_id', 'status', 'first_start', 'offering_id'])
      .where('organization_id', '=', organizationId)
      .where('first_start', '>=', new Date(query.from))
      .where('first_start', '<', new Date(query.to))
      .orderBy('first_start')
      .orderBy('id');
    if (query.facilityId) q = q.where('facility_id', '=', query.facilityId);
    if (query.kinds && query.kinds.length > 0) q = q.where('kind', 'in', [...query.kinds]);
    return (await q.execute()).map((r) => ({
      bookingId: r.id,
      kind: r.kind,
      bookerPersonId: r.booker_person_id,
      status: r.status,
      firstStart: iso(r.first_start),
      offeringId: r.offering_id,
    }));
  }

  // -------------------------------------------------------------------------------------------
  // GET /offerings/{id}/booking-availability (never gated; no staff data)
  // -------------------------------------------------------------------------------------------

  async bookingAvailability(
    principal: Principal,
    offeringId: string,
    query: BookingAvailabilityQuery,
  ): Promise<BookingAvailability> {
    const organizationId = organizationOf(principal);
    const snapshot = await this.offerings.getOffering(organizationId, offeringId, this.clock.now());
    const kind = snapshot ? bookingKindOf(snapshot.offering.kind) : null;
    if (
      !snapshot ||
      !kind ||
      !['published', 'registration_open', 'registration_paused'].includes(
        snapshot.offering.publicationState,
      )
    ) {
      throw errors.protectedNotFound('offering');
    }
    const scope = bookingScope(snapshot, kind);
    if (!scope) throw errors.protectedNotFound('offering');
    const durationMinutes = isParty(scope) ? scope.durationMinutes : query.durationMinutes;
    if (!durationMinutes) {
      throw errors.validation('durationMinutes is required for a rental.', {
        path: 'durationMinutes',
      });
    }
    const content = bookingTermsContent(snapshot.bookingTerms);
    const system = this.system(organizationId);
    const resources: BookingAvailability['resources'] = [];
    for (const resourceId of scope.resources.resourceIds) {
      const name = await this.resourceName(system, resourceId);
      const free = await this.availability.findAvailableSlots(system, {
        resourceId,
        interval: { start: query.from, end: query.to },
        durationMinutes,
        setupMinutes: content?.setupMinutes,
        cleanupMinutes: content?.cleanupMinutes,
      });
      resources.push({
        resourceId,
        name,
        freeIntervals: free.map((f) => ({ start: iso(f.start), end: iso(f.end) })),
      });
    }
    return {
      offeringId,
      timezone: await this.zone(organizationId, snapshot.offering.facilityId),
      durationMinutes,
      resourceCount: scope.resources.count,
      resources,
    };
  }
}
