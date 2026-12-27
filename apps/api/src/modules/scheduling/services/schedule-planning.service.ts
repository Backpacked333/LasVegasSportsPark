import { Inject, Injectable } from '@nestjs/common';
import {
  errors,
  type Interval,
  type Principal,
  type ScheduleDraftStatus,
  type ScheduleLimits,
} from '@sportspark/contracts';
import type { Db } from '@sportspark/db';
import { AuthorizationService, executorFor } from '../../../kernel';
import { DATABASE } from '../../../kernel/tokens';
import { SchedulingActions } from '../scheduling.actions';
import { EventWriter } from './event-writer';
import { organizationOf } from './organization';

/** Drafts whose changes can still be published (§4.6 schedule draft lifecycle). */
const OPEN_DRAFT_STATUSES: readonly ScheduleDraftStatus[] = [
  'editing',
  'validated',
  'publishing',
  'failed',
];

/** A stretch of time an unpublished schedule draft wants on one conflict unit. */
export interface DraftedInterval {
  conflictUnitId: string;
  start: Date;
  end: Date;
  draftId: string;
  draftName: string;
  /** The owning record of the planned event (`fixture`, …); null when the draft names none. */
  sourceType: string | null;
  sourceId: string | null;
}

/**
 * What a module that plans many events at once needs to know before it proposes times
 * (SPK-SCHED-004, SPK-SCHED-005, SPK-FIX-001): the limits publication will apply, and what other
 * unpublished drafts already want on the same spaces. A read for planning only: a draft holds
 * nothing, and publication still decides (SPK-SCHED-009).
 */
@Injectable()
export class SchedulePlanningService {
  constructor(
    @Inject(DATABASE) private readonly db: Db,
    private readonly authorization: AuthorizationService,
    private readonly writer: EventWriter,
  ) {}

  /** `GET /v1/facilities/{id}/schedule-limits`: the limits the conflict check applies there. */
  async limits(principal: Principal, facilityId: string): Promise<ScheduleLimits> {
    const organizationId = organizationOf(principal);
    await this.authorization.require(principal, SchedulingActions.readSchedule, {
      type: 'schedule',
      organizationId,
      facilityId,
    });
    const facility = await this.writer.loadFacility(
      executorFor(this.db),
      organizationId,
      facilityId,
    );
    return {
      facilityId,
      teamRestMinutes: this.writer.policyFor(facility).requiredRestMinutes.team,
    };
  }

  /**
   * The times open drafts of the facility want on the resources' conflict units inside
   * `interval`, turnover included, by start. A change that only cancels wants nothing.
   */
  async draftedIntervals(
    principal: Principal,
    query: { facilityId: string; resourceIds: readonly string[]; interval: Interval },
  ): Promise<DraftedInterval[]> {
    const organizationId = organizationOf(principal);
    await this.authorization.require(principal, SchedulingActions.readSchedule, {
      type: 'schedule',
      organizationId,
      facilityId: query.facilityId,
    });
    const from = Date.parse(query.interval.start);
    const to = Date.parse(query.interval.end);
    if (!(from < to)) {
      throw errors.validation('The window must start before it ends.', { path: 'end' });
    }
    if (query.resourceIds.length === 0) return [];
    const db = executorFor(this.db);
    const resources = new Map<
      string,
      { id: string; default_setup_minutes: number; default_cleanup_minutes: number }
    >();
    const units = new Map<string, string[]>();
    const rows = await db
      .selectFrom('resources as r')
      .innerJoin('resource_conflict_units as u', (join) =>
        join
          .onRef('u.organization_id', '=', 'r.organization_id')
          .onRef('u.resource_id', '=', 'r.id'),
      )
      .select([
        'r.id',
        'r.default_setup_minutes',
        'r.default_cleanup_minutes',
        'u.conflict_unit_id',
      ])
      .where('r.organization_id', '=', organizationId)
      .where('r.facility_id', '=', query.facilityId)
      .execute();
    for (const row of rows) {
      resources.set(row.id, row);
      units.set(row.id, [...(units.get(row.id) ?? []), row.conflict_unit_id]);
    }
    const wanted = new Set(query.resourceIds.flatMap((id) => units.get(id) ?? []));
    if (wanted.size === 0) return [];

    const changes = await db
      .selectFrom('draft_changes as c')
      .innerJoin('schedule_drafts as d', (join) =>
        join.onRef('d.organization_id', '=', 'c.organization_id').onRef('d.id', '=', 'c.draft_id'),
      )
      .leftJoin('events as e', (join) =>
        join
          .onRef('e.organization_id', '=', 'c.organization_id')
          .onRef('e.id', '=', 'c.target_event_id'),
      )
      .select([
        'c.proposed',
        'c.proposed_resource_ids',
        'd.id as draft_id',
        'd.name as draft_name',
        'e.scheduled_start',
        'e.scheduled_end',
        'e.resource_ids',
        'e.source_type',
        'e.source_id',
      ])
      .where('c.organization_id', '=', organizationId)
      .where('d.facility_id', '=', query.facilityId)
      .where('d.status', 'in', [...OPEN_DRAFT_STATUSES])
      .where('c.kind', '<>', 'cancel')
      .orderBy('d.created_at')
      .orderBy('c.sequence')
      .execute();

    const out: DraftedInterval[] = [];
    for (const change of changes) {
      const proposed = change.proposed as {
        scheduledStart?: string;
        scheduledEnd?: string;
        setupMinutes?: number;
        cleanupMinutes?: number;
        sourceType?: string | null;
        sourceId?: string | null;
      };
      const start = proposed.scheduledStart ?? change.scheduled_start;
      const end = proposed.scheduledEnd ?? change.scheduled_end;
      if (!start || !end) continue;
      const resourceIds =
        change.proposed_resource_ids.length > 0
          ? change.proposed_resource_ids
          : (change.resource_ids ?? []);
      const known = resourceIds.flatMap((id) => resources.get(id) ?? []);
      const buffers = this.writer.effectiveBuffers(known, {
        setupMinutes: proposed.setupMinutes,
        cleanupMinutes: proposed.cleanupMinutes,
      });
      const occupiedStart = new Date(new Date(start).getTime() - buffers.setupMinutes * 60_000);
      const occupiedEnd = new Date(new Date(end).getTime() + buffers.cleanupMinutes * 60_000);
      if (!(occupiedStart.getTime() < to && from < occupiedEnd.getTime())) continue;
      const taken = new Set(resourceIds.flatMap((id) => units.get(id) ?? []));
      for (const conflictUnitId of taken) {
        if (!wanted.has(conflictUnitId)) continue;
        out.push({
          conflictUnitId,
          start: occupiedStart,
          end: occupiedEnd,
          draftId: change.draft_id,
          draftName: change.draft_name,
          sourceType: proposed.sourceType ?? change.source_type,
          sourceId: proposed.sourceId ?? change.source_id,
        });
      }
    }
    return out.sort(
      (a, b) =>
        a.start.getTime() - b.start.getTime() || a.conflictUnitId.localeCompare(b.conflictUnitId),
    );
  }
}
