import { Inject, Injectable } from '@nestjs/common';
import {
  CapabilityService,
  OperationalExceptions,
  UnitOfWork,
  type PeriodicJobContext,
  type PeriodicJobResult,
} from '../../../kernel';
import { PERSON_DIRECTORY_PORT, personRecordIds, type PersonDirectoryPort } from '../../identity';
import { ENTRY_POLICY, policyForFacility, type EntryPolicy } from '../entry.policy';
import { localDayWindow } from '../entry.shared';
import { ActivityResolver, type FacilityFacts } from './activity-resolver';
import { CHILD_STILL_ON_SITE } from './late-collection-items';
import { standingReleases } from './standing-releases';
import { lockEntrySubjects, presenceLockKey } from './subject-locks';
import { VisitsService } from './visits.service';

/**
 * How far back the job looks. It runs every few minutes, so a late child is found long before;
 * the bound keeps old visits nobody ever closed from being read again on every run.
 */
const LOOK_BACK_MS = 48 * 60 * 60_000;

/**
 * SPK-ENTRY-007, SPK-UX-006: a child still on site some time after the last activity they were
 * checked in to. Only for organizations that check pickup (`supervised_pickup`, DEC-075): without
 * it nobody records that a child left, and every child would look left behind. For the same reason
 * arrivals from before the check was turned on are left alone.
 *
 * One high front-desk item per visit and end time, however often the job runs. It closes when the
 * departure or release is recorded or the arrival is voided, in that same transaction, and when the
 * child was checked in to something later. How long to wait is `lateCollectionMinutes` (default 15,
 * a proposal; a facility may set its own).
 */
@Injectable()
export class LateCollectionsService {
  constructor(
    @Inject(ENTRY_POLICY) private readonly policy: EntryPolicy,
    private readonly uow: UnitOfWork,
    private readonly capabilities: CapabilityService,
    private readonly exceptions: OperationalExceptions,
    private readonly resolver: ActivityResolver,
    private readonly visits: VisitsService,
    @Inject(PERSON_DIRECTORY_PORT) private readonly people: PersonDirectoryPort,
  ) {}

  async raiseDue(context: PeriodicJobContext): Promise<PeriodicJobResult> {
    // Which visits are over, by their check-ins; whose policy is longer is settled per facility.
    const candidates = await this.uow
      .reader()
      .selectFrom('session_checkins as c')
      .innerJoin('visits as v', (join) =>
        join.onRef('v.organization_id', '=', 'c.organization_id').onRef('v.id', '=', 'c.visit_id'),
      )
      .where('v.status', '=', 'on_site')
      .where('v.person_id', 'is not', null)
      .where('c.status', '=', 'admitted')
      .groupBy(['v.organization_id', 'v.facility_id', 'v.id'])
      .having((eb) => eb(eb.fn.max('c.activity_end'), '<=', context.now))
      .having((eb) =>
        eb(eb.fn.max('c.activity_end'), '>', new Date(context.now.getTime() - LOOK_BACK_MS)),
      )
      .select((eb) => [
        'v.organization_id as organizationId',
        'v.facility_id as facilityId',
        'v.id as visitId',
        eb.fn.max('v.arrived_at').as('arrivedAt'),
        eb.fn.max('c.activity_end').as('endedAt'),
      ])
      .orderBy('endedAt')
      .orderBy('v.id')
      .execute();
    const checkedSince = new Map<string, Date | null>();
    const facilities = new Map<string, FacilityFacts>();
    let processed = 0;
    for (const candidate of candidates) {
      const { organizationId, facilityId, visitId } = candidate;
      if (!checkedSince.has(organizationId)) {
        checkedSince.set(organizationId, await this.pickupCheckedSince(organizationId));
      }
      const since = checkedSince.get(organizationId);
      if (!since || new Date(candidate.arrivedAt) < since) continue;
      const facility =
        facilities.get(facilityId) ?? (await this.resolver.facility(organizationId, facilityId));
      facilities.set(facilityId, facility);
      const policy = policyForFacility(this.policy, facility.settings);
      const due = new Date(candidate.endedAt).getTime() + policy.lateCollectionMinutes * 60_000;
      if (due > context.now.getTime()) continue;
      if (await this.raise(organizationId, visitId, facility.timezone, policy, context.now)) {
        processed += 1;
      }
    }
    return { processed, remaining: 0 };
  }

  /** When the organization turned the pickup check on; null while it is off. */
  private async pickupCheckedSince(organizationId: string): Promise<Date | null> {
    const view = (await this.capabilities.list(organizationId)).find(
      (c) => c.capability === 'supervised_pickup',
    );
    return view?.enabled && view.changedAt ? new Date(view.changedAt) : null;
  }

  private async raise(
    organizationId: string,
    visitId: string,
    timezone: string,
    policy: EntryPolicy,
    now: Date,
  ): Promise<boolean> {
    return this.uow.run(async ({ trx }) => {
      const found = await this.visits.load(trx, organizationId, visitId);
      if (!found?.person_id) return false;
      // The same lock a release, a departure and a check-in take: a child being collected at this
      // moment is either gone when this reads the visit, or closes the item it raises.
      await lockEntrySubjects(trx, [presenceLockKey(organizationId, found.person_id)]);
      const visit = await this.visits.load(trx, organizationId, visitId);
      if (!visit || visit.status !== 'on_site') return false;
      const last = await trx
        .selectFrom('session_checkins')
        .select(['activity_type', 'activity_id', 'activity_end'])
        .where('organization_id', '=', organizationId)
        .where('visit_id', '=', visitId)
        .where('status', '=', 'admitted')
        .orderBy('activity_end', 'desc')
        .limit(1)
        .executeTakeFirst();
      if (!last) return false;
      const endedAt = new Date(last.activity_end);
      if (endedAt.getTime() + policy.lateCollectionMinutes * 60_000 > now.getTime()) return false;
      if (!(await this.visits.releaseRequired(trx, organizationId, visit, policy))) return false;
      // Released without closing the arrival (`recordDeparture: false`): the child has left.
      const recordsOf = await personRecordIds(this.people, organizationId, [found.person_id], trx);
      const left = await standingReleases(
        trx,
        organizationId,
        visit.facility_id,
        [found.person_id],
        recordsOf,
        { activityId: last.activity_id, ...localDayWindow(timezone, endedAt) },
      );
      if (left.has(found.person_id)) return false;
      const known = await this.exceptions.list(
        organizationId,
        { category: CHILD_STILL_ON_SITE, affectedType: 'visit', affectedId: visitId, limit: 20 },
        trx,
      );
      // Settled by a person for this same end time: they know, so it is not raised over them again.
      if (known.items.some((e) => e.details['endedAt'] === endedAt.toISOString())) return false;
      const raised = await this.exceptions.raise(trx, {
        organizationId,
        facilityId: visit.facility_id,
        category: CHILD_STILL_ON_SITE,
        severity: 'high',
        title: 'A child is still on site after their last activity ended',
        affectedType: 'visit',
        affectedId: visitId,
        ownerQueue: policy.lateCollectionQueue,
        dedupeKey: `${CHILD_STILL_ON_SITE}:${visitId}:${endedAt.toISOString()}`,
        details: {
          visitId,
          facilityId: visit.facility_id,
          // SPK-IAM-007: the surviving record is the one whose family can be phoned.
          personId: recordsOf(found.person_id)[0],
          activityType: last.activity_type,
          activityId: last.activity_id,
          endedAt: endedAt.toISOString(),
          nextAction: 'phone_the_family_and_record_who_collects_the_child',
        },
      });
      return !raised.deduplicated;
    });
  }
}
