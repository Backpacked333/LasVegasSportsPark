import { Inject, Injectable } from '@nestjs/common';
import {
  PaymentDisputeMachine,
  errors,
  newId,
  type ListPaymentDisputesQuery,
  type Page,
  type PaymentDispute,
  type PaymentDisputeEvent,
  type PaymentDisputeState,
  type Principal,
} from '@sportspark/contracts';
import type { Db, PaymentDisputeMovementsTable, PaymentDisputesTable } from '@sportspark/db';
import type { Selectable } from 'kysely';
import {
  AuditWriter,
  AuthorizationService,
  CLOCK,
  DATABASE,
  OperationalExceptions,
  type Clock,
  type Trx,
} from '../../../kernel';
import { FinanceActions } from '../finance.actions';
import {
  afterKeysetDesc,
  decodeKeyset,
  financeSystem,
  iso,
  isoOrNull,
  keysetAt,
  keysetPage,
  organizationOf,
  resolveSettledExceptions,
  type Reader,
} from '../finance.shared';
import { LedgerService, type PostingLine } from '../ledger/ledger.service';
import type { ProviderDisputeEvent } from '../provider-events';

export type DisputeRow = Selectable<PaymentDisputesTable>;
type MovementRow = Selectable<PaymentDisputeMovementsTable>;
type DisputeFacts = ProviderDisputeEvent['data'];

/** Undecided, and the bank holds (or may take) the money: no refund beside it. */
export const OPEN_DISPUTE_STATES = ['needs_response', 'under_review', 'appealed'] as const;
const UNDECIDED: readonly PaymentDisputeState[] = ['inquiry', ...OPEN_DISPUTE_STATES];
const DECIDED: readonly PaymentDisputeState[] = ['won', 'lost', 'closed'];

const EVENT_TO: Record<PaymentDisputeState, PaymentDisputeEvent | null> = {
  inquiry: null,
  needs_response: 'demand_response',
  under_review: 'review',
  appealed: 'appeal',
  won: 'win',
  lost: 'lose',
  closed: 'close',
};

/** What a dispute did to the money so far. */
interface DisputeMoney {
  /** Taken by the bank and not given back. */
  heldMinor: number;
  /** Of that, written off because the dispute was lost. */
  lostMinor: number;
  feeMinor: number;
}

function moneyOf(
  movements: ReadonlyArray<Pick<MovementRow, 'kind' | 'amount_minor' | 'fee_minor'>>,
) {
  const money: DisputeMoney = { heldMinor: 0, lostMinor: 0, feeMinor: 0 };
  for (const m of movements) {
    if (m.kind === 'loss') money.lostMinor += Number(m.amount_minor);
    else {
      money.heldMinor -= Number(m.amount_minor);
      money.feeMinor += Number(m.fee_minor);
    }
  }
  return money;
}

/** `+n` debits `debit` and credits `credit` by n; `-n` the other way round; nothing for 0. */
function transfer(
  amountMinor: number,
  debit: PostingLine['account'],
  credit: PostingLine['account'],
  memo: string,
): PostingLine[] {
  const size = Math.abs(amountMinor);
  const [from, to] = amountMinor >= 0 ? [debit, credit] : [credit, debit];
  return [
    { account: from, debitMinor: size, memo },
    { account: to, creditMinor: size, memo },
  ];
}

/**
 * Disputes (chargebacks): a customer's bank questions a card payment, takes the money back while it
 * is argued about, and gives it back or not (SPK-PAY-008/010/011, §4.11 "provider money facts stay
 * visible"; the processor is pending, DEC-019). The provider's events are the only source; staff
 * answer the dispute in the provider's own dashboard.
 *
 * Every event carries the whole state and every movement so far, so one lost, repeated or late
 * event is made good by the others: each movement is booked once (unique provider reference), and
 * an event that knows of fewer movements than are recorded is an older one, whose status is
 * ignored. While a dispute is undecided no refund of its payment is made
 * (`refuseRefundWhileDisputed`, and the database, 0619); what a lost dispute took is no longer
 * refundable. A lost dispute does not make the family owe the money again: finance decides that.
 */
