import { Inject, Injectable } from '@nestjs/common';
import {
  systemPrincipal,
  type DomainEvent,
  type EventDetails,
  type EventPayload,
  type NotificationKindValue,
} from '@sportspark/contracts';
import type { Db } from '@sportspark/db';
import type { Trx } from '../../../kernel';
import type {
  ClosureImpactContribution,
  EventChanged,
  ImpactedEventRef,
  SchedulePublished,
} from '../../scheduling';
import { FIXTURE_PORT, type FixturePort } from '../../competition';
import { SESSION_AUDIENCE_PORT, type SessionAudiencePort } from '../ports';
import { noticeTitle, uniqueStrings } from '../communications.shared';
import { CalendarEntriesService } from './calendar-entries.service';
import { NotificationsService } from './notifications.service';

type EventChangedPayload = EventPayload<typeof EventChanged>;
type SchedulePublishedPayload = EventPayload<typeof SchedulePublished>;

export interface GameFacts {
  /** SPK-FIX-002: the game lost its event but is still to be played; it is not a canceled game. */
  waitsForDate?: boolean;
  /** SPK-CAP-003: the game had another date before, so earlier answers no longer count. */
  hasNewDate?: boolean;
}

/**
 * SPK-FIX-002: a game without its event that is still to be played. The notice is written after
 * the change, so the game can read `scheduled` here: it already has its new date, or the league has
 * not marked it yet. A game that is called off is `canceled` in the same transaction as its event.
 */
const WAITS_FOR_DATE: ReadonlySet<string> = new Set(['postponed', 'unscheduled', 'scheduled']);

/**
 * Outbox consumers for scheduling facts (SPK-COMMS-002 "schedule publication or change",
 * "cancellation"; SPK-COMMS-005). Each notice carries the old and new practical details, is
 * addressed to the committed parties (their guardians through `receive_messages`) and names the
 * event as its subject so a newer change suppresses an older unsent reminder. Draft events never
 * produce customer notices (SPK-SCHED-005). Every handler is idempotent under replay: the
 * composition is keyed on the source event id.
 */
@Injectable()
export class ScheduleNotices {
  constructor(
    private readonly notifications: NotificationsService,
    private readonly entries: CalendarEntriesService,
    @Inject(SESSION_AUDIENCE_PORT) private readonly sessionAudience: SessionAudiencePort,
    @Inject(FIXTURE_PORT) private readonly fixtures: FixturePort,
  ) {}

  /** What the notice says beyond the event itself, when the event is a league game. */
  private async gameFacts(
    trx: Trx,
    organizationId: string,
    { change, sourceType, sourceId, after }: EventChangedPayload,
  ): Promise<GameFacts> {
    if (sourceType !== 'fixture' || !sourceId) return {};
    const fixture = await this.fixtures.findFixture(organizationId, sourceId, trx);
    if (!fixture) return {};
    if (change === 'canceled') return { waitsForDate: WAITS_FOR_DATE.has(fixture.status) };
    const first = fixture.firstScheduledStart?.getTime();
    return {
      hasNewDate:
        first !== undefined && !!after && first !== new Date(after.scheduledStart).getTime(),
    };
  }

  async onEventChanged(trx: Trx, event: DomainEvent<EventChangedPayload>): Promise<void> {
    // SPK-COMMS-005 / §4.12: a newer change of this event was already projected and noticed, and
    // its notice carries the current details; a late older change must neither suppress it nor
    // follow a cancellation, so it composes nothing.
    if ((await this.entries.applyEventChange(trx, event)) === 'stale') return;
    const payload = event.payload;
    const kind = noticeKindFor(payload);
    if (!kind) return;
    // SPK-AT-009, SPK-COMMS-002: a youth session event commits no person or team; the enrolled
    // and booked participants of its catalog sessions (their guardians) are told as well.
    const participants = await this.sessionAudience.participantsOfSchedulingEvent(
      trx,
      event.organizationId,
      payload.eventId,
    );
    const subjectPersonIds = uniqueStrings([
      ...payload.commitments.filter((c) => c.partyType === 'person').map((c) => c.partyId),
      ...participants,
    ]);
    const teamEntryIds = uniqueStrings(
      payload.commitments.filter((c) => c.partyType === 'team').map((c) => c.partyId),
    );
    if (subjectPersonIds.length === 0 && teamEntryIds.length === 0) return;
    const text = describe(kind, payload, await this.gameFacts(trx, event.organizationId, payload));
    await this.notifications.composeAndQueueIn(
      trx,
      systemPrincipal(event.organizationId, 'scheduling.notices'),
      {
        kind,
        category: 'operational',
        facilityId: payload.facilityId,
        subject: { type: 'event', id: payload.eventId },
        audience: { subjectPersonIds, teamEntryIds },
        title: text.title,
        body: text.body,
        ...(payload.before ? { detailsBefore: payload.before } : {}),
        ...(payload.after ? { detailsAfter: payload.after } : {}),
        // Who is enrolled is customer-private: recipients are re-checked before dispatch (§4.7
        // invariant 10).
        protected: participants.length > 0,
        sourceEventId: event.id,
        correlationId: event.correlationId,
      },
    );
  }

