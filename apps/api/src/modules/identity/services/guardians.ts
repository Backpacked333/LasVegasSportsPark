import type { Db } from '@sportspark/db';
import type { Trx } from '../../../kernel';

/**
 * The parents and guardians who look after each child now (SPK-IAM-003, SPK-IAM-005): an active
 * `guardian` relationship inside its dates, held by a person whose record is active. A caregiver or
 * a pickup adult is not one, whatever they may do.
 */
export async function guardiansOf(
  db: Db | Trx,
  organizationId: string,
  childIds: readonly string[],
  now: Date,
): Promise<Map<string, string[]>> {
  const found = new Map<string, string[]>(childIds.map((id) => [id, []]));
  if (childIds.length === 0) return found;
  const rows = await liveGuardianships(db, organizationId, now)
    .where('relationships.subject_person_id', 'in', [...childIds])
    .execute();
  for (const row of rows) found.get(row.childId)?.push(row.guardianId);
  return found;
}

/** The children this person is a parent or guardian of now. */
export async function childrenOf(
  db: Db | Trx,
  organizationId: string,
  guardianId: string,
  now: Date,
): Promise<string[]> {
  const rows = await liveGuardianships(db, organizationId, now)
    .where('relationships.actor_person_id', '=', guardianId)
    .execute();
  return rows.map((row) => row.childId);
}

function liveGuardianships(db: Db | Trx, organizationId: string, now: Date) {
  return db
    .selectFrom('relationships')
    .innerJoin('persons as guardian', (join) =>
      join
        .onRef('guardian.organization_id', '=', 'relationships.organization_id')
        .onRef('guardian.id', '=', 'relationships.actor_person_id'),
    )
    .innerJoin('persons as child', (join) =>
      join
        .onRef('child.organization_id', '=', 'relationships.organization_id')
        .onRef('child.id', '=', 'relationships.subject_person_id'),
    )
    .select([
      'relationships.subject_person_id as childId',
      'relationships.actor_person_id as guardianId',
    ])
    .distinct()
    .where('relationships.organization_id', '=', organizationId)
    .where('relationships.kind', '=', 'guardian')
    .where('relationships.status', '=', 'active')
    .where('relationships.effective_from', '<=', now)
    .where((eb) =>
      eb.or([
        eb('relationships.effective_to', 'is', null),
        eb('relationships.effective_to', '>', now),
      ]),
    )
    .where('guardian.status', '=', 'active')
    .where('child.status', '=', 'active')
    .orderBy('relationships.subject_person_id')
    .orderBy('relationships.actor_person_id');
}
