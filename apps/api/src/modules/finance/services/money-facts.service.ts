import { Inject, Injectable } from '@nestjs/common';
import {
  errors,
  newId,
  type CreditUse,
  type ObligationTotals,
  type Principal,
} from '@sportspark/contracts';
import {
  json,
  type CreditSourceKind,
  type CreditStatusValue,
  type ObligationDebtorKind,
  type ObligationMode,
  type ObligationsTable,
  type ObligationSourceKind,
} from '@sportspark/db';
import { sql, type Selectable } from 'kysely';
import {
  AuditWriter,
  AuthorizationService,
  CLOCK,
  OperationalExceptions,
  Outbox,
  snapshotActor,
  type Clock,
  type Trx,
} from '../../../kernel';
import { FinanceEvents } from '../finance.events';
import {
  LIVE_ATTEMPT_STATES,
  daysFrom,
  outcomeUnknownDetails,
  type CreditRow,
  type Reader,
  type ReceiptRow,
} from '../finance.shared';
import { LedgerService, type PostJournalInput } from '../ledger/ledger.service';
import { FinanceCustomerScope } from './customer-scope';
import { FinancePolicyResolver } from './finance-policy.resolver';

export type ObligationRow = Selectable<ObligationsTable>;

export interface CreateObligationInput {
  organizationId: string;
  id?: string;
  debtorKind: ObligationDebtorKind;
  debtorPersonId: string | null;
  debtorTeamEntryId: string | null;
  mode: ObligationMode;
  responsiblePayerPersonId: string | null;
  sourceKind: ObligationSourceKind;
  sourceId: string | null;
  orderId: string | null;
  installmentPlanId: string | null;
  description: string;
  amountMinor: number;
  currency: string;
  dueAt: Date;
  actor: Principal;
  correlationId: string | null;
}

export interface RecordReceiptInput {
  organizationId: string;
  sourceKind: 'payment_attempt' | 'cash_tender';
  paymentAttemptId?: string | null;
  cashTenderId?: string | null;
  payerPersonId: string;
  amountMinor: number;
  currency: string;
  processorFeeMinor: number;
  /** Where the money sits: the processor (card) or the drawer (cash and external tenders). */
  cashAccount: 'cash_processor' | 'cash_on_hand';
  obligationId: string | null;
  orderId: string | null;
  receivedAt: Date;
  /** SPK-PAY-004: the player's share this money is for, when it was named (desk or app). */
  contributionRequestId?: string | null;
  actor: Principal;
  correlationId: string | null;
  operationId?: string | null;
}

export interface RecordedReceipt {
  receipt: ReceiptRow;
  overpaymentCreditId: string | null;
}

export interface RedeemCreditInput {
  organizationId: string;
  creditId: string;
  amountMinor: number;
  currency: string;
  use: CreditUse;
  /**
   * Whose credit may be redeemed: the payer and every record merged into it (SPK-IAM-007,
   * R2-LIFECYCLES-02), or the credit's own owner when its owner applies it.
   */
  ownerPersonIds: readonly string[];
  referenceType: string;
  referenceId: string;
  obligationId: string;
  actor: Principal;
  correlationId: string | null;
}

/**
 * The low-level financial facts every finance command shares (SPK-PAY-004/005/009/010):
 * obligations and their journal, receipts with their allocation and visible excess, credit
 * redemptions. Every money movement is a conditional UPDATE bounded by a database check, every
 * fact posts one balanced journal (replay posts nothing twice), and allocations are append-only.
 */
@Injectable()
export class MoneyFacts {
  constructor(
    @Inject(CLOCK) private readonly clock: Clock,
    private readonly ledger: LedgerService,
    private readonly outbox: Outbox,
    private readonly exceptions: OperationalExceptions,
    private readonly policy: FinancePolicyResolver,
    private readonly authorization: AuthorizationService,
    private readonly audit: AuditWriter,
    private readonly scope: FinanceCustomerScope,
  ) {}

  // -------------------------------------------------------------------------------------------
  // Obligations
  // -------------------------------------------------------------------------------------------

  async loadObligation(
    db: Reader,
    organizationId: string,
    id: string,
    forUpdate = false,
  ): Promise<ObligationRow | undefined> {
    let q = db
      .selectFrom('obligations')
      .selectAll()
      .where('organization_id', '=', organizationId)
      .where('id', '=', id);
    if (forUpdate) q = q.forUpdate();
    return q.executeTakeFirst();
  }

  /**
   * The guard every payment into an existing obligation outside the checkout applies, under the
   * obligation's row lock (ObligationsService.pay, CashTendersService.record, CreditsService.redeem;
   * the checkout's own payment and the installment worker have theirs):
   * - SPK-PAY-007, §4.7 invariant 5 (MONEY-06): no money is taken while a provider charge of this
   *   obligation (its checkout, an installment collection or a direct payment) is in flight or
   *   unknown, so a capture found later never pays the debt twice (PAYMENT_OUTCOME_UNKNOWN naming
   *   the attempt to its payer and staff). Contribution payments of a team obligation may run side
   *   by side (SPK-PAY-005: their excess stays visible).
   * - §4.11, SPK-PAY-005 (MONEY-01): an obligation of an order whose checkout still awaits payment
   *   is paid through that checkout (its retry), never beside it, so a hold expiry or an abort
   *   never leaves received money on a canceled order and a retry never charges a second time
   *   (CHECKOUT_PAYMENT_PENDING naming the checkout).
   */
  async assertPayableOutsideCheckout(
    trx: Trx,
    obligation: ObligationRow,
    principal: Principal,
  ): Promise<void> {
    const charging = await trx
      .selectFrom('payment_attempts')
      .select(['id', 'organization_id', 'status', 'purpose', 'payer_person_id'])
      .where('organization_id', '=', obligation.organization_id)
      .where('obligation_id', '=', obligation.id)
      .where('purpose', 'in', ['checkout', 'installment', 'obligation'])
      .where('status', 'in', [...LIVE_ATTEMPT_STATES])
      .executeTakeFirst();
    if (charging) {
      throw errors.paymentOutcomeUnknown(
        await outcomeUnknownDetails(this.authorization, principal, charging),
      );
    }
    if (!obligation.order_id) return;
    const order = await trx
      .selectFrom('orders')
      .select('payment_status')
      .where('organization_id', '=', obligation.organization_id)
      .where('id', '=', obligation.order_id)
      .executeTakeFirst();
    if (order?.payment_status !== 'awaiting_payment') return;
    const checkout = await trx
      .selectFrom('checkouts')
      .select('id')
      .where('organization_id', '=', obligation.organization_id)
      .where('order_id', '=', obligation.order_id)
      .executeTakeFirst();
    throw errors.resourceConflict(
      'This balance belongs to a registration checkout that is still awaiting payment; pay it through that checkout.',
      { code: 'CHECKOUT_PAYMENT_PENDING', checkoutId: checkout?.id ?? null },
    );
  }

