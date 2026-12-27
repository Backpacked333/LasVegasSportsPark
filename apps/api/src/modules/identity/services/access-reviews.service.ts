import { Inject, Injectable } from '@nestjs/common';
import {
  decodeCursor,
  encodeCursor,
  errors,
  newId,
  systemPrincipal,
  z,
  type AccessReview,
  type AccessReviewDecisionInput,
  type AccessReviewSummary,
  type ListAccessReviewsQueryInput,
  type OpenAccessReviewInput,
  type Page,
  type PickupHold,
  type PlacePickupHoldInput,
  type Principal,
  PICKUP_HOLD_MAX_HOURS,
} from '@sportspark/contracts';
import { isUniqueViolation, json, type AccessReviewStatus, type Db } from '@sportspark/db';
import {
  AuditWriter,
  AuthorizationService,
  CapabilityService,
  CLOCK,
  DATABASE,
  OperationalExceptions,
  Outbox,
  UnitOfWork,
  assertExpectedRevision,
  ensureUpdated,
  snapshotActor,
  type Clock,
  type Trx,
  afterKeyset,
  exactInstantOf,
  KeysetInstant,
} from '../../../kernel';
import { IdentityActions } from '../identity.actions';
import { runInTransaction } from '../identity.transaction-context';
import { IdentityEvents } from '../identity.events';
import { AccessReviewMachine, allowedReviewDecisions } from '../identity.machines';
import { projectSuspensions } from './grant-suspensions';
import {
  displayNamesOf,
  iso,
  isoOrNull,
  isSuspendedAt,
  lockPersonsForShare,
  refuseMergedPerson,
  toAccessReview,
} from '../identity.shared';

/** ID-08: the system actor that records the end of a restriction window. */
export const RESTRICTION_WINDOW_ACTOR = 'identity.restriction_window';

/** SPK-IAM-005: the card on the general manager's Today until the review is decided or closed. */
export const REVIEW_OPENED_EXCEPTION = 'identity.access_review_opened';

const ListCursor = z.object({ c: KeysetInstant, id: z.uuid() });

interface LiveSuspension {
  id: string;
  grant_id: string;
  suspended_at: Date;
  suspended_until: Date | null;
}

/** Whether the suspension lasts at least until `until` (null: without end). */
function lastsUntil(suspension: LiveSuspension, until: Date | null): boolean {
  if (suspension.suspended_until === null) return true;
  return until !== null && new Date(suspension.suspended_until).getTime() >= until.getTime();
}

/** What somebody who opened a review but does not decide it may see (see `get`). */
function openerView(review: AccessReview): AccessReview {
  return { ...review, ownerPersonId: null, outcome: null, decisions: [], allowedDecisions: [] };
}

/**
 * Disputed-access reviews (SPK-IAM-005). A restricted set of staff roles owns the workflow;
 * temporary restrictions suspend grants without deleting them (until the restriction's
 * `effectiveTo`, or until lifted), every decision is an append-only history row, and nothing here
 * consults household membership to resolve a dispute. Decisions on one review are serialized by
 * a row lock (§4.9).
 *
 * Each review records its own suspension of a grant (`access_grant_suspensions`, migration 0103):
 * a grant stays suspended while any review's suspension is in force, and lifting one review ends
 * only that review's suspensions (§4.6: independent facts never overwrite one another). The
 * `access_grants.suspended_*` columns are the projection of the suspensions in force, rewritten
 * under the grant's row lock whenever one of them changes.
 */
@Injectable()
export class AccessReviewsService {
  constructor(
    @Inject(DATABASE) private readonly db: Db,
    @Inject(CLOCK) private readonly clock: Clock,
    private readonly uow: UnitOfWork,
    private readonly authorization: AuthorizationService,
    private readonly audit: AuditWriter,
    private readonly outbox: Outbox,
    private readonly exceptions: OperationalExceptions,
    private readonly capabilities: CapabilityService,
  ) {}

