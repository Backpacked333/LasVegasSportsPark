import { defineEvent, z, GrantPermissionSchema, PersonKindSchema } from '@sportspark/contracts';

/**
 * Identity domain events (§4.12). Payloads never carry names or dates of birth: consumers look
 * the person up through the identity public API when they are authorized to (§4.14).
 */
export const IdentityEvents = {
  personCreated: defineEvent(
    'identity.person_created',
    z.object({ personId: z.uuid(), kind: PersonKindSchema, source: z.string() }),
  ),
  personUpdated: defineEvent(
    'identity.person_updated',
    z.object({ personId: z.uuid(), revision: z.number().int() }),
  ),
  accountRegistered: defineEvent('identity.account_registered', z.object({ accountId: z.uuid() })),
  accountLinked: defineEvent(
    'identity.account_linked',
    z.object({
      accountId: z.uuid(),
      personId: z.uuid(),
      via: z.enum(['staff', 'claim', 'merge', 'self_registration']),
    }),
  ),
  accountRelinked: defineEvent(
    'identity.account_relinked',
    z.object({ accountId: z.uuid(), personId: z.uuid().nullable() }),
  ),
  relationshipCreated: defineEvent(
    'identity.relationship_created',
    z.object({
      relationshipId: z.uuid(),
      actorPersonId: z.uuid(),
      subjectPersonId: z.uuid(),
      kind: z.string(),
      source: z.string(),
    }),
  ),
  accessGranted: defineEvent(
    'identity.access_granted',
    z.object({
      grantId: z.uuid(),
      relationshipId: z.uuid(),
      actorPersonId: z.uuid(),
      subjectPersonId: z.uuid(),
      permission: GrantPermissionSchema,
      source: z.string(),
    }),
  ),
  /** SPK-IAM-006: communications re-evaluates unsent protected messages for (actor, subject). */
  accessGrantRevoked: defineEvent(
    'identity.access_grant_revoked',
    z.object({
      grantId: z.uuid(),
      actorPersonId: z.uuid(),
      subjectPersonId: z.uuid(),
      permission: GrantPermissionSchema,
      reason: z.string(),
    }),
  ),
  accessRestricted: defineEvent(
    'identity.access_restricted',
    z.object({
      reviewId: z.uuid(),
      subjectPersonId: z.uuid(),
      grantIds: z.array(z.uuid()),
      actorPersonIds: z.array(z.uuid()),
    }),
  ),
  accessRestrictionLifted: defineEvent(
    'identity.access_restriction_lifted',
    z.object({
      reviewId: z.uuid(),
      subjectPersonId: z.uuid(),
      grantIds: z.array(z.uuid()),
      /** ID-08, IF-26: why it was lifted; absent means 'decision'. */
      cause: z.enum(['decision', 'window_ended']).optional(),
    }),
  ),
  invitationCreated: defineEvent(
    'identity.invitation_created',
    z.object({
      invitationId: z.uuid(),
      recipientPersonId: z.uuid().nullable(),
      recipientContactKind: z.string().nullable(),
      expiresAt: z.iso.datetime(),
    }),
  ),
  invitationAccepted: defineEvent(
    'identity.invitation_accepted',
    z.object({
      invitationId: z.uuid(),
      acceptedByPersonId: z.uuid(),
      grantIds: z.array(z.uuid()),
      droppedPermissions: z.array(GrantPermissionSchema),
    }),
  ),
  invitationRevoked: defineEvent(
    'identity.invitation_revoked',
    z.object({ invitationId: z.uuid(), reason: z.string() }),
  ),
  /** ID-03, IF-10 (SPK-IAM-004): the recipient declined; dispatched with no handler yet. */
  invitationDeclined: defineEvent(
    'identity.invitation_declined',
    z.object({ invitationId: z.uuid(), declinedByPersonId: z.uuid() }),
  ),
  /** ID-07, IF-25: emitted once per expiry, whichever path wins the row lock. */
  invitationExpired: defineEvent(
    'identity.invitation_expired',
    z.object({ invitationId: z.uuid(), via: z.enum(['sweep', 'acceptance_attempt']) }),
  ),
  claimIssued: defineEvent(
    'identity.claim_issued',
    z.object({ claimId: z.uuid(), subjectPersonId: z.uuid(), kind: z.string() }),
  ),
  /** ID-07, IF-25: emitted once per expiry, whichever path wins the row lock. */
  claimExpired: defineEvent(
    'identity.claim_expired',
    z.object({ claimId: z.uuid(), via: z.enum(['sweep', 'acceptance_attempt']) }),
  ),
  claimRevoked: defineEvent(
    'identity.claim_revoked',
    z.object({ claimId: z.uuid(), subjectPersonId: z.uuid(), reason: z.string() }),
  ),
  claimAccepted: defineEvent(
    'identity.claim_accepted',
    z.object({
      claimId: z.uuid(),
      subjectPersonId: z.uuid(),
      accountId: z.uuid(),
      personId: z.uuid(),
      kind: z.string(),
    }),
  ),
  staffMembershipChanged: defineEvent(
    'identity.staff_membership_changed',
    z.object({
      membershipId: z.uuid(),
      personId: z.uuid(),
      status: z.enum(['active', 'ended']),
      roles: z.array(z.string()),
    }),
  ),
  /**
   * Migration 0181 (§4.14): a care note was recorded or retired. Never the note's text; a consumer
   * reads the note through the protected read, which is audited.
   */
  careNoteChanged: defineEvent(
    'identity.care_note_changed',
    z.object({
      noteId: z.uuid(),
      personId: z.uuid(),
      status: z.enum(['active', 'retired']),
    }),
  ),
  /** §4.14: a staff member's roles were reviewed by another administrator. */
  staffAccessReviewed: defineEvent(
    'identity.staff_access_reviewed',
    z.object({
      reviewId: z.uuid(),
      personId: z.uuid(),
      outcome: z.enum(['confirmed', 'changes_required']),
      nextReviewDueAt: z.iso.datetime(),
    }),
  ),
  /**
   * §2.1, SPK-IAM-004: a staff invitation was issued. No messaging channel is selected (DEC-012,
   * DEC-062), so delivery is this recorded event; the payload never carries the address or token.
   */
  staffInvitationCreated: defineEvent(
    'identity.staff_invitation_created',
    z.object({
      invitationId: z.uuid(),
      recipientContactKind: z.literal('email'),
      roles: z.array(z.string()),
      facilityIds: z.array(z.uuid()),
      expiresAt: z.iso.datetime(),
    }),
  ),
  staffInvitationAccepted: defineEvent(
    'identity.staff_invitation_accepted',
    z.object({
      invitationId: z.uuid(),
      acceptedByPersonId: z.uuid(),
      staffMembershipId: z.uuid(),
    }),
  ),
  staffInvitationRevoked: defineEvent(
    'identity.staff_invitation_revoked',
    z.object({ invitationId: z.uuid(), reason: z.string() }),
  ),
  staffInvitationExpired: defineEvent(
    'identity.staff_invitation_expired',
    z.object({ invitationId: z.uuid(), via: z.enum(['acceptance_attempt', 'reissue']) }),
  ),
  accessReviewOpened: defineEvent(
    'identity.access_review_opened',
    z.object({ reviewId: z.uuid(), subjectPersonId: z.uuid(), ownerRole: z.string() }),
  ),
  accessReviewDecided: defineEvent(
    'identity.access_review_decided',
    z.object({
      reviewId: z.uuid(),
      subjectPersonId: z.uuid(),
      kind: z.string(),
      status: z.string(),
    }),
  ),
  duplicateCandidateFlagged: defineEvent(
    'identity.duplicate_candidate_flagged',
    z.object({
      candidateId: z.uuid(),
      personAId: z.uuid(),
      personBId: z.uuid(),
      score: z.number(),
    }),
  ),
  /** Other modules re-point their person references from mergedPersonId to survivorPersonId. */
  personsMerged: defineEvent(
    'identity.persons_merged',
    z.object({
      mergeId: z.uuid(),
      survivorPersonId: z.uuid(),
      mergedPersonId: z.uuid(),
      operationId: z.uuid(),
    }),
  ),
  /** §4.14: a request to delete or copy a person's data moved. Ids and states only. */
  privacyRequestChanged: defineEvent(
    'identity.privacy_request_changed',
    z.object({
      requestId: z.uuid(),
      kind: z.enum(['delete', 'export']),
      status: z.enum(['received', 'in_progress', 'completed', 'declined', 'withdrawn']),
    }),
  ),
  /** §4.14: a person was erased on request; every module's own rows are already clean. */
  personErased: defineEvent(
    'identity.person_erased',
    z.object({ personId: z.uuid(), requestId: z.uuid() }),
  ),
} as const;
