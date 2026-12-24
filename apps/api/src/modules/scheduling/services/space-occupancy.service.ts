import { Inject, Injectable } from '@nestjs/common';
import { errors, type Interval, type Principal } from '@sportspark/contracts';
import { tstzrange, type Db } from '@sportspark/db';
import { sql } from 'kysely';
import { AuthorizationService, CLOCK, executorFor, type Clock } from '../../../kernel';
import { DATABASE } from '../../../kernel/tokens';
import { SchedulingActions } from '../scheduling.actions';
import { organizationOf } from './organization';

/** One stretch of time in which a conflict unit cannot take another event. */
export interface OccupiedInterval {
  conflictUnitId: string;
  start: Date;
  end: Date;
  /** What holds the space; a closure and a slot hold name no owning record. */
  heldBy: 'event' | 'slot_hold' | 'closure';
  /** The owning record of the event that holds the space (`fixture`, `enrollment.booking`, …). */
  sourceType: string | null;
  sourceId: string | null;
}

/**
 * What the calendar already holds on a set of spaces (SPK-SCHED-002, SPK-SCHED-003,
 * SPK-SCHED-009, SPK-FIX-001): the active reservations with their setup and cleanup turnover, live
 * slot holds, and active closures of the facility or of a space that shares a conflict unit. A
 * module that plans many games at once (the fixture generator) reads this before it proposes
 * times, by the same conflict units publication checks. It is a read for planning only: the
 * schedule can change afterwards, and publication still detects every conflict.
 */
@Injectable()
export class SpaceOccupancyService {
  constructor(
    @Inject(DATABASE) private readonly db: Db,
    @Inject(CLOCK) private readonly clock: Clock,
    private readonly authorization: AuthorizationService,
  ) {}

  /** Occupied intervals of the resources' conflict units that overlap `interval`, by start. */
  async occupiedIntervals(
    principal: Principal,
    query: { facilityId: string; resourceIds: readonly string[]; interval: Interval },
  ): Promise<OccupiedInterval[]> {
    const organizationId = organizationOf(principal);
    await this.authorization.require(principal, SchedulingActions.readSchedule, {
      type: 'schedule',
      organizationId,
      facilityId: query.facilityId,
    });
    if (!(Date.parse(query.interval.start) < Date.parse(query.interval.end))) {
      throw errors.validation('The window must start before it ends.', { path: 'end' });
    }
    if (query.resourceIds.length === 0) return [];
    const db = executorFor(this.db);
    const window = tstzrange(query.interval.start, query.interval.end);
    const units = (
      await db
        .selectFrom('resource_conflict_units as u')
        .innerJoin('resources as r', (join) =>
          join
            .onRef('r.organization_id', '=', 'u.organization_id')
            .onRef('r.id', '=', 'u.resource_id'),
        )
        .select('u.conflict_unit_id')
        .distinct()
        .where('u.organization_id', '=', organizationId)
        .where('r.facility_id', '=', query.facilityId)
        .where('u.resource_id', 'in', [...query.resourceIds])
        .execute()
    ).map((row) => row.conflict_unit_id);
    if (units.length === 0) return [];

    const reserved = await db
      .selectFrom('reservation_units as u')
      .leftJoin('events as e', (join) =>
        join.onRef('e.organization_id', '=', 'u.organization_id').onRef('e.id', '=', 'u.event_id'),
      )
      .select([
        'u.conflict_unit_id',
        'u.slot_hold_id',
        'e.source_type',
        'e.source_id',
        sql<string>`lower(u.occupied)`.as('start'),
        sql<string>`upper(u.occupied)`.as('end'),
      ])
      .where('u.organization_id', '=', organizationId)
      .where('u.status', '=', 'active')
      .where('u.conflict_unit_id', 'in', units)
      .where(sql<boolean>`u.occupied && ${window}`)
      // SPK-SCHED-011: a live slot hold is busy; one whose time has passed is not.
      .where((eb) =>
        eb.or([
          eb('u.hold_expires_at', 'is', null),
          eb('u.hold_expires_at', '>', this.clock.now()),
        ]),
      )
      .execute();

    const closures = await db
      .selectFrom('closures as c')
      .leftJoin('resource_conflict_units as u', (join) =>
        join
          .onRef('u.organization_id', '=', 'c.organization_id')
          .onRef('u.resource_id', '=', 'c.resource_id'),
      )
      .select([
        'c.resource_id',
        'u.conflict_unit_id',
        sql<string>`lower(c.during)`.as('start'),
        sql<string>`upper(c.during)`.as('end'),
      ])
      .where('c.organization_id', '=', organizationId)
      .where('c.facility_id', '=', query.facilityId)
      .where('c.status', '=', 'active')
      .where(sql<boolean>`c.during && ${window}`)
      .execute();

    const wanted = new Set(units);
    const out: OccupiedInterval[] = reserved.map((row) => ({
      conflictUnitId: row.conflict_unit_id,
      start: new Date(row.start),
      end: new Date(row.end),
      heldBy: row.slot_hold_id === null ? 'event' : 'slot_hold',
      sourceType: row.source_type,
      sourceId: row.source_id,
    }));
    for (const closure of closures) {
      const closed =
        closure.resource_id === null
          ? units
          : closure.conflict_unit_id !== null && wanted.has(closure.conflict_unit_id)
            ? [closure.conflict_unit_id]
            : [];
      for (const conflictUnitId of closed) {
        out.push({
          conflictUnitId,
          start: new Date(closure.start),
          end: new Date(closure.end),
          heldBy: 'closure',
          sourceType: null,
          sourceId: null,
        });
      }
    }
    return out.sort(
      (a, b) =>
        a.start.getTime() - b.start.getTime() || a.conflictUnitId.localeCompare(b.conflictUnitId),
    );
  }
}