  async open(
    principal: Principal,
    input: OpenAccessReviewInput,
    correlationId: string | null,
  ): Promise<AccessReview> {
    const organizationId = principal.organizationId;
    if (!organizationId) throw errors.authenticationRequired();
    return runInTransaction(this.uow, async ({ trx }) => {
      // §4.9, SPK-IAM-007: the subject is share-locked before its status is read, as the other
      // person-scoped creates do, so an open racing a merge of the subject waits for the merge
      // (which then moves this review, committed first, to the survivor) or is refused below.
      await lockPersonsForShare(trx, organizationId, [input.subjectPersonId]);
      const subject = await trx
        .selectFrom('persons')
        .select(['id', 'erased_at'])
        .where('organization_id', '=', organizationId)
        .where('id', '=', input.subjectPersonId)
        .executeTakeFirst();
      if (!subject || subject.erased_at !== null) throw errors.protectedNotFound('person');
      // §4.10: the target is the person, so a denial reads exactly like a missing person.
      await this.authorization.require(principal, IdentityActions.openAccessReview, {
        type: 'person',
        organizationId,
        subjectPersonIds: [input.subjectPersonId],
        protected: true,
      });
      // A review about a merged record would restrict nothing (its grants moved to the survivor)
      // and no merge would ever move it: the caller names the survivor instead.
      await refuseMergedPerson(trx, organizationId, input.subjectPersonId, 'subjectPersonId');
      const now = this.clock.now();
      const id = newId();
      await trx
        .insertInto('access_reviews')
        .values({
          id,
          organization_id: organizationId,
          subject_person_id: input.subjectPersonId,
          opened_by: json(snapshotActor(principal)),
          opened_by_person_id: principal.personId,
          reason: input.reason,
          parties: json(input.parties),
          evidence: json(input.evidence),
          owner_role: input.ownerRole,
          owner_person_id: null,
          effective_from: now,
          effective_to: input.effectiveTo ? new Date(input.effectiveTo) : null,
          escalated_at: null,
          decided_at: null,
          closed_at: null,
          outcome: null,
        })
        .execute();
      await this.audit.record(trx, {
        organizationId,
        actor: principal,
        action: IdentityActions.openAccessReview.id,
        targetType: 'access_review',
        targetId: id,
        afterRevision: 1,
        reason: input.reason,
        correlationId,
        details: { subjectPersonId: input.subjectPersonId, ownerRole: input.ownerRole },
      });
      await this.outbox.enqueue(trx, IdentityEvents.accessReviewOpened, {
        organizationId,
        aggregateType: 'access_review',
        aggregateId: id,
        payload: {
          reviewId: id,
          subjectPersonId: input.subjectPersonId,
          ownerRole: input.ownerRole,
        },
        correlationId,
      });
      // SPK-UX-006: a dispute about a child waits for a person, so it is on somebody's list from
      // the moment it is opened. Nobody's access changes here: any guardian can open a review, so
      // opening one never takes a permission away (the desk's pickup hold and a manager's decision
      // do).
      await this.exceptions.raise(trx, {
        organizationId,
        category: REVIEW_OPENED_EXCEPTION,
        severity: 'high',
        title:
          principal.kind === 'customer'
            ? 'A parent asks us to look at who has access to their child'
            : 'Somebody disputes who may act for a child',
        affectedType: 'access_review',
        affectedId: id,
        ownerQueue: 'general_manager',
        dedupeKey: `${REVIEW_OPENED_EXCEPTION}:${id}`,
        details: {
          reviewId: id,
          ownerRole: input.ownerRole,
          openedBy: principal.kind === 'staff' ? 'staff' : 'family',
          nextAction: 'decide_the_access_review',
        },
      });
      const review = await this.detail(trx, organizationId, id);
      const decider = await this.authorization.decide(principal, IdentityActions.readAccessReview, {
        type: 'access_review',
        id,
        organizationId,
        protected: true,
      });
      return decider.allowed ? review : openerView(review);
    });
  }

