import { Inject, Injectable } from '@nestjs/common';
import {
  CheckoutMachine,
  DomainError,
  errors,
  newId,
  type AbortCheckoutInput,
  type AppliedCredit,
  type Basket,
  type Checkout,
  type CheckoutRecovery,
  type CreateCheckoutInput,
  type FutureObligation,
  type LinePolicyReferences,
  type Order,
  type Principal,
  type QuoteDiscountLine,
  type QuotePolicyReferences,
  type RetryCheckoutPaymentInput,
} from '@sportspark/contracts';
import { isUniqueViolation, json, type Db, type PaymentStartedFrom } from '@sportspark/db';
import {
  AuditWriter,
  AuthorizationService,
  CLOCK,
  DATABASE,
  OperationsService,
  Outbox,
  UnitOfWork,
  unknownRecord,
  assertExpectedRevision,
  snapshotActor,
  type Clock,
  type Trx,
} from '../../../kernel';
import { POLICY_PORT, PRICING_PORT, type PolicyPort, type PricingPort } from '../../catalog';
import {
  BASKET_PORT,
  BasketsService,
  ENROLLMENT_PORT,
  type EnrollmentPort,
} from '../../enrollment';
import { FinanceActions } from '../finance.actions';
import {
  DISCOUNT_REDEMPTION_REFERENCE,
  participantRedemptions,
} from '../pricing/discount-redemptions';
import { FinanceEvents } from '../finance.events';
import { HOSTED_PAGE_METHOD_REF } from '../finance.ports';
import {
  outcomeUnknownDetails,
  daysFrom,
  iso,
  isoOrNull,
  minutesFrom,
  organizationOf,
  staffAuthority,
  toOrder,
  toPaymentAttempt,
  toReceipt,
  type OrderRow,
  type QuoteLineRow,
  type QuoteRow,
  type Reader,
} from '../finance.shared';
import {
  CheckoutFinalizer,
  type CheckoutBasketPort,
  type CheckoutRow,
} from './checkout-finalizer.service';
import { takenBackByReceipt } from './cash-tender-views';
import { FinanceCustomerScope } from './customer-scope';
import { FinancePolicyResolver } from './finance-policy.resolver';
import { DeskPaymentNotices } from './desk-payment-notices.service';
import { MoneyFacts } from './money-facts.service';
import { PaymentMethodsService } from './payment-methods.service';
import { PaymentsService } from './payments.service';
import { QuotesService } from './quotes.service';

type CashPayment = Omit<
  Extract<NonNullable<CreateCheckoutInput['payment']>, { method: 'cash' }>,
  'method'
>;
type CheckoutPaymentChoice =
  | {
      kind: 'provider';
      /** A one-time hosted-fields token, or the reference of the saved method once resolved. */
      token: string;
      /** SPK-PAY-017: the payer's saved method to resolve inside the checkout's transaction. */
      paymentMethodId: string | null;
    }
  | { kind: 'cash'; payment: CashPayment }
  | { kind: 'none' };

/**
 * The checkout coordinator (§4.11, §4.8 `POST /v1/registration-checkouts`, SPK-PAY-007/012,
 * SPK-AT-006/023). In order:
 *   1. validate the stored quote (unexpired, unconsumed; every policy it relies on still approved);
 *   2. prevent duplicate equivalent entitlement intent (enrollment's EnrollmentPort);
 *   3. acquire the required holds (enrollment's basket hold) and check they still match the quote;
 *   4. create order, obligations, credit and discount redemptions, the durable operation, the
 *      checkout and the payment attempt in ONE transaction, and commit;
 *   5. call the provider OUTSIDE any transaction (timeout → unknown, never failed);
 *   6–7. record authoritative evidence as financial facts (receipt, journal, allocation);
 *   8. finalize the enrollments (CheckoutFinalizer), inline and as durable follow-up;
 *   9. enqueue follow-up events; 10. reconcile or compensate failures (worker, recovery).
 * One checkout per quote: a repeated request returns the same checkout and never charges again.
 */
@Injectable()
export class CheckoutService {
  constructor(
    @Inject(DATABASE) private readonly db: Db,
    @Inject(CLOCK) private readonly clock: Clock,
    @Inject(BASKET_PORT) private readonly basketPort: CheckoutBasketPort,
    @Inject(ENROLLMENT_PORT) private readonly enrollments: EnrollmentPort,
    @Inject(POLICY_PORT) private readonly policies: PolicyPort,
    @Inject(PRICING_PORT) private readonly pricing: PricingPort,
    private readonly basketCommands: BasketsService,
    private readonly uow: UnitOfWork,
    private readonly authorization: AuthorizationService,
    private readonly audit: AuditWriter,
    private readonly outbox: Outbox,
    private readonly operations: OperationsService,
    private readonly quotes: QuotesService,
    private readonly facts: MoneyFacts,
    private readonly payments: PaymentsService,
    private readonly finalizer: CheckoutFinalizer,
    private readonly policy: FinancePolicyResolver,
    private readonly scope: FinanceCustomerScope,
    private readonly methods: PaymentMethodsService,
    private readonly paymentNotices: DeskPaymentNotices,
  ) {}

  // -------------------------------------------------------------------------------------------
  // Views
  // -------------------------------------------------------------------------------------------

  /** `ownPersonIds`: the reader's own ids; only the payer learns what they must do next. */
  async view(db: Reader, row: CheckoutRow, ownPersonIds: readonly string[]): Promise<Checkout> {
    const attempt = row.payment_attempt_id
      ? await this.payments.load(db, row.organization_id, row.payment_attempt_id)
      : undefined;
    const receipt = await db
      .selectFrom('receipts')
      .selectAll()
      .where('organization_id', '=', row.organization_id)
      .where('order_id', '=', row.order_id)
      .orderBy('received_at')
      .executeTakeFirst();
    let nextAction: string | null = null;
    if (row.status === 'awaiting_payment' || row.status === 'prepared') {
      switch (attempt?.status) {
        case 'unknown':
          nextAction = 'await_reconciliation';
          break;
        case 'action_required':
          nextAction = 'complete_payment_action';
          break;
        case 'processing':
        case 'created':
          nextAction = 'await_payment_confirmation';
          break;
        default:
          nextAction = 'retry_payment';
      }
    } else if (row.status === 'finalizing') nextAction = 'await_fulfillment';
    else if (row.status === 'recovery_required') nextAction = 'await_staff_recovery';
    return {
      id: row.id,
      quoteId: row.quote_id,
      orderId: row.order_id,
      basketId: row.basket_id,
      payerPersonId: row.payer_person_id,
      status: row.status,
      paymentKind: row.payment_kind,
      payment: attempt ? toPaymentAttempt(attempt, ownPersonIds) : null,
      receipt: receipt
        ? toReceipt(
            receipt,
            (await takenBackByReceipt(db, row.organization_id, [receipt.id])).get(receipt.id),
          )
        : null,
      holdIds: row.hold_ids as string[],
      enrollmentIds: row.enrollment_ids as string[],
      operationId: row.operation_id,
      failure: row.failure_code
        ? { code: row.failure_code, details: row.failure_details ?? null }
        : null,
      recovery: (row.recovery as CheckoutRecovery | null) ?? null,
      nextAction,
      revision: row.revision,
      createdAt: iso(row.created_at),
      updatedAt: iso(row.updated_at),
      completedAt: isoOrNull(row.completed_at),
    };
  }

