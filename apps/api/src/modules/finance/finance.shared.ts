import {
  browserAppAddress,
  CLIENT_INFO_HEADER,
  KeysetInstant,
  keysetInstant,
  parseClientIdentity,
  type AppConfig,
  type RecoveryMode,
} from '../../kernel';
import { createParamDecorator, type ExecutionContext } from '@nestjs/common';
import {
  DomainError,
  PaymentActionSchema,
  decodeCursor,
  encodeCursor,
  errors,
  systemPrincipal,
  z,
  type AppliedCharge,
  type AppliedCredit,
  type CashTender,
  type Credit,
  type CreditUse,
  type DrawerCountKind,
  type FutureObligation,
  type Installment,
  type InstallmentPlan,
  type LinePolicyReferences,
  type LiveAttempt,
  type Order,
  type PaymentAction,
  type PaymentAttempt,
  type Principal,
  type Quote,
  type QuoteDiscountLine,
  type QuoteLine,
  type QuoteLineAddonBasis,
  type QuoteLinePriceBasis,
  type QuoteLineUniformBasis,
  type QuotePolicyReferences,
  type Receipt,
  type Refund,
  type Refundable,
  type SettlementReconciliation,
} from '@sportspark/contracts';
import type {
  CashTendersTable,
  CreditRedemptionsTable,
  CreditsTable,
  Db,
  InstallmentPlansTable,
  InstallmentsTable,
  OrderLinesTable,
  OrdersTable,
  PaymentAttemptsTable,
  PaymentRefundablesTable,
  PaymentStartedFrom,
  QuoteLinesTable,
  QuotesTable,
  ReceiptsTable,
  RefundAttemptsTable,
  SettlementReconciliationsTable,
} from '@sportspark/db';
import { sql, type RawBuilder, type Selectable, type SqlBool } from 'kysely';
import type {
  ActionDefinition,
  AuthorizationService,
  OperationalExceptions,
  RequestWithContext,
  Trx,
} from '../../kernel';
import { FinanceActions } from './finance.actions';
import { HOSTED_PAGE_METHOD_REF } from './finance.ports';

export type Reader = Db | Trx;
export type QuoteRow = Selectable<QuotesTable>;
export type QuoteLineRow = Selectable<QuoteLinesTable>;
export type OrderRow = Selectable<OrdersTable>;
export type OrderLineRow = Selectable<OrderLinesTable>;
export type PaymentAttemptRow = Selectable<PaymentAttemptsTable>;
export type ReceiptRow = Selectable<ReceiptsTable>;
export type RefundRow = Selectable<RefundAttemptsTable>;
export type RefundableRow = Selectable<PaymentRefundablesTable>;
export type CreditRow = Selectable<CreditsTable>;
export type CreditRedemptionRow = Selectable<CreditRedemptionsTable>;
export type InstallmentPlanRow = Selectable<InstallmentPlansTable>;
export type InstallmentRow = Selectable<InstallmentsTable>;
export type CashTenderRow = Selectable<CashTendersTable>;
export type SettlementRow = Selectable<SettlementReconciliationsTable>;

/** Correlation id assigned by the kernel middleware, for audit and outbox records (§4.10). */
export const CorrelationId = createParamDecorator(
  (_data: unknown, ctx: ExecutionContext): string | null =>
    ctx.switchToHttp().getRequest<RequestWithContext>().correlationId ?? null,
);

/**
 * The client a payment is started with (SPK-PAY-007, ADR-010): the customer app in a browser, or
 * the phone app for everything else. Read from the header every client sends (§4.13). It is not
 * proof of anything: it only picks one of the two ways back this installation has.
 */
export const StartedFrom = createParamDecorator(
  (_data: unknown, ctx: ExecutionContext): PaymentStartedFrom => {
    const sent = ctx.switchToHttp().getRequest<RequestWithContext>().headers[CLIENT_INFO_HEADER];
    const client = typeof sent === 'string' ? parseClientIdentity(sent) : null;
    return client?.app === 'mobile' && client.platform === 'web' ? 'browser' : 'app';
  },
);

/** What the payer is on the provider's page for. */
export type CardPageSubject = { payment: string } | { card: string };