  /**
   * POST /v1/access-reviews/{id}/pickup-hold (SPK-IAM-005, SPK-ENTRY-007): the desk stops named
   * adults from collecting the reviewed child until a manager decides. It is a `restrict` decision
   * limited to their `collect` grants and to `PICKUP_HOLD_MAX_HOURS`; every other permission, and
   * every other adult, is untouched. The desk names who and why each time: opening a review holds
   * nobody. Refused once a manager has restricted, lifted or decided on this review (the desk never
   * overrides that decision), and while the organization does not check who collects a child, when
   * a hold would protect nobody.
   */
  async placePickupHold(
    principal: Principal,
    id: string,
    input: PlacePickupHoldInput,
    correlationId: string | null,
  ): Promise<PickupHold> {
    const organizationId = principal.organizationId;
    if (!organizationId) throw errors.authenticationRequired();
    const personIds = [...new Set(input.personIds)].sort();
    return runInTransaction(this.uow, async ({ trx }) => {
      // The order of `decide`: persons, then the review, then the grants (§4.9, SPK-IAM-007).
      await lockPersonsForShare(trx, organizationId, personIds);
      const review = await trx
        .selectFrom('access_reviews')
        .selectAll()
        .where('organization_id', '=', organizationId)
        .where('id', '=', id)
        .forUpdate()
        .executeTakeFirst();
      if (!review) throw errors.protectedNotFound('access_review');
      await this.authorization.require(principal, IdentityActions.placePickupHold, {
        type: 'access_review',
        id,
        organizationId,
        subjectPersonIds: [review.subject_person_id],
        protected: true,
      });
      await this.capabilities.require(organizationId, 'supervised_pickup', trx);
      if (input.expectedRevision !== undefined) {
        assertExpectedRevision(input.expectedRevision, review.revision);
      }
      if (!allowedReviewDecisions(review.status).includes('restrict')) {
        throw errors.invalidTransition('AccessReview', review.status, 'restrict');
      }
      const decisions = await trx
        .selectFrom('access_review_decisions')
        .select(['kind', 'details'])
        .where('organization_id', '=', organizationId)
        .where('review_id', '=', id)
        .execute();
      const managerDecided = decisions.some((d) => {
        if (!['restrict', 'lift', 'decide'].includes(d.kind)) return false;
        const details = (d.details ?? {}) as { scope?: string; cause?: string };
        return details.scope !== 'pickup_hold' && details.cause !== 'window_ended';
      });
      if (managerDecided || review.status === 'decided') {
        throw errors.resourceConflict(
          'A manager has already decided about this review. Ask the manager on duty.',
          { code: 'review_already_decided' },
        );
      }
      const now = this.clock.now();
      const latest = new Date(now.getTime() + PICKUP_HOLD_MAX_HOURS * 3_600_000);
      const until = input.effectiveTo ? new Date(input.effectiveTo) : latest;
      if (until.getTime() <= now.getTime() || until.getTime() > latest.getTime()) {
        throw errors.validation(
          `A pickup hold ends within ${PICKUP_HOLD_MAX_HOURS} hours; a manager decides about longer.`,
          { effectiveTo: input.effectiveTo, code: 'hold_too_long' },
        );
      }
      const grants = await trx
        .selectFrom('access_grants')
        .selectAll()
        .where('organization_id', '=', organizationId)
        .where('subject_person_id', '=', review.subject_person_id)
        .where('actor_person_id', 'in', personIds)
        .where('permission', '=', 'collect')
        .where('revoked_at', 'is', null)
        .where((eb) => eb.or([eb('effective_to', 'is', null), eb('effective_to', '>', now)]))
        .orderBy('id')
        .forUpdate()
        .execute();
      const without = personIds.filter((p) => !grants.some((g) => g.actor_person_id === p));
      if (without.length > 0) {
        throw errors.validation(
          'Only an adult who may collect this child now can be stopped from collecting.',
          { code: 'not_a_collector', personIds: without },
        );
      }
      const own = await this.liveSuspensions(
        trx,
        organizationId,
        id,
        grants.map((g) => g.id),
      );
      const decisionId = newId();
      const held: typeof grants = [];
      for (const grant of grants) {
        const current = own.get(grant.id);
        if (current && isSuspendedAt(current, now)) continue;
        if (current) await this.endSuspensions(trx, organizationId, [current.id], now, decisionId);
        await trx
          .insertInto('access_grant_suspensions')
          .values({
            id: newId(),
            organization_id: organizationId,
            grant_id: grant.id,
            review_id: id,
            restrict_decision_id: decisionId,
            reason: input.reason,
            suspended_at: now,
            suspended_until: until,
            ended_at: null,
            end_decision_id: null,
          })
          .execute();
        held.push(grant);
      }
      if (held.length === 0) {
        throw errors.resourceConflict('These adults are already held for this review.', {
          code: 'already_held',
        });
      }
      const grantIds = held.map((g) => g.id);
      const actorPersonIds = [...new Set(held.map((g) => g.actor_person_id))];
      await projectSuspensions(trx, organizationId, grantIds, now);
      await trx
        .insertInto('access_review_decisions')
        .values({
          id: decisionId,
          organization_id: organizationId,
          review_id: id,
          sequence: decisions.length + 1,
          kind: 'restrict',
          decided_by: json(snapshotActor(principal)),
          note: input.reason,
          affected_grant_ids: grantIds,
          effective_from: now,
          effective_to: until,
          details: json({ scope: 'pickup_hold', actorPersonIds }),
        })
        .execute();
      const updated = await trx
        .updateTable('access_reviews')
        .set({ revision: review.revision + 1 })
        .where('organization_id', '=', organizationId)
        .where('id', '=', id)
        .where('revision', '=', review.revision)
        .executeTakeFirst();
      ensureUpdated(updated.numUpdatedRows, () =>
        errors.staleRevision(review.revision, review.revision + 1),
      );
      await this.audit.record(trx, {
        organizationId,
        actor: principal,
        action: IdentityActions.placePickupHold.id,
        targetType: 'access_review',
        targetId: id,
        beforeRevision: review.revision,
        afterRevision: review.revision + 1,
        reason: input.reason,
        correlationId,
        details: {
          decisionId,
          affectedGrantIds: grantIds,
          actorPersonIds,
          effectiveTo: until.toISOString(),
        },
      });
      await this.outbox.enqueue(trx, IdentityEvents.accessRestricted, {
        organizationId,
        aggregateType: 'access_review',
        aggregateId: id,
        payload: {
          reviewId: id,
          subjectPersonId: review.subject_person_id,
          grantIds,
          actorPersonIds,
        },
        correlationId,
      });
      await this.outbox.enqueue(trx, IdentityEvents.accessReviewDecided, {
        organizationId,
        aggregateType: 'access_review',
        aggregateId: id,
        payload: {
          reviewId: id,
          subjectPersonId: review.subject_person_id,
          kind: 'restrict',
          status: review.status,
        },
        correlationId,
      });
      return {
        reviewId: id,
        subjectPersonId: review.subject_person_id,
        heldPersonIds: actorPersonIds,
        heldUntil: until.toISOString(),
      };
    });
  }

  /**
   * SPK-IAM-005 for the pickup check (entry): the oldest review about this child that nobody has
   * decided yet, or null. No party, reason or evidence: only that one is open.
   */
  async openReviewOn(
    organizationId: string,
    subjectPersonId: string,
    trx?: Trx,
  ): Promise<{ reviewId: string } | null> {
    const row = await (trx ?? this.db)
      .selectFrom('access_reviews')
      .select('id')
      .where('organization_id', '=', organizationId)
      .where('subject_person_id', '=', subjectPersonId)
      .where('status', 'not in', ['decided', 'closed'])
      .orderBy('created_at')
      .orderBy('id')
      .limit(1)
      .executeTakeFirst();
    return row ? { reviewId: row.id } : null;
  }

