import type { ColumnType, Generated } from 'kysely';
import type { GeneratedJson, GeneratedTimestamp, Json, NullableTimestamp, Timestamp } from './core';

/**
 * Identity module tables (migrations 0100-0105, specification §3.1 SPK-IAM-001..007).
 * `date` columns are read through a `::text` cast by the module so both drivers return
 * `YYYY-MM-DD`; the type below documents that contract.
 */
export type DateOnly = ColumnType<string, string, string>;

export type PersonKind = 'adult' | 'child';
export type PersonStatus = 'active' | 'inactive' | 'merged';
export type PersonSource = 'staff' | 'self_service' | 'import';
export interface PersonsTable {
  id: string;
  organization_id: string;
  kind: PersonKind;
  given_name: string;
  family_name: string;
  date_of_birth: DateOnly | null;
  status: Generated<PersonStatus>;
  merged_into_person_id: string | null;
  source: PersonSource;
  created_by: Json<Record<string, unknown>>;
  created_by_person_id: string | null;
  /** Migration 0182 (SPK-IAM-008, PA-21): the colour the family chose; null = not chosen. */
  colour: Generated<PersonColour | null>;
  /** Migration 0133 (§4.14): set when the person was erased on request; the name is a placeholder. */
  erased_at: NullableTimestamp;
  revision: Generated<number>;
  created_at: GeneratedTimestamp;
  updated_at: GeneratedTimestamp;
}

/** The handoff's five person colours, by name (each app's theme holds the values). */
export type PersonColour = 'pink' | 'blue' | 'orange' | 'teal' | 'purple';

export type ContactPointKind = 'email' | 'phone';
export interface ContactPointsTable {
  id: string;
  organization_id: string;
  person_id: string;
  kind: ContactPointKind;
  value: string;
  is_primary: Generated<boolean>;
  verified_at: NullableTimestamp;
  created_at: GeneratedTimestamp;
  updated_at: GeneratedTimestamp;
}

/** Migration 0146: the list a guardian keeps of who to phone about a child, with its revision. */
export interface PersonEmergencyContactListsTable {
  organization_id: string;
  person_id: string;
  revision: Generated<number>;
  updated_by: Json<Record<string, unknown>>;
  updated_by_person_id: string | null;
  created_at: GeneratedTimestamp;
  updated_at: Timestamp;
}

/** At most two per child (positions 1 and 2); never a permission to collect. */
export interface PersonEmergencyContactsTable {
  id: string;
  organization_id: string;
  person_id: string;
  position: number;
  name: string;
  phone: string;
  relationship: string;
  created_at: GeneratedTimestamp;
}

export type AccountStatus = 'active' | 'disabled';
export interface AccountsTable {
  id: string;
  organization_id: string;
  issuer: string;
  subject: string;
  person_id: string | null;
  status: Generated<AccountStatus>;
  last_login_at: NullableTimestamp;
  disabled_at: NullableTimestamp;
  disabled_reason: string | null;
  revision: Generated<number>;
  created_at: GeneratedTimestamp;
  updated_at: GeneratedTimestamp;
}

export interface HouseholdsTable {
  id: string;
  organization_id: string;
  name: string;
  created_by: Json<Record<string, unknown>>;
  revision: Generated<number>;
  created_at: GeneratedTimestamp;
  updated_at: GeneratedTimestamp;
}

export interface HouseholdMembershipsTable {
  id: string;
  organization_id: string;
  household_id: string;
  person_id: string;
  label: string | null;
  added_by: Json<Record<string, unknown>>;
  created_at: GeneratedTimestamp;
}

export type RelationshipKind = 'guardian' | 'delegate' | 'caregiver' | 'self_managed';
export type RelationshipStatus = 'active' | 'suspended' | 'ended';
export type AuthoritySource =
  'staff' | 'self_service' | 'invitation' | 'claim' | 'review' | 'import';
export interface RelationshipsTable {
  id: string;
  organization_id: string;
  actor_person_id: string;
  subject_person_id: string;
  kind: RelationshipKind;
  status: Generated<RelationshipStatus>;
  effective_from: Timestamp;
  effective_to: NullableTimestamp;
  source: AuthoritySource;
  created_by: Json<Record<string, unknown>>;
  ended_at: NullableTimestamp;
  ended_reason: string | null;
  revision: Generated<number>;
  created_at: GeneratedTimestamp;
  updated_at: GeneratedTimestamp;
}

