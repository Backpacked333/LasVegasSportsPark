import { randomInt } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import { errors, newId, type DeskReservation, type Principal } from '@sportspark/contracts';
import {
  json,
  type BasketsTable,
  type DeskReservationStatusValue,
  type DeskReservationsTable,
} from '@sportspark/db';
import { sql, type Selectable, type SqlBool } from 'kysely';
import { CLOCK, FacilityDirectory, Outbox, type Clock, type Trx } from '../../../kernel';
import { EnrollmentEvents } from '../enrollment.events';
import { actorSnapshot, iso, isoOrNull, type Reader } from '../enrollment.shared';
import { DeskReservationMachine, type DeskReservationEvent } from '../enrollment.state-machines';

export type DeskReservationRow = Selectable<DeskReservationsTable>;
type BasketFacts = Pick<
  Selectable<BasketsTable>,
  'id' | 'owner_person_id' | 'payer_person_id' | 'assisted_by_person_id'
>;

/** Letters and digits that are not misread for one another over a counter (no 0/O, 1/I). */
export const DESK_CODE_ALPHABET = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';
const DESK_CODE_LENGTH = 6;
/** A live code is unique in the organization; a collision among a billion codes is retried. */
const CODE_ATTEMPTS = 5;

function newDeskCode(): string {
  let code = '';
  for (let i = 0; i < DESK_CODE_LENGTH; i += 1) {
    code += DESK_CODE_ALPHABET.charAt(randomInt(DESK_CODE_ALPHABET.length));
  }
  return code;
}

/**
 * The rows of `desk_reservations` (0534; SPK-REG-006, SPK-PAY-012): a held basket the family pays
 * for at the front desk. BasketsService reads it with a basket and ends it with the basket, so a
 * reservation never outlives the places it names; DeskReservationsService opens it.
 */
@Injectable()
export class DeskReservationStore {
  constructor(
    @Inject(CLOCK) private readonly clock: Clock,
    private readonly facilities: FacilityDirectory,
    private readonly outbox: Outbox,
  ) {}

  /** The latest reservation of a basket, live or ended. */
  async latest(
    db: Reader,
    organizationId: string,
    basketId: string,
  ): Promise<DeskReservation | null> {
    const row = await db
      .selectFrom('desk_reservations')
      .selectAll()
      .where('organization_id', '=', organizationId)
      .where('basket_id', '=', basketId)
      .orderBy('reserved_at', 'desc')
      .orderBy('id', 'desc')
      .limit(1)
      .executeTakeFirst();
    return row ? this.view(db, organizationId, row) : null;
  }

  async view(
    db: Reader,
    organizationId: string,
    row: DeskReservationRow,
  ): Promise<DeskReservation> {
    const facility = (await this.facilities.describe(organizationId, [row.facility_id], db)).get(
      row.facility_id,
    );
    if (!facility) throw errors.internal('the facility of a desk reservation vanished');
    return {
      id: row.id,
      basketId: row.basket_id,
      code: row.code,
      status: row.status,
      reservedAt: iso(row.reserved_at),
      payBy: iso(row.pay_by),
      facility: { id: facility.id, name: facility.name, timezone: facility.timezone },
      closedAt: isoOrNull(row.closed_at),
    };
  }

  async open(
    trx: Trx,
    organizationId: string,
    basket: BasketFacts,
    input: {
      facilityId: string;
      payBy: Date;
      /** When the family is reminded once, or null for a reservation too short for it. */
      remindAt: Date | null;
      actor: Principal;
      offeringIds: readonly string[];
      correlationId: string | null;
    },
  ): Promise<DeskReservationRow> {
    const id = newId();
    const now = this.clock.now();
    for (let attempt = 0; attempt < CODE_ATTEMPTS; attempt += 1) {
      const row = await trx
        .insertInto('desk_reservations')
        .values({
          id,
          organization_id: organizationId,
          basket_id: basket.id,
          facility_id: input.facilityId,
          code: newDeskCode(),
          status: DeskReservationMachine.initial,
          reserved_at: now,
          pay_by: input.payBy,
          reserved_by: json({ ...actorSnapshot(input.actor) }),
          reserved_by_person_id: input.actor.personId,
          closed_at: null,
          closed_by: null,
          close_reason: null,
        })
        .onConflict((oc) =>
          oc
            .columns(['organization_id', 'code'])
            .where(sql<SqlBool>`status = 'waiting'`)
            .doNothing(),
        )
        .returningAll()
        .executeTakeFirst();
      if (!row) continue;
      await this.outbox.enqueue(trx, EnrollmentEvents.deskReserved, {
        organizationId,
        aggregateType: 'desk_reservation',
        aggregateId: id,
        correlationId: input.correlationId,
        payload: {
          organizationId,
          reservationId: id,
          basketId: basket.id,
          facilityId: input.facilityId,
          code: row.code,
          payBy: input.payBy.toISOString(),
          ownerPersonId: basket.owner_person_id,
          payerPersonId: basket.payer_person_id,
          offeringIds: [...new Set(input.offeringIds)],
        },
      });
      if (input.remindAt) {
        await this.outbox.enqueue(trx, EnrollmentEvents.deskReminderDue, {
          organizationId,
          aggregateType: 'desk_reservation',
          aggregateId: id,
          correlationId: input.correlationId,
          availableAt: input.remindAt,
          payload: {
            organizationId,
            reservationId: id,
            basketId: basket.id,
            payBy: input.payBy.toISOString(),
          },
        });
      }
      return row;
    }
    throw errors.internal('no free front-desk code was found');
  }