@Injectable()
export class PaymentDisputesService {
  constructor(
    @Inject(DATABASE) private readonly db: Db,
    @Inject(CLOCK) private readonly clock: Clock,
    private readonly authorization: AuthorizationService,
    private readonly audit: AuditWriter,
    private readonly exceptions: OperationalExceptions,
    private readonly ledger: LedgerService,
  ) {}

  // -------------------------------------------------------------------------------------------
  // Evidence
  // -------------------------------------------------------------------------------------------

  async apply(
    trx: Trx,
    organizationId: string,
    paymentAttemptId: string,
    provider: string,
    facts: DisputeFacts,
    context: { inboxEventId: string | null; source: 'webhook' },
  ): Promise<void> {
    // Refunds of the same payment lock this row first too, so one of them sees the other.
    await trx
      .selectFrom('payment_refundables')
      .select('payment_attempt_id')
      .where('organization_id', '=', organizationId)
      .where('payment_attempt_id', '=', paymentAttemptId)
      .forUpdate()
      .executeTakeFirst();
    const payment = await trx
      .selectFrom('payment_attempts')
      .select(['currency', 'amount_minor'])
      .where('organization_id', '=', organizationId)
      .where('id', '=', paymentAttemptId)
      .executeTakeFirstOrThrow();
    const current = await this.byReference(trx, provider, facts.providerReference);
    if (
      payment.currency !== facts.currency ||
      (current && current.payment_attempt_id !== paymentAttemptId)
    ) {
      await this.conflict(
        trx,
        organizationId,
        paymentAttemptId,
        facts,
        'another payment or currency',
      );
      return;
    }
    const dispute =
      current ?? (await this.open(trx, organizationId, paymentAttemptId, provider, facts));
    const before = current?.status ?? null;
    const booked = await this.movements(trx, organizationId, dispute.id);
    const reported = new Set(facts.movements.map((m) => m.reference));
    const older = booked.some((m) => m.provider_reference && !reported.has(m.provider_reference));
    const added = await this.bookMovements(trx, dispute, facts, booked, context.inboxEventId);

    const steps = older ? [] : await this.stepsTo(trx, dispute, facts, added > 0);
    let status = dispute.status;
    const now = this.clock.now();
    for (const next of steps) {
      status = next;
      await this.update(trx, dispute, {
        status,
        resolved_at: DECIDED.includes(status) ? now : null,
      });
    }
    if (!older && current && !sameAnswerDate(dispute, facts)) {
      await this.update(trx, dispute, { reply_by: facts.replyBy ? new Date(facts.replyBy) : null });
    }
    await this.bookLoss(trx, dispute, status, context.inboxEventId);
    if (before === null || steps.length > 0) {
      await this.audit.record(trx, {
        organizationId,
        actor: financeSystem(organizationId, `finance.dispute.${context.source}`),
        action: before === null ? 'finance.dispute_opened' : `finance.dispute_${status}`,
        targetType: 'payment_dispute',
        targetId: dispute.id,
        afterRevision: dispute.revision,
        details: {
          paymentAttemptId,
          from: before,
          to: status,
          amountMinor: Number(dispute.amount_minor),
          reason: dispute.reason,
          inboxEventId: context.inboxEventId,
        },
      });
      await this.tellFinance(trx, { ...dispute, status }, before);
    }
  }

  /** The states to go through to what the provider reports now; none when it reports nothing new. */
  private async stepsTo(
    trx: Trx,
    dispute: DisputeRow,
    facts: DisputeFacts,
    moneyMoved: boolean,
  ): Promise<PaymentDisputeState[]> {
    const target = facts.status;
    const event = EVENT_TO[target];
    if (target === dispute.status || event === null) return [];
    if (PaymentDisputeMachine.can(dispute.status, event)) return [target];
    const flips =
      (dispute.status === 'won' && target === 'lost') ||
      (dispute.status === 'lost' && target === 'won');
    // A decision changed by an appeal whose own event never came: the money that moved shows it.
    if (flips && moneyMoved) return ['appealed', target];
    if (flips) {
      await this.conflict(
        trx,
        dispute.organization_id,
        dispute.payment_attempt_id,
        facts,
        `${target} reported after ${dispute.status}`,
      );
    }
    return []; // an older event: the decision stands
  }