  private async requireRead(
    principal: Principal,
    row: { id: string; organization_id: string; payer_person_id: string },
    type: string,
  ): Promise<void> {
    await this.authorization.require(principal, FinanceActions.readCheckout, {
      type,
      id: row.id,
      organizationId: row.organization_id,
      // SPK-IAM-007 (R2-LIFECYCLES-02): a merged payer's checkout or order is read under the
      // survivor, as the /me lists show it.
      subjectPersonIds: [await this.scope.subjectOf(row.organization_id, row.payer_person_id)],
      protected: true,
    });
  }

  async get(principal: Principal, id: string): Promise<Checkout> {
    const organizationId = organizationOf(principal);
    const row = await this.finalizer.load(this.db, organizationId, id);
    if (!row) throw errors.protectedNotFound('checkout');
    await this.requireRead(principal, row, 'checkout');
    return this.view(this.db, row, await this.scope.selfIds(principal));
  }

  async getOrder(principal: Principal, id: string): Promise<Order> {
    const organizationId = organizationOf(principal);
    const order = await this.db
      .selectFrom('orders')
      .selectAll()
      .where('organization_id', '=', organizationId)
      .where('id', '=', id)
      .executeTakeFirst();
    if (!order) throw errors.protectedNotFound('order');
    await this.requireRead(principal, order, 'order');
    return this.orderView(this.db, order);
  }

  /** The order with its price and policy basis, obligations and plan (FIN-01 lists reuse it). */
  async orderView(db: Reader, order: OrderRow): Promise<Order> {
    const organizationId = order.organization_id;
    const lines = await db
      .selectFrom('order_lines')
      .selectAll()
      .where('organization_id', '=', organizationId)
      .where('order_id', '=', order.id)
      .orderBy('sequence')
      .execute();
    const obligations = await db
      .selectFrom('obligations')
      .select(['id', 'status', 'amount_minor', 'allocated_minor'])
      .select((eb) =>
        eb
          .selectFrom('cash_tender_reversals as r')
          .select((r) => r.fn.sum<string>('r.reopened_minor').as('reopened'))
          .whereRef('r.organization_id', '=', 'obligations.organization_id')
          .whereRef('r.obligation_id', '=', 'obligations.id')
          .as('reopened'),
      )
      .where('organization_id', '=', organizationId)
      .where('order_id', '=', order.id)
      .orderBy('due_at')
      .execute();
    // Of what a desk payment taken back made owed again, the part nobody paid since.
    const owedAgainMinor = obligations
      .filter((o) => o.status === 'open')
      .reduce(
        (sum, o) => sum + Math.min(Number(o.reopened ?? 0), o.amount_minor - o.allocated_minor),
        0,
      );
    const plan = await db
      .selectFrom('installment_plans')
      .select('id')
      .where('organization_id', '=', organizationId)
      .where('order_id', '=', order.id)
      .executeTakeFirst();
    return toOrder(
      order,
      lines,
      obligations.map((o) => o.id),
      plan?.id ?? null,
      owedAgainMinor,
    );
  }

  // -------------------------------------------------------------------------------------------
  // POST /registration-checkouts
  // -------------------------------------------------------------------------------------------

  async create(
    principal: Principal,
    input: CreateCheckoutInput,
    correlationId: string | null,
    startedFrom: PaymentStartedFrom = 'app',
  ): Promise<Checkout> {
    const organizationId = organizationOf(principal);
    const now = this.clock.now();
    const quote = await this.quotes.load(this.db, organizationId, input.quoteId);
    if (!quote) throw errors.protectedNotFound('quote');
    const quoteLines = await this.quotes.lines(this.db, organizationId, quote.id);
    const participants = [...new Set(quoteLines.map((l) => l.participant_person_id))];
    // The payer holds `pay` over every participant line or is the adult participant (SPK-IAM-003).
    const target = { type: 'quote', id: quote.id, organizationId, subjectPersonIds: participants };
    const decision = await this.authorization.decide(principal, FinanceActions.checkout, target);
    if (!decision.allowed) {
      // SPK-AT-001, §4.10: the quote's own payer (whose pay authority lapsed since quoting) is told
      // which participants need it; anyone else learns nothing about the quote.
      if (!principal.personId || principal.personId !== quote.payer_person_id) {
        throw errors.protectedNotFound('quote');
      }
      const lacking: string[] = [];
      for (const participant of participants) {
        const one = await this.authorization.decide(principal, FinanceActions.checkout, {
          ...target,
          subjectPersonIds: [participant],
        });
        if (!one.allowed) lacking.push(participant);
      }
      throw new DomainError(
        'PARTICIPANT_AUTHORITY_REQUIRED',
        'Paying for this quote needs pay authority over every participant.',
        { details: { permission: 'pay', participantPersonIds: lacking } },
      );
    }
    // R4-AUTHZ-TARGETS-01 (§2.1, SPK-IAM-001/003): only the quote's payer, or desk staff through a
    // staff role that holds finance.checkout, checks it out; another adult with pay over a shared
    // child, whatever other staff role they hold, learns nothing about it (§4.10).
    if (
      principal.personId !== quote.payer_person_id &&
      !(await staffAuthority(this.authorization, principal, FinanceActions.checkout, {
        type: 'quote',
        organizationId,
      }))
    ) {
      throw errors.protectedNotFound('quote');
    }
    // One checkout per quote: a repeat returns it and never charges again (invariant 5).
    const existing = await this.db
      .selectFrom('checkouts')
      .selectAll()
      .where('organization_id', '=', organizationId)
      .where('quote_id', '=', quote.id)
      .executeTakeFirst();
    const own = await this.scope.selfIds(principal);
    if (existing) return this.view(this.db, this.sameWayToPay(existing, input), own);

    // 1. The stored quote and its policies.
    if (quote.status !== 'active' || new Date(quote.expires_at) <= now) {
      await this.uow.run(({ trx }) => this.quotes.expireIfLapsed(trx, quote));
      throw errors.quoteExpired();
    }
    await this.assertPoliciesStillApproved(organizationId, quote, quoteLines);
    const payment = await this.paymentFor(principal, quote, input);

    // 3a. Holds (enrollment's command, its own transaction) when the basket is not held yet.
    let basket = await this.basketPort.getBasket(organizationId, quote.basket_id);
    if (!basket) throw errors.protectedNotFound('basket');
    // 2. Duplicate equivalent entitlement intent (another active registration for the same thing).
    await this.assertNoDuplicateIntent(organizationId, basket, quoteLines);
    if (basket.status === 'open') {
      basket = await this.basketCommands.hold(principal, basket.id, {}, correlationId);
    }
    this.assertBasketMatchesQuote(basket, quoteLines, now);

    // 4. One transaction: order, obligations, redemptions, operation, checkout, attempt.
    let checkoutId: string;
    let attemptId: string | null;
    try {
      ({ checkoutId, attemptId } = await this.uow.run(({ trx }) =>
        this.prepare(
          trx,
          principal,
          quote,
          quoteLines,
          basket as Basket,
          payment,
          input,
          correlationId,
          startedFrom,
        ),
      ));
    } catch (error) {
      if (isUniqueViolation(error)) {
        const raced = await this.db
          .selectFrom('checkouts')
          .selectAll()
          .where('organization_id', '=', organizationId)
          .where('quote_id', '=', quote.id)
          .executeTakeFirst();
        if (raced) return this.view(this.db, this.sameWayToPay(raced, input), own);
        throw errors.resourceConflict('Another checkout is already running for this basket.', {
          code: 'CHECKOUT_IN_PROGRESS',
        });
      }
      throw error;
    }
    // 5–7. Provider call outside any transaction; evidence recorded as facts.
    if (attemptId) await this.payments.execute(organizationId, attemptId, correlationId);
    // 8. Finalize inline; the durable follow-up does it if this process stops (SPK-AT-023).
    await this.settle(organizationId, checkoutId, correlationId);
    const row = await this.finalizer.load(this.db, organizationId, checkoutId);
    return this.view(this.db, row as CheckoutRow, own);
  }

