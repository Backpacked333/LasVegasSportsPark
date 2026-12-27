import { Inject, Injectable } from '@nestjs/common';
import {
  errors,
  newId,
  type AccessGrant,
  type Claim,
  type CodeEmail,
  type IssueClaimInput,
  type Principal,
  type Relationship,
  type SendCodeEmailInput,
} from '@sportspark/contracts';
import { isUniqueViolation, json, type Db } from '@sportspark/db';
import type { ClaimsTable } from '@sportspark/db';
import type { Selectable } from 'kysely';
import {
  AuditWriter,
  AuthorizationService,
  CLOCK,
  DATABASE,
  Outbox,
  UnitOfWork,
  assertExpectedRevision,
  ensureUpdated,
  snapshotActor,
  type Clock,
  type Trx,
  type VerifiedIdentity,
} from '../../../kernel';
import { IdentityActions } from '../identity.actions';
import { runInTransaction } from '../identity.transaction-context';
import { IdentityEvents } from '../identity.events';
import { ClaimMachine } from '../identity.machines';
import {
  claimIssuerCoversStaffLogin,
  claimIssuerSnapshot,
  hashToken,
  hoursFromNow,
  lockPersonsForShare,
  newToken,
  normalizeContactValue,
  personColumns,
  requireStaffLoginAuthority,
  staffMembershipFacilityLists,
  toAccessGrant,
  toClaim,
  toRelationship,
  type PersonRow,
} from '../identity.shared';
import { claimText, validFor } from './code-mail-drafts';
import { CodeMailsService, NO_CODE_EMAIL, type CodeMailDraft } from './code-mails.service';
import { PeopleService } from './people.service';
import { RelationshipsService } from './relationships.service';

const NO_EMAIL_FOR_CLAIM =
  'There is no confirmed email address to send this code to. Hand the code over instead.';

export interface ClaimAccepted {
  claim: Claim;
  accountId: string;
  personId: string;
  relationship: Relationship | null;
  grants: AccessGrant[];
}

/**
 * Claims (SPK-IAM-002): a registration entered by staff is later claimable by the correct verified
 * customer without creating another participant. A `self` claim links the claimant's account to
 * the existing person; a `guardian` claim creates guardianship over the existing child. No person
 * row is ever created here, and nothing is granted beyond what staff wrote on the claim.
 */
@Injectable()
export class ClaimsService {
  constructor(
    @Inject(DATABASE) private readonly db: Db,
    @Inject(CLOCK) private readonly clock: Clock,
    private readonly uow: UnitOfWork,
    private readonly authorization: AuthorizationService,
    private readonly audit: AuditWriter,
    private readonly outbox: Outbox,
    private readonly relationships: RelationshipsService,
    private readonly people: PeopleService,
    private readonly codeMails: CodeMailsService,
  ) {}