/**
 * Where the browser goes after the provider's page. It claims nothing about the outcome (§4.11).
 *
 * - The phone app: this installation's own page, which hands over to the app
 *   (`PaymentConfigurationController.returned`). Null without a public address.
 * - The browser app, while it is on: its own page, which asks what became of the payment or card
 *   named in the address. The id is one the provider is given anyway.
 */
export function paymentReturnUrl(
  config: Pick<AppConfig, 'CUSTOMER_WEB' | 'CUSTOMER_WEB_ORIGIN' | 'PUBLIC_LINK_BASE_URL'>,
  startedFrom: PaymentStartedFrom,
  subject: CardPageSubject,
): string | null {
  const browserApp = browserAppAddress(config);
  if (startedFrom === 'browser' && browserApp !== null) {
    return `${browserApp}/payment-return?${new URLSearchParams(subject)}`;
  }
  return config.PUBLIC_LINK_BASE_URL
    ? `${config.PUBLIC_LINK_BASE_URL.replace(/\/+$/u, '')}/v1/payment-return`
    : null;
}

export function organizationOf(principal: Principal): string {
  if (!principal.organizationId) throw errors.authenticationRequired();
  return principal.organizationId;
}

/**
 * R4-AUTHZ-TARGETS-01 (§2.1, SPK-IAM-001/003, §4.14): whether the principal holds `action` through
 * a staff role (or is the organization's own system actor). The kernel decides it on a target with
 * no subject persons and no team entry, so only a staff role that holds the action passes: a
 * person's own self, guardian or captain authority never counts, and neither does a staff role
 * that does not hold the action (a coach, official, scheduler or facilities operator acting for
 * their own family is a customer here). The finance counterpart of competition's
 * `staffAuthority`; it replaces the principal-kind shortcut, since identity gives kind `staff` to
 * anyone who holds any staff role.
 */
export async function staffAuthority(
  authorization: Pick<AuthorizationService, 'decide'>,
  principal: Principal,
  action: ActionDefinition,
  target: { type: string; organizationId: string; facilityId?: string | null },
): Promise<boolean> {
  if (principal.kind === 'system') return principal.organizationId === target.organizationId;
  if (principal.kind !== 'staff') return false;
  const decision = await authorization.decide(principal, action, {
    type: target.type,
    organizationId: target.organizationId,
    facilityId: target.facilityId ?? null,
  });
  return decision.allowed;
}

/**
 * R4-PROVIDER-OUTCOMES-04 (§4.11 rule 4, §5.11, SPK-UX-006): once provider evidence settles a lost
 * or stalled outcome (a payment or refund gone `unknown`, an abandoned challenge, an accounting
 * batch without an answer), the exception that told the finance operator it was unresolved is
 * resolved in the same transaction, by the finance system actor with the evidence named as the
 * resolution, so the queue and Today's financial exceptions list only what is still unresolved.
 * Matched by category and the affected record; nothing open, nothing done. Returns how many were
 * resolved.
 */
export async function resolveSettledExceptions(
  exceptions: Pick<OperationalExceptions, 'list' | 'transition'>,
  trx: Trx,
  input: {
    organizationId: string;
    categories: readonly string[];
    affectedType: string;
    affectedId: string;
    actorLabel: string;
    reason: string;
    resolution: Record<string, unknown>;
    correlationId?: string | null;
  },
): Promise<number> {
  const actor = financeSystem(input.organizationId, input.actorLabel);
  let resolved = 0;
  for (const category of input.categories) {
    const open = await exceptions.list(
      input.organizationId,
      {
        category,
        affectedType: input.affectedType,
        affectedId: input.affectedId,
        statuses: ['open', 'acknowledged'],
      },
      trx,
    );
    for (const exception of open.items) {
      try {
        await exceptions.transition(trx, actor, exception.id, 'resolved', {
          reason: input.reason,
          resolution: input.resolution,
          correlationId: input.correlationId ?? undefined,
        });
        resolved += 1;
      } catch (error) {
        // Settled meanwhile by its owner (the transition re-reads it under a lock): nothing to do.
        if (error instanceof DomainError && error.code === 'INVALID_TRANSITION') continue;
        throw error;
      }
    }
  }
  return resolved;
}

/** The system actor finance uses for follow-up work (timers, webhooks, reconciliation). */
export function financeSystem(organizationId: string, label: string): Principal {
  return systemPrincipal(organizationId, label);
}

