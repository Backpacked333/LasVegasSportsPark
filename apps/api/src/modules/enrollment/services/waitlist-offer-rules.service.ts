import { Inject, Injectable } from '@nestjs/common';
import {
  errors,
  type ExtendWaitlistOfferInput,
  type Principal,
  type UpdateWaitlistSettingsInput,
  type WaitlistOffer,
  type WaitlistSettings,
} from '@sportspark/contracts';
import type { Db } from '@sportspark/db';
import {
  assertExpectedRevision,
  AuditWriter,
  AuthorizationService,
  CapabilityService,
  CLOCK,
  DATABASE,
  Outbox,
  UnitOfWork,
  type Clock,
  type Trx,
} from '../../../kernel';
import { EnrollmentActions } from '../enrollment.actions';
import { EnrollmentEvents } from '../enrollment.events';
import { hiddenFrom, minutesFrom, organizationOf, toWaitlistOffer } from '../enrollment.shared';
import { CapacityService } from './capacity.service';
import { EnrollmentFacilityScope } from './facility-scope';
import { RegistrationEvaluator } from './registration-evaluator';
import { WaitlistService } from './waitlist.service';

/** The capability every rule of this service sits behind (PA-19, DEC-121). */
const RULES = 'waitlist_offer_rules' as const;

type Reader = Db | Trx;

/**
 * Waitlist offer rules (PA-19 part 1, SPK-REG-013, DEC-121; handoff S 2c). Proposed behaviour
 * behind the `waitlist_offer_rules` capability switch; with the switch off the waitlist behaves
 * exactly as SPK-REG-008 has it (offers last the policy's window and a freed place is offered to
 * the next family by itself).
 *
 * - **Extend**: staff give an offer in flight more time, by a step the policy allows and within
 *   its count and total limits. The offer keeps its place: its holds move to the new expiry in the
 *   same unit of work (`CapacityService.reassignHold`, which also sets the new expiry timer; the
 *   earlier timer finds the hold not yet due and does nothing). The family is told ("More time to
 *   decide") through the notice pipeline (`enrollment.notify_waitlist_offer_extended`).
 * - **Offer the next family by itself**: a per-organization setting only a general manager or
 *   system administrator changes. It is on unless they turn it off. Off pauses offer generation
 *   (`enrollment.offer_waitlist`): a freed place then waits, still closed to anyone who did not
 *   queue (`waitlistFirst`), until staff offer it (`POST /v1/waitlist-entries/{id}/offer`).
 *   Turning it on again, or switching the capability off while it is paused, offers every free
 *   place with someone waiting through the same handler, in the queue's order.
 */
@Injectable()
export class WaitlistOfferRulesService {
  constructor(
    @Inject(DATABASE) private readonly db: Db,
    @Inject(CLOCK) private readonly clock: Clock,
    private readonly uow: UnitOfWork,
    private readonly authorization: AuthorizationService,
    private readonly audit: AuditWriter,
    private readonly outbox: Outbox,
    private readonly capabilities: CapabilityService,
    private readonly capacity: CapacityService,
    private readonly scope: EnrollmentFacilityScope,
    private readonly evaluator: RegistrationEvaluator,
    private readonly waitlist: WaitlistService,
  ) {}

  // -------------------------------------------------------------------------------------------
  // Extend
  // -------------------------------------------------------------------------------------------