  async issue(
    principal: Principal,
    subjectPersonId: string,
    input: IssueClaimInput,
    correlationId: string | null,
  ): Promise<Claim & CodeEmail & { token: string }> {
    const organizationId = principal.organizationId;
    if (!organizationId) throw errors.authenticationRequired();
    return runInTransaction(this.uow, async ({ trx }) => {
      await lockPersonsForShare(trx, organizationId, [subjectPersonId]);
      const subject = await this.loadPerson(trx, organizationId, subjectPersonId);
      if (!subject) throw errors.protectedNotFound('person');
      // §4.10: the target is the person, so a denial reads exactly like a missing person.
      await this.authorization.require(principal, IdentityActions.issueClaim, {
        type: 'person',
        organizationId,
        subjectPersonIds: [subjectPersonId],
        protected: true,
      });
      if (subject.status !== 'active') {
        throw errors.invalidTransition('Person', subject.status, 'issue_claim');
      }
      if (input.kind === 'self') {
        // The contract refuses this too; kept here for callers of the exported service.
        if (input.recipientContact) {
          throw errors.validation(
            'A self claim cannot be bound to a contact point until verified provider contact claims are available; hand the token over in person.',
            { path: 'recipientContact' },
          );
        }
        if (subject.kind !== 'adult') {
          throw errors.validation('A child record cannot be self-claimed; issue a guardian claim.');
        }
        const linked = await trx
          .selectFrom('accounts')
          .select('id')
          .where('organization_id', '=', organizationId)
          .where('person_id', '=', subjectPersonId)
          .where('status', '=', 'active')
          .executeTakeFirst();
        if (linked) throw errors.resourceConflict('This person already has an active account.');
        // §4.14, SPK-AT-025: a self claim hands the person's login to whoever holds the token, so
        // on a person with a staff membership it needs the authority that assigns staff roles.
        await requireStaffLoginAuthority(
          this.authorization,
          trx,
          principal,
          organizationId,
          subjectPersonId,
        );
      }
      const id = newId();
      const token = newToken();
      const now = this.clock.now();
      await trx
        .insertInto('claims')
        .values({
          id,
          organization_id: organizationId,
          subject_person_id: subjectPersonId,
          kind: input.kind,
          requested_permissions: [...new Set(input.requestedPermissions)],
          // R3-SECURITY-01: the issuer's staff-assignment scope is kept for the acceptance check.
          issued_by: json(claimIssuerSnapshot(snapshotActor(principal), principal)),
          recipient_contact_kind: input.recipientContact?.kind ?? null,
          recipient_contact_value: input.recipientContact
            ? normalizeContactValue(input.recipientContact.kind, input.recipientContact.value)
            : null,
          token_hash: hashToken(token),
          expires_at: hoursFromNow(now, input.expiresInHours),
          accepted_at: null,
          accepted_by_account_id: null,
          accepted_by_person_id: null,
          revoked_at: null,
          revoked_by: null,
          revocation_reason: null,
        })
        .execute();
      await this.audit.record(trx, {
        organizationId,
        actor: principal,
        action: IdentityActions.issueClaim.id,
        targetType: 'claim',
        targetId: id,
        afterRevision: 1,
        reason: input.reason ?? null,
        correlationId,
        details: {
          subjectPersonId,
          kind: input.kind,
          requestedPermissions: input.requestedPermissions,
          recipientContactKind: input.recipientContact?.kind ?? null,
        },
      });
      await this.outbox.enqueue(trx, IdentityEvents.claimIssued, {
        organizationId,
        aggregateType: 'claim',
        aggregateId: id,
        payload: { claimId: id, subjectPersonId, kind: input.kind },
        correlationId,
      });
      const row = await trx
        .selectFrom('claims')
        .selectAll()
        .where('id', '=', id)
        .executeTakeFirstOrThrow();
      const email = await this.emailOnIssue(trx, principal, row, input.emailCode, correlationId);
      return { ...toClaim(row), ...email, token };
    });
  }

  /**
   * SPK-IAM-002, §4.14: whether the code is also emailed. A guardian claim goes to the address it
   * is bound to; whoever accepts it must have proved that address. A self claim opens the person's
   * record to whoever holds its code, so it is emailed only when asked and only to an address
   * already confirmed as that person's.
   */
  private async emailOnIssue(
    trx: Trx,
    principal: Principal,
    claim: Selectable<ClaimsTable>,
    asked: boolean | undefined,
    correlationId: string | null,
  ): Promise<CodeEmail> {
    if (asked === false || (asked === undefined && claim.kind === 'self')) return NO_CODE_EMAIL;
    const mail = await this.mailFor(trx, claim);
    if (!mail) {
      if (asked === undefined) return NO_CODE_EMAIL;
      throw errors.validation(NO_EMAIL_FOR_CLAIM, { path: 'emailCode' });
    }
    return this.codeMails.queue(trx, principal, mail, correlationId);
  }

  private async mailFor(trx: Trx, claim: Selectable<ClaimsTable>): Promise<CodeMailDraft | null> {
    let recipientEmail: string | null = null;
    if (claim.kind === 'guardian') {
      if (claim.recipient_contact_kind === 'email') recipientEmail = claim.recipient_contact_value;
    } else {
      const own = await trx
        .selectFrom('contact_points')
        .select('value')
        .where('organization_id', '=', claim.organization_id)
        .where('person_id', '=', claim.subject_person_id)
        .where('kind', '=', 'email')
        .where('verified_at', 'is not', null)
        .orderBy('is_primary', 'desc')
        .orderBy('id')
        .executeTakeFirst();
      recipientEmail = own?.value ?? null;
    }
    if (recipientEmail === null) return null;
    const { organizationName } = await this.codeMails.namesFor(trx, claim.organization_id, null);
    const expiresAt = new Date(claim.expires_at);
    return {
      organizationId: claim.organization_id,
      purpose: 'claim',
      referenceId: claim.id,
      recipientEmail,
      ...claimText({
        organizationName,
        kind: claim.kind,
        recipientEmail,
        validFor: validFor(this.clock.now(), expiresAt),
        browserApp: this.codeMails.browserApp,
      }),
      expiresAt,
    };
  }