export function iso(value: Date | string): string {
  return new Date(value).toISOString();
}

export function isoOrNull(value: Date | string | null | undefined): string | null {
  return value ? new Date(value).toISOString() : null;
}

export function minutesFrom(at: Date, minutes: number): Date {
  return new Date(at.getTime() + minutes * 60_000);
}

export function daysFrom(at: Date, days: number): Date {
  return new Date(at.getTime() + days * 86_400_000);
}

export function hoursFrom(at: Date, hours: number): Date {
  return new Date(at.getTime() + hours * 3_600_000);
}

export async function withSavepoint<T>(trx: Trx, name: string, fn: () => Promise<T>): Promise<T> {
  await sql.raw(`savepoint "${name}"`).execute(trx);
  try {
    const result = await fn();
    await sql.raw(`release savepoint "${name}"`).execute(trx);
    return result;
  } catch (error) {
    await sql.raw(`rollback to savepoint "${name}"`).execute(trx);
    throw error;
  }
}

// ---------------------------------------------------------------------------------------------
// Row → contract mappers
// ---------------------------------------------------------------------------------------------

export function toQuoteLine(row: QuoteLineRow): QuoteLine {
  return {
    id: row.id,
    sequence: row.sequence,
    basketLineId: row.basket_line_id,
    participantPersonId: row.participant_person_id,
    offeringId: row.offering_id,
    description: row.description,
    quantity: row.quantity,
    priceRuleId: row.price_rule_id,
    unitPriceMinor: row.unit_price_minor,
    baseAmountMinor: row.base_amount_minor,
    discountMinor: row.discount_minor,
    taxMinor: row.tax_minor,
    feeMinor: row.fee_minor,
    includedTaxMinor: row.included_tax_minor,
    totalMinor: row.total_minor,
    currency: row.currency,
    discounts: row.discount_lines as unknown as QuoteDiscountLine[],
    charges: row.charge_lines as unknown as AppliedCharge[],
    policies: row.policy_references as unknown as LinePolicyReferences,
    enrollmentId: row.enrollment_id,
    // 0687 (SPK-PAY-013, SPK-PAY-015): null for a plain term price and for every earlier line.
    // 0690 (SPK-PAY-014, SPK-REG-012): the stored basis of an extra line is its own document.
    priceBasis:
      row.line_kind === 'registration'
        ? ((row.price_basis as unknown as QuoteLinePriceBasis | null) ?? null)
        : null,
    lineKind: row.line_kind,
    sourceId: row.source_id,
    addon: row.line_kind === 'addon' ? (row.price_basis as unknown as QuoteLineAddonBasis) : null,
    uniform:
      row.line_kind === 'uniform' ? (row.price_basis as unknown as QuoteLineUniformBasis) : null,
  };
}

export function toQuote(row: QuoteRow, lines: QuoteLineRow[], now: Date): Quote {
  const expired =
    row.status === 'expired' ||
    (row.status === 'active' && new Date(row.expires_at).getTime() <= now.getTime());
  return {
    id: row.id,
    basketId: row.basket_id,
    payerPersonId: row.payer_person_id,
    status: expired ? 'expired' : row.status,
    currency: row.currency,
    lines: lines.map(toQuoteLine),
    subtotalMinor: row.subtotal_minor,
    discountMinor: row.discount_minor,
    taxMinor: row.tax_minor,
    feeMinor: row.fee_minor,
    includedTaxMinor: row.included_tax_minor,
    totalMinor: row.total_minor,
    creditsAppliedMinor: row.credits_applied_minor,
    appliedCredits: row.applied_credits as unknown as AppliedCredit[],
    dueNowMinor: row.due_now_minor,
    paymentPlan: row.payment_plan,
    futureObligations: row.future_obligations as unknown as FutureObligation[],
    discounts: row.discounts as unknown as QuoteDiscountLine[],
    policies: row.policy_references as unknown as QuotePolicyReferences,
    expiresAt: iso(row.expires_at),
    consumedByCheckoutId: row.consumed_by_checkout_id,
    revision: row.revision,
    createdAt: iso(row.created_at),
  };
}

/**
 * The payer's step with the time it really ends: a card page is closed here when the held place
 * ends (`action_closes_at`, §4.11 step 10), which is sooner than the provider would close it.
 */
