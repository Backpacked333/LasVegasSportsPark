import { createHash, randomBytes } from 'node:crypto';
import { createParamDecorator, type ExecutionContext } from '@nestjs/common';
import {
  DomainError,
  errors,
  staffFacilityScope,
  type AccessGrant,
  type AccessReview,
  type Account,
  type Claim,
  type ContactPoint,
  type DuplicateCandidate,
  type Household,
  type Invitation,
  type Person,
  type PersonMerge,
  type Principal,
  type Relationship,
  type StaffMembership,
  type StaffRole,
} from '@sportspark/contracts';
import type {
  AccessGrantsTable,
  AccessReviewDecisionsTable,
  AccessReviewsTable,
  AccountsTable,
  ClaimsTable,
  ContactPointsTable,
  DuplicateCandidatesTable,
  HouseholdMembershipsTable,
  HouseholdsTable,
  InvitationsTable,
  PersonColour,
  PersonMergesTable,
  RelationshipsTable,
  StaffMembershipsTable,
  Db,
} from '@sportspark/db';
import { sql, type Selectable } from 'kysely';
import type { ActionDefinition, AuthorizationService, RequestWithContext, Trx } from '../../kernel';
import { IdentityActions } from './identity.actions';
import { allowedReviewDecisions } from './identity.machines';

/** Correlation id assigned by the kernel middleware, for audit and outbox records. */
export const CorrelationId = createParamDecorator(
  (_data: unknown, ctx: ExecutionContext): string | null =>
    ctx.switchToHttp().getRequest<RequestWithContext>().correlationId ?? null,
);

/**
 * Age at which a person is an adult for identity purposes. Policy default pending the operator's
 * "Guardian verification and child-account policy" decision (§6.6); configuration, not law.
 */
export const ADULT_AGE_YEARS = 18;

export function ageInYears(dateOfBirth: string, now: Date): number {
  const [y, m, d] = dateOfBirth.split('-').map(Number) as [number, number, number];
  let age = now.getUTCFullYear() - y;
  const monthDiff = now.getUTCMonth() + 1 - m;
  if (monthDiff < 0 || (monthDiff === 0 && now.getUTCDate() < d)) age -= 1;
  return age;
}

/** Validates that a declared kind agrees with the date of birth when one is known (§4.5). */
export function assertKindMatchesDateOfBirth(
  kind: 'adult' | 'child',
  dateOfBirth: string | null | undefined,
  now: Date,
): void {
  if (!dateOfBirth) return;
  const age = ageInYears(dateOfBirth, now);
  if (age < 0) throw errors.validation('dateOfBirth cannot be in the future.');
  const derived = age < ADULT_AGE_YEARS ? 'child' : 'adult';
  if (derived !== kind) {
    throw errors.validation(`kind must be '${derived}' for this date of birth.`, {
      dateOfBirth,
      derivedKind: derived,
    });
  }
}

// ---------------------------------------------------------------------------------------------
// Tokens: only hashes are stored; the raw token is returned once to the issuer.
// ---------------------------------------------------------------------------------------------
export function newToken(): string {
  return randomBytes(32).toString('base64url');
}

export function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

// ---------------------------------------------------------------------------------------------
// Effectiveness (pure, unit-tested): one rule shared by the port, the API and the fixtures.
// ---------------------------------------------------------------------------------------------
export interface Effectivity {
  effective_from: Date | string;
  effective_to: Date | string | null;
}

export function isWithinEffectiveDates(row: Effectivity, now: Date): boolean {
  const from = new Date(row.effective_from).getTime();
  const to =
    row.effective_to === null ? Number.POSITIVE_INFINITY : new Date(row.effective_to).getTime();
  const t = now.getTime();
  return from <= t && t < to;
}

export interface GrantEffectivityRow extends Effectivity {
  revoked_at: Date | string | null;
  suspended_at: Date | string | null;
  /**
   * End of a temporary restriction (SPK-IAM-005, migration 0102). Null or absent: the suspension
   * lasts until a `lift` decision.
   */
  suspended_until?: Date | string | null;
}

/** SPK-IAM-005: a suspension holds from `suspended_at` until `suspended_until` (or a lift). */
export function isSuspendedAt(
  grant: Pick<GrantEffectivityRow, 'suspended_at' | 'suspended_until'>,
  now: Date,
): boolean {
  if (grant.suspended_at === null) return false;
  const until = grant.suspended_until ?? null;
  return until === null || new Date(until).getTime() > now.getTime();
}