export type GrantPermissionValue =
  'view' | 'register' | 'pay' | 'receive_messages' | 'complete_forms' | 'collect';
export interface AccessGrantsTable {
  id: string;
  organization_id: string;
  relationship_id: string;
  actor_person_id: string;
  subject_person_id: string;
  permission: GrantPermissionValue;
  source: AuthoritySource;
  granted_by: Json<Record<string, unknown>>;
  effective_from: Timestamp;
  effective_to: NullableTimestamp;
  revoked_at: NullableTimestamp;
  revoked_by: Json<Record<string, unknown>> | null;
  revocation_reason: string | null;
  suspended_at: NullableTimestamp;
  /** Migration 0102: end of a temporary restriction (SPK-IAM-005); null until lifted. */
  suspended_until: ColumnType<Date | null, Date | string | null | undefined, Date | string | null>;
  suspended_by_review_id: string | null;
  suspension_reason: string | null;
  revision: Generated<number>;
  created_at: GeneratedTimestamp;
  updated_at: GeneratedTimestamp;
}

/**
 * Migration 0103 (SPK-IAM-005, §4.6): one row per access review and grant it suspends. A grant is
 * suspended while any unended row is in force; `access_grants.suspended_*` is the projection.
 * Rows are only ever ended (once), never edited or deleted.
 */
export interface AccessGrantSuspensionsTable {
  id: string;
  organization_id: string;
  grant_id: string;
  review_id: string;
  restrict_decision_id: string | null;
  reason: string | null;
  suspended_at: Timestamp;
  suspended_until: NullableTimestamp;
  ended_at: NullableTimestamp;
  end_decision_id: string | null;
  created_at: GeneratedTimestamp;
}

/** Migration 0104 (ID-03, SPK-IAM-004) adds `declined`. */
export type InvitationStatus = 'pending' | 'accepted' | 'declined' | 'revoked' | 'expired';
export type InvitationScopeType = 'person' | 'household';
export type InvitationRelationshipKind = Exclude<RelationshipKind, 'self_managed'>;
export interface InvitationsTable {
  id: string;
  organization_id: string;
  invited_by: Json<Record<string, unknown>>;
  invited_by_person_id: string | null;
  recipient_person_id: string | null;
  recipient_contact_kind: ContactPointKind | null;
  recipient_contact_value: string | null;
  scope_type: InvitationScopeType;
  scope_person_id: string | null;
  scope_household_id: string | null;
  relationship_kind: InvitationRelationshipKind;
  requested_permissions: GrantPermissionValue[];
  token_hash: string;
  status: Generated<InvitationStatus>;
  expires_at: Timestamp;
  accepted_at: NullableTimestamp;
  accepted_by_person_id: string | null;
  granted_permissions: Generated<GrantPermissionValue[]>;
  revoked_at: NullableTimestamp;
  revoked_by: Json<Record<string, unknown>> | null;
  revocation_reason: string | null;
  /** Migration 0104 (ID-03): set together when the recipient declines. */
  declined_at: ColumnType<Date | null, Date | string | null | undefined, Date | string | null>;
  declined_by_person_id: ColumnType<string | null, string | null | undefined, string | null>;
  decline_reason: ColumnType<string | null, string | null | undefined, string | null>;
  revision: Generated<number>;
  created_at: GeneratedTimestamp;
  updated_at: GeneratedTimestamp;
}

/**
 * Migration 0101: the people an invitation covers, fixed at issue (SPK-IAM-004, §4.5).
 * Append-only.
 */
export interface InvitationSubjectsTable {
  organization_id: string;
  invitation_id: string;
  person_id: string;
  created_at: GeneratedTimestamp;
}

export type ClaimKind = 'self' | 'guardian';
/** Claims are never declined: the original invitation lifecycle without `declined`. */
export type ClaimStatus = Exclude<InvitationStatus, 'declined'>;
export interface ClaimsTable {
  id: string;
  organization_id: string;
  subject_person_id: string;
  kind: ClaimKind;
  requested_permissions: Generated<GrantPermissionValue[]>;
  issued_by: Json<Record<string, unknown>>;
  recipient_contact_kind: ContactPointKind | null;
  recipient_contact_value: string | null;
  token_hash: string;
  status: Generated<ClaimStatus>;
  expires_at: Timestamp;
  accepted_at: NullableTimestamp;
  accepted_by_account_id: string | null;
  accepted_by_person_id: string | null;
  revoked_at: NullableTimestamp;
  revoked_by: Json<Record<string, unknown>> | null;
  revocation_reason: string | null;
  revision: Generated<number>;
  created_at: GeneratedTimestamp;
  updated_at: GeneratedTimestamp;
}