  /** SPK-SCHED-009 "messages": notices about the affected events that have not been sent yet. */
  async closureImpact(
    db: Db | Trx,
    organizationId: string,
    events: readonly ImpactedEventRef[],
  ): Promise<ClosureImpactContribution> {
    const rows = await db
      .selectFrom('notifications')
      .select(['id', 'subject_id', 'kind', 'status'])
      .where('organization_id', '=', organizationId)
      .where('subject_type', '=', 'event')
      .where(
        'subject_id',
        'in',
        events.map((e) => e.eventId),
      )
      .where('status', 'in', ['composed', 'queued'])
      .orderBy('id')
      .execute();
    return {
      messages: rows.map((r) => ({
        notificationId: r.id,
        eventId: r.subject_id as string,
        kind: r.kind,
        status: r.status,
      })),
    };
  }

  /** Staff summary of a publication group: what went out and which obligations remain. */
  async onSchedulePublished(trx: Trx, event: DomainEvent<SchedulePublishedPayload>): Promise<void> {
    const payload = event.payload;
    const obligations =
      payload.remainingObligations.length === 0
        ? 'No fixture obligations remain.'
        : `Remaining obligations: ${payload.remainingObligations
            .map((o) => `${o.code} (${o.owner}${o.deadline ? `, by ${o.deadline}` : ''})`)
            .join('; ')}.`;
    await this.notifications.composeAndQueueIn(
      trx,
      systemPrincipal(event.organizationId, 'scheduling.notices'),
      {
        kind: 'schedule_published',
        category: 'operational',
        facilityId: payload.facilityId,
        subject: { type: 'publication', id: payload.publicationId },
        audience: { staffRoles: ['scheduler', 'league_manager'], facilityId: payload.facilityId },
        title: `Schedule published: ${payload.eventIds.length} ${payload.eventIds.length === 1 ? 'event' : 'events'}`,
        body: `${payload.changes.length} change(s) were published from draft ${payload.draftId}. ${obligations}`,
        protected: false,
        sourceEventId: event.id,
        correlationId: event.correlationId,
      },
    );
  }
}

export function noticeKindFor(payload: EventChangedPayload): NotificationKindValue | null {
  switch (payload.change) {
    case 'created':
    case 'published':
      return payload.after?.status === 'published' ? 'schedule_published' : null;
    case 'moved':
    case 'resized':
    case 'resource_changed':
    case 'updated':
      return payload.after?.status === 'published' ? 'schedule_changed' : null;
    case 'canceled':
      return payload.before?.status === 'published' ? 'cancellation' : null;
  }
}

export function describe(
  kind: NotificationKindValue,
  payload: EventChangedPayload,
  { waitsForDate = false, hasNewDate = false }: GameFacts = {},
): { title: string; body: string } {
  const after = payload.after;
  const before = payload.before;
  const name = (after ?? before)?.title ?? 'Activity';
  switch (kind) {
    case 'schedule_changed':
      return {
        title: noticeTitle('Schedule changed: ', name),
        body: `Was: ${when(before)} at ${where(before)}. Now: ${when(after)} at ${where(after)}.${answerAgain(payload)}${reasonSuffix(payload.reason)}`,
      };
    case 'cancellation':
      if (waitsForDate) {
        return {
          title: noticeTitle('Postponed: ', name),
          body: `${name} on ${when(before)} at ${where(before)} is postponed. You will be told when it has a new date.${reasonSuffix(payload.reason)}`,
        };
      }
      return {
        title: noticeTitle('Canceled: ', name),
        body: `${name} on ${when(before)} at ${where(before)} has been canceled.${reasonSuffix(payload.reason)}`,
      };
    default:
      return {
        title: noticeTitle('Scheduled: ', name),
        body: `${name} is scheduled for ${when(after)} at ${where(after)}.${hasNewDate ? ANSWER_AGAIN : ''}`,
      };
  }
}

const reasonSuffix = (reason: string | null): string => (reason ? ` Reason: ${reason}` : '');

const ANSWER_AGAIN = ' Players: please answer again whether you can play.';

/** SPK-CAP-003: a player's answer was about the old time of a game, so it no longer counts. */
const answerAgain = ({ sourceType, before, after }: EventChangedPayload): string =>
  sourceType === 'fixture' && before && after && before.scheduledStart !== after.scheduledStart
    ? ANSWER_AGAIN
    : '';

/** Facility-local wall-clock rendering (SPK-SCHED-008); deterministic for a given zone. */
export function when(details: EventDetails | null): string {
  if (!details) return 'an unknown time';
  const formatter = new Intl.DateTimeFormat('en-US', {
    timeZone: details.timezone,
    weekday: 'short',
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  });
  const start = formatter.format(new Date(details.scheduledStart));
  const end = new Intl.DateTimeFormat('en-US', {
    timeZone: details.timezone,
    hour: 'numeric',
    minute: '2-digit',
  }).format(new Date(details.scheduledEnd));
  return `${start} to ${end}`;
}

export function where(details: EventDetails | null): string {
  if (!details || details.resources.length === 0) return 'an unassigned space';
  return details.resources.map((r) => r.name).join(', ');
}
