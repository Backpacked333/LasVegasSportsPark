import { Inject, Injectable } from '@nestjs/common';
import {
  DomainError,
  errors,
  type FamilyCalendar,
  type FamilyCalendarItem,
  type FamilyCalendarQuery,
  type OfferingSession,
  type Principal,
} from '@sportspark/contracts';
import { spanOverlaps, type Db } from '@sportspark/db';
import {
  AuthorizationService,
  CLOCK,
  DATABASE,
  FacilityDirectory,
  type Clock,
} from '../../../kernel';
import { OFFERING_LOOKUP_PORT, type OfferingLookupPort } from '../../catalog';
import { RelationshipAuthority } from '../../identity';
import { localDateOf } from '../../scheduling';
import { EnrollmentActions } from '../enrollment.actions';
import { organizationOf } from '../enrollment.shared';
import { attendedSessions } from './attended-sessions';
import { CatalogSessions } from './catalog-sessions';
import { EnrollmentsService } from './enrollments.service';

/** Upper bound on a calendar window so one request stays a bounded, paginated-style read (§4.5). */
const MAX_WINDOW_DAYS = 120;

/** An item the facility canceled: shown as off, and not a commitment any more (SPK-AT-009). */
const CANCELED = 'canceled';

/**
 * Family coordination (SPK-YOUTH-007). One calendar for the acting adult and every person they
 * currently hold `view` over: the sessions each active enrollment attends (every session, or the
 * days chosen under a price tier, SPK-PAY-014) and session bookings (pickup, trial, makeup). A
 * session the facility canceled stays on the calendar as `canceled` from today on, so a family sees
 * that it is off rather than finding it gone (SPK-AT-009); it overlaps nothing. Overlapping commitments are highlighted, never prevented — a parent may knowingly accept
 * an overlap; physical resource and staffing conflicts are enforced separately (scheduling,
 * capacity pools). Authority comes from identity's current grants, never from household
 * membership (§4.5), and is re-checked per person through the kernel authorization path.
 */
@Injectable()
export class FamilyCalendarService {
  constructor(
    @Inject(DATABASE) private readonly db: Db,
    @Inject(CLOCK) private readonly clock: Clock,
    private readonly authorization: AuthorizationService,
    private readonly authorities: RelationshipAuthority,
    private readonly enrollments: EnrollmentsService,
    private readonly sessions: CatalogSessions,
    @Inject(OFFERING_LOOKUP_PORT) private readonly offerings: OfferingLookupPort,
    private readonly facilities: FacilityDirectory,
  ) {}

