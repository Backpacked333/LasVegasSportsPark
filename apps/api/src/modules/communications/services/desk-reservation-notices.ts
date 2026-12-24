import { Inject, Injectable } from '@nestjs/common';
import { systemPrincipal, type DomainEvent, type EventPayload } from '@sportspark/contracts';
import {
  CLOCK,
  FacilityDirectory,
  type Clock,
  type EventHandlerRegistry,
  type Trx,
} from '../../../kernel';
import { OFFERING_LOOKUP_PORT, type OfferingLookupPort } from '../../catalog';
// Types only: enrollment imports this module, so its events are named by type below.
import type { EnrollmentEvents } from '../../enrollment/enrollment.events';
import { noticeTitle, uniqueStrings } from '../communications.shared';
import { DESK_RESERVATION_STATE_PORT, type DeskReservationStatePort } from '../ports';
import { formatInstant } from './competition-notices';
import { NotificationsService } from './notifications.service';

type Reserved = EventPayload<typeof EnrollmentEvents.deskReserved>;
type DueSoon = EventPayload<typeof EnrollmentEvents.deskPaymentDueSoon>;
type Ended = EventPayload<typeof EnrollmentEvents.deskReservationEnded>;

/** The actor communications composes these notices as (an audit label, no authority). */
const ACTOR = 'communications.desk_reservation_notices';

/**
 * SPK-REG-006, SPK-PAY-012, SPK-COMMS-002: what a family is told about a place reserved to be
 * paid at the front desk. The subjects are the adult the registration belongs to and its payer;
 * each notice is operational, protected and keyed on its source event, so a replay composes
 * nothing.
 *
 * - `communications.notify_desk_reserved`: the code, where to pay and until when, in the
 *   facility's own time (SPK-SCHED-008).
 * - `communications.notify_desk_payment_due_soon`: once before the deadline, only while the place
 *   is still unpaid (enrollment decides, when the timer runs and again when this is written;
 *   SPK-REG-006).
 * - `communications.notify_desk_reservation_ended`: the place was released because the deadline
 *   passed, or by staff. A family that gave the place up itself is not told what it just did, and
 *   a paid registration has its own confirmation (enrollment's `registration_outcome` notice).
 */
@Injectable()
export class DeskReservationNotices {
  constructor(
    @Inject(CLOCK) private readonly clock: Clock,
    private readonly notifications: NotificationsService,
    private readonly facilities: FacilityDirectory,
    @Inject(OFFERING_LOOKUP_PORT) private readonly offerings: OfferingLookupPort,
    @Inject(DESK_RESERVATION_STATE_PORT) private readonly reservations: DeskReservationStatePort,
  ) {}

  /** Subscribes the notices; the module calls it once at start. */
  register(registry: EventHandlerRegistry): void {
    registry.on<Reserved>(
      'enrollment.desk_reserved',
      'communications.notify_desk_reserved',
      (event, ctx) => this.onReserved(ctx.trx, event),
      { failureOwner: 'front_desk' },
    );
    registry.on<DueSoon>(
      'enrollment.desk_payment_due_soon',
      'communications.notify_desk_payment_due_soon',
      (event, ctx) => this.onDueSoon(ctx.trx, event),
      { failureOwner: 'front_desk' },
    );
    registry.on<Ended>(
      'enrollment.desk_reservation_ended',
      'communications.notify_desk_reservation_ended',
      (event, ctx) => this.onEnded(ctx.trx, event),
      { failureOwner: 'front_desk' },
    );
  }

  async onReserved(trx: Trx, event: DomainEvent<Reserved>): Promise<void> {
    await this.askToPay(
      trx,
      event,
      'Reserved: ',
      ({ what, place, by, code }) =>
        `Pay at the front desk${place} by ${by} to keep the place in ${what}. Your code is ${code}. If it is not paid by then, the place is released.`,
    );
  }

  /** SPK-REG-006: the one reminder before the deadline. */
  async onDueSoon(trx: Trx, event: DomainEvent<DueSoon>): Promise<void> {
    const { organizationId, payload } = event;
    if (!(await this.reservations.isWaiting(trx, organizationId, payload.reservationId))) return;
    await this.askToPay(
      trx,
      event,
      'Not paid yet: ',
      ({ what, place, by, code }) =>
        `Your place in ${what} is kept until ${by}. Pay at the front desk${place} with the code ${code}. After that the place is released.`,
    );
  }