  /** Money at the desk is taken at a facility of the organization. */
  async assertFacility(db: Reader, organizationId: string, id: string): Promise<void> {
    const facility = await db
      .selectFrom('facilities')
      .select('id')
      .where('organization_id', '=', organizationId)
      .where('id', '=', id)
      .executeTakeFirst();
    if (!facility) throw errors.notFound('facility', id);
  }

  /**
   * SPK-PAY-007, SPK-PAY-012: no money at the desk for a player's share of a team fee while a card
   * payment of that share is in flight or unknown. Several shares may be paid side by side, so
   * `assertPayableOutsideCheckout` leaves them out; the same share twice would go toward the team's
   * fee unseen, because nothing of it is excess. The share is the one named, else what the payer
   * was asked for (as `settleRequests` reads it) or is paying now.
   *
   * The shares are locked before the payments are read, in the order `payContribution` takes them,
   * so of a payment started now and money taken now one sees the other.
   */
  async assertShareNotBeingPaid(
    trx: Trx,
    obligation: ObligationRow,
    share: { contributionRequestId: string | null; payerPersonId: string },
    principal: Principal,
  ): Promise<void> {
    if (obligation.mode !== 'team_with_contributions') return;
    const organizationId = obligation.organization_id;
    const named = share.contributionRequestId;
    const payer = named ? [] : await this.scope.idsOf(organizationId, share.payerPersonId, trx);
    const shares = await trx
      .selectFrom('contribution_requests')
      .select('id')
      .where('organization_id', '=', organizationId)
      .where('obligation_id', '=', obligation.id)
      .where((eb) =>
        named
          ? eb('id', '=', named)
          : eb.and([eb('status', '=', 'requested'), eb('requested_person_id', 'in', payer)]),
      )
      .orderBy('created_at')
      .orderBy('id')
      .forUpdate()
      .execute();
    const charging = await trx
      .selectFrom('payment_attempts')
      .select(['id', 'organization_id', 'status', 'purpose', 'payer_person_id'])
      .where('organization_id', '=', organizationId)
      .where('obligation_id', '=', obligation.id)
      .where('purpose', '=', 'contribution')
      .where('status', 'in', [...LIVE_ATTEMPT_STATES])
      .where((eb) =>
        eb.or([
          ...(shares.length > 0
            ? [
                eb(
                  'contribution_request_id',
                  'in',
                  shares.map((s) => s.id),
                ),
              ]
            : []),
          ...(payer.length > 0 ? [eb('payer_person_id', 'in', payer)] : []),
        ]),
      )
      .executeTakeFirst();
    if (!charging) return;
    throw errors.paymentOutcomeUnknown(
      await outcomeUnknownDetails(this.authorization, principal, charging),
    );
  }

  async createObligation(trx: Trx, input: CreateObligationInput): Promise<ObligationRow> {
    const id = input.id ?? newId();
    await trx
      .insertInto('obligations')
      .values({
        id,
        organization_id: input.organizationId,
        debtor_kind: input.debtorKind,
        debtor_person_id: input.debtorPersonId,
        debtor_team_entry_id: input.debtorTeamEntryId,
        mode: input.mode,
        responsible_payer_person_id: input.responsiblePayerPersonId,
        source_kind: input.sourceKind,
        source_id: input.sourceId,
        order_id: input.orderId,
        installment_plan_id: input.installmentPlanId,
        description: input.description,
        amount_minor: input.amountMinor,
        currency: input.currency,
        due_at: input.dueAt,
        settled_at: null,
        written_off_at: null,
        canceled_at: null,
        status_reason: null,
        created_by: json(snapshotActor(input.actor)),
      })
      .execute();
    // Receivable and deferred revenue: payment volume is not revenue (SPK-PAY-011).
    await this.ledger.post(trx, {
      organizationId: input.organizationId,
      sourceType: 'obligation',
      sourceId: id,
      purpose: 'obligation_created',
      description: input.description,
      currency: input.currency,
      actor: input.actor,
      correlationId: input.correlationId,
      lines: [
        {
          account: 'customer_receivable',
          debitMinor: input.amountMinor,
          personId: input.debtorPersonId ?? input.responsiblePayerPersonId,
          orderId: input.orderId,
          obligationId: id,
        },
        {
          account: 'deferred_revenue',
          creditMinor: input.amountMinor,
          orderId: input.orderId,
          obligationId: id,
        },
      ],
    });
    await this.outbox.enqueue(trx, FinanceEvents.obligationCreated, {
      organizationId: input.organizationId,
      aggregateType: 'obligation',
      aggregateId: id,
      correlationId: input.correlationId,
      payload: {
        organizationId: input.organizationId,
        obligationId: id,
        debtorKind: input.debtorKind,
        debtorId: (input.debtorPersonId ?? input.debtorTeamEntryId) as string,
        amountMinor: input.amountMinor,
        currency: input.currency,
        dueAt: input.dueAt.toISOString(),
      },
    });
    const row = await this.loadObligation(trx, input.organizationId, id);
    if (!row) throw errors.internal('obligation vanished');
    return row;
  }

  /**
   * Cancels an open obligation (an order that was never paid); its posting is reversed. With
   * `keepPaid`, what was paid stays paid: only the rest is taken back from the ledger.
   */
  async cancelObligation(
    trx: Trx,
    obligation: ObligationRow,
    reason: string,
    actor: Principal,
    correlationId: string | null,
    options: { keepPaid?: boolean } = {},
  ): Promise<void> {
    if (obligation.status !== 'open') return;
    const now = this.clock.now();
    await trx
      .updateTable('obligations')
      .set({
        status: 'canceled',
        canceled_at: now,
        status_reason: reason,
        revision: obligation.revision + 1,
      })
      .where('organization_id', '=', obligation.organization_id)
      .where('id', '=', obligation.id)
      .where('status', '=', 'open')
      .execute();
    const source = { sourceType: 'obligation', sourceId: obligation.id, actor, correlationId };
    const paidMinor = Number(obligation.allocated_minor);
    if (options.keepPaid && paidMinor > 0) {
      const restMinor = Number(obligation.amount_minor) - paidMinor;
      await this.postCanceledRest(trx, obligation, restMinor, source);
    } else {
      await this.ledger.reverse(trx, {
        ...source,
        organizationId: obligation.organization_id,
        description: `Canceled: ${obligation.description}`,
        purpose: 'obligation_created',
        reversalPurpose: 'obligation_canceled',
      });
    }
    await this.closeRequests(trx, obligation, 'obligation_canceled', actor, correlationId);
  }

