/**
 * Undoing a plan chosen at pay time whose first charge failed (SPK-PAY-018, **Proposed** amendment
 * PA-16; SPK-PAY-007 for the outcome it waits for).
 *
 * Choosing a plan cancels the fee and charges the first installment after the transaction. When
 * that charge ends `failed` or `canceled` (a decline at once, a challenge the payer abandoned, or
 * an `unknown` outcome that reconciliation settles as not charged), nothing was paid and the payer
 * never got what they chose: a plan whose first part is paid. Left alone the plan would stay
 * `active` for ever: the worker never collects a first installment and skips the later ones while
 * it is unpaid, and the saved card could not be removed.
 *
 * So, in the unit of work that records the charge as failed:
 * - the plan is canceled with its installments, and each installment's obligation is canceled
 *   with its posting reversed;
 * - the fee the plan replaced is owed again: a new obligation for the same debtor, payer, source,
 *   description, amount, currency and due date (the replaced one stays canceled, as a fact; the
 *   partial unique index on an obligation's source leaves room for exactly one live fee);
 * - the undo is audited on the plan and announced (`finance.installment_plan_undone`).
 * The payer is back where they started: the fee can be paid in full, with another card, or put on
 * a new plan. The saved card is free to be removed again (no active plan names it).
 *
 * `unknown` undoes nothing: the plan stands, nothing more is charged (the later installments wait
 * for the first), and whichever evidence settles the charge decides: `succeeded` pays the first
 * installment and the plan runs on; `failed` or `canceled` arrives here.
 *
 * Money already on the plan is never undone. If a later installment was paid or part paid, or a
 * charge of one is on its way (the payer may pay any installment early while the first charge is
 * unknown), the plan is kept and the finance operator is given the decision
 * (`finance.pay_time_plan_first_charge_failed`); the first installment stays an open fee the
 * payer can pay with another method.
 */
import { Inject, Injectable } from '@nestjs/common';
import { errors } from '@sportspark/contracts';
import {
  AuditWriter,
  CLOCK,
  OperationalExceptions,
  Outbox,
  type Clock,
  type Trx,
} from '../../../kernel';
import { FinanceEvents } from '../finance.events';
import { LIVE_ATTEMPT_STATES, financeSystem, type PaymentAttemptRow } from '../finance.shared';
import { InstallmentMachine, InstallmentPlanMachine } from '../finance.state-machines';
import { MoneyFacts } from './money-facts.service';

/** Why an installment's obligation was canceled when its plan was undone. */
export const PLAN_FIRST_CHARGE_FAILED = 'installment_plan_first_charge_failed';

export type PayTimePlanUndoOutcome =
  | { outcome: 'not_applicable' }
  | { outcome: 'kept_for_review'; planId: string }
  | { outcome: 'undone'; planId: string; restoredObligationId: string };

@Injectable()
export class PayTimePlanUndo {
  constructor(
    @Inject(CLOCK) private readonly clock: Clock,
    private readonly facts: MoneyFacts,
    private readonly audit: AuditWriter,
    private readonly outbox: Outbox,
    private readonly exceptions: OperationalExceptions,
  ) {}

