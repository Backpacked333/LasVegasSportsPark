import { Inject, Injectable, Logger } from '@nestjs/common';
import {
  CheckoutMachine,
  DomainError,
  errors,
  type CheckoutRecovery,
  type CompensateCheckoutInput,
  type Principal,
  type QuoteDiscountLine,
  type QuotePolicyReferences,
  type RecoverCheckoutInput,
  type AbortCheckoutInput,
} from '@sportspark/contracts';
import { json, type CheckoutsTable, type Db } from '@sportspark/db';
import type { Selectable } from 'kysely';
import {
  AuditWriter,
  AuthorizationService,
  CLOCK,
  DATABASE,
  OperationalExceptions,
  OperationsService,
  Outbox,
  UnitOfWork,
  assertExpectedRevision,
  type Clock,
  type Trx,
} from '../../../kernel';
import { PRICING_PORT, type PricingPort } from '../../catalog';
import {
  BASKET_PORT,
  ENROLLMENT_PORT,
  type BasketPort,
  type EnrollmentPort,
} from '../../enrollment';
import { FinanceActions } from '../finance.actions';
import { FinanceEvents } from '../finance.events';
import type { CompensationMethod } from '../finance.policy';
import {
  outcomeUnknownDetails,
  financeSystem,
  minutesFrom,
  netRefundedMinor,
  organizationOf,
  refundableAvailableMinor,
  withSavepoint,
  type Reader,
} from '../finance.shared';
import { LedgerService } from '../ledger/ledger.service';
import {
  DISCOUNT_REDEMPTION_REFERENCE,
  LEGACY_ORDER_REDEMPTION_REFERENCE,
  participantRedemptions,
  redemptionsByDiscount,
} from '../pricing/discount-redemptions';
import { CashTenderReversalsService } from './cash-tender-reversals.service';
import { takenBackByReceipt } from './cash-tender-views';
import { FinancePolicyResolver } from './finance-policy.resolver';
import { MoneyFacts } from './money-facts.service';
import { PaymentDisputesService, disputeStanding } from './payment-disputes.service';
import { RefundsService } from './refunds.service';

export type CheckoutRow = Selectable<CheckoutsTable>;

/**
 * FIN-04 (§4.11 step 4, SPK-UX-001): the basket and enrollment entry points take the checkout's
 * operation id as a trailing argument (ENR-06), recorded as the enrollments' last operation. The
 * overloads keep compiling against the earlier port shape, which ignores the argument.
 */
export type CheckoutBasketPort = BasketPort & {
  startCheckout(
    trx: Trx,
    organizationId: string,
    basketId: string,
    orderRef: string,
    actor: Principal,
    operationId?: string | null,
  ): ReturnType<BasketPort['startCheckout']>;
  finishCheckout(
    trx: Trx,
    organizationId: string,
    basketId: string,
    outcome: 'fulfilled' | 'partially_fulfilled' | 'abandoned',
    actor: Principal,
    operationId?: string | null,
  ): ReturnType<BasketPort['finishCheckout']>;
};
export type CheckoutEnrollmentPort = EnrollmentPort & {
  failConfirmation(
    trx: Trx,
    organizationId: string,
    enrollmentId: string,
    reason: string,
    actor: Principal,
    correlationId?: string | null,
    operationId?: string | null,
  ): ReturnType<EnrollmentPort['failConfirmation']>;
};

/** Failures that will not go away by retrying: the place or the entitlement is gone (SPK-AT-006). */
const DEFINITIVE = new Set(['CAPACITY_UNAVAILABLE', 'DUPLICATE_ENTITLEMENT', 'INVALID_TRANSITION']);

/**
 * §4.11 steps 8–10 for registration checkouts. Finalization confirms every enrollment through
 * enrollment's EnrollmentPort (commit holds, or re-acquire a still-free place; never displace a
 * waitlist offer) together with the order and checkout state in ONE transaction. If finalization
 * fails after the money was received, the failure stays visible as received money plus
 * incomplete fulfillment: checkout and operation `recovery_required`, an owned exception, and a
 * compensation plan per policy (refund or credit, DEC-009). Every step is idempotent so a
 * redelivered follow-up never confirms twice or posts twice (SPK-AT-023).
 */
@Injectable()
export class CheckoutFinalizer {
  private readonly logger = new Logger(CheckoutFinalizer.name);

  constructor(
    @Inject(DATABASE) private readonly db: Db,
    @Inject(CLOCK) private readonly clock: Clock,
    @Inject(ENROLLMENT_PORT) private readonly enrollments: CheckoutEnrollmentPort,
    @Inject(BASKET_PORT) private readonly baskets: CheckoutBasketPort,
    @Inject(PRICING_PORT) private readonly pricing: PricingPort,
    private readonly uow: UnitOfWork,
    private readonly authorization: AuthorizationService,
    private readonly audit: AuditWriter,
    private readonly outbox: Outbox,
    private readonly operations: OperationsService,
    private readonly exceptions: OperationalExceptions,
    private readonly ledger: LedgerService,
    private readonly facts: MoneyFacts,
    private readonly refunds: RefundsService,
    private readonly disputes: PaymentDisputesService,
    private readonly tenderReversals: CashTenderReversalsService,
    private readonly policy: FinancePolicyResolver,
  ) {}

  async load(
    db: Reader,
    organizationId: string,
    id: string,
    forUpdate = false,
  ): Promise<CheckoutRow | undefined> {
    let q = db
      .selectFrom('checkouts')
      .selectAll()
      .where('organization_id', '=', organizationId)
      .where('id', '=', id);
    if (forUpdate) q = q.forUpdate();
    return q.executeTakeFirst();
  }

  // -------------------------------------------------------------------------------------------
  // Finalization (step 8)
  // -------------------------------------------------------------------------------------------

