import { Inject, Injectable } from '@nestjs/common';
import {
  decodeCursor,
  encodeCursor,
  errors,
  z,
  type Basket,
  type BasketLine,
  type DeskReservationFacilitySchema,
  type DeskReservationListItem,
  type DeskReservationOption,
  type DeskReservationPage,
  type DeskReservationRefusal,
  type ListDeskReservationsQuery,
  type Principal,
  type ReserveBasketForDeskInput,
} from '@sportspark/contracts';
import type { Db } from '@sportspark/db';
import {
  APP_CONFIG,
  AuditWriter,
  AuthorizationService,
  CLOCK,
  DATABASE,
  FacilityDirectory,
  UnitOfWork,
  assertExpectedRevision,
  listFacilityScope,
  providerSelection,
  type AppConfig,
  type Clock,
  type Trx,
} from '../../../kernel';
import { OFFERING_LOOKUP_PORT, type OfferingLookupPort } from '../../catalog';
import { PERSON_DIRECTORY_PORT, type PersonDirectoryPort } from '../../identity';
import { ResourcesService, resolveLocal } from '../../scheduling';
import { EnrollmentActions } from '../enrollment.actions';
import { BOOKING_INTENTS, SINGLE_ENTITLEMENT_INTENTS } from '../enrollment.policy';
import { enrollmentSystem, iso, lineOwesNothing, organizationOf } from '../enrollment.shared';
import { BasketsService } from './baskets.service';
import { CapacityService } from './capacity.service';
import { CatalogSessions } from './catalog-sessions';
import { deskPayBy, deskReminderAt, type FacilityHours } from './desk-reservation-deadline';
import { DeskReservationStore } from './desk-reservation.store';
import { EnrollmentFacilityScope } from './facility-scope';
import { RegistrationEvaluator } from './registration-evaluator';

type Facility = z.infer<typeof DeskReservationFacilitySchema>;

const WaitingCursor = z.object({ payBy: z.iso.datetime(), id: z.uuid() });

/** The most waiting reservations read for one list; a desk never has near this many. */
const WAITING_SCAN = 2_000;

/** What the person reads when a basket cannot be reserved for the front desk. */
const REFUSAL_WORDS: Record<Exclude<DeskReservationRefusal, 'too_many_unpaid'>, string> = {
  turned_off: 'Places cannot be reserved without paying. Register at the front desk instead.',
  not_held: 'This place is no longer held. Start the registration again.',
  nothing_due: 'Nothing is owed for this registration, so there is nothing to pay at the desk.',
  approval_pending: 'Staff approve this registration first. You can reserve the place after that.',
  booking: 'A rental or party cannot be reserved this way. Ask the front desk.',
  already_reserved: 'This registration is already reserved.',
};

/**
 * Reserve now, pay at the front desk (SPK-REG-006, SPK-PAY-002, SPK-PAY-012). A family without a
 * way to pay in the app keeps the places it holds until a clear deadline and gets a short code;
 * the desk finds the family by name or code and takes the payment through the usual checkout.
 *
 * Reserving takes no capacity of its own: it moves the expiry of the basket's holds to the
 * deadline (`CapacityService.reassignHold`), so the existing hold expiry releases the places and
 * `BasketsService` ends the reservation with the basket. How long, and how many places one
 * account may keep unpaid, is `EnrollmentPolicy.deskReservation`.
 */
@Injectable()
export class DeskReservationsService {
  constructor(
    @Inject(DATABASE) private readonly db: Db,
    @Inject(CLOCK) private readonly clock: Clock,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    private readonly uow: UnitOfWork,
    private readonly authorization: AuthorizationService,
    private readonly audit: AuditWriter,
    private readonly baskets: BasketsService,
    private readonly store: DeskReservationStore,
    private readonly evaluator: RegistrationEvaluator,
    private readonly sessions: CatalogSessions,
    private readonly scope: EnrollmentFacilityScope,
    private readonly facilities: FacilityDirectory,
    private readonly schedulingResources: ResourcesService,
    private readonly capacity: CapacityService,
    @Inject(OFFERING_LOOKUP_PORT) private readonly offerings: OfferingLookupPort,
    @Inject(PERSON_DIRECTORY_PORT) private readonly persons: PersonDirectoryPort,
  ) {}