export type StaffMembershipStatus = 'active' | 'ended';
export interface StaffMembershipsTable {
  id: string;
  organization_id: string;
  person_id: string;
  roles: string[];
  facility_ids: Generated<string[]>;
  status: Generated<StaffMembershipStatus>;
  effective_from: Timestamp;
  effective_to: NullableTimestamp;
  ended_at: NullableTimestamp;
  ended_reason: string | null;
  created_by: Json<Record<string, unknown>>;
  revision: Generated<number>;
  created_at: GeneratedTimestamp;
  updated_at: GeneratedTimestamp;
}

export type AccessReviewStatus = 'open' | 'escalated' | 'decided' | 'closed';
export type AccessReviewOwnerRole = 'general_manager' | 'system_administrator' | 'support_operator';
export interface AccessReviewsTable {
  id: string;
  organization_id: string;
  subject_person_id: string;
  opened_by: Json<Record<string, unknown>>;
  opened_by_person_id: string | null;
  reason: string;
  parties: GeneratedJson<unknown[]>;
  evidence: GeneratedJson<unknown[]>;
  owner_role: AccessReviewOwnerRole;
  owner_person_id: string | null;
  status: Generated<AccessReviewStatus>;
  effective_from: Timestamp;
  effective_to: NullableTimestamp;
  escalated_at: NullableTimestamp;
  decided_at: NullableTimestamp;
  closed_at: NullableTimestamp;
  outcome: Json<Record<string, unknown>> | null;
  revision: Generated<number>;
  created_at: GeneratedTimestamp;
  updated_at: GeneratedTimestamp;
}

export type AccessReviewDecisionKind =
  'restrict' | 'lift' | 'escalate' | 'decide' | 'close' | 'note' | 'reassign';
export interface AccessReviewDecisionsTable {
  id: string;
  organization_id: string;
  review_id: string;
  sequence: number;
  kind: AccessReviewDecisionKind;
  decided_by: Json<Record<string, unknown>>;
  note: string | null;
  affected_grant_ids: Generated<string[]>;
  effective_from: NullableTimestamp;
  effective_to: NullableTimestamp;
  details: GeneratedJson<Record<string, unknown>>;
  occurred_at: GeneratedTimestamp;
}

export type DuplicateCandidateStatus = 'open' | 'merged' | 'dismissed';
export interface DuplicateCandidatesTable {
  id: string;
  organization_id: string;
  person_a_id: string;
  person_b_id: string;
  reasons: string[];
  score: number;
  status: Generated<DuplicateCandidateStatus>;
  flagged_by: Json<Record<string, unknown>>;
  decision: Json<Record<string, unknown>> | null;
  decided_by: Json<Record<string, unknown>> | null;
  decided_at: NullableTimestamp;
  revision: Generated<number>;
  created_at: GeneratedTimestamp;
  updated_at: GeneratedTimestamp;
}

export interface PersonMergesTable {
  id: string;
  organization_id: string;
  survivor_person_id: string;
  merged_person_id: string;
  candidate_id: string | null;
  moved: Json<Record<string, unknown>>;
  actor: Json<Record<string, unknown>>;
  reason: string | null;
  operation_id: string | null;
  occurred_at: GeneratedTimestamp;
}

/** Migration 0181: operational care notes (§1.7, SPK-DISC-005, §4.14); never a diagnosis. */
export type CareNoteKind = 'allergy' | 'care_instruction';
export type CareNoteStatus = 'active' | 'retired';
export interface PersonCareNotesTable {
  id: string;
  organization_id: string;
  person_id: string;
  kind: CareNoteKind;
  body: string;
  status: Generated<CareNoteStatus>;
  recorded_by: Json<Record<string, unknown>>;
  recorded_by_person_id: string | null;
  retired_at: NullableTimestamp;
  retired_by: Json<Record<string, unknown>> | null;
  retired_reason: string | null;
  /** Migration 0182 (SPK-IAM-009, PA-21): shows on an arrival scan and as an attendance flag. */
  flag_at_check_in: Generated<boolean>;
  revision: Generated<number>;
  created_at: GeneratedTimestamp;
  updated_at: GeneratedTimestamp;
}

