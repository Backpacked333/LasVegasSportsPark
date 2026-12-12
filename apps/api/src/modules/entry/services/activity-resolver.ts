import { Inject, Injectable } from '@nestjs/common';
import {
  DomainError,
  errors,
  systemPrincipal,
  type ActivityDetail,
  type ActivityRef,
} from '@sportspark/contracts';
import type { Db } from '@sportspark/db';
import { currentTransaction, DATABASE, type Trx } from '../../../kernel';
import { OfferingsService, SessionsService, WaiversService } from '../../catalog';
import { EventsService } from '../../scheduling';

/** What entry needs to know about the activity a record concerns, read from its owning module. */
export interface ResolvedActivity {
  detail: ActivityDetail;
  facilityId: string;
  timezone: string;
  facilitySettings: Record<string, unknown>;
  title: string;
  start: Date;
  end: Date;
  canceled: boolean;
  /**
   * When the owning module canceled the activity (its own clock), null while it is not canceled.
   * Attendance observed before this moment is a fact about an activity that was taking place
   * (R4-OPS-MODULES-06 rework, §4.15).
   */
  canceledAt: Date | null;
  /** Catalog offering of a session activity. */
  offeringId: string | null;
  /** The offering's name for a session activity (what a family registered for); absent for an event. */
  offeringName?: string;
  /** The scheduling event behind the activity (the event itself, or the session's event). */
  schedulingEventId: string | null;
  /** Forms the participant must have acknowledged (catalog required form policy versions). */
  requiredFormPolicyVersionIds: string[];
  /**
   * SPK-REG-011 (proposed): the waiver families the activity's offering requires, by policy key
   * (empty for an activity that is not an offering session).
   */
  requiredWaiverKeys: string[];
  /** For an event that schedules a competition fixture: the fixture id (event source). */
  fixtureId: string | null;
  /** People committed to the event by scheduling (officials, named participants). */
  personCommitments: string[];
  /**
   * SPK-PAY-014 (proposed amendment PA-03): for a session activity, when each scheduled session
   * of its offering starts, so arrival can name the days a participant is registered for when
   * this session is not one of them. Absent for an event.
   */
  offeringSessionStarts?: ReadonlyArray<{ sessionId: string; start: Date }>;
}

export interface FacilityFacts {
  id: string;
  timezone: string;
  settings: Record<string, unknown>;
}

/** When each scheduled session of an offering starts (`ResolvedActivity.offeringSessionStarts`). */
function sessionStarts(
  sessions: ReadonlyArray<{ id: string; status: string; scheduledStart: string }>,
): Array<{ sessionId: string; start: Date }> {
  return sessions
    .filter((s) => s.status === 'scheduled')
    .map((s) => ({ sessionId: s.id, start: new Date(s.scheduledStart) }));
}

export function activityKey(ref: ActivityRef): string {
  return ref.type === 'session'
    ? `session:${ref.offeringId}:${ref.sessionId}`
    : `event:${ref.eventId}`;
}

/** The activity reference of a stored entry record. */
export function refOf(detail: ActivityDetail): ActivityRef {
  if (detail.type === 'session') {
    if (!detail.offeringId || !detail.sessionId) {
      throw errors.internal('a session activity without its offering or session');
    }
    return { type: 'session', offeringId: detail.offeringId, sessionId: detail.sessionId };
  }
  return { type: 'event', eventId: detail.id };
}

/**
 * Resolves activities through the owning modules' exported services (§4.2): catalog offering
 * sessions (OfferingsService, SessionsService, and WaiversService for the waiver families an
 * offering requires) and scheduling events (EventsService). It never
 * reads their tables. Those services read through the root database, so resolution must happen
 * before or after a command's transaction, never inside it (under PGlite a root read inside an
 * open transaction would wait for the only connection); the guard turns that mistake into an
 * immediate error. The organization's system principal is used after the caller's command has
 * been scoped to that organization; cross-organization ids are simply not found.
 */
@Injectable()
export class ActivityResolver {
  constructor(
    @Inject(DATABASE) private readonly db: Db,
    private readonly offerings: OfferingsService,
    private readonly sessions: SessionsService,
    private readonly events: EventsService,
    private readonly waivers: WaiversService,
  ) {}

  async facility(organizationId: string, facilityId: string, trx?: Trx): Promise<FacilityFacts> {
    const row = await (trx ?? currentTransaction() ?? this.db)
      .selectFrom('facilities')
      .select(['id', 'timezone', 'settings'])
      .where('organization_id', '=', organizationId)
      .where('id', '=', facilityId)
      .executeTakeFirst();
    if (!row) throw errors.notFound('facility', facilityId);
    return { id: row.id, timezone: row.timezone, settings: row.settings };
  }

  async resolve(organizationId: string, ref: ActivityRef): Promise<ResolvedActivity> {
    if (currentTransaction()) {
      throw errors.internal('activities must be resolved outside the command transaction');
    }
    return ref.type === 'session'
      ? this.resolveSession(organizationId, ref.offeringId, ref.sessionId)
      : this.resolveEvent(organizationId, ref.eventId);
  }

