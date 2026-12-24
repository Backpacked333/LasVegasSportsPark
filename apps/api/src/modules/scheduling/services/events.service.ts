import { Inject, Injectable } from '@nestjs/common';
import {
  decodeCursor,
  DomainError,
  encodeCursor,
  errors,
  SCHEDULE_QUERY_MAX_SPAN_DAYS,
  SCHEDULE_QUERY_MAX_SPAN_MS,
  z,
  type Event,
  type Interval,
  type ListEventsQuery,
  type Page,
  type Principal,
  type Reservation,
} from '@sportspark/contracts';
import { spanOverlaps, tstzrange, type Db } from '@sportspark/db';
import { sql } from 'kysely';
import {
  assertExpectedRevision,
  AuditWriter,
  AuthorizationService,
  UnitOfWork,
  executorFor,
  type Trx,
} from '../../../kernel';
import { DATABASE } from '../../../kernel/tokens';
import type {
  AvailabilityPort,
  CancelEventInput,
  CancelEventSeriesInput,
  CreateEventInput,
  CreateEventsInput,
  CreateEventSeriesInput,
  EventSchedulingPort,
  EventSeriesCreated,
  ImportEventInput,
  FindAvailableSlotsInput,
  MoveEventInput,
  RenameEventInput,
  ReservationQuery,
  ReservationQueryPort,
} from '../ports';
import { SchedulingActions } from '../scheduling.actions';
import { EventMachine } from '../scheduling.state-machines';
import { localMinuteSpan, minutesOf } from '../time/local-time';
import { EventImportService } from './event-import.service';
import { EventSeriesService, occurrenceConflictError } from './event-series.service';
import { assertEventTitle, EventWriter, sameResourceSet } from './event-writer';
import { organizationOf } from './organization';

export { organizationOf } from './organization';

/** A program's sessions in one command (EventSchedulingPort.createEvents); more is a second one. */
const MAX_DATED_EVENTS = 60;

const Cursor = z.object({ start: z.string(), id: z.string() });

/**
 * R3-PERFORMANCE-04 (§4.5 bounded queries): a reservation list or an availability search covers an
 * ordered window of at most SCHEDULE_QUERY_MAX_SPAN_DAYS, on the HTTP routes (the query schemas
 * refuse it first) and for in-process port callers alike, so one call cannot walk years of
 * candidates on the event loop.
 */
function assertQueryWindow(interval: Interval): void {
  const start = Date.parse(interval.start);
  const end = Date.parse(interval.end);
  if (!(start < end)) {
    throw errors.validation('The window must start before it ends.', { path: 'end' });
  }
  if (end - start > SCHEDULE_QUERY_MAX_SPAN_MS) {
    throw errors.validation(`The window is at most ${SCHEDULE_QUERY_MAX_SPAN_DAYS} days.`, {
      path: 'end',
      maxSpanDays: SCHEDULE_QUERY_MAX_SPAN_DAYS,
    });
  }
}

/**
 * Direct scheduling for owning records (fixtures, sessions, rentals …) and read access to the
 * schedule. Every write is one transaction: authorization against the facility, conflict
 * detection naming the colliding events (SPK-SCHED-002/003/004), the exclusion constraints as the
 * final guarantee, audit, and the change notice with old and new practical details.
 */
@Injectable()
export class EventsService implements EventSchedulingPort, AvailabilityPort, ReservationQueryPort {
  constructor(
    @Inject(DATABASE) private readonly db: Db,
    private readonly uow: UnitOfWork,
    private readonly authorization: AuthorizationService,
    private readonly audit: AuditWriter,
    private readonly writer: EventWriter,
    private readonly series: EventSeriesService,
    private readonly imports: EventImportService,
  ) {}