  /** Part of a canceled fee is no longer receivable; the other part was paid (SPK-PAY-010). */
  private async postCanceledRest(
    trx: Trx,
    obligation: ObligationRow,
    amountMinor: number,
    source: Pick<PostJournalInput, 'sourceType' | 'sourceId' | 'actor' | 'correlationId'>,
  ): Promise<void> {
    await this.ledger.post(trx, {
      ...source,
      organizationId: obligation.organization_id,
      purpose: 'obligation_canceled',
      description: `Canceled: ${obligation.description}`,
      currency: obligation.currency,
      lines: [
        {
          account: 'deferred_revenue',
          debitMinor: amountMinor,
          orderId: obligation.order_id,
          obligationId: obligation.id,
        },
        {
          account: 'customer_receivable',
          creditMinor: amountMinor,
          personId: obligation.debtor_person_id ?? obligation.responsible_payer_person_id,
          orderId: obligation.order_id,
          obligationId: obligation.id,
        },
      ],
    });
  }

  /**
   * SPK-PAY-012, SPK-PAY-010: a desk payment was taken back, so what it had paid is owed again. The
   * caller has recorded the reversal; the database lets the allocated amount fall, and `settled`
   * return to `open`, only to exactly what the recorded facts leave (0688). An installment this
   * payment had settled is unpaid again (its plan active), and a player's share it had paid is
   * asked for again. A fee whose rest was canceled stays canceled (0694): the part this payment had
   * paid is canceled with it, in the ledger too, and nobody is asked for a share of it.
   */
  async reopenObligation(
    trx: Trx,
    obligation: ObligationRow,
    amountMinor: number,
    { receiptId, reversalId }: { receiptId: string; reversalId: string },
    reason: string,
    actor: Principal,
    correlationId: string | null,
  ): Promise<void> {
    const organizationId = obligation.organization_id;
    const now = this.clock.now();
    const canceled = obligation.status === 'canceled';
    const updated = await trx
      .updateTable('obligations')
      .set({
        allocated_minor: obligation.allocated_minor - amountMinor,
        ...(canceled ? {} : { status: 'open' as const, settled_at: null }),
        revision: obligation.revision + 1,
      })
      .where('organization_id', '=', organizationId)
      .where('id', '=', obligation.id)
      .where('revision', '=', obligation.revision)
      .executeTakeFirst();
    if (Number(updated.numUpdatedRows) === 0) {
      throw errors.resourceConflict('The obligation changed; nothing was taken back.', {
        code: 'OBLIGATION_CHANGED',
        obligationId: obligation.id,
      });
    }
    if (canceled) {
      await this.postCanceledRest(trx, obligation, amountMinor, {
        sourceType: 'cash_tender_reversal',
        sourceId: reversalId,
        actor,
        correlationId,
      });
    }
    if (obligation.status === 'settled' && obligation.source_kind === 'installment') {
      const installment = await trx
        .updateTable('installments')
        .set((eb) => ({
          status: 'failed',
          paid_at: null,
          failed_at: now,
          last_failure_reason: reason,
          // Never charged again by itself: the family or the desk pays it.
          next_retry_at: null,
          revision: eb('revision', '+', 1),
        }))
        .where('organization_id', '=', organizationId)
        .where('obligation_id', '=', obligation.id)
        .where('status', '=', 'paid')
        .returning('plan_id')
        .executeTakeFirst();
      if (installment) {
        await trx
          .updateTable('installment_plans')
          .set((eb) => ({
            status: 'active',
            completed_at: null,
            revision: eb('revision', '+', 1),
          }))
          .where('organization_id', '=', organizationId)
          .where('id', '=', installment.plan_id)
          .where('status', '=', 'completed')
          .execute();
      }
    }
    await this.reopenShares(trx, obligation, receiptId, reason, actor, correlationId);
  }

  // -------------------------------------------------------------------------------------------
  // Shares asked of players (SPK-PAY-004): a request follows the money, whatever paid it
  // -------------------------------------------------------------------------------------------

  /**
   * After money is allocated to a fee the players share: the payer's open request (or the one the
   * payment names) is paid once what counts toward it (`paidTowardShare`) reaches its amount; less
   * leaves it open.
   */
  private async settleRequests(
    trx: Trx,
    obligation: ObligationRow,
    input: RecordReceiptInput,
    receiptId: string,
  ): Promise<void> {
    if (obligation.mode !== 'team_with_contributions') return;
    const organizationId = obligation.organization_id;
    let q = trx
      .selectFrom('contribution_requests')
      .select(['id', 'requested_person_id', 'amount_minor', 'created_at', 'revision'])
      .where('organization_id', '=', organizationId)
      .where('obligation_id', '=', obligation.id)
      .where('status', '=', 'requested');
    q = input.contributionRequestId
      ? q.where('id', '=', input.contributionRequestId)
      : q.where(
          'requested_person_id',
          'in',
          await this.scope.idsOf(organizationId, input.payerPersonId, trx),
        );
    const requests = await q.orderBy('created_at').orderBy('id').forUpdate().execute();
    for (const request of requests) {
      const named = input.contributionRequestId === request.id;
      const paid = await this.paidTowardShare(trx, obligation, request);
      const reached = paid.totalMinor >= request.amount_minor;
      if (!reached && !(named && input.amountMinor >= request.amount_minor)) continue;
      await trx
        .updateTable('contribution_requests')
        .set({
          status: 'paid',
          paid_at: input.receivedAt,
          receipt_id: receiptId,
          revision: request.revision + 1,
        })
        .where('organization_id', '=', organizationId)
        .where('id', '=', request.id)
        .where('revision', '=', request.revision)
        .execute();
    }
  }

  /** What is still to pay of an open share, counted as `settleRequests` counts it. */
  async leftOfShare(
    trx: Trx,
    obligation: ObligationRow,
    request: { id: string; requested_person_id: string; amount_minor: number; created_at: Date },
  ): Promise<number> {
    const paid = await this.paidTowardShare(trx, obligation, request);
    return Math.max(0, request.amount_minor - paid.totalMinor);
  }