  /**
   * Inline finalization right after the evidence committed. An unexpected (non-domain) error
   * leaves the checkout `finalizing`: the durable `finance.checkout_payment_received` follow-up
   * retries it (SPK-AT-023).
   */
  async finalize(
    organizationId: string,
    checkoutId: string,
    correlationId: string | null,
  ): Promise<void> {
    try {
      await this.uow.run(({ trx }) =>
        this.finalizeInTrx(trx, organizationId, checkoutId, correlationId),
      );
    } catch (error) {
      this.logger.warn(
        `checkout ${checkoutId} finalization deferred to the outbox: ${String(error)}`,
      );
    }
  }

  async finalizeInTrx(
    trx: Trx,
    organizationId: string,
    checkoutId: string,
    correlationId: string | null,
  ): Promise<CheckoutRow> {
    const checkout = await this.load(trx, organizationId, checkoutId, true);
    if (!checkout) throw errors.notFound('checkout', checkoutId);
    if (checkout.status !== 'finalizing') return checkout; // replay: already completed or in recovery
    const actor = financeSystem(organizationId, 'finance.checkout');
    try {
      await withSavepoint(trx, 'finalize_checkout', () =>
        this.fulfill(trx, checkout, 'finalized', actor, correlationId),
      );
    } catch (error) {
      if (!DomainError.is(error)) throw error;
      await this.markRecoveryRequired(trx, checkout, error, correlationId);
    }
    return (await this.load(trx, organizationId, checkoutId)) as CheckoutRow;
  }

  private async fulfill(
    trx: Trx,
    checkout: CheckoutRow,
    event: 'finalized' | 'recovered',
    actor: Principal,
    correlationId: string | null,
  ): Promise<void> {
    const organizationId = checkout.organization_id;
    const order = await trx
      .selectFrom('orders')
      .selectAll()
      .where('organization_id', '=', organizationId)
      .where('id', '=', checkout.order_id)
      .forUpdate()
      .executeTakeFirstOrThrow();
    const lines = await trx
      .selectFrom('order_lines')
      .select(['enrollment_id'])
      .where('organization_id', '=', organizationId)
      .where('order_id', '=', order.id)
      .orderBy('sequence')
      .execute();
    // SPK-PAY-014, SPK-REG-012: the add-on and uniform lines of a place name the same
    // enrollment; it is confirmed once.
    const enrollmentIds = [
      ...new Set(lines.map((l) => l.enrollment_id).filter((id): id is string => !!id)),
    ];
    for (const enrollmentId of enrollmentIds) {
      // Replay-safe on the enrollment side: a confirmed enrollment returns as it is.
      await this.enrollments.confirmEnrollment(trx, organizationId, enrollmentId, {
        orderRef: order.id,
        actor,
        correlationId,
        operationId: checkout.operation_id,
      });
    }
    await this.baskets.finishCheckout(
      trx,
      organizationId,
      checkout.basket_id,
      'fulfilled',
      actor,
      checkout.operation_id,
    );
    const now = this.clock.now();
    await trx
      .updateTable('orders')
      .set({ fulfillment_status: 'fulfilled', fulfilled_at: now, revision: order.revision + 1 })
      .where('organization_id', '=', organizationId)
      .where('id', '=', order.id)
      .execute();
    await trx
      .updateTable('checkouts')
      .set({
        status: CheckoutMachine.next(checkout.status, event),
        completed_at: now,
        enrollment_ids: json(enrollmentIds),
        revision: checkout.revision + 1,
      })
      .where('organization_id', '=', organizationId)
      .where('id', '=', checkout.id)
      .where('revision', '=', checkout.revision)
      .execute();
    await this.operations.transition(trx, checkout.operation_id, 'succeeded', {
      result: {
        checkoutId: checkout.id,
        orderId: order.id,
        enrollmentIds,
        recovered: event === 'recovered',
      },
    });
    await this.audit.record(trx, {
      organizationId,
      actor,
      action: event === 'recovered' ? 'finance.checkout_recovered' : 'finance.checkout_completed',
      targetType: 'checkout',
      targetId: checkout.id,
      beforeRevision: checkout.revision,
      afterRevision: checkout.revision + 1,
      correlationId,
      operationId: checkout.operation_id,
      details: { orderId: order.id, enrollmentIds },
    });
    await this.outbox.enqueue(trx, FinanceEvents.enrollmentFulfilled, {
      organizationId,
      aggregateType: 'checkout',
      aggregateId: checkout.id,
      correlationId,
      operationId: checkout.operation_id,
      payload: {
        organizationId,
        checkoutId: checkout.id,
        orderId: order.id,
        enrollmentIds,
        recovered: event === 'recovered',
      },
    });
  }