  /**
   * POST /v1/claims/{id}/email ("Send again"): emails a pending claim a new code. The code of an
   * earlier email stops working; the one that was handed over does not.
   */
  async email(
    principal: Principal,
    id: string,
    input: SendCodeEmailInput,
    correlationId: string | null,
  ): Promise<CodeEmail> {
    const organizationId = principal.organizationId;
    if (!organizationId) throw errors.authenticationRequired();
    return runInTransaction(this.uow, async ({ trx }) => {
      const claim = await trx
        .selectFrom('claims')
        .selectAll()
        .where('organization_id', '=', organizationId)
        .where('id', '=', id)
        .forUpdate()
        .executeTakeFirst();
      if (!claim) throw errors.protectedNotFound('claim');
      await this.authorization.require(principal, IdentityActions.issueClaim, {
        type: 'claim',
        id,
        organizationId,
        subjectPersonIds: [claim.subject_person_id],
        protected: true,
      });
      assertExpectedRevision(input.expectedRevision, claim.revision);
      const expired = new Date(claim.expires_at).getTime() <= this.clock.now().getTime();
      if (claim.status !== 'pending' || expired) {
        throw errors.invalidTransition(
          'Claim',
          claim.status === 'pending' ? 'expired' : claim.status,
          'email',
        );
      }
      if (claim.kind === 'self') {
        // §4.14: the person may have become staff since the claim was issued.
        await requireStaffLoginAuthority(
          this.authorization,
          trx,
          principal,
          organizationId,
          claim.subject_person_id,
        );
      }
      const mail = await this.mailFor(trx, claim);
      if (!mail) {
        throw errors.resourceConflict(NO_EMAIL_FOR_CLAIM, { code: 'NO_EMAIL_ADDRESS' });
      }
      const sent = await this.codeMails.resend(trx, principal, mail, correlationId);
      await this.audit.record(trx, {
        organizationId,
        actor: principal,
        action: IdentityActions.issueClaim.id,
        targetType: 'claim',
        targetId: id,
        reason: input.reason ?? null,
        correlationId,
        details: { operation: 'email_again', subjectPersonId: claim.subject_person_id },
      });
      return sent;
    });
  }