  /**
   * What counts toward one share: the money that names it, whoever paid, and the player's own money
   * that names no share, since it was asked. Money taken back does not count, and neither does a
   * payment that already completed another share, so nothing is counted for two.
   */
  private async paidTowardShare(
    trx: Trx,
    obligation: ObligationRow,
    request: { id: string; requested_person_id: string; created_at: Date },
  ): Promise<{ totalMinor: number; lastReceiptId: string | null }> {
    const organizationId = obligation.organization_id;
    const player = await this.scope.idsOf(organizationId, request.requested_person_id, trx);
    const receipts = await trx
      .selectFrom('receipts')
      .leftJoin('cash_tenders as t', (join) =>
        join
          .onRef('t.organization_id', '=', 'receipts.organization_id')
          .onRef('t.id', '=', 'receipts.cash_tender_id'),
      )
      .leftJoin('payment_attempts as a', (join) =>
        join
          .onRef('a.organization_id', '=', 'receipts.organization_id')
          .onRef('a.id', '=', 'receipts.payment_attempt_id'),
      )
      .select(['receipts.id', 'receipts.amount_minor'])
      .where('receipts.organization_id', '=', organizationId)
      .where('receipts.obligation_id', '=', obligation.id)
      // Both written by the database's clock.
      .where('receipts.created_at', '>=', request.created_at)
      .where((eb) => {
        const named = eb.fn.coalesce('t.contribution_request_id', 'a.contribution_request_id');
        return eb.or([
          eb(named, '=', request.id),
          eb.and([eb(named, 'is', null), eb('receipts.payer_person_id', 'in', player)]),
        ]);
      })
      .where((eb) =>
        eb.not(
          eb.exists(
            eb
              .selectFrom('cash_tender_reversals as r')
              .select('r.id')
              .whereRef('r.organization_id', '=', 'receipts.organization_id')
              .whereRef('r.cash_tender_id', '=', 'receipts.cash_tender_id')
              .where('r.kind', '<>', 'refund'),
          ),
        ),
      )
      .where((eb) =>
        eb.not(
          eb.exists(
            eb
              .selectFrom('contribution_requests as other')
              .select('other.id')
              .whereRef('other.organization_id', '=', 'receipts.organization_id')
              .whereRef('other.receipt_id', '=', 'receipts.id')
              .where('other.id', '<>', request.id),
          ),
        ),
      )
      .orderBy('receipts.created_at')
      .orderBy('receipts.id')
      .execute();
    return {
      totalMinor: receipts.reduce((sum, r) => sum + r.amount_minor, 0),
      lastReceiptId: receipts[receipts.length - 1]?.id ?? null,
    };
  }

  /**
   * SPK-PAY-010: a payment toward the fee was taken back, so the shares stand as they would without
   * it. A share is asked for again when what is left no longer reaches its amount, also when the
   * payment was only one part of it. The shares that ended because the fee was settled are asked
   * for again: the fee is not settled any more. One open request per player and fee: when another
   * one was asked meanwhile, that one stands. A player who is asked again is told so (SPK-COMMS-002),
   * except the payer, whose own notice about the money taken back says it. Of a canceled fee no
   * share is asked for again: one that is no longer paid ends with the fee.
   */
  private async reopenShares(
    trx: Trx,
    obligation: ObligationRow,
    receiptId: string,
    reason: string,
    actor: Principal,
    correlationId: string | null,
  ): Promise<void> {
    if (obligation.mode !== 'team_with_contributions') return;
    const organizationId = obligation.organization_id;
    const back = await trx
      .selectFrom('receipts')
      .leftJoin('cash_tenders as t', (join) =>
        join
          .onRef('t.organization_id', '=', 'receipts.organization_id')
          .onRef('t.id', '=', 'receipts.cash_tender_id'),
      )
      .select(['receipts.payer_person_id', 't.contribution_request_id'])
      .where('receipts.organization_id', '=', organizationId)
      .where('receipts.id', '=', receiptId)
      .executeTakeFirstOrThrow();
    const payer = await this.scope.idsOf(organizationId, back.payer_person_id, trx);
    const feeCanceled = obligation.status === 'canceled';
    const shares = await trx
      .selectFrom('contribution_requests')
      .select([
        'id',
        'requested_person_id',
        'amount_minor',
        'status',
        'receipt_id',
        'created_at',
        'revision',
      ])
      .where('organization_id', '=', organizationId)
      .where('obligation_id', '=', obligation.id)
      .where((eb) =>
        eb.or([
          eb.and([
            eb('status', '=', 'paid'),
            eb.or([
              eb('receipt_id', '=', receiptId),
              // What the payment could have counted toward (paidTowardShare).
              back.contribution_request_id
                ? eb('id', '=', back.contribution_request_id)
                : eb('requested_person_id', 'in', payer),
            ]),
          ]),
          ...(feeCanceled
            ? []
            : [
                eb.and([
                  eb('status', '=', 'canceled'),
                  eb('cancel_reason', '=', 'obligation_settled'),
                ]),
              ]),
        ]),
      )
      .orderBy('created_at')
      .orderBy('id')
      .forUpdate()
      .execute();
    for (const share of shares) {
      let kept: string | null = null;
      if (share.status === 'paid') {
        const left = await this.paidTowardShare(trx, obligation, share);
        // Paid by something else than the money taken back; the paying receipt stays a real one.
        if (left.totalMinor >= share.amount_minor) kept = left.lastReceiptId;
        if (kept && share.receipt_id !== receiptId) continue;
      }
      const asked =
        kept || feeCanceled
          ? undefined
          : await trx
              .selectFrom('contribution_requests')
              .select('id')
              .where('organization_id', '=', organizationId)
              .where('obligation_id', '=', obligation.id)
              .where('requested_person_id', '=', share.requested_person_id)
              .where('status', '=', 'requested')
              .executeTakeFirst();
      if (asked && share.status === 'canceled') continue;
      const ended = feeCanceled ? 'obligation_canceled' : asked ? reason : null;
      await trx
        .updateTable('contribution_requests')
        .set({
          ...(kept
            ? { receipt_id: kept }
            : {
                status: ended ? ('canceled' as const) : ('requested' as const),
                paid_at: null,
                receipt_id: null,
                canceled_at: ended ? this.clock.now() : null,
                cancel_reason: ended,
              }),
          revision: share.revision + 1,
        })
        .where('organization_id', '=', organizationId)
        .where('id', '=', share.id)
        .where('revision', '=', share.revision)
        .execute();
      if (kept) continue;
      await this.audit.record(trx, {
        organizationId,
        actor,
        action: feeCanceled
          ? 'finance.contribution_request_closed'
          : 'finance.contribution_request_reopened',
        targetType: 'contribution_request',
        targetId: share.id,
        beforeRevision: share.revision,
        afterRevision: share.revision + 1,
        reason,
        correlationId,
        details: { obligationId: obligation.id, receiptId },
      });
      if (ended || payer.includes(share.requested_person_id)) continue;
      await this.outbox.enqueue(trx, FinanceEvents.contributionRequested, {
        organizationId,
        aggregateType: 'contribution_request',
        aggregateId: share.id,
        correlationId,
        payload: {
          organizationId,
          contributionRequestId: share.id,
          obligationId: obligation.id,
          requestedPersonId: share.requested_person_id,
          amountMinor: share.amount_minor,
          currency: obligation.currency,
        },
      });
    }
  }