  /**
   * §4.11: provider success followed by local finalization failure stays visible as received
   * money plus incomplete fulfillment, with an owned exception and a compensation plan.
   */
  private async markRecoveryRequired(
    trx: Trx,
    checkout: CheckoutRow,
    error: DomainError,
    correlationId: string | null,
  ): Promise<void> {
    const organizationId = checkout.organization_id;
    const now = this.clock.now();
    // SPK-PAY-002: the purchase keeps its policy basis. The compensation method comes from the
    // refund policy version recorded on the order (the engineering default when none was), never
    // from a version approved after the quote (POL-009; DEC-009 pending).
    const order = await trx
      .selectFrom('orders')
      .select('policy_references')
      .where('organization_id', '=', organizationId)
      .where('id', '=', checkout.order_id)
      .executeTakeFirstOrThrow();
    const resolved = await this.policy.resolveRecorded(
      organizationId,
      order.policy_references as unknown as QuotePolicyReferences,
      trx,
    );
    let plan: CompensationMethod = DEFINITIVE.has(error.code)
      ? resolved.config.compensation
      : 'manual';
    if (plan === 'refund' && checkout.payment_kind !== 'provider') plan = 'manual';
    const exception = await this.exceptions.raise(trx, {
      organizationId,
      category: 'finance.fulfillment_incomplete',
      severity: 'critical',
      title: 'Payment received but the registration could not be fulfilled',
      affectedType: 'checkout',
      affectedId: checkout.id,
      ownerQueue: 'finance_operator',
      dedupeKey: `checkout-recovery:${checkout.id}`,
      details: {
        orderId: checkout.order_id,
        reasonCode: error.code,
        reason: error.message,
        details: error.details ?? null,
        plan,
      },
    });
    const recovery: CheckoutRecovery = {
      reasonCode: error.code,
      message: error.message,
      plan,
      refundAttemptId: null,
      creditId: null,
      exceptionId: exception.id,
    };
    await trx
      .updateTable('checkouts')
      .set({
        status: CheckoutMachine.next(checkout.status, 'finalization_failed'),
        recovery_required_at: now,
        failure_code: error.code,
        failure_details: json({ message: error.message, details: error.details ?? null }),
        recovery: json(recovery),
        revision: checkout.revision + 1,
      })
      .where('organization_id', '=', organizationId)
      .where('id', '=', checkout.id)
      .where('revision', '=', checkout.revision)
      .execute();
    await trx
      .updateTable('orders')
      .set((eb) => ({ fulfillment_status: 'recovery_required', revision: eb('revision', '+', 1) }))
      .where('organization_id', '=', organizationId)
      .where('id', '=', checkout.order_id)
      .where('fulfillment_status', '=', 'pending')
      .execute();
    await this.operations.transition(trx, checkout.operation_id, 'recovery_required', {
      error: { code: error.code, message: error.message, details: error.details },
    });
    const actor = financeSystem(organizationId, 'finance.checkout');
    await this.audit.record(trx, {
      organizationId,
      actor,
      action: 'finance.checkout_recovery_required',
      targetType: 'checkout',
      targetId: checkout.id,
      beforeRevision: checkout.revision,
      afterRevision: checkout.revision + 1,
      correlationId,
      operationId: checkout.operation_id,
      details: { reasonCode: error.code, plan },
    });
    await this.outbox.enqueue(trx, FinanceEvents.checkoutRecoveryRequired, {
      organizationId,
      aggregateType: 'checkout',
      aggregateId: checkout.id,
      correlationId,
      operationId: checkout.operation_id,
      payload: {
        organizationId,
        checkoutId: checkout.id,
        orderId: checkout.order_id,
        reasonCode: error.code,
        plan,
      },
    });
    const current = (await this.load(trx, organizationId, checkout.id)) as CheckoutRow;
    if (plan === 'refund') {
      await this.startRefundCompensation(
        trx,
        current,
        `Compensation: ${error.code}`,
        actor,
        correlationId,
      );
    } else if (plan === 'credit') {
      await this.compensateWithCredit(
        trx,
        current,
        `Compensation: ${error.code}`,
        actor,
        correlationId,
        'automatic',
      );
    }
  }

  private async startRefundCompensation(
    trx: Trx,
    checkout: CheckoutRow,
    reason: string,
    actor: Principal,
    correlationId: string | null,
  ): Promise<void> {
    if (!checkout.payment_attempt_id) throw errors.internal('a refund needs the captured payment');
    const refundable = await this.refunds.refundable(
      trx,
      checkout.organization_id,
      checkout.payment_attempt_id,
    );
    const funds = refundableAvailableMinor(refundable);
    if (funds <= 0) throw errors.refundPending({ checkoutId: checkout.id });
    // SPK-PAY-008: what a lost dispute returned is with the family already; the rest is refunded.
    const lostMinor = await this.disputes.lostOrRefuse(
      trx,
      checkout.organization_id,
      checkout.payment_attempt_id,
    );
    const available = funds - lostMinor;
    if (available <= 0) {
      throw errors.resourceConflict(
        "The customer's bank already returned this payment, so nothing is left to refund. Choose credit to close the registration; none is given for money the bank returned.",
        { code: 'REFUND_EXCEEDS_REFUNDABLE', availableMinor: 0, disputeLostMinor: lostMinor },
      );
    }
    const refund = await this.refunds.reserveInTrx(trx, {
      organizationId: checkout.organization_id,
      paymentAttemptId: checkout.payment_attempt_id,
      amountMinor: available,
      reason,
      purpose: 'compensation',
      checkoutId: checkout.id,
      actor,
      correlationId,
    });
    await this.updateRecovery(trx, checkout, { plan: 'refund', refundAttemptId: refund.id });
  }

