import { z } from '../zod';
import { Revision, withCommandMeta } from '../commands';
import { ErrorResponseSchema, openApiRegistry } from '../openapi';
import { PageRequestSchema, pageSchema } from '../pagination';
import { PrincipalKind, StaffRole, StaffScopeSchema } from '../principal';
import { Instant } from '../time';

/**
 * Identity module API contract (specification §3.1 SPK-IAM-001..007, §4.8).
 * Organization context always comes from the authenticated principal; no request carries it.
 */

// ---------------------------------------------------------------------------------------------
// Vocabulary
// ---------------------------------------------------------------------------------------------
export const GrantPermissionSchema = z
  .enum(['view', 'register', 'pay', 'receive_messages', 'complete_forms', 'collect'])
  .openapi('GrantPermission');
export type GrantPermissionValue = z.infer<typeof GrantPermissionSchema>;

export const PersonKindSchema = z.enum(['adult', 'child']).openapi('PersonKind');
export const PersonStatusSchema = z.enum(['active', 'inactive', 'merged']).openapi('PersonStatus');
export const RelationshipKindSchema = z
  .enum(['guardian', 'delegate', 'caregiver', 'self_managed'])
  .openapi('RelationshipKind');
export const InvitationRelationshipKindSchema = z.enum(['guardian', 'delegate', 'caregiver']);
export const RelationshipStatusSchema = z.enum(['active', 'suspended', 'ended']);
export const AuthoritySourceSchema = z.enum([
  'staff',
  'self_service',
  'invitation',
  'claim',
  'review',
  'import',
]);
export const ContactPointKindSchema = z.enum(['email', 'phone']).openapi('ContactPointKind');
/** ID-03 (DEC-093, Proposed): `declined` is terminal, like accepted, revoked and expired. */
export const InvitationStatusSchema = z
  .enum(['pending', 'accepted', 'declined', 'revoked', 'expired'])
  .openapi('InvitationStatus');
/** Claims keep the original lifecycle: a claim is accepted, revoked or expires, never declined. */
export const ClaimStatusSchema = z
  .enum(['pending', 'accepted', 'revoked', 'expired'])
  .openapi('ClaimStatus');
export const ClaimKindSchema = z.enum(['self', 'guardian']).openapi('ClaimKind');
export const AccessReviewStatusSchema = z
  .enum(['open', 'escalated', 'decided', 'closed'])
  .openapi('AccessReviewStatus');
export const AccessReviewOwnerRoleSchema = z.enum([
  'general_manager',
  'system_administrator',
  'support_operator',
]);
export const AccessReviewDecisionKindSchema = z.enum([
  'restrict',
  'lift',
  'escalate',
  'decide',
  'close',
  'note',
  'reassign',
]);
export const DuplicateCandidateStatusSchema = z.enum(['open', 'merged', 'dismissed']);
export const StaffMembershipStatusSchema = z.enum(['active', 'ended']);
export const AccountStatusSchema = z.enum(['active', 'disabled']);

export const DateOnly = z.iso.date();
const PersonName = z.string().trim().min(1).max(200);
const Reason = z.string().trim().min(1).max(2000);
const ContactValue = z.string().trim().min(3).max(320);
const Token = z.string().min(16).max(512);

const ContactPointInput = z.object({
  kind: ContactPointKindSchema,
  value: ContactValue,
  isPrimary: z.boolean().default(false),
  /** Staff may record a contact point as verified (identity checked in person); customers may not. */
  verified: z.boolean().default(false),
});

// ---------------------------------------------------------------------------------------------
// Persons and contact points
// ---------------------------------------------------------------------------------------------
/**
 * SPK-IAM-008 (proposed amendment PA-21; capability `person_colours`, DEC-125): the handoff's five
 * person colours, by name. A person keeps one colour everywhere they are shown; the family may
 * choose it. The value is a name, never a colour: each app's theme maps it in both themes, and the
 * person's name is always beside it.
 */
export const PERSON_COLOURS = ['pink', 'blue', 'orange', 'teal', 'purple'] as const;
export const PersonColourSchema = z.enum(PERSON_COLOURS).openapi('PersonColour');
export type PersonColour = z.infer<typeof PersonColourSchema>;

export const PersonSchema = z
  .object({
    id: z.uuid(),
    kind: PersonKindSchema,
    givenName: z.string(),
    familyName: z.string(),
    dateOfBirth: DateOnly.nullable(),
    /** The colour the family chose (SPK-IAM-008, Proposed); null when none was chosen. */
    colour: PersonColourSchema.nullable(),
    status: PersonStatusSchema,
    mergedIntoPersonId: z.uuid().nullable(),
    revision: Revision,
    createdAt: Instant,
    updatedAt: Instant,
  })
  .openapi('Person');
export type Person = z.infer<typeof PersonSchema>;

export const ContactPointSchema = z
  .object({
    id: z.uuid(),
    personId: z.uuid(),
    kind: ContactPointKindSchema,
    value: z.string(),
    isPrimary: z.boolean(),
    verifiedAt: Instant.nullable(),
    createdAt: Instant,
  })
  .openapi('ContactPoint');
export type ContactPoint = z.infer<typeof ContactPointSchema>;

export const CreatePersonBody = z
  .object({
    kind: PersonKindSchema,
    givenName: PersonName,
    familyName: PersonName,
    dateOfBirth: DateOnly.optional(),
    contactPoints: z.array(ContactPointInput).max(10).default([]),
    /** SPK-IAM-008 (Proposed): refused while the organization has not turned person colours on. */
    colour: PersonColourSchema.optional(),
    /** Kept with the audit record, e.g. how staff confirmed a contact point marked `verified`. */
    reason: Reason.optional(),
  })
  .openapi('CreatePersonRequest');
export type CreatePersonInput = z.infer<typeof CreatePersonBody>;

export const UpdatePersonBody = withCommandMeta({
  givenName: PersonName.optional(),
  familyName: PersonName.optional(),
  dateOfBirth: DateOnly.nullable().optional(),
  status: z.enum(['active', 'inactive']).optional(),
  /**
   * SPK-IAM-008 (Proposed): choose a colour, or null to go back to the derived one. A change is
   * refused while the organization has not turned person colours on.
   */
  colour: PersonColourSchema.nullable().optional(),
})
  .extend({ expectedRevision: Revision })
  .openapi('UpdatePersonRequest');
export type UpdatePersonInput = z.infer<typeof UpdatePersonBody>;

export const AddContactPointBody = ContactPointInput.extend({
  /** Kept with the audit record, e.g. how staff confirmed a contact point marked `verified`. */
  reason: Reason.optional(),
}).openapi('AddContactPointRequest');
export type AddContactPointInput = z.infer<typeof AddContactPointBody>;

export const PersonDetailSchema = PersonSchema.extend({
  contactPoints: z.array(ContactPointSchema),
}).openapi('PersonDetail');
export type PersonDetail = z.infer<typeof PersonDetailSchema>;

/**
 * SPK-IAM-003, §4.10 (R3-TRACE-A-05): what `PATCH /people/{id}` answers a caller who may change the
 * person (self, `register`, staff) but may not read the record (`identity.read_person`: `view`):
 * the id and the new revision only, so `register` never silently yields `view`. Callers who may
 * read the person get the full `PersonDetail`; `detailWithheld` tells the two apart.
 */
export const PersonChangeAcknowledgementSchema = z
  .object({
    id: z.uuid(),
    revision: Revision,
    detailWithheld: z.literal(true),
  })
  .openapi('PersonChangeAcknowledgement');
export type PersonChangeAcknowledgement = z.infer<typeof PersonChangeAcknowledgementSchema>;
export const UpdatePersonResponseSchema = z
  .union([PersonDetailSchema, PersonChangeAcknowledgementSchema])
  .openapi('UpdatePersonResponse');
export type UpdatePersonResponse = z.infer<typeof UpdatePersonResponseSchema>;

// ---------------------------------------------------------------------------------------------
// Accounts
// ---------------------------------------------------------------------------------------------
export const AccountSchema = z
  .object({
    id: z.uuid(),
    issuer: z.string(),
    subject: z.string(),
    personId: z.uuid().nullable(),
    status: AccountStatusSchema,
    lastLoginAt: Instant.nullable(),
    revision: Revision,
    createdAt: Instant,
  })
  .openapi('Account');
export type Account = z.infer<typeof AccountSchema>;

export const CreateAccountBody = withCommandMeta({
  issuer: z.string().trim().min(1).max(500),
  subject: z.string().trim().min(1).max(500),
  personId: z.uuid().optional(),
}).openapi('CreateAccountRequest');
export type CreateAccountInput = z.infer<typeof CreateAccountBody>;