  /**
   * A repeat returns the one checkout of its quote (invariant 5), but only for the way of paying it
   * was started with: cash handed over for a checkout that waits for a card is not recorded by
   * returning that checkout, so the caller is told and can finish it with the money taken
   * (`retryPayment` with a tender, SPK-PAY-012).
   */
  private sameWayToPay(existing: CheckoutRow, input: CreateCheckoutInput): CheckoutRow {
    if (!input.payment || existing.payment_kind === 'none') return existing;
    const kind = input.payment.method === 'cash' ? 'cash' : 'provider';
    if (kind === existing.payment_kind) return existing;
    throw errors.resourceConflict(
      existing.status === 'completed'
        ? 'This registration is already paid.'
        : 'This registration was already started with another way of paying; this payment was not recorded.',
      {
        code: 'CHECKOUT_EXISTS',
        checkoutId: existing.id,
        status: existing.status,
        paymentKind: existing.payment_kind,
      },
    );
  }

  /** After evidence: finalize, and start a requested compensation refund (outside any transaction). */
  private async settle(
    organizationId: string,
    checkoutId: string,
    correlationId: string | null,
  ): Promise<void> {
    let row = await this.finalizer.load(this.db, organizationId, checkoutId);
    if (row?.status === 'finalizing') {
      await this.finalizer.finalize(organizationId, checkoutId, correlationId);
      row = await this.finalizer.load(this.db, organizationId, checkoutId);
    }
    if (row?.status === 'recovery_required') await this.finalizer.executePendingCompensation(row);
  }

  private async paymentFor(
    principal: Principal,
    quote: QuoteRow,
    input: CreateCheckoutInput,
  ): Promise<CheckoutPaymentChoice> {
    if (quote.due_now_minor === 0) {
      if (input.payment) throw errors.validation('Nothing is due now; no payment is taken.');
      return { kind: 'none' };
    }
    if (!input.payment) throw errors.validation('A payment is required for this checkout.');
    if (quote.payment_plan === 'installments') {
      if (input.payment.method === 'cash') {
        throw errors.validation(
          'An installment plan needs a provider payment method for future charges.',
        );
      }
      // SPK-PAY-006, SPK-PAY-017: the later installments are charged when nobody is there, so they
      // need a card the provider keeps. A one-time token, or a card typed on its page, pays once.
      if (input.payment.method !== 'saved') {
        throw await this.methods.savedMethodRequired(quote.organization_id);
      }
      if (!input.authorizeFutureInstallments) {
        throw errors.validation('The future installment charges must be explicitly authorized.', {
          field: 'authorizeFutureInstallments',
        });
      }
    }
    if (input.payment.method === 'cash') {
      // SPK-PAY-012: only permitted staff record tenders, with evidence; the same checkout path
      // (quote, holds, capacity) applies — a tender never bypasses registration checks.
      if (
        principal.kind !== 'staff' ||
        !FinanceActions.recordTender.staffRoles.some((r) => principal.staffRoles.includes(r))
      ) {
        throw errors.accessDenied('Only permitted staff may record a cash or external tender.');
      }
      return { kind: 'cash', payment: input.payment };
    }
    if (input.payment.method === 'saved') {
      // SPK-PAY-017: resolved (capability, owner, active) inside the transaction, in `prepare`.
      return { kind: 'provider', token: '', paymentMethodId: input.payment.paymentMethodId };
    }
    if (input.payment.method === 'card_page') {
      return { kind: 'provider', token: HOSTED_PAGE_METHOD_REF, paymentMethodId: null };
    }
    return { kind: 'provider', token: input.payment.paymentMethodToken, paymentMethodId: null };
  }

  private async assertPoliciesStillApproved(
    organizationId: string,
    quote: QuoteRow,
    lines: QuoteLineRow[],
  ): Promise<void> {
    const ids = new Set<string>();
    for (const line of lines) {
      const p = line.policy_references as unknown as LinePolicyReferences;
      for (const id of [
        p.eligibilityPolicyVersionId,
        p.cancellationPolicyVersionId,
        p.approvalPolicyVersionId,
        ...(p.requiredFormPolicyVersionIds ?? []),
      ]) {
        if (id) ids.add(id);
      }
    }
    const finance = quote.policy_references as unknown as QuotePolicyReferences;
    for (const id of [
      finance.installmentPolicyVersionId,
      finance.overpaymentPolicyVersionId,
      finance.refundPolicyVersionId,
    ]) {
      if (id) ids.add(id);
    }
    const now = this.clock.now();
    for (const id of ids) {
      const version = await this.policies.getPolicyVersion(organizationId, id);
      const lapsed = version?.effectiveTo ? new Date(version.effectiveTo) <= now : false;
      if (!version || version.approvalStatus !== 'approved' || version.retiredAt || lapsed) {
        throw new DomainError(
          'QUOTE_EXPIRED',
          'A policy this quote relies on is no longer approved.',
          {
            details: { policyVersionId: id },
          },
        );
      }
    }
  }