  /**
   * SPK-REG-013: give an offer in flight more time. Refused when the switch is off
   * (CAPABILITY_DISABLED), the offer is no longer open (INVALID_TRANSITION), it has already run
   * out (CAPACITY_UNAVAILABLE: its place is on its way to the next family), the step is not one
   * the policy allows (VALIDATION_FAILED `EXTENSION_STEP_NOT_ALLOWED`) or a limit is reached
   * (RESOURCE_CONFLICT `OFFER_EXTENSION_LIMIT`).
   */
  async extend(
    principal: Principal,
    offerId: string,
    input: ExtendWaitlistOfferInput,
    correlationId: string | null,
  ): Promise<WaitlistOffer> {
    const organizationId = organizationOf(principal);
    return this.uow.run(async ({ trx }) => {
      const found = await this.waitlist.loadOffer(trx, organizationId, offerId);
      if (!found) throw errors.protectedNotFound('waitlist_offer');
      const entry = await this.waitlist.loadEntry(trx, organizationId, found.waitlist_entry_id);
      if (!entry) throw errors.protectedNotFound('waitlist_offer');
      const facilityId = await this.scope.facilityOf(organizationId, entry.offering_id, trx);
      await this.authorization.require(principal, EnrollmentActions.extendWaitlistOffer, {
        type: 'waitlist_offer',
        id: offerId,
        organizationId,
        facilityId,
        subjectPersonIds: [entry.participant_person_id],
        protected: await hiddenFrom(
          this.authorization,
          principal,
          EnrollmentActions.readWaitlist,
          {
            type: 'waitlist_offer',
            id: offerId,
            organizationId,
            subjectPersonIds: [entry.participant_person_id],
          },
          facilityId,
        ),
      });
      await this.capabilities.require(organizationId, RULES, trx);
      // Pools first in id order (as holds and offer generation take them), then the offer.
      await this.capacity.lockOfferingPools(trx, organizationId, entry.offering_id);
      const offer = await this.waitlist.loadOffer(trx, organizationId, offerId, true);
      if (!offer) throw errors.protectedNotFound('waitlist_offer');
      assertExpectedRevision(input.expectedRevision, offer.revision);
      if (offer.status !== 'offered') {
        throw errors.invalidTransition('WaitlistOffer', offer.status, 'extend');
      }
      const now = this.clock.now();
      const previous = new Date(offer.expires_at);
      if (previous.getTime() <= now.getTime()) {
        throw errors.capacityUnavailable('This offer has run out; its place was released.', {
          offerId,
          expiresAt: previous.toISOString(),
        });
      }
      const policy = this.evaluator.configuration.waitlistOfferExtension;
      if (!policy.stepsHours.includes(input.hours)) {
        throw errors.validation(
          `An offer can be extended by ${policy.stepsHours.map((h) => `${h} h`).join(' or ')}.`,
          { code: 'EXTENSION_STEP_NOT_ALLOWED', stepsHours: [...policy.stepsHours] },
        );
      }
      const minutes = input.hours * 60;
      if (
        offer.extension_count >= policy.maxExtensions ||
        offer.extended_minutes + minutes > policy.maxTotalHours * 60
      ) {
        throw errors.resourceConflict(
          `This offer has had all the extra time the policy allows (${policy.maxExtensions} extensions, ${policy.maxTotalHours} h in all).`,
          {
            code: 'OFFER_EXTENSION_LIMIT',
            extensionCount: offer.extension_count,
            extendedMinutes: offer.extended_minutes,
            maxExtensions: policy.maxExtensions,
            maxTotalHours: policy.maxTotalHours,
          },
        );
      }
      const expiresAt = minutesFrom(previous, minutes);
      // Every place the offer reserves moves with it; a hold that already ended refuses the lot.
      const holds = await this.capacity.holdsOfOwner(
        trx,
        organizationId,
        'waitlist_offer',
        offerId,
      );
      if (holds.length === 0 || holds.some((h) => h.status !== 'active')) {
        throw errors.capacityUnavailable('The place of this offer is no longer reserved.', {
          offerId,
        });
      }
      for (const hold of holds) {
        await this.capacity.reassignHold(
          trx,
          organizationId,
          hold.id,
          { ownerKind: 'waitlist_offer', ownerId: offerId, basketId: hold.basket_id },
          expiresAt,
          correlationId,
        );
      }
      await trx
        .updateTable('waitlist_offers')
        .set({
          expires_at: expiresAt,
          extension_count: offer.extension_count + 1,
          extended_minutes: offer.extended_minutes + minutes,
          revision: offer.revision + 1,
        })
        .where('organization_id', '=', organizationId)
        .where('id', '=', offerId)
        .where('revision', '=', offer.revision)
        .where('status', '=', 'offered')
        .execute();
      await this.audit.record(trx, {
        organizationId,
        actor: principal,
        action: 'enrollment.extend_waitlist_offer',
        targetType: 'waitlist_offer',
        targetId: offerId,
        beforeRevision: offer.revision,
        afterRevision: offer.revision + 1,
        reason: input.reason ?? null,
        correlationId,
        details: {
          policyReferences: input.policyReferences ?? [],
          waitlistEntryId: entry.id,
          hours: input.hours,
          previousExpiresAt: previous.toISOString(),
          expiresAt: expiresAt.toISOString(),
          extensionCount: offer.extension_count + 1,
        },
      });
      await this.outbox.enqueue(trx, EnrollmentEvents.waitlistOfferExtended, {
        organizationId,
        aggregateType: 'waitlist_offer',
        aggregateId: offerId,
        correlationId,
        payload: {
          organizationId,
          offerId,
          waitlistEntryId: entry.id,
          participantPersonId: entry.participant_person_id,
          hours: input.hours,
          previousExpiresAt: previous.toISOString(),
          expiresAt: expiresAt.toISOString(),
        },
      });
      const after = await this.waitlist.loadOffer(trx, organizationId, offerId);
      if (!after) throw errors.internal('waitlist offer vanished');
      return toWaitlistOffer(after);
    });
  }

  // -------------------------------------------------------------------------------------------
  // The per-organization setting
  // -------------------------------------------------------------------------------------------

  private async stored(db: Reader, organizationId: string, forUpdate = false) {
    let q = db
      .selectFrom('waitlist_settings')
      .selectAll()
      .where('organization_id', '=', organizationId);
    if (forUpdate) q = q.forUpdate();
    return q.executeTakeFirst();
  }