/**
 * SPK-IAM-002, SPK-UX-001 "Fresh installation": the first request of a person the identity
 * provider has verified and who has no login account yet. The bearer token is the proof; the body
 * only names the organization (by slug, as anonymous discovery does), because no principal exists
 * to take it from (§4.8). Nothing else is accepted: an unknown field is refused, not ignored.
 */
export const RegisterAccountBody = z
  .object({ organizationSlug: z.string().trim().min(1).max(200) })
  .strict()
  .openapi('RegisterAccountRequest');
export type RegisterAccountInput = z.infer<typeof RegisterAccountBody>;

/**
 * SPK-IAM-001: the adult record of the person who signed in, created by that person. The date of
 * birth is required because an adult record is the only kind a person may create for themselves
 * (a child never holds the account's authority). Contact points are not accepted here: they come
 * from the identity provider's verified claims. `expectedRevision` is the login account's (§4.9).
 * A field that names an account, an organization, a kind, a role or a contact is refused rather
 * than ignored, so no caller believes it took effect.
 */
export const CreateOwnPersonBody = withCommandMeta({
  givenName: PersonName,
  familyName: PersonName,
  dateOfBirth: DateOnly,
})
  .strict()
  .openapi('CreateOwnPersonRequest');
export type CreateOwnPersonInput = z.infer<typeof CreateOwnPersonBody>;

export const RelinkAccountBody = withCommandMeta({
  issuer: z.string().trim().min(1).max(500),
  subject: z.string().trim().min(1).max(500),
})
  .extend({ reason: Reason })
  .openapi('RelinkAccountRequest');
export type RelinkAccountInput = z.infer<typeof RelinkAccountBody>;

// ---------------------------------------------------------------------------------------------
// Me
// ---------------------------------------------------------------------------------------------
export const StaffMembershipSchema = z
  .object({
    id: z.uuid(),
    personId: z.uuid(),
    roles: z.array(StaffRole),
    facilityIds: z.array(z.uuid()),
    status: StaffMembershipStatusSchema,
    effectiveFrom: Instant,
    effectiveTo: Instant.nullable(),
    revision: Revision,
    createdAt: Instant,
  })
  .openapi('StaffMembership');
export type StaffMembership = z.infer<typeof StaffMembershipSchema>;

export const MeResponse = z
  .object({
    principal: z.object({
      kind: PrincipalKind,
      organizationId: z.uuid().nullable(),
      accountId: z.uuid().nullable(),
      personId: z.uuid().nullable(),
      staffRoles: z.array(StaffRole),
      facilityIds: z.array(z.uuid()),
      /**
       * True when this person holds staff roles that this sign-in does not carry because it lacks
       * the second step they need (§4.14, DEC-091); absent otherwise.
       */
      secondStepRequired: z.boolean().optional(),
    }),
    person: PersonSchema.nullable(),
    staffMemberships: z.array(StaffMembershipSchema),
    /** Current effective permissions this person holds over other people (never inferred). */
    authorities: z.array(
      z.object({ subjectPersonId: z.uuid(), permissions: z.array(GrantPermissionSchema) }),
    ),
  })
  .openapi('Me');
export type Me = z.infer<typeof MeResponse>;

// ---------------------------------------------------------------------------------------------
// Households
// ---------------------------------------------------------------------------------------------
export const HouseholdMemberSchema = z.object({
  personId: z.uuid(),
  label: z.string().nullable(),
});
export const HouseholdSchema = z
  .object({
    id: z.uuid(),
    name: z.string(),
    members: z.array(HouseholdMemberSchema),
    revision: Revision,
    createdAt: Instant,
  })
  .openapi('Household');
export type Household = z.infer<typeof HouseholdSchema>;

export const CreateHouseholdBody = z
  .object({ name: z.string().trim().min(1).max(200) })
  .openapi('CreateHouseholdRequest');
export const AddHouseholdMemberBody = z
  .object({ personId: z.uuid(), label: z.string().trim().min(1).max(100).optional() })
  .openapi('AddHouseholdMemberRequest');

// ---------------------------------------------------------------------------------------------
// Relationships and access grants
// ---------------------------------------------------------------------------------------------
export const RelationshipSchema = z
  .object({
    id: z.uuid(),
    actorPersonId: z.uuid(),
    subjectPersonId: z.uuid(),
    kind: RelationshipKindSchema,
    status: RelationshipStatusSchema,
    source: AuthoritySourceSchema,
    effectiveFrom: Instant,
    effectiveTo: Instant.nullable(),
    revision: Revision,
    createdAt: Instant,
  })
  .openapi('Relationship');
export type Relationship = z.infer<typeof RelationshipSchema>;

export const AccessGrantSchema = z
  .object({
    id: z.uuid(),
    relationshipId: z.uuid(),
    actorPersonId: z.uuid(),
    subjectPersonId: z.uuid(),
    permission: GrantPermissionSchema,
    source: AuthoritySourceSchema,
    effectiveFrom: Instant,
    effectiveTo: Instant.nullable(),
    revokedAt: Instant.nullable(),
    revocationReason: z.string().nullable(),
    suspendedAt: Instant.nullable(),
    suspendedByReviewId: z.uuid().nullable(),
    /** Whether the grant confers authority right now (unrevoked, unsuspended, within dates). */
    effective: z.boolean(),
    revision: Revision,
    createdAt: Instant,
  })
  .openapi('AccessGrant');
export type AccessGrant = z.infer<typeof AccessGrantSchema>;

export const CreateRelationshipBody = withCommandMeta({
  actorPersonId: z.uuid(),
  subjectPersonId: z.uuid(),
  kind: RelationshipKindSchema,
  /** Permissions to grant together with the relationship; none are implied. */
  permissions: z.array(GrantPermissionSchema).max(6).default([]),
  effectiveFrom: Instant.optional(),
  effectiveTo: Instant.optional(),
}).openapi('CreateRelationshipRequest');
export type CreateRelationshipInput = z.infer<typeof CreateRelationshipBody>;

export const RelationshipCreatedResponse = z
  .object({ relationship: RelationshipSchema, grants: z.array(AccessGrantSchema) })
  .openapi('RelationshipCreated');

export const CreateAccessGrantBody = withCommandMeta({
  relationshipId: z.uuid(),
  permission: GrantPermissionSchema,
  effectiveFrom: Instant.optional(),
  effectiveTo: Instant.optional(),
}).openapi('CreateAccessGrantRequest');
export type CreateAccessGrantInput = z.infer<typeof CreateAccessGrantBody>;

export const RevokeAccessGrantBody = withCommandMeta({})
  .extend({ reason: Reason })
  .openapi('RevokeAccessGrantRequest');
export type RevokeAccessGrantInput = z.infer<typeof RevokeAccessGrantBody>;

// ---------------------------------------------------------------------------------------------
// Emailed codes
// ---------------------------------------------------------------------------------------------
/**
 * What became of the email that carries a code (§4.11): `not_sent` (none was queued: hand the code
 * over), `queued`, `sent` (the email service took it, which is not proof it arrived), `failed`, or
 * `unknown` (no trustworthy answer; it is never sent again on its own).
 */
export const EmailDeliverySchema = z
  .enum(['not_sent', 'queued', 'sent', 'failed', 'unknown'])
  .openapi('EmailDelivery');
export type EmailDeliveryValue = z.infer<typeof EmailDeliverySchema>;

export const SendCodeEmailBody = withCommandMeta({}).openapi('SendCodeEmailRequest');
export type SendCodeEmailInput = z.infer<typeof SendCodeEmailBody>;
export const CodeEmailSchema = z
  .object({
    emailDelivery: EmailDeliverySchema,
    /** The address the email goes to, masked; null when none was queued. */
    emailedTo: z.string().nullable(),
  })
  .openapi('CodeEmail');
export type CodeEmail = z.infer<typeof CodeEmailSchema>;

// ---------------------------------------------------------------------------------------------
// Invitations
// ---------------------------------------------------------------------------------------------
export const InvitationScopeSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('person'), personId: z.uuid() }),
  z.object({ type: z.literal('household'), householdId: z.uuid() }),
]);

export const InvitationSchema = z
  .object({
    id: z.uuid(),
    invitedByPersonId: z.uuid().nullable(),
    recipientPersonId: z.uuid().nullable(),
    recipientContact: z.object({ kind: ContactPointKindSchema, value: z.string() }).nullable(),
    scope: InvitationScopeSchema,
    relationshipKind: InvitationRelationshipKindSchema,
    requestedPermissions: z.array(GrantPermissionSchema),
    grantedPermissions: z.array(GrantPermissionSchema),
    status: InvitationStatusSchema,
    expiresAt: Instant,
    acceptedAt: Instant.nullable(),
    acceptedByPersonId: z.uuid().nullable(),
    revokedAt: Instant.nullable(),
    /** ID-03: when the recipient declined (status `declined`). */
    declinedAt: Instant.nullable(),
    revision: Revision,
    createdAt: Instant,
  })
  .openapi('Invitation');