  /** Resolves each distinct reference once; unresolvable ones map to null. */
  async resolveMany(
    organizationId: string,
    refs: readonly ActivityRef[],
  ): Promise<Map<string, ResolvedActivity | null>> {
    const out = new Map<string, ResolvedActivity | null>();
    for (const ref of refs) {
      const key = activityKey(ref);
      if (out.has(key)) continue;
      try {
        out.set(key, await this.resolve(organizationId, ref));
      } catch (error) {
        if (DomainError.is(error) && error.code === 'NOT_FOUND') out.set(key, null);
        else throw error;
      }
    }
    return out;
  }

  /**
   * The scheduled sessions of an offering that overlap the window at the facility (pass scans list
   * today's sessions for selection, SPK-ENTRY-003). Unknown offerings yield nothing.
   */
  async sessionsInWindow(
    organizationId: string,
    offeringId: string,
    facilityId: string,
    window: { start: Date; end: Date },
  ): Promise<ResolvedActivity[]> {
    if (currentTransaction()) {
      throw errors.internal('activities must be resolved outside the command transaction');
    }
    const system = systemPrincipal(organizationId, 'entry.activities');
    let offering;
    try {
      offering = await this.offerings.get(system, offeringId);
    } catch (error) {
      if (DomainError.is(error) && error.code === 'NOT_FOUND') return [];
      throw error;
    }
    if (offering.facilityId !== facilityId) return [];
    const facility = await this.facility(organizationId, facilityId);
    const sessions = await this.sessions.list(system, offeringId);
    const requiredWaiverKeys = await this.waivers.requiredKeys(organizationId, offeringId);
    return sessions
      .filter(
        (s) =>
          s.status === 'scheduled' &&
          new Date(s.scheduledStart).getTime() < window.end.getTime() &&
          new Date(s.scheduledEnd).getTime() > window.start.getTime(),
      )
      .map((session) => ({
        detail: {
          type: 'session' as const,
          id: session.id,
          offeringId,
          sessionId: session.id,
          eventId: session.schedulingEventId,
        },
        facilityId: facility.id,
        timezone: facility.timezone,
        facilitySettings: facility.settings,
        title: (session.title ?? `${offering.name} (session ${session.sequence})`).slice(0, 300),
        offeringName: offering.name,
        start: new Date(session.scheduledStart),
        end: new Date(session.scheduledEnd),
        canceled: false,
        canceledAt: null,
        offeringId,
        schedulingEventId: session.schedulingEventId,
        requiredFormPolicyVersionIds: [...offering.requiredFormPolicyVersionIds],
        requiredWaiverKeys,
        fixtureId: null,
        personCommitments: [],
        offeringSessionStarts: sessionStarts(sessions),
      }));
  }

  private async resolveSession(
    organizationId: string,
    offeringId: string,
    sessionId: string,
  ): Promise<ResolvedActivity> {
    const system = systemPrincipal(organizationId, 'entry.activities');
    const offering = await this.offerings.get(system, offeringId).catch((error: unknown) => {
      if (DomainError.is(error) && error.code === 'NOT_FOUND') {
        throw errors.notFound('session', sessionId);
      }
      throw error;
    });
    const sessions = await this.sessions.list(system, offeringId);
    const session = sessions.find((s) => s.id === sessionId);
    if (!session) throw errors.notFound('session', sessionId);
    const facility = await this.facility(organizationId, offering.facilityId);
    return {
      detail: {
        type: 'session',
        id: session.id,
        offeringId,
        sessionId: session.id,
        eventId: session.schedulingEventId,
      },
      facilityId: facility.id,
      timezone: facility.timezone,
      facilitySettings: facility.settings,
      title: (session.title ?? `${offering.name} (session ${session.sequence})`).slice(0, 300),
      offeringName: offering.name,
      start: new Date(session.scheduledStart),
      end: new Date(session.scheduledEnd),
      canceled: session.status === 'canceled',
      canceledAt: session.canceledAt ? new Date(session.canceledAt) : null,
      offeringId,
      schedulingEventId: session.schedulingEventId,
      requiredFormPolicyVersionIds: [...offering.requiredFormPolicyVersionIds],
      requiredWaiverKeys: await this.waivers.requiredKeys(organizationId, offeringId),
      fixtureId: null,
      personCommitments: [],
      offeringSessionStarts: sessionStarts(sessions),
    };
  }

  private async resolveEvent(organizationId: string, eventId: string): Promise<ResolvedActivity> {
    const system = systemPrincipal(organizationId, 'entry.activities');
    const event = await this.events.getEvent(system, eventId).catch((error: unknown) => {
      if (DomainError.is(error) && error.code === 'NOT_FOUND') {
        throw errors.notFound('event', eventId);
      }
      throw error;
    });
    const facility = await this.facility(organizationId, event.facilityId);
    return {
      detail: { type: 'event', id: event.id, offeringId: null, sessionId: null, eventId: event.id },
      facilityId: facility.id,
      timezone: facility.timezone,
      facilitySettings: facility.settings,
      title: event.title.slice(0, 300),
      start: new Date(event.scheduledStart),
      end: new Date(event.scheduledEnd),
      canceled: event.status === 'canceled',
      canceledAt: event.canceledAt ? new Date(event.canceledAt) : null,
      offeringId: null,
      schedulingEventId: event.id,
      requiredFormPolicyVersionIds: [],
      requiredWaiverKeys: [],
      fixtureId: event.sourceType === 'fixture' && event.sourceId ? event.sourceId : null,
      personCommitments: event.commitments
        .filter((c) => c.partyType === 'person')
        .map((c) => c.partyId),
    };
  }
}