  /** GET /baskets/{id}/desk-reservation: what reserving now would mean. Nothing is written. */
  async option(principal: Principal, basketId: string): Promise<DeskReservationOption> {
    const organizationId = organizationOf(principal);
    const basket = await this.baskets.get(principal, basketId);
    const cardPaymentAvailable = providerSelection(this.config, 'PAYMENT_PROVIDER') !== 'none';
    const live = basket.deskReservation?.status === 'waiting' ? basket.deskReservation : null;
    const refused = (refusal: DeskReservationRefusal, message: string): DeskReservationOption => ({
      available: false,
      refusal,
      message,
      payBy: live?.payBy ?? null,
      facility: live?.facility ?? null,
      reservation: live,
      cardPaymentAvailable,
    });
    const refusal = this.refusalOf(basket);
    if (refusal) return refused(refusal, REFUSAL_WORDS[refusal]);
    const limit = await this.placesOverLimit(this.db, principal, organizationId, basket);
    if (limit) return refused('too_many_unpaid', limit.message);
    const terms = await this.terms(organizationId, basket);
    return {
      available: true,
      refusal: null,
      message: null,
      payBy: terms.payBy.toISOString(),
      facility: terms.facility,
      reservation: null,
      cardPaymentAvailable,
    };
  }

  /** POST /baskets/{id}/reserve-for-desk. */
  async reserve(
    principal: Principal,
    basketId: string,
    input: ReserveBasketForDeskInput,
    correlationId: string | null,
  ): Promise<Basket> {
    const organizationId = organizationOf(principal);
    // Catalog sessions and opening hours are read before the transaction; the lines of a held
    // basket cannot change, and whether it is still held is decided again below.
    const before = await this.baskets.getBasket(organizationId, basketId);
    const terms =
      before && !this.refusalOf(before) ? await this.terms(organizationId, before) : null;
    return this.uow.run(async ({ trx }) => {
      const row = await this.baskets.load(trx, organizationId, basketId, true);
      if (!row) throw errors.protectedNotFound('basket');
      await this.scope.requireAt(
        principal,
        EnrollmentActions.manageBasket,
        {
          type: 'basket',
          id: basketId,
          organizationId,
          subjectPersonIds: [row.owner_person_id],
          protected: true,
        },
        await this.baskets.lineFacilities(trx, organizationId, basketId),
      );
      assertExpectedRevision(input.expectedRevision, row.revision);
      const basket = await this.baskets.view(trx, organizationId, row);
      const refusal = this.refusalOf(basket);
      if (refusal) {
        throw errors.resourceConflict(REFUSAL_WORDS[refusal], {
          code: 'DESK_RESERVATION_REFUSED',
          refusal,
          ...(refusal === 'already_reserved' && basket.deskReservation
            ? { code: 'ALREADY_RESERVED', reservation: basket.deskReservation }
            : {}),
        });
      }
      this.baskets.assertPayable(basket);
      // ENR-10 (DEC-016): a Package G line is kept only while its capability is enabled.
      await this.baskets.assertLinesCapable(trx, organizationId, basket.lines);
      await this.store.lockAccount(trx, organizationId, row.owner_person_id);
      const over = await this.placesOverLimit(trx, principal, organizationId, basket);
      if (over) {
        throw errors.resourceConflict(over.message, {
          code: 'UNPAID_PLACES_LIMIT',
          limit: over.limit,
          unpaid: over.reserved,
          basketIds: over.basketIds,
        });
      }
      if (!terms) {
        throw errors.resourceConflict(REFUSAL_WORDS.not_held, {
          code: 'DESK_RESERVATION_REFUSED',
          refusal: 'not_held',
        });
      }
      const holds = await this.capacity.holdsOfBasket(trx, organizationId, basketId);
      for (const hold of holds) {
        if (hold.status !== 'active') continue;
        await this.capacity.reassignHold(
          trx,
          organizationId,
          hold.id,
          { ownerKind: hold.owner_kind, ownerId: hold.owner_id ?? basketId, basketId },
          terms.payBy,
          correlationId,
        );
      }
      await trx
        .updateTable('baskets')
        .set({ hold_expires_at: terms.payBy, revision: row.revision + 1 })
        .where('organization_id', '=', organizationId)
        .where('id', '=', basketId)
        .where('revision', '=', row.revision)
        .execute();
      const reservation = await this.store.open(trx, organizationId, row, {
        facilityId: terms.facility.id,
        payBy: terms.payBy,
        remindAt: deskReminderAt(this.clock.now(), terms.payBy, this.policy),
        actor: principal,
        offeringIds: basket.lines.filter(isLive).map((l) => l.offeringId),
        correlationId,
      });
      await this.audit.record(trx, {
        organizationId,
        actor: principal,
        action: EnrollmentActions.manageBasket.id,
        targetType: 'basket',
        targetId: basketId,
        beforeRevision: row.revision,
        afterRevision: row.revision + 1,
        reason: input.reason,
        correlationId,
        details: {
          reservedForDesk: true,
          reservationId: reservation.id,
          payBy: terms.payBy.toISOString(),
          previousHoldExpiresAt: basket.holdExpiresAt,
          facilityId: terms.facility.id,
        },
      });
      return this.baskets.view(
        trx,
        organizationId,
        (await this.baskets.load(trx, organizationId, basketId))!,
      );
    });
  }