  /** The fee is settled or gone: nobody is asked for a share of it any more. */
  private async closeRequests(
    trx: Trx,
    obligation: ObligationRow,
    reason: 'obligation_settled' | 'obligation_canceled',
    actor: Principal,
    correlationId: string | null,
  ): Promise<void> {
    if (obligation.mode !== 'team_with_contributions') return;
    const closed = await trx
      .updateTable('contribution_requests')
      .set((eb) => ({
        status: 'canceled',
        canceled_at: this.clock.now(),
        cancel_reason: reason,
        revision: eb('revision', '+', 1),
      }))
      .where('organization_id', '=', obligation.organization_id)
      .where('obligation_id', '=', obligation.id)
      .where('status', '=', 'requested')
      .returning(['id', 'revision', 'requested_person_id', 'amount_minor'])
      .execute();
    for (const request of closed) {
      await this.audit.record(trx, {
        organizationId: obligation.organization_id,
        actor,
        action: 'finance.contribution_request_closed',
        targetType: 'contribution_request',
        targetId: request.id,
        beforeRevision: request.revision - 1,
        afterRevision: request.revision,
        reason,
        correlationId,
        details: { obligationId: obligation.id },
      });
      await this.outbox.enqueue(trx, FinanceEvents.contributionRequestClosed, {
        organizationId: obligation.organization_id,
        aggregateType: 'contribution_request',
        aggregateId: request.id,
        correlationId,
        payload: {
          organizationId: obligation.organization_id,
          contributionRequestId: request.id,
          obligationId: obligation.id,
          requestedPersonId: request.requested_person_id,
          amountMinor: request.amount_minor,
          currency: obligation.currency,
          reason,
        },
      });
    }
  }

  /** SPK-PAY-004: total, received, allocated and remaining from one consistent read. */
  async obligationTotals(db: Reader, obligation: ObligationRow): Promise<ObligationTotals> {
    const receipts = await db
      .selectFrom('receipts')
      .select((eb) => [
        eb.fn.coalesce(eb.fn.sum<number>('amount_minor'), sql<number>`0`).as('received'),
        eb.fn.coalesce(eb.fn.sum<number>('excess_minor'), sql<number>`0`).as('excess'),
      ])
      .where('organization_id', '=', obligation.organization_id)
      .where('obligation_id', '=', obligation.id)
      .executeTakeFirst();
    const credits = await db
      .selectFrom('payment_allocations')
      .select((eb) => eb.fn.coalesce(eb.fn.sum<number>('amount_minor'), sql<number>`0`).as('total'))
      .where('organization_id', '=', obligation.organization_id)
      .where('obligation_id', '=', obligation.id)
      .where('source_kind', '=', 'credit_redemption')
      .executeTakeFirst();
    // SPK-PAY-012: a payment recorded by mistake and a returned check were not received; the extra
    // of an overpayment that was handed back is no longer in excess.
    const taken = await db
      .selectFrom('cash_tender_reversals')
      .innerJoin('cash_tenders', (join) =>
        join
          .onRef('cash_tenders.organization_id', '=', 'cash_tender_reversals.organization_id')
          .onRef('cash_tenders.id', '=', 'cash_tender_reversals.cash_tender_id'),
      )
      .innerJoin('receipts', (join) =>
        join
          .onRef('receipts.organization_id', '=', 'cash_tenders.organization_id')
          .onRef('receipts.cash_tender_id', '=', 'cash_tenders.id'),
      )
      .select((eb) => [
        eb.fn
          .coalesce(
            eb.fn.sum<number>(
              sql`case when cash_tender_reversals.kind <> 'refund' then cash_tender_reversals.amount_minor else 0 end`,
            ),
            sql<number>`0`,
          )
          .as('reversed'),
        eb.fn
          .coalesce(eb.fn.sum<number>('cash_tender_reversals.credit_minor'), sql<number>`0`)
          .as('excess'),
      ])
      .where('receipts.organization_id', '=', obligation.organization_id)
      .where('receipts.obligation_id', '=', obligation.id)
      .executeTakeFirst();
    const receivedMinor =
      Number(receipts?.received ?? 0) + Number(credits?.total ?? 0) - Number(taken?.reversed ?? 0);
    const remainingMinor =
      obligation.status === 'open' ? obligation.amount_minor - obligation.allocated_minor : 0;
    return {
      amountMinor: obligation.amount_minor,
      receivedMinor,
      allocatedMinor: obligation.allocated_minor,
      remainingMinor,
      excessMinor: Number(receipts?.excess ?? 0) - Number(taken?.excess ?? 0),
      currency: obligation.currency,
    };
  }

  /**
   * Allocates against a locked open obligation with a conditional UPDATE: the database check
   * (allocated <= amount) is the final guarantee and the deferred trigger keeps the allocated
   * amount equal to the sum of allocation rows. Answers whether this settled the obligation.
   */
  private async allocate(
    trx: Trx,
    obligation: ObligationRow,
    amountMinor: number,
    source:
      { kind: 'receipt'; receiptId: string } | { kind: 'credit_redemption'; redemptionId: string },
    at: Date,
    correlationId: string | null,
  ): Promise<boolean> {
    if (amountMinor <= 0) return false;
    const settles = obligation.allocated_minor + amountMinor === obligation.amount_minor;
    const updated = await trx
      .updateTable('obligations')
      .set((eb) => ({
        allocated_minor: eb('allocated_minor', '+', amountMinor),
        status: settles ? 'settled' : 'open',
        settled_at: settles ? at : null,
        revision: eb('revision', '+', 1),
      }))
      .where('organization_id', '=', obligation.organization_id)
      .where('id', '=', obligation.id)
      .where('status', '=', 'open')
      .where('allocated_minor', '=', obligation.allocated_minor)
      .where(sql<boolean>`allocated_minor + ${amountMinor} <= amount_minor`)
      .executeTakeFirst();
    if (Number(updated.numUpdatedRows) === 0) {
      throw errors.resourceConflict('The obligation changed; nothing was allocated.', {
        code: 'OBLIGATION_CHANGED',
        obligationId: obligation.id,
      });
    }
    await trx
      .insertInto('payment_allocations')
      .values({
        id: newId(),
        organization_id: obligation.organization_id,
        obligation_id: obligation.id,
        source_kind: source.kind,
        receipt_id: source.kind === 'receipt' ? source.receiptId : null,
        credit_redemption_id: source.kind === 'credit_redemption' ? source.redemptionId : null,
        amount_minor: amountMinor,
        currency: obligation.currency,
        allocated_at: at,
      })
      .execute();
    obligation.allocated_minor += amountMinor;
    if (settles) {
      obligation.status = 'settled';
      obligation.settled_at = at;
      if (obligation.source_kind === 'installment') {
        await this.markInstallmentPaid(trx, obligation, at, correlationId);
      }
      await this.outbox.enqueue(trx, FinanceEvents.obligationSettled, {
        organizationId: obligation.organization_id,
        aggregateType: 'obligation',
        aggregateId: obligation.id,
        correlationId,
        payload: { organizationId: obligation.organization_id, obligationId: obligation.id },
      });
    }
    return settles;
  }

