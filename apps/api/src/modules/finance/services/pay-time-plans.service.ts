/**
 * An installment plan the payer chooses when paying a fee, and managing a plan (SPK-PAY-018,
 * **Proposed** amendment PA-16; capability `pay_time_installments`, DEC-117; redesign handoff
 * M 2b "Pay in full / 3 × $40", M 4a "Manage plan").
 *
 * - **Where it is offered.** An open individual fee of a person, not part of an order (an order's
 *   plan is chosen at its checkout), not itself an installment, with nothing paid and no payment
 *   in progress, while the installment policy (POL-016, DEC-008) is enabled. The count and the
 *   interval are that policy's; the amounts are the fee split by the same rule as at checkout. No
 *   amount or date is accepted from a client.
 * - **Choosing.** One transaction cancels the fee (its posting reversed), creates the plan on one
 *   of the payer's own saved methods (SPK-PAY-017) with the later charges explicitly authorized,
 *   one obligation and one installment per step, and the payment attempt of the first step. The
 *   provider is called after the transaction. A first charge that fails for good (a decline, or
 *   an unknown outcome settled as not charged) undoes the plan in the unit of work that records
 *   the failure: the plan and its installments are canceled and the fee is owed again in full
 *   (`PayTimePlanUndo`); an unknown outcome undoes nothing until evidence settles it. The plan's
 *   unique index on the replaced fee and the command's idempotency key make a repeated choice
 *   impossible.
 * - **Later installments** are collected by the existing worker (`InstallmentsService.collectDue`)
 *   from the saved method, only once the first installment was paid; a failure follows the
 *   existing path (retry policy, the payer's notice, the finance operator's exception).
 * - **Managing.** The payer lists their plans, moves a plan to another of their saved methods, and
 *   pays any installment early through the ordinary pay command.
 */
import { Inject, Injectable } from '@nestjs/common';
import {
  allocate,
  errors,
  money,
  newId,
  type ChangePlanPaymentMethodInput,
  type ChooseInstallmentPlanInput,
  type ChosenInstallmentPlan,
  type InstallmentOption,
  type InstallmentOptionReason,
  type InstallmentOptions,
  type InstallmentPlan,
  type MyInstallmentPlanList,
  type MyInstallmentPlansQuery,
  type Principal,
} from '@sportspark/contracts';
import { json, type Db, type PaymentStartedFrom } from '@sportspark/db';
import {
  AuditWriter,
  AuthorizationService,
  CLOCK,
  CapabilityService,
  DATABASE,
  Outbox,
  RecoveryMode,
  UnitOfWork,
  assertExpectedRevision,
  snapshotActor,
  type Clock,
  type Trx,
} from '../../../kernel';
import { FinanceActions } from '../finance.actions';
import { FinanceEvents } from '../finance.events';
import { FINANCE_POLICY_CONFIG, type FinancePolicyConfig } from '../finance.policy';
import {
  daysFrom,
  organizationOf,
  refuseDuringRecovery,
  type InstallmentPlanRow,
  type Reader,
} from '../finance.shared';
import { FinanceCustomerScope } from './customer-scope';
import { FinancePolicyResolver, type ResolvedFinancePolicy } from './finance-policy.resolver';
import { InstallmentsService } from './installments.service';
import { MoneyFacts, type ObligationRow } from './money-facts.service';
import { ObligationsService } from './obligations.service';
import { PaymentMethodsService } from './payment-methods.service';
import { PaymentsService } from './payments.service';

const CAPABILITY = 'pay_time_installments' as const;

/** Why the fee was replaced, recorded on the canceled obligation. */
export const REPLACED_BY_PLAN = 'replaced_by_installment_plan';

interface Evaluation {
  reason: InstallmentOptionReason | null;
  option: InstallmentOption | null;
  policy: ResolvedFinancePolicy | null;
}