/** Migration 0181: append-only staff access reviews (§4.14 least privilege). */
export type StaffAccessReviewOutcome = 'confirmed' | 'changes_required';
export interface StaffAccessReviewsTable {
  id: string;
  organization_id: string;
  person_id: string;
  outcome: StaffAccessReviewOutcome;
  notes: string | null;
  roles_reviewed: string[];
  reviewed_by: Json<Record<string, unknown>>;
  reviewed_by_person_id: string;
  reviewed_at: Timestamp;
  next_review_due_at: Timestamp;
  created_at: GeneratedTimestamp;
}

/** Migration 0181: staff invitations (§2.1, SPK-IAM-004 applied to staff roles). */
export type StaffInvitationStatus = 'pending' | 'accepted' | 'revoked' | 'expired';
export interface StaffInvitationsTable {
  id: string;
  organization_id: string;
  recipient_email: string;
  roles: string[];
  facility_ids: Generated<string[]>;
  invited_by: Json<Record<string, unknown>>;
  invited_by_person_id: string;
  token_hash: string;
  status: Generated<StaffInvitationStatus>;
  expires_at: Timestamp;
  accepted_at: NullableTimestamp;
  accepted_by_person_id: string | null;
  staff_membership_id: string | null;
  revoked_at: NullableTimestamp;
  revoked_by: Json<Record<string, unknown>> | null;
  revocation_reason: string | null;
  expired_at: NullableTimestamp;
  revision: Generated<number>;
  created_at: GeneratedTimestamp;
  updated_at: GeneratedTimestamp;
}

/** Migration 0116 (SPK-IAM-002, SPK-IAM-004): emails that carry an invitation or claim code. */
export type CodeMailPurpose =
  | 'staff_invitation'
  | 'claim'
  | 'person_invitation'
  | 'team_invitation'
  | 'booking_roster_invitation'
  | 'privacy_request';
export type CodeMailStatus = 'queued' | 'sending' | 'sent' | 'failed' | 'unknown' | 'withdrawn';
export interface IdentityCodeMailsTable {
  id: string;
  organization_id: string;
  purpose: CodeMailPurpose;
  /** The invitation or claim, in the table its purpose names (no foreign key). */
  reference_id: string;
  recipient_email: string;
  subject: string;
  /** The text with `{{code}}` and `{{link}}` in place of the code, never the code. */
  body: string;
  link_template: string | null;
  status: Generated<CodeMailStatus>;
  /** The hash of the emailed code; null until the sender makes it. */
  token_hash: string | null;
  attempts: Generated<number>;
  not_before: Timestamp;
  lease_until: NullableTimestamp;
  expires_at: Timestamp;
  provider: string | null;
  provider_message_id: string | null;
  failure: string | null;
  sent_at: NullableTimestamp;
  requested_by: Json<Record<string, unknown>>;
  correlation_id: string | null;
  created_at: GeneratedTimestamp;
  updated_at: GeneratedTimestamp;
}

export interface IdentityTables {
  persons: PersonsTable;
  contact_points: ContactPointsTable;
  person_emergency_contact_lists: PersonEmergencyContactListsTable;
  person_emergency_contacts: PersonEmergencyContactsTable;
  accounts: AccountsTable;
  households: HouseholdsTable;
  household_memberships: HouseholdMembershipsTable;
  relationships: RelationshipsTable;
  access_grants: AccessGrantsTable;
  access_grant_suspensions: AccessGrantSuspensionsTable;
  invitations: InvitationsTable;
  invitation_subjects: InvitationSubjectsTable;
  claims: ClaimsTable;
  staff_memberships: StaffMembershipsTable;
  access_reviews: AccessReviewsTable;
  access_review_decisions: AccessReviewDecisionsTable;
  duplicate_candidates: DuplicateCandidatesTable;
  person_merges: PersonMergesTable;
  person_care_notes: PersonCareNotesTable;
  staff_access_reviews: StaffAccessReviewsTable;
  staff_invitations: StaffInvitationsTable;
  identity_code_mails: IdentityCodeMailsTable;
}