  /**
   * SPK-REG-006, SPK-COMMS-002: the reminder before the deadline. Only a reservation that still
   * waits is reminded: not one that was paid or given up, and not while its payment is being taken
   * (the basket is checking out). The timer runs once per reservation, so there is one reminder.
   */
  async remindIfWaiting(
    trx: Trx,
    organizationId: string,
    reservationId: string,
    correlationId: string | null,
  ): Promise<void> {
    const row = await this.waitingFor(trx, organizationId, reservationId)
      .select([
        'desk_reservations.basket_id',
        'desk_reservations.facility_id',
        'desk_reservations.code',
        'desk_reservations.pay_by',
        'baskets.owner_person_id',
        'baskets.payer_person_id',
      ])
      // The row a payment or a release writes: whichever comes first decides.
      .forUpdate('desk_reservations')
      .executeTakeFirst();
    if (!row) return;
    await this.outbox.enqueue(trx, EnrollmentEvents.deskPaymentDueSoon, {
      organizationId,
      aggregateType: 'desk_reservation',
      aggregateId: reservationId,
      correlationId,
      payload: {
        organizationId,
        reservationId,
        basketId: row.basket_id,
        facilityId: row.facility_id,
        code: row.code,
        payBy: iso(row.pay_by),
        ownerPersonId: row.owner_person_id,
        payerPersonId: row.payer_person_id,
        offeringIds: await this.offeringIds(trx, organizationId, row.basket_id),
      },
    });
  }

  /** Whether the place still waits for its money: not paid, not being paid, not given up, not late. */
  async isWaiting(trx: Trx, organizationId: string, reservationId: string): Promise<boolean> {
    const row = await this.waitingFor(trx, organizationId, reservationId)
      .select('desk_reservations.id')
      .executeTakeFirst();
    return row !== undefined;
  }

  private waitingFor(trx: Trx, organizationId: string, reservationId: string) {
    return trx
      .selectFrom('desk_reservations')
      .innerJoin('baskets', (join) =>
        join
          .onRef('baskets.id', '=', 'desk_reservations.basket_id')
          .onRef('baskets.organization_id', '=', 'desk_reservations.organization_id'),
      )
      .where('desk_reservations.organization_id', '=', organizationId)
      .where('desk_reservations.id', '=', reservationId)
      .where('desk_reservations.status', '=', 'waiting')
      .where('desk_reservations.pay_by', '>', this.clock.now())
      .where('baskets.status', '=', 'held');
  }

  /** The activities of a basket, in the order of its lines. */
  private async offeringIds(trx: Trx, organizationId: string, basketId: string): Promise<string[]> {
    const lines = await trx
      .selectFrom('basket_lines')
      .select('offering_id')
      .where('organization_id', '=', organizationId)
      .where('basket_id', '=', basketId)
      .orderBy('sequence')
      .execute();
    return [...new Set(lines.map((line) => line.offering_id))];
  }