  /**
   * Compensates an unfulfilled checkout with a credit (SPK-AT-006, SPK-PAY-009). MONEY-02
   * (SPK-PAY-008, §4.7 invariant 6): the credit gives back what was received and not already
   * returned. Per captured payment of the order that is captured less refunded less what an
   * earlier compensation took; a cash or external tender counts as received. The credited part
   * of each payment is consumed from its refundable funds (`compensated_minor`, 0612), so a
   * later refund can only return what is left. While a refund of one of those payments is still
   * reserved (requested, in flight or unknown) the amount is not known: staff get REFUND_PENDING,
   * and the automatic path leaves the checkout in recovery for staff (its exception is raised). The
   * same holds while one of those payments is disputed (PAYMENT_DISPUTED).
   */
  private async compensateWithCredit(
    trx: Trx,
    checkout: CheckoutRow,
    reason: string,
    actor: Principal,
    correlationId: string | null,
    mode: 'staff' | 'automatic' = 'staff',
  ): Promise<void> {
    const organizationId = checkout.organization_id;
    const receipts = await trx
      .selectFrom('receipts')
      .select(['id', 'amount_minor', 'currency', 'payment_attempt_id'])
      .where('organization_id', '=', organizationId)
      .where('order_id', '=', checkout.order_id)
      .orderBy('received_at')
      .orderBy('id')
      .execute();
    const taken = await takenBackByReceipt(
      trx,
      organizationId,
      receipts.map((r) => r.id),
    );
    const attemptIds = receipts
      .map((r) => r.payment_attempt_id)
      .filter((id): id is string => id !== null);
    const refundables =
      attemptIds.length === 0
        ? []
        : await trx
            .selectFrom('payment_refundables')
            .selectAll()
            .where('organization_id', '=', organizationId)
            .where('payment_attempt_id', 'in', attemptIds)
            .orderBy('payment_attempt_id')
            .forUpdate()
            .execute();
    const pending = refundables.find((r) => r.reserved_minor > 0);
    if (pending) {
      if (mode === 'automatic') return;
      throw errors.refundPending({
        paymentAttemptId: pending.payment_attempt_id,
        reservedMinor: pending.reserved_minor,
      });
    }
    // SPK-PAY-008, SPK-PAY-011: a credit gives money back as a refund does, so none is given while
    // the customer's bank holds it, and what a lost dispute returned is not given twice. The rows
    // locked above order this with the disputes' events.
    const lost = new Map<string, number>();
    for (const { payment_attempt_id: attemptId } of refundables) {
      if (mode === 'automatic' && (await disputeStanding(trx, organizationId, attemptId)).open) {
        return;
      }
      lost.set(attemptId, await this.disputes.lostOrRefuse(trx, organizationId, attemptId));
    }
    const byAttempt = new Map(refundables.map((r) => [r.payment_attempt_id, r]));
    const consumed: Array<{ paymentAttemptId: string; amountMinor: number }> = [];
    let amount = 0;
    for (const receipt of receipts) {
      const funds = receipt.payment_attempt_id ? byAttempt.get(receipt.payment_attempt_id) : null;
      if (!funds) {
        // SPK-PAY-012: a desk payment counts for what was not already taken back of it.
        const back = taken.get(receipt.id);
        amount += receipt.amount_minor - (back ? back.reversedMinor + back.returnedMinor : 0);
        continue;
      }
      // R4-PROVIDER-OUTCOMES-02: a refund the provider reported failed after success returned
      // nothing, so its amount counts as received again.
      const left =
        funds.captured_minor -
        netRefundedMinor(funds) -
        funds.compensated_minor -
        (lost.get(funds.payment_attempt_id) ?? 0);
      if (left <= 0) continue;
      amount += left;
      consumed.push({ paymentAttemptId: funds.payment_attempt_id, amountMinor: left });
    }
    for (const take of consumed) {
      await trx
        .updateTable('payment_refundables')
        .set((eb) => ({
          compensated_minor: eb('compensated_minor', '+', take.amountMinor),
          revision: eb('revision', '+', 1),
        }))
        .where('organization_id', '=', organizationId)
        .where('payment_attempt_id', '=', take.paymentAttemptId)
        .executeTakeFirstOrThrow();
    }
    const currency = receipts[0]?.currency;
    let creditId: string | null = null;
    if (amount > 0 && currency) {
      creditId = await this.facts.insertCredit(trx, {
        organizationId,
        ownerPersonId: checkout.payer_person_id,
        currency,
        amountMinor: amount,
        permittedUses: ['registration', 'obligation'],
        sourceKind: 'compensation',
        sourceId: checkout.id,
        status: 'active',
        reason,
        actor,
      });
      await this.ledger.post(trx, {
        organizationId,
        sourceType: 'credit',
        sourceId: creditId,
        purpose: 'credit_issued',
        description: 'Compensation credit for an unfulfilled registration',
        currency,
        actor,
        correlationId,
        lines: [
          {
            account: 'refunds',
            debitMinor: amount,
            personId: checkout.payer_person_id,
            orderId: checkout.order_id,
          },
          { account: 'credits_payable', creditMinor: amount, personId: checkout.payer_person_id },
        ],
      });
    }
    await this.updateRecovery(trx, checkout, { plan: 'credit', creditId });
    const current = (await this.load(trx, organizationId, checkout.id, true)) as CheckoutRow;
    await this.completeCompensationInTrx(
      trx,
      current,
      { method: 'credit', refundAttemptId: null, creditId },
      actor,
      correlationId,
    );
  }

  private async updateRecovery(
    trx: Trx,
    checkout: CheckoutRow,
    patch: Partial<CheckoutRecovery>,
  ): Promise<void> {
    const current = (checkout.recovery ?? {}) as CheckoutRecovery;
    await trx
      .updateTable('checkouts')
      .set((eb) => ({ recovery: json({ ...current, ...patch }), revision: eb('revision', '+', 1) }))
      .where('organization_id', '=', checkout.organization_id)
      .where('id', '=', checkout.id)
      .execute();
  }

