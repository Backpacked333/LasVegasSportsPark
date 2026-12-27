import { Inject, Injectable, Logger } from '@nestjs/common';
import {
  CheckoutMachine,
  DomainError,
  PaymentAttemptMachine,
  errors,
  newId,
  type PaymentAttempt,
  type PaymentDetail,
  type PaymentAttemptEvent,
  type PaymentAttemptState,
  type Principal,
} from '@sportspark/contracts';
import {
  isUniqueViolation,
  json,
  type Database,
  type Db,
  type EvidenceSource,
  type PaymentAttemptPurpose,
  type PaymentStartedFrom,
} from '@sportspark/db';
import { sql, type ExpressionBuilder } from 'kysely';
import {
  APP_CONFIG,
  AuditWriter,
  AuthorizationService,
  CLOCK,
  DATABASE,
  OperationalExceptions,
  Outbox,
  UnitOfWork,
  creationStampNow,
  snapshotActor,
  type AppConfig,
  type Clock,
  type Trx,
} from '../../../kernel';
import { FinanceActions } from '../finance.actions';
import { FinanceEvents } from '../finance.events';
import {
  HOSTED_PAGE_METHOD_REF,
  PAYMENT_PROVIDER_PORT,
  type PaymentProviderPort,
  type ProviderActionPayload,
  type ProviderCustomer,
  type ProviderPaymentLookup,
  type ProviderPaymentResult,
  type ProviderPaymentStatus,
} from '../finance.ports';
import {
  paymentReturnUrl,
  LIVE_ATTEMPT_STATES,
  financeSystem,
  hoursFrom,
  iso,
  isoOrNull,
  minutesFrom,
  organizationOf,
  outcomeUnknownDetails,
  refundableAvailableMinor,
  resolveSettledExceptions,
  toPaymentAttempt,
  type PaymentAttemptRow,
  type Reader,
  type ReceiptRow,
} from '../finance.shared';
import { FinanceCustomerScope } from './customer-scope';
import { FinancePolicyResolver } from './finance-policy.resolver';
import { MoneyFacts } from './money-facts.service';
import { disputeStanding } from './payment-disputes.service';
import { PaymentFeesService } from './payment-fees.service';
import { ProviderCustomersService } from './provider-customers.service';
import { PayTimePlanUndo } from './pay-time-plan-undo.service';
import { PosSaleFinalizer } from './pos/pos-sale-finalizer.service';

export interface CreateAttemptInput {
  organizationId: string;
  purpose: PaymentAttemptPurpose;
  checkoutId?: string | null;
  orderId?: string | null;
  obligationId?: string | null;
  contributionRequestId?: string | null;
  installmentId?: string | null;
  /** FIN-06: the point-of-sale sale a card tender pays (purpose `pos_sale`). */
  posSaleId?: string | null;
  payerPersonId: string;
  amountMinor: number;
  currency: string;
  paymentMethodRef: string;
  /**
   * SPK-PAY-017: the payer's saved method `paymentMethodRef` is the reference of. The database
   * refuses an attempt whose payer is not the method's owner (0698).
   */
  paymentMethodId?: string | null;
  /**
   * `HOSTED_PAGE_METHOD_REF`: until when the provider's page may take the money (the end of the
   * held place). Without it the page is open for `cardPageMinutes`.
   */
  actionClosesAt?: Date | null;
  /** The client the payer used; `app` when the system or the desk starts the payment. */
  startedFrom?: PaymentStartedFrom;
  actor: Principal;
}

export interface PaymentEvidence {
  status: ProviderPaymentStatus;
  providerReference: string | null;
  /** The payment behind a hosted page: what refunds and disputes name. */
  chargeReference?: string | null;
  amountMinor?: number | null;
  currency?: string | null;
  /** Null or absent: the provider has not said yet (never "no fee"). */
  feeMinor?: number | null;
  failureReason?: string | null;
  actionPayload?: ProviderActionPayload | null;
  source: EvidenceSource;
  inboxEventId?: string | null;
  sequence?: number | null;
}

export interface EvidenceOutcome {
  attempt: PaymentAttemptRow;
  changed: boolean;
  /** The receipt of a capture; null otherwise and for point-of-sale card tenders (FIN-06). */
  receipt: ReceiptRow | null;
  overpaymentCreditId: string | null;
  conflict: boolean;
}

const EVENT_FOR: Record<ProviderPaymentStatus, PaymentAttemptEvent> = {
  succeeded: 'succeed',
  failed: 'fail',
  canceled: 'cancel',
  requires_action: 'require_action',
  processing: 'process',
};
const LIVE: PaymentAttemptState[] = [...LIVE_ATTEMPT_STATES];

/**
 * What the payer reads on the provider's page. It names no person, team or offering: the line is
 * kept by the provider.
 */
const PAGE_LINE: Record<PaymentAttemptPurpose, string> = {
  checkout: 'Registration',
  obligation: 'Account balance',
  contribution: 'Team fee share',
  installment: 'Installment',
  pos_sale: 'Front desk purchase',
};

/**
 * Why a card page was closed on somebody's request. The payer asked for it (or pays another way, or
 * the fee was paid without it), so they are not told afterwards that "a payment did not go through".
 */
export const PAGE_CLOSED_ON_REQUEST = 'card_page_closed_on_request';

/** The live attempts a command wants out of its way (`closeForAnotherPayment`). */
export type PaymentTarget =
  | { checkoutId: string }
  /**
   * With the player's share of a team fee the money is for: the one named, else whatever share
   * these people (one person and their merged records) were asked for or are paying.
   */
  | {
      obligationId: string;
      contributionRequestId?: string | null;
      shareOf?: readonly string[];
    };

function resultEvidence(
  result: ProviderPaymentResult | null,
  source: EvidenceSource,
): PaymentEvidence {
  return result
    ? { ...result, source }
    : {
        status: 'canceled',
        providerReference: null,
        failureReason: 'provider_has_no_record',
        source,
      };
}

/**
 * Payment attempts (PaymentAttemptMachine, SPK-PAY-007, §4.11 steps 5–7). The attempt is created
 * in the business transaction; the provider is called OUTSIDE any transaction with the attempt
 * id as idempotency key; the outcome is recorded as a fact in a new transaction. A timeout is
 * `unknown` — never `failed` — with an owned exception, and no second charge is possible until
 * authoritative evidence (synchronous result, webhook through the kernel inbox, or reconciliation
 * lookup) resolves it. Evidence that contradicts a terminal state raises an exception and changes
 * nothing; an older non-terminal event never moves the state back.
 */
@Injectable()
export class PaymentsService {
  private readonly logger = new Logger(PaymentsService.name);