  async get(principal: Principal, query: FamilyCalendarQuery): Promise<FamilyCalendar> {
    const organizationId = organizationOf(principal);
    if (!principal.personId) throw errors.authenticationRequired();
    const from = new Date(query.from);
    const to = new Date(query.to);
    if (to.getTime() <= from.getTime())
      throw errors.validation('to must be after from.', { path: 'to' });
    if (to.getTime() - from.getTime() > MAX_WINDOW_DAYS * 86_400_000) {
      throw errors.validation(`A calendar window spans at most ${MAX_WINDOW_DAYS} days.`, {
        path: 'to',
      });
    }
    const authorities = await this.authorities.authoritiesOf(organizationId, principal.personId);
    const candidates = [
      principal.personId,
      ...authorities.filter((a) => a.permissions.includes('view')).map((a) => a.subjectPersonId),
    ];
    const personIds: string[] = [];
    for (const personId of [...new Set(candidates)]) {
      const decision = await this.authorization.decide(
        principal,
        EnrollmentActions.readFamilyCalendar,
        {
          type: 'family_calendar',
          organizationId,
          subjectPersonIds: [personId],
          protected: true,
        },
      );
      if (decision.allowed) personIds.push(personId);
    }

    const items: FamilyCalendarItem[] = [];
    interface OfferingPlace {
      name: string;
      place: string | null;
      spaceResourceId: string | null;
    }
    /** The one space a place names; null for none or several (which one is not known). */
    const oneSpace = (resourceIds: readonly string[] | undefined): string | null =>
      resourceIds?.length === 1 ? (resourceIds[0] ?? null) : null;
    const titles = new Map<string, OfferingPlace>();
    const offeringOf = async (offeringId: string): Promise<OfferingPlace> => {
      if (!titles.has(offeringId)) {
        const snapshot = await this.offerings.getOffering(
          organizationId,
          offeringId,
          this.clock.now(),
        );
        titles.set(offeringId, {
          name: snapshot?.offering.name ?? 'Activity',
          place: snapshot?.offering.locationLabel?.trim() || null,
          spaceResourceId: oneSpace(snapshot?.offering.staff?.location.resourceIds),
        });
      }
      return titles.get(offeringId) as OfferingPlace;
    };
    const titleOf = async (offeringId: string): Promise<string> =>
      (await offeringOf(offeringId)).name;
    // Handoff M 1h (SPK-YOUTH-007): the space a commitment is in, so back-to-back events at
    // different spaces can be named: the session's own place, else the offering's. The space's
    // id follows the same source as the label, so the two never name different places.
    const placeOf = async (
      offeringId: string,
      session: { location: { label?: string; resourceIds?: string[] } | null } | undefined,
    ): Promise<{ place: string | null; spaceResourceId: string | null }> => {
      const offering = await offeringOf(offeringId);
      const own = session?.location;
      const ownLabel = own?.label?.trim() || null;
      if (own && (ownLabel || (own.resourceIds?.length ?? 0) > 0)) {
        return { place: ownLabel ?? offering.place, spaceResourceId: oneSpace(own.resourceIds) };
      }
      return { place: offering.place, spaceResourceId: offering.spaceResourceId };
    };

    const enrollments = await this.enrollments.activeEnrollmentsOf(
      this.db,
      organizationId,
      personIds,
    );
    const sessionsByOffering = new Map<string, OfferingSession[]>();
    for (const enrollment of enrollments) {
      if (!sessionsByOffering.has(enrollment.offering_id)) {
        // SPK-YOUTH-007, §5.9: sessions that overlap this calendar, not the offering's history.
        sessionsByOffering.set(enrollment.offering_id, [
          ...(await this.sessions.overlapping(organizationId, enrollment.offering_id, {
            from,
            to,
          })),
          ...(await this.sessions.canceledOverlapping(organizationId, enrollment.offering_id, {
            from,
            to,
          })),
        ]);
      }
      // SPK-PAY-014 (PA-03): only the sessions the participant attends. A child registered for
      // two days of a camp week has two calendar items, not five (`attended-sessions.ts`).
      for (const session of attendedSessions(
        enrollment.selected_session_ids,
        sessionsByOffering.get(enrollment.offering_id) ?? [],
      )) {
        const start = new Date(session.scheduledStart);
        const end = new Date(session.scheduledEnd);
        if (end <= from || start >= to) continue;
        items.push({
          id: `enrollment:${enrollment.id}:${session.id}`,
          personId: enrollment.participant_person_id,
          kind: 'enrollment_session',
          enrollmentId: enrollment.id,
          sessionBookingId: null,
          bookingKind: null,
          offeringId: enrollment.offering_id,
          sessionId: session.id,
          title: await titleOf(enrollment.offering_id),
          ...(await placeOf(enrollment.offering_id, session)),
          start: start.toISOString(),
          end: end.toISOString(),
          status: session.status === 'canceled' ? CANCELED : enrollment.status,
          facilityId: null,
          timezone: null,
        });
      }
    }

    if (personIds.length > 0) {
      const inWindow = this.db
        .selectFrom('session_bookings')
        .selectAll()
        .where('organization_id', '=', organizationId)
        .where('participant_person_id', 'in', personIds)
        .where(spanOverlaps('scheduled_start', 'scheduled_end', from, to));
      // SPK-YOUTH-007, §5.9: the live-booking span index (0533), not every earlier booking.
      const live = await inWindow.where('status', 'in', ['pending', 'confirmed']).execute();
      // Canceled with its session by the facility; one the family canceled itself is not shown.
      const canceledWithSession = await inWindow
        .where('status', '=', 'canceled')
        .where('cancel_cause', '=', 'session_canceled')
        .execute();
      for (const booking of [...live, ...canceledWithSession]) {
        // R2-JOURNEYS-01 (SPK-AT-009 consistent publication): a booking of a session the facility
        // canceled is shown as canceled, even before its cancellation follow-up has run.
        const known = sessionsByOffering
          .get(booking.offering_id)
          ?.find((s) => s.id === booking.session_id);
        const session =
          known ??
          (await this.sessions
            .get(organizationId, booking.offering_id, booking.session_id)
            .catch((error: unknown) => {
              if (DomainError.is(error) && error.code === 'NOT_FOUND') return undefined;
              throw error;
            }));
        items.push({
          id: `booking:${booking.id}`,
          personId: booking.participant_person_id,
          kind: 'session_booking',
          enrollmentId: null,
          sessionBookingId: booking.id,
          bookingKind: booking.kind,
          offeringId: booking.offering_id,
          sessionId: booking.session_id,
          title: await titleOf(booking.offering_id),
          ...(await placeOf(booking.offering_id, session)),
          start: new Date(booking.scheduled_start).toISOString(),
          end: new Date(booking.scheduled_end).toISOString(),
          status: session?.status === 'canceled' ? CANCELED : booking.status,
          facilityId: null,
          timezone: null,
        });
      }
    }

    // ENR-02 (SPK-SCHED-008): each item carries its facility and the zone its times are local to.
    const facilityOf = await this.offerings.facilitiesOfOfferings(organizationId, [
      ...new Set(items.map((i) => i.offeringId)),
    ]);
    const zones = await this.facilities.describe(organizationId, [...new Set(facilityOf.values())]);
    for (const item of items) {
      const facilityId = facilityOf.get(item.offeringId) ?? null;
      item.facilityId = facilityId;
      item.timezone = facilityId ? (zones.get(facilityId)?.timezone ?? null) : null;
    }
    // What was canceled matters from today on, on the facility's calendar; a past one is history.
    const now = this.clock.now();
    const shown = items.filter(
      (item) =>
        item.status !== CANCELED ||
        localDateOf(item.timezone ?? 'UTC', new Date(item.start)) >=
          localDateOf(item.timezone ?? 'UTC', now),
    );
    shown.sort((a, b) => a.start.localeCompare(b.start) || a.id.localeCompare(b.id));
    return {
      from: from.toISOString(),
      to: to.toISOString(),
      participantPersonIds: personIds,
      items: shown,
      overlaps: overlapsOf(shown.filter((item) => item.status !== CANCELED)),
    };
  }
}