  /**
   * `identity` is what the caller's own sign-in proved: its verified email address or phone number
   * is recorded on the person the login represents (`PeopleService.adoptSignInContactsIn`), before
   * a guardian claim checks that the claimant holds the address it was issued to.
   */
  async accept(
    principal: Principal,
    token: string,
    correlationId: string | null,
    identity: VerifiedIdentity | null = null,
  ): Promise<ClaimAccepted> {
    const organizationId = principal.organizationId;
    const accountId = principal.accountId;
    if (!organizationId || !accountId) throw errors.authenticationRequired();
    const outcome = await runInTransaction(this.uow, async ({ trx }) => {
      // §4.9, SPK-IAM-002: locked, so a second concurrent claimant waits and then finds the claim
      // already accepted (one token, one acceptance).
      const emailedFor = await this.codeMails.referenceOf(trx, organizationId, 'claim', token);
      const claim = await trx
        .selectFrom('claims')
        .selectAll()
        .where('organization_id', '=', organizationId)
        // The code that was handed over, or the one that was emailed.
        .where((eb) =>
          eb.or([
            eb('token_hash', '=', hashToken(token)),
            ...(emailedFor ? [eb('id', '=', emailedFor)] : []),
          ]),
        )
        .forUpdate()
        .executeTakeFirst();
      // Read again under the lock: "Send again" or a revocation may have withdrawn the emailed code.
      const opens =
        claim !== undefined &&
        (claim.token_hash === hashToken(token) ||
          (await this.codeMails.matches(trx, organizationId, 'claim', claim.id, token)));
      if (!opens) throw errors.protectedNotFound('claim');
      const now = this.clock.now();
      if (claim.status === 'pending' && new Date(claim.expires_at).getTime() <= now.getTime()) {
        await this.expire(trx, principal, claim, correlationId, 'acceptance_attempt');
        return { expired: true as const };
      }
      const next = ClaimMachine.next(claim.status, 'accept');
      const account = await trx
        .selectFrom('accounts')
        .selectAll()
        .where('organization_id', '=', organizationId)
        .where('id', '=', accountId)
        .where('status', '=', 'active')
        .executeTakeFirst();
      if (!account) throw errors.authenticationRequired('No active account matches this token.');

      let personId: string;
      let relationship: Relationship | null = null;
      let grants: AccessGrant[] = [];
      if (claim.kind === 'self') {
        // SPK-IAM-002, §4.14: a self claim written to a contact point can only be honoured once the
        // claimant's provider-verified contact is known (identity provider, DEC-018); an account
        // without a person holds no verified contact point, so the claim fails closed.
        if (claim.recipient_contact_kind) {
          throw errors.accessDenied(
            'This claim was issued to a contact point your account has not verified.',
          );
        }
        // §4.14, SPK-AT-025, §2.1: a staff membership may have been added after the claim was
        // issued; the login of a staff person is handed over only on a claim issued with
        // staff-role authority over every facility of their memberships (R3-SECURITY-01; the
        // claimant learns only that the claim cannot be accepted).
        if (account.person_id !== claim.subject_person_id) {
          const memberships = await staffMembershipFacilityLists(
            trx,
            organizationId,
            claim.subject_person_id,
          );
          if (
            memberships.length > 0 &&
            !claimIssuerCoversStaffLogin(claim.issued_by, memberships)
          ) {
            throw errors.accessDenied(
              'This claim cannot be accepted; ask an administrator to issue a new one.',
            );
          }
        }
        if (account.person_id === claim.subject_person_id) {
          personId = claim.subject_person_id;
        } else if (account.person_id === null) {
          try {
            const linked = await trx
              .updateTable('accounts')
              .set({ person_id: claim.subject_person_id, revision: account.revision + 1 })
              .where('id', '=', account.id)
              .where('revision', '=', account.revision)
              .executeTakeFirst();
            ensureUpdated(linked.numUpdatedRows, () =>
              errors.staleRevision(account.revision, account.revision + 1),
            );
          } catch (error) {
            if (isUniqueViolation(error)) {
              throw errors.resourceConflict('This person already has an active account.');
            }
            throw error;
          }
          personId = claim.subject_person_id;
          await this.audit.record(trx, {
            organizationId,
            actor: principal,
            action: IdentityActions.manageAccount.id,
            targetType: 'account',
            targetId: account.id,
            beforeRevision: account.revision,
            afterRevision: account.revision + 1,
            correlationId,
            details: { operation: 'link', personId, via: 'claim', claimId: claim.id },
          });
          await this.outbox.enqueue(trx, IdentityEvents.accountLinked, {
            organizationId,
            aggregateType: 'account',
            aggregateId: account.id,
            payload: { accountId: account.id, personId, via: 'claim' },
            correlationId,
          });
        } else {
          // The account already represents a different person: never create a second person and
          // never silently merge. Staff review the pair as a duplicate candidate (SPK-IAM-007).
          return {
            expired: false as const,
            conflict: {
              existingPersonId: account.person_id,
              subjectPersonId: claim.subject_person_id,
            },
          };
        }
        await this.people.adoptSignInContactsIn(trx, principal, identity, personId, correlationId);
      } else {
        if (!account.person_id) {
          throw errors.accessDenied('Link your account to a person before claiming guardianship.', {
            code: 'OWN_RECORD_REQUIRED',
          });
        }
        const claimant = await this.loadPerson(trx, organizationId, account.person_id);
        if (!claimant || claimant.status !== 'active' || claimant.kind !== 'adult') {
          throw errors.accessDenied('Only an active adult can claim guardianship.');
        }
        if (claimant.id === claim.subject_person_id) {
          throw errors.validation('A person cannot claim guardianship over themselves.');
        }
        await this.people.adoptSignInContactsIn(
          trx,
          principal,
          identity,
          claimant.id,
          correlationId,
        );
        if (claim.recipient_contact_kind && claim.recipient_contact_value) {
          const verified = await trx
            .selectFrom('contact_points')
            .select('id')
            .where('organization_id', '=', organizationId)
            .where('person_id', '=', claimant.id)
            .where('kind', '=', claim.recipient_contact_kind)
            .where('value', '=', claim.recipient_contact_value)
            .where('verified_at', 'is not', null)
            .executeTakeFirst();
          if (!verified) {
            throw errors.accessDenied(
              'This claim was issued to a contact point your account has not verified.',
              { reason: 'contact_not_verified', kind: claim.recipient_contact_kind },
            );
          }
        }
        personId = claimant.id;
        const result = await this.relationships.ensureAuthority(trx, principal, organizationId, {
          actorPersonId: claimant.id,
          subjectPersonId: claim.subject_person_id,
          kind: 'guardian',
          permissions: claim.requested_permissions,
          source: 'claim',
          // One moment for the whole claim, so the answer lists what it just gave as effective.
          effectiveFrom: now,
          correlationId,
        });
        relationship = toRelationship(result.relationship);
        grants = result.grants.map((g) => toAccessGrant(g, result.relationship.status, now));
      }

      const accepted = await trx
        .updateTable('claims')
        .set({
          status: next,
          accepted_at: now,
          accepted_by_account_id: account.id,
          accepted_by_person_id: personId,
          revision: claim.revision + 1,
        })
        .where('id', '=', claim.id)
        .where('revision', '=', claim.revision)
        .executeTakeFirst();
      ensureUpdated(accepted.numUpdatedRows, () =>
        errors.staleRevision(claim.revision, claim.revision + 1),
      );
      await this.codeMails.withdraw(trx, organizationId, 'claim', claim.id);
      await this.audit.record(trx, {
        organizationId,
        actor: principal,
        action: IdentityActions.acceptClaim.id,
        targetType: 'claim',
        targetId: claim.id,
        beforeRevision: claim.revision,
        afterRevision: claim.revision + 1,
        correlationId,
        details: { kind: claim.kind, subjectPersonId: claim.subject_person_id, personId },
      });
      await this.outbox.enqueue(trx, IdentityEvents.claimAccepted, {
        organizationId,
        aggregateType: 'claim',
        aggregateId: claim.id,
        payload: {
          claimId: claim.id,
          subjectPersonId: claim.subject_person_id,
          accountId: account.id,
          personId,
          kind: claim.kind,
        },
        correlationId,
      });
      const updated = await trx
        .selectFrom('claims')
        .selectAll()
        .where('id', '=', claim.id)
        .executeTakeFirstOrThrow();
      return {
        expired: false as const,
        result: { claim: toClaim(updated), accountId: account.id, personId, relationship, grants },
      };
    });
    if (outcome.expired) throw errors.invalidTransition('Claim', 'expired', 'accept');
    if ('conflict' in outcome && outcome.conflict) {
      await this.flagConflict(principal, organizationId, outcome.conflict, correlationId);
      throw errors.resourceConflict(
        'Your account already represents a person. A duplicate review has been opened for staff.',
        outcome.conflict,
      );
    }
    return outcome.result;
  }