  /**
   * EventSchedulingPort.createEvent: joins the caller's unit of work, so an owning record and its
   * event commit or roll back together. §5.6 (K-11, IF-42): asserts the facility's future-schedule
   * authority inside the unit.
   */
  async createEvent(principal: Principal, input: CreateEventInput): Promise<Event> {
    const organizationId = organizationOf(principal);
    assertEventTitle(input.title);
    const scheduledStart = new Date(input.scheduledStart);
    const scheduledEnd = new Date(input.scheduledEnd);
    if (!(scheduledStart < scheduledEnd)) {
      throw errors.validation('scheduledStart must be before scheduledEnd.');
    }
    return this.uow.run(async ({ trx }) => {
      const facility = await this.writer.loadFacility(trx, organizationId, input.facilityId);
      await this.authorization.require(principal, SchedulingActions.manageEvents, {
        type: 'event',
        organizationId,
        facilityId: facility.id,
      });
      await this.writer.assertScheduleAuthority(trx, organizationId, facility.id);
      this.writer.assertPortSource(principal, input.kind, input.sourceType);
      const resources = await this.writer.loadResources(
        trx,
        organizationId,
        facility.id,
        input.resourceIds,
      );
      this.writer.assertSport(facility, input.sport);
      // SPK-SCHED-003: the reserved resources' turnover requirement is the minimum buffer
      const buffers = this.writer.effectiveBuffers(resources, input);
      const status = input.status ?? 'published';
      const data = {
        organizationId,
        facilityId: facility.id,
        timezone: facility.timezone,
        kind: input.kind,
        title: input.title,
        format: input.format ?? null,
        sport: input.sport ?? null,
        scheduledStart,
        scheduledEnd,
        setupMinutes: buffers.setupMinutes,
        cleanupMinutes: buffers.cleanupMinutes,
        status,
        resourceIds: resources.map((r) => r.id),
        commitments: input.commitments ?? [],
        sourceType: input.sourceType,
        sourceId: input.sourceId,
      };
      if (status === 'published') {
        await this.writer.detectOrThrow(trx, organizationId, facility, [
          {
            key: 'new',
            eventId: null,
            kind: data.kind,
            format: data.format,
            sport: data.sport,
            scheduledStart,
            scheduledEnd,
            setupMinutes: data.setupMinutes,
            cleanupMinutes: data.cleanupMinutes,
            resourceIds: data.resourceIds,
            commitments: data.commitments,
          },
        ]);
      }
      const event = await this.writer.insertEvent(trx, data);
      if (status === 'published') await this.writer.reserve(trx, event, facility);
      await this.audit.record(trx, {
        organizationId,
        actor: principal,
        action: 'scheduling.event_created',
        targetType: 'event',
        targetId: event.id,
        afterRevision: event.revision,
        reason: input.reason ?? null,
        correlationId: input.correlationId ?? null,
        details: { status, sourceType: input.sourceType, sourceId: input.sourceId },
      });
      if (status === 'published') {
        await this.writer.notifyChanged(trx, {
          organizationId,
          event,
          change: 'created',
          before: null,
          after: await this.writer.details(trx, event),
          reason: input.reason ?? null,
          correlationId: input.correlationId ?? null,
        });
      }
      return this.writer.view(event);
    });
  }