export type Invitation = z.infer<typeof InvitationSchema>;

export const CreateInvitationBody = withCommandMeta({
  recipientPersonId: z.uuid().optional(),
  recipientContact: z.object({ kind: ContactPointKindSchema, value: ContactValue }).optional(),
  scope: InvitationScopeSchema,
  relationshipKind: InvitationRelationshipKindSchema,
  requestedPermissions: z.array(GrantPermissionSchema).min(1).max(6),
  expiresInHours: z
    .number()
    .int()
    .min(1)
    .max(24 * 30)
    .default(72),
})
  .refine((v) => v.recipientPersonId !== undefined || v.recipientContact !== undefined, {
    message: 'recipientPersonId or recipientContact is required',
    path: ['recipientPersonId'],
  })
  .openapi('CreateInvitationRequest');
export type CreateInvitationInput = z.infer<typeof CreateInvitationBody>;

/** The one-time token is returned only on creation so the inviter (or messaging) can deliver it. */
export const InvitationIssuedResponse = InvitationSchema.extend({
  token: z.string(),
  ...CodeEmailSchema.shape,
}).openapi('InvitationIssued');

/**
 * `token` is the link's secret. Optional for the signed-in recipient answering from their own
 * invitation list (`GET /v1/me/invitations`: the invitation names them, or one of their verified
 * contact points), as for a team invitation; anyone else without it gets NOT_FOUND (§4.10).
 */
export const AcceptInvitationBody = z
  .object({ token: Token.optional() })
  .openapi('AcceptInvitationRequest');
export const InvitationAcceptedResponse = z
  .object({
    invitation: InvitationSchema,
    relationships: z.array(RelationshipSchema),
    grants: z.array(AccessGrantSchema),
    /** Requested permissions the inviter no longer held at acceptance; never granted. */
    droppedPermissions: z.array(GrantPermissionSchema),
  })
  .openapi('InvitationAccepted');

export const RevokeInvitationBody = withCommandMeta({})
  .extend({ reason: Reason })
  .openapi('RevokeInvitationRequest');

// ---------------------------------------------------------------------------------------------
// Claims
// ---------------------------------------------------------------------------------------------
export const ClaimSchema = z
  .object({
    id: z.uuid(),
    subjectPersonId: z.uuid(),
    kind: ClaimKindSchema,
    requestedPermissions: z.array(GrantPermissionSchema),
    status: ClaimStatusSchema,
    expiresAt: Instant,
    acceptedAt: Instant.nullable(),
    acceptedByPersonId: z.uuid().nullable(),
    revokedAt: Instant.nullable(),
    /** The verified contact point a guardian claim is bound to (SPK-IAM-002); null for self claims. */
    recipientContact: z.object({ kind: ContactPointKindSchema, value: z.string() }).nullable(),
    revision: Revision,
    createdAt: Instant,
  })
  .openapi('Claim');
export type Claim = z.infer<typeof ClaimSchema>;

export const IssueClaimBody = withCommandMeta({
  kind: ClaimKindSchema,
  requestedPermissions: z.array(GrantPermissionSchema).max(6).default([]),
  recipientContact: z.object({ kind: ContactPointKindSchema, value: ContactValue }).optional(),
  /**
   * Whether the code is also emailed. Left out, a claim addressed to an email address is emailed
   * there. A self claim is emailed only when asked, and only to the person's own confirmed address
   * (whoever holds its code can use it).
   */
  emailCode: z.boolean().optional(),
  expiresInHours: z
    .number()
    .int()
    .min(1)
    .max(24 * 30)
    .default(24 * 7),
})
  .refine((v) => (v.kind === 'self') === (v.requestedPermissions.length === 0), {
    message: 'self claims carry no permissions; guardian claims require at least one',
    path: ['requestedPermissions'],
  })
  // SPK-IAM-002 "claimable by the correct verified customer": a guardian claim is bound to the
  // contact point its recipient must have verified, like an invitation (SPK-IAM-004).
  .refine((v) => v.kind !== 'guardian' || v.recipientContact !== undefined, {
    message: 'a guardian claim names the contact point its recipient has verified',
    path: ['recipientContact'],
  })
  // A self claim is accepted by an account with no person yet, which holds no verified contact
  // point; until provider-verified contact claims reach the service (identity provider, DEC-018),
  // a recipient on a self claim could not be enforced, so it is refused rather than ignored.
  .refine((v) => v.kind !== 'self' || v.recipientContact === undefined, {
    message:
      'a self claim cannot be bound to a contact point until verified provider contact claims are available; hand the token over in person',
    path: ['recipientContact'],
  })
  .openapi('IssueClaimRequest');
export type IssueClaimInput = z.infer<typeof IssueClaimBody>;

export const ClaimIssuedResponse = ClaimSchema.extend({
  token: z.string(),
  ...CodeEmailSchema.shape,
}).openapi('ClaimIssued');
/** The claim token travels in the body, never in the URL path (§4.14). */
export const AcceptClaimBody = z.object({ token: Token }).openapi('AcceptClaimRequest');
export const RevokeClaimBody = withCommandMeta({})
  .extend({ reason: Reason })
  .openapi('RevokeClaimRequest');
export const ClaimAcceptedResponse = z
  .object({
    claim: ClaimSchema,
    accountId: z.uuid(),
    /** The person the account now acts as (self claim) or the claimant (guardian claim). */
    personId: z.uuid(),
    relationship: RelationshipSchema.nullable(),
    grants: z.array(AccessGrantSchema),
  })
  .openapi('ClaimAccepted');

// ---------------------------------------------------------------------------------------------
// Staff memberships
// ---------------------------------------------------------------------------------------------
export const CreateStaffMembershipBody = withCommandMeta({
  personId: z.uuid(),
  roles: z.array(StaffRole).min(1).max(11),
  facilityIds: z.array(z.uuid()).max(50).default([]),
  effectiveFrom: Instant.optional(),
  effectiveTo: Instant.optional(),
}).openapi('CreateStaffMembershipRequest');
export type CreateStaffMembershipInput = z.infer<typeof CreateStaffMembershipBody>;

export const UpdateStaffMembershipBody = withCommandMeta({
  roles: z.array(StaffRole).min(1).max(11).optional(),
  facilityIds: z.array(z.uuid()).max(50).optional(),
  effectiveTo: Instant.nullable().optional(),
})
  .extend({ expectedRevision: Revision })
  .openapi('UpdateStaffMembershipRequest');
export type UpdateStaffMembershipInput = z.infer<typeof UpdateStaffMembershipBody>;

export const EndStaffMembershipBody = withCommandMeta({})
  .extend({ reason: Reason })
  .openapi('EndStaffMembershipRequest');

// ---------------------------------------------------------------------------------------------
// Access reviews
// ---------------------------------------------------------------------------------------------
export const AccessReviewPartySchema = z.object({
  personId: z.uuid().optional(),
  description: z.string().trim().min(1).max(500),
});
export const AccessReviewEvidenceSchema = z.object({
  type: z.string().trim().min(1).max(100),
  reference: z.string().trim().min(1).max(1000),
  note: z.string().trim().max(2000).optional(),
});
export const AccessReviewDecisionSchema = z
  .object({
    id: z.uuid(),
    sequence: z.number().int(),
    kind: AccessReviewDecisionKindSchema,
    note: z.string().nullable(),
    affectedGrantIds: z.array(z.uuid()),
    effectiveFrom: Instant.nullable(),
    effectiveTo: Instant.nullable(),
    /** ID-08: recorded by the system (the end of a restriction window), not by a staff member. */
    bySystem: z.boolean(),
    occurredAt: Instant,
  })
  .openapi('AccessReviewDecision');

export const AccessReviewSchema = z
  .object({
    id: z.uuid(),
    subjectPersonId: z.uuid(),
    reason: z.string(),
    parties: z.array(AccessReviewPartySchema),
    evidence: z.array(AccessReviewEvidenceSchema),
    ownerRole: AccessReviewOwnerRoleSchema,
    ownerPersonId: z.uuid().nullable(),
    status: AccessReviewStatusSchema,
    effectiveFrom: Instant,
    effectiveTo: Instant.nullable(),
    escalatedAt: Instant.nullable(),
    decidedAt: Instant.nullable(),
    closedAt: Instant.nullable(),
    outcome: z.record(z.string(), z.unknown()).nullable(),
    decisions: z.array(AccessReviewDecisionSchema),
    /**
     * ID-05: the decision kinds the review's state allows now (AccessReviewMachine); empty for a
     * reader who may not decide.
     */
    allowedDecisions: z.array(AccessReviewDecisionKindSchema),
    revision: Revision,
    createdAt: Instant,
  })
  .openapi('AccessReview');