  /** An installment is paid when its obligation settles, whatever paid it (card, cash, credit). */
  private async markInstallmentPaid(
    trx: Trx,
    obligation: ObligationRow,
    at: Date,
    correlationId: string | null,
  ): Promise<void> {
    const organizationId = obligation.organization_id;
    const installment = await trx
      .selectFrom('installments')
      .selectAll()
      .where('organization_id', '=', organizationId)
      .where('obligation_id', '=', obligation.id)
      .forUpdate()
      .executeTakeFirst();
    if (!installment || installment.status === 'paid' || installment.status === 'canceled') return;
    await trx
      .updateTable('installments')
      .set({ status: 'paid', paid_at: at, next_retry_at: null, revision: installment.revision + 1 })
      .where('id', '=', installment.id)
      .execute();
    const open = await trx
      .selectFrom('installments')
      .select((eb) => eb.fn.countAll<number>().as('n'))
      .where('organization_id', '=', organizationId)
      .where('plan_id', '=', installment.plan_id)
      .where('status', 'in', ['scheduled', 'failed'])
      .executeTakeFirstOrThrow();
    if (Number(open.n) === 0) {
      await trx
        .updateTable('installment_plans')
        .set((eb) => ({ status: 'completed', completed_at: at, revision: eb('revision', '+', 1) }))
        .where('organization_id', '=', organizationId)
        .where('id', '=', installment.plan_id)
        .where('status', '=', 'active')
        .execute();
    }
    await this.outbox.enqueue(trx, FinanceEvents.installmentPaid, {
      organizationId,
      aggregateType: 'installment',
      aggregateId: installment.id,
      correlationId,
      payload: {
        organizationId,
        installmentId: installment.id,
        planId: installment.plan_id,
        obligationId: obligation.id,
      },
    });
  }

  // -------------------------------------------------------------------------------------------
  // Receipts (SPK-PAY-005: excess stays visible and traceable)
  // -------------------------------------------------------------------------------------------

  async recordReceipt(trx: Trx, input: RecordReceiptInput): Promise<RecordedReceipt> {
    const obligation = input.obligationId
      ? await this.loadObligation(trx, input.organizationId, input.obligationId, true)
      : undefined;
    if (obligation && obligation.currency !== input.currency) {
      throw errors.internal('receipt currency differs from its obligation');
    }
    const remaining =
      obligation && obligation.status === 'open'
        ? obligation.amount_minor - obligation.allocated_minor
        : 0;
    const allocatedMinor = Math.min(input.amountMinor, remaining);
    const excessMinor = input.amountMinor - allocatedMinor;
    const receiptId = newId();
    const { journalId } = await this.ledger.post(trx, {
      organizationId: input.organizationId,
      sourceType: 'receipt',
      sourceId: receiptId,
      purpose: 'payment_received',
      description:
        input.sourceKind === 'cash_tender' ? 'Tender recorded at the desk' : 'Payment captured',
      currency: input.currency,
      actor: input.actor,
      correlationId: input.correlationId,
      operationId: input.operationId ?? null,
      lines: [
        {
          account: input.cashAccount,
          debitMinor: input.amountMinor,
          personId: input.payerPersonId,
          orderId: input.orderId,
          obligationId: input.obligationId,
        },
        {
          account: 'customer_receivable',
          creditMinor: allocatedMinor,
          personId: input.payerPersonId,
          orderId: input.orderId,
          obligationId: input.obligationId,
        },
        {
          account: 'overpayment_liability',
          creditMinor: excessMinor,
          personId: input.payerPersonId,
          obligationId: input.obligationId,
          memo: 'excess beyond the remaining balance (SPK-PAY-005)',
        },
        { account: 'processor_fees', debitMinor: input.processorFeeMinor, orderId: input.orderId },
        { account: 'cash_processor', creditMinor: input.processorFeeMinor, orderId: input.orderId },
      ],
    });
    await trx
      .insertInto('receipts')
      .values({
        id: receiptId,
        organization_id: input.organizationId,
        source_kind: input.sourceKind,
        payment_attempt_id: input.paymentAttemptId ?? null,
        cash_tender_id: input.cashTenderId ?? null,
        payer_person_id: input.payerPersonId,
        amount_minor: input.amountMinor,
        allocated_minor: allocatedMinor,
        excess_minor: excessMinor,
        currency: input.currency,
        processor_fee_minor: input.processorFeeMinor,
        order_id: input.orderId,
        obligation_id: input.obligationId,
        journal_id: journalId,
        received_at: input.receivedAt,
      })
      .execute();
    if (obligation && allocatedMinor > 0) {
      await this.allocate(
        trx,
        obligation,
        allocatedMinor,
        { kind: 'receipt', receiptId },
        input.receivedAt,
        input.correlationId,
      );
      await this.settleRequests(trx, obligation, input, receiptId);
      if (obligation.status === 'settled') {
        await this.closeRequests(
          trx,
          obligation,
          'obligation_settled',
          input.actor,
          input.correlationId,
        );
      }
    }
    let overpaymentCreditId: string | null = null;
    if (excessMinor > 0) {
      overpaymentCreditId = await this.holdExcess(trx, input, receiptId, excessMinor);
    }
    await this.outbox.enqueue(trx, FinanceEvents.paymentReceived, {
      organizationId: input.organizationId,
      aggregateType: 'receipt',
      aggregateId: receiptId,
      correlationId: input.correlationId,
      operationId: input.operationId ?? null,
      payload: {
        organizationId: input.organizationId,
        receiptId,
        paymentAttemptId: input.paymentAttemptId ?? null,
        cashTenderId: input.cashTenderId ?? null,
        obligationId: input.obligationId,
        amountMinor: input.amountMinor,
        allocatedMinor,
        excessMinor,
        currency: input.currency,
      },
    });
    const receipt = await trx
      .selectFrom('receipts')
      .selectAll()
      .where('id', '=', receiptId)
      .executeTakeFirstOrThrow();
    return { receipt, overpaymentCreditId };
  }