  /** GET /desk-reservations: who is waiting to pay, soonest deadline first (staff). */
  async list(principal: Principal, query: ListDeskReservationsQuery): Promise<DeskReservationPage> {
    const organizationId = organizationOf(principal);
    const action = EnrollmentActions.readDeskReservations;
    await this.authorization.require(principal, action, {
      type: 'desk_reservation',
      organizationId,
      facilityId: query.facilityId,
    });
    // §4.3: a desk sees the families of the facilities its role covers.
    const covered = query.facilityId ? [query.facilityId] : listFacilityScope(principal, action);
    if (covered?.length === 0) return { items: [], nextCursor: null, waitingCount: 0 };
    let q = this.db
      .selectFrom('desk_reservations')
      .innerJoin('baskets', (join) =>
        join
          .onRef('baskets.id', '=', 'desk_reservations.basket_id')
          .onRef('baskets.organization_id', '=', 'desk_reservations.organization_id'),
      )
      .selectAll('desk_reservations')
      .select([
        'baskets.owner_person_id',
        'baskets.payer_person_id',
        'baskets.status as basket_status',
      ])
      .where('desk_reservations.organization_id', '=', organizationId)
      .where('desk_reservations.status', '=', 'waiting')
      .where((eb) =>
        eb.or([
          eb('desk_reservations.pay_by', '>', this.clock.now()),
          eb('baskets.status', '=', 'checking_out'),
        ]),
      )
      .orderBy('desk_reservations.pay_by')
      .orderBy('desk_reservations.id')
      .limit(WAITING_SCAN);
    if (covered) q = q.where('desk_reservations.facility_id', 'in', [...covered]);
    const waiting = await q.execute();
    if (waiting.length === 0) return { items: [], nextCursor: null, waitingCount: 0 };

    const lines = await this.db
      .selectFrom('basket_lines')
      .select(['basket_id', 'participant_person_id', 'offering_id', 'outcome'])
      .where('organization_id', '=', organizationId)
      .where(
        'basket_id',
        'in',
        waiting.map((w) => w.basket_id),
      )
      .orderBy('sequence')
      .execute();
    const names = await this.persons.displayNames(organizationId, [
      ...new Set([
        ...waiting.flatMap((w) => [w.owner_person_id, w.payer_person_id ?? w.owner_person_id]),
        ...lines.map((l) => l.participant_person_id),
      ]),
    ]);
    const nameOf = (personId: string) => names.get(personId)?.displayName ?? '';
    const matches = matcher(query.q);
    const found = waiting.filter(
      (w) =>
        !matches ||
        matches(w.code, [
          nameOf(w.owner_person_id),
          ...(w.payer_person_id ? [nameOf(w.payer_person_id)] : []),
          ...lines
            .filter((l) => l.basket_id === w.basket_id)
            .map((l) => nameOf(l.participant_person_id)),
        ]),
    );
    const cursor = decodeCursor(query.cursor, WaitingCursor);
    const rest = cursor
      ? found.filter((w) => {
          const at = iso(w.pay_by);
          return at > cursor.payBy || (at === cursor.payBy && w.id > cursor.id);
        })
      : found;
    const page = rest.slice(0, query.limit);
    const offeringNames = new Map<string, string>();
    const now = this.clock.now();
    const items: DeskReservationListItem[] = [];
    for (const row of page) {
      const basket = await this.baskets.getBasket(organizationId, row.basket_id);
      if (!basket) continue;
      const live = basket.lines.filter(isLive);
      for (const line of live) {
        if (offeringNames.has(line.offeringId)) continue;
        const snapshot = await this.offerings.getOffering(organizationId, line.offeringId, now);
        offeringNames.set(line.offeringId, snapshot?.offering.name ?? 'Registration');
      }
      const payerId = row.payer_person_id ?? row.owner_person_id;
      items.push({
        ...(await this.store.view(this.db, organizationId, row)),
        basketStatus: row.basket_status,
        payer: names.has(payerId) ? { personId: payerId, displayName: nameOf(payerId) } : null,
        participants: live.map((line) => ({
          personId: line.participantPersonId,
          displayName: nameOf(line.participantPersonId),
          offeringId: line.offeringId,
          offeringName: offeringNames.get(line.offeringId) ?? 'Registration',
        })),
        subtotalMinor: basket.subtotalMinor,
        currency: basket.currency,
      });
    }
    const last = page[page.length - 1];
    return {
      items,
      nextCursor:
        rest.length > page.length && last
          ? encodeCursor({ payBy: iso(last.pay_by), id: last.id })
          : null,
      waitingCount: waiting.length,
    };
  }