  /** The Today card opened with the review ends with the decision (or the closing). */
  private async settleOpenedException(
    trx: Trx,
    organizationId: string,
    principal: Principal,
    reviewId: string,
    kind: 'decide' | 'close',
    correlationId: string | null,
  ): Promise<void> {
    const open = await this.exceptions.list(
      organizationId,
      {
        category: REVIEW_OPENED_EXCEPTION,
        affectedType: 'access_review',
        affectedId: reviewId,
        statuses: ['open', 'acknowledged'],
      },
      trx,
    );
    for (const exception of open.items) {
      await this.exceptions.transition(trx, principal, exception.id, 'resolved', {
        resolution: { reviewId, decision: kind },
        ...(correlationId ? { correlationId } : {}),
      });
    }
  }

  async get(principal: Principal, id: string): Promise<AccessReview> {
    const organizationId = principal.organizationId;
    if (!organizationId) throw errors.authenticationRequired();
    const row = await this.db
      .selectFrom('access_reviews')
      .select(['opened_by'])
      .where('organization_id', '=', organizationId)
      .where('id', '=', id)
      .executeTakeFirst();
    if (!row) throw errors.protectedNotFound('access_review');
    const decision = await this.authorization.decide(principal, IdentityActions.readAccessReview, {
      type: 'access_review',
      id,
      organizationId,
      protected: true,
    });
    const opener = row.opened_by as { accountId?: string | null };
    const isOpener = principal.accountId !== null && opener.accountId === principal.accountId;
    if (!decision.allowed && !isOpener) throw errors.protectedNotFound('access_review');
    const review = await this.detail(this.db, organizationId, id);
    if (decision.allowed) return review;
    // SPK-IAM-005 (restricted review workflow), §4.14 field-level authorization, §4.7 invariant 1:
    // an opener who is not a review decider (a customer, or desk staff without the read action)
    // sees their own submission (reason, parties, evidence) and the review's progress (status and
    // dates), never staff decision notes, affected grants (which can belong to another household),
    // the owning staff member or the recorded outcome. How parties learn the outcome is a pending
    // operator decision and goes through communications, not this read.
    return openerView(review);
  }