  /**
   * POL-015 (DEC-008) proposed default: the excess is held as a credit for the payer pending
   * finance approval; the money sits in `overpayment_liability` until then, and an exception
   * puts it in front of the finance operator. It never disappears into a zero balance.
   */
  private async holdExcess(
    trx: Trx,
    input: RecordReceiptInput,
    receiptId: string,
    excessMinor: number,
  ): Promise<string> {
    const creditId = await this.insertCredit(trx, {
      organizationId: input.organizationId,
      ownerPersonId: input.payerPersonId,
      currency: input.currency,
      amountMinor: excessMinor,
      permittedUses: ['registration', 'obligation'],
      sourceKind: 'overpayment',
      sourceId: receiptId,
      status: 'pending_approval',
      reason: 'Payment exceeded the remaining balance',
      actor: input.actor,
    });
    await this.exceptions.raise(trx, {
      organizationId: input.organizationId,
      category: 'finance.overpayment_review',
      severity: 'warning',
      title: 'A payment exceeded the remaining balance; the excess is held pending approval',
      affectedType: 'credit',
      affectedId: creditId,
      ownerQueue: 'finance_operator',
      dedupeKey: `overpayment:${receiptId}`,
      details: {
        receiptId,
        obligationId: input.obligationId,
        excessMinor,
        currency: input.currency,
        handling: 'hold_as_credit_pending_approval',
      },
    });
    await this.outbox.enqueue(trx, FinanceEvents.overpaymentRecorded, {
      organizationId: input.organizationId,
      aggregateType: 'receipt',
      aggregateId: receiptId,
      correlationId: input.correlationId,
      payload: {
        organizationId: input.organizationId,
        receiptId,
        obligationId: input.obligationId,
        excessMinor,
        currency: input.currency,
        creditId,
      },
    });
    return creditId;
  }

  // -------------------------------------------------------------------------------------------
  // Credits (SPK-PAY-009, invariant 7)
  // -------------------------------------------------------------------------------------------

  async insertCredit(
    trx: Trx,
    input: {
      organizationId: string;
      ownerPersonId: string;
      currency: string;
      amountMinor: number;
      permittedUses: CreditUse[];
      sourceKind: CreditSourceKind;
      sourceId: string | null;
      status: Extract<CreditStatusValue, 'pending_approval' | 'active'>;
      expiresAt?: Date | null;
      reason: string;
      actor: Principal;
    },
  ): Promise<string> {
    const id = newId();
    const now = this.clock.now();
    const days = this.policy.configuration.creditExpiryDays;
    const expiresAt =
      input.expiresAt !== undefined ? input.expiresAt : days === null ? null : daysFrom(now, days);
    await trx
      .insertInto('credits')
      .values({
        id,
        organization_id: input.organizationId,
        owner_person_id: input.ownerPersonId,
        currency: input.currency,
        original_minor: input.amountMinor,
        remaining_minor: input.amountMinor,
        permitted_uses: json(input.permittedUses),
        source_kind: input.sourceKind,
        source_id: input.sourceId,
        status: input.status,
        expires_at: expiresAt,
        reason: input.reason,
        issued_by: json(snapshotActor(input.actor)),
        issued_by_person_id: input.actor.personId,
        approved_at: input.status === 'active' && input.sourceKind === 'overpayment' ? now : null,
        approved_by: null,
        revoked_at: null,
        revoked_reason: null,
      })
      .execute();
    await this.outbox.enqueue(trx, FinanceEvents.creditIssued, {
      organizationId: input.organizationId,
      aggregateType: 'credit',
      aggregateId: id,
      payload: {
        organizationId: input.organizationId,
        creditId: id,
        ownerPersonId: input.ownerPersonId,
        amountMinor: input.amountMinor,
        currency: input.currency,
        sourceKind: input.sourceKind,
        status: input.status,
      },
    });
    return id;
  }

  async loadCredit(
    db: Reader,
    organizationId: string,
    id: string,
    forUpdate = false,
  ): Promise<CreditRow | undefined> {
    let q = db
      .selectFrom('credits')
      .selectAll()
      .where('organization_id', '=', organizationId)
      .where('id', '=', id);
    if (forUpdate) q = q.forUpdate();
    return q.executeTakeFirst();
  }