  /**
   * The compensation finished: pending participation released, the credits the family applied at
   * checkout restored, what the order still asks of the payer ended (installment plan, scheduled
   * installments, open future obligations), checkout and operation compensated (SPK-AT-006,
   * SPK-PAY-006, SPK-PAY-009, §4.11 step 10). One transaction for the refund path
   * (`onRefundSettled`), the credit path and staff `compensate`; a replay finds the checkout
   * compensated and does nothing.
   */
  async completeCompensationInTrx(
    trx: Trx,
    checkout: CheckoutRow,
    outcome: {
      method: 'refund' | 'credit';
      refundAttemptId: string | null;
      creditId: string | null;
    },
    actor: Principal,
    correlationId: string | null,
  ): Promise<void> {
    if (checkout.status !== 'recovery_required') return;
    const organizationId = checkout.organization_id;
    const lines = await trx
      .selectFrom('order_lines')
      .select('enrollment_id')
      .where('organization_id', '=', organizationId)
      .where('order_id', '=', checkout.order_id)
      .execute();
    for (const line of lines) {
      if (!line.enrollment_id) continue;
      const enrollment = await this.enrollments.getEnrollment(
        organizationId,
        line.enrollment_id,
        trx,
      );
      if (enrollment?.status === 'pending') {
        await this.enrollments.failConfirmation(
          trx,
          organizationId,
          line.enrollment_id,
          'checkout_compensated',
          actor,
          correlationId,
          checkout.operation_id,
        );
      }
    }
    // SPK-PAY-009: the refund or compensation credit covers what was received as money; credits
    // redeemed against the order are given back as they were.
    const restoredCreditMinor = await this.restoreAppliedCredits(
      trx,
      checkout,
      actor,
      correlationId,
    );
    // SPK-PAY-006: no installment is ever collected for a registration the family did not receive.
    const ended = await this.cancelOrderPlanInTrx(
      trx,
      organizationId,
      checkout.order_id,
      'checkout_compensated',
      actor,
      correlationId,
    );
    await this.baskets.finishCheckout(
      trx,
      organizationId,
      checkout.basket_id,
      'abandoned',
      actor,
      checkout.operation_id,
    );
    const now = this.clock.now();
    await trx
      .updateTable('orders')
      .set((eb) => ({ fulfillment_status: 'compensated', revision: eb('revision', '+', 1) }))
      .where('organization_id', '=', organizationId)
      .where('id', '=', checkout.order_id)
      .where('fulfillment_status', '=', 'recovery_required')
      .execute();
    await trx
      .updateTable('checkouts')
      .set({
        status: CheckoutMachine.next(checkout.status, 'compensate'),
        compensated_at: now,
        recovery: json({
          ...((checkout.recovery ?? {}) as CheckoutRecovery),
          plan: outcome.method,
          refundAttemptId: outcome.refundAttemptId,
          creditId: outcome.creditId,
        }),
        revision: checkout.revision + 1,
      })
      .where('organization_id', '=', organizationId)
      .where('id', '=', checkout.id)
      .where('revision', '=', checkout.revision)
      .execute();
    await this.operations.transition(trx, checkout.operation_id, 'compensated', {
      result: { checkoutId: checkout.id, ...outcome, restoredCreditMinor },
    });
    await this.audit.record(trx, {
      organizationId,
      actor,
      action: 'finance.checkout_compensated',
      targetType: 'checkout',
      targetId: checkout.id,
      beforeRevision: checkout.revision,
      afterRevision: checkout.revision + 1,
      correlationId,
      operationId: checkout.operation_id,
      details: {
        ...outcome,
        restoredCreditMinor,
        canceledInstallmentIds: ended.installmentIds,
        canceledObligationIds: ended.obligationIds,
      },
    });
    await this.outbox.enqueue(trx, FinanceEvents.checkoutCompensated, {
      organizationId,
      aggregateType: 'checkout',
      aggregateId: checkout.id,
      correlationId,
      operationId: checkout.operation_id,
      payload: { organizationId, checkoutId: checkout.id, orderId: checkout.order_id, ...outcome },
    });
  }

  /**
   * Restores every credit redeemed against the order (SPK-PAY-009, §4.11 step 10). The order's
   * obligation stays settled, so the restoration is booked like the compensation itself (refunds
   * to credits payable), never by reopening the receivable. Idempotent per redemption.
   */
  private async restoreAppliedCredits(
    trx: Trx,
    checkout: CheckoutRow,
    actor: Principal,
    correlationId: string | null,
  ): Promise<number> {
    const redemptions = await trx
      .selectFrom('credit_redemptions')
      .select('id')
      .where('organization_id', '=', checkout.organization_id)
      .where('kind', '=', 'redeem')
      .where('reference_type', '=', 'order')
      .where('reference_id', '=', checkout.order_id)
      .orderBy('created_at')
      .orderBy('id')
      .execute();
    let restored = 0;
    for (const redemption of redemptions) {
      restored += await this.facts.reverseCreditRedemption(
        trx,
        checkout.organization_id,
        redemption.id,
        actor,
        correlationId,
        { compensation: { personId: checkout.payer_person_id, orderId: checkout.order_id } },
      );
    }
    return restored;
  }

  /**
   * Ends what an order still asks of the payer: its active installment plan, the scheduled and
   * failed installments, and every open obligation (each cancellation posts the reversal of its
   * receivable; settled obligations stay as they are). Used by abort and by compensation
   * (SPK-PAY-006, SPK-AT-006, §4.11 step 10).
   */
  private async cancelOrderPlanInTrx(
    trx: Trx,
    organizationId: string,
    orderId: string,
    reason: string,
    actor: Principal,
    correlationId: string | null,
  ): Promise<{ installmentIds: string[]; obligationIds: string[] }> {
    const now = this.clock.now();
    await trx
      .updateTable('installment_plans')
      .set((eb) => ({ status: 'canceled', canceled_at: now, revision: eb('revision', '+', 1) }))
      .where('organization_id', '=', organizationId)
      .where('order_id', '=', orderId)
      .where('status', '=', 'active')
      .execute();
    const installments = await trx
      .updateTable('installments')
      .set((eb) => ({ status: 'canceled', revision: eb('revision', '+', 1) }))
      .where('organization_id', '=', organizationId)
      .where('plan_id', 'in', (eb) =>
        eb
          .selectFrom('installment_plans')
          .select('id')
          .where('organization_id', '=', organizationId)
          .where('order_id', '=', orderId),
      )
      .where('status', 'in', ['scheduled', 'failed'])
      .returning('id')
      .execute();
    const obligations = await trx
      .selectFrom('obligations')
      .selectAll()
      .where('organization_id', '=', organizationId)
      .where('order_id', '=', orderId)
      .orderBy('due_at')
      .orderBy('id')
      .forUpdate()
      .execute();
    const canceled: string[] = [];
    for (const obligation of obligations) {
      if (obligation.status !== 'open') continue;
      await this.facts.cancelObligation(trx, obligation, reason, actor, correlationId);
      canceled.push(obligation.id);
    }
    return { installmentIds: installments.map((i) => i.id), obligationIds: canceled };
  }