  /**
   * SPK-IAM-002 / SPK-IAM-006: staff revoke a pending claim, so a leaked or misdelivered token can
   * no longer be accepted. Locked against a concurrent accept (§4.9).
   */
  async revoke(
    principal: Principal,
    id: string,
    input: { reason: string; expectedRevision?: number },
    correlationId: string | null,
  ): Promise<Claim> {
    const organizationId = principal.organizationId;
    if (!organizationId) throw errors.authenticationRequired();
    return runInTransaction(this.uow, async ({ trx }) => {
      const claim = await trx
        .selectFrom('claims')
        .selectAll()
        .where('organization_id', '=', organizationId)
        .where('id', '=', id)
        .forUpdate()
        .executeTakeFirst();
      if (!claim) throw errors.protectedNotFound('claim');
      // §4.10: the claim concerns its subject person; a denial reads like a missing claim.
      await this.authorization.require(principal, IdentityActions.revokeClaim, {
        type: 'claim',
        id,
        organizationId,
        subjectPersonIds: [claim.subject_person_id],
        protected: true,
      });
      assertExpectedRevision(input.expectedRevision, claim.revision);
      const next = ClaimMachine.next(claim.status, 'revoke');
      const now = this.clock.now();
      const revoked = await trx
        .updateTable('claims')
        .set({
          status: next,
          revoked_at: now,
          revoked_by: json(snapshotActor(principal)),
          revocation_reason: input.reason,
          revision: claim.revision + 1,
        })
        .where('id', '=', id)
        .where('revision', '=', claim.revision)
        .executeTakeFirst();
      ensureUpdated(revoked.numUpdatedRows, () =>
        errors.staleRevision(claim.revision, claim.revision + 1),
      );
      await this.codeMails.withdraw(trx, organizationId, 'claim', id);
      await this.audit.record(trx, {
        organizationId,
        actor: principal,
        action: IdentityActions.revokeClaim.id,
        targetType: 'claim',
        targetId: id,
        beforeRevision: claim.revision,
        afterRevision: claim.revision + 1,
        reason: input.reason,
        correlationId,
        details: { subjectPersonId: claim.subject_person_id, kind: claim.kind },
      });
      await this.outbox.enqueue(trx, IdentityEvents.claimRevoked, {
        organizationId,
        aggregateType: 'claim',
        aggregateId: id,
        payload: { claimId: id, subjectPersonId: claim.subject_person_id, reason: input.reason },
        correlationId,
      });
      const updated = await trx
        .selectFrom('claims')
        .selectAll()
        .where('id', '=', id)
        .executeTakeFirstOrThrow();
      return toClaim(updated);
    });
  }