function untilClosed(action: PaymentAction, closesAt: Date | null): PaymentAction {
  if (action.type !== 'hosted_page' || !closesAt) return action;
  const ours = iso(closesAt);
  return action.expiresAt && Date.parse(action.expiresAt) <= Date.parse(ours)
    ? action
    : { ...action, expiresAt: ours };
}

/**
 * A payment as its reader may see it. `ownPersonIds` are the reader's own person ids
 * (`FinanceCustomerScope.selfIds`): what the payer must do next at the provider is a key to the
 * payment, so only the payer gets it (SPK-PAY-007, §4.10, §4.14); staff, other guardians and other
 * payers learn what it waits for, never the address.
 */
export function toPaymentAttempt(
  row: PaymentAttemptRow,
  ownPersonIds: readonly string[],
): PaymentAttempt {
  const waits = row.status === 'action_required';
  const action = PaymentActionSchema.safeParse(row.action_required_payload);
  return {
    id: row.id,
    purpose: row.purpose,
    status: row.status,
    amountMinor: row.amount_minor,
    currency: row.currency,
    provider: row.provider,
    providerReference: row.provider_reference,
    actionRequired:
      waits && action.success && ownPersonIds.includes(row.payer_person_id)
        ? untilClosed(action.data, row.action_closes_at)
        : null,
    waitingFor: !waits
      ? null
      : row.payment_method_ref === HOSTED_PAGE_METHOD_REF
        ? 'card_page'
        : 'bank',
    failureReason: row.failure_reason,
    evidenceSource: row.evidence_source,
    payerPersonId: row.payer_person_id,
    checkoutId: row.checkout_id,
    orderId: row.order_id,
    obligationId: row.obligation_id,
    contributionRequestId: row.contribution_request_id,
    installmentId: row.installment_id,
    posSaleId: row.pos_sale_id ?? null,
    paymentMethodId: row.payment_method_id ?? null,
    unknownSince: isoOrNull(row.unknown_since),
    resolvedAt: isoOrNull(row.resolved_at),
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
  };
}

export function toReceipt(
  row: ReceiptRow,
  taken?: { reversedMinor: number; returnedMinor: number; returnedAt: string | null },
): Receipt {
  return {
    id: row.id,
    sourceKind: row.source_kind,
    paymentAttemptId: row.payment_attempt_id,
    cashTenderId: row.cash_tender_id,
    amountMinor: row.amount_minor,
    allocatedMinor: row.allocated_minor,
    excessMinor: row.excess_minor,
    currency: row.currency,
    receivedAt: iso(row.received_at),
    ...(taken ?? {}),
  };
}

export function toOrder(
  row: OrderRow,
  lines: OrderLineRow[],
  obligationIds: string[],
  installmentPlanId: string | null,
  owedAgainMinor = 0,
): Order {
  return {
    id: row.id,
    quoteId: row.quote_id,
    basketId: row.basket_id,
    payerPersonId: row.payer_person_id,
    currency: row.currency,
    totalMinor: row.total_minor,
    creditsAppliedMinor: row.credits_applied_minor,
    dueNowMinor: row.due_now_minor,
    paymentStatus: row.payment_status,
    fulfillmentStatus: row.fulfillment_status,
    lines: lines.map((line) => ({
      id: line.id,
      sequence: line.sequence,
      basketLineId: line.basket_line_id,
      enrollmentId: line.enrollment_id,
      participantPersonId: line.participant_person_id,
      offeringId: line.offering_id,
      description: line.description,
      quantity: line.quantity,
      priceRuleId: line.price_rule_id,
      unitPriceMinor: line.unit_price_minor,
      baseAmountMinor: line.base_amount_minor,
      discountMinor: line.discount_minor,
      taxMinor: line.tax_minor,
      feeMinor: line.fee_minor,
      totalMinor: line.total_minor,
      currency: line.currency,
      policies: line.policy_references as unknown as LinePolicyReferences,
      lineKind: line.line_kind,
      sourceId: line.source_id,
    })),
    obligationIds,
    installmentPlanId,
    ...(owedAgainMinor > 0 ? { owedAgainMinor } : {}),
    paidAt: isoOrNull(row.paid_at),
    fulfilledAt: isoOrNull(row.fulfilled_at),
    canceledAt: isoOrNull(row.canceled_at),
    revision: row.revision,
    createdAt: iso(row.created_at),
  };
}