  /**
   * EventSchedulingPort.createEvents (SPK-CAT-002, SPK-SCHED-001, SPK-SCHED-002): the dated
   * sessions of one owning record in one space, in the caller's unit of work. One detection covers
   * every date, against the schedule and against each other; the exclusion constraints stay the
   * guarantee, and a concurrent winner refuses the whole call.
   */
  async createEvents(principal: Principal, input: CreateEventsInput): Promise<Event[]> {
    const organizationId = organizationOf(principal);
    const { occurrences } = input;
    if (occurrences.length === 0 || occurrences.length > MAX_DATED_EVENTS) {
      throw errors.validation(`Give 1 to ${MAX_DATED_EVENTS} dates.`, { path: 'occurrences' });
    }
    const times = occurrences.map((o) => {
      assertEventTitle(o.title);
      const start = new Date(o.scheduledStart);
      const end = new Date(o.scheduledEnd);
      if (!(start < end)) {
        throw errors.validation('scheduledStart must be before scheduledEnd.');
      }
      return { title: o.title, start, end };
    });
    return this.uow.run(async ({ trx }) => {
      const facility = await this.writer.loadFacility(trx, organizationId, input.facilityId);
      await this.authorization.require(principal, SchedulingActions.manageEvents, {
        type: 'event',
        organizationId,
        facilityId: facility.id,
      });
      await this.writer.assertScheduleAuthority(trx, organizationId, facility.id);
      this.writer.assertPortSource(principal, input.kind, input.sourceType);
      const resources = await this.writer.loadResources(
        trx,
        organizationId,
        facility.id,
        input.resourceIds,
      );
      const { setupMinutes, cleanupMinutes } = this.writer.effectiveBuffers(resources, {});
      const resourceIds = resources.map((r) => r.id);
      const keyOf = (index: number) => `occurrence:${index}`;
      const blocking = (
        await this.writer.detectConflicts(
          trx,
          organizationId,
          facility,
          times.map((t, index) => ({
            key: keyOf(index),
            eventId: null,
            kind: input.kind,
            format: null,
            sport: null,
            scheduledStart: t.start,
            scheduledEnd: t.end,
            setupMinutes,
            cleanupMinutes,
            resourceIds,
            commitments: [],
          })),
        )
      ).filter((c) => c.severity === 'error');
      if (blocking.length > 0) {
        throw await this.withEventNames(
          trx,
          organizationId,
          occurrenceConflictError(
            times.map((t, index) => ({
              occurrenceIndex: index,
              occurrenceStart: t.start.toISOString(),
              details: blocking.filter((c) => c.key === keyOf(index)).map((c) => c.detail),
            })),
          ),
        );
      }
      // the same lock order as publication and series edits (no deadlock between them)
      await this.writer.lockHolds(trx, organizationId, facility, [
        { resourceIds, commitments: [] },
      ]);
      const created: Event[] = [];
      for (const t of times) {
        const event = await this.writer.insertEvent(trx, {
          organizationId,
          facilityId: facility.id,
          timezone: facility.timezone,
          kind: input.kind,
          title: t.title,
          format: null,
          sport: null,
          scheduledStart: t.start,
          scheduledEnd: t.end,
          setupMinutes,
          cleanupMinutes,
          status: 'published',
          resourceIds,
          commitments: [],
          sourceType: input.sourceType,
          sourceId: input.sourceId,
        });
        await this.writer.reserve(trx, event, facility);
        await this.audit.record(trx, {
          organizationId,
          actor: principal,
          action: 'scheduling.event_created',
          targetType: 'event',
          targetId: event.id,
          afterRevision: event.revision,
          reason: input.reason ?? null,
          correlationId: input.correlationId ?? null,
          details: {
            status: 'published',
            sourceType: input.sourceType,
            sourceId: input.sourceId,
          },
        });
        await this.writer.notifyChanged(trx, {
          organizationId,
          event,
          change: 'created',
          before: null,
          after: await this.writer.details(trx, event),
          reason: input.reason ?? null,
          correlationId: input.correlationId ?? null,
        });
        created.push(this.writer.view(event));
      }
      return created;
    });
  }

  /**
   * A schedule conflict says what holds the space, by name: the caller may manage the facility's
   * schedule, so the other activity's title is theirs to read (SPK-UX-008).
   */
  private async withEventNames(trx: Trx, organizationId: string, error: Error): Promise<Error> {
    if (!DomainError.is(error)) return error;
    const details = (error.details ?? {}) as { conflictingEventIds?: string[] };
    const ids = details.conflictingEventIds ?? [];
    if (ids.length === 0) return error;
    const rows = await trx
      .selectFrom('events')
      .select(['id', 'title', 'scheduled_start', 'scheduled_end'])
      .where('organization_id', '=', organizationId)
      .where('id', 'in', ids)
      .orderBy('scheduled_start')
      .orderBy('id')
      .execute();
    return errors.resourceConflict(error.message, {
      ...details,
      conflictingEvents: rows.map((r) => ({
        eventId: r.id,
        title: r.title,
        scheduledStart: new Date(r.scheduled_start).toISOString(),
        scheduledEnd: new Date(r.scheduled_end).toISOString(),
      })),
    });
  }