  /** Why this basket cannot be reserved, from the basket itself (the limit is checked apart). */
  private refusalOf(basket: Basket): Exclude<DeskReservationRefusal, 'too_many_unpaid'> | null {
    if (basket.deskReservation?.status === 'waiting') return 'already_reserved';
    if (!this.policy.allowed) return 'turned_off';
    if (
      basket.status !== 'held' ||
      !basket.holdExpiresAt ||
      new Date(basket.holdExpiresAt).getTime() <= this.clock.now().getTime()
    ) {
      return 'not_held';
    }
    const live = basket.lines.filter(isLive);
    if (live.some((line) => BOOKING_INTENTS.includes(line.intent))) return 'booking';
    if (basket.approvalPending) return 'approval_pending';
    if (live.every(lineOwesNothing)) return 'nothing_due';
    return null;
  }

  /**
   * SPK-REG-006, §4.14: the places one account keeps reserved without paying, this basket
   * included, against `maxPlacesPerAccount`. What staff reserve for a family is not limited.
   */
  private async placesOverLimit(
    db: Db | Trx,
    principal: Principal,
    organizationId: string,
    basket: Basket,
  ): Promise<{ limit: number; reserved: number; basketIds: string[]; message: string } | null> {
    if (basket.assistedByPersonId) return null;
    const facilityIds = await this.scope.facilitiesOf(
      organizationId,
      basket.lines.map((l) => l.offeringId),
      db as Trx,
    );
    if (
      await this.scope.actsAsStaff(
        principal,
        EnrollmentActions.manageBasket,
        organizationId,
        facilityIds,
      )
    ) {
      return null;
    }
    const limit = this.policy.maxPlacesPerAccount;
    const reserved = await this.store.unpaidPlaces(db, organizationId, basket.ownerPersonId, {
      exceptBasketId: basket.id,
      reservedOnly: true,
    });
    const wanted = basket.lines.filter(isLive).reduce((sum, line) => sum + line.quantity, 0);
    if (reserved.places + wanted <= limit) return null;
    return {
      limit,
      reserved: reserved.places,
      basketIds: reserved.basketIds,
      message:
        reserved.places > 0
          ? `You already have ${reserved.places} ${reserved.places === 1 ? 'place' : 'places'} reserved and not paid yet, and up to ${limit} can be reserved at once. Pay for one at the front desk or cancel one first.`
          : `Up to ${limit} places can be reserved without paying. Ask the front desk to register the rest.`,
    };
  }