/** SPK-IAM-003/005/006: a grant confers authority only while unrevoked, unsuspended and within dates. */
export function isGrantEffective(
  grant: GrantEffectivityRow,
  relationshipStatus: 'active' | 'suspended' | 'ended',
  now: Date,
): boolean {
  if (grant.revoked_at !== null || isSuspendedAt(grant, now)) return false;
  if (relationshipStatus !== 'active') return false;
  return isWithinEffectiveDates(grant, now);
}

/**
 * SPK-IAM-001/003 and acceptance example 3 (a coach who is also a parent receives each permission
 * only in its proper scope): true only when a staff role of the principal covers the action in
 * this organization, or the principal is the system. A staff principal whose roles do not cover
 * the action is treated like any other person, so their own self and guardian authority applies
 * and nothing more. Services branch on this, never on `principal.kind`.
 */
export async function staffAuthorityApplies(
  authorization: Pick<AuthorizationService, 'decide'>,
  principal: Principal,
  action: ActionDefinition,
  organizationId: string,
): Promise<boolean> {
  if (principal.kind === 'system') return principal.organizationId === organizationId;
  if (principal.kind !== 'staff') return false;
  // No subjects and no team entry: decide() can only allow on the staff-role basis.
  const decision = await authorization.decide(principal, action, {
    type: action.id,
    organizationId,
  });
  return decision.allowed;
}

/**
 * §4.14, SPK-AT-025, §2.1: the facility lists of every staff membership of a person that has not
 * been ended (`status = 'active'`), whatever its window: in force, scheduled to start, or past its
 * `effective_to`. Neither date is compared with now. A lapsed membership is not ended: nothing
 * ends it, `PATCH /staff-memberships/{id}` can extend or reopen it, and a merge moves it with the
 * person. So the login that holds it gets the role back on the next extension. An empty list in
 * the result is an organization-wide membership.
 */
export async function staffMembershipFacilityLists(
  db: Db,
  organizationId: string,
  personId: string,
): Promise<string[][]> {
  const rows = await db
    .selectFrom('staff_memberships')
    .select('facility_ids')
    .where('organization_id', '=', organizationId)
    .where('person_id', '=', personId)
    .where('status', '=', 'active')
    .orderBy('id')
    .execute();
  return rows.map((r) => [...r.facility_ids]);
}

/**
 * §2.1 (staff assignment scope), §4.3, §4.14 (least privilege): the facilities over which a
 * principal may assign staff roles and take over staff logins. It is the facility scope of the
 * principal's roles that hold `identity.manage_staff_membership` (`staffFacilityScope`), so a
 * system administrator scoped to F1 administers F1 only, whatever other roles it holds elsewhere.
 * `null` is organization-wide (a system principal, or an unscoped administrator membership).
 */
export function staffAssignmentScope(principal: Principal): readonly string[] | null {
  if (principal.kind === 'system') return null;
  return staffFacilityScope(principal, IdentityActions.manageStaffMembership.staffRoles);
}

/**
 * Whether an assignment scope covers one membership's facility list. An empty list is an
 * organization-wide membership, which only an organization-wide scope covers.
 */
export function assignmentScopeCovers(
  scope: readonly string[] | null,
  facilityIds: readonly string[],
): boolean {
  if (scope === null) return true;
  if (facilityIds.length === 0) return false;
  return facilityIds.every((facility) => scope.includes(facility));
}

/**
 * §2.1, §4.3, §4.14 (R3-SECURITY-01): refuses with ACCESS_DENIED unless the principal's assignment
 * scope covers every facility list given (a membership's requested scope and the scope it has now,
 * or the memberships of a person whose login is handed over). The kernel check of
 * `identity.manage_staff_membership` runs against an organization-level target, which passes any
 * facility scope, so without this an administrator scoped to one facility could grant itself, or
 * anyone, organization-wide roles.
 */
export function requireStaffAssignmentScope(
  principal: Principal,
  facilityLists: readonly (readonly string[])[],
): void {
  const scope = staffAssignmentScope(principal);
  if (facilityLists.every((list) => assignmentScopeCovers(scope, list))) return;
  throw errors.accessDenied(
    'This change reaches staff roles outside the facilities you administer.',
    {
      action: IdentityActions.manageStaffMembership.id,
      reason: 'facility scope mismatch',
    },
  );
}