  async moveEvent(principal: Principal, eventId: string, input: MoveEventInput): Promise<Event> {
    const organizationId = organizationOf(principal);
    const scheduledStart = new Date(input.scheduledStart);
    const scheduledEnd = new Date(input.scheduledEnd);
    if (!(scheduledStart < scheduledEnd)) {
      throw errors.validation('scheduledStart must be before scheduledEnd.');
    }
    return this.uow.run(async ({ trx }) => {
      const event = await this.writer.loadEvent(trx, organizationId, eventId, { forUpdate: true });
      if (!event) throw errors.protectedNotFound('event');
      const facility = await this.writer.loadFacility(trx, organizationId, event.facility_id);
      await this.authorization.require(principal, SchedulingActions.manageEvents, {
        type: 'event',
        id: event.id,
        organizationId,
        facilityId: facility.id,
      });
      await this.writer.assertScheduleAuthority(trx, organizationId, facility.id);
      this.writer.assertBookingPrincipal(principal, event.source_type);
      assertExpectedRevision(input.expectedRevision, event.revision);
      if (event.status === 'canceled') throw errors.invalidTransition('Event', 'canceled', 'move');
      const resources = await this.writer.loadResources(
        trx,
        organizationId,
        facility.id,
        input.resourceIds ?? event.resource_ids,
      );
      const before = await this.writer.details(trx, event);
      // SPK-SCHED-003: buffers follow the resources actually reserved; the event's own buffers
      // carry over only while it stays on the same resources, never below their requirement.
      const resourceIds = resources.map((r) => r.id);
      const sameResources = sameResourceSet(resourceIds, event.resource_ids);
      const buffers = this.writer.effectiveBuffers(resources, {
        setupMinutes: input.setupMinutes ?? (sameResources ? event.setup_minutes : undefined),
        cleanupMinutes: input.cleanupMinutes ?? (sameResources ? event.cleanup_minutes : undefined),
      });
      const proposal = this.writer.proposalOf(event, {
        scheduledStart,
        scheduledEnd,
        setupMinutes: buffers.setupMinutes,
        cleanupMinutes: buffers.cleanupMinutes,
        resourceIds,
      });
      const published = event.status === 'published';
      if (published) {
        const blocking = (
          await this.writer.detectConflicts(trx, organizationId, facility, [proposal], [event.id])
        ).filter((c) => c.severity === 'error');
        if (blocking.length > 0) {
          throw await this.withEventNames(trx, organizationId, this.writer.conflictError(blocking));
        }
        await this.writer.release(trx, organizationId, event.id);
      }
      const updated = await trx
        .updateTable('events')
        .set({
          scheduled_start: scheduledStart,
          scheduled_end: scheduledEnd,
          setup_minutes: proposal.setupMinutes,
          cleanup_minutes: proposal.cleanupMinutes,
          resource_ids: proposal.resourceIds,
          revision: event.revision + 1,
          published_revision: published ? event.revision + 1 : null,
        })
        .where('organization_id', '=', organizationId)
        .where('id', '=', event.id)
        .where('revision', '=', event.revision)
        .returningAll()
        .executeTakeFirstOrThrow();
      if (published) await this.writer.reserve(trx, updated, facility);
      await this.audit.record(trx, {
        organizationId,
        actor: principal,
        action: 'scheduling.event_moved',
        targetType: 'event',
        targetId: event.id,
        beforeRevision: event.revision,
        afterRevision: updated.revision,
        reason: input.reason ?? null,
        correlationId: input.correlationId ?? null,
      });
      if (published) {
        await this.writer.notifyChanged(trx, {
          organizationId,
          event: updated,
          change:
            before.scheduledStart === updated.scheduled_start.toISOString() &&
            before.scheduledEnd === updated.scheduled_end.toISOString()
              ? 'resource_changed'
              : 'moved',
          before,
          after: await this.writer.details(trx, updated),
          reason: input.reason ?? null,
          correlationId: input.correlationId ?? null,
        });
      }
      return this.writer.view(updated);
    });
  }

