import type { StaffRole } from '@sportspark/contracts';
import { defineActions } from '../../kernel';

/**
 * Staff roles that handle customer records at the desk or in program/league administration. The
 * general manager covers the desk, so they add people and give claim codes too.
 */
const RECORD_STAFF: readonly StaffRole[] = [
  'front_desk',
  'general_manager',
  'program_manager',
  'league_manager',
  'system_administrator',
];
const SUPPORT_STAFF: readonly StaffRole[] = [...RECORD_STAFF, 'support_operator'];
const READ_STAFF: readonly StaffRole[] = [
  'front_desk',
  'league_manager',
  'program_manager',
  'scheduler',
  'finance_operator',
  'general_manager',
  'system_administrator',
  'support_operator',
];
/** Person search (ID-02, Proposed C.2): the record readers without scheduler. */
const LOOKUP_STAFF: readonly StaffRole[] = [
  'front_desk',
  'league_manager',
  'program_manager',
  'finance_operator',
  'general_manager',
  'system_administrator',
  'support_operator',
];
/** Authority, invitation and duplicate reads for staff (ID-03, ID-04, ID-05). */
const AUTHORITY_READERS: readonly StaffRole[] = [
  'front_desk',
  'program_manager',
  'league_manager',
  'support_operator',
  'general_manager',
  'system_administrator',
];
const READ_STAFF_DIRECTORY: readonly StaffRole[] = [
  'front_desk',
  'league_manager',
  'program_manager',
  'scheduler',
  'finance_operator',
  'facilities_operator',
  'general_manager',
  'system_administrator',
  'support_operator',
];
/** Migration 0181 (§4.14): staff who read and keep operational care notes. */
export const CARE_NOTE_STAFF: readonly StaffRole[] = [
  'front_desk',
  'program_manager',
  'general_manager',
];
/**
 * Who also reads them, only for the people of an activity assigned to them (the coach's attendance
 * list, `entry.read_assigned_attendance`): the family is told so (`visibleToRoles`).
 */
export const CARE_NOTE_ASSIGNED_STAFF: readonly StaffRole[] = ['coach', 'official'];
const REVIEW_DECIDERS: readonly StaffRole[] = [
  'general_manager',
  'system_administrator',
  'support_operator',
];

/**
 * Identity actions (specification §3.1, §4.14). Customer-side authority is never a role: it is
 * `allowSelf` (the person acting on their own record) or `subjectPermission` (an explicit grant).
 */