export type AccessReview = z.infer<typeof AccessReviewSchema>;

export const OpenAccessReviewBody = withCommandMeta({
  subjectPersonId: z.uuid(),
  parties: z.array(AccessReviewPartySchema).max(20).default([]),
  evidence: z.array(AccessReviewEvidenceSchema).max(50).default([]),
  ownerRole: AccessReviewOwnerRoleSchema.default('support_operator'),
  effectiveTo: Instant.optional(),
})
  .extend({ reason: Reason })
  .openapi('OpenAccessReviewRequest');
export type OpenAccessReviewInput = z.infer<typeof OpenAccessReviewBody>;

export const AccessReviewDecisionBody = withCommandMeta({
  kind: AccessReviewDecisionKindSchema,
  note: z.string().trim().max(4000).optional(),
  /** restrict/lift: explicit grant ids, or every grant held by actorPersonId over the subject. */
  grantIds: z.array(z.uuid()).max(100).optional(),
  actorPersonId: z.uuid().optional(),
  effectiveTo: Instant.optional(),
  outcome: z.record(z.string(), z.unknown()).optional(),
  ownerRole: AccessReviewOwnerRoleSchema.optional(),
  ownerPersonId: z.uuid().optional(),
}).openapi('AccessReviewDecisionRequest');
export type AccessReviewDecisionInput = z.infer<typeof AccessReviewDecisionBody>;

/** SPK-IAM-005: the longest a desk's pickup hold lasts without a manager's decision. */
export const PICKUP_HOLD_MAX_HOURS = 24;

/**
 * SPK-IAM-005, SPK-ENTRY-007: the front desk stops named adults from collecting the reviewed child
 * until a manager decides. Only their `collect` permission is suspended, for at most
 * `PICKUP_HOLD_MAX_HOURS`; a review never suspends anybody by itself.
 */
export const PlacePickupHoldBody = withCommandMeta({
  personIds: z.array(z.uuid()).min(1).max(10),
  /** When the hold ends by itself; `PICKUP_HOLD_MAX_HOURS` from now when left out, and at most. */
  effectiveTo: Instant.optional(),
})
  .extend({ reason: Reason })
  .openapi('PlacePickupHoldRequest');
export type PlacePickupHoldInput = z.infer<typeof PlacePickupHoldBody>;

export const PickupHoldSchema = z
  .object({
    reviewId: z.uuid(),
    subjectPersonId: z.uuid(),
    /** The adults who may not collect the child while the hold lasts. */
    heldPersonIds: z.array(z.uuid()),
    heldUntil: Instant,
  })
  .openapi('PickupHold');
export type PickupHold = z.infer<typeof PickupHoldSchema>;

// ---------------------------------------------------------------------------------------------
// Emergency contacts (SPK-IAM-001, §4.14)
// ---------------------------------------------------------------------------------------------
/** At most this many emergency contacts per child (the database allows positions 1 and 2). */
export const EMERGENCY_CONTACT_LIMIT = 2;

/** A phone number as a person writes it: digits, spaces and + ( ) - . only, 7 to 20 digits. */
const ContactPhone = z
  .string()
  .trim()
  .max(32)
  .regex(/^\+?[0-9 ().-]+$/, 'Enter a phone number')
  .refine((v) => {
    const digits = v.replace(/\D/g, '').length;
    return digits >= 7 && digits <= 20;
  }, 'Enter a phone number');

export const EmergencyContactSchema = z
  .object({
    position: z.number().int().min(1).max(EMERGENCY_CONTACT_LIMIT),
    name: z.string(),
    phone: z.string(),
    relationship: z.string(),
  })
  .openapi('EmergencyContact');
export type EmergencyContact = z.infer<typeof EmergencyContactSchema>;

/**
 * Who to phone when a child is hurt or nobody comes for them: up to two people, first one first.
 * They need no account and gain no permission: an emergency contact may not collect the child.
 */
export const EmergencyContactsSchema = z
  .object({
    personId: z.uuid(),
    contacts: z.array(EmergencyContactSchema),
    /** 0 while nothing was ever saved; sent back as `expectedRevision`. */
    revision: z.number().int().nonnegative(),
    updatedAt: Instant.nullable(),
  })
  .openapi('EmergencyContacts');
export type EmergencyContacts = z.infer<typeof EmergencyContactsSchema>;

/** Replaces the whole list; an empty list removes everybody. */
export const PutEmergencyContactsBody = z
  .object({
    expectedRevision: z.number().int().nonnegative(),
    contacts: z
      .array(
        z.object({
          name: z.string().trim().min(1).max(120),
          phone: ContactPhone,
          relationship: z.string().trim().min(1).max(60),
        }),
      )
      .max(EMERGENCY_CONTACT_LIMIT),
    reason: Reason.optional(),
  })
  .openapi('PutEmergencyContactsRequest');
export type PutEmergencyContactsInput = z.infer<typeof PutEmergencyContactsBody>;

// ---------------------------------------------------------------------------------------------
// Duplicates and merges
// ---------------------------------------------------------------------------------------------
export const DuplicateCandidateSchema = z
  .object({
    id: z.uuid(),
    personAId: z.uuid(),
    personBId: z.uuid(),
    reasons: z.array(z.string()),
    score: z.number().int(),
    status: DuplicateCandidateStatusSchema,
    decision: z.record(z.string(), z.unknown()).nullable(),
    decidedAt: Instant.nullable(),
    revision: Revision,
    createdAt: Instant,
  })
  .openapi('DuplicateCandidate');
export type DuplicateCandidate = z.infer<typeof DuplicateCandidateSchema>;

export const FlagDuplicateBody = withCommandMeta({
  personAId: z.uuid(),
  personBId: z.uuid(),
  reasons: z.array(z.string().trim().min(1).max(200)).min(1).max(10),
  score: z.number().int().min(0).max(100).default(50),
})
  .refine((v) => v.personAId !== v.personBId, {
    message: 'a person cannot duplicate itself',
    path: ['personBId'],
  })
  .openapi('FlagDuplicateRequest');
export type FlagDuplicateInput = z.infer<typeof FlagDuplicateBody>;

export const MergeDuplicateBody = withCommandMeta({ survivorPersonId: z.uuid() })
  .extend({ reason: Reason })
  .openapi('MergeDuplicateRequest');
export type MergeDuplicateInput = z.infer<typeof MergeDuplicateBody>;

export const DismissDuplicateBody = withCommandMeta({})
  .extend({ reason: Reason })
  .openapi('DismissDuplicateRequest');

export const PersonMergeSchema = z
  .object({
    id: z.uuid(),
    survivorPersonId: z.uuid(),
    mergedPersonId: z.uuid(),
    candidateId: z.uuid().nullable(),
    moved: z.record(z.string(), z.unknown()),
    operationId: z.uuid().nullable(),
    occurredAt: Instant,
  })
  .openapi('PersonMerge');
export type PersonMerge = z.infer<typeof PersonMergeSchema>;

// ---------------------------------------------------------------------------------------------
// Development tokens (local identity provider only)
// ---------------------------------------------------------------------------------------------
export const DevTokenBody = z
  .object({
    accountId: z.uuid(),
    sessionId: z.string().min(1).max(200).optional(),
    ttlSeconds: z
      .number()
      .int()
      .min(60)
      .max(24 * 3600)
      .optional(),
    /** Required when the API sets DEV_TOKENS_PASSCODE (a protected staging host). */
    passcode: z.string().min(1).max(200).optional(),
  })
  .openapi('DevTokenRequest');
export const DevTokenResponse = z
  .object({ token: z.string(), accountId: z.uuid(), expiresAt: Instant })
  .openapi('DevToken');

// ---------------------------------------------------------------------------------------------
// Stage 3 reads and commands (ID-02..ID-06)
// ---------------------------------------------------------------------------------------------
/** `?ids=a,b` or repeated `ids`. */
const commaList = (value: unknown) =>
  typeof value === 'string'
    ? value
        .split(',')
        .map((v) => v.trim())
        .filter((v) => v.length > 0)
    : value;

/** ID-02 (SPK-IAM-002, §4.14): 1 to 100 person ids. */
export const PersonNamesQuery = z.object({
  ids: z.preprocess(commaList, z.array(z.uuid()).min(1).max(100)),
});
export type PersonNamesQueryInput = z.infer<typeof PersonNamesQuery>;

