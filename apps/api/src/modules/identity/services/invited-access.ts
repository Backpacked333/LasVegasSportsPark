import type { AccessGrantsTable, Db } from '@sportspark/db';
import type { Selectable } from 'kysely';
import type { Trx } from '../../../kernel';
import type { RelationshipAuthority } from './relationship-authority.service';

type Grant = Pick<
  Selectable<AccessGrantsTable>,
  'actor_person_id' | 'subject_person_id' | 'relationship_id'
>;

/**
 * Who invited the holder of this grant, when it came from an accepted invitation that covers the
 * person it is over (SPK-IAM-004); null for a grant recorded any other way.
 */
export async function inviterOf(
  db: Db | Trx,
  organizationId: string,
  grant: Grant,
): Promise<string | null> {
  return (await invitersOf(db, organizationId, grant))[0] ?? null;
}

async function invitersOf(db: Db | Trx, organizationId: string, grant: Grant): Promise<string[]> {
  const relationship = await db
    .selectFrom('relationships')
    .select(['kind', 'source'])
    .where('organization_id', '=', organizationId)
    .where('id', '=', grant.relationship_id)
    .executeTakeFirst();
  if (!relationship || relationship.source !== 'invitation') return [];
  const kind = relationship.kind;
  if (kind === 'self_managed') return [];
  const invitations = await db
    .selectFrom('invitations')
    .select(['invitations.invited_by_person_id as inviter'])
    .where('invitations.organization_id', '=', organizationId)
    .where('invitations.status', '=', 'accepted')
    .where('invitations.accepted_by_person_id', '=', grant.actor_person_id)
    .where('invitations.relationship_kind', '=', kind)
    .where((eb) =>
      eb.or([
        eb('invitations.scope_person_id', '=', grant.subject_person_id),
        eb.exists(
          eb
            .selectFrom('invitation_subjects')
            .select('invitation_subjects.person_id')
            .whereRef('invitation_subjects.organization_id', '=', 'invitations.organization_id')
            .whereRef('invitation_subjects.invitation_id', '=', 'invitations.id')
            .where('invitation_subjects.person_id', '=', grant.subject_person_id),
        ),
      ]),
    )
    .orderBy('invitations.accepted_at', 'desc')
    .orderBy('invitations.id', 'desc')
    .execute();
  return invitations.flatMap((row) => (row.inviter === null ? [] : [row.inviter]));
}

/**
 * The documented creator-guardian rule, bounded (SPK-IAM-003/005/006, §4.7 invariant 1): the
 * adult who created a self-service child record may remove a delegate or caregiver they invited
 * themselves, and only while they still hold effective authority over the child. Provenance
 * never outranks current authority: a restricted or revoked creator, another guardian's grant,
 * and staff, claim, review or import grants all take the normal decision (staff, or the grant
 * holder giving up their own access). A contested guardianship goes to an access review. Whether
 * a grantor needs an explicit delegation permission is a pending decision (role matrix item 4).
 *
 * The one rule behind both the command and what a parent is offered (`mayRevoke`, SPK-UX-011).
 */
export async function mayRevokeInvitedAccess(
  db: Db | Trx,
  authority: RelationshipAuthority,
  organizationId: string,
  creatorId: string | null,
  grant: Grant,
): Promise<boolean> {
  if (!creatorId || creatorId === grant.actor_person_id) return false;
  const subject = await db
    .selectFrom('persons')
    .select(['id', 'created_by_person_id'])
    .where('organization_id', '=', organizationId)
    .where('id', '=', grant.subject_person_id)
    .executeTakeFirst();
  if (!subject || subject.created_by_person_id !== creatorId) return false;
  const relationship = await db
    .selectFrom('relationships')
    .select('kind')
    .where('organization_id', '=', organizationId)
    .where('id', '=', grant.relationship_id)
    .executeTakeFirst();
  if (!relationship || relationship.kind === 'guardian') return false;
  const inGoodStanding = await authority.hasPermission(
    organizationId,
    creatorId,
    subject.id,
    'view',
    db.isTransaction ? (db as Trx) : undefined,
  );
  if (!inGoodStanding) return false;
  return (await invitersOf(db, organizationId, grant)).includes(creatorId);
}