  private async assertNoDuplicateIntent(
    organizationId: string,
    basket: Basket,
    lines: QuoteLineRow[],
  ): Promise<void> {
    const ownEnrollments = new Set(
      basket.lines.map((l) => l.enrollmentId).filter((id): id is string => !!id),
    );
    const participations = await this.enrollments.participationsOf(organizationId, [
      ...new Set(lines.map((l) => l.participant_person_id)),
    ]);
    for (const line of lines) {
      if (!line.equivalence_key) continue;
      const summary = participations.find(
        (p) => p.participantPersonId === line.participant_person_id,
      );
      const clash = summary?.enrollments.find(
        (e) => e.equivalenceKey === line.equivalence_key && !ownEnrollments.has(e.id),
      );
      if (clash) {
        // §4.10 / SPK-AT-004: say what is wrong without revealing who else registered or paid.
        throw errors.duplicateEntitlement(
          'This participant already holds an equivalent registration.',
          {
            basketLineId: line.basket_line_id,
          },
        );
      }
    }
  }

  /** The held lines must be exactly the quoted lines (otherwise a new quote is needed). */
  private assertBasketMatchesQuote(basket: Basket, lines: QuoteLineRow[], now: Date): void {
    if (basket.status !== 'held') {
      throw errors.resourceConflict(`The basket is ${basket.status}; it cannot be checked out.`, {
        code: 'BASKET_NOT_HELD',
        basketStatus: basket.status,
      });
    }
    const held = basket.lines.filter((l) => l.outcome === 'held');
    const quoted = new Set(lines.map((l) => l.basket_line_id));
    // SPK-PAY-014, SPK-REG-012: a basket line has one quote line for its place and one for each
    // add-on and for its priced uniform; the place lines are compared one to one, and every extra
    // must still be an add-on or the uniform of its held line.
    const places = lines.filter((q) => q.line_kind === 'registration');
    const mismatch =
      held.length !== places.length ||
      held.some((l) => !quoted.has(l.id) || !l.enrollmentId) ||
      places.some((q) => {
        const line = held.find((l) => l.id === q.basket_line_id);
        return !line || line.quantity !== q.quantity || line.offeringId !== q.offering_id;
      }) ||
      lines.some((q) => {
        if (q.line_kind === 'registration') return false;
        const line = held.find((l) => l.id === q.basket_line_id);
        if (!line) return true;
        return q.line_kind === 'addon'
          ? !line.addons.some((a) => a.addonId === q.source_id && a.quantity === q.quantity)
          : line.uniform?.offeringUniformId !== q.source_id;
      }) ||
      held.some(
        (l) =>
          l.addons.some(
            (a) =>
              !lines.some(
                (q) =>
                  q.basket_line_id === l.id && q.line_kind === 'addon' && q.source_id === a.addonId,
              ),
          ) ||
          (l.uniform !== null &&
            l.uniform.priceMinor !== null &&
            !lines.some((q) => q.basket_line_id === l.id && q.line_kind === 'uniform')),
      );
    if (mismatch) {
      throw errors.resourceConflict(
        'The basket changed since it was quoted; request a new quote.',
        {
          code: 'QUOTE_STALE',
        },
      );
    }
    if (basket.holdExpiresAt && new Date(basket.holdExpiresAt) <= now) {
      throw errors.resourceConflict('The hold on this basket has expired.', {
        code: 'HOLD_EXPIRED',
      });
    }
  }