/** A person's name only: never date of birth, contact points or household (§4.14). */
export const PersonNameSchema = z
  .object({
    personId: z.uuid(),
    /** The surviving record when this person was merged (SPK-IAM-007); otherwise personId. */
    canonicalPersonId: z.uuid(),
    givenName: z.string(),
    familyName: z.string(),
    displayName: z.string(),
    kind: PersonKindSchema,
    /** The colour the family chose (SPK-IAM-008, Proposed); null when none was chosen. */
    colour: PersonColourSchema.nullable(),
  })
  .openapi('PersonName');
export type PersonName = z.infer<typeof PersonNameSchema>;
export const PersonNameListSchema = z
  .object({ items: z.array(PersonNameSchema) })
  .openapi('PersonNameList');

/** ID-02: staff person search by name prefix or exact contact (SCR-S-20). */
export const SearchPeopleQuery = PageRequestSchema.extend({
  query: z.string().trim().min(2).max(100),
  kind: PersonKindSchema.optional(),
  /** Merged persons are listed only with `status=merged`. */
  status: PersonStatusSchema.optional(),
});
export type SearchPeopleQueryInput = z.infer<typeof SearchPeopleQuery>;
export const PersonSearchResultSchema = z
  .object({
    id: z.uuid(),
    givenName: z.string(),
    familyName: z.string(),
    kind: PersonKindSchema,
    status: PersonStatusSchema,
    matchedOn: z.enum(['name', 'contact']),
  })
  .openapi('PersonSearchResult');
export type PersonSearchResult = z.infer<typeof PersonSearchResultSchema>;
export const PersonSearchPageSchema =
  pageSchema(PersonSearchResultSchema).openapi('PersonSearchPage');

/** ID-06: `expectedRevision` is the person's revision (contact points are part of PersonDetail). */
export const MakePrimaryContactPointBody = withCommandMeta({}).openapi(
  'MakePrimaryContactPointRequest',
);
export type MakePrimaryContactPointInput = z.infer<typeof MakePrimaryContactPointBody>;
export const RemoveContactPointBody = withCommandMeta({}).openapi('RemoveContactPointRequest');
export type RemoveContactPointInput = z.infer<typeof RemoveContactPointBody>;
export const ContactPointRemovedResponse = z
  .object({ removedContactPointId: z.uuid() })
  .openapi('ContactPointRemoved');
export type ContactPointRemoved = z.infer<typeof ContactPointRemovedResponse>;
/**
 * SPK-IAM-003 (R3-TRACE-A-05): what make-primary answers a caller who may change the person's
 * contact points (`register`) but may not read the person (`view`): the contact point's id and
 * kind (email or phone, the category it named), the person and the person's new revision; never
 * the contact value or its verification.
 */
export const ContactPointChangeAcknowledgementSchema = z
  .object({
    id: z.uuid(),
    personId: z.uuid(),
    kind: ContactPointKindSchema,
    personRevision: Revision,
    detailWithheld: z.literal(true),
  })
  .openapi('ContactPointChangeAcknowledgement');
export type ContactPointChangeAcknowledgement = z.infer<
  typeof ContactPointChangeAcknowledgementSchema
>;
export const MakePrimaryContactPointResponseSchema = z
  .union([ContactPointSchema, ContactPointChangeAcknowledgementSchema])
  .openapi('MakePrimaryContactPointResponse');
export type MakePrimaryContactPointResponse = z.infer<typeof MakePrimaryContactPointResponseSchema>;

/** ID-03: a person named on an invitation, by display name only. */
export const InvitationPartySchema = z
  .object({ personId: z.uuid(), displayName: z.string() })
  .openapi('InvitationParty');
/**
 * ID-03 (SPK-IAM-004): what a recipient reads before accepting: the sender, the people covered
 * (fixed at issue), the permissions requested and the expiry. `effectiveStatus` reads `expired`
 * for a pending invitation past its expiry, without a write. The token is never returned again.
 */
export const InvitationViewSchema = InvitationSchema.extend({
  inviter: InvitationPartySchema.nullable(),
  subjects: z.array(InvitationPartySchema),
  effectiveStatus: InvitationStatusSchema,
}).openapi('InvitationView');
export type InvitationView = z.infer<typeof InvitationViewSchema>;
export const InvitationViewPageSchema =
  pageSchema(InvitationViewSchema).openapi('InvitationViewPage');
export const ListMyInvitationsQuery = PageRequestSchema.extend({
  direction: z.enum(['received', 'sent']).optional(),
  /** Filters on the effective status (a pending invitation past expiry is `expired`). */
  status: InvitationStatusSchema.optional(),
});
export type ListMyInvitationsQueryInput = z.infer<typeof ListMyInvitationsQuery>;
export const ListInvitationsQuery = PageRequestSchema.extend({
  /** Invitations covering this person (fixed at issue). */
  scopePersonId: z.uuid().optional(),
  status: InvitationStatusSchema.optional(),
});
export type ListInvitationsQueryInput = z.infer<typeof ListInvitationsQuery>;
/**
 * ID-03: declining needs the same proof as accepting (the token, sent in the body, or being the
 * recipient the invitation names). A command (§4.9): `expectedRevision` is the revision read through GET /v1/me/invitations/{id}, so a
 * decision made against a stale view is refused (STALE_REVISION).
 */
export const DeclineInvitationBody = withCommandMeta({ token: Token.optional() })
  .extend({ reason: Reason.optional() })
  .openapi('DeclineInvitationRequest');
export type DeclineInvitationInput = z.infer<typeof DeclineInvitationBody>;

/** ID-04 (SPK-IAM-006): the state of a grant at the clock. */
export const GrantStatusSchema = z
  .enum(['effective', 'scheduled', 'suspended', 'revoked', 'ended'])
  .openapi('GrantStatus');
export const GrantViewSchema = z
  .object({
    grantId: z.uuid(),
    relationshipId: z.uuid(),
    relationshipKind: RelationshipKindSchema,
    actorPersonId: z.uuid(),
    actorDisplayName: z.string().nullable(),
    subjectPersonId: z.uuid(),
    subjectDisplayName: z.string().nullable(),
    permission: GrantPermissionSchema,
    source: AuthoritySourceSchema,
    effectiveFrom: Instant,
    effectiveTo: Instant.nullable(),
    revokedAt: Instant.nullable(),
    status: GrantStatusSchema,
    /** SPK-IAM-005: a disputed-access review's restriction is in force on this grant. */
    underReview: z.boolean(),
    /**
     * Only for `over_my_children`: the parent or guardian who invited the holder, null when it was
     * recorded any other way.
     */
    invitedBy: z.object({ personId: z.uuid(), displayName: z.string() }).nullable().optional(),
    /** Only for `over_my_children`: whether the caller may end it themselves now (SPK-IAM-006). */
    mayRevoke: z.boolean().optional(),
    revision: Revision,
  })
  .openapi('GrantView');
export type GrantView = z.infer<typeof GrantViewSchema>;
export const GrantViewPageSchema = pageSchema(GrantViewSchema).openapi('GrantViewPage');
export const ListMyAccessGrantsQuery = PageRequestSchema.extend({
  /**
   * `held`: grants I hold over others (default); `over_me`: grants others hold over me;
   * `over_my_children`: what other adults may do for the children I am a parent or guardian of now,
   * in effect, starting later or paused. An adult who only helps out gets none of these.
   */
  direction: z.enum(['held', 'over_me', 'over_my_children']).optional(),
});
export type ListMyAccessGrantsQueryInput = z.infer<typeof ListMyAccessGrantsQuery>;

/** ID-04: a claim as staff see it on a person (never the token; the recipient masked). */
export const ClaimSummarySchema = z
  .object({
    id: z.uuid(),
    kind: ClaimKindSchema,
    status: ClaimStatusSchema,
    effectiveStatus: ClaimStatusSchema,
    expiresAt: Instant,
    createdAt: Instant,
    recipientHint: z.string().nullable(),
    /** What a guardian claim gives whoever accepts it; empty for a person's own record. */
    requestedPermissions: z.array(GrantPermissionSchema),
    /** The staff member who issued it; null when the record names none. */
    issuedBy: z.object({ personId: z.uuid(), displayName: z.string() }).nullable(),
    ...CodeEmailSchema.shape,
    revision: Revision,
  })
  .openapi('ClaimSummary');
export const HouseholdSummarySchema = z
  .object({ id: z.uuid(), name: z.string(), memberCount: z.number().int() })
  .openapi('HouseholdSummary');
