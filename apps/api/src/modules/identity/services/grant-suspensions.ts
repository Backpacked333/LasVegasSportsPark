import { newId } from '@sportspark/contracts';
import type { AccessGrantsTable } from '@sportspark/db';
import { sql, type Selectable, type SqlBool } from 'kysely';
import type { Trx } from '../../../kernel';

/**
 * Rewrites the grants' suspension projection from the suspensions still in force (any review,
 * closed ones included: closing never lifts). With several, the grant is suspended from the
 * earliest start until the latest end (open-ended if any is), and `suspended_by_review_id` names
 * the review whose restriction lasts longest. Callers hold the grants' row locks. Returns the
 * grants that remain suspended.
 */
export async function projectSuspensions(
  trx: Trx,
  organizationId: string,
  grantIds: string[],
  now: Date,
): Promise<Set<string>> {
  const rows = await trx
    .selectFrom('access_grant_suspensions')
    .select(['grant_id', 'review_id', 'reason', 'suspended_at', 'suspended_until'])
    .where('organization_id', '=', organizationId)
    .where('grant_id', 'in', grantIds)
    .where('ended_at', 'is', null)
    .where((eb) => eb.or([eb('suspended_until', 'is', null), eb('suspended_until', '>', now)]))
    .execute();
  const ms = (value: Date | string | null) =>
    value === null ? Number.POSITIVE_INFINITY : new Date(value).getTime();
  const suspended = new Set<string>();
  for (const grantId of grantIds) {
    const inForce = rows
      .filter((r) => r.grant_id === grantId)
      .sort(
        (x, y) =>
          ms(y.suspended_until) - ms(x.suspended_until) ||
          ms(x.suspended_at) - ms(y.suspended_at) ||
          x.review_id.localeCompare(y.review_id),
      );
    const holder = inForce[0];
    if (holder) suspended.add(grantId);
    await trx
      .updateTable('access_grants')
      .set(
        holder
          ? {
              suspended_at: new Date(Math.min(...inForce.map((r) => ms(r.suspended_at)))),
              suspended_until: holder.suspended_until,
              suspended_by_review_id: holder.review_id,
              suspension_reason: holder.reason,
            }
          : {
              suspended_at: null,
              suspended_until: null,
              suspended_by_review_id: null,
              suspension_reason: null,
            },
      )
      .where('organization_id', '=', organizationId)
      .where('id', '=', grantId)
      .execute();
  }
  return suspended;
}

/**
 * SPK-IAM-005, §4.9: a new grant waits for a decision being recorded on any review of the child,
 * and a decision waits for the new grant, so a restriction and a grant written at the same moment
 * always see each other. Taken before the grant row, as a decision locks its review before grants.
 */
export async function shareLockReviewsOf(
  trx: Trx,
  organizationId: string,
  subjectPersonId: string,
): Promise<void> {
  await trx
    .selectFrom('access_reviews')
    .select('id')
    .where('organization_id', '=', organizationId)
    .where('subject_person_id', '=', subjectPersonId)
    .orderBy('id')
    .forShare()
    .execute();
}

/**
 * SPK-IAM-005: a review's restriction covers the grants given to the same adult over the same child
 * while it lasts, however they are given (staff, a claim, an invitation, a grant again after a
 * withdrawal), so a new grant is never a way around it. The new grant is suspended by the same
 * review until the same time. A restriction naming the adult covers every permission; one naming
 * grants, or a desk's pickup hold, covers the permissions of the grants it suspended.
 * Returns the reviews that suspend the new grant.
 */
export async function inheritSuspensions(
  trx: Trx,
  organizationId: string,
  grant: Pick<
    Selectable<AccessGrantsTable>,
    'id' | 'actor_person_id' | 'subject_person_id' | 'permission'
  >,
  now: Date,
): Promise<string[]> {
  const inForce = await trx
    .selectFrom('access_grant_suspensions as s')
    .innerJoin('access_grants as g', (join) =>
      join
        .onRef('g.organization_id', '=', 's.organization_id')
        .onRef('g.id', '=', 's.grant_id'),
    )
    .leftJoin('access_review_decisions as d', (join) =>
      join
        .onRef('d.organization_id', '=', 's.organization_id')
        .onRef('d.id', '=', 's.restrict_decision_id'),
    )
    .select([
      's.review_id',
      's.restrict_decision_id',
      's.reason',
      's.suspended_at',
      's.suspended_until',
    ])
    .where('s.organization_id', '=', organizationId)
    .where('g.actor_person_id', '=', grant.actor_person_id)
    .where('g.subject_person_id', '=', grant.subject_person_id)
    .where('g.id', '<>', grant.id)
    .where('s.ended_at', 'is', null)
    .where((eb) => eb.or([eb('s.suspended_until', 'is', null), eb('s.suspended_until', '>', now)]))
    .where((eb) =>
      eb.or([
        eb('g.permission', '=', grant.permission),
        sql<SqlBool>`coalesce(d.details ->> 'actorPersonId', '') = ${grant.actor_person_id}
          and coalesce(d.details ->> 'scope', 'all') = 'all'`,
      ]),
    )
    .orderBy('s.review_id')
    .execute();
  // One per review: the one that lasts longest (a grant is suspended at most once by a review).
  const byReview = new Map<string, (typeof inForce)[number]>();
  const ends = (value: Date | null) =>
    value === null ? Number.POSITIVE_INFINITY : new Date(value).getTime();
  for (const row of inForce) {
    const known = byReview.get(row.review_id);
    if (!known || ends(row.suspended_until) > ends(known.suspended_until)) {
      byReview.set(row.review_id, row);
    }
  }
  if (byReview.size === 0) return [];
  for (const row of byReview.values()) {
    await trx
      .insertInto('access_grant_suspensions')
      .values({
        id: newId(),
        organization_id: organizationId,
        grant_id: grant.id,
        review_id: row.review_id,
        restrict_decision_id: row.restrict_decision_id,
        reason: row.reason,
        suspended_at: now,
        suspended_until: row.suspended_until,
        ended_at: null,
        end_decision_id: null,
      })
      .execute();
  }
  await projectSuspensions(trx, organizationId, [grant.id], now);
  return [...byReview.keys()];
}