  private async flagConflict(
    principal: Principal,
    organizationId: string,
    pair: { existingPersonId: string; subjectPersonId: string },
    correlationId: string | null,
  ): Promise<void> {
    const [a, b] =
      pair.existingPersonId < pair.subjectPersonId
        ? [pair.existingPersonId, pair.subjectPersonId]
        : [pair.subjectPersonId, pair.existingPersonId];
    await runInTransaction(this.uow, async ({ trx }) => {
      const id = newId();
      const inserted = await trx
        .insertInto('duplicate_candidates')
        .values({
          id,
          organization_id: organizationId,
          person_a_id: a,
          person_b_id: b,
          reasons: ['claim_by_account_with_existing_person'],
          score: 60,
          flagged_by: json(snapshotActor(principal)),
          decision: null,
          decided_by: null,
          decided_at: null,
        })
        .onConflict((oc) =>
          oc.columns(['organization_id', 'person_a_id', 'person_b_id']).doNothing(),
        )
        .returning('id')
        .executeTakeFirst();
      if (!inserted) return;
      await this.audit.record(trx, {
        organizationId,
        actor: principal,
        action: IdentityActions.flagDuplicate.id,
        targetType: 'duplicate_candidate',
        targetId: id,
        correlationId,
        details: { personAId: a, personBId: b, reasons: ['claim_by_account_with_existing_person'] },
      });
      await this.outbox.enqueue(trx, IdentityEvents.duplicateCandidateFlagged, {
        organizationId,
        aggregateType: 'duplicate_candidate',
        aggregateId: id,
        payload: { candidateId: id, personAId: a, personBId: b, score: 60 },
        correlationId,
      });
    });
  }

  /**
   * Records the expiry of a pending claim (ID-07, IF-25) under the caller's row lock, with the
   * system-only action identity.expire_claim and one identity.claim_expired event, whichever path
   * (the sweep or a lazy check on accept) holds the lock first.
   */
  async expire(
    trx: Trx,
    principal: Principal,
    claim: Selectable<ClaimsTable>,
    correlationId: string | null,
    via: 'sweep' | 'acceptance_attempt',
  ): Promise<void> {
    const next = ClaimMachine.next(claim.status, 'expire');
    const expired = await trx
      .updateTable('claims')
      .set({ status: next, revision: claim.revision + 1 })
      .where('organization_id', '=', claim.organization_id)
      .where('id', '=', claim.id)
      .where('revision', '=', claim.revision)
      .executeTakeFirst();
    ensureUpdated(expired.numUpdatedRows, () =>
      errors.staleRevision(claim.revision, claim.revision + 1),
    );
    await this.audit.record(trx, {
      organizationId: claim.organization_id,
      actor: principal,
      action: IdentityActions.expireClaim.id,
      targetType: 'claim',
      targetId: claim.id,
      beforeRevision: claim.revision,
      afterRevision: claim.revision + 1,
      correlationId,
      details: { outcome: 'expired', via, subjectPersonId: claim.subject_person_id },
    });
    await this.outbox.enqueue(trx, IdentityEvents.claimExpired, {
      organizationId: claim.organization_id,
      aggregateType: 'claim',
      aggregateId: claim.id,
      payload: { claimId: claim.id, via },
      correlationId,
    });
  }

  private async loadPerson(
    trx: Trx,
    organizationId: string,
    id: string,
  ): Promise<PersonRow | null> {
    const row = await trx
      .selectFrom('persons')
      .select(personColumns)
      .where('persons.organization_id', '=', organizationId)
      .where('persons.id', '=', id)
      .executeTakeFirst();
    return (row as PersonRow | undefined) ?? null;
  }
}