/**
 * §4.14 (least privilege, privileged staff), SPK-AT-025, SPK-IAM-002: taking control of the login
 * of a person who holds a staff membership needs the authority that assigns staff roles
 * (`identity.manage_staff_membership`), held over every facility of those memberships (§2.1,
 * §4.3, R3-SECURITY-01: an organization-wide membership needs an organization-wide
 * administrator). Taking control means provisioning an account linked to them, recovering theirs
 * onto another provider identity, or issuing a self claim on them. Changing their person status
 * needs the same authority: the principal resolver confers nothing on a person who is not active,
 * so deactivating or reactivating them ends or restores every staff role they hold. Without this
 * check a role that cannot grant staff roles (support, front desk), or the administrator of another
 * facility, could take over an account that can grant them, and then grant itself more, or switch
 * staff authority off and on. "Holds a staff membership" means any membership not ended,
 * whatever its window (`staffMembershipFacilityLists`). Verification evidence, rate limits and a
 * second approver for recovery stay pending (DEC-018 recovery, DEC-091 privileged multifactor
 * authentication).
 */
export async function requireStaffLoginAuthority(
  authorization: Pick<AuthorizationService, 'require'>,
  db: Db,
  principal: Principal,
  organizationId: string,
  personId: string | null | undefined,
): Promise<void> {
  if (!personId) return;
  const memberships = await staffMembershipFacilityLists(db, organizationId, personId);
  if (memberships.length === 0) return;
  await authorization.require(principal, IdentityActions.manageStaffMembership, {
    type: 'staff_membership',
    organizationId,
  });
  requireStaffAssignmentScope(principal, memberships);
}

/** Whether `requireStaffLoginAuthority` passes, for a read that says which command is open. */
export async function hasStaffLoginAuthority(
  ...check: Parameters<typeof requireStaffLoginAuthority>
): Promise<boolean> {
  try {
    await requireStaffLoginAuthority(...check);
    return true;
  } catch (error) {
    if (DomainError.is(error) && error.code === 'ACCESS_DENIED') return false;
    throw error;
  }
}

/**
 * §4.9, SPK-IAM-007: share-locks people, in id order, before a command checks their status and
 * attaches a new row to them (an account, a staff or household membership, a relationship, a
 * claim). A running merge holds both persons FOR UPDATE, so the command waits for it and then
 * reads 'merged' instead of linking the row, behind the merge, to a person the merge has already
 * emptied. Unknown ids lock nothing (the caller's own existence check still decides).
 */
export async function lockPersonsForShare(
  trx: Trx,
  organizationId: string,
  ids: readonly string[],
): Promise<void> {
  const unique = [...new Set(ids)];
  if (unique.length === 0) return;
  await trx
    .selectFrom('persons')
    .select('id')
    .where('organization_id', '=', organizationId)
    .where('id', 'in', unique)
    .orderBy('id')
    .forShare()
    .execute();
}

/**
 * SPK-IAM-007: the person an id resolves to after merges (A→B, later B→C), by a bounded walk along
 * `merged_into_person_id`; the id itself when it was not merged (or is unknown).
 */
export async function canonicalPersonIdOf(
  db: Db | Trx,
  organizationId: string,
  personId: string,
): Promise<string> {
  let current = personId;
  for (let hop = 0; hop < 16; hop += 1) {
    const row = await db
      .selectFrom('persons')
      .select('merged_into_person_id')
      .where('organization_id', '=', organizationId)
      .where('id', '=', current)
      .executeTakeFirst();
    if (!row?.merged_into_person_id) return current;
    current = row.merged_into_person_id;
  }
  return current;
}

/**
 * §4.9, SPK-IAM-007: refuses a command that names a merged person record (400 VALIDATION_FAILED,
 * `details.mergedIntoPersonId` the record it now resolves to), so a screen read before the merge
 * re-reads and names the survivor instead of acting on a record the merge has emptied. The caller
 * has share-locked the person (lockPersonsForShare) and passed its authorization check first, so a
 * command racing the merge waits for it and only an authorized caller learns of the merge.
 */
