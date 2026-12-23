import { Injectable } from '@nestjs/common';
import type { BookingStatusValue as BookingStatus, Db } from '@sportspark/db';
import { sql } from 'kysely';
import type { Trx } from '../../../kernel';
import { SessionsService } from '../../catalog';
import type { ClosureImpactContribution, ImpactedEventRef } from '../../scheduling';
import { attendsSession } from './attended-sessions';

/** A participant of a catalog session, or the booker of a rental or party, of a scheduling event. */
export interface SessionParticipant {
  schedulingEventId: string;
  /** The catalog session; null for a rental or party booking (ENR-13). */
  sessionId: string | null;
  offeringId: string;
  personId: string;
  via: 'enrollment' | 'booking';
  /** The finance order the participation was paid through (an enrollment or a paid booking). */
  orderRef: string | null;
}

/** Bookings whose booker is told of their events' changes (a booking just ended by one too). */
const AUDIENCE_BOOKING_STATUSES: BookingStatus[] = [
  'held',
  'awaiting_staff',
  'confirmed',
  'canceled',
];
/** Bookings a closure still affects. */
const LIVE_BOOKING_STATUSES: BookingStatus[] = ['held', 'awaiting_staff', 'confirmed'];

/** Which participants of a session to include beyond the live ones. */
interface AudienceOptions {
  /**
   * Stage-6 rework of R2-JOURNEYS-01 (ASYNC-01 for session bookings): also the session bookings
   * that enrollment.follow_session_canceled canceled because the facility canceled the session
   * (`cancel_cause = 'session_canceled'`, migration 0519), so a change notice reaches them whether
   * that follow-up committed before or after the notice reads its audience. A booking the family
   * canceled itself is never included.
   */
  endedBySessionCancel: boolean;
}

/**
 * Who takes part in the catalog sessions behind scheduling events (SPK-AT-009, SPK-SCHED-009,
 * SPK-COMMS-002): participants of the offering's live enrollments (pending or confirmed) and of
 * the session's live bookings (pickup, trial, makeup; for a notice audience also the bookings
 * canceled with the session). Communications addresses cancellation and
 * change notices to them (their guardians through `receive_messages`), and a closure preview names
 * them as affected customers with the orders their participation was paid through. Reads go
 * through the caller's executor (an outbox handler's or the closure's transaction).
 */
@Injectable()
export class SessionParticipants {
  constructor(private readonly sessions: SessionsService) {}

  async ofSchedulingEvents(
    db: Db | Trx,
    organizationId: string,
    eventIds: readonly string[],
    bookingStatuses: readonly BookingStatus[] = LIVE_BOOKING_STATUSES,
    options: AudienceOptions = { endedBySessionCancel: false },
  ): Promise<SessionParticipant[]> {
    const booked = await this.bookersOf(db, organizationId, eventIds, bookingStatuses);
    const linked = await this.sessions.sessionsOfSchedulingEvents(db, organizationId, eventIds);
    // R2-JOURNEYS-02 (`kept_shared`): an event several sessions share stays published when one of
    // them is canceled. The canceled session's participants are no longer part of that event, so
    // they hear nothing more about it (its later changes and reminders); while no linked session
    // is scheduled any more (the event was canceled with them) they are still its audience.
    const live = new Set(
      linked.filter((s) => s.status === 'scheduled').map((s) => s.schedulingEventId),
    );
    const sessions = linked.filter(
      (s) => s.status !== 'canceled' || !live.has(s.schedulingEventId),
    );
    if (sessions.length === 0) return booked;
    const offeringIds = [...new Set(sessions.map((s) => s.offeringId))];
    const enrollments = await db
      .selectFrom('enrollments')
      .select(['offering_id', 'participant_person_id', 'order_ref', 'selected_session_ids'])
      .where('organization_id', '=', organizationId)
      .where('offering_id', 'in', offeringIds)
      .where('status', 'in', ['pending', 'confirmed'])
      .orderBy('id')
      .execute();
    const bookings = await db
      .selectFrom('session_bookings')
      .select(['session_id', 'participant_person_id'])
      .where('organization_id', '=', organizationId)
      .where(
        'session_id',
        'in',
        sessions.map((s) => s.id),
      )
      .where((eb) =>
        options.endedBySessionCancel
          ? eb.or([
              eb('status', 'in', ['pending', 'confirmed']),
              eb.and([eb('status', '=', 'canceled'), eb('cancel_cause', '=', 'session_canceled')]),
            ])
          : eb('status', 'in', ['pending', 'confirmed']),
      )
      .orderBy('id')
      .execute();
    const out: SessionParticipant[] = [...booked];
    for (const session of sessions) {
      // SPK-PAY-014 (PA-03): a registration with a day selection takes part only in the
      // sessions selected; one without (every registration before the amendment) in all. The
      // one rule of `attended-sessions.ts`, so a reminder or a change notice (communications
      // reads this through SESSION_AUDIENCE_PORT) reaches exactly who the session expects.
      for (const e of enrollments.filter(
        (x) =>
          x.offering_id === session.offeringId &&
          attendsSession(x.selected_session_ids, session.id),
      )) {
        out.push({
          schedulingEventId: session.schedulingEventId,
          sessionId: session.id,
          offeringId: session.offeringId,
          personId: e.participant_person_id,
          via: 'enrollment',
          orderRef: e.order_ref,
        });
      }
      for (const b of bookings.filter((x) => x.session_id === session.id)) {
        out.push({
          schedulingEventId: session.schedulingEventId,
          sessionId: session.id,
          offeringId: session.offeringId,
          personId: b.participant_person_id,
          via: 'booking',
          orderRef: null,
        });
      }
    }
    return out;
  }