  /**
   * Called with the attempt just recorded as `failed` or `canceled`, inside that unit of work.
   * Replay-safe: a plan that is no longer `active` is left as it is.
   *
   * Lock order (MONEY-07): the plan's obligations, then its installments, then the plan, the
   * order a capture and a collection take them in.
   */
  async onPaymentFailed(
    trx: Trx,
    attempt: PaymentAttemptRow,
    correlationId: string | null,
  ): Promise<PayTimePlanUndoOutcome> {
    const none = { outcome: 'not_applicable' } as const;
    if (attempt.purpose !== 'obligation' || !attempt.obligation_id) return none;
    const organizationId = attempt.organization_id;
    const paid = await this.facts.loadObligation(trx, organizationId, attempt.obligation_id);
    if (!paid || paid.source_kind !== 'installment' || !paid.installment_plan_id) return none;
    const planId = paid.installment_plan_id;
    const known = await trx
      .selectFrom('installment_plans')
      .select(['order_id', 'source_obligation_id'])
      .where('organization_id', '=', organizationId)
      .where('id', '=', planId)
      .executeTakeFirst();
    // Only a plan chosen at pay time: an order's plan is ended by its checkout (abort, compensation).
    if (!known || known.order_id !== null || known.source_obligation_id === null) return none;

    const obligations = await trx
      .selectFrom('obligations')
      .selectAll()
      .where('organization_id', '=', organizationId)
      .where('installment_plan_id', '=', planId)
      .orderBy('due_at')
      .orderBy('id')
      .forUpdate()
      .execute();
    const installments = await trx
      .selectFrom('installments')
      .selectAll()
      .where('organization_id', '=', organizationId)
      .where('plan_id', '=', planId)
      .orderBy('sequence')
      .forUpdate()
      .execute();
    const plan = await trx
      .selectFrom('installment_plans')
      .selectAll()
      .where('organization_id', '=', organizationId)
      .where('id', '=', planId)
      .forUpdate()
      .executeTakeFirstOrThrow();
    if (plan.status !== 'active' || !plan.source_obligation_id) return none;
    const first = installments.find((i) => i.sequence === 1);
    // A failed payment of a later installment is an ordinary failed payment of an open fee.
    if (!first || first.obligation_id !== attempt.obligation_id) return none;
    // The first installment was paid another way while this charge was unsettled: the plan runs.
    if (first.status === 'paid') return none;

    const live = await trx
      .selectFrom('payment_attempts')
      .select('id')
      .where('organization_id', '=', organizationId)
      .where(
        'obligation_id',
        'in',
        obligations.map((o) => o.id),
      )
      .where('status', 'in', [...LIVE_ATTEMPT_STATES])
      .executeTakeFirst();
    const untouched =
      !live &&
      obligations.every((o) => o.status === 'open' && o.allocated_minor === 0) &&
      installments.every((i) => InstallmentMachine.can(i.status, 'cancel'));
    if (!untouched) {
      await this.exceptions.raise(trx, {
        organizationId,
        category: 'finance.pay_time_plan_first_charge_failed',
        severity: 'high',
        title:
          'The first charge of an installment plan failed after money was received on the plan; decide with the payer what is still owed',
        affectedType: 'installment_plan',
        affectedId: plan.id,
        ownerQueue: 'finance_operator',
        dedupeKey: `pay-time-plan-first-charge-failed:${plan.id}`,
        details: {
          paymentAttemptId: attempt.id,
          failureReason: attempt.failure_reason,
          firstInstallmentId: first.id,
          firstObligationId: first.obligation_id,
          sourceObligationId: plan.source_obligation_id,
          paymentInProgress: live !== undefined,
          correlationId,
        },
      });
      return { outcome: 'kept_for_review', planId: plan.id };
    }

    const now = this.clock.now();
    const actor = financeSystem(organizationId, 'finance.pay_time_plans');
    await trx
      .updateTable('installment_plans')
      .set({
        status: InstallmentPlanMachine.next(plan.status, 'cancel'),
        canceled_at: now,
        revision: plan.revision + 1,
      })
      .where('organization_id', '=', organizationId)
      .where('id', '=', plan.id)
      .where('revision', '=', plan.revision)
      .execute();
    for (const installment of installments) {
      await trx
        .updateTable('installments')
        .set({
          status: InstallmentMachine.next(installment.status, 'cancel'),
          next_retry_at: null,
          revision: installment.revision + 1,
        })
        .where('organization_id', '=', organizationId)
        .where('id', '=', installment.id)
        .execute();
    }
    for (const obligation of obligations) {
      await this.facts.cancelObligation(
        trx,
        obligation,
        PLAN_FIRST_CHARGE_FAILED,
        actor,
        correlationId,
      );
    }

    const source = await this.facts.loadObligation(trx, organizationId, plan.source_obligation_id);
    if (!source) throw errors.internal('the fee an installment plan replaced is missing');
    // The fee is owed again. Its source may already carry a live fee (whoever bills the source
    // billed it again while the plan stood): then that one is the fee, and none is added.
    const standing =
      source.source_id === null
        ? undefined
        : await trx
            .selectFrom('obligations')
            .select('id')
            .where('organization_id', '=', organizationId)
            .where('source_kind', '=', source.source_kind)
            .where('source_id', '=', source.source_id)
            .where('debtor_person_id', '=', source.debtor_person_id)
            .where('status', '<>', 'canceled')
            .executeTakeFirst();
    const restoredObligationId =
      standing?.id ??
      (
        await this.facts.createObligation(trx, {
          organizationId,
          debtorKind: source.debtor_kind,
          debtorPersonId: source.debtor_person_id,
          debtorTeamEntryId: source.debtor_team_entry_id,
          mode: source.mode,
          responsiblePayerPersonId: source.responsible_payer_person_id,
          sourceKind: source.source_kind,
          sourceId: source.source_id,
          orderId: source.order_id,
          installmentPlanId: null,
          description: source.description,
          amountMinor: source.amount_minor,
          currency: source.currency,
          dueAt: new Date(source.due_at),
          actor,
          correlationId,
        })
      ).id;

    await this.audit.record(trx, {
      organizationId,
      actor,
      action: 'finance.undo_installment_plan',
      targetType: 'installment_plan',
      targetId: plan.id,
      beforeRevision: plan.revision,
      afterRevision: plan.revision + 1,
      reason: 'The first charge of the plan failed; the fee it replaced is owed again',
      correlationId,
      details: {
        paymentAttemptId: attempt.id,
        paymentStatus: attempt.status,
        failureReason: attempt.failure_reason,
        sourceObligationId: source.id,
        restoredObligationId,
        feeAlreadyStanding: standing !== undefined,
        canceledInstallmentIds: installments.map((i) => i.id),
        canceledObligationIds: obligations.map((o) => o.id),
        paymentMethodId: plan.payment_method_id,
        totalMinor: plan.total_minor,
        currency: plan.currency,
      },
    });
    await this.outbox.enqueue(trx, FinanceEvents.installmentPlanUndone, {
      organizationId,
      aggregateType: 'installment_plan',
      aggregateId: plan.id,
      correlationId,
      payload: {
        organizationId,
        planId: plan.id,
        sourceObligationId: source.id,
        restoredObligationId,
        payerPersonId: plan.payer_person_id,
        paymentAttemptId: attempt.id,
      },
    });
    return { outcome: 'undone', planId: plan.id, restoredObligationId };
  }
}
