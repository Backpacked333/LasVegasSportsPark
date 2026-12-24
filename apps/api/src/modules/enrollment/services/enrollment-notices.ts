import { Inject, Injectable } from '@nestjs/common';
import type {
  DomainEvent,
  EventPayload,
  FinancialConsequence,
  Principal,
} from '@sportspark/contracts';
import type { RegistrationIntent } from '@sportspark/db';
import { CLOCK, FacilityDirectory, type Clock, type Trx } from '../../../kernel';
import {
  OFFERING_LOOKUP_PORT,
  SESSION_CANCELED_EVENT_REASON,
  sessionCanceledWords,
  SessionsService,
  type CatalogEvents,
  type OfferingLookupPort,
} from '../../catalog';
import { NotificationsService, noticeTitle, type ComposeInput } from '../../communications';
import { TEAM_ENTRY_QUERY_PORT, type TeamEntryQueryPort } from '../../competition';
import type { EnrollmentEvents } from '../enrollment.events';
import { BOOKING_INTENTS } from '../enrollment.policy';
import { enrollmentSystem } from '../enrollment.shared';
import { stableId } from '../package-g/local-dates';
import { attendeesOfSession } from './session-attendees';

/** `AudienceSchema`'s bound on subject persons; a larger session is told in several notices. */
const MAX_SUBJECTS = 500;

/** "Tuesday, November 3 at 5:00 PM PST": a moment as people say it, on the facility's clock. */
export function spokenDateTime(instant: Date, timezone: string): string {
  return new Intl.DateTimeFormat('en-US', {
    timeZone: timezone,
    weekday: 'long',
    month: 'long',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
    timeZoneName: 'short',
  }).format(instant);
}

/**
 * Until when something can be used. Staff choose a last day, which ends at midnight, so that moment
 * is said as "the end of Wednesday, March 3", never as "Thursday, March 4 at 12:00 AM".
 */