export async function refuseMergedPerson(
  trx: Trx,
  organizationId: string,
  personId: string,
  field: string,
): Promise<void> {
  const person = await trx
    .selectFrom('persons')
    .select('status')
    .where('organization_id', '=', organizationId)
    .where('id', '=', personId)
    .executeTakeFirst();
  if (person?.status !== 'merged') return;
  throw errors.validation(
    `${field} names a person record that was merged into another; name that record instead.`,
    {
      field,
      personId,
      mergedIntoPersonId: await canonicalPersonIdOf(trx, organizationId, personId),
    },
  );
}

/**
 * The issuer snapshot stored on a claim (`claims.issued_by`): the audit actor plus the facility
 * scope over which the issuer assigned staff roles at issue (`staffAssignmentScope`;
 * R3-SECURITY-01), so acceptance can tell whether the issuer could have handed over the subject's
 * staff login.
 */
export function claimIssuerSnapshot(
  actor: Record<string, unknown>,
  principal: Principal,
): Record<string, unknown> {
  const scope = staffAssignmentScope(principal);
  return { ...actor, staffAssignmentScope: scope === null ? null : [...scope] };
}

/**
 * SPK-AT-025, §4.14, §2.1: a self claim on a person who holds staff memberships is honoured only
 * when whoever issued it held a role that assigns staff roles over every facility of those
 * memberships (a membership may be added after a support, front-desk or facility-scoped
 * administrator's claim was issued). A snapshot without a recorded assignment scope fails closed.
 */
export function claimIssuerCoversStaffLogin(
  issuedBy: unknown,
  memberships: readonly (readonly string[])[],
): boolean {
  const snapshot = (issuedBy ?? {}) as {
    kind?: unknown;
    staffRoles?: unknown;
    staffAssignmentScope?: unknown;
  };
  if (snapshot.kind === 'system') return true;
  const roles = snapshot.staffRoles;
  const assigns =
    Array.isArray(roles) &&
    roles.some((role) =>
      (IdentityActions.manageStaffMembership.staffRoles as readonly unknown[]).includes(role),
    );
  if (!assigns || !('staffAssignmentScope' in snapshot)) return false;
  const recorded = snapshot.staffAssignmentScope;
  let scope: readonly string[] | null;
  if (recorded === null) scope = null;
  else if (Array.isArray(recorded) && recorded.every((f) => typeof f === 'string')) {
    scope = recorded as string[];
  } else return false;
  return memberships.every((list) => assignmentScopeCovers(scope, list));
}

export function normalizeContactValue(kind: 'email' | 'phone', value: string): string {
  const trimmed = value.trim();
  return kind === 'email' ? trimmed.toLowerCase() : trimmed.replace(/[\s()-]/g, '');
}

/**
 * The name shown for a person (ID-01, IF-09): given then family name. Presentation order by
 * locale is a client concern; this is the one server-side rendering.
 */
export function displayNameOf(givenName: string, familyName: string): string {
  return `${givenName} ${familyName}`.trim();
}

/** Display names of people in the organization, by id (unknown ids are absent). */
export async function displayNamesOf(
  db: Db | Trx,
  organizationId: string,
  ids: readonly string[],
): Promise<Map<string, string>> {
  const unique = [...new Set(ids)];
  if (unique.length === 0) return new Map();
  const rows = await db
    .selectFrom('persons')
    .select(['id', 'given_name', 'family_name'])
    .where('organization_id', '=', organizationId)
    .where('id', 'in', unique)
    .execute();
  return new Map(rows.map((r) => [r.id, displayNameOf(r.given_name, r.family_name)]));
}

/**
 * A contact value with most characters hidden (ID-04, ID-06, §4.14): enough for staff to tell two
 * contact points apart or for an audit record to name the change, never the full address.
 * `ann.smith@example.com` → `a***@example.com`; `+15551234567` → `***4567`.
 */
export function maskContactValue(kind: 'email' | 'phone', value: string): string {
  if (kind === 'email') {
    const at = value.lastIndexOf('@');
    if (at <= 0) return '***';
    return `${value.slice(0, 1)}***${value.slice(at)}`;
  }
  const digits = value.replace(/\D/g, '');
  return digits.length <= 4 ? '***' : `***${digits.slice(-4)}`;
}