  constructor(
    @Inject(DATABASE) private readonly db: Db,
    @Inject(CLOCK) private readonly clock: Clock,
    @Inject(PAYMENT_PROVIDER_PORT) private readonly provider: PaymentProviderPort,
    private readonly uow: UnitOfWork,
    private readonly authorization: AuthorizationService,
    private readonly audit: AuditWriter,
    private readonly outbox: Outbox,
    private readonly exceptions: OperationalExceptions,
    private readonly facts: MoneyFacts,
    private readonly policy: FinancePolicyResolver,
    private readonly posSales: PosSaleFinalizer,
    private readonly scope: FinanceCustomerScope,
    private readonly payTimePlanUndo: PayTimePlanUndo,
    private readonly fees: PaymentFeesService,
    private readonly customers: ProviderCustomersService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  get providerName(): string {
    return this.provider.name;
  }

  async load(
    db: Reader,
    organizationId: string,
    id: string,
    forUpdate = false,
  ): Promise<PaymentAttemptRow | undefined> {
    let q = db
      .selectFrom('payment_attempts')
      .selectAll()
      .where('organization_id', '=', organizationId)
      .where('id', '=', id);
    if (forUpdate) q = q.forUpdate();
    return q.executeTakeFirst();
  }

  /**
   * GET /payments/{id}: the payer or finance readers; anyone else learns nothing (§4.10). FIN-02
   * (SPK-PAY-008, SCR-S-37): with what can still be refunded and the payment's earlier refunds.
   */
  async get(principal: Principal, id: string): Promise<PaymentDetail> {
    const organizationId = organizationOf(principal);
    const row = await this.load(this.db, organizationId, id);
    if (!row) throw errors.protectedNotFound('payment');
    await this.authorization.require(principal, FinanceActions.readCheckout, {
      type: 'payment_attempt',
      id,
      organizationId,
      // SPK-IAM-007 (R2-LIFECYCLES-02): a merged payer's payment is read under the survivor, as
      // GET /me/payments lists it.
      subjectPersonIds: [await this.scope.subjectOf(organizationId, row.payer_person_id)],
      protected: true,
    });
    return this.detail(this.db, row, await this.scope.selfIds(principal));
  }

  /** `ownPersonIds`: the reader's own ids; only the payer learns what they must do next. */
  async detail(
    db: Reader,
    row: PaymentAttemptRow,
    ownPersonIds: readonly string[],
  ): Promise<PaymentDetail> {
    const refundable = await db
      .selectFrom('payment_refundables')
      .select([
        'captured_minor',
        'refunded_minor',
        'reversed_minor',
        'reserved_minor',
        'compensated_minor',
      ])
      .where('organization_id', '=', row.organization_id)
      .where('payment_attempt_id', '=', row.id)
      .executeTakeFirst();
    const refunds = await db
      .selectFrom('refund_attempts')
      .select(['id', 'status', 'amount_minor', 'currency', 'created_at', 'reversed_at'])
      .where('organization_id', '=', row.organization_id)
      .where('payment_attempt_id', '=', row.id)
      .orderBy('created_at')
      .orderBy('id')
      .execute();
    // SPK-PAY-008: what a refund would really be allowed: nothing while the customer's bank holds
    // the money, and not what a lost dispute already returned.
    const disputes = await disputeStanding(db, row.organization_id, row.id);
    return {
      ...toPaymentAttempt(row, ownPersonIds),
      refundableMinor:
        refundable && !disputes.open
          ? Math.max(0, refundableAvailableMinor(refundable) - disputes.lostMinor)
          : 0,
      compensatedMinor: refundable ? Number(refundable.compensated_minor) : 0,
      refunds: refunds.map((r) => ({
        id: r.id,
        status: r.status,
        amountMinor: Number(r.amount_minor),
        currency: r.currency,
        requestedAt: iso(r.created_at),
        // R4-PROVIDER-OUTCOMES-02 (§4.11): a succeeded refund the provider reported failed
        // returned nothing; the payer and staff see that, not "refunded".
        reversedAt: isoOrNull(r.reversed_at),
      })),
    };
  }

  /** The view of an attempt as listed (FIN-01/02 lists reuse the GET mapping). */
  view(row: PaymentAttemptRow, ownPersonIds: readonly string[]): PaymentAttempt {
    return toPaymentAttempt(row, ownPersonIds);
  }

  async createAttemptInTrx(trx: Trx, input: CreateAttemptInput): Promise<PaymentAttemptRow> {
    const hosted = input.paymentMethodRef === HOSTED_PAGE_METHOD_REF;
    if (hosted && !this.provider.hostsCardEntry) {
      throw errors.resourceConflict('Cards cannot be used here at the moment.', {
        code: 'CARDS_NOT_ACCEPTED',
      });
    }
    // SPK-PAY-007, FIN-01: the attempt already on its way for the same target is named (to its
    // payer and staff) instead of only refusing; the partial unique indexes stay the guarantee.
    const live = await this.liveAttempt(trx, input.organizationId, {
      checkoutId: input.purpose === 'checkout' ? (input.checkoutId ?? undefined) : undefined,
      installmentId:
        input.purpose === 'installment' ? (input.installmentId ?? undefined) : undefined,
      posSaleId: input.purpose === 'pos_sale' ? (input.posSaleId ?? undefined) : undefined,
      obligationId:
        input.purpose === 'obligation' || input.purpose === 'contribution'
          ? (input.obligationId ?? undefined)
          : undefined,
      payerPersonId:
        input.purpose === 'obligation' || input.purpose === 'contribution'
          ? input.payerPersonId
          : undefined,
      purposes:
        input.purpose === 'obligation' || input.purpose === 'contribution'
          ? ['obligation', 'contribution']
          : undefined,
    });
    if (live) {
      throw errors.paymentOutcomeUnknown({
        code: 'PAYMENT_IN_PROGRESS',
        message: 'A payment for this is already in progress or awaiting reconciliation.',
        ...(await outcomeUnknownDetails(this.authorization, input.actor, live)),
      });
    }
    const id = newId();
    try {
      await trx
        .insertInto('payment_attempts')
        .values({
          id,
          organization_id: input.organizationId,
          purpose: input.purpose,
          checkout_id: input.checkoutId ?? null,
          order_id: input.orderId ?? null,
          obligation_id: input.obligationId ?? null,
          contribution_request_id: input.contributionRequestId ?? null,
          installment_id: input.installmentId ?? null,
          pos_sale_id: input.posSaleId ?? null,
          payer_person_id: input.payerPersonId,
          amount_minor: input.amountMinor,
          currency: input.currency,
          provider: this.provider.name,
          payment_method_ref: input.paymentMethodRef,
          payment_method_id: input.paymentMethodId ?? null,
          provider_reference: null,
          action_closes_at: hosted
            ? (input.actionClosesAt ??
              minutesFrom(this.clock.now(), this.policy.configuration.cardPageMinutes))
            : null,
          started_from: input.startedFrom ?? 'app',
          status: 'created',
          action_required_payload: null,
          failure_reason: null,
          processor_fee_minor: null,
          evidence_source: null,
          evidence_inbox_event_id: null,
          evidence_sequence: null,
          requested_by: json(snapshotActor(input.actor)),
          requested_by_person_id: input.actor.personId,
          submitted_at: null,
          unknown_since: null,
          resolved_at: null,
        })
        .execute();
    } catch (error) {
      if (isUniqueViolation(error)) {
        // SPK-PAY-007: another attempt is still live (or unknown) for the same target.
        throw errors.paymentOutcomeUnknown({
          code: 'PAYMENT_IN_PROGRESS',
          message: 'A payment for this is already in progress or awaiting reconciliation.',
        });
      }
      throw error;
    }
    const row = await this.load(trx, input.organizationId, id);
    if (!row) throw errors.internal('payment attempt vanished');
    return row;
  }

  /** The live (or unknown) attempt for a target, if any. */
  async liveAttempt(
    db: Reader,
    organizationId: string,
    target: {
      checkoutId?: string;
      installmentId?: string;
      obligationId?: string;
      payerPersonId?: string;
      posSaleId?: string;
      purposes?: PaymentAttemptPurpose[];
    },
  ): Promise<PaymentAttemptRow | undefined> {
    if (
      !target.checkoutId &&
      !target.installmentId &&
      !target.obligationId &&
      !target.payerPersonId &&
      !target.posSaleId
    ) {
      return undefined;
    }
    let q = db
      .selectFrom('payment_attempts')
      .selectAll()
      .where('organization_id', '=', organizationId)
      .where('status', 'in', LIVE);
    if (target.checkoutId) q = q.where('checkout_id', '=', target.checkoutId);
    if (target.installmentId) q = q.where('installment_id', '=', target.installmentId);
    if (target.obligationId) q = q.where('obligation_id', '=', target.obligationId);
    if (target.payerPersonId) q = q.where('payer_person_id', '=', target.payerPersonId);
    if (target.posSaleId) q = q.where('pos_sale_id', '=', target.posSaleId);
    if (target.purposes) q = q.where('purpose', 'in', target.purposes);
    return q.orderBy('created_at', 'desc').executeTakeFirst();
  }

  // -------------------------------------------------------------------------------------------
  // §4.11 step 5: provider execution, never inside a transaction
  // -------------------------------------------------------------------------------------------

  async execute(
    organizationId: string,
    attemptId: string,
    correlationId: string | null,
  ): Promise<EvidenceOutcome> {
    if (this.uow.current()) {
      throw errors.internal('a provider call must never run inside a database transaction (§4.11)');
    }
    const submitted = await this.uow.run(async ({ trx }) => {
      const attempt = await this.load(trx, organizationId, attemptId, true);
      if (!attempt) throw errors.notFound('payment attempt', attemptId);
      // Submission is a fact (`submitted_at`), not a state: `processing` means the provider said
      // so, and the machine only reaches `action_required` from `created`.
      if (attempt.status !== 'created' || attempt.submitted_at) return null;
      const now = this.clock.now();
      await trx
        .updateTable('payment_attempts')
        .set({ submitted_at: now, revision: attempt.revision + 1 })
        .where('organization_id', '=', organizationId)
        .where('id', '=', attemptId)
        .where('revision', '=', attempt.revision)
        .execute();
      if (attempt.checkout_id) {
        const checkout = await trx
          .selectFrom('checkouts')
          .select(['status', 'revision'])
          .where('organization_id', '=', organizationId)
          .where('id', '=', attempt.checkout_id)
          .forUpdate()
          .executeTakeFirstOrThrow();
        if (checkout.status === 'prepared') {
          await trx
            .updateTable('checkouts')
            .set({
              status: CheckoutMachine.next('prepared', 'initiate_payment'),
              revision: checkout.revision + 1,
            })
            .where('organization_id', '=', organizationId)
            .where('id', '=', attempt.checkout_id)
            .execute();
        }
      }
      return (await this.load(trx, organizationId, attemptId)) ?? null;
    });
    if (!submitted) {
      const current = await this.load(this.db, organizationId, attemptId);
      if (!current) throw errors.notFound('payment attempt', attemptId);
      return {
        attempt: current,
        changed: false,
        receipt: null,
        overpaymentCreditId: null,
        conflict: false,
      };
    }
    let result: ProviderPaymentResult;
    try {
      const hosted = submitted.payment_method_ref === HOSTED_PAGE_METHOD_REF;
      // SPK-PAY-017: a saved method is charged for the customer it was vaulted under, who is the
      // attempt's payer (0698 composite key).
      const savedMethod: ProviderCustomer | undefined = submitted.payment_method_id
        ? await this.customers.known(organizationId, submitted.payer_person_id)
        : undefined;
      result = await this.provider.createPayment({
        idempotencyKey: submitted.id,
        amountMinor: submitted.amount_minor,
        currency: submitted.currency,
        entry: hosted ? 'hosted_page' : 'method',
        paymentMethodRef: submitted.payment_method_ref,
        ...(savedMethod ? { savedMethod } : {}),
        // SPK-PAY-006: nobody is there to answer their bank when the system collects.
        offSession: submitted.purpose === 'installment',
        returnUrl: paymentReturnUrl(this.config, submitted.started_from, {
          payment: submitted.id,
        }),
        ...(hosted
          ? {
              page: {
                description: PAGE_LINE[submitted.purpose],
                closesAt: submitted.action_closes_at,
              },
            }
          : {}),
        submittedAt: submitted.submitted_at ?? this.clock.now(),
        metadata: { organizationId, paymentAttemptId: submitted.id },
      });
    } catch (error) {
      this.logger.warn(`payment ${submitted.id}: outcome unknown (${String(error)})`);
      return this.uow.run(({ trx }) =>
        this.markUnknown(trx, organizationId, submitted.id, correlationId),
      );
    }
    return this.uow.run(({ trx }) =>
      this.applyEvidence(
        trx,
        organizationId,
        submitted.id,
        resultEvidence(result, 'sync_response'),
        correlationId,
      ),
    );
  }

  /** SPK-PAY-007: a timeout is not a failure. The attempt is `unknown` with an owned exception. */
  private async markUnknown(
    trx: Trx,
    organizationId: string,
    attemptId: string,
    correlationId: string | null,
  ): Promise<EvidenceOutcome> {
    const attempt = await this.load(trx, organizationId, attemptId, true);
    if (!attempt) throw errors.notFound('payment attempt', attemptId);
    if (!PaymentAttemptMachine.can(attempt.status, 'lose_track')) {
      // Evidence arrived (webhook) while the call was outstanding: it stands.
      return { attempt, changed: false, receipt: null, overpaymentCreditId: null, conflict: false };
    }
    const now = this.clock.now();
    await trx
      .updateTable('payment_attempts')
      .set({
        status: PaymentAttemptMachine.next(attempt.status, 'lose_track'),
        unknown_since: now,
        revision: attempt.revision + 1,
      })
      .where('organization_id', '=', organizationId)
      .where('id', '=', attemptId)
      .where('revision', '=', attempt.revision)
      .execute();
    await this.exceptions.raise(trx, {
      organizationId,
      category: 'finance.unknown_payment_outcome',
      severity: 'critical',
      title: 'A payment outcome is unknown; reconcile before charging the customer again',
      affectedType: 'payment_attempt',
      affectedId: attemptId,
      ownerQueue: 'finance_operator',
      dedupeKey: `payment-unknown:${attemptId}`,
      details: {
        purpose: attempt.purpose,
        checkoutId: attempt.checkout_id,
        obligationId: attempt.obligation_id,
        amountMinor: attempt.amount_minor,
        currency: attempt.currency,
      },
    });
    await this.audit.record(trx, {
      organizationId,
      actor: financeSystem(organizationId, 'finance.payments'),
      action: 'finance.payment_outcome_unknown',
      targetType: 'payment_attempt',
      targetId: attemptId,
      beforeRevision: attempt.revision,
      afterRevision: attempt.revision + 1,
      correlationId,
    });
    await this.outbox.enqueue(trx, FinanceEvents.paymentOutcomeUnknown, {
      organizationId,
      aggregateType: 'payment_attempt',
      aggregateId: attemptId,
      correlationId,
      payload: { organizationId, paymentAttemptId: attemptId, purpose: attempt.purpose },
    });
    const updated = await this.load(trx, organizationId, attemptId);
    return {
      attempt: updated as PaymentAttemptRow,
      changed: true,
      receipt: null,
      overpaymentCreditId: null,
      conflict: false,
    };
  }

  // -------------------------------------------------------------------------------------------
  // §4.11 steps 6–7: authoritative evidence → financial facts
  // -------------------------------------------------------------------------------------------

  async applyEvidence(
    trx: Trx,
    organizationId: string,
    attemptId: string,
    evidence: PaymentEvidence,
    correlationId: string | null,
  ): Promise<EvidenceOutcome> {
    const attempt = await this.load(trx, organizationId, attemptId, true);
    if (!attempt) throw errors.notFound('payment attempt', attemptId);
    const unchanged = (conflict = false): EvidenceOutcome => ({
      attempt,
      changed: false,
      receipt: null,
      overpaymentCreditId: null,
      conflict,
    });
    if (
      evidence.providerReference &&
      attempt.provider_reference &&
      evidence.providerReference !== attempt.provider_reference
    ) {
      await this.conflict(trx, attempt, evidence, 'provider reference mismatch', correlationId);
      return unchanged(true);
    }
    if (
      evidence.chargeReference &&
      attempt.charge_reference &&
      evidence.chargeReference !== attempt.charge_reference
    ) {
      await this.conflict(trx, attempt, evidence, 'charge reference mismatch', correlationId);
      return unchanged(true);
    }
    if (
      (evidence.amountMinor !== undefined &&
        evidence.amountMinor !== null &&
        evidence.amountMinor !== attempt.amount_minor) ||
      (evidence.currency && evidence.currency !== attempt.currency)
    ) {
      await this.conflict(trx, attempt, evidence, 'amount or currency mismatch', correlationId);
      return unchanged(true);
    }
    const event = EVENT_FOR[evidence.status];
    const target = PaymentAttemptMachine.transitions.created[event] as PaymentAttemptState;
    const terminalEvidence = ['succeeded', 'failed', 'canceled'].includes(target);
    if (terminalEvidence) {
      if (attempt.status === target) {
        // Duplicate delivery: one effect. SPK-PAY-011: only a fee nobody knew yet is added, once.
        if (target === 'succeeded') {
          await this.fees.recordLate(
            trx,
            attempt,
            evidence.feeMinor,
            evidence.source,
            correlationId,
          );
        }
        return unchanged();
      }
      if (PaymentAttemptMachine.isTerminal(attempt.status)) {
        // e.g. `succeeded` after `failed`: never a silent flip (§4.11, SPK-PAY-007).
        await this.conflict(
          trx,
          attempt,
          evidence,
          `${target} reported after ${attempt.status}`,
          correlationId,
        );
        if (target === 'succeeded') {
          // ...but the money the provider captured is received money all the same.
          return this.recordCaptureAfterResolution(trx, attempt, evidence, correlationId);
        }
        return unchanged(true);
      }
    } else {
      // Non-terminal evidence never moves a resolved or unknown attempt, nor goes backwards.
      if (PaymentAttemptMachine.isTerminal(attempt.status) || attempt.status === 'unknown') {
        return unchanged();
      }
      if (
        evidence.sequence !== undefined &&
        evidence.sequence !== null &&
        attempt.evidence_sequence !== null &&
        evidence.sequence <= attempt.evidence_sequence
      ) {
        return unchanged();
      }
      if (attempt.status === target || !PaymentAttemptMachine.can(attempt.status, event)) {
        return unchanged();
      }
    }
    const next = PaymentAttemptMachine.next(attempt.status, event);
    const now = this.clock.now();
    await trx
      .updateTable('payment_attempts')
      .set({
        status: next,
        provider_reference: attempt.provider_reference ?? evidence.providerReference,
        charge_reference: attempt.charge_reference ?? evidence.chargeReference ?? null,
        failure_reason:
          next === 'failed' || next === 'canceled' ? (evidence.failureReason ?? next) : null,
        action_required_payload:
          next === 'action_required' && evidence.actionPayload
            ? json(evidence.actionPayload)
            : null,
        // SPK-PAY-011: a fee the provider has not named stays unknown (PaymentFeesService).
        processor_fee_minor: next === 'succeeded' ? (evidence.feeMinor ?? null) : null,
        evidence_source: evidence.source,
        evidence_inbox_event_id: evidence.inboxEventId ?? null,
        evidence_sequence: evidence.sequence ?? attempt.evidence_sequence,
        resolved_at: terminalEvidence ? now : null,
        revision: attempt.revision + 1,
      })
      .where('organization_id', '=', organizationId)
      .where('id', '=', attemptId)
      .where('revision', '=', attempt.revision)
      .execute();
    const updated = (await this.load(trx, organizationId, attemptId)) as PaymentAttemptRow;
    await this.audit.record(trx, {
      organizationId,
      actor: financeSystem(organizationId, `finance.evidence.${evidence.source}`),
      action: `finance.payment_${next}`,
      targetType: 'payment_attempt',
      targetId: attemptId,
      beforeRevision: attempt.revision,
      afterRevision: attempt.revision + 1,
      correlationId,
      details: {
        from: attempt.status,
        to: next,
        source: evidence.source,
        inboxEventId: evidence.inboxEventId ?? null,
      },
    });
    // R4-PROVIDER-OUTCOMES-04 (§4.11 rule 4, §5.11): evidence settled what the open exception
    // said was unresolved: a lost outcome once the attempt leaves `unknown`, an abandoned
    // challenge once it leaves `action_required`.
    const settled = [
      ...(attempt.status === 'unknown' ? ['finance.unknown_payment_outcome'] : []),
      ...(attempt.status === 'action_required' || attempt.status === 'unknown'
        ? ['finance.payment_action_abandoned']
        : []),
    ];
    if (settled.length > 0) {
      await resolveSettledExceptions(this.exceptions, trx, {
        organizationId,
        categories: settled,
        affectedType: 'payment_attempt',
        affectedId: attemptId,
        actorLabel: `finance.evidence.${evidence.source}`,
        reason: `The payment is now ${next} (${evidence.source}).`,
        resolution: {
          paymentAttemptId: attemptId,
          from: attempt.status,
          to: next,
          source: evidence.source,
          inboxEventId: evidence.inboxEventId ?? null,
        },
        correlationId,
      });
    }
    let receipt: ReceiptRow | null = null;
    let overpaymentCreditId: string | null = null;
    if (next === 'succeeded') {
      const captured = await this.onCaptured(trx, updated, correlationId);
      receipt = captured.receipt;
      overpaymentCreditId = captured.overpaymentCreditId;
    } else if (next === 'failed' || next === 'canceled') {
      await this.onFailed(trx, updated, correlationId);
    }
    return { attempt: updated, changed: true, receipt, overpaymentCreditId, conflict: false };
  }

  /**
   * §4.11 ("provider success ... must remain visible as received money"), SPK-PAY-007, SPK-PAY-011:
   * the provider reports a capture for an attempt recorded as failed or canceled. The recorded
   * state is not flipped (the machine, its database guard and payment_attempts_one_success_idx
   * forbid it) and the conflict exception stays open for review, but the money is recorded through
   * the normal capture path: receipt, journal, refundable funds and the purpose follow-up. A
   * checkout still awaiting payment finalizes on it (so no second charge is taken); money for a
   * checkout that was already paid or aborted is held as visible excess with an exception; an
   * installment's obligation settles. One receipt per attempt makes a repeated report a no-op.
   */
  private async recordCaptureAfterResolution(
    trx: Trx,
    attempt: PaymentAttemptRow,
    evidence: PaymentEvidence,
    correlationId: string | null,
  ): Promise<EvidenceOutcome> {
    const organizationId = attempt.organization_id;
    const recorded = await trx
      .selectFrom('receipts')
      .select('id')
      .where('organization_id', '=', organizationId)
      .where('payment_attempt_id', '=', attempt.id)
      .executeTakeFirst();
    if (recorded) {
      return { attempt, changed: false, receipt: null, overpaymentCreditId: null, conflict: true };
    }
    // A refund names the provider's payment (an attempt canceled for "no record" never had one),
    // and the fee is a fact of the capture; what the provider has not said stays unknown.
    await trx
      .updateTable('payment_attempts')
      .set({
        provider_reference: attempt.provider_reference ?? evidence.providerReference,
        charge_reference: attempt.charge_reference ?? evidence.chargeReference ?? null,
        processor_fee_minor: attempt.processor_fee_minor ?? evidence.feeMinor ?? null,
        revision: attempt.revision + 1,
      })
      .where('organization_id', '=', organizationId)
      .where('id', '=', attempt.id)
      .where('revision', '=', attempt.revision)
      .execute();
    const row = (await this.load(trx, organizationId, attempt.id)) as PaymentAttemptRow;
    const captured = await this.onCaptured(trx, row, correlationId);
    await this.audit.record(trx, {
      organizationId,
      actor: financeSystem(organizationId, `finance.evidence.${evidence.source}`),
      action: `finance.payment_captured_after_${attempt.status}`,
      targetType: 'payment_attempt',
      targetId: attempt.id,
      beforeRevision: attempt.revision,
      afterRevision: row.revision,
      correlationId,
      details: {
        recordedStatus: attempt.status,
        receiptId: captured.receipt?.id ?? null,
        source: evidence.source,
        inboxEventId: evidence.inboxEventId ?? null,
      },
    });
    return {
      attempt: row,
      changed: true,
      receipt: captured.receipt,
      overpaymentCreditId: captured.overpaymentCreditId,
      conflict: true,
    };
  }

  private async conflict(
    trx: Trx,
    attempt: PaymentAttemptRow,
    evidence: PaymentEvidence,
    reason: string,
    correlationId: string | null,
  ): Promise<void> {
    await this.exceptions.raise(trx, {
      organizationId: attempt.organization_id,
      category: 'finance.payment_evidence_conflict',
      severity: 'critical',
      title: `Conflicting payment evidence (${reason}); the recorded state was not changed`,
      affectedType: 'payment_attempt',
      affectedId: attempt.id,
      ownerQueue: 'finance_operator',
      dedupeKey: `payment-conflict:${attempt.id}:${evidence.status}`,
      details: {
        reason,
        recordedStatus: attempt.status,
        reportedStatus: evidence.status,
        source: evidence.source,
        inboxEventId: evidence.inboxEventId ?? null,
        providerReference: evidence.providerReference,
        correlationId,
      },
    });
  }

  /** Money was captured: receipt, journal, allocation, refundable funds, purpose follow-up. */
  private async onCaptured(
    trx: Trx,
    attempt: PaymentAttemptRow,
    correlationId: string | null,
  ): Promise<{ receipt: ReceiptRow | null; overpaymentCreditId: string | null }> {
    if (attempt.purpose === 'pos_sale') {
      // FIN-06: a sale's card tender pays no obligation (no receipt); its finalizer settles the
      // tender, records the refundable funds and pays the sale once its tenders cover it.
      await this.posSales.onCardCaptured(trx, attempt, correlationId);
      return { receipt: null, overpaymentCreditId: null };
    }
    const organizationId = attempt.organization_id;
    const actor = financeSystem(organizationId, 'finance.payments');
    let obligationId = attempt.obligation_id;
    if (attempt.purpose === 'checkout' && attempt.order_id) {
      const due = await trx
        .selectFrom('obligations')
        .select('id')
        .where('organization_id', '=', organizationId)
        .where('order_id', '=', attempt.order_id)
        .where('status', '=', 'open')
        .orderBy('due_at')
        .orderBy('created_at')
        .executeTakeFirst();
      obligationId = due?.id ?? null;
    }
    const recorded = await this.facts.recordReceipt(trx, {
      organizationId,
      sourceKind: 'payment_attempt',
      paymentAttemptId: attempt.id,
      payerPersonId: attempt.payer_person_id,
      amountMinor: attempt.amount_minor,
      currency: attempt.currency,
      processorFeeMinor: attempt.processor_fee_minor ?? 0,
      cashAccount: 'cash_processor',
      obligationId,
      orderId: attempt.order_id,
      receivedAt: this.clock.now(),
      contributionRequestId: attempt.contribution_request_id,
      actor,
      correlationId,
    });
    // SPK-PAY-008: the captured amount is the refundable ceiling (reservations move it).
    await trx
      .insertInto('payment_refundables')
      .values({
        payment_attempt_id: attempt.id,
        organization_id: organizationId,
        receipt_id: recorded.receipt.id,
        currency: attempt.currency,
        captured_minor: attempt.amount_minor,
      })
      .execute();
    const now = this.clock.now();
    switch (attempt.purpose) {
      case 'checkout':
        await this.onCheckoutCaptured(trx, attempt, recorded.receipt, correlationId);
        break;
      case 'contribution':
        if (attempt.contribution_request_id) {
          await trx
            .updateTable('contribution_requests')
            .set((eb) => ({
              status: 'paid',
              paid_at: now,
              receipt_id: recorded.receipt.id,
              revision: eb('revision', '+', 1),
            }))
            .where('organization_id', '=', organizationId)
            .where('id', '=', attempt.contribution_request_id)
            .where('status', '=', 'requested')
            .execute();
        }
        break;
      case 'installment':
        // The installment is marked paid when its obligation settles (MoneyFacts).
        break;
      default:
        break;
    }
    return recorded;
  }

  private async onCheckoutCaptured(
    trx: Trx,
    attempt: PaymentAttemptRow,
    receipt: ReceiptRow,
    correlationId: string | null,
  ): Promise<void> {
    const organizationId = attempt.organization_id;
    const checkout = await trx
      .selectFrom('checkouts')
      .selectAll()
      .where('organization_id', '=', organizationId)
      .where('id', '=', attempt.checkout_id as string)
      .forUpdate()
      .executeTakeFirstOrThrow();
    const order = await trx
      .selectFrom('orders')
      .selectAll()
      .where('organization_id', '=', organizationId)
      .where('id', '=', checkout.order_id)
      .forUpdate()
      .executeTakeFirstOrThrow();
    const now = this.clock.now();
    if (order.payment_status === 'awaiting_payment') {
      await trx
        .updateTable('orders')
        .set({ payment_status: 'paid', paid_at: now, revision: order.revision + 1 })
        .where('organization_id', '=', organizationId)
        .where('id', '=', order.id)
        .execute();
    }
    if (CheckoutMachine.can(checkout.status, 'payment_succeeded')) {
      await trx
        .updateTable('checkouts')
        .set({
          status: CheckoutMachine.next(checkout.status, 'payment_succeeded'),
          // The attempt that actually captured (a compensation refund targets it).
          payment_attempt_id: attempt.id,
          failure_code: null,
          failure_details: null,
          revision: checkout.revision + 1,
        })
        .where('organization_id', '=', organizationId)
        .where('id', '=', checkout.id)
        .execute();
      // §4.11 step 8 runs as durable follow-up: a worker that stops here resumes it (SPK-AT-023).
      await this.outbox.enqueue(trx, FinanceEvents.checkoutPaymentReceived, {
        organizationId,
        aggregateType: 'checkout',
        aggregateId: checkout.id,
        correlationId,
        operationId: checkout.operation_id,
        payload: {
          organizationId,
          checkoutId: checkout.id,
          orderId: order.id,
          receiptId: receipt.id,
        },
      });
    } else {
      // Money arrived for a checkout that can no longer be fulfilled this way: visible, owned.
      await this.exceptions.raise(trx, {
        organizationId,
        category: 'finance.fulfillment_incomplete',
        severity: 'critical',
        title: 'Payment received for a checkout that is no longer awaiting payment',
        affectedType: 'checkout',
        affectedId: checkout.id,
        ownerQueue: 'finance_operator',
        dedupeKey: `checkout-late-money:${checkout.id}`,
        details: {
          checkoutStatus: checkout.status,
          receiptId: receipt.id,
          paymentAttemptId: attempt.id,
        },
      });
    }
    await this.outbox.enqueue(trx, FinanceEvents.orderPaid, {
      organizationId,
      aggregateType: 'order',
      aggregateId: order.id,
      correlationId,
      operationId: checkout.operation_id,
      payload: {
        organizationId,
        orderId: order.id,
        checkoutId: checkout.id,
        payerPersonId: order.payer_person_id,
        totalMinor: order.total_minor,
        currency: order.currency,
      },
    });
  }

  private async onFailed(
    trx: Trx,
    attempt: PaymentAttemptRow,
    correlationId: string | null,
  ): Promise<void> {
    const organizationId = attempt.organization_id;
    if (attempt.purpose === 'pos_sale') {
      // FIN-06: the tender fails; the sale stays open for another tender.
      await this.posSales.onCardFailed(trx, attempt, correlationId);
    }
    if (attempt.purpose === 'checkout' && attempt.checkout_id) {
      // The checkout stays awaiting payment so the payer may retry while the hold lasts.
      await trx
        .updateTable('checkouts')
        .set((eb) => ({
          failure_code: 'PAYMENT_FAILED',
          failure_details: json({ paymentAttemptId: attempt.id, reason: attempt.failure_reason }),
          revision: eb('revision', '+', 1),
        }))
        .where('organization_id', '=', organizationId)
        .where('id', '=', attempt.checkout_id)
        .where('status', 'in', ['prepared', 'awaiting_payment'])
        .execute();
    }
    if (attempt.purpose === 'installment' && attempt.installment_id) {
      await this.onInstallmentFailed(trx, attempt, correlationId);
    }
    if (attempt.purpose === 'obligation') {
      // SPK-PAY-018 (PA-16): the first charge of a plan chosen at pay time failed for good (a
      // decline, or an unknown outcome settled as not charged): the plan is undone and the fee
      // it replaced is owed again, in this unit of work. Any other obligation: nothing.
      await this.payTimePlanUndo.onPaymentFailed(trx, attempt, correlationId);
    }
    await this.outbox.enqueue(trx, FinanceEvents.paymentFailed, {
      organizationId,
      aggregateType: 'payment_attempt',
      aggregateId: attempt.id,
      correlationId,
      payload: {
        organizationId,
        paymentAttemptId: attempt.id,
        purpose: attempt.purpose,
        status: attempt.status === 'canceled' ? 'canceled' : 'failed',
        failureReason: attempt.failure_reason,
      },
    });
  }

  /**
   * SPK-PAY-006: a failed installment is a financial state (the obligation stays open, the
   * installment `failed` with its retry time) plus an owned action (exception for the finance
   * operator). Participation consequences are decided separately by `finance.installment_failed`
   * subscribers (POL-017).
   */
  private async onInstallmentFailed(
    trx: Trx,
    attempt: PaymentAttemptRow,
    correlationId: string | null,
  ): Promise<void> {
    await this.markInstallmentFailed(
      trx,
      attempt.organization_id,
      attempt.installment_id as string,
      attempt.failure_reason,
      correlationId,
    );
  }

  /**
   * SPK-PAY-017 (PA-16): a collection that could not even be attempted because the saved method
   * the plan names is no longer active. It counts as a collection attempt and is recorded exactly
   * like a decline (failed installment, retry time, the finance operator's exception, the payer's
   * notice), so it is never a silent skip. The caller holds the installment's row lock.
   */
  async recordInstallmentNotCollectable(
    trx: Trx,
    organizationId: string,
    installmentId: string,
    failureReason: string,
    correlationId: string | null,
  ): Promise<void> {
    await trx
      .updateTable('installments')
      .set((eb) => ({
        attempt_count: eb('attempt_count', '+', 1),
        last_attempt_at: this.clock.now(),
        revision: eb('revision', '+', 1),
      }))
      .where('organization_id', '=', organizationId)
      .where('id', '=', installmentId)
      .execute();
    await this.markInstallmentFailed(
      trx,
      organizationId,
      installmentId,
      failureReason,
      correlationId,
    );
  }

  private async markInstallmentFailed(
    trx: Trx,
    organizationId: string,
    installmentId: string,
    failureReason: string | null,
    correlationId: string | null,
  ): Promise<void> {
    const installment = await trx
      .selectFrom('installments')
      .selectAll()
      .where('organization_id', '=', organizationId)
      .where('id', '=', installmentId)
      .forUpdate()
      .executeTakeFirstOrThrow();
    const plan = await trx
      .selectFrom('installment_plans')
      .selectAll()
      .where('organization_id', '=', organizationId)
      .where('id', '=', installment.plan_id)
      .executeTakeFirstOrThrow();
    const retry = plan.retry_policy as { maxAttempts: number; retryIntervalHours: number };
    const now = this.clock.now();
    const finalAttempt = installment.attempt_count >= retry.maxAttempts;
    await trx
      .updateTable('installments')
      .set({
        status: 'failed',
        failed_at: now,
        last_failure_reason: failureReason,
        next_retry_at: finalAttempt ? null : hoursFrom(now, retry.retryIntervalHours),
        revision: installment.revision + 1,
      })
      .where('id', '=', installment.id)
      .execute();
    await this.exceptions.raise(trx, {
      organizationId,
      category: 'finance.installment_failed',
      severity: finalAttempt ? 'high' : 'warning',
      title: finalAttempt
        ? 'An installment failed its final collection attempt'
        : 'An installment collection failed; a retry is scheduled',
      affectedType: 'installment',
      affectedId: installment.id,
      ownerQueue: 'finance_operator',
      dedupeKey: `installment-failed:${installment.id}`,
      details: {
        planId: plan.id,
        obligationId: installment.obligation_id,
        attemptCount: installment.attempt_count,
        maxAttempts: retry.maxAttempts,
        failureReason,
      },
    });
    await this.outbox.enqueue(trx, FinanceEvents.installmentFailed, {
      organizationId,
      aggregateType: 'installment',
      aggregateId: installment.id,
      correlationId,
      payload: {
        organizationId,
        installmentId: installment.id,
        planId: plan.id,
        obligationId: installment.obligation_id,
        orderId: plan.order_id,
        payerPersonId: plan.payer_person_id,
        attemptCount: installment.attempt_count,
        finalAttempt,
      },
    });
  }

  // -------------------------------------------------------------------------------------------
  // Reconciliation (SPK-PAY-007, §4.11 step 10)
  // -------------------------------------------------------------------------------------------

  /** POST /payments/{id}/reconcile: ask the provider for the authoritative outcome. */
  async reconcileCommand(
    principal: Principal,
    id: string,
    correlationId: string | null,
  ): Promise<PaymentAttempt> {
    const organizationId = organizationOf(principal);
    // §4.10: a finance-only command is authorized before the record is read, so a caller without
    // the role gets the same answer whether or not the payment exists.
    await this.authorization.require(principal, FinanceActions.reconcilePayment, {
      type: 'payment_attempt',
      id,
      organizationId,
    });
    const row = await this.load(this.db, organizationId, id);
    if (!row) throw errors.protectedNotFound('payment');
    const outcome = await this.reconcile(organizationId, id, correlationId, { force: true });
    return toPaymentAttempt(outcome.attempt, await this.scope.selfIds(principal));
  }

  // -------------------------------------------------------------------------------------------
  // The payer's own "check now", and closing a card page (SPK-PAY-007, SPK-PAY-012)
  // -------------------------------------------------------------------------------------------

  /**
   * POST /payments/{id}/check: the payer came back from the provider's page or their bank. The
   * provider is asked what became of the payment; the way back itself proves nothing. Without an
   * answer the payment stays as it is (a webhook or the worker settles it), and the payer is told
   * that there was none: they may have paid.
   */
  async check(
    principal: Principal,
    id: string,
    correlationId: string | null,
  ): Promise<PaymentDetail> {
    const organizationId = organizationOf(principal);
    const own = await this.scope.selfIds(principal);
    const row = await this.load(this.db, organizationId, id);
    if (!row || !own.includes(row.payer_person_id)) throw errors.protectedNotFound('payment');
    await this.authorization.require(principal, FinanceActions.checkPayment, {
      type: 'payment_attempt',
      id,
      organizationId,
      subjectPersonIds: [await this.scope.subjectOf(organizationId, row.payer_person_id)],
      protected: true,
    });
    let unanswered = false;
    try {
      await this.reconcile(organizationId, id, correlationId, { force: true, asked: true });
    } catch (error) {
      if (DomainError.is(error)) throw error;
      this.logger.warn(`payment ${id}: check unanswered (${String(error)})`);
      unanswered = true;
    }
    const now = (await this.load(this.db, organizationId, id)) as PaymentAttemptRow;
    // "Enter your card" would be wrong for somebody who may have paid a moment ago: the caller is
    // told that nobody could say, and asks again. An unknown payment says that by itself.
    if (unanswered && now.status === 'action_required') {
      throw errors.integrationUnavailable('The payment service');
    }
    return this.detail(this.db, now, own);
  }

  /** POST /payments/{id}/close-page: the payer, or staff who take payments at the desk. */
  async closePage(
    principal: Principal,
    id: string,
    correlationId: string | null,
  ): Promise<PaymentDetail> {
    const organizationId = organizationOf(principal);
    const row = await this.load(this.db, organizationId, id);
    if (!row) throw errors.protectedNotFound('payment');
    const own = await this.scope.selfIds(principal);
    await this.authorization.require(principal, FinanceActions.closeCardPage, {
      type: 'payment_attempt',
      id,
      organizationId,
      subjectPersonIds: own.includes(row.payer_person_id)
        ? [await this.scope.subjectOf(organizationId, row.payer_person_id)]
        : [],
      protected: true,
    });
    if (row.status === 'action_required' || row.status === 'unknown') {
      await this.closeWaiting(row, correlationId);
    } else if (LIVE.includes(row.status)) {
      throw errors.paymentOutcomeUnknown(
        await outcomeUnknownDetails(this.authorization, principal, row),
      );
    }
    const now = (await this.load(this.db, organizationId, id)) as PaymentAttemptRow;
    if (now.status === 'action_required' || now.status === 'unknown') throw pageNotClosed(now);
    return this.detail(this.db, now, own);
  }

  /**
   * SPK-PAY-007, SPK-PAY-012: before money is taken another way (at the desk, with another card, as
   * a credit), a card page still open for the same thing is closed at the provider, so it can never
   * be paid a second time. The caller has authorized the command and calls this outside any
   * transaction; its own guards still decide inside theirs.
   *
   * - The page is closed: the caller goes on.
   * - It was paid meanwhile: that is recorded, and the caller is told so.
   * - No answer: nothing is assumed and no other money is taken.
   *
   * `payerPersonIds` limits it to a customer's own payments; staff at the desk (null) may close any.
   * Answers how many were closed.
   */
  async closeForAnotherPayment(
    organizationId: string,
    target: PaymentTarget,
    payerPersonIds: readonly string[] | null,
    correlationId: string | null,
  ): Promise<number> {
    let q = this.db
      .selectFrom('payment_attempts')
      .selectAll()
      .where('organization_id', '=', organizationId)
      .where((eb) =>
        eb.or([
          eb('status', '=', 'action_required'),
          // The page of a call that got no answer may be open too; closing it is always safe.
          eb.and([
            eb('status', '=', 'unknown'),
            eb('payment_method_ref', '=', HOSTED_PAGE_METHOD_REF),
          ]),
        ]),
      )
      // A sale at the register and a scheduled collection have ways of their own.
      .where('purpose', 'in', ['checkout', 'obligation', 'contribution']);
    if ('checkoutId' in target) q = q.where('checkout_id', '=', target.checkoutId);
    else {
      q = q.where('obligation_id', '=', target.obligationId);
      if (!payerPersonIds) {
        const shareOf = [...(target.shareOf ?? []), NOBODY];
        // Other players' own shares stay theirs to pay (SPK-PAY-005).
        q = q.where((eb) =>
          eb.or([
            eb('purpose', '<>', 'contribution'),
            eb('contribution_request_id', '=', target.contributionRequestId ?? NOBODY),
            eb('payer_person_id', 'in', shareOf),
            eb('contribution_request_id', 'in', (share) =>
              share
                .selectFrom('contribution_requests')
                .select('contribution_requests.id')
                .where('contribution_requests.organization_id', '=', organizationId)
                .where('contribution_requests.obligation_id', '=', target.obligationId)
                .where('contribution_requests.requested_person_id', 'in', shareOf),
            ),
          ]),
        );
      }
    }
    if (payerPersonIds) q = q.where('payer_person_id', 'in', [...payerPersonIds, NOBODY]);
    let closed = 0;
    for (const row of await q.orderBy('created_at').execute()) {
      const outcome = await this.closeWaiting(row, correlationId);
      if (outcome.attempt.status === 'succeeded') {
        throw errors.resourceConflict(
          'The card payment for this went through just now, so no other payment was taken.',
          { code: 'PAID_BY_CARD_MEANWHILE', paymentAttemptId: row.id },
        );
      }
      if (outcome.changed) closed += 1;
    }
    return closed;
  }

  /**
   * Asks the provider, outside any transaction, to stop a payment that waits for the payer, and
   * records its answer. Throws PAYMENT_PAGE_NOT_CLOSED when no answer arrives.
   */
  private async closeWaiting(
    row: PaymentAttemptRow,
    correlationId: string | null,
  ): Promise<EvidenceOutcome> {
    if (this.uow.current()) {
      throw errors.internal('a provider call must never run inside a database transaction (§4.11)');
    }
    if (row.provider !== this.provider.name) throw pageNotClosed(row);
    let result: ProviderPaymentResult | null;
    try {
      result = await this.provider.cancelPayment(lookupOf(row));
    } catch (error) {
      this.logger.warn(`payment ${row.id}: closing its page got no answer (${String(error)})`);
      throw pageNotClosed(row);
    }
    if (!result && row.status === 'unknown') {
      // "No record" of a call that went unanswered is proof only later (`reconcile`).
      return this.reconcile(row.organization_id, row.id, correlationId, { force: true });
    }
    const evidence = resultEvidence(result, 'reconciliation');
    return this.uow.run(({ trx }) =>
      this.applyEvidence(
        trx,
        row.organization_id,
        row.id,
        evidence.status === 'canceled'
          ? { ...evidence, failureReason: PAGE_CLOSED_ON_REQUEST }
          : evidence,
        correlationId,
      ),
    );
  }

  /**
   * Reconciles one unresolved attempt from the provider's record. A record the provider has is
   * applied at once (forced or not). "No record" is authoritative absence (nothing was charged:
   * canceled) only for an attempt never handed to the provider, decided under the row lock, or
   * one last handed to it (submitted, or gone unknown) at least `reconcileAfterMinutes` ago;
   * before that the attempt stays as it is and new charges stay refused (SPK-PAY-007: a timeout
   * is not proof of failure, and a provider may not show a just-submitted request yet).
   *
   * An attempt taken by another provider than the one selected now is left as it is: "no record"
   * from the wrong provider proves nothing. `asked`: the payer asks (`check`), so a card page they
   * never got to see is closed at once and they can start again.
   */
  async reconcile(
    organizationId: string,
    id: string,
    correlationId: string | null,
    options: { force?: boolean; asked?: boolean } = {},
  ): Promise<EvidenceOutcome> {
    const row = await this.load(this.db, organizationId, id);
    if (!row) throw errors.notFound('payment attempt', id);
    const unchanged: EvidenceOutcome = {
      attempt: row,
      changed: false,
      receipt: null,
      overpaymentCreditId: null,
      conflict: false,
    };
    if (PaymentAttemptMachine.isTerminal(row.status)) return unchanged;
    if (row.provider !== this.provider.name) {
      this.logger.warn(`payment ${id} was taken by ${row.provider}, which is not selected now`);
      return unchanged;
    }
    const threshold = minutesFrom(
      this.clock.now(),
      -this.policy.configuration.reconcileAfterMinutes,
    );
    // A call that is still in flight (submitted, no answer yet) is never second-guessed, even by
    // a forced reconciliation: its own answer is on the way. Any other state means it returned.
    if (row.status === 'created' && row.submitted_at && new Date(row.submitted_at) > threshold) {
      return unchanged;
    }
    if (!options.force) {
      // Unsent `created` rows are swept by database age (forced); others by their
      // application-clock instants.
      if (row.status === 'created' && !row.submitted_at) return unchanged;
      const since = new Date(row.unknown_since ?? row.submitted_at ?? this.clock.now());
      if (since > threshold) return unchanged;
    }
    let found = await this.provider.retrievePayment(lookupOf(row));
    if (found?.status === 'requires_action' && row.status === 'unknown') {
      // R4-PROVIDER-OUTCOMES-01 (SPK-PAY-007, §4.11 rule 4): the provider opened a challenge but
      // the answer that carried it was lost, so the payer never saw it. Non-terminal evidence
      // never moves an unknown attempt, and only `action_required` attempts reach
      // cancelAbandoned, so the challenge is canceled here once it is as old as an abandoned one;
      // the provider's answer (canceled, or a capture that won the race) then resolves it.
      found = (await this.cancelUnseenChallenge(row, options.asked === true)) ?? found;
    }
    return this.uow.run(async ({ trx }) => {
      if (!found) {
        const current = await this.load(trx, organizationId, id, true);
        if (!current) throw errors.notFound('payment attempt', id);
        const unchangedNow: EvidenceOutcome = { ...unchanged, attempt: current };
        // Evidence arrived meanwhile: a stale empty lookup must not contradict it.
        if (PaymentAttemptMachine.isTerminal(current.status)) return unchangedNow;
        // Too early to call it absence: stays as it is (unknown keeps refusing new charges).
        if (!this.absenceIsAuthoritative(current, threshold)) return unchangedNow;
      }
      return this.applyEvidence(
        trx,
        organizationId,
        id,
        resultEvidence(found, 'reconciliation'),
        correlationId,
      );
    });
  }

  /**
   * R4-PROVIDER-OUTCOMES-01 (SPK-PAY-007; DEC-019 pending, as for cancelAbandoned): asks the
   * provider, outside any transaction, to cancel the challenge it holds for an `unknown` attempt
   * submitted at least `actionRequiredCancelAfterMinutes` ago (the window after which a challenge
   * the payer did see is abandoned too). Returns the provider's answer, or null when it is too
   * early, the provider has no record, or the call gave no answer (the attempt stays unknown, its
   * open exception says so, and the next pass asks again: cancel is idempotent). A hosted page is
   * closed when its time is up, or as soon as its payer asks (`asked`).
   */
  private async cancelUnseenChallenge(
    row: PaymentAttemptRow,
    asked: boolean,
  ): Promise<ProviderPaymentResult | null> {
    if (this.uow.current()) {
      throw errors.internal('a provider call must never run inside a database transaction (§4.11)');
    }
    const handedOver = row.submitted_at ?? row.unknown_since;
    const abandonedBefore = minutesFrom(
      this.clock.now(),
      -this.policy.configuration.actionRequiredCancelAfterMinutes,
    );
    const over = row.action_closes_at
      ? asked || new Date(row.action_closes_at) <= this.clock.now()
      : handedOver !== null && new Date(handedOver) <= abandonedBefore;
    if (!over) return null;
    try {
      return await this.provider.cancelPayment(lookupOf(row));
    } catch (error) {
      this.logger.warn(
        `payment ${row.id}: cancel of an unseen challenge unanswered (${String(error)})`,
      );
      return null;
    }
  }

  /**
   * SPK-PAY-007: "no record" proves nothing was charged only for an attempt never handed to the
   * provider (checked under the row lock, so `execute()` can no longer submit it) or last handed
   * to it (submitted, or gone unknown) at least `reconcileAfterMinutes` ago.
   */
  private absenceIsAuthoritative(row: PaymentAttemptRow, threshold: Date): boolean {
    const instants = [row.submitted_at, row.unknown_since]
      .filter((v): v is Date => v !== null && v !== undefined)
      .map((v) => new Date(v).getTime());
    if (instants.length === 0) return true;
    return Math.max(...instants) <= threshold.getTime();
  }

  /**
   * Worker sweep (SPK-PAY-007, §4.11 step 10; DEC-019 pending: the challenge validity window and
   * the cancel semantics depend on the processor): a payment challenge (`action_required`) still
   * open `actionRequiredCancelAfterMinutes` after submission is abandoned. The provider is asked to
   * cancel it, outside any transaction, and its answer is recorded as evidence: `canceled` lets the
   * checkout's expiry timer abort it and reverse its effects; a capture that won the race is
   * recorded as any capture (finalization or compensation follows). Without an answer the attempt
   * stays live, an owned exception says so, and the next pass asks again (cancel is idempotent).
   * `processing` is never canceled: the processor resolves it and reconciliation records it.
   *
   * A hosted card page is closed when its own time is up (`action_closes_at`, the end of the held
   * place), so a place is not kept for a page nobody pays on (§4.11 step 10). So is the payment of a
   * share nobody asks for any more, because the team's whole fee was paid meanwhile (SPK-PAY-004):
   * it would only take money that has to be given back.
   */
  async cancelAbandoned(limit = 50): Promise<number> {
    if (this.uow.current()) {
      throw errors.internal('a provider call must never run inside a database transaction (§4.11)');
    }
    const threshold = minutesFrom(
      this.clock.now(),
      -this.policy.configuration.actionRequiredCancelAfterMinutes,
    );
    const rows = await this.db
      .selectFrom('payment_attempts')
      .selectAll()
      .where('status', '=', 'action_required')
      .where('provider', '=', this.provider.name)
      .where((eb) =>
        eb.or([
          eb('action_closes_at', '<=', this.clock.now()),
          eb.and([eb('action_closes_at', 'is', null), eb('submitted_at', '<=', threshold)]),
          shareNoLongerAsked(eb),
        ]),
      )
      .select((eb) => shareNoLongerAsked(eb).as('share_no_longer_asked'))
      .orderBy('submitted_at')
      .limit(limit)
      .execute();
    let changed = 0;
    for (const row of rows) {
      try {
        let result: ProviderPaymentResult | null;
        try {
          result = await this.provider.cancelPayment(lookupOf(row));
        } catch (error) {
          // A thrown error is an unknown outcome (the port's contract): nothing is assumed.
          this.logger.warn(`payment ${row.id}: cancel outcome unknown (${String(error)})`);
          await this.uow.run(({ trx }) =>
            this.raiseCancelUnanswered(trx, row.organization_id, row.id),
          );
          continue;
        }
        const evidence = resultEvidence(result, 'reconciliation');
        const outcome = await this.uow.run(({ trx }) =>
          this.applyEvidence(
            trx,
            row.organization_id,
            row.id,
            row.share_no_longer_asked && evidence.status === 'canceled'
              ? { ...evidence, failureReason: PAGE_CLOSED_ON_REQUEST }
              : evidence,
            null,
          ),
        );
        if (outcome.changed) changed += 1;
      } catch (error) {
        this.logger.warn(`cancel of abandoned payment ${row.id} failed: ${String(error)}`);
      }
    }
    return changed;
  }

  private async raiseCancelUnanswered(
    trx: Trx,
    organizationId: string,
    attemptId: string,
  ): Promise<void> {
    const attempt = await this.load(trx, organizationId, attemptId);
    if (!attempt || attempt.status !== 'action_required') return;
    await this.exceptions.raise(trx, {
      organizationId,
      category: 'finance.payment_action_abandoned',
      severity: 'high',
      title:
        'An abandoned payment challenge could not be canceled at the provider; it is retried and the checkout stays open',
      affectedType: 'payment_attempt',
      affectedId: attemptId,
      ownerQueue: 'finance_operator',
      dedupeKey: `payment-action-abandoned:${attemptId}`,
      details: {
        purpose: attempt.purpose,
        checkoutId: attempt.checkout_id,
        obligationId: attempt.obligation_id,
        amountMinor: attempt.amount_minor,
        currency: attempt.currency,
      },
    });
  }

  /** Worker sweep: unresolved attempts older than the reconciliation threshold. */
  async reconcileStale(limit = 50): Promise<number> {
    const minutes = this.policy.configuration.reconcileAfterMinutes;
    const threshold = minutesFrom(this.clock.now(), -minutes);
    const abandonedBefore = minutesFrom(
      this.clock.now(),
      -this.policy.configuration.actionRequiredCancelAfterMinutes,
    );
    const submitted = await this.db
      .selectFrom('payment_attempts')
      .select(['id', 'organization_id', 'status'])
      .where('status', 'in', ['created', 'action_required', 'processing', 'unknown'])
      .where('provider', '=', this.provider.name)
      .where((eb) =>
        eb.or([
          eb('unknown_since', '<=', threshold),
          eb.and([eb('unknown_since', 'is', null), eb('submitted_at', '<=', threshold)]),
        ]),
      )
      // Abandoned challenges belong to cancelAbandoned: they never leave this set otherwise and
      // would fill the page, starving the reconciliation of unknown outcomes (SPK-PAY-007).
      .where((eb) =>
        eb.or([
          eb('status', '<>', 'action_required'),
          eb('action_closes_at', '>', this.clock.now()),
          eb.and([eb('action_closes_at', 'is', null), eb('submitted_at', '>', abandonedBefore)]),
        ]),
      )
      .orderBy('created_at')
      .limit(limit)
      .execute();
    // A `created` attempt older than the threshold (database time) was never handed to the
    // provider by a process that stopped; the lookup decides whether anything was charged.
    const stranded = await this.db
      .selectFrom('payment_attempts')
      .select(['id', 'organization_id', 'status'])
      .where('status', '=', 'created')
      .where('submitted_at', 'is', null)
      .where('provider', '=', this.provider.name)
      // Database age, in the frame the row was stamped in (the demo clock's under a demo shift).
      .where(
        sql<boolean>`created_at < ${creationStampNow(this.clock)} - make_interval(mins => ${minutes})`,
      )
      .orderBy('created_at')
      .limit(limit)
      .execute();
    const rows = [...submitted, ...stranded];
    let changed = 0;
    for (const row of rows) {
      try {
        const outcome = await this.reconcile(row.organization_id, row.id, null, { force: true });
        if (outcome.changed) changed += 1;
      } catch (error) {
        this.logger.warn(`reconcile ${row.id} failed: ${String(error)}`);
      }
    }
    return changed;
  }

  // -------------------------------------------------------------------------------------------
  // Fees the provider names after the capture (SPK-PAY-011)
  // -------------------------------------------------------------------------------------------

  /** When a payment's fee was last asked for, so a pass does not ask again at once. */
  private readonly feeAskedAt = new Map<string, number>();

  /**
   * Worker sweep: captured payments whose fee the provider had not named yet are read again, within
   * `feeLookbackDays` of the capture. What is found is recorded once (PaymentFeesService).
   */
  async recordMissingFees(limit = 50): Promise<number> {
    const now = this.clock.now();
    const { feeLookbackDays, feeAskAgainMinutes } = this.policy.configuration;
    const rows = await this.fees.missing(
      this.provider.name,
      minutesFrom(now, -feeLookbackDays * 24 * 60),
      limit * 4,
    );
    const due = rows
      .filter((row) => {
        const last = this.feeAskedAt.get(row.id);
        return last === undefined || last <= minutesFrom(now, -feeAskAgainMinutes).getTime();
      })
      .slice(0, limit);
    if (this.feeAskedAt.size > 10_000) this.feeAskedAt.clear();
    let recorded = 0;
    for (const row of due) {
      this.feeAskedAt.set(row.id, now.getTime());
      try {
        const found = await this.provider.retrievePayment(lookupOf(row));
        if (found?.status !== 'succeeded' || found.feeMinor === null) continue;
        const added = await this.uow.run(async ({ trx }) => {
          const locked = await this.load(trx, row.organization_id, row.id, true);
          return locked
            ? this.fees.recordLate(trx, locked, found.feeMinor, 'reconciliation', null)
            : false;
        });
        this.feeAskedAt.delete(row.id);
        if (added) recorded += 1;
      } catch (error) {
        this.logger.warn(`fee of payment ${row.id}: lookup unanswered (${String(error)})`);
      }
    }
    return recorded;
  }
}

/** How a payment is found again at the provider. */
export function lookupOf(row: PaymentAttemptRow): ProviderPaymentLookup {
  return {
    idempotencyKey: row.id,
    providerReference: row.provider_reference,
    entry: row.payment_method_ref === HOSTED_PAGE_METHOD_REF ? 'hosted_page' : 'method',
    submittedAt: row.submitted_at ? new Date(row.submitted_at) : null,
  };
}

/** No person has it: keeps an `in (…)` list from being empty. */
const NOBODY = '00000000-0000-0000-0000-000000000000';

/** A payment of a team share that is paid or no longer asked for. */
function shareNoLongerAsked(eb: ExpressionBuilder<Database, 'payment_attempts'>) {
  return eb.exists(
    eb
      .selectFrom('contribution_requests')
      .select('contribution_requests.id')
      .whereRef('contribution_requests.organization_id', '=', 'payment_attempts.organization_id')
      .whereRef('contribution_requests.id', '=', 'payment_attempts.contribution_request_id')
      .where('contribution_requests.status', '<>', 'requested'),
  );
}

function pageNotClosed(row: PaymentAttemptRow): DomainError {
  return errors.resourceConflict(
    'A card payment for this is still open and could not be stopped just now, so no other payment was taken. Try again in a minute.',
    { code: 'PAYMENT_PAGE_NOT_CLOSED', paymentAttemptId: row.id },
  );
}