  async renameEvent(
    principal: Principal,
    eventId: string,
    input: RenameEventInput,
  ): Promise<Event> {
    const organizationId = organizationOf(principal);
    return this.uow.run(async ({ trx }) => {
      const event = await this.writer.loadEvent(trx, organizationId, eventId, { forUpdate: true });
      if (!event) throw errors.protectedNotFound('event');
      await this.authorization.require(principal, SchedulingActions.manageEvents, {
        type: 'event',
        id: event.id,
        organizationId,
        facilityId: event.facility_id,
      });
      await this.writer.assertScheduleAuthority(trx, organizationId, event.facility_id);
      this.writer.assertBookingPrincipal(principal, event.source_type);
      if (event.status === 'canceled')
        throw errors.invalidTransition('Event', 'canceled', 'rename');
      if (event.title === input.title) return this.writer.view(event);
      const before = await this.writer.details(trx, event);
      const published = event.status === 'published';
      const updated = await trx
        .updateTable('events')
        .set({
          title: input.title,
          revision: event.revision + 1,
          published_revision: published ? event.revision + 1 : null,
        })
        .where('organization_id', '=', organizationId)
        .where('id', '=', event.id)
        .where('revision', '=', event.revision)
        .returningAll()
        .executeTakeFirstOrThrow();
      await this.audit.record(trx, {
        organizationId,
        actor: principal,
        action: 'scheduling.event_renamed',
        targetType: 'event',
        targetId: event.id,
        beforeRevision: event.revision,
        afterRevision: updated.revision,
        correlationId: input.correlationId ?? null,
        details: { title: { before: event.title, after: input.title } },
      });
      if (published) {
        await this.writer.notifyChanged(trx, {
          organizationId,
          event: updated,
          change: 'updated',
          before,
          after: await this.writer.details(trx, updated),
          reason: null,
          correlationId: input.correlationId ?? null,
        });
      }
      return this.writer.view(updated);
    });
  }

  async cancelEvent(
    principal: Principal,
    eventId: string,
    input: CancelEventInput,
  ): Promise<Event> {
    const organizationId = organizationOf(principal);
    return this.uow.run(async ({ trx }) => {
      const event = await this.writer.loadEvent(trx, organizationId, eventId, { forUpdate: true });
      if (!event) throw errors.protectedNotFound('event');
      await this.authorization.require(principal, SchedulingActions.manageEvents, {
        type: 'event',
        id: event.id,
        organizationId,
        facilityId: event.facility_id,
      });
      await this.writer.assertScheduleAuthority(trx, organizationId, event.facility_id);
      this.writer.assertBookingPrincipal(principal, event.source_type);
      assertExpectedRevision(input.expectedRevision, event.revision);
      EventMachine.next(event.status, 'cancel');
      const wasPublished = event.status === 'published';
      const before = await this.writer.details(trx, event);
      const canceled = await this.writer.cancel(trx, event, input.reason);
      await this.audit.record(trx, {
        organizationId,
        actor: principal,
        action: 'scheduling.event_canceled',
        targetType: 'event',
        targetId: event.id,
        beforeRevision: event.revision,
        afterRevision: canceled.revision,
        reason: input.reason,
        correlationId: input.correlationId ?? null,
      });
      if (wasPublished) {
        await this.writer.notifyChanged(trx, {
          organizationId,
          event: canceled,
          change: 'canceled',
          before,
          after: null,
          reason: input.reason,
          correlationId: input.correlationId ?? null,
        });
      }
      return this.writer.view(canceled);
    });
  }

  /** EventSchedulingPort.createEventSeries (SCH-02, IF-31): `EventSeriesService.createPortSeries`. */
  async createEventSeries(
    principal: Principal,
    input: CreateEventSeriesInput,
  ): Promise<EventSeriesCreated> {
    return this.series.createPortSeries(principal, input);
  }

  /** EventSchedulingPort.cancelEventSeries (SCH-02, IF-31): `EventSeriesService.cancelPortSeries`. */
  async cancelEventSeries(
    principal: Principal,
    seriesId: string,
    input: CancelEventSeriesInput,
  ): Promise<{ canceledEventIds: string[] }> {
    return this.series.cancelPortSeries(principal, seriesId, input);
  }