  private async prepare(
    trx: Trx,
    principal: Principal,
    quoteSnapshot: QuoteRow,
    quoteLines: QuoteLineRow[],
    basket: Basket,
    payment: CheckoutPaymentChoice,
    input: CreateCheckoutInput,
    correlationId: string | null,
    startedFrom: PaymentStartedFrom,
  ): Promise<{ checkoutId: string; attemptId: string | null }> {
    const organizationId = organizationOf(principal);
    const now = this.clock.now();
    const quote = await this.quotes.load(trx, organizationId, quoteSnapshot.id, true);
    if (!quote) throw errors.protectedNotFound('quote');
    if (quote.status !== 'active' || new Date(quote.expires_at) <= now) throw errors.quoteExpired();
    // SPK-PAY-017 (PA-16): a saved method is the payer's own, named by the payer, and active.
    if (payment.kind === 'provider' && payment.paymentMethodId) {
      const method = await this.methods.requireOwnForPayment(
        trx,
        principal,
        organizationId,
        payment.paymentMethodId,
        quote.payer_person_id,
      );
      payment = { ...payment, token: method.provider_method_ref as string };
    }
    const actor = principal;
    const orderId = newId();
    const checkoutId = newId();
    // SPK-REG-007 and the hold: enrollment refuses when approval is pending or the hold lapsed.
    await this.basketPort.assertPaymentPermitted(trx, organizationId, basket.id);
    const operationId = await this.operations.create(trx, {
      organizationId,
      kind: 'finance.registration_checkout',
      requestedBy: principal,
      correlationId,
      input: { quoteId: quote.id, basketId: basket.id },
      status: 'running',
      // §4.9, §4.11 step 4: the checkout key names this operation, not the basket hold's.
      primary: true,
      // §4.14: the checkout outcome is read as the checkout is (its payer or finance readers).
      readScope: { action: FinanceActions.readCheckout, subjectPersonIds: [quote.payer_person_id] },
    });
    // FIN-04 (§4.11 step 4, SPK-UX-001, ENR-06): the basket and every pending enrollment record
    // this checkout's operation, so a pending registration names the checkout it waits for.
    const started = await this.basketPort.startCheckout(
      trx,
      organizationId,
      basket.id,
      orderId,
      actor,
      operationId,
    );
    const policyReferences = quote.policy_references;
    await trx
      .insertInto('orders')
      .values({
        id: orderId,
        organization_id: organizationId,
        quote_id: quote.id,
        basket_id: basket.id,
        payer_person_id: quote.payer_person_id,
        currency: quote.currency,
        total_minor: quote.total_minor,
        credits_applied_minor: quote.credits_applied_minor,
        due_now_minor: quote.due_now_minor,
        paid_at: null,
        fulfilled_at: null,
        canceled_at: null,
        cancel_reason: null,
        policy_references: json(policyReferences),
        created_by: json(snapshotActor(principal)),
        created_by_person_id: principal.personId,
      })
      .execute();
    const lineByBasketLine = new Map(started.lines.map((l) => [l.id, l]));
    const orderLineIds = new Map(quoteLines.map((line) => [line.id, newId()]));
    await trx
      .insertInto('order_lines')
      .values(
        quoteLines.map((line) => ({
          id: orderLineIds.get(line.id) as string,
          organization_id: organizationId,
          order_id: orderId,
          quote_line_id: line.id,
          sequence: line.sequence,
          basket_line_id: line.basket_line_id,
          enrollment_id:
            lineByBasketLine.get(line.basket_line_id)?.enrollmentId ?? line.enrollment_id,
          participant_person_id: line.participant_person_id,
          offering_id: line.offering_id,
          description: line.description,
          quantity: line.quantity,
          price_rule_id: line.price_rule_id,
          unit_price_minor: line.unit_price_minor,
          base_amount_minor: line.base_amount_minor,
          discount_minor: line.discount_minor,
          tax_minor: line.tax_minor,
          fee_minor: line.fee_minor,
          total_minor: line.total_minor,
          currency: line.currency,
          // SPK-PAY-002: the historical purchase keeps its price and policy basis.
          price_basis: json({
            quoteId: quote.id,
            quoteLineId: line.id,
            priceRuleId: line.price_rule_id,
            unitPriceMinor: line.unit_price_minor,
            discounts: line.discount_lines,
            charges: line.charge_lines,
            // SPK-PAY-013, SPK-PAY-015: the sessions counted and the member price decision the
            // quote recorded travel with the purchase; a later change of sessions or membership
            // never re-prices it. Absent for a plain term price, as before. SPK-PAY-014,
            // SPK-REG-012: an add-on or uniform line keeps its own basis under its kind.
            ...(line.price_basis
              ? {
                  [line.line_kind === 'registration' ? 'pricing' : line.line_kind]:
                    line.price_basis,
                }
              : {}),
          }),
          policy_references: json(line.policy_references),
          line_kind: line.line_kind,
          source_id: line.source_id,
        })),
      )
      .execute();

    // Obligations: the due-now part (credits applied are allocations against it) and, for an
    // installment plan, one obligation per future installment (SPK-PAY-002 "future obligations").
    const payerPersonId = quote.payer_person_id;
    const firstAmount = quote.due_now_minor + quote.credits_applied_minor;
    let planId: string | null = null;
    const future = quote.future_obligations as unknown as FutureObligation[];
    let firstObligationId: string | null = null;
    if (quote.payment_plan === 'installments') {
      // SPK-PAY-002: the plan's retry and notice terms come from the installment policy the quote
      // recorded (the one its schedule was computed with), not from a version approved since.
      const resolved = await this.policy.resolveRecorded(
        organizationId,
        quote.policy_references as unknown as QuotePolicyReferences,
        trx,
      );
      planId = newId();
      const token = payment.kind === 'provider' ? payment.token : '';
      await trx
        .insertInto('installment_plans')
        .values({
          id: planId,
          organization_id: organizationId,
          order_id: orderId,
          payer_person_id: payerPersonId,
          currency: quote.currency,
          // R3-TIME-MONEY-08 (SPK-PAY-006, SPK-PAY-004): the plan total is what its installments
          // add up to, the order total; credits applied are allocations against installment 1,
          // never a reduction of the total (migration 0617 refuses a plan whose installments
          // differ from it).
          total_minor: quote.total_minor,
          installment_count: future.length + 1,
          payment_authorization: json({
            paymentMethodRef: token,
            authorizedAt: now.toISOString(),
            authorizedByPersonId: principal.personId,
          }),
          payment_method_id: payment.kind === 'provider' ? payment.paymentMethodId : null,
          source_obligation_id: null,
          retry_policy: json(resolved.config.installments.retry),
          notice_policy: json({ daysBefore: resolved.config.installments.noticeDaysBefore }),
          policy_version_id: resolved.references.installmentPolicyVersionId,
          created_by: json(snapshotActor(principal)),
          completed_at: null,
          defaulted_at: null,
          canceled_at: null,
        })
        .execute();
      const schedule = [
        { sequence: 1, dueAt: now.toISOString(), amountMinor: quote.due_now_minor },
        ...future,
      ];
      for (const step of schedule) {
        const installmentId = newId();
        const amount = step.sequence === 1 ? firstAmount : step.amountMinor;
        const obligation = await this.facts.createObligation(trx, {
          organizationId,
          debtorKind: 'person',
          debtorPersonId: payerPersonId,
          debtorTeamEntryId: null,
          mode: 'individual',
          responsiblePayerPersonId: null,
          sourceKind: 'installment',
          sourceId: installmentId,
          orderId,
          installmentPlanId: planId,
          description: `Installment ${step.sequence} of ${schedule.length}`,
          amountMinor: amount,
          currency: quote.currency,
          dueAt: new Date(step.dueAt),
          actor,
          correlationId,
        });
        if (step.sequence === 1) firstObligationId = obligation.id;
        await trx
          .insertInto('installments')
          .values({
            id: installmentId,
            organization_id: organizationId,
            plan_id: planId,
            sequence: step.sequence,
            obligation_id: obligation.id,
            amount_minor: amount,
            currency: quote.currency,
            due_at: new Date(step.dueAt),
            original_due_at: new Date(step.dueAt),
            status: 'scheduled',
            attempt_count: step.sequence === 1 ? 1 : 0,
            last_attempt_at: step.sequence === 1 ? now : null,
            last_failure_reason: null,
            next_retry_at: null,
            paid_at: null,
            failed_at: null,
            extension_reason: null,
            notice_sent_at: null,
          })
          .execute();
        if (step.sequence > 1) {
          const days = resolved.config.installments.noticeDaysBefore;
          const dueAt = new Date(step.dueAt);
          await this.outbox.enqueue(trx, FinanceEvents.installmentNoticeDue, {
            organizationId,
            aggregateType: 'installment',
            aggregateId: installmentId,
            correlationId,
            availableAt: new Date(Math.max(now.getTime(), daysFrom(dueAt, -days).getTime())),
            payload: { organizationId, installmentId },
          });
        }
      }
    } else if (firstAmount > 0) {
      const obligation = await this.facts.createObligation(trx, {
        organizationId,
        debtorKind: 'person',
        debtorPersonId: payerPersonId,
        debtorTeamEntryId: null,
        mode: 'individual',
        responsiblePayerPersonId: null,
        sourceKind: 'order',
        sourceId: orderId,
        orderId,
        installmentPlanId: null,
        description: 'Registration order',
        amountMinor: firstAmount,
        currency: quote.currency,
        dueAt: now,
        actor,
        correlationId,
      });
      firstObligationId = obligation.id;
    }

    // Credits applied (SPK-PAY-009, invariant 7) and discount redemptions (catalog, invariant 7).
    // SPK-IAM-007 (R2-LIFECYCLES-02): a credit of a record merged into the payer is the payer's.
    const creditOwners =
      (quote.applied_credits as unknown as AppliedCredit[]).length > 0
        ? await this.scope.idsOf(organizationId, payerPersonId, trx)
        : [payerPersonId];
    for (const credit of quote.applied_credits as unknown as AppliedCredit[]) {
      const redeemed = await this.facts.redeemCredit(trx, {
        organizationId,
        creditId: credit.creditId,
        amountMinor: credit.amountMinor,
        currency: quote.currency,
        use: 'registration',
        ownerPersonIds: creditOwners,
        referenceType: 'order',
        referenceId: orderId,
        obligationId: firstObligationId as string,
        actor,
        correlationId,
      });
      if (redeemed.replayed) {
        // SPK-PAY-002/009: the order was created in this transaction, so an existing redemption
        // can only mean the quote applied the same credit twice. The whole preparation rolls
        // back rather than recording credits that were never redeemed.
        throw errors.internal('A quote applied the same credit twice.');
      }
    }
    // R3-TIME-MONEY-01 (SPK-PAY-003): each applied discount is redeemed once per participant whose
    // lines it reduced, in that participant's name: the person catalog's per-person evaluation and
    // its per-person guard (0207/0208) count, so a per-person limit is never offered and then
    // refused. Each redemption also takes one unit of the discount's organization-wide
    // `redemption_limit` (a Proposed engineering default pending POL-011 / DEC-007). Catalog's
    // evaluation discounts only as many participants, in line order, as that limit has
    // redemptions left (R3-TIME-MONEY-01b), so the quote and this redemption agree; the
    // DISCOUNT_REDEMPTION_LIMIT refusal remains for a concurrent checkout that used the last
    // redemptions first (`__tests__/discount-redemption.spec.ts`).
    const redemptions = participantRedemptions(
      quote.discounts as unknown as QuoteDiscountLine[],
      quoteLines.map((line) => ({
        orderLineId: orderLineIds.get(line.id) as string,
        sequence: line.sequence,
        participantPersonId: line.participant_person_id,
        discounts: line.discount_lines as unknown as QuoteDiscountLine[],
      })),
    );
    for (const redemption of redemptions) {
      await this.pricing.redeemDiscount(trx, organizationId, {
        discountDefinitionId: redemption.discountDefinitionId,
        referenceType: DISCOUNT_REDEMPTION_REFERENCE,
        referenceId: redemption.orderLineId,
        personId: redemption.personId,
        amountMinor: redemption.amountMinor,
        currency: quote.currency,
        actor,
        correlationId,
      });
    }

    await trx
      .insertInto('checkouts')
      .values({
        id: checkoutId,
        organization_id: organizationId,
        quote_id: quote.id,
        order_id: orderId,
        basket_id: basket.id,
        payer_person_id: payerPersonId,
        requested_by: json(snapshotActor(principal)),
        requested_by_person_id: principal.personId,
        status: 'prepared',
        payment_kind: payment.kind,
        hold_ids: json(started.holds.filter((h) => h.status === 'active').map((h) => h.id)),
        enrollment_ids: json(
          started.lines.map((l) => l.enrollmentId).filter((id): id is string => !!id),
        ),
        payment_attempt_id: null,
        cash_tender_id: null,
        operation_id: operationId,
        failure_code: null,
        failure_details: null,
        recovery: null,
        completed_at: null,
        aborted_at: null,
        compensated_at: null,
        recovery_required_at: null,
      })
      .execute();
    await trx
      .updateTable('quotes')
      .set({
        status: 'consumed',
        consumed_at: now,
        consumed_by_checkout_id: checkoutId,
        revision: quote.revision + 1,
      })
      .where('id', '=', quote.id)
      .where('revision', '=', quote.revision)
      .execute();

    let attemptId: string | null = null;
    if (payment.kind === 'provider') {
      const attempt = await this.payments.createAttemptInTrx(trx, {
        organizationId,
        purpose: 'checkout',
        checkoutId,
        orderId,
        // §4.7 invariant 5 (payment_attempts_live_obligation_idx): the checkout charge names the
        // obligation it pays, so no installment charge of the same debt can be live beside it.
        obligationId: firstObligationId,
        installmentId: null,
        payerPersonId,
        amountMinor: quote.due_now_minor,
        currency: quote.currency,
        paymentMethodRef: payment.token,
        paymentMethodId: payment.paymentMethodId,
        // §4.11 step 10: a card page takes no money once the place is given up.
        actionClosesAt: started.holdExpiresAt ? new Date(started.holdExpiresAt) : null,
        startedFrom,
        actor,
      });
      attemptId = attempt.id;
      await trx
        .updateTable('checkouts')
        .set({ payment_attempt_id: attempt.id })
        .where('id', '=', checkoutId)
        .execute();
    } else if (payment.kind === 'cash') {
      await this.recordCashForCheckout(
        trx,
        principal,
        checkoutId,
        orderId,
        firstObligationId,
        quote,
        payment.payment,
        operationId,
        correlationId,
      );
    } else {
      // Fully covered by credits: nothing to collect, finalize directly.
      await this.markOrderPaid(trx, organizationId, orderId, now);
      await this.markPaymentReceived(
        trx,
        organizationId,
        checkoutId,
        orderId,
        null,
        operationId,
        correlationId,
      );
    }

    // Durable follow-ups: started, and the abandonment timer after the hold expiry.
    const holdExpiry = started.holdExpiresAt ? new Date(started.holdExpiresAt) : now;
    await this.outbox.enqueue(trx, FinanceEvents.checkoutStarted, {
      organizationId,
      aggregateType: 'checkout',
      aggregateId: checkoutId,
      correlationId,
      operationId,
      payload: { organizationId, checkoutId, orderId, basketId: basket.id },
    });
    await this.outbox.enqueue(trx, FinanceEvents.checkoutExpiryDue, {
      organizationId,
      aggregateType: 'checkout',
      aggregateId: checkoutId,
      correlationId,
      operationId,
      availableAt: minutesFrom(holdExpiry, this.policy.configuration.checkoutAbandonGraceMinutes),
      payload: { organizationId, checkoutId },
    });
    await this.audit.record(trx, {
      organizationId,
      actor: principal,
      action: FinanceActions.checkout.id,
      targetType: 'checkout',
      targetId: checkoutId,
      afterRevision: 1,
      correlationId,
      operationId,
      details: {
        quoteId: quote.id,
        orderId,
        basketId: basket.id,
        dueNowMinor: quote.due_now_minor,
        currency: quote.currency,
        paymentKind: payment.kind,
        installmentPlanId: planId,
        authorizeFutureInstallments: input.authorizeFutureInstallments,
      },
    });
    return { checkoutId, attemptId };
  }