  /** Outbox handler on `finance.refund_settled` for compensation refunds. */
  async onRefundSettled(
    trx: Trx,
    organizationId: string,
    payload: {
      refundAttemptId: string;
      checkoutId: string | null;
      status: 'succeeded' | 'failed';
      purpose: string;
    },
    correlationId: string | null,
  ): Promise<void> {
    if (payload.purpose !== 'compensation' || !payload.checkoutId) return;
    const checkout = await this.load(trx, organizationId, payload.checkoutId, true);
    if (!checkout || checkout.status !== 'recovery_required') return;
    const actor = financeSystem(organizationId, 'finance.compensation');
    // R4-PROVIDER-OUTCOMES-02 (§4.11): the provider may report the refund failed before this
    // event is handled; a reversed refund returned nothing, so it does not compensate the checkout
    // (and its payer is never told it was made): the checkout stays in recovery for the operator.
    const refund = await trx
      .selectFrom('refund_attempts')
      .select('reversed_at')
      .where('organization_id', '=', organizationId)
      .where('id', '=', payload.refundAttemptId)
      .executeTakeFirst();
    if (payload.status === 'succeeded' && !refund?.reversed_at) {
      await this.completeCompensationInTrx(
        trx,
        checkout,
        { method: 'refund', refundAttemptId: payload.refundAttemptId, creditId: null },
        actor,
        correlationId,
      );
      return;
    }
    await this.updateRecovery(trx, checkout, {
      plan: 'manual',
      refundAttemptId: payload.refundAttemptId,
    });
    await this.exceptions.raise(trx, {
      organizationId,
      category: 'finance.compensation_failed',
      severity: 'critical',
      title: 'A compensation refund failed; the checkout still needs recovery',
      affectedType: 'checkout',
      affectedId: checkout.id,
      ownerQueue: 'finance_operator',
      dedupeKey: `compensation-failed:${payload.refundAttemptId}`,
      details: {
        refundAttemptId: payload.refundAttemptId,
        // Recorded succeeded, then reported failed (its reversal is booked).
        reversed: !!refund?.reversed_at,
      },
    });
  }

  // -------------------------------------------------------------------------------------------
  // Staff recovery commands
  // -------------------------------------------------------------------------------------------

  async recover(
    principal: Principal,
    id: string,
    input: RecoverCheckoutInput,
    correlationId: string | null,
  ): Promise<CheckoutRow> {
    const organizationId = organizationOf(principal);
    return this.uow.run(async ({ trx }) => {
      // §4.10: a staff-only command is authorized before the record is read, so a caller without
      // the role gets the same answer whether or not the checkout exists.
      await this.authorization.require(principal, FinanceActions.recoverCheckout, {
        type: 'checkout',
        id,
        organizationId,
      });
      const checkout = await this.load(trx, organizationId, id, true);
      if (!checkout) throw errors.protectedNotFound('checkout');
      assertExpectedRevision(input.expectedRevision, checkout.revision);
      if (checkout.status !== 'recovery_required') {
        throw errors.invalidTransition('Checkout', checkout.status, 'recovered');
      }
      const recovery = (checkout.recovery ?? {}) as CheckoutRecovery;
      if (recovery.refundAttemptId) {
        const refund = await this.refunds.load(trx, organizationId, recovery.refundAttemptId, true);
        if (
          refund &&
          refund.status !== 'requested' &&
          refund.status !== 'failed' &&
          refund.status !== 'canceled'
        ) {
          // Money may already be on its way back: recovery would fulfil a refunded registration.
          throw errors.refundPending({ refundAttemptId: refund.id, status: refund.status });
        }
        if (refund) await this.refunds.cancelRequestedInTrx(trx, refund, principal);
      }
      await trx
        .updateTable('checkouts')
        .set((eb) => ({ recovery_attempts: eb('recovery_attempts', '+', 1) }))
        .where('id', '=', id)
        .execute();
      const fresh = (await this.load(trx, organizationId, id, true)) as CheckoutRow;
      await this.audit.record(trx, {
        organizationId,
        actor: principal,
        action: FinanceActions.recoverCheckout.id,
        targetType: 'checkout',
        targetId: id,
        beforeRevision: checkout.revision,
        afterRevision: fresh.revision,
        reason: input.reason,
        correlationId,
        operationId: checkout.operation_id,
      });
      // A domain failure (still no place) propagates to the caller; nothing changes then.
      await this.fulfill(trx, fresh, 'recovered', principal, correlationId);
      return (await this.load(trx, organizationId, id)) as CheckoutRow;
    });
  }

  async compensate(
    principal: Principal,
    id: string,
    input: CompensateCheckoutInput,
    correlationId: string | null,
  ): Promise<CheckoutRow> {
    const organizationId = organizationOf(principal);
    const row = await this.uow.run(async ({ trx }) => {
      // §4.10: authorized before the record is read (no existence oracle for non-finance callers).
      await this.authorization.require(principal, FinanceActions.recoverCheckout, {
        type: 'checkout',
        id,
        organizationId,
      });
      const checkout = await this.load(trx, organizationId, id, true);
      if (!checkout) throw errors.protectedNotFound('checkout');
      assertExpectedRevision(input.expectedRevision, checkout.revision);
      if (checkout.status !== 'recovery_required') {
        throw errors.invalidTransition('Checkout', checkout.status, 'compensate');
      }
      const recovery = (checkout.recovery ?? {}) as CheckoutRecovery;
      if (recovery.refundAttemptId) {
        const refund = await this.refunds.load(trx, organizationId, recovery.refundAttemptId);
        if (refund && !['failed', 'canceled'].includes(refund.status)) {
          throw errors.refundPending({ refundAttemptId: refund.id, status: refund.status });
        }
      }
      await this.audit.record(trx, {
        organizationId,
        actor: principal,
        action: FinanceActions.recoverCheckout.id,
        targetType: 'checkout',
        targetId: id,
        beforeRevision: checkout.revision,
        reason: input.reason,
        correlationId,
        operationId: checkout.operation_id,
        details: { method: input.method },
      });
      if (input.method === 'refund') {
        if (checkout.payment_kind === 'cash') {
          // SPK-PAY-012: money taken at the desk is handed back the way it came, now.
          const returned = await this.tenderReversals.refundOrderInTrx(
            trx,
            principal,
            organizationId,
            checkout.order_id,
            input.reason,
            correlationId,
          );
          if (returned === 0) {
            throw errors.validation('Nothing was received for this registration at the desk.');
          }
          await this.updateRecovery(trx, checkout, { plan: 'refund' });
          await this.completeCompensationInTrx(
            trx,
            (await this.load(trx, organizationId, id, true)) as CheckoutRow,
            { method: 'refund', refundAttemptId: null, creditId: null },
            principal,
            correlationId,
          );
        } else if (checkout.payment_kind === 'provider') {
          await this.startRefundCompensation(trx, checkout, input.reason, principal, correlationId);
        } else {
          throw errors.validation('Nothing was paid for this registration, so nothing goes back.');
        }
      } else {
        await this.compensateWithCredit(trx, checkout, input.reason, principal, correlationId);
      }
      return (await this.load(trx, organizationId, id)) as CheckoutRow;
    });
    await this.executePendingCompensation(row);
    return (await this.load(this.db, organizationId, id)) as CheckoutRow;
  }

