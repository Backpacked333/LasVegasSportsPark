import { Inject, Injectable } from '@nestjs/common';
import {
  systemPrincipal,
  type DomainEvent,
  type EventDetails,
  type EventPayload,
} from '@sportspark/contracts';
import type { Db } from '@sportspark/db';
import { CLOCK, FacilityDirectory, type Clock, type Trx } from '../../../kernel';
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
import { CalendarEntriesService, type CalendarEntryRow } from './calendar-entries.service';
import { NotificationsService } from './notifications.service';
import { OpenGroups, type OpenGroup, type SaidOfEvent } from './open-groups';
import {
  describeTogether,
  digestItems,
  digestKey,
  digestKind,
  inOrder,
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

/** The changes one domain event reports: a single change, or several made together. */
interface ChangeSet {
  facilityId: string;
  reason: string | null;
  /** What a message about several of the events is about: the publication or the group. */
  subject: { type: string; id: string };
  items: DigestItem[];
}

/**
 * SPK-FIX-002: a game without its event that is still to be played. The notice is written after
 * the change, so the game can read `scheduled` here: it already has its new date, or the league has
 * not marked it yet. A game that is called off is `canceled` in the same transaction as its event.
 */
const WAITS_FOR_DATE: ReadonlySet<string> = new Set(['postponed', 'unscheduled', 'scheduled']);

const spacesOf = (resources: ReadonlyArray<{ id: string }>): string =>
  resources
    .map((r) => r.id)
    .sort()
    .join();

/** Whether the event takes place, at this time and in these spaces, as far as is known now. */
const holdsNow = (entry: CalendarEntryRow, details: EventDetails): boolean =>
  entry.status === 'published' &&
  new Date(entry.scheduled_start).getTime() === new Date(details.scheduledStart).getTime() &&
  new Date(entry.scheduled_end).getTime() === new Date(details.scheduledEnd).getTime() &&
  spacesOf(entry.resources) === spacesOf(details.resources);

/**
 * Outbox consumers for scheduling facts (SPK-COMMS-002 "schedule publication or change",
 * "cancellation"; SPK-COMMS-005). Each notice carries the old and new practical details, is
 * addressed to the committed parties (their guardians through `receive_messages`) and names the
 * event as its subject so a newer change suppresses an older unsent reminder; a notice about
 * several events is replaced by one that repeats what still holds (`OpenGroups`). Draft events
 * never produce customer notices (SPK-SCHED-005). Every handler is idempotent under replay: the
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
    @Inject(CLOCK) private readonly clock: Clock,
    private readonly openGroups: OpenGroups,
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
    const outcome = await this.entries.applyEventChange(trx, event);
    // One of several changes made together: `onEventsChangedTogether` tells people about them all.
    if (event.payload.groupId) return;
    // SPK-COMMS-005 / §4.12: a newer change of this event was already projected and noticed, and
    // its notice carries the current details; a late older change must neither suppress it nor
    // follow a cancellation, so it composes nothing, unless the newer one was told to nobody.
    const [payload] =
      outcome === 'stale'
        ? await this.untold(trx, event.organizationId, [event.payload])
        : [event.payload];
    if (!payload) return;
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
    const facts = await this.gameFacts(trx, event.organizationId, payload);
    // SPK-COMMS-005: a message about several events that some people have not been told yet. The
    // new one replaces it for them, with what it said of the other events.
    const open = await this.openNaming(trx, event.organizationId, [{ ...payload, kind }]);
    if (open.length > 0) {
      await this.tell(trx, event, open, {
        facilityId: payload.facilityId,
        reason: payload.reason,
        subject: { type: 'event_group', id: event.id },
        items: [{ ...payload, revision: payload.revision ?? 1, kind, facts }],
      });
      return;
    }
    const text = describe(kind, payload, facts);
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
    // current details (SPK-COMMS-005, §4.12), unless the newer one was told to nobody.
    const known = await this.entries.applyTogether(trx, event, payload.changes);
    const isNewest = (c: { eventId: string; revision: number }) =>
      c.revision >= (known.get(c.eventId) ?? 0);
    const items = digestItems([
      ...payload.changes.filter(isNewest),
      ...(await this.untold(
        trx,
        organizationId,
        payload.changes.filter((c) => !isNewest(c)),
      )),
    ]);
    if (items.length === 0) return;
    for (const item of items) item.facts = await this.gameFacts(trx, organizationId, item);
    await this.tell(trx, event, await this.openNaming(trx, organizationId, items), {
      facilityId: payload.facilityId,
      reason: payload.reason,
      subject: payload.publicationId
        ? { type: 'publication', id: payload.publicationId }
        : { type: 'event_group', id: payload.groupId },
      items,
    });
  }

  /**
   * One message per set of people with the same events. Whoever still has an older grouped notice
   * about one of these events to be told gets one message instead of two: the newest change and
   * what the older notice said of its other events (SPK-COMMS-005).
   */
  private async tell(
    trx: Trx,
    event: DomainEvent<unknown>,
    open: readonly OpenGroup[],
    changes: ChangeSet,
  ): Promise<void> {
    const { organizationId } = event;
    const fresh = new Set(changes.items.map((i) => i.eventId));
    const repeated = await this.stillTrue(
      trx,
      organizationId,
      open.flatMap((g) => g.events).filter((e) => !fresh.has(e.eventId)),
    );
    const items = inOrder([...changes.items, ...repeated]);
    const eventsFor = (personId: string): ReadonlySet<string> => {
      const waiting = open.filter((g) => g.personIds.has(personId)).flatMap((g) => g.events);
      return new Set([...fresh, ...waiting.map((e) => e.eventId)]);
    };
    const messages = await this.messagesFor(
      trx,
      organizationId,
      await this.partiesOf(trx, organizationId, items),
      fresh,
      eventsFor,
    );
    for (const [part, message] of messages.entries()) {
      const mine = items.filter((i) => message.eventIds.includes(i.eventId));
      const [only] = mine;
      const single = mine.length === 1 && only ? only : null;
      const text = describeTogether(mine, changes.reason);
      const ids = (type: Party['type']) =>
        message.parties.filter((p) => p.type === type).map((p) => p.id);
      const replaces = new Map(
        open.flatMap((g) => {
          const people = message.recipientPersonIds.filter((p) => g.personIds.has(p));
          return people.length > 0 ? [[g.notificationId, new Set(people)] as const] : [];
        }),
      );
      await this.notifications.composeAndQueueIn(
        trx,
        systemPrincipal(organizationId, 'scheduling.notices'),
        {
          kind: digestKind(mine),
          category: 'operational',
          facilityId: changes.facilityId,
          subject: single ? { type: 'event', id: single.eventId } : changes.subject,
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
          replaces,
          ...(single
            ? {}
            : {
                events: mine.map((i) => ({
                  eventId: i.eventId,
                  kind: i.kind,
                  before: i.before,
                  after: i.after,
                  reason: i.reason === undefined ? changes.reason : i.reason,
                  sourceType: i.sourceType,
                  sourceId: i.sourceId,
                  repeated: !fresh.has(i.eventId),
                })),
              }),
        },
      );
    }
  }

  /** The open grouped notices these changes replace; a new event replaces nothing. */
  private async openNaming(
    trx: Trx,
    organizationId: string,
    items: ReadonlyArray<Pick<DigestItem, 'eventId' | 'kind'>>,
  ): Promise<OpenGroup[]> {
    return this.openGroups.naming(
      trx,
      organizationId,
      items.filter((i) => i.kind !== 'schedule_published').map((i) => i.eventId),
    );
  }

  /**
   * What earlier grouped notices said that people still need to hear, as items of a new message.
   * Left out: an event that is over, one that changed again since (its newer notice stands), and
   * a postponed game that has a new date (told as an event of its own).
   */
  private async stillTrue(
    trx: Trx,
    organizationId: string,
    said: readonly SaidOfEvent[],
  ): Promise<DigestItem[]> {
    // Notices come oldest first: the last word on an event counts.
    const latest = new Map(said.map((e) => [e.eventId, e]));
    const current = await this.entries.currentOf(trx, organizationId, [...latest.keys()]);
    const now = this.clock.now().getTime();
    const items: DigestItem[] = [];
    for (const e of latest.values()) {
      const details = e.after ?? e.before;
      const known = current.get(e.eventId);
      if (!details || !known || new Date(details.scheduledEnd).getTime() <= now) continue;
      const { entry } = known;
      const canceled = e.kind === 'cancellation';
      if (canceled ? entry.status !== 'canceled' : !holdsNow(entry, details)) continue;
      if (canceled && e.sourceType === 'fixture' && e.sourceId) {
        const fixture = await this.fixtures.findFixture(organizationId, e.sourceId, trx);
        if (fixture?.schedulingEventId && fixture.schedulingEventId !== e.eventId) continue;
      }
      const item: DigestItem = {
        ...e,
        change: canceled ? 'canceled' : e.kind === 'schedule_changed' ? 'moved' : 'created',
        commitments: known.parties,
        revision: entry.source_revision ?? 1,
      };
      item.facts = await this.gameFacts(trx, organizationId, item);
      items.push(item);
    }
    return items;
  }

  /**
   * SPK-COMMS-005, §4.12: the overtaken changes whose news no newer notice brought. A new name is
   * told to nobody (`noticeKindFor`), so when it was handled first, the change before it is still
   * news: the event takes place as that change says, and the last notice about it does not say so.
   * It is told under the name the event has now.
   */
  private async untold<
    C extends Pick<EventChangedPayload, 'eventId' | 'change' | 'before' | 'after'>,
  >(trx: Trx, organizationId: string, overtaken: readonly C[]): Promise<C[]> {
    const news = overtaken.filter((c) => c.after && noticeKindFor(c));
    if (news.length === 0) return [];
    const eventIds = news.map((c) => c.eventId);
    const current = await this.entries.currentOf(trx, organizationId, eventIds);
    const told = await this.lastToldOf(trx, organizationId, eventIds);
    return news.flatMap((c) => {
      const entry = current.get(c.eventId)?.entry;
      const last = told.get(c.eventId);
      if (!c.after || !entry || !holdsNow(entry, c.after)) return [];
      if (last && holdsNow(entry, last)) return [];
      return [{ ...c, after: { ...c.after, title: entry.title } }];
    });
  }

  /** What the newest notice about each event says of it; absent when it says nothing. */
  private async lastToldOf(
    trx: Trx,
    organizationId: string,
    eventIds: readonly string[],
  ): Promise<Map<string, EventDetails>> {
    const kinds = ['schedule_published', 'schedule_changed', 'cancellation'] as const;
    const alone = await trx
      .selectFrom('notifications')
      .select(['subject_id as event_id', 'details_after', 'created_at'])
      .where('organization_id', '=', organizationId)
      .where('subject_type', '=', 'event')
      .where('subject_id', 'in', [...eventIds])
      .where('kind', 'in', kinds)
      .execute();
    const together = await trx
      .selectFrom('notification_events as e')
      .innerJoin('notifications as n', (join) =>
        join
          .onRef('n.organization_id', '=', 'e.organization_id')
          .onRef('n.id', '=', 'e.notification_id'),
      )
      .select(['e.event_id', 'e.details_after', 'n.created_at'])
      .where('e.organization_id', '=', organizationId)
      .where('e.event_id', 'in', [...eventIds])
      .execute();
    const newest = [...alone, ...together].sort(
      (a, b) => new Date(a.created_at).getTime() - new Date(b.created_at).getTime(),
    );
    const last = new Map(newest.map((n) => [n.event_id as string, n.details_after]));
    return new Map(
      [...last].flatMap(([id, d]) => (d ? [[id, d as unknown as EventDetails] as const] : [])),
    );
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

  /**
   * The people behind the parties, from current permissions, grouped by the events they share.
   * Only people one of the `fresh` events concerns are told, each of `eventsFor` them.
   */
  private async messagesFor(
    trx: Trx,
    organizationId: string,
    parties: readonly Party[],
    fresh: ReadonlySet<string>,
    eventsFor: (personId: string) => ReadonlySet<string>,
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
    for (const [personId, all] of [...reachedBy].sort(([a], [b]) => (a < b ? -1 : 1))) {
      const wanted = eventsFor(personId);
      const own = all.filter((p) => [...p.events].some((e) => wanted.has(e)));
      const eventIds = uniqueStrings(own.flatMap((p) => [...p.events]))
        .filter((e) => wanted.has(e))
        .sort();
      if (!eventIds.some((e) => fresh.has(e))) continue;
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