  private async askToPay(
    trx: Trx,
    event: DomainEvent<Reserved | DueSoon>,
    title: string,
    body: (words: { what: string; place: string; by: string; code: string }) => string,
  ): Promise<void> {
    const payload = event.payload;
    if (await this.alreadyComposed(trx, event)) return;
    const { what, place, zone } = await this.facts(trx, event.organizationId, payload);
    await this.notifications.composeAndQueueIn(trx, systemPrincipal(event.organizationId, ACTOR), {
      kind: 'payment_attention',
      category: 'operational',
      facilityId: payload.facilityId,
      subject: { type: 'desk_reservation', id: payload.reservationId },
      audience: { subjectPersonIds: this.subjects(payload) },
      title: noticeTitle(title, what),
      body: body({
        what,
        place: place ? ` of ${place}` : '',
        by: formatInstant(payload.payBy, zone),
        code: `${payload.code.slice(0, 3)}-${payload.code.slice(3)}`,
      }),
      detailsAfter: {
        reservationId: payload.reservationId,
        basketId: payload.basketId,
        code: payload.code,
        payBy: payload.payBy,
        timezone: zone,
      },
      protected: true,
      sourceEventId: event.id,
      correlationId: event.correlationId,
    });
  }

  async onEnded(trx: Trx, event: DomainEvent<Ended>): Promise<void> {
    const payload = event.payload;
    if (payload.closedBy === 'customer') return;
    if (await this.alreadyComposed(trx, event)) return;
    const { what, zone } = await this.facts(trx, event.organizationId, payload);
    const expired = payload.outcome === 'expired';
    await this.notifications.composeAndQueueIn(trx, systemPrincipal(event.organizationId, ACTOR), {
      kind: 'registration_outcome',
      category: 'operational',
      facilityId: payload.facilityId,
      subject: { type: 'desk_reservation', id: payload.reservationId },
      audience: { subjectPersonIds: this.subjects(payload) },
      title: noticeTitle('Place released: ', what),
      body: expired
        ? `The place in ${what} was not paid for by ${formatInstant(payload.payBy, zone)}, so it was released. Nothing was charged. If places are left, you can register again in the app.`
        : `The front desk released the place reserved in ${what}. Nothing was charged. Ask the front desk if you did not expect this.`,
      detailsAfter: {
        reservationId: payload.reservationId,
        basketId: payload.basketId,
        outcome: payload.outcome,
      },
      protected: true,
      sourceEventId: event.id,
      correlationId: event.correlationId,
    });
  }

  private subjects(payload: { ownerPersonId: string; payerPersonId: string | null }): string[] {
    return uniqueStrings([
      payload.ownerPersonId,
      ...(payload.payerPersonId ? [payload.payerPersonId] : []),
    ]);
  }

  private async facts(
    trx: Trx,
    organizationId: string,
    payload: { facilityId: string; offeringIds: readonly string[] },
  ): Promise<{ what: string; place: string | null; zone: string }> {
    const facility = (
      await this.facilities.describe(organizationId, [payload.facilityId], trx)
    ).get(payload.facilityId);
    const first = payload.offeringIds[0];
    const name = first
      ? (await this.offerings.getOffering(organizationId, first, this.clock.now(), trx))?.offering
          .name
      : undefined;
    const more = payload.offeringIds.length - 1;
    return {
      what: `${name ?? 'the activity'}${more > 0 ? ` and ${more} more` : ''}`,
      place: facility?.name ?? null,
      zone: facility?.timezone ?? 'UTC',
    };
  }

  private async alreadyComposed(trx: Trx, event: DomainEvent<unknown>): Promise<boolean> {
    const row = await trx
      .selectFrom('notifications')
      .select('id')
      .where('organization_id', '=', event.organizationId)
      .where('source_event_id', '=', event.id)
      .executeTakeFirst();
    return row !== undefined;
  }
}