@Injectable()
export class PayTimePlansService {
  constructor(
    @Inject(DATABASE) private readonly db: Db,
    @Inject(CLOCK) private readonly clock: Clock,
    @Inject(FINANCE_POLICY_CONFIG) private readonly config: FinancePolicyConfig,
    private readonly uow: UnitOfWork,
    private readonly authorization: AuthorizationService,
    private readonly audit: AuditWriter,
    private readonly outbox: Outbox,
    private readonly capabilities: CapabilityService,
    private readonly recovery: RecoveryMode,
    private readonly facts: MoneyFacts,
    private readonly payments: PaymentsService,
    private readonly policy: FinancePolicyResolver,
    private readonly methods: PaymentMethodsService,
    private readonly obligations: ObligationsService,
    private readonly installments: InstallmentsService,
    private readonly scope: FinanceCustomerScope,
  ) {}

  /** The same target as paying the fee: who may pay it may ask how, and may choose a plan. */
  private async payTarget(db: Reader, obligation: ObligationRow) {
    const subject =
      obligation.mode === 'individual'
        ? obligation.debtor_person_id
        : obligation.responsible_payer_person_id;
    return {
      type: 'obligation',
      id: obligation.id,
      organizationId: obligation.organization_id,
      subjectPersonIds: subject
        ? [await this.scope.subjectOf(obligation.organization_id, subject, db as Trx)]
        : [],
      teamEntryId:
        obligation.mode === 'team_with_contributions' ? obligation.debtor_team_entry_id : null,
      protected: true,
    } as const;
  }

  /** Whether a plan is offered for the fee now, and the one schedule offered. */
  private async evaluate(db: Reader, obligation: ObligationRow, now: Date): Promise<Evaluation> {
    const organizationId = obligation.organization_id;
    const none = (
      reason: InstallmentOptionReason,
      policy: ResolvedFinancePolicy | null = null,
    ) => ({
      reason,
      option: null,
      policy,
    });
    if (!(await this.capabilities.isEnabled(organizationId, CAPABILITY, db as Trx))) {
      return none('capability_off');
    }
    const policy = await this.policy.resolve(organizationId, now, db as Trx);
    const terms = policy.config.installments;
    if (!terms.enabled || terms.maxInstallments < 2) return none('policy_disabled', policy);
    if (obligation.status !== 'open') return none('not_open', policy);
    if (obligation.debtor_kind !== 'person' || obligation.mode !== 'individual') {
      return none('team_fee', policy);
    }
    if (obligation.installment_plan_id || obligation.source_kind === 'installment') {
      return none('already_in_plan', policy);
    }
    if (obligation.order_id || obligation.source_kind === 'order') {
      return none('part_of_order', policy);
    }
    if (obligation.allocated_minor > 0) return none('partly_paid', policy);
    if (await this.payments.liveAttempt(db, organizationId, { obligationId: obligation.id })) {
      return none('payment_in_progress', policy);
    }
    const count = terms.maxInstallments;
    const amounts = allocate(
      money(obligation.amount_minor, obligation.currency),
      Array.from({ length: count }, () => 1),
    ).map((m) => m.amountMinor);
    if (Math.min(...amounts) < this.config.payTimePlans.minimumInstallmentMinor) {
      return none('amount_too_small', policy);
    }
    return {
      reason: null,
      policy,
      option: {
        count,
        intervalDays: terms.intervalDays,
        currency: obligation.currency,
        totalMinor: obligation.amount_minor,
        schedule: amounts.map((amountMinor, index) => ({
          sequence: index + 1,
          dueAt: daysFrom(now, index * terms.intervalDays).toISOString(),
          amountMinor,
        })),
      },
    };
  }

  /** GET /obligations/{id}/installment-options. */
  async options(principal: Principal, obligationId: string): Promise<InstallmentOptions> {
    const organizationId = organizationOf(principal);
    const obligation = await this.facts.loadObligation(this.db, organizationId, obligationId);
    if (!obligation) throw errors.protectedNotFound('obligation');
    await this.authorization.require(
      principal,
      FinanceActions.payObligation,
      await this.payTarget(this.db, obligation),
    );
    const evaluated = await this.evaluate(this.db, obligation, this.clock.now());
    return {
      obligationId,
      available: evaluated.reason === null,
      reason: evaluated.reason,
      option: evaluated.option,
    };
  }