  private async recordCashForCheckout(
    trx: Trx,
    principal: Principal,
    checkoutId: string,
    orderId: string,
    obligationId: string | null,
    quote: QuoteRow,
    payment: CashPayment,
    operationId: string,
    correlationId: string | null,
    from: 'prepared' | 'awaiting_payment' = 'prepared',
  ): Promise<void> {
    const organizationId = quote.organization_id;
    await this.authorization.require(principal, FinanceActions.recordTender, {
      type: 'cash_tender',
      organizationId,
      facilityId: payment.facilityId,
    });
    const now = this.clock.now();
    const tenderId = newId();
    await trx
      .insertInto('cash_tenders')
      .values({
        id: tenderId,
        organization_id: organizationId,
        facility_id: payment.facilityId,
        tender_kind: payment.tenderKind,
        payer_person_id: quote.payer_person_id,
        amount_minor: quote.due_now_minor,
        currency: quote.currency,
        obligation_id: obligationId,
        checkout_id: checkoutId,
        evidence: json(payment.evidence),
        recorded_by: json(snapshotActor(principal)),
        recorded_by_person_id: principal.personId as string,
        recorded_at: now,
        reconciliation_id: null,
      })
      .execute()
      .catch(
        unknownRecord({
          cash_tenders_organization_id_facility_id_fkey: () =>
            errors.notFound('facility', payment.facilityId),
        }),
      );
    const recorded = await this.facts.recordReceipt(trx, {
      organizationId,
      sourceKind: 'cash_tender',
      cashTenderId: tenderId,
      payerPersonId: quote.payer_person_id,
      amountMinor: quote.due_now_minor,
      currency: quote.currency,
      processorFeeMinor: 0,
      cashAccount: 'cash_on_hand',
      obligationId,
      orderId,
      receivedAt: now,
      actor: principal,
      correlationId,
      operationId,
    });
    await trx
      .updateTable('checkouts')
      .set({ cash_tender_id: tenderId })
      .where('id', '=', checkoutId)
      .execute();
    await this.markOrderPaid(trx, organizationId, orderId, now);
    await this.outbox.enqueue(trx, FinanceEvents.cashTenderRecorded, {
      organizationId,
      aggregateType: 'cash_tender',
      aggregateId: tenderId,
      correlationId,
      payload: {
        organizationId,
        cashTenderId: tenderId,
        facilityId: payment.facilityId,
        amountMinor: quote.due_now_minor,
        currency: quote.currency,
      },
    });
    await this.paymentNotices.announce(trx, organizationId, tenderId, correlationId);
    await this.markPaymentReceived(
      trx,
      organizationId,
      checkoutId,
      orderId,
      recorded.receipt.id,
      operationId,
      correlationId,
      from,
    );
  }