/** Escapes LIKE wildcards so a search term matches literally (`\` is PostgreSQL's default escape). */
export function escapeLike(term: string): string {
  return term.replace(/[\\%_]/g, (c) => `\\${c}`);
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Port inputs from other modules are not validated by a pipe: unknown shapes are simply absent. */
export function isUuid(value: string): boolean {
  return UUID_PATTERN.test(value);
}

// ---------------------------------------------------------------------------------------------
// Row mapping
// ---------------------------------------------------------------------------------------------
export const iso = (value: Date | string): string => new Date(value).toISOString();
export const isoOrNull = (value: Date | string | null | undefined): string | null =>
  value === null || value === undefined ? null : iso(value);

/** Columns for persons with the date cast both drivers return as `YYYY-MM-DD`. */
export const personColumns = [
  'persons.id',
  'persons.organization_id',
  'persons.kind',
  'persons.given_name',
  'persons.family_name',
  sql<string | null>`persons.date_of_birth::text`.as('date_of_birth'),
  'persons.status',
  'persons.merged_into_person_id',
  'persons.source',
  'persons.created_by_person_id',
  'persons.colour',
  'persons.revision',
  'persons.created_at',
  'persons.updated_at',
] as const;

export interface PersonRow {
  id: string;
  organization_id: string;
  kind: 'adult' | 'child';
  given_name: string;
  family_name: string;
  date_of_birth: string | null;
  status: 'active' | 'inactive' | 'merged';
  merged_into_person_id: string | null;
  source: string;
  created_by_person_id: string | null;
  colour: PersonColour | null;
  revision: number;
  created_at: Date | string;
  updated_at: Date | string;
}

export function toPerson(row: PersonRow): Person {
  return {
    id: row.id,
    kind: row.kind,
    givenName: row.given_name,
    familyName: row.family_name,
    dateOfBirth: row.date_of_birth,
    colour: row.colour,
    status: row.status,
    mergedIntoPersonId: row.merged_into_person_id,
    revision: row.revision,
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
  };
}

export function toContactPoint(row: Selectable<ContactPointsTable>): ContactPoint {
  return {
    id: row.id,
    personId: row.person_id,
    kind: row.kind,
    value: row.value,
    isPrimary: row.is_primary,
    verifiedAt: isoOrNull(row.verified_at),
    createdAt: iso(row.created_at),
  };
}

export function toAccount(row: Selectable<AccountsTable>): Account {
  return {
    id: row.id,
    issuer: row.issuer,
    subject: row.subject,
    personId: row.person_id,
    status: row.status,
    lastLoginAt: isoOrNull(row.last_login_at),
    revision: row.revision,
    createdAt: iso(row.created_at),
  };
}

export function toHousehold(
  row: Selectable<HouseholdsTable>,
  members: Selectable<HouseholdMembershipsTable>[],
): Household {
  return {
    id: row.id,
    name: row.name,
    members: members.map((m) => ({ personId: m.person_id, label: m.label })),
    revision: row.revision,
    createdAt: iso(row.created_at),
  };
}

export function toRelationship(row: Selectable<RelationshipsTable>): Relationship {
  return {
    id: row.id,
    actorPersonId: row.actor_person_id,
    subjectPersonId: row.subject_person_id,
    kind: row.kind,
    status: row.status,
    source: row.source,
    effectiveFrom: iso(row.effective_from),
    effectiveTo: isoOrNull(row.effective_to),
    revision: row.revision,
    createdAt: iso(row.created_at),
  };
}

export function toAccessGrant(
  row: Selectable<AccessGrantsTable>,
  relationshipStatus: 'active' | 'suspended' | 'ended',
  now: Date,
): AccessGrant {
  return {
    id: row.id,
    relationshipId: row.relationship_id,
    actorPersonId: row.actor_person_id,
    subjectPersonId: row.subject_person_id,
    permission: row.permission,
    source: row.source,
    effectiveFrom: iso(row.effective_from),
    effectiveTo: isoOrNull(row.effective_to),
    revokedAt: isoOrNull(row.revoked_at),
    revocationReason: row.revocation_reason,
    suspendedAt: isoOrNull(row.suspended_at),
    suspendedByReviewId: row.suspended_by_review_id,
    effective: isGrantEffective(row, relationshipStatus, now),
    revision: row.revision,
    createdAt: iso(row.created_at),
  };
}

export function toInvitation(row: Selectable<InvitationsTable>): Invitation {
  return {
    id: row.id,
    invitedByPersonId: row.invited_by_person_id,
    recipientPersonId: row.recipient_person_id,
    recipientContact:
      row.recipient_contact_kind && row.recipient_contact_value
        ? { kind: row.recipient_contact_kind, value: row.recipient_contact_value }
        : null,
    scope:
      row.scope_type === 'person'
        ? { type: 'person', personId: row.scope_person_id as string }
        : { type: 'household', householdId: row.scope_household_id as string },
    relationshipKind: row.relationship_kind,
    requestedPermissions: row.requested_permissions,
    grantedPermissions: row.granted_permissions,
    status: row.status,
    expiresAt: iso(row.expires_at),
    acceptedAt: isoOrNull(row.accepted_at),
    acceptedByPersonId: row.accepted_by_person_id,
    revokedAt: isoOrNull(row.revoked_at),
    declinedAt: isoOrNull(row.declined_at),
    revision: row.revision,
    createdAt: iso(row.created_at),
  };
}

export function toClaim(row: Selectable<ClaimsTable>): Claim {
  return {
    id: row.id,
    subjectPersonId: row.subject_person_id,
    kind: row.kind,
    requestedPermissions: row.requested_permissions,
    status: row.status,
    expiresAt: iso(row.expires_at),
    acceptedAt: isoOrNull(row.accepted_at),
    acceptedByPersonId: row.accepted_by_person_id,
    revokedAt: isoOrNull(row.revoked_at),
    recipientContact:
      row.recipient_contact_kind && row.recipient_contact_value
        ? { kind: row.recipient_contact_kind, value: row.recipient_contact_value }
        : null,
    revision: row.revision,
    createdAt: iso(row.created_at),
  };
}

export function toStaffMembership(row: Selectable<StaffMembershipsTable>): StaffMembership {
  return {
    id: row.id,
    personId: row.person_id,
    roles: row.roles as StaffRole[],
    facilityIds: row.facility_ids,
    status: row.status,
    effectiveFrom: iso(row.effective_from),
    effectiveTo: isoOrNull(row.effective_to),
    revision: row.revision,
    createdAt: iso(row.created_at),
  };
}

export function toAccessReview(
  row: Selectable<AccessReviewsTable>,
  decisions: Selectable<AccessReviewDecisionsTable>[],
): AccessReview {
  return {
    id: row.id,
    subjectPersonId: row.subject_person_id,
    reason: row.reason,
    parties: row.parties as AccessReview['parties'],
    evidence: row.evidence as AccessReview['evidence'],
    ownerRole: row.owner_role,
    ownerPersonId: row.owner_person_id,
    status: row.status,
    effectiveFrom: iso(row.effective_from),
    effectiveTo: isoOrNull(row.effective_to),
    escalatedAt: isoOrNull(row.escalated_at),
    decidedAt: isoOrNull(row.decided_at),
    closedAt: isoOrNull(row.closed_at),
    outcome: row.outcome,
    decisions: decisions.map((d) => ({
      id: d.id,
      sequence: d.sequence,
      kind: d.kind,
      note: d.note,
      affectedGrantIds: d.affected_grant_ids,
      effectiveFrom: isoOrNull(d.effective_from),
      effectiveTo: isoOrNull(d.effective_to),
      bySystem: (d.decided_by as { kind?: unknown } | null)?.kind === 'system',
      occurredAt: iso(d.occurred_at),
    })),
    allowedDecisions: allowedReviewDecisions(row.status),
    revision: row.revision,
    createdAt: iso(row.created_at),
  };
}

export function toDuplicateCandidate(
  row: Selectable<DuplicateCandidatesTable>,
): DuplicateCandidate {
  return {
    id: row.id,
    personAId: row.person_a_id,
    personBId: row.person_b_id,
    reasons: row.reasons,
    score: row.score,
    status: row.status,
    decision: row.decision,
    decidedAt: isoOrNull(row.decided_at),
    revision: row.revision,
    createdAt: iso(row.created_at),
  };
}

export function toPersonMerge(row: Selectable<PersonMergesTable>): PersonMerge {
  return {
    id: row.id,
    survivorPersonId: row.survivor_person_id,
    mergedPersonId: row.merged_person_id,
    candidateId: row.candidate_id,
    moved: row.moved,
    operationId: row.operation_id,
    occurredAt: iso(row.occurred_at),
  };
}

export function hoursFromNow(now: Date, hours: number): Date {
  return new Date(now.getTime() + hours * 3600_000);
}