  /** Runs a requested compensation refund outside any transaction (the worker does so too). */
  async executePendingCompensation(checkout: CheckoutRow): Promise<void> {
    const recovery = (checkout.recovery ?? null) as CheckoutRecovery | null;
    if (!recovery?.refundAttemptId) return;
    const refund = await this.refunds.load(
      this.db,
      checkout.organization_id,
      recovery.refundAttemptId,
    );
    if (refund?.status === 'requested') {
      await this.refunds.execute(checkout.organization_id, refund.id, null);
    }
  }

  // -------------------------------------------------------------------------------------------
  // Abort (payer, staff, or the expiry timer)
  // -------------------------------------------------------------------------------------------

  async abort(
    principal: Principal,
    id: string,
    input: AbortCheckoutInput,
    correlationId: string | null,
  ): Promise<CheckoutRow> {
    const organizationId = organizationOf(principal);
    return this.uow.run(async ({ trx }) => {
      const checkout = await this.load(trx, organizationId, id, true);
      if (!checkout) throw errors.protectedNotFound('checkout');
      await this.authorization.require(principal, FinanceActions.checkout, {
        type: 'checkout',
        id,
        organizationId,
        subjectPersonIds: [checkout.payer_person_id],
        protected: true,
      });
      assertExpectedRevision(input.expectedRevision, checkout.revision);
      await this.abortInTrx(trx, checkout, input.reason, principal, correlationId);
      return (await this.load(trx, organizationId, id)) as CheckoutRow;
    });
  }