/** ID-04 (SCR-S-20/21): a person's authority for staff. */
export const PersonAuthoritySchema = z
  .object({
    personId: z.uuid(),
    relationships: z.array(RelationshipSchema),
    grants: z.array(GrantViewSchema),
    households: z.array(HouseholdSummarySchema),
    pendingInvitations: z.array(InvitationViewSchema),
    /** Whether an active login account represents the person (claimed). */
    accountLinked: z.boolean(),
    /**
     * SPK-AT-025: that account, only for staff who may recover login accounts
     * (`identity.manage_account`, and for a staff member's login also the authority that assigns
     * staff roles): what `POST /accounts/{id}/relink` needs. Never the sign-in's own identifier.
     */
    account: z.object({ id: z.uuid(), issuer: z.string(), revision: Revision }).optional(),
    claims: z.array(ClaimSummarySchema),
  })
  .openapi('PersonAuthority');
export type PersonAuthority = z.infer<typeof PersonAuthoritySchema>;

export const MyHouseholdMemberSchema = z.object({
  personId: z.uuid(),
  displayName: z.string(),
  kind: PersonKindSchema,
  label: z.string().nullable(),
  isSelf: z.boolean(),
});
/** ID-04: a household I belong to; members limited to myself and people I hold view over. */
export const MyHouseholdSchema = z
  .object({
    id: z.uuid(),
    name: z.string(),
    members: z.array(MyHouseholdMemberSchema),
    /** Members not shown because I hold no view permission over them (§4.5, §4.14). */
    otherMemberCount: z.number().int(),
    revision: Revision,
    createdAt: Instant,
  })
  .openapi('MyHousehold');
export type MyHousehold = z.infer<typeof MyHouseholdSchema>;
export const MyHouseholdListSchema = z
  .object({ items: z.array(MyHouseholdSchema) })
  .openapi('MyHouseholdList');

/** ID-05 (§2.1): staff memberships for administrators. */
export const StaffAccessReviewOutcomeSchema = z
  .enum(['confirmed', 'changes_required'])
  .openapi('StaffAccessReviewOutcome');
export type StaffAccessReviewOutcome = z.infer<typeof StaffAccessReviewOutcomeSchema>;

/** The person's latest staff access review (§4.14 least privilege; migration 0181). */
export const StaffAccessReviewSummarySchema = z
  .object({
    reviewId: z.uuid(),
    outcome: StaffAccessReviewOutcomeSchema,
    reviewedAt: Instant,
    reviewedByPersonId: z.uuid(),
    nextReviewDueAt: Instant,
  })
  .openapi('StaffAccessReviewSummary');
export type StaffAccessReviewSummary = z.infer<typeof StaffAccessReviewSummarySchema>;

export const StaffMembershipViewSchema = StaffMembershipSchema.extend({
  personDisplayName: z.string().nullable(),
  /**
   * When the person's active login account last authenticated a request. The principal resolver
   * records it at most once an hour (accounts.last_login_at), so it is accurate to the hour; null
   * when no active account represents the person or it never signed in.
   */
  lastSeenAt: Instant.nullable(),
  /** The person's latest staff access review (§4.14), or null when none is recorded. */
  lastAccessReview: StaffAccessReviewSummarySchema.nullable(),
}).openapi('StaffMembershipView');
export type StaffMembershipView = z.infer<typeof StaffMembershipViewSchema>;
export const StaffMembershipPageSchema =
  pageSchema(StaffMembershipViewSchema).openapi('StaffMembershipPage');
export const ListStaffMembershipsQuery = PageRequestSchema.extend({
  personId: z.uuid().optional(),
  role: StaffRole.optional(),
  /** Memberships that cover the facility (scoped to it, or organization-wide). */
  facilityId: z.uuid().optional(),
  status: StaffMembershipStatusSchema.optional(),
});
export type ListStaffMembershipsQueryInput = z.infer<typeof ListStaffMembershipsQuery>;

/** ID-05: who holds which staff role now, and where (never contacts). */
export const StaffDirectoryEntrySchema = z
  .object({
    personId: z.uuid(),
    displayName: z.string(),
    roles: z.array(StaffRole),
    /** Union of the facility scopes; empty means every facility. */
    facilityIds: z.array(z.uuid()),
    /** Per-role facility scope (empty facilityIds: every facility). */
    scopes: z.array(StaffScopeSchema),
  })
  .openapi('StaffDirectoryEntry');
export type StaffDirectoryEntry = z.infer<typeof StaffDirectoryEntrySchema>;
export const StaffDirectoryPageSchema =
  pageSchema(StaffDirectoryEntrySchema).openapi('StaffDirectoryPage');
export const StaffDirectoryQuery = PageRequestSchema.extend({
  role: StaffRole.optional(),
  facilityId: z.uuid().optional(),
  /** Name prefix. */
  query: z.string().trim().min(1).max(100).optional(),
  /**
   * ID-10 (SCR-S-41): only these people (1 to 100 ids, `?personIds=a,b` or repeated), so a screen
   * names the staff it shows without paging the whole directory. Same rules as every other row.
   */
  personIds: z.preprocess(commaList, z.array(z.uuid()).min(1).max(100)).optional(),
});
export type StaffDirectoryQueryInput = z.infer<typeof StaffDirectoryQuery>;

/** ID-05 (SPK-IAM-005, SCR-S-22): a review in a queue, with the decisions its state allows. */
export const AccessReviewSummarySchema = z
  .object({
    id: z.uuid(),
    subjectPersonId: z.uuid(),
    subjectDisplayName: z.string().nullable(),
    reason: z.string(),
    ownerRole: AccessReviewOwnerRoleSchema,
    ownerPersonId: z.uuid().nullable(),
    status: AccessReviewStatusSchema,
    effectiveFrom: Instant,
    effectiveTo: Instant.nullable(),
    escalatedAt: Instant.nullable(),
    decidedAt: Instant.nullable(),
    closedAt: Instant.nullable(),
    /** Grants this review's restrictions suspend right now. */
    restrictedGrantCount: z.number().int(),
    allowedDecisions: z.array(AccessReviewDecisionKindSchema),
    revision: Revision,
    createdAt: Instant,
  })
  .openapi('AccessReviewSummary');
export type AccessReviewSummary = z.infer<typeof AccessReviewSummarySchema>;
export const AccessReviewPageSchema =
  pageSchema(AccessReviewSummarySchema).openapi('AccessReviewPage');
export const ListAccessReviewsQuery = PageRequestSchema.extend({
  /** Default: every review that is not closed. */
  status: AccessReviewStatusSchema.optional(),
  ownerRole: AccessReviewOwnerRoleSchema.optional(),
  subjectPersonId: z.uuid().optional(),
});
export type ListAccessReviewsQueryInput = z.infer<typeof ListAccessReviewsQuery>;

/** ID-05 (SPK-IAM-007, SCR-S-23): one side of a duplicate candidate, by name. */
export const DuplicatePersonSchema = z
  .object({
    personId: z.uuid(),
    givenName: z.string(),
    familyName: z.string(),
    displayName: z.string(),
    kind: PersonKindSchema,
    status: PersonStatusSchema,
  })
  .openapi('DuplicatePerson');
export const DuplicateCandidateViewSchema = DuplicateCandidateSchema.extend({
  personA: DuplicatePersonSchema,
  personB: DuplicatePersonSchema,
}).openapi('DuplicateCandidateView');
export type DuplicateCandidateView = z.infer<typeof DuplicateCandidateViewSchema>;
export const DuplicateCandidatePageSchema = pageSchema(DuplicateCandidateViewSchema).openapi(
  'DuplicateCandidatePage',
);
/** The single-candidate read adds what a reviewer compares: dates of birth and account links. */
export const DuplicatePersonDetailSchema = DuplicatePersonSchema.extend({
  dateOfBirth: DateOnly.nullable(),
  accountLinked: z.boolean(),
  contactPointKinds: z.array(ContactPointKindSchema),
}).openapi('DuplicatePersonDetail');
export const DuplicateCandidateDetailSchema = DuplicateCandidateSchema.extend({
  personA: DuplicatePersonDetailSchema,
  personB: DuplicatePersonDetailSchema,
}).openapi('DuplicateCandidateDetail');
export type DuplicateCandidateDetail = z.infer<typeof DuplicateCandidateDetailSchema>;
export const ListDuplicateCandidatesQuery = PageRequestSchema.extend({
  /** Default `open`. */
  status: DuplicateCandidateStatusSchema.optional(),
});
export type ListDuplicateCandidatesQueryInput = z.infer<typeof ListDuplicateCandidatesQuery>;

// ---------------------------------------------------------------------------------------------
// OpenAPI registration
// ---------------------------------------------------------------------------------------------
const IdParams = z.object({ id: z.uuid() });
const errorResponse = (description: string) => ({
  description,
  content: { 'application/json': { schema: ErrorResponseSchema } },
});