function endOfUse(expiresAt: Date, timezone: string): string {
  const time = new Intl.DateTimeFormat('en-US', {
    timeZone: timezone,
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).format(expiresAt);
  if (time !== '00:00') return spokenDateTime(expiresAt, timezone);
  const lastDay = new Intl.DateTimeFormat('en-US', {
    timeZone: timezone,
    weekday: 'long',
    month: 'long',
    day: 'numeric',
  }).format(new Date(expiresAt.getTime() - 1));
  return `the end of ${lastDay}`;
}

/**
 * Enrollment-owned customer notices (ENR-09, SPK-COMMS-002; IF-22): communications does not
 * import enrollment, so enrollment composes its own notices in the handler's transaction through
 * `NotificationsService.composeAndQueueIn`, with the event id as `sourceEventId` (one notice per
 * event, a replay composes nothing new) and the participant as the protected subject: recipients
 * are the participant (an active adult) and the holders of `receive_messages` over them, resolved
 * and re-checked by communications from current authority (SPK-COMMS-003). Plain operational copy
 * (its wording is not a policy value; the communication policy is DEC-012).
 */
@Injectable()
export class EnrollmentNotices {
  constructor(
    @Inject(CLOCK) private readonly clock: Clock,
    @Inject(OFFERING_LOOKUP_PORT) private readonly offerings: OfferingLookupPort,
    @Inject(TEAM_ENTRY_QUERY_PORT) private readonly teamEntries: TeamEntryQueryPort,
    private readonly facilities: FacilityDirectory,
    private readonly notifications: NotificationsService,
    private readonly sessions: SessionsService,
  ) {}

  private async offeringFacts(trx: Trx, organizationId: string, offeringId: string | null) {
    if (!offeringId) return null;
    const snapshot = await this.offerings.getOffering(
      organizationId,
      offeringId,
      this.clock.now(),
      trx,
    );
    if (!snapshot) return null;
    const facility = (
      await this.facilities.describe(organizationId, [snapshot.offering.facilityId], trx)
    ).get(snapshot.offering.facilityId);
    return {
      name: snapshot.offering.name,
      facilityId: snapshot.offering.facilityId,
      timezone: facility?.timezone ?? null,
    };
  }

  private async compose(
    trx: Trx,
    principal: Principal,
    event: DomainEvent<unknown>,
    input: Omit<ComposeInput, 'sourceEventId' | 'correlationId'>,
    endsEventId: string | null = null,
  ): Promise<void> {
    await this.notifications.composeAndQueueIn(
      trx,
      principal,
      { ...input, sourceEventId: event.id, correlationId: event.correlationId },
      { endsEventId },
    );
  }

  /** enrollment.waitlist_offer_made → `waitlist_offer`: the offering and the expiry, local time. */
  async waitlistOffer(
    trx: Trx,
    event: DomainEvent<EventPayload<typeof EnrollmentEvents.waitlistOfferMade>>,
  ): Promise<void> {
    const organizationId = event.organizationId;
    const entry = await trx
      .selectFrom('waitlist_entries')
      .select(['offering_id'])
      .where('organization_id', '=', organizationId)
      .where('id', '=', event.payload.waitlistEntryId)
      .executeTakeFirst();
    const offering = await this.offeringFacts(trx, organizationId, entry?.offering_id ?? null);
    const expiresAt = new Date(event.payload.expiresAt);
    const until = offering?.timezone
      ? spokenDateTime(expiresAt, offering.timezone)
      : expiresAt.toISOString();
    await this.compose(
      trx,
      enrollmentSystem(organizationId, 'enrollment.notify_waitlist_offer'),
      event,
      {
        kind: 'waitlist_offer',
        facilityId: offering?.facilityId,
        subject: { type: 'waitlist_offer', id: event.payload.offerId },
        // What the notice opens: the place on the waitlist, where the offer is accepted.
        detailsAfter: { waitlistEntryId: event.payload.waitlistEntryId },
        audience: { subjectPersonIds: [event.payload.participantPersonId] },
        protected: true,
        title: 'A place is available',
        body: `A place in ${offering?.name ?? 'the activity you are waiting for'} is held until ${until}. Accept the offer before then; afterwards the place is offered to the next person waiting.`,
      },
    );
  }

  /**
   * PA-19 (SPK-REG-013) enrollment.waitlist_offer_extended → `waitlist_offer` "More time to
   * decide": the offering and the new expiry, local time. One notice per extension (the source
   * event), so a replay composes nothing new.
   */
  async waitlistOfferExtended(
    trx: Trx,
    event: DomainEvent<EventPayload<typeof EnrollmentEvents.waitlistOfferExtended>>,
  ): Promise<void> {
    const organizationId = event.organizationId;
    const entry = await trx
      .selectFrom('waitlist_entries')
      .select(['offering_id'])
      .where('organization_id', '=', organizationId)
      .where('id', '=', event.payload.waitlistEntryId)
      .executeTakeFirst();
    const offering = await this.offeringFacts(trx, organizationId, entry?.offering_id ?? null);
    const expiresAt = new Date(event.payload.expiresAt);
    const until = offering?.timezone
      ? spokenDateTime(expiresAt, offering.timezone)
      : expiresAt.toISOString();
    await this.compose(
      trx,
      enrollmentSystem(organizationId, 'enrollment.notify_waitlist_offer_extended'),
      event,
      {
        kind: 'waitlist_offer',
        facilityId: offering?.facilityId,
        subject: { type: 'waitlist_offer', id: event.payload.offerId },
        // What the notice opens: the place on the waitlist, where the offer is accepted.
        detailsAfter: { waitlistEntryId: event.payload.waitlistEntryId },
        audience: { subjectPersonIds: [event.payload.participantPersonId] },
        protected: true,
        title: 'More time to decide',
        body: `The place in ${offering?.name ?? 'the activity you are waiting for'} is now held until ${until}, ${event.payload.hours} hours longer than before. Accept the offer before then; afterwards the place is offered to the next person waiting.`,
      },
    );
  }

  /** enrollment.placement_assigned → `placement`: the team's name. */
  async placementAssigned(
    trx: Trx,
    event: DomainEvent<EventPayload<typeof EnrollmentEvents.placementAssigned>>,
  ): Promise<void> {
    const organizationId = event.organizationId;
    const placement = await trx
      .selectFrom('placement_requests')
      .select(['offering_id'])
      .where('organization_id', '=', organizationId)
      .where('id', '=', event.payload.placementRequestId)
      .executeTakeFirst();
    const entry = await this.teamEntries.findTeamEntry(
      organizationId,
      event.payload.teamEntryId,
      trx,
    );
    const offering = await this.offeringFacts(trx, organizationId, placement?.offering_id ?? null);
    await this.compose(
      trx,
      enrollmentSystem(organizationId, 'enrollment.notify_placement'),
      event,
      {
        kind: 'placement',
        facilityId: offering?.facilityId,
        subject: { type: 'placement_request', id: event.payload.placementRequestId },
        audience: { subjectPersonIds: [event.payload.participantPersonId] },
        protected: true,
        title: 'Team placement confirmed',
        body: `The placement on ${entry?.teamName ?? 'a team'} is confirmed. The team's schedule appears in the app.`,
      },
    );
  }

  /**
   * R2-JOURNEYS-04 (SPK-COMMS-002 "Registration outcome", SPK-AT-023): enrollment.enrollment_confirmed
   * → `registration_outcome`. A registration confirmed through its basket (paid through the
   * checkout, possibly long after the family left the app, or owing nothing) is announced to the
   * participant and the holders of `receive_messages` over them, once per confirmation event. The
   * enrollment is read now (deliveries arrive late): one canceled or transferred meanwhile is not
   * announced as confirmed. A rental or party is not announced here: it is confirmed only when
   * fully staffed, by its booking's own lifecycle (SPK-COND-003).
   */
  async enrollmentConfirmed(
    trx: Trx,
    event: DomainEvent<EventPayload<typeof EnrollmentEvents.enrollmentConfirmed>>,
  ): Promise<void> {
    const organizationId = event.organizationId;
    const enrollment = await trx
      .selectFrom('enrollments')
      .select(['id', 'intent', 'status', 'participant_person_id', 'offering_id'])
      .where('organization_id', '=', organizationId)
      .where('id', '=', event.payload.enrollmentId)
      .executeTakeFirst();
    if (!enrollment || enrollment.status !== 'confirmed') return;
    if (BOOKING_INTENTS.includes(enrollment.intent)) return;
    const offering = await this.offeringFacts(trx, organizationId, enrollment.offering_id);
    const copy = registrationConfirmedCopy(enrollment.intent, offering?.name ?? 'the activity');
    await this.compose(
      trx,
      enrollmentSystem(organizationId, 'enrollment.notify_registration_confirmed'),
      event,
      {
        kind: 'registration_outcome',
        facilityId: offering?.facilityId,
        subject: { type: 'enrollment', id: enrollment.id },
        audience: { subjectPersonIds: [enrollment.participant_person_id] },
        protected: true,
        ...copy,
      },
    );
  }

  /**
   * Stage-6 rework of R2-JOURNEYS-01 (SPK-AT-009 families are told, SPK-COMMS-002 cancellations):
   * enrollment.session_booking_changed for a booking that enrollment.follow_session_canceled
   * canceled because the facility canceled its session (`cancel_cause = 'session_canceled'`) →
   * `cancellation`, one per booking (its own change event, so a replay composes nothing new). It is
   * all the booked family hears, whether or not a scheduling event was canceled with the session
   * (`SessionParticipants.participantsOfSchedulingEvent`), and it says what happened to what they
   * booked with (returned, or reviewed by staff when it was kept). What they were told of the
   * event before and did not get yet is withdrawn (SPK-COMMS-005). A booking the family canceled
   * itself is not announced here.
   */
  async sessionBookingCanceled(
    trx: Trx,
    event: DomainEvent<EventPayload<typeof EnrollmentEvents.sessionBookingChanged>>,
  ): Promise<void> {
    if (event.payload.status !== 'canceled') return;
    const organizationId = event.organizationId;
    const booking = await trx
      .selectFrom('session_bookings')
      .select([
        'id',
        'offering_id',
        'participant_person_id',
        'status',
        'cancel_cause',
        'cancel_reason',
        'scheduled_start',
        'entitlement_basis',
        'credit_disposition',
      ])
      .where('organization_id', '=', organizationId)
      .where('id', '=', event.payload.bookingId)
      .executeTakeFirst();
    if (!booking || booking.status !== 'canceled' || booking.cancel_cause !== 'session_canceled') {
      return;
    }
    const makeupReturned =
      booking.entitlement_basis === 'makeup'
        ? !!(await trx
            .selectFrom('makeup_redemptions')
            .select('id')
            .where('organization_id', '=', organizationId)
            .where('session_booking_id', '=', booking.id)
            .where('kind', '=', 'reversal')
            .executeTakeFirst())
        : false;
    const offering = await this.offeringFacts(trx, organizationId, booking.offering_id);
    const start = new Date(booking.scheduled_start);
    const when = offering?.timezone
      ? spokenDateTime(start, offering.timezone)
      : start.toISOString();
    const outcome = canceledBookingOutcome(
      booking.entitlement_basis,
      booking.credit_disposition,
      makeupReturned,
    );
    // The booking keeps what families may read about why (§4.14); the plain sentence adds nothing.
    const why =
      booking.cancel_reason && booking.cancel_reason !== SESSION_CANCELED_EVENT_REASON
        ? ` Reason: ${booking.cancel_reason}`
        : '';
    await this.compose(
      trx,
      enrollmentSystem(organizationId, 'enrollment.notify_session_booking_canceled'),
      event,
      {
        kind: 'cancellation',
        facilityId: offering?.facilityId,
        subject: { type: 'session_booking', id: booking.id },
        audience: { subjectPersonIds: [booking.participant_person_id] },
        protected: true,
        title: 'Session canceled',
        body: `The ${offering?.name ?? 'booked'} session on ${when} was canceled by the facility, so the booking is canceled.${why}${outcome ? ` ${outcome}` : ''}`,
      },
      event.payload.endedEventId ?? null,
    );
  }

  /**
   * SPK-AT-009, SPK-COMMS-002 "Cancellation": catalog.session_canceled → `cancellation` to the
   * registered participants who attend the session and the holders of `receive_messages` over
   * them. Sent only when no scheduling event announces it: a session without an event, or one
   * whose event stays because other sessions, a game or a booking use it. Holders of a booking of
   * this one session are told by `sessionBookingCanceled`. The text is the customer-safe one: the
   * staff reason can name a coach or a child (§4.14). A new time of the kept event that did not
   * go out yet is withdrawn for them (SPK-COMMS-005). A session that is already over is a
   * correction of the record, which nobody needs a message about.
   */
  async sessionCanceled(
    trx: Trx,
    event: DomainEvent<EventPayload<typeof CatalogEvents.sessionCanceled>>,
  ): Promise<void> {
    const { sessionId, offeringId, scheduledStart, scheduledEnd, announcedByEvent } = event.payload;
    if (announcedByEvent !== false || !scheduledStart || !scheduledEnd) return;
    if (Date.parse(scheduledEnd) <= this.clock.now().getTime()) return;
    const organizationId = event.organizationId;
    const participants = await attendeesOfSession(trx, organizationId, offeringId, sessionId);
    if (participants.length === 0) return;
    const offering = await this.offeringFacts(trx, organizationId, offeringId);
    const name = offering?.name ?? 'A session';
    const when = spokenDateTime(new Date(scheduledStart), offering?.timezone ?? 'UTC');
    const principal = enrollmentSystem(organizationId, 'enrollment.notify_session_canceled');
    for (let from = 0; from < participants.length; from += MAX_SUBJECTS) {
      await this.notifications.composeAndQueueIn(
        trx,
        principal,
        {
          kind: 'cancellation',
          facilityId: offering?.facilityId,
          subject: { type: 'offering_session', id: sessionId },
          audience: { subjectPersonIds: participants.slice(from, from + MAX_SUBJECTS) },
          protected: true,
          title: noticeTitle('Canceled: ', name),
          body: `${name} on ${when} is canceled. ${sessionCanceledWords(event.payload.familyReason)}`,
          sourceEventId: from === 0 ? event.id : stableId(`${event.id}:${from}`),
          correlationId: event.correlationId,
        },
        { endsEventId: event.payload.schedulingEventId },
      );
    }
  }

  /**
   * SPK-COMMS-002 "Cancellation", SPK-REG-010: enrollment.enrollment_canceled → `cancellation` to
   * the participant and the holders of `receive_messages` over them, whoever canceled it: news
   * when the desk did, a confirmation when the family did. What happens to the money is said from
   * the consequence recorded with the cancellation, without the amount (another guardian than the
   * payer reads this too; finance tells the payer when money moves) and never with the reason a
   * member of staff wrote (§4.14).
   *
   * Silent for a registration that never came to be (a held place that lapsed, a checkout that
   * failed: the family was told of neither, or by finance), for a rental or party (each reserved
   * time is announced as canceled by its schedule), and for a class never reached because the
   * place was moved (a transfer has its own event).
   */
  async enrollmentCanceled(
    trx: Trx,
    event: DomainEvent<EventPayload<typeof EnrollmentEvents.enrollmentCanceled>>,
  ): Promise<void> {
    const organizationId = event.organizationId;
    const enrollment = await trx
      .selectFrom('enrollments')
      .select([
        'id',
        'intent',
        'status',
        'participant_person_id',
        'offering_id',
        'cancellation_consequence',
      ])
      .where('organization_id', '=', organizationId)
      .where('id', '=', event.payload.enrollmentId)
      .executeTakeFirst();
    if (!enrollment || enrollment.status !== 'canceled') return;
    if (BOOKING_INTENTS.includes(enrollment.intent)) return;
    // Only the cancel command records a consequence; a pending place that ended by itself has none.
    const consequence =
      enrollment.cancellation_consequence as unknown as FinancialConsequence | null;
    if (event.payload.previousStatus !== 'confirmed' && !consequence) return;
    const offering = await this.offeringFacts(trx, organizationId, enrollment.offering_id);
    const name = offering?.name ?? 'the activity';
    const money = consequence ? cancellationMoney(consequence) : null;
    const copy = registrationCanceledCopy(enrollment.intent, name);
    await this.compose(
      trx,
      enrollmentSystem(organizationId, 'enrollment.notify_enrollment_canceled'),
      event,
      {
        kind: 'cancellation',
        facilityId: offering?.facilityId,
        subject: { type: 'enrollment', id: enrollment.id },
        audience: { subjectPersonIds: [enrollment.participant_person_id] },
        protected: true,
        title: noticeTitle(copy.title, name),
        body: [copy.body, money, 'If you did not expect this, contact the front desk.']
          .filter(Boolean)
          .join(' '),
      },
    );
  }

  /**
   * SPK-AT-009, SPK-COMMS-002, SPK-COMMS-005: catalog.session_retimed → `schedule_changed` with the
   * old and the new time, to the registered participants and the session's live bookings. Sent only
   * for a session that held no space before the change: one that did is announced by its
   * scheduling change (communications). A delivery overtaken by a newer change says nothing; the
   * newer one does.
   */
  async sessionWithoutSpaceRetimed(
    trx: Trx,
    event: DomainEvent<EventPayload<typeof CatalogEvents.sessionRetimed>>,
  ): Promise<void> {
    const { sessionId, schedulingEventId, spaceBooked, revision, previousStart } = event.payload;
    if (schedulingEventId && !spaceBooked) return;
    const organizationId = event.organizationId;
    const session = await this.sessions.sessionNow(trx, organizationId, sessionId);
    if (!session || session.status !== 'scheduled' || session.revision !== revision) return;
    const booked = await trx
      .selectFrom('session_bookings')
      .select('participant_person_id')
      .where('organization_id', '=', organizationId)
      .where('session_id', '=', session.id)
      .where('status', 'in', ['pending', 'confirmed'])
      .orderBy('id')
      .execute();
    const people = [
      ...new Set([
        ...(await attendeesOfSession(trx, organizationId, session.offeringId, session.id)),
        ...booked.map((b) => b.participant_person_id),
      ]),
    ];
    if (people.length === 0) return;
    const offering = await this.offeringFacts(trx, organizationId, session.offeringId);
    const name = offering?.name ?? 'A session';
    const at = (instant: string) => spokenDateTime(new Date(instant), offering?.timezone ?? 'UTC');
    const principal = enrollmentSystem(organizationId, 'enrollment.notify_session_retimed');
    for (let from = 0; from < people.length; from += MAX_SUBJECTS) {
      await this.notifications.composeAndQueueIn(trx, principal, {
        kind: 'schedule_changed',
        facilityId: offering?.facilityId,
        subject: { type: 'offering_session', id: session.id },
        audience: { subjectPersonIds: people.slice(from, from + MAX_SUBJECTS) },
        protected: true,
        title: noticeTitle('Schedule changed: ', name),
        body: `Was: ${at(previousStart)}. Now: ${at(session.scheduledStart)}.`,
        sourceEventId: from === 0 ? event.id : stableId(`${event.id}:${from}`),
        correlationId: event.correlationId,
      });
    }
  }

  /**
   * SPK-COMMS-002, SPK-REG-010: enrollment.enrollment_transferred → `registration_outcome` to the
   * participant and the holders of `receive_messages` over them: from which activity to which, and
   * the next session of the new one. The place left emits no cancellation, so a move is one notice.
   */
  async enrollmentTransferred(
    trx: Trx,
    event: DomainEvent<EventPayload<typeof EnrollmentEvents.enrollmentTransferred>>,
  ): Promise<void> {
    const organizationId = event.organizationId;
    const { toEnrollmentId, fromOfferingId, toOfferingId, financialConsequence } = event.payload;
    const enrollment = await trx
      .selectFrom('enrollments')
      .select(['id', 'status', 'participant_person_id', 'selected_session_ids'])
      .where('organization_id', '=', organizationId)
      .where('id', '=', toEnrollmentId)
      .executeTakeFirst();
    // Canceled or moved on again meanwhile: that event tells the family where they stand.
    if (!enrollment || enrollment.status !== 'confirmed') return;
    const from = await this.offeringFacts(trx, organizationId, fromOfferingId);
    const to = await this.offeringFacts(trx, organizationId, toOfferingId);
    const name = to?.name ?? 'another activity';
    const days = enrollment.selected_session_ids;
    const next = await this.sessions.nextScheduledStart(
      trx,
      organizationId,
      toOfferingId,
      this.clock.now(),
      days && days.length > 0 ? days : null,
    );
    const money = transferMoney(financialConsequence);
    await this.compose(
      trx,
      enrollmentSystem(organizationId, 'enrollment.notify_enrollment_transferred'),
      event,
      {
        kind: 'registration_outcome',
        facilityId: to?.facilityId,
        subject: { type: 'enrollment', id: enrollment.id },
        audience: { subjectPersonIds: [enrollment.participant_person_id] },
        protected: true,
        title: noticeTitle('Registration moved to ', name),
        body: [
          `The registration moved from ${from?.name ?? 'another activity'} to ${name}.`,
          next && to?.timezone
            ? `The next session is on ${spokenDateTime(next, to.timezone)}.`
            : null,
          money,
        ]
          .filter(Boolean)
          .join(' '),
      },
    );
  }

  /**
   * SPK-YOUTH-004, SPK-COMMS-002: enrollment.makeup_issued → `registration_outcome`: the family
   * hears that it has a makeup, which session it replaces and until when it can be used. The staff
   * member's reason stays with staff.
   */
  async makeupIssued(
    trx: Trx,
    event: DomainEvent<EventPayload<typeof EnrollmentEvents.makeupIssued>>,
  ): Promise<void> {
    const organizationId = event.organizationId;
    const makeup = await trx
      .selectFrom('makeup_entitlements')
      .select([
        'id',
        'participant_person_id',
        'originating_session_id',
        'eligible_offering_ids',
        'expires_at',
        'status',
      ])
      .where('organization_id', '=', organizationId)
      .where('id', '=', event.payload.makeupEntitlementId)
      .executeTakeFirst();
    if (!makeup || makeup.status !== 'active') return;
    const missed = makeup.originating_session_id
      ? await this.sessions.sessionNow(trx, organizationId, makeup.originating_session_id)
      : undefined;
    const usable = (makeup.eligible_offering_ids as string[])[0] ?? null;
    const offering = await this.offeringFacts(
      trx,
      organizationId,
      missed ? missed.offeringId : usable,
    );
    const at = (instant: Date) => spokenDateTime(instant, offering?.timezone ?? 'UTC');
    await this.compose(
      trx,
      enrollmentSystem(organizationId, 'enrollment.notify_makeup_issued'),
      event,
      {
        kind: 'registration_outcome',
        facilityId: offering?.facilityId,
        subject: { type: 'makeup_entitlement', id: makeup.id },
        audience: { subjectPersonIds: [makeup.participant_person_id] },
        protected: true,
        title: 'You have a makeup session',
        body:
          (missed && offering
            ? `It replaces the ${offering.name} session on ${at(new Date(missed.scheduledStart))}. `
            : '') +
          `Choose another session to use it for by ${endOfUse(new Date(makeup.expires_at), offering?.timezone ?? 'UTC')}.`,
      },
    );
  }

  /** enrollment.application_decided → `registration_outcome`. */
  async applicationDecided(
    trx: Trx,
    event: DomainEvent<EventPayload<typeof EnrollmentEvents.applicationDecided>>,
  ): Promise<void> {
    const organizationId = event.organizationId;
    if (event.payload.status !== 'accepted' && event.payload.status !== 'declined') return;
    const offering = await this.offeringFacts(trx, organizationId, event.payload.offeringId);
    const accepted = event.payload.status === 'accepted';
    const next = accepted
      ? await this.afterApproval(trx, organizationId, event.payload.applicationId)
      : '';
    await this.compose(trx, enrollmentSystem(organizationId, 'enrollment.notify_outcome'), event, {
      kind: 'registration_outcome',
      facilityId: offering?.facilityId,
      subject: { type: 'application', id: event.payload.applicationId },
      audience: { subjectPersonIds: [event.payload.participantPersonId] },
      protected: true,
      title: accepted ? 'Registration approved' : 'Registration not approved',
      body: accepted
        ? `The registration for ${offering?.name ?? 'the activity'} was approved. ${next}`
        : `The registration for ${offering?.name ?? 'the activity'} was not approved. Contact the facility for details.`,
    });
  }

  /**
   * SPK-REG-007, SPK-UX-001: what the family does with an approval. The registration it was asked
   * in can be finished while it is still open or its place is still held; one whose place ran out
   * cannot, and is started again with the approval kept (ApplicationsService.findCurrent).
   */
  private async afterApproval(
    trx: Trx,
    organizationId: string,
    applicationId: string,
  ): Promise<string> {
    const basket = await trx
      .selectFrom('basket_lines')
      .innerJoin('baskets', (join) =>
        join
          .onRef('baskets.organization_id', '=', 'basket_lines.organization_id')
          .onRef('baskets.id', '=', 'basket_lines.basket_id'),
      )
      .select(['baskets.status', 'baskets.hold_expires_at'])
      .where('basket_lines.organization_id', '=', organizationId)
      .where('basket_lines.application_id', '=', applicationId)
      .orderBy('baskets.created_at', 'desc')
      .orderBy('baskets.id', 'desc')
      .executeTakeFirst();
    const ended =
      basket !== undefined &&
      (basket.status === 'expired' ||
        basket.status === 'abandoned' ||
        (basket.status === 'held' &&
          basket.hold_expires_at !== null &&
          new Date(basket.hold_expires_at) <= this.clock.now()));
    return ended
      ? 'Register again in the app to pay; the approval is kept.'
      : 'Complete it in the app to keep the place.';
  }

  /**
   * enrollment.waitlist_left → `registration_outcome` when offer generation retired an entry no
   * offer could ever be accepted for (CAPABILITIES-04, SPK-YOUTH-004, GAPS-TRIAGE-01), or the
   * facility canceled the session it waited for (R2-JOURNEYS-01): the family
   * learns that they no longer wait, why, and what to do instead. Other departures send nothing
   * here: the family withdrew or declined, staff removed the entry with their own reason, or the
   * participant already holds the place (`equivalent_entitlement`).
   */
  async waitlistRetired(
    trx: Trx,
    event: DomainEvent<EventPayload<typeof EnrollmentEvents.waitlistLeft>>,
  ): Promise<void> {
    if (event.payload.status !== 'removed') return;
    const organizationId = event.organizationId;
    const entry = await trx
      .selectFrom('waitlist_entries')
      .select(['offering_id', 'participant_person_id', 'removal_reason', 'status'])
      .where('organization_id', '=', organizationId)
      .where('id', '=', event.payload.waitlistEntryId)
      .executeTakeFirst();
    const copy = entry?.removal_reason ? RETIREMENT_NOTICES.get(entry.removal_reason) : undefined;
    if (!entry || entry.status !== 'removed' || !copy) return;
    const offering = await this.offeringFacts(trx, organizationId, entry.offering_id);
    await this.compose(
      trx,
      enrollmentSystem(organizationId, 'enrollment.notify_waitlist_retired'),
      event,
      {
        kind: 'registration_outcome',
        facilityId: offering?.facilityId,
        subject: { type: 'waitlist_entry', id: event.payload.waitlistEntryId },
        audience: { subjectPersonIds: [entry.participant_person_id] },
        protected: true,
        title: 'No longer on the waitlist',
        body: copy(offering?.name ?? 'the activity you were waiting for'),
      },
    );
  }
}

/**
 * R2-JOURNEYS-04 (SPK-COMMS-002 "Registration outcome") copy per intent (plain operational copy).
 * Only offerings with catalog sessions put anything in the family calendar (catalog sessions and
 * session bookings; SPK-YOUTH-007): a league or team registration has fixtures instead, published
 * with the team's schedule (competition), and an individual league player is placed on a team
 * first (the placement notice follows; SPK-PLACE-002, SPK-PLACE-003).
 */
export function registrationConfirmedCopy(
  intent: RegistrationIntent,
  name: string,
): { title: string; body: string } {
  switch (intent) {
    case 'membership':
      return { title: 'Membership confirmed', body: `The membership ${name} is confirmed.` };
    case 'package_purchase':
      return {
        title: 'Session package confirmed',
        body: `The session package ${name} is confirmed; its sessions can be booked in the app.`,
      };
    case 'individual_league':
      return {
        title: 'Registration confirmed',
        body: `The registration for ${name} is confirmed. You are told when a team placement is made; the team's fixtures then appear in the app once its schedule is published.`,
      };
    case 'join_team':
    case 'create_team_entry':
      return {
        title: 'Registration confirmed',
        body: `The registration for ${name} is confirmed. The team's fixtures appear in the app once its schedule is published.`,
      };
    default:
      return {
        title: 'Registration confirmed',
        body: `The registration for ${name} is confirmed. Its sessions appear in the family calendar.`,
      };
  }
}

/** What ended, in the words the confirmation used (`registrationConfirmedCopy`). */
function registrationCanceledCopy(
  intent: RegistrationIntent,
  name: string,
): { title: string; body: string } {
  switch (intent) {
    case 'membership':
      return { title: 'Membership canceled: ', body: `The membership ${name} is canceled.` };
    case 'package_purchase':
      return {
        title: 'Session package canceled: ',
        body: `The session package ${name} is canceled.`,
      };
    default:
      return {
        title: 'Registration canceled: ',
        body: `The registration for ${name} is canceled, and the place was given back.`,
      };
  }
}

/**
 * SPK-REG-010, §4.7 invariant 12: what happens to the money of a canceled registration, from the
 * recorded consequence. No amount: the reader may not be the person who paid. How a consequence is
 * settled is DEC-009 (pending), so nothing here says that money has moved.
 */
export function cancellationMoney(consequence: FinancialConsequence): string | null {
  switch (consequence.kind) {
    case 'refund':
      return consequence.amountMinor === 0
        ? 'Under the cancellation terms, no money is returned.'
        : 'A refund is due to the person who paid, who gets a message when it is made.';
    case 'credit':
      return consequence.amountMinor === 0
        ? 'Under the cancellation terms, no money is returned.'
        : 'The person who paid is due a credit for it.';
    case 'charge':
      return 'A fee may be due; the front desk contacts the person who paid.';
    case 'review_required':
      return 'Staff are checking what happens to the payment and contact the person who paid.';
    case 'none':
      return null;
  }
}

/** The money of a moved registration, in the words of `cancellationMoney`. */
export function transferMoney(consequence: FinancialConsequence): string | null {
  switch (consequence.kind) {
    case 'refund':
      return 'The new place costs less; a refund is due to the person who paid.';
    case 'credit':
      return 'The new place costs less; the person who paid is due a credit.';
    case 'charge':
      return 'The new place costs more; the front desk contacts the person who paid about the difference.';
    case 'review_required':
      return 'Staff are checking whether the price changes and contact the person who paid.';
    case 'none':
      return null;
  }
}

/**
 * What a session cancellation did with what the booking was paid with (plain operational copy):
 * returned, or kept and reviewed by staff (the owned
 * `enrollment.canceled_session_entitlement_pending` exception; POL-007, POL-041, DEC-003 pending).
 * A booking that cost nothing says nothing more.
 */
export function canceledBookingOutcome(
  basis: string,
  disposition: string | null,
  makeupReturned: boolean,
): string | null {
  if (basis === 'makeup') {
    return makeupReturned
      ? 'The makeup can be used for another session.'
      : 'Staff review what happens to the makeup.';
  }
  const what =
    basis === 'package' ? 'package credit' : basis === 'membership' ? 'membership session' : null;
  // An unlimited membership counts no session, so nothing was used or kept.
  if (!what || disposition === null) return null;
  return disposition === 'returned'
    ? `The ${what} was given back.`
    : `Staff review what happens to the ${what}.`;
}

/** Notice copy per retirement reason (`WaitlistRetirementReason` other than an equivalent place). */
const RETIREMENT_NOTICES = new Map<string, (offeringName: string) => string>([
  [
    'session_payment_unavailable',
    (name) =>
      `The session of ${name} you were waiting for now has a price, and a single session cannot be paid for in the app yet, so you are no longer on its waitlist. A session that owes nothing can still be booked.`,
  ],
  [
    'booking_required',
    (name) =>
      `${name} is requested as a booking with its space, equipment and staff, not from a waitlist, so you are no longer on its waitlist. Request the booking instead.`,
  ],
  [
    'session_canceled',
    (name) =>
      `The session of ${name} you were waiting for was canceled by the facility, so you are no longer on its waitlist.`,
  ],
  [
    'tier_required',
    (name) =>
      `${name} is now sold by price option (for example by the week or by the day), and your place on its waitlist did not say which one, so you are no longer on its waitlist. Join again and choose the option you want.`,
  ],
  [
    'selection_not_available',
    (name) =>
      `What you were waiting for in ${name} can no longer be bought as you chose it (a price option ended, a day has passed or was canceled, or an extra is no longer offered), so you are no longer on its waitlist. Join again with what is offered now.`,
  ],
  [
    'makeup_redemption_required',
    (name) =>
      `A makeup seat in ${name} is taken by redeeming the makeup for a session with a free seat, not from a waitlist, so you are no longer on its waitlist.`,
  ],
]);