  async decide(
    principal: Principal,
    id: string,
    input: AccessReviewDecisionInput,
    correlationId: string | null,
  ): Promise<AccessReview> {
    const organizationId = principal.organizationId;
    if (!organizationId) throw errors.authenticationRequired();
    // The actor whose grants a restrict or lift selects (restrict uses it when no grantIds are given).
    const namedActor =
      input.kind === 'restrict' || input.kind === 'lift' ? input.actorPersonId : undefined;
    return runInTransaction(this.uow, async ({ trx }) => {
      // §4.9, SPK-IAM-007: a named actor is share-locked first, in the merge's order (persons, then
      // reviews, then grants), so a decision racing a merge of that actor waits for the merge and
      // is then refused below rather than matching none of the grants the merge re-pointed.
      if (namedActor) await lockPersonsForShare(trx, organizationId, [namedActor]);
      // §4.9: decisions on one review are serialized, so the decision sequence is exact and a
      // concurrent decision made against the same revision fails with STALE_REVISION.
      const review = await trx
        .selectFrom('access_reviews')
        .selectAll()
        .where('organization_id', '=', organizationId)
        .where('id', '=', id)
        .forUpdate()
        .executeTakeFirst();
      if (!review) throw errors.protectedNotFound('access_review');
      await this.authorization.require(principal, IdentityActions.decideAccessReview, {
        type: 'access_review',
        id,
        organizationId,
        protected: true,
      });
      assertExpectedRevision(input.expectedRevision, review.revision);
      // SPK-IAM-005: a closed review takes no further decisions except lifting the restrictions it
      // left in place (closing never lifts them silently; the lift is its own recorded decision).
      if (review.status === 'closed' && input.kind !== 'lift') {
        throw errors.invalidTransition('AccessReview', 'closed', input.kind);
      }
      // SPK-IAM-005, SPK-IAM-007: a merge re-points the merged person's grants to the survivor, so
      // a restrict or lift naming the merged record (a screen read before the merge) would match
      // none of them and still record a decision, while the same person keeps the authority
      // through the survivor. Refused, naming the survivor (R4-LIFECYCLES-REVISIONS-03 follow-up).
      if (namedActor) await refuseMergedPerson(trx, organizationId, namedActor, 'actorPersonId');
      const now = this.clock.now();
      let status: AccessReviewStatus = review.status;
      let affectedGrantIds: string[] = [];
      const patch: Record<string, unknown> = {};
      // Suspension rows name the decision that made or ended them (written below, same transaction).
      const decisionId = newId();

      switch (input.kind) {
        case 'restrict': {
          // SPK-IAM-005 effective dates: a restriction with an end time stops on its own.
          const suspendedUntil = input.effectiveTo ? new Date(input.effectiveTo) : null;
          if (suspendedUntil !== null && suspendedUntil.getTime() <= now.getTime()) {
            throw errors.validation('A restriction must end after it starts.', {
              effectiveTo: input.effectiveTo,
            });
          }
          // Locked (in id order): a concurrent decision of another review on the same grants
          // waits, so the projection below always sees every committed suspension.
          const grants = await this.targetGrants(
            trx,
            organizationId,
            review.subject_person_id,
            input,
          );
          const own = await this.liveSuspensions(
            trx,
            organizationId,
            id,
            grants.map((g) => g.id),
          );
          const toSuspend: typeof grants = [];
          for (const grant of grants) {
            if (grant.revoked_at !== null) continue;
            const current = own.get(grant.id);
            // This review already restricts the grant for at least as long; another review's
            // restriction does not count.
            if (current && isSuspendedAt(current, now) && lastsUntil(current, suspendedUntil)) {
              continue;
            }
            // A suspension of this review whose window has passed, or that would end before the new
            // one (a desk's pickup hold), is superseded by the new one.
            if (current) {
              await this.endSuspensions(trx, organizationId, [current.id], now, decisionId);
            }
            await trx
              .insertInto('access_grant_suspensions')
              .values({
                id: newId(),
                organization_id: organizationId,
                grant_id: grant.id,
                review_id: id,
                restrict_decision_id: decisionId,
                reason: input.note ?? review.reason,
                suspended_at: now,
                suspended_until: suspendedUntil,
                ended_at: null,
                end_decision_id: null,
              })
              .execute();
            toSuspend.push(grant);
          }
          affectedGrantIds = toSuspend.map((g) => g.id);
          if (affectedGrantIds.length > 0) {
            await projectSuspensions(trx, organizationId, affectedGrantIds, now);
            await this.outbox.enqueue(trx, IdentityEvents.accessRestricted, {
              organizationId,
              aggregateType: 'access_review',
              aggregateId: id,
              payload: {
                reviewId: id,
                subjectPersonId: review.subject_person_id,
                grantIds: affectedGrantIds,
                actorPersonIds: [...new Set(toSuspend.map((g) => g.actor_person_id))],
              },
              correlationId,
            });
          }
          break;
        }
        case 'lift': {
          // Ends only this review's suspensions; another review's restriction of the same grant
          // stays in force (§4.6). Explicit grantIds, else the grants actorPersonId holds over the
          // subject (ID-08 fix: naming an actor never lifts another actor's restriction), else all.
          let scope: string[] | null = null;
          if (input.grantIds && input.grantIds.length > 0) {
            scope = input.grantIds;
          } else if (input.actorPersonId) {
            scope = (
              await trx
                .selectFrom('access_grants')
                .select('id')
                .where('organization_id', '=', organizationId)
                .where('subject_person_id', '=', review.subject_person_id)
                .where('actor_person_id', '=', input.actorPersonId)
                .execute()
            ).map((g) => g.id);
          }
          const own = [...(await this.liveSuspensions(trx, organizationId, id, scope)).values()];
          affectedGrantIds = own.map((s) => s.grant_id).sort();
          if (affectedGrantIds.length > 0) {
            await this.lockGrants(trx, organizationId, affectedGrantIds);
            const wasProjected = await this.projectedGrants(trx, organizationId, affectedGrantIds);
            await this.endSuspensions(
              trx,
              organizationId,
              own.map((s) => s.id),
              now,
              decisionId,
            );
            const stillSuspended = await projectSuspensions(
              trx,
              organizationId,
              affectedGrantIds,
              now,
            );
            // A lift is emitted only for a grant that this change restores: it was projected as
            // suspended before and is not now. A grant whose projection an earlier lift or window
            // end already cleared is not announced twice.
            const restored = affectedGrantIds.filter(
              (g) => wasProjected.has(g) && !stillSuspended.has(g),
            );
            if (restored.length > 0) {
              await this.outbox.enqueue(trx, IdentityEvents.accessRestrictionLifted, {
                organizationId,
                aggregateType: 'access_review',
                aggregateId: id,
                payload: {
                  reviewId: id,
                  subjectPersonId: review.subject_person_id,
                  grantIds: restored,
                  cause: 'decision',
                },
                correlationId,
              });
            }
          }
          break;
        }
        case 'escalate':
          status = AccessReviewMachine.next(review.status, 'escalate');
          patch['escalated_at'] = now;
          if (input.ownerRole) patch['owner_role'] = input.ownerRole;
          break;
        case 'decide':
          status = AccessReviewMachine.next(review.status, 'decide');
          patch['decided_at'] = now;
          patch['outcome'] = json(input.outcome ?? { note: input.note ?? null });
          break;
        case 'close':
          // Closing records the end of the review; restrictions stay until lifted explicitly.
          status = AccessReviewMachine.next(review.status, 'close');
          patch['closed_at'] = now;
          if (review.effective_to === null) patch['effective_to'] = now;
          break;
        case 'reassign':
          if (!input.ownerRole && !input.ownerPersonId) {
            throw errors.validation('reassign requires ownerRole or ownerPersonId.');
          }
          if (input.ownerPersonId) {
            const owner = await trx
              .selectFrom('persons')
              .select('id')
              .where('organization_id', '=', organizationId)
              .where('id', '=', input.ownerPersonId)
              .executeTakeFirst();
            if (!owner) throw errors.notFound('person', input.ownerPersonId);
            patch['owner_person_id'] = input.ownerPersonId;
          }
          if (input.ownerRole) patch['owner_role'] = input.ownerRole;
          break;
        case 'note':
          break;
      }

      const sequence =
        Number(
          (
            await trx
              .selectFrom('access_review_decisions')
              .select((eb) => eb.fn.count<number>('id').as('n'))
              .where('review_id', '=', id)
              .executeTakeFirstOrThrow()
          ).n,
        ) + 1;
      try {
        await trx
          .insertInto('access_review_decisions')
          .values({
            id: decisionId,
            organization_id: organizationId,
            review_id: id,
            sequence,
            kind: input.kind,
            decided_by: json(snapshotActor(principal)),
            note: input.note ?? null,
            affected_grant_ids: affectedGrantIds,
            effective_from: now,
            effective_to: input.effectiveTo ? new Date(input.effectiveTo) : null,
            details: json({ actorPersonId: input.actorPersonId ?? null }),
          })
          .execute();
      } catch (error) {
        // Backstop for the row lock: another decision took this sequence number first.
        if (isUniqueViolation(error))
          throw errors.staleRevision(review.revision, review.revision + 1);
        throw error;
      }
      const updated = await trx
        .updateTable('access_reviews')
        .set({ ...patch, status, revision: review.revision + 1 })
        .where('id', '=', id)
        .where('revision', '=', review.revision)
        .executeTakeFirst();
      ensureUpdated(updated.numUpdatedRows, () =>
        errors.staleRevision(review.revision, review.revision + 1),
      );
      await this.audit.record(trx, {
        organizationId,
        actor: principal,
        action: IdentityActions.decideAccessReview.id,
        targetType: 'access_review',
        targetId: id,
        beforeRevision: review.revision,
        afterRevision: review.revision + 1,
        reason: input.reason ?? input.note ?? null,
        correlationId,
        details: { kind: input.kind, status, affectedGrantIds, decisionId },
      });
      if (input.kind === 'decide' || input.kind === 'close') {
        await this.settleOpenedException(
          trx,
          organizationId,
          principal,
          id,
          input.kind,
          correlationId,
        );
      }
      await this.outbox.enqueue(trx, IdentityEvents.accessReviewDecided, {
        organizationId,
        aggregateType: 'access_review',
        aggregateId: id,
        payload: {
          reviewId: id,
          subjectPersonId: review.subject_person_id,
          kind: input.kind,
          status,
        },
        correlationId,
      });
      return this.detail(trx, organizationId, id);
    });
  }