/**
 * Two items of one occurrence: the same session of the same offering at the same times (two
 * children in one class). The family is in one place then: not an overlap (tour issue 2-1).
 */
function sameOccurrence(a: FamilyCalendarItem, b: FamilyCalendarItem): boolean {
  return (
    a.offeringId === b.offeringId &&
    a.sessionId === b.sessionId &&
    Date.parse(a.start) === Date.parse(b.start) &&
    Date.parse(a.end) === Date.parse(b.end)
  );
}

/**
 * Every pair of commitments whose time ranges intersect (half-open), across the whole family
 * (SPK-YOUTH-007); two items of the same occurrence are one commitment, not an overlap.
 */
export function overlapsOf(items: readonly FamilyCalendarItem[]): FamilyCalendar['overlaps'] {
  const out: FamilyCalendar['overlaps'] = [];
  for (let i = 0; i < items.length; i += 1) {
    const a = items[i] as FamilyCalendarItem;
    for (let j = i + 1; j < items.length; j += 1) {
      const b = items[j] as FamilyCalendarItem;
      if (b.start >= a.end) break; // sorted by start: nothing later can overlap a
      if (sameOccurrence(a, b)) continue;
      if (a.start < b.end && b.start < a.end) {
        out.push({
          itemIds: [a.id, b.id],
          personIds: [...new Set([a.personId, b.personId])],
          start: a.start > b.start ? a.start : b.start,
          end: a.end < b.end ? a.end : b.end,
        });
      }
    }
  }
  return out;
}