  /**
   * To finalizing for evidence available inside the transaction: cash or credits when the checkout
   * is prepared, or a desk payment that finishes one whose card payment failed.
   */
  private async markPaymentReceived(
    trx: Trx,
    organizationId: string,
    checkoutId: string,
    orderId: string,
    receiptId: string | null,
    operationId: string,
    correlationId: string | null,
    from: 'prepared' | 'awaiting_payment' = 'prepared',
  ): Promise<void> {
    await trx
      .updateTable('checkouts')
      .set((eb) => ({
        status: CheckoutMachine.next(from, 'payment_succeeded'),
        revision: eb('revision', '+', 1),
      }))
      .where('organization_id', '=', organizationId)
      .where('id', '=', checkoutId)
      .execute();
    await this.outbox.enqueue(trx, FinanceEvents.checkoutPaymentReceived, {
      organizationId,
      aggregateType: 'checkout',
      aggregateId: checkoutId,
      correlationId,
      operationId,
      payload: { organizationId, checkoutId, orderId, receiptId },
    });
  }

  // -------------------------------------------------------------------------------------------
  // POST /registration-checkouts/{id}/payments
  // -------------------------------------------------------------------------------------------

  async retryPayment(
    principal: Principal,
    id: string,
    input: RetryCheckoutPaymentInput,
    correlationId: string | null,
    startedFrom: PaymentStartedFrom = 'app',
  ): Promise<Checkout> {
    const organizationId = organizationOf(principal);
    // SPK-PAY-007: a card page (or bank step) still open for this checkout is closed first, so it
    // can never be paid besides what is paid now. Decided again under the lock below.
    const waiting = await this.finalizer.load(this.db, organizationId, id);
    if (!waiting) throw errors.protectedNotFound('checkout');
    await this.requirePayer(principal, waiting);
    if (input.tender) {
      await this.authorization.require(principal, FinanceActions.recordTender, {
        type: 'cash_tender',
        organizationId,
        facilityId: input.tender.facilityId,
      });
      // What the desk cannot do here is refused before the family's page is touched.
      await this.facts.assertFacility(this.db, organizationId, input.tender.facilityId);
      await this.quoteForTender(this.db, waiting);
    }
    await this.payments.closeForAnotherPayment(
      organizationId,
      { checkoutId: id },
      null,
      correlationId,
    );
    const attemptId = await this.uow.run(async ({ trx }) => {
      const checkout = await this.finalizer.load(trx, organizationId, id, true);
      if (!checkout) throw errors.protectedNotFound('checkout');
      await this.requirePayer(principal, checkout);
      if (checkout.status !== 'awaiting_payment' && checkout.status !== 'prepared') {
        throw errors.invalidTransition('Checkout', checkout.status, 'retry_payment');
      }
      if (checkout.payment_kind !== 'provider') {
        throw errors.validation('Only provider payments are retried.');
      }
      const live = await this.payments.liveAttempt(trx, organizationId, { checkoutId: id });
      if (live) {
        // SPK-PAY-007: no second charge while an outcome is pending or unknown.
        throw errors.paymentOutcomeUnknown(
          await outcomeUnknownDetails(this.authorization, principal, live),
        );
      }
      const basket = await this.basketPort.getBasket(organizationId, checkout.basket_id, trx);
      if (basket?.holdExpiresAt && new Date(basket.holdExpiresAt) <= this.clock.now()) {
        throw errors.resourceConflict('The hold on this basket has expired.', {
          code: 'HOLD_EXPIRED',
        });
      }
      const order = await trx
        .selectFrom('orders')
        .selectAll()
        .where('organization_id', '=', organizationId)
        .where('id', '=', checkout.order_id)
        .executeTakeFirstOrThrow();
      // §4.11, SPK-PAY-005 (MONEY-01): a checkout still awaiting payment has received nothing of
      // its own; money already received for its order came another way and is never charged again.
      const received = await trx
        .selectFrom('receipts')
        .select('id')
        .where('organization_id', '=', organizationId)
        .where('order_id', '=', order.id)
        .executeTakeFirst();
      if (received) {
        throw errors.resourceConflict(
          'Money was already received for this order; it is not charged again.',
          { code: 'CHECKOUT_MONEY_RECEIVED', receiptId: received.id },
        );
      }
      // The obligation the capture will be allocated to (as PaymentsService.onCaptured does).
      const due = await trx
        .selectFrom('obligations')
        .select('id')
        .where('organization_id', '=', organizationId)
        .where('order_id', '=', order.id)
        .where('status', '=', 'open')
        .orderBy('due_at')
        .orderBy('created_at')
        .executeTakeFirst();
      if (input.tender) {
        await this.finishWithTender(
          trx,
          principal,
          checkout,
          input.tender,
          due?.id ?? null,
          correlationId,
        );
        return null;
      }
      const plan = await trx
        .selectFrom('installment_plans')
        .select('id')
        .where('organization_id', '=', organizationId)
        .where('order_id', '=', order.id)
        .where('status', '=', 'active')
        .executeTakeFirst();
      // SPK-PAY-006, SPK-PAY-017: the method paid with here is the one later installments charge.
      if (plan && !input.paymentMethodId) {
        throw await this.methods.savedMethodRequired(organizationId, trx);
      }
      // SPK-PAY-017 (PA-16): a one-time token, the card page, or the payer's own saved method.
      const method = await this.methods.resolveForPayment(
        trx,
        principal,
        organizationId,
        checkout.payer_person_id,
        input,
      );
      const attempt = await this.payments.createAttemptInTrx(trx, {
        organizationId,
        purpose: 'checkout',
        checkoutId: id,
        orderId: order.id,
        obligationId: due?.id ?? null,
        payerPersonId: checkout.payer_person_id,
        amountMinor: order.due_now_minor,
        currency: order.currency,
        paymentMethodRef: method.paymentMethodRef,
        paymentMethodId: method.paymentMethodId,
        actionClosesAt: basket?.holdExpiresAt ? new Date(basket.holdExpiresAt) : null,
        startedFrom,
        actor: principal,
      });
      await trx
        .updateTable('checkouts')
        .set({
          payment_attempt_id: attempt.id,
          failure_code: null,
          failure_details: null,
          revision: checkout.revision + 1,
        })
        .where('id', '=', id)
        .where('revision', '=', checkout.revision)
        .execute();
      if (plan) {
        // Keep the authorization for future installments on the method that paid.
        await trx
          .updateTable('installment_plans')
          .set((eb) => ({
            payment_authorization: json({
              paymentMethodRef: method.paymentMethodRef,
              authorizedAt: this.clock.now().toISOString(),
              authorizedByPersonId: principal.personId,
            }),
            payment_method_id: method.paymentMethodId,
            revision: eb('revision', '+', 1),
          }))
          .where('organization_id', '=', organizationId)
          .where('order_id', '=', order.id)
          .where('status', '=', 'active')
          .execute();
      }
      await this.audit.record(trx, {
        organizationId,
        actor: principal,
        action: 'finance.retry_checkout_payment',
        targetType: 'checkout',
        targetId: id,
        beforeRevision: checkout.revision,
        afterRevision: checkout.revision + 1,
        correlationId,
        operationId: checkout.operation_id,
        details: { paymentAttemptId: attempt.id },
      });
      return attempt.id;
    });
    if (attemptId) await this.payments.execute(organizationId, attemptId, correlationId);
    await this.settle(organizationId, id, correlationId);
    const row = await this.finalizer.load(this.db, organizationId, id);
    return this.view(this.db, row as CheckoutRow, await this.scope.selfIds(principal));
  }