  /** EventSchedulingPort.importEvent (SCH-04, IF-31, IF-40): `EventImportService.importEvent`. */
  async importEvent(principal: Principal, input: ImportEventInput): Promise<Event> {
    return this.imports.importEvent(principal, input);
  }

  /**
   * Whether anything was ever scheduled at the facility, canceled and draft events included
   * (SPK-SCHED-008: its time zone is fixed from then on). An in-process lookup for a caller that
   * authorized itself, not an authorization.
   */
  async facilityHasEvents(trx: Trx, organizationId: string, facilityId: string): Promise<boolean> {
    const row = await trx
      .selectFrom('events')
      .select('id')
      .where('organization_id', '=', organizationId)
      .where('facility_id', '=', facilityId)
      .limit(1)
      .executeTakeFirst();
    return row !== undefined;
  }

  /**
   * The names of the spaces each event is on, in the event's order. An in-process lookup for a
   * caller that authorized itself (somebody's own work, SPK-UX-007), not an authorization.
   */
  async spacesOf(
    db: Db | Trx,
    organizationId: string,
    eventIds: readonly string[],
  ): Promise<Map<string, string[]>> {
    if (eventIds.length === 0) return new Map();
    const events = await db
      .selectFrom('events')
      .select(['id', 'resource_ids'])
      .where('organization_id', '=', organizationId)
      .where('id', 'in', [...new Set(eventIds)])
      .execute();
    const resourceIds = [...new Set(events.flatMap((e) => e.resource_ids))];
    const resources = resourceIds.length
      ? await db
          .selectFrom('resources')
          .select(['id', 'name'])
          .where('organization_id', '=', organizationId)
          .where('id', 'in', resourceIds)
          .execute()
      : [];
    const names = new Map(resources.map((r) => [r.id, r.name]));
    return new Map(events.map((e) => [e.id, e.resource_ids.flatMap((id) => names.get(id) ?? [])]));
  }

  /** Staff in scope, a committed participant (self) or a guardian with view permission; otherwise not found (§4.10). */
  async getEvent(principal: Principal, eventId: string): Promise<Event> {
    const organizationId = organizationOf(principal);
    const event = await executorFor(this.db)
      .selectFrom('events')
      .selectAll()
      .where('organization_id', '=', organizationId)
      .where('id', '=', eventId)
      .executeTakeFirst();
    if (!event) throw errors.protectedNotFound('event');
    const subjects = this.writer
      .commitmentsOf(event)
      .filter((c) => c.partyType === 'person')
      .map((c) => c.partyId);
    await this.authorization.require(principal, SchedulingActions.readEvent, {
      type: 'event',
      id: event.id,
      organizationId,
      facilityId: event.facility_id,
      subjectPersonIds: subjects,
      protected: true,
    });
    return this.writer.view(event);
  }

  async listEvents(principal: Principal, query: ListEventsQuery): Promise<Page<Event>> {
    const organizationId = organizationOf(principal);
    await this.authorization.require(principal, SchedulingActions.readSchedule, {
      type: 'schedule',
      organizationId,
      facilityId: query.facilityId,
    });
    const cursor = decodeCursor(query.cursor, Cursor);
    let q = executorFor(this.db)
      .selectFrom('events')
      .selectAll()
      .where('organization_id', '=', organizationId)
      .where('facility_id', '=', query.facilityId)
      // SPK-SCHED-010, §5.9: the GiST span (0306) answers the window; a start-only btree would
      // read every earlier event at the facility.
      .where(
        spanOverlaps(
          'scheduled_start',
          'scheduled_end',
          new Date(query.start),
          new Date(query.end),
        ),
      )
      .orderBy('scheduled_start')
      .orderBy('id')
      .limit(query.limit + 1);
    if (query.status) q = q.where('status', '=', query.status);
    if (query.sourceType) q = q.where('source_type', '=', query.sourceType);
    if (query.sourceId) q = q.where('source_id', '=', query.sourceId);
    if (query.resourceId) {
      q = q.where(sql<boolean>`resource_ids @> array[${query.resourceId}]::uuid[]`);
    }
    if (cursor) {
      q = q.where(
        sql<boolean>`(scheduled_start, id) > (${new Date(cursor.start)}::timestamptz, ${cursor.id}::uuid)`,
      );
    }
    const rows = await q.execute();
    const items = rows.slice(0, query.limit).map((r) => this.writer.view(r));
    const last = rows.length > query.limit ? rows[query.limit - 1] : undefined;
    return {
      items,
      nextCursor: last
        ? encodeCursor({ start: new Date(last.scheduled_start).toISOString(), id: last.id })
        : null,
    };
  }