  /**
   * Whether a freed place is offered to the next family by itself. Always true while the switch
   * is off or no one chose otherwise: that is SPK-REG-008's own behaviour.
   */
  async automaticOffers(db: Reader, organizationId: string): Promise<boolean> {
    const row = await this.stored(db, organizationId);
    if (!row || row.auto_offer_next) return true;
    return !(await this.capabilities.isEnabled(organizationId, RULES, db));
  }

  private async view(
    db: Reader,
    principal: Principal,
    organizationId: string,
  ): Promise<WaitlistSettings> {
    const row = await this.stored(db, organizationId);
    const rulesEnabled = await this.capabilities.isEnabled(organizationId, RULES, db);
    const storedAutoOfferNext = row?.auto_offer_next ?? true;
    const policy = this.evaluator.configuration;
    const mayChange = await this.authorization.decide(
      principal,
      EnrollmentActions.changeWaitlistSettings,
      { type: 'waitlist_settings', organizationId },
    );
    return {
      autoOfferNext: storedAutoOfferNext || !rulesEnabled,
      storedAutoOfferNext,
      rulesEnabled,
      canChange: rulesEnabled && mayChange.allowed,
      offerHours: policy.waitlistOfferHours,
      extension: {
        stepsHours: [...policy.waitlistOfferExtension.stepsHours],
        maxExtensions: policy.waitlistOfferExtension.maxExtensions,
        maxTotalHours: policy.waitlistOfferExtension.maxTotalHours,
      },
      changedAt: row ? new Date(row.changed_at).toISOString() : null,
      revision: row?.revision ?? 0,
    };
  }

  /** Staff read the setting, the offer window and the extension limits (reads stay open). */
  async read(principal: Principal): Promise<WaitlistSettings> {
    const organizationId = organizationOf(principal);
    await this.authorization.require(principal, EnrollmentActions.readWaitlistSettings, {
      type: 'waitlist_settings',
      organizationId,
    });
    return this.view(this.db, principal, organizationId);
  }

  /**
   * SPK-REG-013: turn offering the next family by itself on or off. Choosing what already applies
   * changes nothing (replay-safe). Turning it on offers every free place someone waits for.
   */
  async change(
    principal: Principal,
    input: UpdateWaitlistSettingsInput,
    correlationId: string | null,
  ): Promise<WaitlistSettings> {
    const organizationId = organizationOf(principal);
    return this.uow.run(async ({ trx }) => {
      await this.authorization.require(principal, EnrollmentActions.changeWaitlistSettings, {
        type: 'waitlist_settings',
        organizationId,
      });
      await this.capabilities.require(organizationId, RULES, trx);
      const now = this.clock.now();
      // The row is created on first use so the choice is serialized on it.
      await trx
        .insertInto('waitlist_settings')
        .values({ organization_id: organizationId, auto_offer_next: true, changed_at: now })
        .onConflict((oc) => oc.column('organization_id').doNothing())
        .execute();
      const row = await this.stored(trx, organizationId, true);
      if (!row) throw errors.internal('waitlist settings vanished');
      assertExpectedRevision(input.expectedRevision, row.revision);
      if (row.auto_offer_next === input.autoOfferNext) {
        return this.view(trx, principal, organizationId);
      }
      await trx
        .updateTable('waitlist_settings')
        .set({
          auto_offer_next: input.autoOfferNext,
          changed_at: now,
          revision: row.revision + 1,
        })
        .where('organization_id', '=', organizationId)
        .where('revision', '=', row.revision)
        .execute();
      await this.audit.record(trx, {
        organizationId,
        actor: principal,
        action: 'enrollment.change_waitlist_settings',
        targetType: 'waitlist_settings',
        targetId: organizationId,
        beforeRevision: row.revision,
        afterRevision: row.revision + 1,
        reason: input.reason,
        correlationId,
        details: {
          policyReferences: input.policyReferences ?? [],
          autoOfferNext: { from: row.auto_offer_next, to: input.autoOfferNext },
        },
      });
      await this.outbox.enqueue(trx, EnrollmentEvents.waitlistSettingsChanged, {
        organizationId,
        aggregateType: 'waitlist_settings',
        aggregateId: organizationId,
        correlationId,
        payload: { organizationId, autoOfferNext: input.autoOfferNext },
      });
      if (input.autoOfferNext) {
        await this.waitlist.resumeAllQueues(
          trx,
          organizationId,
          'auto_offer_resumed',
          correlationId,
        );
      }
      return this.view(trx, principal, organizationId);
    });
  }

  /**
   * Follow-up of `core.capability_changed` for this capability. Switched off while offers were
   * paused, the pause no longer applies (SPK-REG-008 as it always was), so the free places are
   * offered. Replay-safe: a pool with no free place, or no one waiting, is left.
   */
  async onCapabilityChanged(
    trx: Trx,
    organizationId: string,
    enabled: boolean,
    correlationId: string | null,
  ): Promise<void> {
    if (enabled) return;
    const row = await this.stored(trx, organizationId);
    if (!row || row.auto_offer_next) return;
    await this.waitlist.resumeAllQueues(trx, organizationId, 'capability_disabled', correlationId);
  }
}