  async abortInTrx(
    trx: Trx,
    checkout: CheckoutRow,
    reason: string,
    actor: Principal,
    correlationId: string | null,
  ): Promise<void> {
    if (!CheckoutMachine.can(checkout.status, 'abort')) {
      throw errors.invalidTransition('Checkout', checkout.status, 'abort');
    }
    const organizationId = checkout.organization_id;
    const now = this.clock.now();
    const live = await trx
      .selectFrom('payment_attempts')
      .selectAll()
      .where('organization_id', '=', organizationId)
      .where('checkout_id', '=', checkout.id)
      .where('status', 'in', ['created', 'action_required', 'processing', 'unknown'])
      .forUpdate()
      .execute();
    const pending = live[0];
    if (pending) {
      // SPK-PAY-007, SPK-AT-028, §5.8: money may be moving; reconcile before giving the place up.
      // A `created` attempt is no exception: `submitted_at` is a local marker that a restore or a
      // lossy failover can roll back while the provider keeps the charge, so only provider
      // evidence resolves it (the stranded-attempt sweep in PaymentsService.reconcileStale looks
      // it up by its idempotency key and cancels it on "no record"), never an assumption here.
      throw errors.paymentOutcomeUnknown(
        await outcomeUnknownDetails(this.authorization, actor, pending),
      );
    }
    const order = await trx
      .selectFrom('orders')
      .selectAll()
      .where('organization_id', '=', organizationId)
      .where('id', '=', checkout.order_id)
      .forUpdate()
      .executeTakeFirstOrThrow();
    await trx
      .updateTable('orders')
      .set({
        payment_status: 'canceled',
        fulfillment_status: 'canceled',
        canceled_at: now,
        cancel_reason: reason,
        revision: order.revision + 1,
      })
      .where('id', '=', order.id)
      .execute();
    await this.cancelOrderPlanInTrx(trx, organizationId, order.id, reason, actor, correlationId);
    // §4.11, SPK-PAY-005 (MONEY-01): money received against the order outside its checkout (before
    // the payability guard existed, or by a path that bypassed it) is never kept silently on a
    // canceled order: the finance operator owns returning or applying it.
    const received = await trx
      .selectFrom('receipts')
      .select(['id', 'amount_minor', 'currency'])
      .where('organization_id', '=', organizationId)
      .where('order_id', '=', order.id)
      .orderBy('received_at')
      .orderBy('id')
      .execute();
    if (received.length > 0) {
      await this.exceptions.raise(trx, {
        organizationId,
        category: 'finance.aborted_order_money_received',
        severity: 'critical',
        title:
          'A checkout was aborted although money was received for its order; refund or apply it',
        affectedType: 'checkout',
        affectedId: checkout.id,
        ownerQueue: 'finance_operator',
        dedupeKey: `aborted-order-money:${checkout.id}`,
        details: {
          orderId: order.id,
          reason,
          receipts: received.map((r) => ({
            receiptId: r.id,
            amountMinor: r.amount_minor,
            currency: r.currency,
          })),
        },
      });
    }
    const redemptions = await trx
      .selectFrom('credit_redemptions')
      .select('id')
      .where('organization_id', '=', organizationId)
      .where('kind', '=', 'redeem')
      .where('reference_type', '=', 'order')
      .where('reference_id', '=', order.id)
      .execute();
    for (const redemption of redemptions) {
      await this.facts.reverseCreditRedemption(
        trx,
        organizationId,
        redemption.id,
        actor,
        correlationId,
      );
    }
    const quote = await trx
      .selectFrom('quotes')
      .select(['discounts'])
      .where('organization_id', '=', organizationId)
      .where('id', '=', checkout.quote_id)
      .executeTakeFirstOrThrow();
    // R3-TIME-MONEY-01 (SPK-PAY-003): the releases name exactly the redemptions checkout recorded,
    // one per participant whose lines the discount reduced, so each participant's allowance (and
    // the discount's organization-wide count) is given back.
    const orderLines = await trx
      .selectFrom('order_lines')
      .select(['id', 'sequence', 'participant_person_id', 'price_basis'])
      .where('organization_id', '=', organizationId)
      .where('order_id', '=', order.id)
      .execute();
    const discountRedemptions = participantRedemptions(
      quote.discounts as unknown as QuoteDiscountLine[],
      orderLines.map((line) => ({
        orderLineId: line.id,
        sequence: line.sequence,
        participantPersonId: line.participant_person_id,
        discounts: ((line.price_basis as { discounts?: QuoteDiscountLine[] }).discounts ??
          []) as QuoteDiscountLine[],
      })),
    );
    for (const [discountDefinitionId, group] of redemptionsByDiscount(discountRedemptions)) {
      for (const [index, redemption] of group.entries()) {
        try {
          await this.pricing.releaseDiscount(trx, organizationId, {
            discountDefinitionId,
            referenceType: DISCOUNT_REDEMPTION_REFERENCE,
            referenceId: redemption.orderLineId,
            personId: redemption.personId,
            actor,
            correlationId,
          });
        } catch (error) {
          // A checkout prepared before R3-TIME-MONEY-01 redeemed this discount once for the whole
          // order ('order', order id, in the payer's name), so catalog knows no redemption for the
          // first participant's line (it answers NOT_FOUND after a plain read: the transaction is
          // intact). That order redemption is released instead, giving back what it took; catalog
          // releases it for the person it recorded. A missing reference after an earlier
          // participant's release succeeded is not that case and still fails the abort.
          if (index === 0 && DomainError.is(error) && error.code === 'NOT_FOUND') {
            await this.pricing.releaseDiscount(trx, organizationId, {
              discountDefinitionId,
              referenceType: LEGACY_ORDER_REDEMPTION_REFERENCE,
              referenceId: order.id,
              actor,
              correlationId,
            });
            break;
          }
          throw error;
        }
      }
    }
    await this.baskets.finishCheckout(
      trx,
      organizationId,
      checkout.basket_id,
      'abandoned',
      actor,
      checkout.operation_id,
    );
    await trx
      .updateTable('checkouts')
      .set({
        status: CheckoutMachine.next(checkout.status, 'abort'),
        aborted_at: now,
        failure_code: checkout.failure_code ?? 'ABORTED',
        revision: checkout.revision + 1,
      })
      .where('organization_id', '=', organizationId)
      .where('id', '=', checkout.id)
      .where('revision', '=', checkout.revision)
      .execute();
    await this.operations.transition(trx, checkout.operation_id, 'failed', {
      error: { code: 'CHECKOUT_ABORTED', message: reason },
    });
    await this.audit.record(trx, {
      organizationId,
      actor,
      action: 'finance.checkout_aborted',
      targetType: 'checkout',
      targetId: checkout.id,
      beforeRevision: checkout.revision,
      afterRevision: checkout.revision + 1,
      reason,
      correlationId,
      operationId: checkout.operation_id,
    });
    await this.outbox.enqueue(trx, FinanceEvents.checkoutAborted, {
      organizationId,
      aggregateType: 'checkout',
      aggregateId: checkout.id,
      correlationId,
      operationId: checkout.operation_id,
      payload: { organizationId, checkoutId: checkout.id, orderId: order.id, reason },
    });
  }

  /** Timer handler: an awaiting checkout without live payment is aborted after its hold expired. */
  async onExpiryDue(
    trx: Trx,
    organizationId: string,
    checkoutId: string,
    correlationId: string | null,
  ): Promise<void> {
    const checkout = await this.load(trx, organizationId, checkoutId, true);
    if (!checkout || !CheckoutMachine.can(checkout.status, 'abort')) return;
    // Every live attempt counts, an unsubmitted `created` one included (see abortInTrx).
    const live = await trx
      .selectFrom('payment_attempts')
      .select(['id', 'status', 'submitted_at', 'action_closes_at'])
      .where('organization_id', '=', organizationId)
      .where('checkout_id', '=', checkoutId)
      .where('status', 'in', ['created', 'action_required', 'processing', 'unknown'])
      .executeTakeFirst();
    if (live) {
      // Reconciliation decides first; check again later (SPK-PAY-007).
      const config = this.policy.configuration;
      let availableAt = minutesFrom(this.clock.now(), config.checkoutAbandonGraceMinutes);
      if (live.status === 'action_required' && live.action_closes_at) {
        // A card page is closed when the hold ends (PaymentsService.cancelAbandoned).
        const afterClose = minutesFrom(
          new Date(live.action_closes_at),
          config.checkoutAbandonGraceMinutes,
        );
        if (afterClose > availableAt) availableAt = afterClose;
      } else if (live.status === 'action_required' && live.submitted_at) {
        // An open challenge is canceled at the provider once it is abandoned
        // (PaymentsService.cancelAbandoned, DEC-019 pending); look again only after that.
        const afterCancel = minutesFrom(
          new Date(live.submitted_at),
          config.actionRequiredCancelAfterMinutes + config.checkoutAbandonGraceMinutes,
        );
        if (afterCancel > availableAt) availableAt = afterCancel;
      }
      await this.outbox.enqueue(trx, FinanceEvents.checkoutExpiryDue, {
        organizationId,
        aggregateType: 'checkout',
        aggregateId: checkoutId,
        correlationId,
        availableAt,
        payload: { organizationId, checkoutId },
      });
      return;
    }
    await this.abortInTrx(
      trx,
      checkout,
      'hold_expired',
      financeSystem(organizationId, 'finance.checkout_expiry'),
      correlationId,
    );
  }
}
