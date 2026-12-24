import { Inject, Injectable } from '@nestjs/common';
import { systemPrincipal, type DomainEvent, type EventPayload } from '@sportspark/contracts';
import type { Db } from '@sportspark/db';
import { FacilityDirectory, type Trx } from '../../../kernel';
import type {
  ClosureImpactContribution,
  EventChanged,
  EventsChangedTogether,
  ImpactedEventRef,
  SchedulePublished,
} from '../../scheduling';
import { FIXTURE_PORT, type FixturePort } from '../../competition';
import { SESSION_AUDIENCE_PORT, type SessionAudiencePort } from '../ports';
import { uniqueStrings } from '../communications.shared';
import { AudienceResolver } from './audience-resolver';
import { CalendarEntriesService } from './calendar-entries.service';
import { NotificationsService } from './notifications.service';
import {
  describeTogether,
  digestItems,
  digestKey,
  digestKind,
  type DigestItem,
} from './schedule-digest';
import { describe, describePublication, noticeKindFor, type GameFacts } from './schedule-text';

type EventChangedPayload = EventPayload<typeof EventChanged>;
type GroupPayload = EventPayload<typeof EventsChangedTogether>;
type SchedulePublishedPayload = EventPayload<typeof SchedulePublished>;

/** `AudienceSchema`'s own bounds; a wider group is told in several messages, never cut short. */
const MAX_PERSONS = 500;
const MAX_TEAMS = 100;

/** Somebody the events are for: a person or a team, and which of the group's events. */
interface Party {
  type: 'person' | 'team';
  id: string;
  /** Known only from an enrollment or booking: the notice is protected (§4.7 invariant 10). */
  enrolled: boolean;
  events: Set<string>;
}