  async listReservations(principal: Principal, query: ReservationQuery): Promise<Reservation[]> {
    const organizationId = organizationOf(principal);
    assertQueryWindow(query.interval);
    let facilityId = query.facilityId ?? null;
    if (query.resourceId) {
      const resource = await executorFor(this.db)
        .selectFrom('resources')
        .select(['facility_id'])
        .where('organization_id', '=', organizationId)
        .where('id', '=', query.resourceId)
        .executeTakeFirst();
      if (!resource) throw errors.notFound('resource', query.resourceId);
      facilityId = resource.facility_id;
    }
    if (!facilityId) throw errors.validation('facilityId or resourceId is required.');
    await this.authorization.require(principal, SchedulingActions.readSchedule, {
      type: 'schedule',
      organizationId,
      facilityId,
    });
    let q = executorFor(this.db)
      .selectFrom('reservations as r')
      .innerJoin('events as e', (join) =>
        join.onRef('e.id', '=', 'r.event_id').onRef('e.organization_id', '=', 'r.organization_id'),
      )
      .select([
        'r.id',
        'r.event_id',
        'r.resource_id',
        'r.status',
        sql<string>`lower(r.occupied)`.as('start'),
        sql<string>`upper(r.occupied)`.as('end'),
      ])
      .where('r.organization_id', '=', organizationId)
      .where('e.facility_id', '=', facilityId)
      .where(sql<boolean>`r.occupied && ${tstzrange(query.interval.start, query.interval.end)}`)
      .orderBy(sql`lower(r.occupied)`)
      .orderBy('r.id');
    if (query.resourceId) q = q.where('r.resource_id', '=', query.resourceId);
    if (!query.includeReleased) q = q.where('r.status', '=', 'active');
    const rows = await q.execute();
    return rows.map((r) => ({
      id: r.id,
      eventId: r.event_id,
      resourceId: r.resource_id,
      occupied: { start: new Date(r.start).toISOString(), end: new Date(r.end).toISOString() },
      status: r.status,
    }));
  }