  /**
   * GET /v1/access-reviews (ID-05, SPK-IAM-005, SCR-S-22): reviews by status (default: not
   * closed), owner role and subject, newest first (keyset created_at desc, id desc), each with
   * the decisions its state allows and how many grants it restricts now. Review deciders only.
   */
  async list(
    principal: Principal,
    query: ListAccessReviewsQueryInput,
  ): Promise<Page<AccessReviewSummary>> {
    const organizationId = principal.organizationId;
    if (!organizationId) throw errors.authenticationRequired();
    await this.authorization.require(principal, IdentityActions.readAccessReview, {
      type: 'access_review',
      organizationId,
    });
    let rows = this.db
      .selectFrom('access_reviews')
      .selectAll()
      .where('organization_id', '=', organizationId);
    rows = query.status
      ? rows.where('status', '=', query.status)
      : rows.where('status', '<>', 'closed');
    if (query.ownerRole) rows = rows.where('owner_role', '=', query.ownerRole);
    if (query.subjectPersonId) rows = rows.where('subject_person_id', '=', query.subjectPersonId);
    const cursor = decodeCursor(query.cursor, ListCursor);
    if (cursor) {
      rows = rows.where(
        afterKeyset('access_reviews.created_at', 'access_reviews.id', cursor.c, cursor.id),
      );
    }
    const found = await rows
      .orderBy('created_at', 'desc')
      .orderBy('id', 'desc')
      .limit(query.limit + 1)
      .execute();
    const page = found.slice(0, query.limit);
    const now = this.clock.now();
    const restricted = new Map<string, number>();
    if (page.length > 0) {
      const live = await this.db
        .selectFrom('access_grant_suspensions')
        .select(['review_id', 'grant_id', 'suspended_at', 'suspended_until'])
        .where('organization_id', '=', organizationId)
        .where(
          'review_id',
          'in',
          page.map((r) => r.id),
        )
        .where('ended_at', 'is', null)
        .execute();
      for (const s of live) {
        if (isSuspendedAt(s, now))
          restricted.set(s.review_id, (restricted.get(s.review_id) ?? 0) + 1);
      }
    }
    const names = await displayNamesOf(
      this.db,
      organizationId,
      page.map((r) => r.subject_person_id),
    );
    const last = page[page.length - 1];
    return {
      items: page.map((r) => ({
        id: r.id,
        subjectPersonId: r.subject_person_id,
        subjectDisplayName: names.get(r.subject_person_id) ?? null,
        reason: r.reason,
        ownerRole: r.owner_role,
        ownerPersonId: r.owner_person_id,
        status: r.status,
        effectiveFrom: iso(r.effective_from),
        effectiveTo: isoOrNull(r.effective_to),
        escalatedAt: isoOrNull(r.escalated_at),
        decidedAt: isoOrNull(r.decided_at),
        closedAt: isoOrNull(r.closed_at),
        restrictedGrantCount: restricted.get(r.id) ?? 0,
        allowedDecisions: allowedReviewDecisions(r.status),
        revision: r.revision,
        createdAt: iso(r.created_at),
      })),
      nextCursor:
        found.length > query.limit && last
          ? encodeCursor({
              c: await exactInstantOf(
                this.db,
                'access_reviews',
                'created_at',
                last.id,
                last.created_at,
              ),
              id: last.id,
            })
          : null,
    };
  }