/**
 * R4-PROVIDER-OUTCOMES-02 (SPK-PAY-008, §4.7 invariant 6): the money a payment's refunds actually
 * returned: what was recorded refunded, less the refunds the provider later reported failed
 * (their reversal is booked, 0681).
 */
export function netRefundedMinor(
  row: Pick<RefundableRow, 'refunded_minor' | 'reversed_minor'>,
): number {
  return Number(row.refunded_minor) - Number(row.reversed_minor);
}

/**
 * What can still be refunded from a payment: captured less net refunded, reserved and what a
 * compensation credit took (MONEY-02). The same arithmetic as the database's
 * payment_refundables_within_captured check.
 */
export function refundableAvailableMinor(
  row: Pick<
    RefundableRow,
    'captured_minor' | 'refunded_minor' | 'reversed_minor' | 'reserved_minor' | 'compensated_minor'
  >,
): number {
  return (
    Number(row.captured_minor) -
    netRefundedMinor(row) -
    Number(row.reserved_minor) -
    Number(row.compensated_minor)
  );
}

export function toRefundable(row: RefundableRow): Refundable {
  return {
    capturedMinor: row.captured_minor,
    // R4-PROVIDER-OUTCOMES-02: money actually returned (a reversed refund came back).
    refundedMinor: netRefundedMinor(row),
    reservedMinor: row.reserved_minor,
    compensatedMinor: row.compensated_minor,
    reversedMinor: row.reversed_minor,
    // MONEY-02: funds a compensation credit took are no longer refundable.
    availableMinor: refundableAvailableMinor(row),
    currency: row.currency,
  };
}

export function toRefund(row: RefundRow, refundable: RefundableRow): Refund {
  return {
    id: row.id,
    paymentAttemptId: row.payment_attempt_id,
    amountMinor: row.amount_minor,
    currency: row.currency,
    purpose: row.purpose,
    status: row.status,
    reservationStatus: row.reservation_status,
    reason: row.reason,
    providerReference: row.provider_reference,
    failureReason: row.failure_reason,
    checkoutId: row.checkout_id,
    operationId: row.operation_id,
    refundable: toRefundable(refundable),
    unknownSince: isoOrNull(row.unknown_since),
    resolvedAt: isoOrNull(row.resolved_at),
    reversedAt: isoOrNull(row.reversed_at),
    createdAt: iso(row.created_at),
  };
}

export function toCredit(row: CreditRow, redemptions: CreditRedemptionRow[], now: Date): Credit {
  const lapsed =
    row.status === 'active' && row.expires_at !== null && new Date(row.expires_at) <= now;
  return {
    id: row.id,
    ownerPersonId: row.owner_person_id,
    currency: row.currency,
    originalMinor: row.original_minor,
    remainingMinor: row.remaining_minor,
    permittedUses: row.permitted_uses as CreditUse[],
    sourceKind: row.source_kind,
    sourceId: row.source_id,
    status: lapsed ? 'expired' : row.status,
    expiresAt: isoOrNull(row.expires_at),
    reason: row.reason,
    approvedAt: isoOrNull(row.approved_at),
    redemptions: redemptions.map((r) => ({
      id: r.id,
      kind: r.kind,
      amountMinor: r.amount_minor,
      referenceType: r.reference_type,
      referenceId: r.reference_id,
      redeemedAt: iso(r.redeemed_at),
    })),
    revision: row.revision,
    createdAt: iso(row.created_at),
  };
}

export function toInstallment(row: InstallmentRow): Installment {
  return {
    id: row.id,
    sequence: row.sequence,
    obligationId: row.obligation_id,
    amountMinor: row.amount_minor,
    currency: row.currency,
    dueAt: iso(row.due_at),
    originalDueAt: iso(row.original_due_at),
    status: row.status,
    attemptCount: row.attempt_count,
    lastFailureReason: row.last_failure_reason,
    nextRetryAt: isoOrNull(row.next_retry_at),
    paidAt: isoOrNull(row.paid_at),
    extensionCount: row.extension_count,
    noticeSentAt: isoOrNull(row.notice_sent_at),
    revision: row.revision,
  };
}