  /**
   * SPK-AT-009: who the offering's live registrations put in one session, for a session that holds
   * no space: no scheduling change tells its families, so enrollment does (`EnrollmentNotices`).
   */
  async enrolledIn(
    db: Db | Trx,
    organizationId: string,
    session: { id: string; offeringId: string },
  ): Promise<string[]> {
    const rows = await db
      .selectFrom('enrollments')
      .select(['participant_person_id', 'selected_session_ids'])
      .where('organization_id', '=', organizationId)
      .where('offering_id', '=', session.offeringId)
      .where('status', 'in', ['pending', 'confirmed'])
      .orderBy('id')
      .execute();
    return [
      ...new Set(
        rows
          .filter((e) => attendsSession(e.selected_session_ids, session.id))
          .map((e) => e.participant_person_id),
      ),
    ];
  }

  /**
   * ASYNC-01 (ENR-13, SPK-SCHED-009): a rental or party event commits no person, so its booker is
   * found through the booking that reserves it, with the order a paid booking went through.
   */
  private async bookersOf(
    db: Db | Trx,
    organizationId: string,
    eventIds: readonly string[],
    statuses: readonly BookingStatus[],
  ): Promise<SessionParticipant[]> {
    if (eventIds.length === 0 || statuses.length === 0) return [];
    const rows = await db
      .selectFrom('bookings')
      .leftJoin('enrollments', (join) =>
        join
          .onRef('enrollments.organization_id', '=', 'bookings.organization_id')
          .onRef('enrollments.id', '=', 'bookings.enrollment_id'),
      )
      .select([
        'bookings.offering_id as offering_id',
        'bookings.booker_person_id as booker_person_id',
        'bookings.scheduling_event_ids as scheduling_event_ids',
        'enrollments.order_ref as order_ref',
      ])
      .where('bookings.organization_id', '=', organizationId)
      .where(
        sql<boolean>`bookings.scheduling_event_ids && array[${sql.join([...eventIds])}]::uuid[]`,
      )
      .where('bookings.status', 'in', [...statuses])
      .orderBy('bookings.id')
      .execute();
    const wanted = new Set(eventIds);
    const out: SessionParticipant[] = [];
    for (const row of rows) {
      for (const eventId of row.scheduling_event_ids) {
        if (!wanted.has(eventId)) continue;
        out.push({
          schedulingEventId: eventId,
          sessionId: null,
          offeringId: row.offering_id,
          personId: row.booker_person_id,
          via: 'booking',
          orderRef: row.order_ref ?? null,
        });
      }
    }
    return out;
  }

  /** Person ids of the participants (SESSION_AUDIENCE_PORT for communications). */
  async participantsOfSchedulingEvent(
    db: Db | Trx,
    organizationId: string,
    eventId: string,
  ): Promise<string[]> {
    // A booking the change itself just ended (a closure, or the session's cancellation that
    // followed it) still hears about it, whichever follow-up ran first.
    const rows = await this.ofSchedulingEvents(
      db,
      organizationId,
      [eventId],
      AUDIENCE_BOOKING_STATUSES,
      { endedBySessionCancel: true },
    );
    return [...new Set(rows.map((r) => r.personId))].sort();
  }

  /**
   * SPK-COMMS-009 (proposed amendment PA-05; SESSION_AUDIENCE_PORT for communications): person
   * ids of the participants of the offering's live enrollments (pending or confirmed) right now.
   * A read: a message of the offering's schedule is addressed to them (their guardians through
   * `receive_messages`) when it is sent, never from a stored list.
   */
  async participantsOfOffering(
    db: Db | Trx,
    organizationId: string,
    offeringId: string,
  ): Promise<string[]> {
    const rows = await db
      .selectFrom('enrollments')
      .select('participant_person_id')
      .where('organization_id', '=', organizationId)
      .where('offering_id', '=', offeringId)
      .where('status', 'in', ['pending', 'confirmed'])
      .execute();
    return [...new Set(rows.map((r) => r.participant_person_id))].sort();
  }

  /** SPK-SCHED-009: affected customers and the orders their participation was paid through. */
  async closureImpact(
    db: Db | Trx,
    organizationId: string,
    events: readonly ImpactedEventRef[],
  ): Promise<ClosureImpactContribution> {
    const rows = await this.ofSchedulingEvents(
      db,
      organizationId,
      events.map((e) => e.eventId),
    );
    return {
      customers: rows.map((r) => ({
        personId: r.personId,
        eventIds: [r.schedulingEventId],
        via: [r.via],
      })),
      obligations: rows
        .filter((r) => r.orderRef)
        .map((r) => ({ type: 'order', id: r.orderRef as string, eventIds: [r.schedulingEventId] })),
    };
  }
}