  /** POST /obligations/{id}/installment-plan. */
  async choose(
    principal: Principal,
    obligationId: string,
    input: ChooseInstallmentPlanInput,
    correlationId: string | null,
    startedFrom: PaymentStartedFrom = 'app',
  ): Promise<ChosenInstallmentPlan> {
    const organizationId = organizationOf(principal);
    await this.obligations.closeOwnOpenPage(principal, async () => obligationId, correlationId);
    const created = await this.uow.run(async ({ trx }) => {
      await this.capabilities.require(organizationId, CAPABILITY, trx);
      const obligation = await this.facts.loadObligation(trx, organizationId, obligationId, true);
      if (!obligation) throw errors.protectedNotFound('obligation');
      await this.authorization.require(
        principal,
        FinanceActions.chooseInstallmentPlan,
        await this.payTarget(trx, obligation),
      );
      // §5.8 / SPK-AT-028: no payment attempt, and no provider call, during recovery.
      await refuseDuringRecovery(this.recovery, organizationId, trx);
      if (!principal.personId) throw errors.accessDenied();
      const payerPersonId = principal.personId;
      const now = this.clock.now();
      const evaluated = await this.evaluate(trx, obligation, now);
      if (evaluated.reason === 'payment_in_progress') {
        // SPK-PAY-007: the same answer as paying it would get ("do not pay again").
        await this.facts.assertPayableOutsideCheckout(trx, obligation, principal);
      }
      if (evaluated.reason === 'not_open') {
        throw errors.invalidTransition('Obligation', obligation.status, 'choose_installment_plan');
      }
      if (evaluated.reason || !evaluated.option || !evaluated.policy) {
        throw errors.resourceConflict('This fee cannot be paid in installments.', {
          code: 'INSTALLMENT_PLAN_NOT_AVAILABLE',
          reason: evaluated.reason,
        });
      }
      const { option, policy } = evaluated;
      if (input.count !== option.count) {
        throw errors.validation('That number of installments is not offered for this fee.', {
          offeredCount: option.count,
        });
      }
      // SPK-PAY-017: the payer's own active saved method (capability, owner and status checked).
      const method = await this.methods.requireOwnForPayment(
        trx,
        principal,
        organizationId,
        input.paymentMethodId,
        payerPersonId,
      );

      await this.facts.cancelObligation(
        trx,
        obligation,
        REPLACED_BY_PLAN,
        principal,
        correlationId,
      );
      const planId = newId();
      const terms = policy.config.installments;
      await trx
        .insertInto('installment_plans')
        .values({
          id: planId,
          organization_id: organizationId,
          order_id: null,
          source_obligation_id: obligation.id,
          payer_person_id: payerPersonId,
          currency: obligation.currency,
          total_minor: obligation.amount_minor,
          installment_count: option.count,
          payment_authorization: json({
            paymentMethodRef: method.provider_method_ref as string,
            authorizedAt: now.toISOString(),
            authorizedByPersonId: payerPersonId,
          }),
          payment_method_id: method.id,
          retry_policy: json(terms.retry),
          notice_policy: json({ daysBefore: terms.noticeDaysBefore }),
          policy_version_id: policy.references.installmentPolicyVersionId,
          created_by: json(snapshotActor(principal)),
          completed_at: null,
          defaulted_at: null,
          canceled_at: null,
        })
        .execute();
      let firstObligation: ObligationRow | null = null;
      for (const step of option.schedule) {
        const installmentId = newId();
        const dueAt = new Date(step.dueAt);
        const stepObligation = await this.facts.createObligation(trx, {
          organizationId,
          // The same debtor as the fee replaced: a child's fee stays the child's.
          debtorKind: 'person',
          debtorPersonId: obligation.debtor_person_id,
          debtorTeamEntryId: null,
          mode: 'individual',
          responsiblePayerPersonId: obligation.responsible_payer_person_id,
          sourceKind: 'installment',
          sourceId: installmentId,
          orderId: null,
          installmentPlanId: planId,
          description: `${obligation.description} · ${step.sequence} of ${option.count}`,
          amountMinor: step.amountMinor,
          currency: obligation.currency,
          dueAt,
          actor: principal,
          correlationId,
        });
        if (step.sequence === 1) firstObligation = stepObligation;
        await trx
          .insertInto('installments')
          .values({
            id: installmentId,
            organization_id: organizationId,
            plan_id: planId,
            sequence: step.sequence,
            obligation_id: stepObligation.id,
            amount_minor: step.amountMinor,
            currency: obligation.currency,
            due_at: dueAt,
            original_due_at: dueAt,
            status: 'scheduled',
            // The first installment is paid by the payer, not collected: no collection attempt.
            attempt_count: 0,
            last_attempt_at: null,
            last_failure_reason: null,
            next_retry_at: null,
            paid_at: null,
            failed_at: null,
            extension_reason: null,
            notice_sent_at: null,
          })
          .execute();
        if (step.sequence > 1) {
          await this.outbox.enqueue(trx, FinanceEvents.installmentNoticeDue, {
            organizationId,
            aggregateType: 'installment',
            aggregateId: installmentId,
            correlationId,
            availableAt: new Date(
              Math.max(now.getTime(), daysFrom(dueAt, -terms.noticeDaysBefore).getTime()),
            ),
            payload: { organizationId, installmentId },
          });
        }
      }
      const first = firstObligation as ObligationRow;
      const attempt = await this.payments.createAttemptInTrx(trx, {
        organizationId,
        purpose: 'obligation',
        obligationId: first.id,
        orderId: null,
        payerPersonId,
        amountMinor: first.amount_minor,
        currency: first.currency,
        paymentMethodRef: method.provider_method_ref as string,
        paymentMethodId: method.id,
        startedFrom,
        actor: principal,
      });
      await this.audit.record(trx, {
        organizationId,
        actor: principal,
        action: FinanceActions.chooseInstallmentPlan.id,
        targetType: 'installment_plan',
        targetId: planId,
        beforeRevision: null,
        afterRevision: 1,
        correlationId,
        details: {
          sourceObligationId: obligation.id,
          installmentCount: option.count,
          totalMinor: obligation.amount_minor,
          currency: obligation.currency,
          paymentMethodId: method.id,
          firstPaymentAttemptId: attempt.id,
          policyVersionId: policy.references.installmentPolicyVersionId,
        },
      });
      await this.outbox.enqueue(trx, FinanceEvents.installmentPlanChosen, {
        organizationId,
        aggregateType: 'installment_plan',
        aggregateId: planId,
        correlationId,
        payload: {
          organizationId,
          planId,
          sourceObligationId: obligation.id,
          payerPersonId,
          installmentCount: option.count,
        },
      });
      return { planId, attemptId: attempt.id };
    });
    // The provider is called outside the transaction; the attempt id is its idempotency key.
    await this.payments.execute(organizationId, created.attemptId, correlationId);
    const firstPayment = await this.obligations.describePayment(principal, created.attemptId);
    const plan = (await this.loadPlan(
      this.db,
      organizationId,
      created.planId,
    )) as InstallmentPlanRow;
    return { plan: await this.installments.planView(this.db, plan), firstPayment };
  }

