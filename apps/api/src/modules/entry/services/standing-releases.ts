import type { Db } from '@sportspark/db';
import type { Trx } from '../../../kernel';

/** A child's release after which they have not come back. */
export interface StandingRelease {
  releaseId: string;
  childPersonId: string;
  releasedAt: Date;
  collectorPersonId: string | null;
  collectorDescription: string | null;
  staffPersonId: string | null;
}

/**
 * SPK-ENTRY-007: who has already left with an adult. For each child the latest `released` record at
 * the facility from this activity or within the facility-local day, unless the child came back
 * afterwards that day: a later arrival (not voided) or a later present or late observation. The one
 * rule behind refusing a second release and behind the "left" every screen shows.
 */
export async function standingReleases(
  db: Db | Trx,
  organizationId: string,
  facilityId: string,
  childPersonIds: readonly string[],
  period: { activityId: string | null; start: Date; end: Date },
): Promise<Map<string, StandingRelease>> {
  const standing = new Map<string, StandingRelease>();
  if (childPersonIds.length === 0) return standing;
  const ids = [...new Set(childPersonIds)];
  const releases = await db
    .selectFrom('release_records')
    .select([
      'id',
      'child_person_id',
      'released_at',
      'collector_person_id',
      'collector_description',
      'staff_person_id',
    ])
    .where('organization_id', '=', organizationId)
    .where('facility_id', '=', facilityId)
    .where('child_person_id', 'in', ids)
    .where('outcome', '=', 'released')
    .where((eb) =>
      eb.or([
        eb.and([eb('released_at', '>=', period.start), eb('released_at', '<', period.end)]),
        ...(period.activityId ? [eb('activity_id', '=', period.activityId)] : []),
      ]),
    )
    .orderBy('released_at', 'desc')
    .orderBy('id', 'desc')
    .execute();
  for (const row of releases) {
    if (standing.has(row.child_person_id) || row.released_at === null) continue;
    standing.set(row.child_person_id, {
      releaseId: row.id,
      childPersonId: row.child_person_id,
      releasedAt: new Date(row.released_at),
      collectorPersonId: row.collector_person_id,
      collectorDescription: row.collector_description,
      staffPersonId: row.staff_person_id,
    });
  }
  if (standing.size === 0) return standing;
  const left = [...standing.keys()];
  const arrivals = await db
    .selectFrom('visits')
    .select(['person_id as person', 'arrived_at as at'])
    .where('organization_id', '=', organizationId)
    .where('facility_id', '=', facilityId)
    .where('person_id', 'in', left)
    .where('status', '<>', 'voided')
    .where('arrived_at', '>=', period.start)
    .where('arrived_at', '<', period.end)
    .execute();
  const seen = await db
    .selectFrom('attendance_observations')
    .select(['person_id as person', 'observed_at as at'])
    .where('organization_id', '=', organizationId)
    .where('facility_id', '=', facilityId)
    .where('person_id', 'in', left)
    .where('observed_state', 'in', ['present', 'late'])
    // A correction restates an earlier observation; it is not the child coming back.
    .where('corrects_observation_id', 'is', null)
    .where('observed_at', '>=', period.start)
    .where('observed_at', '<', period.end)
    .execute();
  for (const back of [...arrivals, ...seen]) {
    const release = back.person ? standing.get(back.person) : undefined;
    if (release && new Date(back.at).getTime() > release.releasedAt.getTime()) {
      standing.delete(release.childPersonId);
    }
  }
  return standing;
}