function register(input: {
  method: 'get' | 'post' | 'put' | 'patch';
  path: string;
  summary: string;
  requirements: string;
  params?: z.ZodType;
  query?: z.ZodType;
  body?: z.ZodType;
  response: z.ZodType;
  status?: 200 | 201;
  idempotent?: boolean;
  security?: [];
  deprecated?: boolean;
}): void {
  const status = input.status ?? (input.method === 'post' ? 201 : 200);
  openApiRegistry.registerPath({
    method: input.method,
    path: input.path,
    summary: input.summary,
    description: `Implements ${input.requirements}.${
      input.idempotent ? ' Requires an Idempotency-Key header (§4.9).' : ''
    }`,
    tags: ['Identity'],
    ...(input.security ? { security: input.security } : {}),
    ...(input.deprecated ? { deprecated: true } : {}),
    request: {
      ...(input.params ? { params: input.params as never } : {}),
      ...(input.query ? { query: input.query as never } : {}),
      ...(input.body ? { body: { content: { 'application/json': { schema: input.body } } } } : {}),
    },
    responses: {
      [status]: {
        description: 'Success',
        content: { 'application/json': { schema: input.response } },
      },
      400: errorResponse('Validation failed'),
      401: errorResponse('Authentication required'),
      403: errorResponse('Access denied or participant authority required'),
      404: errorResponse('Not found or not visible'),
      409: errorResponse('Conflict (stale revision, invalid transition, idempotency)'),
    },
  });
}