  /** The checkout's payer, or desk staff through a role holding the action (R4-AUTHZ-TARGETS-01). */
  private async requirePayer(principal: Principal, checkout: CheckoutRow): Promise<void> {
    const organizationId = checkout.organization_id;
    await this.authorization.require(principal, FinanceActions.checkout, {
      type: 'checkout',
      id: checkout.id,
      organizationId,
      subjectPersonIds: [checkout.payer_person_id],
      protected: true,
    });
    if (
      principal.personId !== checkout.payer_person_id &&
      !(await staffAuthority(this.authorization, principal, FinanceActions.checkout, {
        type: 'checkout',
        organizationId,
      }))
    ) {
      throw errors.protectedNotFound('checkout');
    }
  }

  /**
   * POST /registration-checkouts/{id}/abort. An open card page is closed first, so nobody pays on
   * it after the place is given up; without the provider's answer nothing is given up (§4.11).
   */
  async abort(
    principal: Principal,
    id: string,
    input: AbortCheckoutInput,
    correlationId: string | null,
  ): Promise<Checkout> {
    const organizationId = organizationOf(principal);
    const waiting = await this.finalizer.load(this.db, organizationId, id);
    if (!waiting) throw errors.protectedNotFound('checkout');
    await this.authorization.require(principal, FinanceActions.checkout, {
      type: 'checkout',
      id,
      organizationId,
      subjectPersonIds: [waiting.payer_person_id],
      protected: true,
    });
    assertExpectedRevision(input.expectedRevision, waiting.revision);
    const closed = await this.payments.closeForAnotherPayment(
      organizationId,
      { checkoutId: id },
      null,
      correlationId,
    );
    // Closing a page moves the revision this command has just checked.
    const expectedRevision =
      closed > 0 && input.expectedRevision !== undefined
        ? (await this.finalizer.load(this.db, organizationId, id))?.revision
        : input.expectedRevision;
    await this.finalizer.abort(principal, id, { ...input, expectedRevision }, correlationId);
    return this.afterCommand(principal, id);
  }

  /**
   * SPK-PAY-012: the card payment of this checkout failed and the family pays at the desk instead.
   * The same checkout, order and hold are finished with the money taken, so nothing is registered
   * or charged twice. `retryPayment` has already refused a payment on its way or of unknown
   * outcome, a hold that ended, and an order that received money.
   */
  private async finishWithTender(
    trx: Trx,
    principal: Principal,
    checkout: CheckoutRow,
    tender: CashPayment,
    obligationId: string | null,
    correlationId: string | null,
  ): Promise<void> {
    const organizationId = checkout.organization_id;
    if (checkout.status !== 'prepared' && checkout.status !== 'awaiting_payment') {
      throw errors.invalidTransition('Checkout', checkout.status, 'retry_payment');
    }
    const quote = await this.quoteForTender(trx, checkout);
    await trx
      .updateTable('checkouts')
      .set({
        payment_kind: 'cash',
        failure_code: null,
        failure_details: null,
        revision: checkout.revision + 1,
      })
      .where('organization_id', '=', organizationId)
      .where('id', '=', checkout.id)
      .where('revision', '=', checkout.revision)
      .execute();
    await this.recordCashForCheckout(
      trx,
      principal,
      checkout.id,
      checkout.order_id,
      obligationId,
      quote,
      tender,
      checkout.operation_id,
      correlationId,
      checkout.status,
    );
    await this.audit.record(trx, {
      organizationId,
      actor: principal,
      action: 'finance.retry_checkout_payment',
      targetType: 'checkout',
      targetId: checkout.id,
      beforeRevision: checkout.revision,
      afterRevision: checkout.revision + 1,
      correlationId,
      operationId: checkout.operation_id,
      details: { tenderKind: tender.tenderKind, facilityId: tender.facilityId },
    });
  }

  private async quoteForTender(db: Reader, checkout: CheckoutRow): Promise<QuoteRow> {
    const quote = await this.quotes.load(db, checkout.organization_id, checkout.quote_id);
    if (!quote) throw errors.internal('the checkout has no quote');
    if (quote.payment_plan === 'installments') {
      throw errors.validation(
        'A payment plan needs a card for the later payments. Start again and pay the full amount at the desk.',
        { field: 'tender' },
      );
    }
    return quote;
  }

  private async markOrderPaid(
    trx: Trx,
    organizationId: string,
    orderId: string,
    at: Date,
  ): Promise<void> {
    await trx
      .updateTable('orders')
      .set((eb) => ({ payment_status: 'paid', paid_at: at, revision: eb('revision', '+', 1) }))
      .where('organization_id', '=', organizationId)
      .where('id', '=', orderId)
      .where('payment_status', '=', 'awaiting_payment')
      .execute();
  }

  /** Re-reads a checkout after a command and settles any follow-up that can run now. */
  async afterCommand(principal: Principal, checkoutId: string): Promise<Checkout> {
    const organizationId = organizationOf(principal);
    await this.settle(organizationId, checkoutId, null);
    const fresh = await this.finalizer.load(this.db, organizationId, checkoutId);
    return this.view(this.db, fresh as CheckoutRow, await this.scope.selfIds(principal));
  }
}