  /**
   * Reviews with a time-bounded restriction whose window has passed and is not yet recorded as
   * ended (ID-08), at most `limit`.
   */
  async reviewsWithElapsedWindows(
    now: Date,
    limit: number,
  ): Promise<Array<{ organizationId: string; reviewId: string }>> {
    const rows = await this.db
      .selectFrom('access_grant_suspensions')
      .select(['organization_id', 'review_id'])
      .distinct()
      .where('ended_at', 'is', null)
      .where('suspended_until', 'is not', null)
      .where('suspended_until', '<=', now)
      .orderBy('organization_id')
      .orderBy('review_id')
      .limit(limit)
      .execute();
    return rows.map((r) => ({ organizationId: r.organization_id, reviewId: r.review_id }));
  }

  /**
   * ID-08 (SPK-IAM-005 temporary restrictions with effective dates, §4.6): authority already stops
   * honouring a suspension at `suspended_until`; this records the end. In one transaction per
   * review it locks the review (skipped while a decision holds it) and its grants in id order, as
   * `decide` does; appends a `lift` decision by the system actor `identity.restriction_window`
   * with the note 'restriction window ended'; ends each elapsed suspension at its own
   * `suspended_until` (the append-only guard allows one end); re-projects the grants; and emits
   * identity.access_restriction_lifted (cause `window_ended`) for the grants no other review still
   * suspends, plus identity.access_review_decided `lift`. The review's status is unchanged; its
   * revision moves because its decision history did. Returns false when nothing was recorded.
   */
  async endElapsedWindows(organizationId: string, reviewId: string, now: Date): Promise<boolean> {
    const principal = systemPrincipal(organizationId, RESTRICTION_WINDOW_ACTOR);
    return runInTransaction(this.uow, async ({ trx }) => {
      const review = await trx
        .selectFrom('access_reviews')
        .selectAll()
        .where('organization_id', '=', organizationId)
        .where('id', '=', reviewId)
        .forUpdate()
        .skipLocked()
        .executeTakeFirst();
      if (!review) return false;
      const due = await trx
        .selectFrom('access_grant_suspensions')
        .select(['id', 'grant_id', 'suspended_until'])
        .where('organization_id', '=', organizationId)
        .where('review_id', '=', reviewId)
        .where('ended_at', 'is', null)
        .where('suspended_until', 'is not', null)
        .where('suspended_until', '<=', now)
        .orderBy('grant_id')
        .execute();
      if (due.length === 0) return false;
      const grantIds = [...new Set(due.map((d) => d.grant_id))].sort();
      await this.lockGrants(trx, organizationId, grantIds);
      const wasProjected = await this.projectedGrants(trx, organizationId, grantIds);
      const decisionId = newId();
      for (const suspension of due) {
        await trx
          .updateTable('access_grant_suspensions')
          .set({ ended_at: suspension.suspended_until, end_decision_id: decisionId })
          .where('organization_id', '=', organizationId)
          .where('id', '=', suspension.id)
          .where('ended_at', 'is', null)
          .execute();
      }
      const stillSuspended = await projectSuspensions(trx, organizationId, grantIds, now);
      // Only grants this window end restores (projected before, not now) are announced, so two
      // elapsed reviews of one grant produce one identity.access_restriction_lifted.
      const restored = grantIds.filter((g) => wasProjected.has(g) && !stillSuspended.has(g));
      const windowEnd = new Date(
        Math.min(...due.map((d) => new Date(d.suspended_until as Date).getTime())),
      );
      const sequence =
        Number(
          (
            await trx
              .selectFrom('access_review_decisions')
              .select((eb) => eb.fn.count<number>('id').as('n'))
              .where('review_id', '=', reviewId)
              .executeTakeFirstOrThrow()
          ).n,
        ) + 1;
      await trx
        .insertInto('access_review_decisions')
        .values({
          id: decisionId,
          organization_id: organizationId,
          review_id: reviewId,
          sequence,
          kind: 'lift',
          decided_by: json(snapshotActor(principal)),
          note: 'restriction window ended',
          affected_grant_ids: grantIds,
          effective_from: windowEnd,
          effective_to: null,
          details: json({
            cause: 'window_ended',
            windows: due.map((d) => ({
              suspensionId: d.id,
              grantId: d.grant_id,
              endedAt: iso(d.suspended_until as Date),
            })),
            stillSuspendedByAnotherReview: grantIds.filter((g) => stillSuspended.has(g)),
          }),
        })
        .execute();
      const updated = await trx
        .updateTable('access_reviews')
        .set({ revision: review.revision + 1 })
        .where('organization_id', '=', organizationId)
        .where('id', '=', reviewId)
        .where('revision', '=', review.revision)
        .executeTakeFirst();
      ensureUpdated(updated.numUpdatedRows, () =>
        errors.staleRevision(review.revision, review.revision + 1),
      );
      await this.audit.record(trx, {
        organizationId,
        actor: principal,
        action: IdentityActions.endRestrictionWindow.id,
        targetType: 'access_review',
        targetId: reviewId,
        beforeRevision: review.revision,
        afterRevision: review.revision + 1,
        details: { decisionId, affectedGrantIds: grantIds, restoredGrantIds: restored },
      });
      if (restored.length > 0) {
        await this.outbox.enqueue(trx, IdentityEvents.accessRestrictionLifted, {
          organizationId,
          aggregateType: 'access_review',
          aggregateId: reviewId,
          payload: {
            reviewId,
            subjectPersonId: review.subject_person_id,
            grantIds: restored,
            cause: 'window_ended',
          },
        });
      }
      await this.outbox.enqueue(trx, IdentityEvents.accessReviewDecided, {
        organizationId,
        aggregateType: 'access_review',
        aggregateId: reviewId,
        payload: {
          reviewId,
          subjectPersonId: review.subject_person_id,
          kind: 'lift',
          status: review.status,
        },
      });
      return true;
    });
  }