register({
  method: 'get',
  path: '/me',
  summary: 'Describe the authenticated principal and its current authorities',
  requirements: 'SPK-IAM-001, SPK-IAM-003',
  response: MeResponse,
});
register({
  method: 'post',
  path: '/people',
  summary: 'Create a person (staff) or a child record (self-service adult)',
  requirements: 'SPK-IAM-001, SPK-IAM-007',
  body: CreatePersonBody,
  response: PersonDetailSchema,
  idempotent: true,
});
register({
  method: 'get',
  path: '/people/{id}',
  summary: 'Read a person (self, guardians holding view, staff)',
  requirements: 'SPK-IAM-002, SPK-IAM-003',
  params: IdParams,
  response: PersonDetailSchema,
});
register({
  method: 'patch',
  path: '/people/{id}',
  summary:
    'Update a person with an expected revision; answers the person only to a caller who may read it, otherwise the id and new revision',
  requirements: 'SPK-IAM-001, SPK-IAM-003, §4.9',
  params: IdParams,
  body: UpdatePersonBody,
  response: UpdatePersonResponseSchema,
  idempotent: true,
});
register({
  method: 'post',
  path: '/people/{id}/contact-points',
  summary: 'Add a contact point to a person',
  requirements: 'SPK-IAM-001',
  params: IdParams,
  body: AddContactPointBody,
  response: ContactPointSchema,
  idempotent: true,
});
register({
  method: 'post',
  path: '/people/{id}/claims',
  summary:
    'Issue a claim token so a verified customer can claim a staff-created participant; the secret is returned once and a replay answers IDEMPOTENCY_SECRET_WITHHELD',
  requirements: 'SPK-IAM-002',
  params: IdParams,
  body: IssueClaimBody,
  response: ClaimIssuedResponse,
  idempotent: true,
});
register({
  method: 'post',
  path: '/claims/accept',
  summary:
    'Claim a staff-created participant with a verified account (no duplicate person); the token is sent in the body',
  requirements: 'SPK-IAM-002, §4.14',
  body: AcceptClaimBody,
  response: ClaimAcceptedResponse,
  status: 200,
  idempotent: true,
});
register({
  method: 'post',
  path: '/claims/{token}/accept',
  summary:
    'Deprecated: use POST /claims/accept, which keeps the token out of the URL path (§4.14). Kept until clients move.',
  requirements: 'SPK-IAM-002',
  params: z.object({ token: Token }),
  response: ClaimAcceptedResponse,
  status: 200,
  idempotent: true,
  deprecated: true,
});
register({
  method: 'post',
  path: '/claims/{id}/email',
  summary:
    'Email a pending claim a new code (again); the code of an earlier email stops working, the one handed over does not',
  requirements: 'SPK-IAM-002, §4.11, §4.14',
  params: IdParams,
  body: SendCodeEmailBody,
  response: CodeEmailSchema,
  status: 200,
  idempotent: true,
});
register({
  method: 'post',
  path: '/claims/{id}/revoke',
  summary: 'Revoke a pending claim (a leaked or misdelivered token can no longer be accepted)',
  requirements: 'SPK-IAM-002, SPK-IAM-006',
  params: IdParams,
  body: RevokeClaimBody,
  response: ClaimSchema,
  status: 200,
  idempotent: true,
});
register({
  method: 'post',
  path: '/accounts',
  summary: 'Provision a login account for a provider identity',
  requirements: 'SPK-IAM-001, SPK-IAM-002',
  body: CreateAccountBody,
  response: AccountSchema,
  idempotent: true,
});
register({
  method: 'post',
  path: '/accounts/register',
  summary:
    'Register a login account for the verified identity of the bearer token (no person, no access)',
  requirements: 'SPK-IAM-001, SPK-IAM-002, SPK-UX-001',
  body: RegisterAccountBody,
  response: AccountSchema,
  status: 200,
});
register({
  method: 'post',
  path: '/me/person',
  summary: 'Create the adult record of the signed-in person and link the account to it',
  requirements: 'SPK-IAM-001, SPK-IAM-002, SPK-IAM-007',
  body: CreateOwnPersonBody,
  response: PersonDetailSchema,
  idempotent: true,
});
register({
  method: 'post',
  path: '/accounts/{id}/relink',
  summary: 'Recover an account by linking it to a new provider identity (no new access)',
  requirements: 'SPK-AT-025',
  params: IdParams,
  body: RelinkAccountBody,
  response: AccountSchema,
  status: 200,
  idempotent: true,
});
register({
  method: 'post',
  path: '/households',
  summary: 'Create a household (grouping only; never authority)',
  requirements: 'SPK-IAM-001, §4.5',
  body: CreateHouseholdBody,
  response: HouseholdSchema,
  idempotent: true,
});
register({
  method: 'get',
  path: '/households/{id}',
  summary:
    "Read a household and its members (staff who read people's authority; S 4c household record)",
  requirements: 'SPK-IAM-001, SPK-IAM-003, §4.5, §4.10',
  params: IdParams,
  response: HouseholdSchema,
});
register({
  method: 'post',
  path: '/households/{id}/members',
  summary: 'Add a person to a household',
  requirements: 'SPK-IAM-001, §4.5',
  params: IdParams,
  body: AddHouseholdMemberBody,
  response: HouseholdSchema,
  idempotent: true,
});
register({
  method: 'post',
  path: '/relationships',
  summary: 'Create a relationship and its explicit grants',
  requirements: 'SPK-IAM-001, SPK-IAM-003',
  body: CreateRelationshipBody,
  response: RelationshipCreatedResponse,
  idempotent: true,
});
register({
  method: 'post',
  path: '/access-grants',
  summary: 'Grant one permission on an existing relationship',
  requirements: 'SPK-IAM-003',
  body: CreateAccessGrantBody,
  response: AccessGrantSchema,
  idempotent: true,
});
register({
  method: 'post',
  path: '/access-grants/{id}/revoke',
  summary: 'Revoke a grant; takes effect on every subsequent authority check',
  requirements: 'SPK-IAM-006',
  params: IdParams,
  body: RevokeAccessGrantBody,
  response: AccessGrantSchema,
  status: 200,
  idempotent: true,
});
register({
  method: 'post',
  path: '/invitations',
  summary:
    'Invite a person to hold permissions over a scope; the secret is returned once and a replay answers IDEMPOTENCY_SECRET_WITHHELD',
  requirements: 'SPK-IAM-004',
  body: CreateInvitationBody,
  response: InvitationIssuedResponse,
  idempotent: true,
});
register({
  method: 'post',
  path: '/invitations/{id}/accept',
  summary: 'Accept an invitation as its recipient; grants only the authorized scope',
  requirements: 'SPK-IAM-004',
  params: IdParams,
  body: AcceptInvitationBody,
  response: InvitationAcceptedResponse,
  status: 200,
  idempotent: true,
});
register({
  method: 'post',
  path: '/invitations/{id}/revoke',
  summary: 'Revoke a pending invitation',
  requirements: 'SPK-IAM-004',
  params: IdParams,
  body: RevokeInvitationBody,
  response: InvitationSchema,
  status: 200,
  idempotent: true,
});
register({
  method: 'post',
  path: '/staff-memberships',
  summary: 'Assign time-bounded staff roles to a person',
  requirements: '§2.1, §4.14',
  body: CreateStaffMembershipBody,
  response: StaffMembershipSchema,
  idempotent: true,
});
register({
  method: 'patch',
  path: '/staff-memberships/{id}',
  summary: 'Change roles, facility scope or end date of a staff membership',
  requirements: '§2.1, §4.9',
  params: IdParams,
  body: UpdateStaffMembershipBody,
  response: StaffMembershipSchema,
  idempotent: true,
});
register({
  method: 'post',
  path: '/staff-memberships/{id}/end',
  summary: 'End a staff membership immediately',
  requirements: '§2.1, SPK-IAM-006',
  params: IdParams,
  body: EndStaffMembershipBody,
  response: StaffMembershipSchema,
  status: 200,
  idempotent: true,
});
register({
  method: 'post',
  path: '/access-reviews',
  summary: 'Open a disputed-access review',
  requirements: 'SPK-IAM-005',
  body: OpenAccessReviewBody,
  response: AccessReviewSchema,
  idempotent: true,
});
register({
  method: 'get',
  path: '/access-reviews/{id}',
  summary: 'Read an access review and its decision history',
  requirements: 'SPK-IAM-005',
  params: IdParams,
  response: AccessReviewSchema,
});
register({
  method: 'post',
  path: '/access-reviews/{id}/decisions',
  summary: 'Record a review decision (restrict, lift, escalate, decide, close, note, reassign)',
  requirements: 'SPK-IAM-005',
  params: IdParams,
  body: AccessReviewDecisionBody,
  response: AccessReviewSchema,
  idempotent: true,
});
register({
  method: 'post',
  path: '/access-reviews/{id}/pickup-hold',
  summary: 'Stop named adults from collecting the reviewed child until a manager decides',
  requirements: 'SPK-IAM-005, SPK-ENTRY-007',
  params: IdParams,
  body: PlacePickupHoldBody,
  response: PickupHoldSchema,
  status: 200,
  idempotent: true,
});
register({
  method: 'get',
  path: '/people/{id}/emergency-contacts',
  summary: "A child's emergency contacts, for a guardian who may register them or desk staff",
  requirements: 'SPK-IAM-001, §4.14',
  params: IdParams,
  response: EmergencyContactsSchema,
});
register({
  method: 'put',
  path: '/people/{id}/emergency-contacts',
  summary: "Replace a child's emergency contacts (at most two)",
  requirements: 'SPK-IAM-001, §4.14, §4.9',
  params: IdParams,
  body: PutEmergencyContactsBody,
  response: EmergencyContactsSchema,
  status: 200,
  idempotent: true,
});
register({
  method: 'post',
  path: '/duplicate-candidates',
  summary: 'Flag two people as a duplicate candidate for review',
  requirements: 'SPK-IAM-007',
  body: FlagDuplicateBody,
  response: DuplicateCandidateSchema,
  idempotent: true,
});
register({
  method: 'post',
  path: '/duplicate-candidates/{id}/merge',
  summary: 'Merge the candidate pair into the survivor without importing unverified permissions',
  requirements: 'SPK-IAM-007',
  params: IdParams,
  body: MergeDuplicateBody,
  response: PersonMergeSchema,
  idempotent: true,
});
register({
  method: 'post',
  path: '/duplicate-candidates/{id}/dismiss',
  summary: 'Dismiss a duplicate candidate',
  requirements: 'SPK-IAM-007',
  params: IdParams,
  body: DismissDuplicateBody,
  response: DuplicateCandidateSchema,
  status: 200,
  idempotent: true,
});
// Stage 3 (ID-02..ID-06)
const ContactPointParams = z.object({ id: z.uuid(), contactPointId: z.uuid() });
register({
  method: 'get',
  path: '/person-names',
  summary:
    'Names of up to 100 people the caller may view (no dates of birth or contacts); others are omitted',
  requirements: 'SPK-IAM-002, SPK-IAM-003, §4.10, §4.14',
  query: PersonNamesQuery,
  response: PersonNameListSchema,
});
register({
  method: 'get',
  path: '/people',
  summary: 'Staff person search by name prefix or exact contact (names only)',
  requirements: 'SPK-IAM-002, SPK-IAM-003, §4.14',
  query: SearchPeopleQuery,
  response: PersonSearchPageSchema,
});
register({
  method: 'get',
  path: '/people/{id}/authority',
  summary:
    "A person's relationships, grants, households, pending invitations and claim status (staff)",
  requirements: 'SPK-IAM-001, SPK-IAM-002, SPK-IAM-003, SPK-IAM-005, SPK-IAM-006',
  params: IdParams,
  response: PersonAuthoritySchema,
});
register({
  method: 'post',
  path: '/people/{id}/contact-points/{contactPointId}/make-primary',
  summary:
    'Make a contact point the primary one of its kind (one transaction); the contact point is answered only to a caller who may read the person',
  requirements: 'SPK-IAM-001, SPK-IAM-003, §4.9',
  params: ContactPointParams,
  body: MakePrimaryContactPointBody,
  response: MakePrimaryContactPointResponseSchema,
  status: 200,
  idempotent: true,
});
register({
  method: 'post',
  path: '/people/{id}/contact-points/{contactPointId}/remove',
  summary:
    'Remove a contact point (refused for the only verified contact of a person with an account)',
  requirements: 'SPK-IAM-001, §4.9, §4.14',
  params: ContactPointParams,
  body: RemoveContactPointBody,
  response: ContactPointRemovedResponse,
  status: 200,
  idempotent: true,
});
register({
  method: 'get',
  path: '/me/invitations',
  summary: 'Invitations I received (to me or a verified contact of mine) or sent',
  requirements: 'SPK-IAM-004, §4.10',
  query: ListMyInvitationsQuery,
  response: InvitationViewPageSchema,
});
register({
  method: 'get',
  path: '/me/invitations/{id}',
  summary: 'Read an invitation before accepting it (recipient or inviter)',
  requirements: 'SPK-IAM-004, §4.10',
  params: IdParams,
  response: InvitationViewSchema,
});
register({
  method: 'post',
  path: '/invitations/{id}/decline',
  summary: 'Decline an invitation as its recipient (a token is sent in the body)',
  requirements: 'SPK-IAM-004, §4.6',
  params: IdParams,
  body: DeclineInvitationBody,
  response: InvitationSchema,
  status: 200,
  idempotent: true,
});
register({
  method: 'get',
  path: '/invitations',
  summary: 'Staff list of invitations, optionally those covering one person',
  requirements: 'SPK-IAM-004',
  query: ListInvitationsQuery,
  response: InvitationViewPageSchema,
});
register({
  method: 'get',
  path: '/me/access-grants',
  summary: 'Grants I hold over others, or others hold over me, with ids, sources, dates and state',
  requirements: 'SPK-IAM-003, SPK-IAM-005, SPK-IAM-006',
  query: ListMyAccessGrantsQuery,
  response: GrantViewPageSchema,
});
register({
  method: 'get',
  path: '/me/households',
  summary: 'Households I belong to, showing members I may view',
  requirements: 'SPK-IAM-001, §4.5, §4.14',
  response: MyHouseholdListSchema,
});
register({
  method: 'get',
  path: '/staff-memberships',
  summary: 'List staff memberships by person, role, facility and status (administrators)',
  requirements: '§2.1, §4.14',
  query: ListStaffMembershipsQuery,
  response: StaffMembershipPageSchema,
});
register({
  method: 'get',
  path: '/staff-memberships/{id}',
  summary: 'Read one staff membership (administrators)',
  requirements: '§2.1, §4.9',
  params: IdParams,
  response: StaffMembershipViewSchema,
});
register({
  method: 'get',
  path: '/staff-directory',
  summary:
    'Staff in effect now with roles and facility scopes; coaches and officials only for staffing roles',
  requirements: '§2.1, §4.14, SPK-UX-005',
  query: StaffDirectoryQuery,
  response: StaffDirectoryPageSchema,
});
register({
  method: 'get',
  path: '/access-reviews',
  summary: 'List access reviews by status, owner and subject with the decisions each allows',
  requirements: 'SPK-IAM-005',
  query: ListAccessReviewsQuery,
  response: AccessReviewPageSchema,
});
register({
  method: 'get',
  path: '/duplicate-candidates',
  summary: 'List duplicate candidates (default open) with both names and detection signals',
  requirements: 'SPK-IAM-007',
  query: ListDuplicateCandidatesQuery,
  response: DuplicateCandidatePageSchema,
});
register({
  method: 'get',
  path: '/duplicate-candidates/{id}',
  summary: 'Read one duplicate candidate with what a reviewer compares',
  requirements: 'SPK-IAM-007',
  params: IdParams,
  response: DuplicateCandidateDetailSchema,
});
register({
  method: 'post',
  path: '/dev/tokens',
  summary:
    'Mint a bearer token for an existing account (local identity provider only; 404 otherwise)',
  requirements: '§5.2 (development only)',
  body: DevTokenBody,
  response: DevTokenResponse,
  security: [],
});