export const IdentityActions = defineActions({
  createPerson: {
    id: 'identity.create_person',
    description: 'Create a person record for the organization',
    staffRoles: RECORD_STAFF,
    requirements: ['SPK-IAM-001', 'SPK-IAM-002'],
  },
  createChildSelfService: {
    id: 'identity.create_child_self_service',
    description: 'An adult customer creates a child record they will be guardian of',
    staffRoles: [],
    allowSelf: true,
    requirements: ['SPK-IAM-001'],
  },
  registerAccount: {
    id: 'identity.register_account',
    description:
      'A person the identity provider verified registers their own login account (no person, no access)',
    staffRoles: [],
    requirements: ['SPK-IAM-001', 'SPK-IAM-002'],
  },
  createOwnPerson: {
    id: 'identity.create_own_person',
    description: 'The holder of an account with no person creates their own adult record',
    staffRoles: [],
    requirements: ['SPK-IAM-001', 'SPK-IAM-002', 'SPK-IAM-007'],
  },
  readPerson: {
    id: 'identity.read_person',
    description: 'Read a person (self, guardians holding view, staff)',
    staffRoles: READ_STAFF,
    allowSelf: true,
    subjectPermission: 'view',
    requirements: ['SPK-IAM-002', 'SPK-IAM-003'],
  },
  updatePerson: {
    id: 'identity.update_person',
    description: 'Update a person record (self, guardians holding register, staff)',
    staffRoles: SUPPORT_STAFF,
    allowSelf: true,
    subjectPermission: 'register',
    requirements: ['SPK-IAM-001', '§4.9'],
  },
  addContactPoint: {
    id: 'identity.add_contact_point',
    description: 'Add a contact point to a person',
    staffRoles: SUPPORT_STAFF,
    allowSelf: true,
    subjectPermission: 'register',
    requirements: ['SPK-IAM-001'],
  },
  /**
   * Audit ids for the ID-06 contact-point commands. Authorization of both stays
   * identity.add_contact_point (same roles, self and `register`); these ids name what the audit
   * record did, so a removal is never filed under an add.
   */
  makePrimaryContactPoint: {
    id: 'identity.make_primary_contact_point',
    description: 'Make a contact point the primary one of its kind for a person',
    staffRoles: SUPPORT_STAFF,
    allowSelf: true,
    subjectPermission: 'register',
    requirements: ['SPK-IAM-001'],
  },
  removeContactPoint: {
    id: 'identity.remove_contact_point',
    description: 'Remove a contact point from a person',
    staffRoles: SUPPORT_STAFF,
    allowSelf: true,
    subjectPermission: 'register',
    requirements: ['SPK-IAM-001'],
  },
  manageAccount: {
    id: 'identity.manage_account',
    description: 'Provision, recover or disable login accounts',
    staffRoles: ['system_administrator', 'support_operator'],
    requirements: ['SPK-IAM-002', 'SPK-AT-025'],
  },
  createHousehold: {
    id: 'identity.create_household',
    description: 'Create a household grouping (never authority)',
    staffRoles: SUPPORT_STAFF,
    allowSelf: true,
    requirements: ['SPK-IAM-001', '§4.5'],
  },
  addHouseholdMember: {
    id: 'identity.add_household_member',
    description: 'Add a person to a household (staff, or a member holding view over the person)',
    staffRoles: SUPPORT_STAFF,
    allowSelf: true,
    subjectPermission: 'view',
    requirements: ['SPK-IAM-001', '§4.5'],
  },
  createRelationship: {
    id: 'identity.create_relationship',
    description: 'Create a relationship and grants between two people',
    staffRoles: SUPPORT_STAFF,
    requirements: ['SPK-IAM-001', 'SPK-IAM-003'],
  },
  createRelationshipSelfService: {
    id: 'identity.create_relationship_self_service',
    description: 'An adult becomes guardian of a child record they created themselves',
    staffRoles: [],
    allowSelf: true,
    requirements: ['SPK-IAM-001', 'SPK-IAM-003'],
  },
  grantAccess: {
    id: 'identity.grant_access',
    description: 'Grant one permission on an existing relationship',
    staffRoles: SUPPORT_STAFF,
    requirements: ['SPK-IAM-003'],
  },
  revokeAccess: {
    id: 'identity.revoke_access',
    description:
      'Revoke a grant (staff, the grant holder, or the creator-guardian for a delegate they invited)',
    staffRoles: [
      'program_manager',
      'league_manager',
      'general_manager',
      'system_administrator',
      'support_operator',
    ],
    allowSelf: true,
    requirements: ['SPK-IAM-006'],
  },
  createInvitation: {
    id: 'identity.create_invitation',
    description:
      'Invite someone to hold permissions over a person or household (staff, or a guardian)',
    staffRoles: SUPPORT_STAFF,
    subjectPermission: 'view',
    requirements: ['SPK-IAM-004'],
  },
  acceptInvitation: {
    id: 'identity.accept_invitation',
    description: 'Accept an invitation addressed to oneself',
    staffRoles: [],
    allowSelf: true,
    requirements: ['SPK-IAM-004'],
  },
  revokeInvitation: {
    id: 'identity.revoke_invitation',
    description: 'Revoke a pending invitation (staff or the inviter)',
    staffRoles: SUPPORT_STAFF,
    allowSelf: true,
    requirements: ['SPK-IAM-004'],
  },
  issueClaim: {
    id: 'identity.issue_claim',
    description: 'Issue a claim token for a staff-created participant',
    staffRoles: SUPPORT_STAFF,
    requirements: ['SPK-IAM-002'],
  },
  revokeClaim: {
    id: 'identity.revoke_claim',
    description: 'Revoke a pending claim token (leaked, misdelivered or issued in error)',
    staffRoles: SUPPORT_STAFF,
    requirements: ['SPK-IAM-002', 'SPK-IAM-006'],
  },
  acceptClaim: {
    id: 'identity.accept_claim',
    description: 'Claim a staff-created participant with a verified account',
    staffRoles: [],
    requirements: ['SPK-IAM-002'],
  },
  manageStaffMembership: {
    id: 'identity.manage_staff_membership',
    description: 'Create, change or end staff role assignments',
    staffRoles: ['system_administrator'],
    requirements: ['§2.1', '§4.14'],
  },
  openAccessReview: {
    id: 'identity.open_access_review',
    description: 'Open a disputed-access review about a person',
    staffRoles: [...READ_STAFF],
    allowSelf: true,
    subjectPermission: 'view',
    requirements: ['SPK-IAM-005'],
  },
  readAccessReview: {
    id: 'identity.read_access_review',
    description: 'Read a disputed-access review',
    staffRoles: REVIEW_DECIDERS,
    requirements: ['SPK-IAM-005'],
  },
  placePickupHold: {
    id: 'identity.place_pickup_hold',
    description:
      'Stop named adults from collecting a child under review for at most a day, until a manager decides',
    staffRoles: ['front_desk', 'program_manager', ...REVIEW_DECIDERS],
    capability: 'supervised_pickup',
    requirements: ['SPK-IAM-005', 'SPK-ENTRY-007'],
  },
  decideAccessReview: {
    id: 'identity.decide_access_review',
    description: 'Record restrictions, escalation or decisions on an access review',
    staffRoles: REVIEW_DECIDERS,
    requirements: ['SPK-IAM-005'],
  },
  flagDuplicate: {
    id: 'identity.flag_duplicate',
    description: 'Flag two people as duplicate candidates',
    staffRoles: SUPPORT_STAFF,
    requirements: ['SPK-IAM-007'],
  },
  mergePersons: {
    id: 'identity.merge_persons',
    description: 'Merge a duplicate candidate pair',
    staffRoles: ['system_administrator'],
    requirements: ['SPK-IAM-007'],
  },
  dismissDuplicate: {
    id: 'identity.dismiss_duplicate',
    description: 'Dismiss a duplicate candidate',
    staffRoles: ['general_manager', 'system_administrator', 'support_operator'],
    requirements: ['SPK-IAM-007'],
  },
  // ------------------------------------------------------------------------------------------
  // Stage 3 reads and commands (ID-02..ID-08). Role sets are Proposed (permission matrix C.2).
  // ------------------------------------------------------------------------------------------
  lookupPerson: {
    id: 'identity.lookup_person',
    description: 'Search people by name prefix or exact contact (names only, never dates of birth)',
    staffRoles: LOOKUP_STAFF,
    requirements: ['SPK-IAM-002', 'SPK-IAM-003', '§4.14'],
  },
  readInvitations: {
    id: 'identity.read_invitations',
    description: "List a person's invitations for staff (the token is never returned)",
    staffRoles: AUTHORITY_READERS,
    requirements: ['SPK-IAM-004', '§4.10'],
  },
  declineInvitation: {
    id: 'identity.decline_invitation',
    description: 'Decline an invitation addressed to oneself',
    staffRoles: [],
    allowSelf: true,
    requirements: ['SPK-IAM-004'],
  },
  readAuthority: {
    id: 'identity.read_authority',
    description:
      "Read a person's relationships, grants, households, pending invitations and claims (staff)",
    staffRoles: AUTHORITY_READERS,
    requirements: ['SPK-IAM-001', 'SPK-IAM-003', 'SPK-IAM-005', 'SPK-IAM-006'],
  },
  readStaffMembership: {
    id: 'identity.read_staff_membership',
    description: 'List and read staff memberships (role assignments)',
    staffRoles: ['general_manager', 'system_administrator'],
    requirements: ['§2.1', '§4.14'],
  },
  readStaffDirectory: {
    id: 'identity.read_staff_directory',
    description:
      'Read the staff directory: names, roles and facility scopes in effect (no contacts)',
    staffRoles: READ_STAFF_DIRECTORY,
    requirements: ['§2.1', '§4.14', 'SPK-UX-005'],
  },
  readWorkforceDirectory: {
    id: 'identity.read_workforce_directory',
    description: 'Include coaches and officials in the staff directory (staffing screens)',
    staffRoles: [
      'scheduler',
      'league_manager',
      'program_manager',
      'general_manager',
      'system_administrator',
    ],
    requirements: ['§2.1', '§4.14'],
  },
  readDuplicates: {
    id: 'identity.read_duplicates',
    description: 'List and read duplicate candidates with both names and detection signals',
    staffRoles: AUTHORITY_READERS,
    requirements: ['SPK-IAM-007'],
  },
  // -------------------------------------------------------------------------------------------
  // Migration 0181: operational care notes, staff access reviews, staff invitations.
  // -------------------------------------------------------------------------------------------
  /**
   * Care notes are protected (§4.14): the staff who act on them at arrival and in programs read
   * them, named here explicitly; league, finance, scheduling, support and administrator roles do
   * not. The person reads their own, and a holder of `view` over them reads theirs. Every read is
   * audited. Coaches see them only through an assignment-scoped read, which is not built yet.
   */
  readCareNotes: {
    id: 'identity.read_care_notes',
    description:
      'Read operational care notes of a person (protected, audited; front desk, program and general managers)',
    staffRoles: CARE_NOTE_STAFF,
    allowSelf: true,
    subjectPermission: 'view',
    requirements: ['§1.7', '§4.14', 'SPK-DISC-005', 'SPK-ENTRY-004'],
  },
  manageCareNotes: {
    id: 'identity.manage_care_notes',
    description:
      'Record or retire an operational care note (staff readers, the adult themselves, or a guardian holding complete_forms)',
    staffRoles: CARE_NOTE_STAFF,
    allowSelf: true,
    subjectPermission: 'complete_forms',
    requirements: ['§1.7', '§4.14', 'SPK-DISC-005', 'SPK-IAM-003'],
  },
  /**
   * Emergency contacts (migration 0146, §4.14): the family's own list of who to phone. The desk and
   * managers read and correct it; a guardian who may register the child keeps it. An assigned coach
   * reads it only through entry's activity-day read (`entry.read_participant_contacts`).
   */
  readEmergencyContacts: {
    id: 'identity.read_emergency_contacts',
    description: "Read a child's emergency contacts (protected; every staff read is audited)",
    staffRoles: CARE_NOTE_STAFF,
    subjectPermission: 'register',
    requirements: ['SPK-IAM-001', '§4.14'],
  },
  manageEmergencyContacts: {
    id: 'identity.manage_emergency_contacts',
    description:
      "Replace a child's emergency contacts (desk staff, or a guardian holding register)",
    staffRoles: CARE_NOTE_STAFF,
    subjectPermission: 'register',
    requirements: ['SPK-IAM-001', 'SPK-IAM-003', '§4.14'],
  },
  recordStaffAccessReview: {
    id: 'identity.record_staff_access_review',
    description: "Record a review of another staff member's roles and the next review date",
    staffRoles: ['system_administrator'],
    requirements: ['§2.1', '§4.14'],
  },
  readStaffAccessReviews: {
    id: 'identity.read_staff_access_reviews',
    description: 'Read staff access reviews and the review summary',
    staffRoles: ['general_manager', 'system_administrator'],
    requirements: ['§2.1', '§4.14'],
  },
  manageStaffInvitation: {
    id: 'identity.manage_staff_invitation',
    description: 'Invite an email address to take staff roles, or revoke the invitation',
    staffRoles: ['system_administrator'],
    requirements: ['§2.1', '§4.14', 'SPK-IAM-004'],
  },
  readStaffInvitations: {
    id: 'identity.read_staff_invitations',
    description: 'List staff invitations',
    staffRoles: ['general_manager', 'system_administrator'],
    requirements: ['§2.1', 'SPK-IAM-004'],
  },
  acceptStaffInvitation: {
    id: 'identity.accept_staff_invitation',
    description: 'Accept a staff invitation sent to a verified email of the caller',
    staffRoles: [],
    allowSelf: true,
    requirements: ['§2.1', 'SPK-IAM-004'],
  },
  /** §4.14, SPK-IAM-001: an account accepts the documents in force, for itself only. */
  acceptAgreements: {
    id: 'identity.accept_agreements',
    description: "Accept the privacy notice and terms, or make a parent's statement about a child",
    staffRoles: [],
    allowSelf: true,
    requirements: ['SPK-IAM-001', '§4.14'],
  },
  askPrivacyRequest: {
    id: 'identity.ask_privacy_request',
    description: "Ask for one's own data, or one's child's, to be deleted or copied",
    staffRoles: [],
    allowSelf: true,
    requirements: ['§4.14'],
  },
  recordPrivacyRequest: {
    id: 'identity.record_privacy_request',
    description: 'Record a request to delete or copy data that somebody made to staff',
    staffRoles: ['front_desk', 'support_operator', 'general_manager', 'system_administrator'],
    requirements: ['§4.14'],
  },
  handlePrivacyRequest: {
    id: 'identity.handle_privacy_request',
    description: 'Read, take on, answer or decline a request to delete or copy data',
    staffRoles: ['general_manager', 'system_administrator'],
    requirements: ['§4.14'],
  },
  erasePerson: {
    id: 'identity.erase_person',
    description: 'Carry out a reviewed deletion of a person and the records only they look after',
    staffRoles: ['system_administrator'],
    requirements: ['§4.7', '§4.14'],
  },
  /** System-only (ID-07): the background sweep records an invitation's expiry. */
  expireInvitation: {
    id: 'identity.expire_invitation',
    description: 'Record that a pending invitation passed its expiry (background sweep)',
    staffRoles: [],
    requirements: ['SPK-IAM-004', '§4.12'],
  },
  /** System-only (ID-07): the background sweep records a claim's expiry. */
  expireClaim: {
    id: 'identity.expire_claim',
    description: 'Record that a pending claim passed its expiry (background sweep)',
    staffRoles: [],
    requirements: ['SPK-IAM-002', '§4.12'],
  },
  /** System-only (ID-08): a time-bounded restriction's window ended. */
  endRestrictionWindow: {
    id: 'identity.end_restriction_window',
    description: 'Record the end of a time-bounded access restriction when its window passes',
    staffRoles: [],
    requirements: ['SPK-IAM-005', '§4.6'],
  },
});