  /**
   * Ends the basket's live reservation with the basket (paid, released or expired); a basket that
   * was not reserved is left alone. A family is told when their place was released by the deadline
   * or by staff (`enrollment.desk_reservation_ended`), not when they gave it up themselves.
   */
  async close(
    trx: Trx,
    organizationId: string,
    basket: BasketFacts,
    event: DeskReservationEvent,
    actor: Principal,
    reason: string | null,
    correlationId: string | null,
  ): Promise<void> {
    const live = await trx
      .selectFrom('desk_reservations')
      .selectAll()
      .where('organization_id', '=', organizationId)
      .where('basket_id', '=', basket.id)
      .where('status', '=', 'waiting')
      .forUpdate()
      .executeTakeFirst();
    if (!live) return;
    const status: DeskReservationStatusValue = DeskReservationMachine.next(live.status, event);
    const closedBy = closedByOf(actor, basket.owner_person_id);
    await trx
      .updateTable('desk_reservations')
      .set({
        status,
        closed_at: this.clock.now(),
        closed_by: closedBy,
        close_reason: reason,
        revision: live.revision + 1,
      })
      .where('organization_id', '=', organizationId)
      .where('id', '=', live.id)
      .where('revision', '=', live.revision)
      .execute();
    if (status !== 'released' && status !== 'expired') return;
    await this.outbox.enqueue(trx, EnrollmentEvents.deskReservationEnded, {
      organizationId,
      aggregateType: 'desk_reservation',
      aggregateId: live.id,
      correlationId,
      payload: {
        organizationId,
        reservationId: live.id,
        basketId: basket.id,
        facilityId: live.facility_id,
        payBy: iso(live.pay_by),
        ownerPersonId: basket.owner_person_id,
        payerPersonId: basket.payer_person_id,
        offeringIds: await this.offeringIds(trx, organizationId, basket.id),
        outcome: status,
        closedBy,
      },
    });
  }

  /** Serializes one account's unpaid places, so concurrent holds cannot pass the limit together. */
  async lockAccount(trx: Trx, organizationId: string, ownerPersonId: string): Promise<void> {
    const key = `enrollment.unpaid_places:${organizationId}:${ownerPersonId}`;
    await sql`select pg_advisory_xact_lock(hashtextextended(${key}, 0))`.execute(trx);
  }

  /**
   * The places an account holds without having paid: the held lines of its live baskets
   * (`reservedOnly`: of the ones reserved for the front desk), the ones staff opened aside.
   */
  async unpaidPlaces(
    db: Reader,
    organizationId: string,
    ownerPersonId: string,
    options: { exceptBasketId?: string; reservedOnly?: boolean } = {},
  ): Promise<{ places: number; basketIds: string[] }> {
    let q = db
      .selectFrom('basket_lines')
      .innerJoin('baskets', (join) =>
        join
          .onRef('baskets.id', '=', 'basket_lines.basket_id')
          .onRef('baskets.organization_id', '=', 'basket_lines.organization_id'),
      )
      .select('baskets.id')
      .select((eb) => eb.fn.sum<string>('basket_lines.quantity').as('places'))
      .where('baskets.organization_id', '=', organizationId)
      .where('baskets.owner_person_id', '=', ownerPersonId)
      .where((eb) =>
        eb.or([
          eb('baskets.status', '=', 'checking_out'),
          // A hold that ran out keeps nothing, also in the moment before the worker releases it.
          eb.and([
            eb('baskets.status', '=', 'held'),
            eb('baskets.hold_expires_at', '>', this.clock.now()),
          ]),
        ]),
      )
      .where('baskets.assisted_by_person_id', 'is', null)
      .where('basket_lines.outcome', '=', 'held')
      .groupBy('baskets.id')
      .orderBy('baskets.id');
    if (options.exceptBasketId) q = q.where('baskets.id', '<>', options.exceptBasketId);
    if (options.reservedOnly) {
      q = q.where((eb) =>
        eb.exists(
          eb
            .selectFrom('desk_reservations')
            .select('desk_reservations.id')
            .whereRef('desk_reservations.organization_id', '=', 'baskets.organization_id')
            .whereRef('desk_reservations.basket_id', '=', 'baskets.id')
            .where('desk_reservations.status', '=', 'waiting'),
        ),
      );
    }
    const rows = await q.execute();
    return {
      places: rows.reduce((sum, row) => sum + Number(row.places ?? 0), 0),
      basketIds: rows.map((row) => row.id),
    };
  }
}

function closedByOf(actor: Principal, ownerPersonId: string): 'customer' | 'staff' | 'system' {
  if (actor.kind === 'system') return 'system';
  if (actor.kind === 'staff' && actor.personId !== ownerPersonId) return 'staff';
  return 'customer';
}