  /** Candidate scheduled intervals where the resource's units are free of reservations and closures and within operating hours. */
  async findAvailableSlots(
    principal: Principal,
    input: FindAvailableSlotsInput,
  ): Promise<Interval[]> {
    const organizationId = organizationOf(principal);
    assertQueryWindow(input.interval);
    const resource = await executorFor(this.db)
      .selectFrom('resources')
      .selectAll()
      .where('organization_id', '=', organizationId)
      .where('id', '=', input.resourceId)
      .executeTakeFirst();
    if (!resource) throw errors.notFound('resource', input.resourceId);
    await this.authorization.require(principal, SchedulingActions.readSchedule, {
      type: 'schedule',
      organizationId,
      facilityId: resource.facility_id,
    });
    if (resource.status === 'closed') return [];
    const facility = await executorFor(this.db)
      .selectFrom('facilities')
      .select(['id', 'organization_id', 'timezone', 'settings'])
      .where('organization_id', '=', organizationId)
      .where('id', '=', resource.facility_id)
      .executeTakeFirstOrThrow();
    const policy = this.writer.policyFor(facility);
    // the same buffers createEvent would hold on this resource (SPK-SCHED-003)
    const { setupMinutes: setup, cleanupMinutes: cleanup } = this.writer.effectiveBuffers(
      [resource],
      input,
    );
    const step = (input.stepMinutes ?? policy.availabilityStepMinutes) * 60_000;
    const duration = input.durationMinutes * 60_000;
    const windowStart = new Date(input.interval.start);
    const windowEnd = new Date(input.interval.end);
    const searchStart = new Date(windowStart.getTime() - setup * 60_000);
    const searchEnd = new Date(windowEnd.getTime() + cleanup * 60_000);

    const units = await executorFor(this.db)
      .selectFrom('resource_conflict_units')
      .select('conflict_unit_id')
      .where('organization_id', '=', organizationId)
      .where('resource_id', '=', resource.id)
      .execute();
    const unitIds = units.map((u) => u.conflict_unit_id);
    const busy: Array<{ start: number; end: number }> = [];
    if (unitIds.length > 0) {
      const reserved = await executorFor(this.db)
        .selectFrom('reservation_units')
        .select([sql<string>`lower(occupied)`.as('start'), sql<string>`upper(occupied)`.as('end')])
        .where('organization_id', '=', organizationId)
        .where('status', '=', 'active')
        .where('conflict_unit_id', 'in', unitIds)
        .where(sql<boolean>`occupied && ${tstzrange(searchStart, searchEnd)}`)
        // SPK-SCHED-011 (PA-18): a live slot hold is busy; one whose time has passed is not.
        .where((eb) =>
          eb.or([eb('hold_expires_at', 'is', null), eb('hold_expires_at', '>', this.writer.now())]),
        )
        .execute();
      for (const r of reserved) {
        busy.push({ start: new Date(r.start).getTime(), end: new Date(r.end).getTime() });
      }
      const closures = await executorFor(this.db)
        .selectFrom('closures')
        .select([sql<string>`lower(during)`.as('start'), sql<string>`upper(during)`.as('end')])
        .where('organization_id', '=', organizationId)
        .where('facility_id', '=', resource.facility_id)
        .where('status', '=', 'active')
        .where(sql<boolean>`during && ${tstzrange(searchStart, searchEnd)}`)
        .where((eb) =>
          eb.or([
            eb('resource_id', 'is', null),
            eb(
              'resource_id',
              'in',
              eb
                .selectFrom('resource_conflict_units')
                .select('resource_id')
                .where('organization_id', '=', organizationId)
                .where('conflict_unit_id', 'in', unitIds),
            ),
          ]),
        )
        .execute();
      for (const c of closures) {
        busy.push({ start: new Date(c.start).getTime(), end: new Date(c.end).getTime() });
      }
    }
    const hours = await executorFor(this.db)
      .selectFrom('operating_hours')
      .select(['resource_id', 'weekday', 'opens_at', 'closes_at'])
      .where('organization_id', '=', organizationId)
      .where('facility_id', '=', resource.facility_id)
      .where((eb) => eb.or([eb('resource_id', '=', resource.id), eb('resource_id', 'is', null)]))
      .execute();
    let windows = hours.filter((h) => h.resource_id === resource.id);
    if (windows.length === 0) windows = hours.filter((h) => h.resource_id === null);

    const slots: Interval[] = [];
    for (let s = windowStart.getTime(); s + duration <= windowEnd.getTime(); s += step) {
      const occupiedStart = s - setup * 60_000;
      const occupiedEnd = s + duration + cleanup * 60_000;
      if (busy.some((b) => b.start < occupiedEnd && occupiedStart < b.end)) continue;
      if (windows.length > 0) {
        // SPK-SCHED-008: the slot's local wall-clock end, not start plus elapsed minutes
        const span = localMinuteSpan(facility.timezone, new Date(s), new Date(s + duration));
        const fits = windows.some(
          (w) =>
            w.weekday === span.weekday &&
            minutesOf(w.opens_at) <= span.startMinute &&
            span.endMinute <= minutesOf(w.closes_at),
        );
        if (!fits) continue;
      }
      slots.push({ start: new Date(s).toISOString(), end: new Date(s + duration).toISOString() });
    }
    return slots;
  }
}