export function toInstallmentPlan(
  row: InstallmentPlanRow,
  installments: InstallmentRow[],
  outstandingMinor: number,
): InstallmentPlan {
  const authorization = row.payment_authorization as {
    authorizedAt: string;
    authorizedByPersonId: string | null;
  };
  const retry = row.retry_policy as { maxAttempts: number; retryIntervalHours: number };
  const notice = row.notice_policy as { daysBefore: number };
  return {
    id: row.id,
    orderId: row.order_id,
    sourceObligationId: row.source_obligation_id ?? null,
    paymentMethodId: row.payment_method_id ?? null,
    payerPersonId: row.payer_person_id,
    currency: row.currency,
    totalMinor: row.total_minor,
    status: row.status,
    // The stored payment-method reference is never returned (§4.14).
    authorization: {
      authorizedAt: authorization.authorizedAt,
      authorizedByPersonId: authorization.authorizedByPersonId,
    },
    retryPolicy: { maxAttempts: retry.maxAttempts, retryIntervalHours: retry.retryIntervalHours },
    noticePolicy: { daysBefore: notice.daysBefore },
    outstandingMinor,
    hold:
      row.held_at && row.hold_reason ? { reason: row.hold_reason, heldAt: iso(row.held_at) } : null,
    installments: installments.map(toInstallment),
    revision: row.revision,
  };
}

export function toCashTender(
  row: CashTenderRow,
  receipt: ReceiptRow | null,
  overpaymentCreditId: string | null,
): CashTender {
  return {
    id: row.id,
    facilityId: row.facility_id,
    tenderKind: row.tender_kind,
    payerPersonId: row.payer_person_id,
    amountMinor: row.amount_minor,
    currency: row.currency,
    obligationId: row.obligation_id,
    checkoutId: row.checkout_id,
    evidence: row.evidence,
    recordedByPersonId: row.recorded_by_person_id,
    recordedAt: iso(row.recorded_at),
    status: row.status,
    reconciliationId: row.reconciliation_id,
    receipt: receipt ? toReceipt(receipt) : null,
    overpaymentCreditId,
  };
}

export function toSettlement(row: SettlementRow): SettlementReconciliation {
  const kinds = row.breakdown.kinds;
  return {
    id: row.id,
    kind: row.kind,
    provider: row.provider,
    facilityId: row.facility_id,
    periodStart: iso(row.period_start),
    periodEnd: iso(row.period_end),
    currency: row.currency,
    expectedMinor: row.expected_minor,
    reportedMinor: row.reported_minor,
    differenceMinor: row.difference_minor,
    status: row.status,
    breakdown: row.breakdown,
    externalReference: row.external_reference,
    performedAt: iso(row.performed_at),
    kinds: Array.isArray(kinds) ? (kinds as DrawerCountKind[]) : null,
    supersedesId: row.supersedes_id,
    acceptedReason: row.accepted_reason,
  };
}

// ---------------------------------------------------------------------------------------------
// Live attempts and PAYMENT_OUTCOME_UNKNOWN (FIN-01, SPK-PAY-007)
// ---------------------------------------------------------------------------------------------

export const LIVE_ATTEMPT_STATES = ['created', 'action_required', 'processing', 'unknown'] as const;

/**
 * MONEY-05 (§4.11, SPK-PAY-010/011): the journal purpose of a point-of-sale card capture the
 * provider reported after its tender was recorded as failed (source `payment_attempt`, keyed by the
 * attempt): the money sits in the processor against `overpayment_liability` until it is refunded
 * or applied, and its refund settles against that liability.
 */
export const POS_LATE_CAPTURE_PURPOSE = 'pos_capture_after_failure';

export function toLiveAttempt(row: PaymentAttemptRow): LiveAttempt {
  return {
    id: row.id,
    status: row.status as LiveAttempt['status'],
    amountMinor: row.amount_minor,
    currency: row.currency,
    unknownSince: isoOrNull(row.unknown_since),
    createdAt: iso(row.created_at),
  };
}

/**
 * The details of a PAYMENT_OUTCOME_UNKNOWN refusal (FIN-01): the attempt's payer and the staff who
 * read payments (`finance.read_checkout` through a staff role, R4-AUTHZ-TARGETS-01) learn which
 * attempt is in the way (`attemptId`, with the earlier `paymentAttemptId` kept for existing
 * clients) and its purpose; anyone else, a staff member without that role included, learns only
 * that a payment is on its way, never another payer's attempt (§4.10).
 */