  /**
   * Redeems a credit against an obligation (invariant 7): `remaining = remaining - x WHERE
   * remaining >= x` under the row lock, so two concurrent redemptions cannot both consume the
   * same balance; the check `remaining >= 0` is the final guarantee. One redemption per credit
   * and reference: an existing one is returned with `replayed: true` and nothing is redeemed;
   * the caller decides whether that is a replay or a refusal.
   */
  async redeemCredit(
    trx: Trx,
    input: RedeemCreditInput,
  ): Promise<{ redemptionId: string; replayed: boolean }> {
    const now = this.clock.now();
    // Lock order everywhere: obligation, then credit.
    const obligation = await this.loadObligation(
      trx,
      input.organizationId,
      input.obligationId,
      true,
    );
    // Looked up under the obligation lock: a concurrent application to the same obligation has
    // committed by now and is seen here, instead of failing on the unique key (SPK-PAY-009).
    const existing = await trx
      .selectFrom('credit_redemptions')
      .select('id')
      .where('organization_id', '=', input.organizationId)
      .where('credit_id', '=', input.creditId)
      .where('kind', '=', 'redeem')
      .where('reference_type', '=', input.referenceType)
      .where('reference_id', '=', input.referenceId)
      .executeTakeFirst();
    if (existing) return { redemptionId: existing.id, replayed: true };
    if (!obligation || obligation.status !== 'open') {
      throw errors.resourceConflict('The obligation is not open.', {
        code: 'OBLIGATION_NOT_OPEN',
      });
    }
    if (obligation.currency !== input.currency) {
      throw errors.validation('The credit is in another currency than the obligation.');
    }
    if (input.amountMinor > obligation.amount_minor - obligation.allocated_minor) {
      throw errors.validation('A credit cannot pay more than the remaining balance.', {
        remainingMinor: obligation.amount_minor - obligation.allocated_minor,
      });
    }
    const credit = await this.loadCredit(trx, input.organizationId, input.creditId, true);
    // SPK-IAM-007 (R2-LIFECYCLES-02): the owner may be any record merged into the payer.
    if (!credit || !input.ownerPersonIds.includes(credit.owner_person_id)) {
      throw errors.protectedNotFound('credit');
    }
    if (credit.currency !== input.currency) {
      throw errors.validation('The credit is in another currency.', {
        creditCurrency: credit.currency,
      });
    }
    if (!(credit.permitted_uses as string[]).includes(input.use)) {
      throw errors.validation(`The credit may not be used for ${input.use}.`, {
        permittedUses: credit.permitted_uses,
      });
    }
    if (credit.expires_at && new Date(credit.expires_at) <= now) {
      throw errors.resourceConflict('The credit has expired.', { code: 'CREDIT_EXPIRED' });
    }
    if (credit.status !== 'active') {
      throw errors.resourceConflict(`The credit is ${credit.status}.`, {
        code: 'CREDIT_NOT_ACTIVE',
        status: credit.status,
      });
    }
    const updated = await trx
      .updateTable('credits')
      .set((eb) => ({
        remaining_minor: eb('remaining_minor', '-', input.amountMinor),
        status: sql<CreditStatusValue>`case when remaining_minor - ${input.amountMinor} = 0 then 'exhausted' else status end`,
        revision: eb('revision', '+', 1),
      }))
      .where('organization_id', '=', input.organizationId)
      .where('id', '=', input.creditId)
      .where('status', '=', 'active')
      .where('remaining_minor', '>=', input.amountMinor)
      .where((eb) => eb.or([eb('expires_at', 'is', null), eb('expires_at', '>', now)]))
      .executeTakeFirst();
    if (Number(updated.numUpdatedRows) === 0) {
      throw errors.resourceConflict('The credit does not have enough remaining balance.', {
        code: 'CREDIT_INSUFFICIENT',
        remainingMinor: credit.remaining_minor,
      });
    }
    const redemptionId = newId();
    await trx
      .insertInto('credit_redemptions')
      .values({
        id: redemptionId,
        organization_id: input.organizationId,
        credit_id: input.creditId,
        kind: 'redeem',
        amount_minor: input.amountMinor,
        currency: input.currency,
        reference_type: input.referenceType,
        reference_id: input.referenceId,
        reverses_redemption_id: null,
        actor: json(snapshotActor(input.actor)),
        redeemed_at: now,
      })
      .execute();
    const settled = await this.allocate(
      trx,
      obligation,
      input.amountMinor,
      { kind: 'credit_redemption', redemptionId },
      now,
      input.correlationId,
    );
    if (settled) {
      await this.closeRequests(
        trx,
        obligation,
        'obligation_settled',
        input.actor,
        input.correlationId,
      );
    }
    await this.ledger.post(trx, {
      organizationId: input.organizationId,
      sourceType: 'credit_redemption',
      sourceId: redemptionId,
      purpose: 'credit_redeemed',
      description: 'Credit applied to an obligation',
      currency: input.currency,
      actor: input.actor,
      correlationId: input.correlationId,
      lines: [
        {
          account: 'credits_payable',
          debitMinor: input.amountMinor,
          personId: credit.owner_person_id,
          obligationId: input.obligationId,
        },
        {
          account: 'customer_receivable',
          creditMinor: input.amountMinor,
          personId: credit.owner_person_id,
          obligationId: input.obligationId,
        },
      ],
    });
    await this.outbox.enqueue(trx, FinanceEvents.creditRedeemed, {
      organizationId: input.organizationId,
      aggregateType: 'credit',
      aggregateId: input.creditId,
      correlationId: input.correlationId,
      payload: {
        organizationId: input.organizationId,
        creditId: input.creditId,
        redemptionId,
        amountMinor: input.amountMinor,
        referenceType: input.referenceType,
        referenceId: input.referenceId,
      },
    });
    return { redemptionId, replayed: false };
  }

  /**
   * Gives a redemption back: a reversal row restores the credit's balance (invariant 7, history
   * trigger). For an order that was never paid the redemption's journal is reversed (the
   * receivable reopens and is canceled with its obligation). For a compensated order
   * (`options.compensation`, SPK-AT-006, §4.11 step 10) the obligation stays settled, so the
   * restoration is booked like the compensation refund or credit: refunds to credits payable.
   * Idempotent: returns the amount restored, 0 when the redemption was already given back.
   */
  async reverseCreditRedemption(
    trx: Trx,
    organizationId: string,
    redemptionId: string,
    actor: Principal,
    correlationId: string | null,
    options: { compensation?: { personId: string; orderId: string } } = {},
  ): Promise<number> {
    const redemption = await trx
      .selectFrom('credit_redemptions')
      .selectAll()
      .where('organization_id', '=', organizationId)
      .where('id', '=', redemptionId)
      .executeTakeFirst();
    if (!redemption || redemption.kind !== 'redeem') return 0;
    const already = await trx
      .selectFrom('credit_redemptions')
      .select('id')
      .where('organization_id', '=', organizationId)
      .where('reverses_redemption_id', '=', redemptionId)
      .executeTakeFirst();
    if (already) return 0;
    const credit = await this.loadCredit(trx, organizationId, redemption.credit_id, true);
    if (!credit) return 0;
    await trx
      .updateTable('credits')
      .set({
        remaining_minor: credit.remaining_minor + redemption.amount_minor,
        status: credit.status === 'exhausted' ? 'active' : credit.status,
        revision: credit.revision + 1,
      })
      .where('organization_id', '=', organizationId)
      .where('id', '=', credit.id)
      .where('revision', '=', credit.revision)
      .execute();
    await trx
      .insertInto('credit_redemptions')
      .values({
        id: newId(),
        organization_id: organizationId,
        credit_id: credit.id,
        kind: 'reversal',
        amount_minor: redemption.amount_minor,
        currency: redemption.currency,
        reference_type: redemption.reference_type,
        reference_id: redemption.reference_id,
        reverses_redemption_id: redemption.id,
        actor: json(snapshotActor(actor)),
        redeemed_at: this.clock.now(),
      })
      .execute();
    if (options.compensation) {
      await this.ledger.post(trx, {
        organizationId,
        sourceType: 'credit_redemption',
        sourceId: redemption.id,
        purpose: 'credit_restored_compensation',
        description: 'Credit applied to an unfulfilled registration restored (compensation)',
        currency: redemption.currency,
        actor,
        correlationId,
        lines: [
          {
            account: 'refunds',
            debitMinor: redemption.amount_minor,
            personId: options.compensation.personId,
            orderId: options.compensation.orderId,
          },
          {
            account: 'credits_payable',
            creditMinor: redemption.amount_minor,
            personId: credit.owner_person_id,
          },
        ],
      });
    } else {
      await this.ledger.reverse(trx, {
        organizationId,
        sourceType: 'credit_redemption',
        sourceId: redemption.id,
        purpose: 'credit_redeemed',
        reversalPurpose: 'credit_redemption_reversed',
        description: 'Credit redemption reversed',
        actor,
        correlationId,
      });
    }
    return redemption.amount_minor;
  }
}