  /** The desk to pay at and the deadline: the soonest deadline among the basket's places. */
  private async terms(
    organizationId: string,
    basket: Basket,
  ): Promise<{ facility: Facility; payBy: Date }> {
    const now = this.clock.now();
    let soonest: { facility: Facility; payBy: Date } | null = null;
    const hoursAt = new Map<string, FacilityHours[]>();
    for (const line of basket.lines.filter(isLive)) {
      const snapshot = await this.evaluator.snapshot(undefined, organizationId, line.offeringId);
      const facilityId = snapshot.offering.facilityId;
      const facility = (await this.facilities.describe(organizationId, [facilityId])).get(
        facilityId,
      );
      if (!facility) throw errors.internal('the facility of an offering vanished');
      if (!hoursAt.has(facilityId)) {
        const recorded = await this.schedulingResources.listOperatingHours(
          enrollmentSystem(organizationId, 'enrollment.desk_reservation'),
          facilityId,
        );
        hoursAt.set(
          facilityId,
          recorded
            .filter((h) => h.resourceId === null)
            .map((h) => ({ weekday: h.weekday, closesAt: h.closesAt })),
        );
      }
      const payBy = deskPayBy({
        now,
        timezone: facility.timezone,
        hours: hoursAt.get(facilityId) ?? [],
        firstSessionStart: await this.firstSessionStart(
          organizationId,
          line,
          snapshot.offering.startsOn,
          facility.timezone,
          now,
        ),
        policy: this.policy,
      });
      if (!soonest || payBy < soonest.payBy) {
        soonest = {
          facility: { id: facility.id, name: facility.name, timezone: facility.timezone },
          payBy,
        };
      }
    }
    if (!soonest) throw errors.internal('a held basket names no place');
    // A place already held for longer (an accepted waitlist offer) is not taken back sooner.
    const held = basket.holdExpiresAt ? new Date(basket.holdExpiresAt) : null;
    return held && held > soonest.payBy ? { ...soonest, payBy: held } : soonest;
  }

  /**
   * The start of the first session this place is for that has not begun: the line's own session,
   * the days it chose, or the offering's next session. An offering without sessions (a league
   * season) counts from the morning it starts; one already running, and a membership or a session
   * package, has no first session to wait for.
   */
  private async firstSessionStart(
    organizationId: string,
    line: BasketLine,
    startsOn: string,
    timezone: string,
    now: Date,
  ): Promise<Date | null> {
    if (SINGLE_ENTITLEMENT_INTENTS.includes(line.intent)) return null;
    const chosen = line.sessionId ? [line.sessionId] : line.selectedSessionIds;
    const sessions = (await this.sessions.list(organizationId, line.offeringId)).filter(
      (s) => s.status === 'scheduled' && (!chosen || chosen.includes(s.id)),
    );
    const starts = sessions
      .map((s) => new Date(s.scheduledStart))
      .filter((start) => start > now)
      .sort((a, b) => a.getTime() - b.getTime());
    if (starts[0]) return starts[0];
    if (sessions.length > 0) return null;
    const opening = resolveLocal(startsOn, '00:00', timezone)?.instant ?? null;
    return opening && opening > now ? opening : null;
  }

  private get policy() {
    return this.evaluator.configuration.deskReservation;
  }
}

/** A line whose place is still kept. */
function isLive(line: BasketLine): boolean {
  return line.outcome === 'held' || line.outcome === 'confirmed';
}

/** Matches a typed search against a reservation's code or the names on it. */
function matcher(q: string | undefined): ((code: string, names: string[]) => boolean) | null {
  if (!q) return null;
  const text = fold(q);
  const code = q.toUpperCase().replace(/[^0-9A-Z]/g, '');
  return (candidate, names) =>
    (code.length >= 2 && candidate.startsWith(code)) ||
    names.some((name) => {
      const folded = fold(name);
      return text.split(/\s+/).every((word) => folded.includes(word));
    });
}

function fold(value: string): string {
  return value
    .normalize('NFD')
    .replace(/\p{Diacritic}/gu, '')
    .toLowerCase()
    .trim();
}
