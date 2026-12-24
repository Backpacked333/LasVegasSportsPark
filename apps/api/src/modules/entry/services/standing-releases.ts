import type { Db } from '@sportspark/db';
import type { Trx } from '../../../kernel';

/** A child's release after which they have not come back. */
export interface StandingRelease {
  releaseId: string;
  /** The child as asked about; the release itself may name a record merged into them since. */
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
 *
 * `recordsOf` names every id a child's rows may carry (identity's `personRecordIds`): a child
 * released under a record merged since has left all the same (SPK-IAM-007).
 */
export async function standingReleases(
  db: Db | Trx,
  organizationId: string,
  facilityId: string,
  childPersonIds: readonly string[],
  recordsOf: (personId: string) => readonly string[],
  period: { activityId: string | null; start: Date; end: Date },
): Promise<Map<string, StandingRelease>> {
  const standing = new Map<string, StandingRelease>();
  if (childPersonIds.length === 0) return standing;
  const askedAs = new Map(
    childPersonIds.flatMap((child) => recordsOf(child).map((id) => [id, child] as const)),
  );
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
    .where('child_person_id', 'in', [...askedAs.keys()])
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
    const child = askedAs.get(row.child_person_id);
    if (!child || standing.has(child) || row.released_at === null) continue;
    standing.set(child, {
      releaseId: row.id,
      childPersonId: child,
      releasedAt: new Date(row.released_at),
      collectorPersonId: row.collector_person_id,
      collectorDescription: row.collector_description,
      staffPersonId: row.staff_person_id,
    });
  }
  if (standing.size === 0) return standing;
  const left = [...standing.keys()].flatMap((child) => [...recordsOf(child)]);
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
    const release = back.person ? standing.get(askedAs.get(back.person) ?? '') : undefined;
    if (release && new Date(back.at).getTime() > release.releasedAt.getTime()) {
      standing.delete(release.childPersonId);
    }
  }
  return standing;
}