  private byReference(
    trx: Trx,
    provider: string,
    reference: string,
  ): Promise<DisputeRow | undefined> {
    return trx
      .selectFrom('payment_disputes')
      .selectAll()
      .where('provider', '=', provider)
      .where('provider_reference', '=', reference)
      .forUpdate()
      .executeTakeFirst();
  }

  private async open(
    trx: Trx,
    organizationId: string,
    paymentAttemptId: string,
    provider: string,
    facts: DisputeFacts,
  ): Promise<DisputeRow> {
    return trx
      .insertInto('payment_disputes')
      .values({
        id: newId(),
        organization_id: organizationId,
        payment_attempt_id: paymentAttemptId,
        provider,
        provider_reference: facts.providerReference,
        status: facts.status,
        amount_minor: facts.amountMinor,
        currency: facts.currency,
        reason: facts.reason,
        reply_by: facts.replyBy ? new Date(facts.replyBy) : null,
        opened_at: new Date(facts.openedAt),
        resolved_at: DECIDED.includes(facts.status) ? this.clock.now() : null,
      })
      .returningAll()
      .executeTakeFirstOrThrow();
  }

  /** Writes and keeps `row.revision` in step, so several writes of one event follow each other. */
  private async update(
    trx: Trx,
    row: DisputeRow,
    change: Partial<Pick<DisputeRow, 'status' | 'resolved_at' | 'reply_by'>>,
  ): Promise<void> {
    await trx
      .updateTable('payment_disputes')
      .set({ ...change, revision: row.revision + 1 })
      .where('organization_id', '=', row.organization_id)
      .where('id', '=', row.id)
      .where('revision', '=', row.revision)
      .executeTakeFirstOrThrow();
    row.revision += 1;
  }

  private movements(db: Reader, organizationId: string, disputeId: string): Promise<MovementRow[]> {
    return db
      .selectFrom('payment_dispute_movements')
      .selectAll()
      .where('organization_id', '=', organizationId)
      .where('dispute_id', '=', disputeId)
      .orderBy('created_at')
      .orderBy('id')
      .execute();
  }

  /** SPK-PAY-010: each movement the provider names once, with one balanced journal. */
  private async bookMovements(
    trx: Trx,
    dispute: DisputeRow,
    facts: DisputeFacts,
    booked: readonly MovementRow[],
    inboxEventId: string | null,
  ): Promise<number> {
    const known = new Set(booked.map((m) => m.provider_reference));
    let added = 0;
    for (const m of facts.movements) {
      if (known.has(m.reference) || (m.amountMinor === 0 && m.feeMinor === 0)) continue;
      known.add(m.reference);
      await this.book(
        trx,
        dispute,
        {
          kind: 'provider',
          provider_reference: m.reference,
          amount_minor: m.amountMinor,
          fee_minor: m.feeMinor,
        },
        'dispute_moved',
        m.amountMinor < 0
          ? 'Money of a disputed card payment held by the bank'
          : m.amountMinor > 0
            ? 'Money of a disputed card payment given back'
            : 'Fee of a disputed card payment',
        [
          ...transfer(-m.amountMinor, 'disputed_funds', 'cash_processor', 'disputed payment'),
          ...transfer(m.feeMinor, 'processor_fees', 'cash_processor', 'dispute fee'),
        ],
        inboxEventId,
      );
      added += 1;
    }
    return added;
  }

  /** While a dispute stands lost, what the bank kept is written off; an appeal undoes it. */
  private async bookLoss(
    trx: Trx,
    dispute: DisputeRow,
    status: PaymentDisputeState,
    inboxEventId: string | null,
  ): Promise<void> {
    const money = moneyOf(await this.movements(trx, dispute.organization_id, dispute.id));
    const change = (status === 'lost' ? Math.max(0, money.heldMinor) : 0) - money.lostMinor;
    if (change === 0) return;
    await this.book(
      trx,
      dispute,
      { kind: 'loss', provider_reference: null, amount_minor: change, fee_minor: 0 },
      'dispute_lost',
      change > 0 ? 'A disputed card payment was lost' : 'A lost dispute was opened again',
      transfer(change, 'dispute_losses', 'disputed_funds', 'lost dispute'),
      inboxEventId,
    );
  }