/** The people one message goes to: they are told of exactly the same events. */
interface DigestMessage {
  eventIds: string[];
  recipientPersonIds: string[];
  parties: Party[];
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
    private readonly resolver: AudienceResolver,
    private readonly facilities: FacilityDirectory,
    @Inject(SESSION_AUDIENCE_PORT) private readonly sessionAudience: SessionAudiencePort,
    @Inject(FIXTURE_PORT) private readonly fixtures: FixturePort,
  ) {}

  /** What the notice says beyond the event itself, when the event is a league game. */
  private async gameFacts(
    trx: Trx,
    organizationId: string,
    {
      change,
      sourceType,
      sourceId,
      after,
    }: Pick<EventChangedPayload, 'change' | 'sourceType' | 'sourceId' | 'after'>,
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
    // One of several changes made together: `onEventsChangedTogether` tells people about them all.
    if (payload.groupId) return;
    const kind = noticeKindFor(payload);
    if (!kind) return;
    // SPK-AT-009, SPK-COMMS-002: a youth session event commits no person or team; the enrolled
    // and booked participants of its catalog sessions (their guardians) are told as well.
    const participants = await this.sessionAudience.participantsOfSchedulingEvent(
      trx,
      event.organizationId,
      payload.eventId,
      { canceled: payload.change === 'canceled' },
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

  /**
   * SPK-COMMS-002, SPK-COMMS-005: a published schedule or a changed series is one message per
   * person, not one per event. Everyone is told of exactly the events they, their children or
   * their teams are in; people with the same events share one notice. Someone with a single event
   * in the group gets the ordinary notice about it.
   */
  async onEventsChangedTogether(trx: Trx, event: DomainEvent<GroupPayload>): Promise<void> {
    const { organizationId, payload } = event;
    // A change with a newer one already applied is left out: the newer one's notice has the
    // current details (SPK-COMMS-005, §4.12).
    const known = await this.entries.revisionsOf(
      trx,
      organizationId,
      payload.changes.map((c) => c.eventId),
    );
    const items = digestItems(payload.changes).filter(
      (item) => item.revision >= (known.get(item.eventId) ?? 0),
    );
    if (items.length === 0) return;
    for (const item of items) item.facts = await this.gameFacts(trx, organizationId, item);
    const parties = await this.partiesOf(trx, organizationId, items);
    const system = systemPrincipal(organizationId, 'scheduling.notices');
    for (const [part, message] of (
      await this.messagesFor(trx, organizationId, parties)
    ).entries()) {
      const mine = items.filter((i) => message.eventIds.includes(i.eventId));
      const [only] = mine;
      const single = mine.length === 1 && only ? only : null;
      const text = describeTogether(mine, payload.reason);
      const ids = (type: Party['type']) =>
        message.parties.filter((p) => p.type === type).map((p) => p.id);
      await this.notifications.composeAndQueueIn(
        trx,
        system,
        {
          kind: digestKind(mine),
          category: 'operational',
          facilityId: payload.facilityId,
          subject: single
            ? { type: 'event', id: single.eventId }
            : payload.publicationId
              ? { type: 'publication', id: payload.publicationId }
              : { type: 'event_group', id: payload.groupId },
          audience: { subjectPersonIds: ids('person'), teamEntryIds: ids('team') },
          title: text.title,
          body: text.body,
          ...(single?.before ? { detailsBefore: single.before } : {}),
          ...(single?.after ? { detailsAfter: single.after } : {}),
          protected: message.parties.some((p) => p.enrolled),
          sourceEventId: digestKey(event.id, message.eventIds, part),
          correlationId: event.correlationId,
        },
        {
          recipientPersonIds: message.recipientPersonIds,
          ...(single
            ? {}
            : {
                events: mine.map((i) => ({
                  eventId: i.eventId,
                  kind: i.kind,
                  before: i.before,
                  after: i.after,
                })),
              }),
        },
      );
    }
  }

  /** Every person and team the events are for, each with their events. */
  private async partiesOf(
    trx: Trx,
    organizationId: string,
    items: readonly DigestItem[],
  ): Promise<Party[]> {
    const parties = new Map<string, Party>();
    const add = (type: Party['type'], id: string, eventId: string, enrolled: boolean): void => {
      const key = `${type}:${id}`;
      const party = parties.get(key) ?? { type, id, enrolled, events: new Set<string>() };
      party.enrolled ||= enrolled;
      party.events.add(eventId);
      parties.set(key, party);
    };
    for (const item of items) {
      for (const c of item.commitments) {
        if (c.partyType !== 'equipment') add(c.partyType, c.partyId, item.eventId, false);
      }
      for (const personId of await this.sessionAudience.participantsOfSchedulingEvent(
        trx,
        organizationId,
        item.eventId,
        { canceled: item.change === 'canceled' },
      )) {
        add('person', personId, item.eventId, true);
      }
    }
    return [...parties.values()];
  }

  /** The people behind the parties, from current permissions, grouped by the events they share. */
  private async messagesFor(
    trx: Trx,
    organizationId: string,
    parties: readonly Party[],
  ): Promise<DigestMessage[]> {
    const reachedBy = new Map<string, Party[]>();
    for (const party of parties) {
      const recipients = await this.resolver.resolve(
        organizationId,
        {
          subjectPersonIds: party.type === 'person' ? [party.id] : [],
          teamEntryIds: party.type === 'team' ? [party.id] : [],
          staffRoles: [],
          personIds: [],
          facilityId: null,
        },
        trx,
      );
      for (const r of recipients) {
        reachedBy.set(r.personId, [...(reachedBy.get(r.personId) ?? []), party]);
      }
    }
    const messages = new Map<string, DigestMessage[]>();
    for (const [personId, own] of [...reachedBy].sort(([a], [b]) => (a < b ? -1 : 1))) {
      const eventIds = uniqueStrings(own.flatMap((p) => [...p.events])).sort();
      const key = eventIds.join(',');
      const same = messages.get(key) ?? [];
      messages.set(key, same);
      let message = same.at(-1);
      const together = new Set([...(message?.parties ?? []), ...own]);
      const count = (type: Party['type']) => [...together].filter((p) => p.type === type).length;
      if (!message || count('person') > MAX_PERSONS || count('team') > MAX_TEAMS) {
        message = { eventIds, recipientPersonIds: [], parties: [] };
        same.push(message);
      }
      message.recipientPersonIds.push(personId);
      message.parties = [...new Set([...message.parties, ...own])];
    }
    return [...messages.values()].flat();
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
    // Notices about several events at once name each of them (migration 1016).
    const together = await db
      .selectFrom('notification_events as e')
      .innerJoin('notifications as n', (join) =>
        join
          .onRef('n.organization_id', '=', 'e.organization_id')
          .onRef('n.id', '=', 'e.notification_id'),
      )
      .select(['n.id', 'e.event_id', 'e.kind', 'n.status'])
      .where('e.organization_id', '=', organizationId)
      .where(
        'e.event_id',
        'in',
        events.map((e) => e.eventId),
      )
      .where('n.status', 'in', ['composed', 'queued'])
      .orderBy('n.id')
      .orderBy('e.event_id')
      .execute();
    return {
      messages: [...rows.map((r) => ({ ...r, event_id: r.subject_id as string })), ...together].map(
        (r) => ({
          notificationId: r.id,
          eventId: r.event_id,
          kind: r.kind,
          status: r.status,
        }),
      ),
    };
  }

  /**
   * Staff summary of a publication (SPK-SCHED-006, SPK-UX-006): what went out and what is still to
   * do, in words. The obligations' codes and the draft's record id stay on the publication.
   */
  async onSchedulePublished(trx: Trx, event: DomainEvent<SchedulePublishedPayload>): Promise<void> {
    const payload = event.payload;
    const facility = (
      await this.facilities.describe(event.organizationId, [payload.facilityId], trx)
    ).get(payload.facilityId);
    const text = describePublication(payload, facility?.timezone ?? 'UTC');
    await this.notifications.composeAndQueueIn(
      trx,
      systemPrincipal(event.organizationId, 'scheduling.notices'),
      {
        kind: 'schedule_published',
        category: 'operational',
        facilityId: payload.facilityId,
        subject: { type: 'publication', id: payload.publicationId },
        audience: { staffRoles: ['scheduler', 'league_manager'], facilityId: payload.facilityId },
        title: text.title,
        body: text.body,
        protected: false,
        sourceEventId: event.id,
        correlationId: event.correlationId,
      },
    );
  }
}