  private async loadPlan(
    db: Reader,
    organizationId: string,
    id: string,
    forUpdate = false,
  ): Promise<InstallmentPlanRow | undefined> {
    let q = db
      .selectFrom('installment_plans')
      .selectAll()
      .where('organization_id', '=', organizationId)
      .where('id', '=', id);
    if (forUpdate) q = q.forUpdate();
    return q.executeTakeFirst();
  }

  /** The plan's payer acting for themselves; anyone else is told the plan does not exist. */
  private async requirePayer(
    principal: Principal,
    planId: string | null,
  ): Promise<{ organizationId: string; personId: string }> {
    const organizationId = organizationOf(principal);
    if (!principal.personId) throw errors.accessDenied();
    await this.authorization.require(principal, FinanceActions.manageOwnInstallmentPlan, {
      type: 'installment_plan',
      id: planId ?? undefined,
      organizationId,
      subjectPersonIds: [principal.personId],
      protected: planId !== null,
    });
    return { organizationId, personId: principal.personId };
  }

  /** GET /me/installment-plans. */
  async mine(principal: Principal, query: MyInstallmentPlansQuery): Promise<MyInstallmentPlanList> {
    const { organizationId, personId } = await this.requirePayer(principal, null);
    let q = this.db
      .selectFrom('installment_plans')
      .selectAll()
      .where('organization_id', '=', organizationId)
      .where('payer_person_id', '=', personId)
      .orderBy('created_at', 'desc')
      .orderBy('id')
      .limit(100);
    if (query.status === 'active') q = q.where('status', '=', 'active');
    const rows = await q.execute();
    const items: MyInstallmentPlanList['items'] = [];
    for (const row of rows) {
      const source = row.source_obligation_id
        ? await this.facts.loadObligation(this.db, organizationId, row.source_obligation_id)
        : null;
      items.push({
        plan: await this.installments.planView(this.db, row),
        description: source?.description ?? 'Registration order',
      });
    }
    const nextDue = (plan: InstallmentPlan): string =>
      plan.installments.find((i) => i.status === 'scheduled' || i.status === 'failed')?.dueAt ??
      '9999';
    items.sort((a, b) => nextDue(a.plan).localeCompare(nextDue(b.plan)));
    return { items };
  }