export async function outcomeUnknownDetails(
  authorization: Pick<AuthorizationService, 'decide'>,
  principal: Principal,
  attempt: Pick<
    PaymentAttemptRow,
    'id' | 'organization_id' | 'purpose' | 'status' | 'payer_person_id'
  >,
): Promise<Record<string, unknown>> {
  const visible =
    (principal.personId !== null && principal.personId === attempt.payer_person_id) ||
    (await staffAuthority(authorization, principal, FinanceActions.readCheckout, {
      type: 'payment_attempt',
      organizationId: attempt.organization_id,
    }));
  return visible
    ? {
        attemptId: attempt.id,
        paymentAttemptId: attempt.id,
        purpose: attempt.purpose,
        status: attempt.status,
      }
    : { purpose: attempt.purpose, status: attempt.status };
}

// ---------------------------------------------------------------------------------------------
// Keyset pages (§4.5, FIN-01/02). The cursor carries the ordering column as the database's own
// text so microseconds survive the round trip, and the id as the tie-breaker; a malformed cursor
// reads as the first page.
// ---------------------------------------------------------------------------------------------

// R2-API-CONTRACT-01b: the instant is the shared kernel shape, so a crafted cursor (year 0000, an
// impossible date, free text) reads as the first page instead of failing the cast with a 500.
const KeysetCursor = z.object({ at: KeysetInstant, id: z.uuid() });
export type Keyset = z.infer<typeof KeysetCursor>;

export function decodeKeyset(cursor: string | undefined): Keyset | null {
  return decodeCursor(cursor, KeysetCursor);
}

/** `<table>.<column>` as an ISO-8601 UTC instant with microseconds, selected as `cursor_at`. */
export function keysetAt(table: string, column = 'created_at'): RawBuilder<string> {
  return keysetInstant(`${table}.${column}`);
}

/** Rows strictly after the cursor in (`column` desc, id desc) order. */
export function afterKeysetDesc(
  table: string,
  cursor: Keyset,
  column = 'created_at',
): RawBuilder<SqlBool> {
  return sql<SqlBool>`(${sql.ref(`${table}.${column}`)}, ${sql.ref(`${table}.id`)}) < (${cursor.at}::timestamptz, ${cursor.id}::uuid)`;
}

/** Rows strictly after the cursor in (`column` asc, id asc) order. */
export function afterKeysetAsc(
  table: string,
  cursor: Keyset,
  column = 'created_at',
): RawBuilder<SqlBool> {
  return sql<SqlBool>`(${sql.ref(`${table}.${column}`)}, ${sql.ref(`${table}.id`)}) > (${cursor.at}::timestamptz, ${cursor.id}::uuid)`;
}

/** Splits a `limit + 1` read into the page and its next cursor. */
export function keysetPage<R extends { id: string; cursor_at: string }>(
  rows: readonly R[],
  limit: number,
): { rows: R[]; nextCursor: string | null } {
  const page = rows.slice(0, limit);
  const last = page[page.length - 1];
  return {
    rows: page,
    nextCursor:
      rows.length > limit && last ? encodeCursor({ at: last.cursor_at, id: last.id }) : null,
  };
}

/**
 * R3-OPERATIONS-02 / R3-DOCS-TRUTH-3-07 (§5.8, SPK-AT-028): while the organization recovers from a
 * restore, no caller moves money or creates a financial obligation, whether it arrives over HTTP
 * (the kernel's RecoveryGuard answers first) or in process (support's case refund, an automation
 * apply, a migration import apply). The same answer as the guard: 503 INTEGRATION_UNAVAILABLE,
 * `details.reason = recovery_mode`. Checked before anything is reserved, recorded or sent to a
 * provider, so the command may run again unchanged after `POST /v1/recovery/resume`.
 */
export async function refuseDuringRecovery(
  recovery: RecoveryMode,
  organizationId: string,
  db?: Db | Trx,
): Promise<void> {
  if (await recovery.isActive(organizationId, db)) {
    throw new DomainError(
      'INTEGRATION_UNAVAILABLE',
      'Payments are paused while the service recovers from a restore. Try again later.',
      { details: { reason: 'recovery_mode' } },
    );
  }
}