  private async book(
    trx: Trx,
    dispute: DisputeRow,
    movement: Pick<MovementRow, 'kind' | 'provider_reference' | 'amount_minor' | 'fee_minor'>,
    purpose: string,
    description: string,
    lines: PostingLine[],
    inboxEventId: string | null,
  ): Promise<void> {
    const id = newId();
    const organizationId = dispute.organization_id;
    await trx
      .insertInto('payment_dispute_movements')
      .values({
        id,
        organization_id: organizationId,
        dispute_id: dispute.id,
        provider: dispute.provider,
        currency: dispute.currency,
        recorded_at: this.clock.now(),
        ...movement,
      })
      .execute();
    await this.ledger.post(trx, {
      organizationId,
      sourceType: 'payment_dispute_movement',
      sourceId: id,
      purpose,
      description,
      currency: dispute.currency,
      actor: financeSystem(organizationId, 'finance.dispute'),
      correlationId: inboxEventId,
      lines,
    });
  }

  /** §5.11: one owned task per thing finance has to do about a dispute, closed once it is over. */
  private async tellFinance(
    trx: Trx,
    dispute: DisputeRow,
    before: PaymentDisputeState | null,
  ): Promise<void> {
    const organizationId = dispute.organization_id;
    const { status } = dispute;
    if (before !== null) {
      await resolveSettledExceptions(this.exceptions, trx, {
        organizationId,
        categories: ['finance.payment_disputed', 'finance.dispute_lost'],
        affectedType: 'payment_dispute',
        affectedId: dispute.id,
        actorLabel: 'finance.dispute',
        reason: `The dispute is now ${status}.`,
        resolution: { from: before, to: status },
      });
    }
    const by = dispute.reply_by ? ` by ${iso(dispute.reply_by).slice(0, 10)}` : '';
    const task = {
      inquiry: {
        category: 'finance.payment_disputed',
        severity: 'high' as const,
        title: `A customer's bank asks about a card payment; answer${by} at the payment provider`,
      },
      needs_response: {
        category: 'finance.payment_disputed',
        severity: 'critical' as const,
        title: `A customer's bank took back a card payment; answer${by} at the payment provider`,
      },
      appealed: {
        category: 'finance.payment_disputed',
        severity: 'high' as const,
        title: `A decided dispute is being looked at again; check it${by} at the payment provider`,
      },
      lost: {
        category: 'finance.dispute_lost',
        severity: 'high' as const,
        title: 'A disputed card payment was lost; decide whether the customer still owes it',
      },
      under_review: null,
      won: null,
      closed: null,
    }[status];
    if (!task) return;
    await this.exceptions.raise(trx, {
      organizationId,
      ...task,
      affectedType: 'payment_dispute',
      affectedId: dispute.id,
      ownerQueue: 'finance_operator',
      dedupeKey: `payment-dispute:${dispute.id}:${status}:${dispute.revision}`,
      details: {
        paymentAttemptId: dispute.payment_attempt_id,
        providerReference: dispute.provider_reference,
        amountMinor: Number(dispute.amount_minor),
        currency: dispute.currency,
        reason: dispute.reason,
        replyBy: isoOrNull(dispute.reply_by),
      },
    });
  }

  private async conflict(
    trx: Trx,
    organizationId: string,
    paymentAttemptId: string,
    facts: DisputeFacts,
    reason: string,
  ): Promise<void> {
    await this.exceptions.raise(trx, {
      organizationId,
      category: 'finance.dispute_evidence_conflict',
      severity: 'high',
      title: `Conflicting dispute evidence (${reason}); the recorded state was not changed`,
      affectedType: 'payment_attempt',
      affectedId: paymentAttemptId,
      ownerQueue: 'finance_operator',
      dedupeKey: `dispute-conflict:${facts.providerReference}:${facts.status}`,
      details: {
        reason,
        providerReference: facts.providerReference,
        reportedStatus: facts.status,
        amountMinor: facts.amountMinor,
        currency: facts.currency,
      },
    });
  }

  // -------------------------------------------------------------------------------------------
  // Refunds beside a dispute
  // -------------------------------------------------------------------------------------------