  /** POST /installment-plans/{id}/payment-method. */
  async changeMethod(
    principal: Principal,
    planId: string,
    input: ChangePlanPaymentMethodInput,
    correlationId: string | null,
  ): Promise<InstallmentPlan> {
    const { organizationId, personId } = await this.requirePayer(principal, planId);
    return this.uow.run(async ({ trx }) => {
      const plan = await this.loadPlan(trx, organizationId, planId, true);
      if (!plan || plan.payer_person_id !== personId) {
        throw errors.protectedNotFound('installment plan');
      }
      await refuseDuringRecovery(this.recovery, organizationId, trx);
      assertExpectedRevision(input.expectedRevision, plan.revision);
      if (plan.status !== 'active') {
        throw errors.invalidTransition('InstallmentPlan', plan.status, 'change_payment_method');
      }
      const method = await this.methods.requireOwnForPayment(
        trx,
        principal,
        organizationId,
        input.paymentMethodId,
        personId,
      );
      const now = this.clock.now();
      const updated = await trx
        .updateTable('installment_plans')
        .set({
          payment_method_id: method.id,
          payment_authorization: json({
            paymentMethodRef: method.provider_method_ref as string,
            authorizedAt: now.toISOString(),
            authorizedByPersonId: personId,
          }),
          revision: plan.revision + 1,
        })
        .where('organization_id', '=', organizationId)
        .where('id', '=', planId)
        .where('revision', '=', plan.revision)
        .returningAll()
        .executeTakeFirst();
      if (!updated) throw errors.staleRevision(input.expectedRevision, plan.revision);
      await this.audit.record(trx, {
        organizationId,
        actor: principal,
        action: FinanceActions.manageOwnInstallmentPlan.id,
        targetType: 'installment_plan',
        targetId: planId,
        beforeRevision: plan.revision,
        afterRevision: updated.revision,
        correlationId,
        details: {
          paymentMethodId: method.id,
          previousPaymentMethodId: plan.payment_method_id ?? null,
        },
      });
      await this.outbox.enqueue(trx, FinanceEvents.installmentPlanMethodChanged, {
        organizationId,
        aggregateType: 'installment_plan',
        aggregateId: planId,
        correlationId,
        payload: { organizationId, planId, payerPersonId: personId, paymentMethodId: method.id },
      });
      return this.installments.planView(trx, updated);
    });
  }
}