  private async targetGrants(
    trx: Trx,
    organizationId: string,
    subjectPersonId: string,
    input: AccessReviewDecisionInput,
  ) {
    if (input.grantIds && input.grantIds.length > 0) {
      const rows = await trx
        .selectFrom('access_grants')
        .selectAll()
        .where('organization_id', '=', organizationId)
        .where('subject_person_id', '=', subjectPersonId)
        .where('id', 'in', input.grantIds)
        .orderBy('id')
        .forUpdate()
        .execute();
      if (rows.length !== new Set(input.grantIds).size) {
        throw errors.validation('Every grantId must be a grant over the reviewed person.');
      }
      return rows;
    }
    if (input.actorPersonId) {
      return trx
        .selectFrom('access_grants')
        .selectAll()
        .where('organization_id', '=', organizationId)
        .where('subject_person_id', '=', subjectPersonId)
        .where('actor_person_id', '=', input.actorPersonId)
        .orderBy('id')
        .forUpdate()
        .execute();
    }
    throw errors.validation('restrict requires grantIds or actorPersonId.');
  }

  /** Row locks on the grants, always taken in id order so two reviews never deadlock. */
  private async lockGrants(trx: Trx, organizationId: string, grantIds: string[]): Promise<void> {
    await trx
      .selectFrom('access_grants')
      .select('id')
      .where('organization_id', '=', organizationId)
      .where('id', 'in', grantIds)
      .orderBy('id')
      .forUpdate()
      .execute();
  }

  /** The review's unended suspensions by grant (at most one per grant: migration 0103 index). */
  private async liveSuspensions(
    trx: Trx,
    organizationId: string,
    reviewId: string,
    grantIds: string[] | null,
  ): Promise<Map<string, LiveSuspension>> {
    if (grantIds !== null && grantIds.length === 0) return new Map();
    let query = trx
      .selectFrom('access_grant_suspensions')
      .select(['id', 'grant_id', 'suspended_at', 'suspended_until'])
      .where('organization_id', '=', organizationId)
      .where('review_id', '=', reviewId)
      .where('ended_at', 'is', null);
    if (grantIds !== null) query = query.where('grant_id', 'in', grantIds);
    const rows = await query.orderBy('grant_id').execute();
    return new Map(rows.map((r) => [r.grant_id, r]));
  }

  private async endSuspensions(
    trx: Trx,
    organizationId: string,
    suspensionIds: string[],
    now: Date,
    decisionId: string,
  ): Promise<void> {
    await trx
      .updateTable('access_grant_suspensions')
      .set({ ended_at: now, end_decision_id: decisionId })
      .where('organization_id', '=', organizationId)
      .where('id', 'in', suspensionIds)
      .where('ended_at', 'is', null)
      .execute();
  }

  /** The grants whose projection currently records a suspension (read under the grant locks). */
  private async projectedGrants(
    trx: Trx,
    organizationId: string,
    grantIds: string[],
  ): Promise<Set<string>> {
    if (grantIds.length === 0) return new Set();
    const rows = await trx
      .selectFrom('access_grants')
      .select('id')
      .where('organization_id', '=', organizationId)
      .where('id', 'in', grantIds)
      .where('suspended_at', 'is not', null)
      .execute();
    return new Set(rows.map((r) => r.id));
  }

  async detail(db: Db | Trx, organizationId: string, id: string): Promise<AccessReview> {
    const row = await db
      .selectFrom('access_reviews')
      .selectAll()
      .where('organization_id', '=', organizationId)
      .where('id', '=', id)
      .executeTakeFirst();
    if (!row) throw errors.protectedNotFound('access_review');
    const decisions = await db
      .selectFrom('access_review_decisions')
      .selectAll()
      .where('organization_id', '=', organizationId)
      .where('review_id', '=', id)
      .orderBy('sequence')
      .execute();
    return toAccessReview(row, decisions);
  }
}