  /**
   * SPK-PAY-008: called with the payment's refundable-funds row locked. An undecided dispute
   * refuses every refund, because the bank already holds the money; answers what lost disputes
   * took, which is no longer there to give back.
   */
  async lostOrRefuse(trx: Trx, organizationId: string, paymentAttemptId: string): Promise<number> {
    const standing = await disputeStanding(trx, organizationId, paymentAttemptId);
    if (standing.open) {
      throw errors.resourceConflict(
        "The customer's bank has questioned this payment and holds the money until it decides, so it cannot be refunded now.",
        { code: 'PAYMENT_DISPUTED', disputeId: standing.open },
      );
    }
    return standing.lostMinor;
  }

  // -------------------------------------------------------------------------------------------
  // Reads
  // -------------------------------------------------------------------------------------------

  private async requireReader(principal: Principal): Promise<string> {
    const organizationId = organizationOf(principal);
    await this.authorization.require(principal, FinanceActions.readDisputes, {
      type: 'payment_dispute',
      organizationId,
    });
    return organizationId;
  }

  async list(principal: Principal, query: ListPaymentDisputesQuery): Promise<Page<PaymentDispute>> {
    const organizationId = await this.requireReader(principal);
    const cursor = decodeKeyset(query.cursor);
    let q = this.db
      .selectFrom('payment_disputes')
      .selectAll()
      .select(keysetAt('payment_disputes', 'opened_at').as('cursor_at'))
      .where('organization_id', '=', organizationId)
      .orderBy('opened_at', 'desc')
      .orderBy('id', 'desc')
      .limit(query.limit + 1);
    if (query.paymentAttemptId) q = q.where('payment_attempt_id', '=', query.paymentAttemptId);
    if (query.state !== 'all') {
      q = q.where('status', 'in', [...(query.state === 'open' ? UNDECIDED : DECIDED)]);
    }
    if (cursor) q = q.where(afterKeysetDesc('payment_disputes', cursor, 'opened_at'));
    const page = keysetPage(await q.execute(), query.limit);
    const items: PaymentDispute[] = [];
    for (const row of page.rows) items.push(await this.view(row));
    return { items, nextCursor: page.nextCursor };
  }

  async get(principal: Principal, id: string): Promise<PaymentDispute> {
    const organizationId = await this.requireReader(principal);
    const row = await this.db
      .selectFrom('payment_disputes')
      .selectAll()
      .where('organization_id', '=', organizationId)
      .where('id', '=', id)
      .executeTakeFirst();
    if (!row) throw errors.protectedNotFound('payment dispute');
    return this.view(row);
  }

  private async view(row: DisputeRow): Promise<PaymentDispute> {
    const money = moneyOf(await this.movements(this.db, row.organization_id, row.id));
    return {
      id: row.id,
      paymentAttemptId: row.payment_attempt_id,
      status: row.status,
      amountMinor: Number(row.amount_minor),
      currency: row.currency,
      reason: row.reason,
      replyBy: isoOrNull(row.reply_by),
      openedAt: iso(row.opened_at),
      resolvedAt: isoOrNull(row.resolved_at),
      withheldMinor: Math.max(0, money.heldMinor - money.lostMinor),
      lostMinor: money.lostMinor,
      feeMinor: money.feeMinor,
      providerReference: row.provider_reference,
    };
  }
}

/** Whether a payment's money is under dispute now, and what lost disputes took of it. */
export async function disputeStanding(
  db: Reader,
  organizationId: string,
  paymentAttemptId: string,
): Promise<{ open: string | null; lostMinor: number }> {
  const rows = await db
    .selectFrom('payment_disputes')
    .select(['id', 'status', 'amount_minor'])
    .where('organization_id', '=', organizationId)
    .where('payment_attempt_id', '=', paymentAttemptId)
    .execute();
  return {
    open:
      rows.find((r) => (OPEN_DISPUTE_STATES as readonly string[]).includes(r.status))?.id ?? null,
    lostMinor: rows
      .filter((r) => r.status === 'lost')
      .reduce((sum, r) => sum + Number(r.amount_minor), 0),
  };
}

function sameAnswerDate(row: DisputeRow, facts: DisputeFacts): boolean {
  const reported = facts.replyBy ? new Date(facts.replyBy).getTime() : null;
  return (row.reply_by ? new Date(row.reply_by).getTime() : null) === reported;
}
