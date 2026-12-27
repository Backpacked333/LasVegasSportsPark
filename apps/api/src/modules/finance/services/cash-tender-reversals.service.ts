import { Inject, Injectable } from '@nestjs/common';
import {
  errors,
  newId,
  type CashTender,
  type Principal,
  type RefundCashTenderInput,
  type TenderEvidence,
  type VoidCashTenderInput,
} from '@sportspark/contracts';
import { json, type CashTenderReversalKind } from '@sportspark/db';
import {
  AuditWriter,
  AuthorizationService,
  CLOCK,
  OperationalExceptions,
  Outbox,
  RecoveryMode,
  UnitOfWork,
  snapshotActor,
  type ActionDefinition,
  type Clock,
  type Trx,
} from '../../../kernel';
import { FinanceActions } from '../finance.actions';
import { FinanceEvents } from '../finance.events';
import { RECORD_AUTHORITY_PORT, type RecordAuthorityPort } from '../finance.ports';
import {
  organizationOf,
  refuseDuringRecovery,
  resolveSettledExceptions,
  type CashTenderRow,
} from '../finance.shared';
import { LedgerService } from '../ledger/ledger.service';
import {
  SETTLED_CHECKOUT,
  heldExcessMinor,
  loadTenderFacts,
  refundableTenderMinor,
  tenderView,
  type TenderFacts,
} from './cash-tender-views';
import { MoneyFacts } from './money-facts.service';

const CANCELLATION_FOLLOW_UP = 'enrollment.cancellation_consequence_pending';

/**
 * Taking back a payment recorded at the desk (SPK-PAY-012, SPK-PAY-010, SPK-PAY-008). The tender,
 * its receipt and its journal are never edited; what happened later is a new `cash_tender_reversals`
 * row with its own journal, bounded by the database (the reversals of a tender never exceed it, and
 * concurrent ones are serialized by a lock on the tender):
 *
 * - void: the payment was recorded by mistake. The whole payment goes, the receipt's journal is
 *   reversed and the balance is owed again. The front desk then records what was really taken.
 * - returned check: the bank returned it; the same effect, with its own name in the records. When
 *   the rest of the fee was canceled meanwhile, neither makes anything owed again.
 * - refund: money is handed back the way it came (cash from the drawer, the card terminal, or a
 *   check the complex writes). The balance stays paid, as for a card refund. The extra of an
 *   overpayment that is still held as a credit is handed back whole and that credit ends.
 *
 * Finance roles only (DEC-009 pending: the same roles as card refunds).
 */
@Injectable()
export class CashTenderReversalsService {
  constructor(
    @Inject(CLOCK) private readonly clock: Clock,
    private readonly uow: UnitOfWork,
    private readonly authorization: AuthorizationService,
    private readonly audit: AuditWriter,
    private readonly outbox: Outbox,
    private readonly ledger: LedgerService,
    private readonly exceptions: OperationalExceptions,
    private readonly recovery: RecoveryMode,
    @Inject(RECORD_AUTHORITY_PORT) private readonly recordAuthority: RecordAuthorityPort,
    private readonly facts: MoneyFacts,
  ) {}

  /** POST /cash-tenders/{id}/void */
  async void(
    principal: Principal,
    id: string,
    input: VoidCashTenderInput,
    correlationId: string | null,
  ): Promise<CashTender> {
    const organizationId = organizationOf(principal);
    return this.uow.run(async ({ trx }) => {
      // §4.10: authorized before the record is read, so a caller without the role gets the same
      // answer whether or not the payment exists.
      await this.authorization.require(principal, FinanceActions.voidTender, {
        type: 'cash_tender',
        id,
        organizationId,
      });
      await refuseDuringRecovery(this.recovery, organizationId, trx);
      const { tender, facts } = await this.loadForReversal(trx, organizationId, id);
      await this.requireAtFacility(principal, FinanceActions.voidTender, tender);
      this.assertCheckoutSettled(facts);
      const receipt = facts.receipt;
      if (!receipt || facts.reversals.length > 0) {
        throw errors.resourceConflict(
          'This payment was already taken back or partly handed back.',
          {
            code: 'TENDER_ALREADY_REVERSED',
          },
        );
      }
      if (input.kind === 'returned_check' && tender.tender_kind !== 'check') {
        throw errors.validation('Only a check can be returned by the bank.', {
          tenderKind: tender.tender_kind,
        });
      }
      if (heldExcessMinor(facts) !== receipt.excess_minor) {
        // SPK-PAY-009: the extra became a credit and some of it was spent; the payment cannot
        // vanish from under it.
        throw errors.resourceConflict(
          'The extra of this payment was kept as a credit and part of it was already used, so the payment cannot be taken back.',
          { code: 'OVERPAYMENT_CREDIT_USED' },
        );
      }
      const label = input.kind === 'void' ? 'Payment recorded by mistake' : 'Check returned unpaid';
      const reversalId = newId();
      // Lock order everywhere: obligation, then credit (MoneyFacts.redeemCredit).
      const obligation = tender.obligation_id
        ? await this.facts.loadObligation(trx, organizationId, tender.obligation_id, true)
        : undefined;
      if (obligation?.status === 'written_off') {
        throw errors.resourceConflict(
          'The balance this payment paid was written off, so it cannot be owed again.',
          { code: 'OBLIGATION_CLOSED', status: obligation.status },
        );
      }
      if (receipt.excess_minor > 0) {
        await this.endHeldCredit(trx, principal, facts, label, input.reason, correlationId);
      }
      const journalId = await this.ledger.reverse(trx, {
        organizationId,
        sourceType: 'receipt',
        sourceId: receipt.id,
        purpose: 'payment_received',
        reversalPurpose: input.kind === 'void' ? 'payment_voided' : 'check_returned',
        description: label,
        actor: principal,
        correlationId,
      });
      if (!journalId) throw errors.internal('the payment has no journal to reverse');
      await this.insert(trx, principal, tender, {
        id: reversalId,
        kind: input.kind,
        amountMinor: tender.amount_minor,
        obligationId: receipt.allocated_minor > 0 ? tender.obligation_id : null,
        reopenedMinor: receipt.allocated_minor,
        creditMinor: receipt.excess_minor,
        facilityId: tender.facility_id,
        evidence: {},
        reason: input.reason,
        journalId,
      });
      if (obligation && receipt.allocated_minor > 0) {
        await this.facts.reopenObligation(
          trx,
          obligation,
          receipt.allocated_minor,
          { receiptId: receipt.id, reversalId },
          label,
          principal,
          correlationId,
        );
      }
      await this.record(trx, principal, tender, FinanceActions.voidTender.id, {
        reversalId,
        kind: input.kind,
        amountMinor: tender.amount_minor,
        reason: input.reason,
        correlationId,
        orderId: receipt.order_id,
      });
      return this.view(trx, organizationId, id);
    });
  }

  /** POST /cash-tenders/{id}/refunds */
  async refund(
    principal: Principal,
    id: string,
    input: RefundCashTenderInput,
    correlationId: string | null,
  ): Promise<CashTender> {
    const organizationId = organizationOf(principal);
    return this.uow.run(async ({ trx }) => {
      await this.authorization.require(principal, FinanceActions.refund, {
        type: 'cash_tender',
        id,
        organizationId,
        facilityId: input.facilityId ?? null,
      });
      await refuseDuringRecovery(this.recovery, organizationId, trx);
      // §5.6 / §4.7 invariant 11: the same writer rule as a card refund (RefundsService.request).
      await this.recordAuthority.assertNoLegacyAuthorityInEffect(organizationId, 'refund', trx);
      const { tender, facts } = await this.loadForReversal(trx, organizationId, id);
      await this.requireAtFacility(principal, FinanceActions.refund, tender);
      this.assertCheckoutSettled(facts);
      const facilityId = input.facilityId ?? tender.facility_id;
      if (input.facilityId && input.facilityId !== tender.facility_id) {
        const facility = await trx
          .selectFrom('facilities')
          .select('id')
          .where('organization_id', '=', organizationId)
          .where('id', '=', input.facilityId)
          .executeTakeFirst();
        if (!facility) throw errors.notFound('facility', input.facilityId);
      }
      const reversalId = await this.refundInTrx(trx, principal, tender, facts, {
        amountMinor: input.amountMinor,
        from: input.from,
        facilityId,
        evidence: input.evidence,
        reason: input.reason,
        correlationId,
      });
      if (input.settlesEnrollmentId) {
        await this.settleCancellation(
          trx,
          organizationId,
          facts.receipt?.order_id ?? null,
          input.settlesEnrollmentId,
          { cashTenderId: id, reversalId, amountMinor: input.amountMinor },
          input.reason,
          correlationId,
        );
      }
      return this.view(trx, organizationId, id);
    });
  }

  /**
   * §4.11 step 10 (SPK-AT-006): the money of a registration that could not be fulfilled goes back
   * the way it came. Called by the checkout's compensation, in its transaction, after its own
   * authorization; returns what was handed back.
   */
  async refundOrderInTrx(
    trx: Trx,
    principal: Principal,
    organizationId: string,
    orderId: string,
    reason: string,
    correlationId: string | null,
  ): Promise<number> {
    const paid = await trx
      .selectFrom('receipts')
      .select('cash_tender_id')
      .where('organization_id', '=', organizationId)
      .where('order_id', '=', orderId)
      .where('cash_tender_id', 'is not', null)
      .orderBy('received_at')
      .orderBy('id')
      .execute();
    let returned = 0;
    for (const { cash_tender_id: tenderId } of paid) {
      const { tender, facts } = await this.loadForReversal(trx, organizationId, tenderId as string);
      // The checkout is in recovery and this ends it, so its own status is no obstacle here.
      const settled = { ...facts, checkoutStatus: SETTLED_CHECKOUT };
      const amountMinor = refundableTenderMinor(settled);
      if (amountMinor <= 0) continue;
      await this.refundInTrx(trx, principal, tender, settled, {
        amountMinor,
        from: 'payment',
        facilityId: tender.facility_id,
        evidence: { reference: `Order ${orderId.slice(0, 8)}` },
        reason,
        correlationId,
      });
      returned += amountMinor;
    }
    return returned;
  }

  private async refundInTrx(
    trx: Trx,
    principal: Principal,
    tender: CashTenderRow,
    facts: TenderFacts,
    input: {
      amountMinor: number;
      from: RefundCashTenderInput['from'];
      facilityId: string;
      evidence: TenderEvidence;
      reason: string;
      correlationId: string | null;
    },
  ): Promise<string> {
    const organizationId = tender.organization_id;
    const receipt = facts.receipt;
    if (!receipt) throw errors.internal('the payment has no receipt');
    const refundableMinor = refundableTenderMinor(facts);
    const heldMinor = heldExcessMinor(facts);
    const reversalId = newId();
    const person = tender.payer_person_id;
    let held: { account: 'overpayment_liability' | 'credits_payable' } | null = null;
    if (input.from === 'held_credit') {
      if (heldMinor === 0 || input.amountMinor !== heldMinor) {
        throw errors.resourceConflict(
          heldMinor === 0
            ? 'No extra of this payment is held as a credit.'
            : 'The extra held as a credit is handed back whole.',
          { code: 'REFUND_EXCEEDS_REFUNDABLE', availableMinor: heldMinor },
        );
      }
      const pending = facts.excessCredit?.status === 'pending_approval';
      held = { account: pending ? 'overpayment_liability' : 'credits_payable' };
      await this.revokeCredit(
        trx,
        facts,
        `Handed back: ${input.reason}`,
        input.reason,
        input.correlationId,
      );
    } else if (input.amountMinor > refundableMinor) {
      throw errors.resourceConflict('The refund exceeds what is left of this payment.', {
        code: 'REFUND_EXCEEDS_REFUNDABLE',
        availableMinor: refundableMinor,
        heldCreditMinor: heldMinor,
      });
    }
    const { journalId } = await this.ledger.post(trx, {
      organizationId,
      sourceType: 'cash_tender_reversal',
      sourceId: reversalId,
      purpose: 'tender_refunded',
      description: held ? 'Extra payment handed back' : 'Desk payment handed back',
      currency: tender.currency,
      actor: principal,
      correlationId: input.correlationId,
      lines: [
        {
          account: held?.account ?? 'refunds',
          debitMinor: input.amountMinor,
          personId: person,
          orderId: receipt.order_id,
          obligationId: tender.obligation_id,
        },
        {
          account: 'cash_on_hand',
          creditMinor: input.amountMinor,
          personId: person,
          orderId: receipt.order_id,
          obligationId: tender.obligation_id,
        },
      ],
    });
    await this.insert(trx, principal, tender, {
      id: reversalId,
      kind: 'refund',
      amountMinor: input.amountMinor,
      obligationId: null,
      reopenedMinor: 0,
      creditMinor: held ? input.amountMinor : 0,
      facilityId: input.facilityId,
      evidence: input.evidence,
      reason: input.reason,
      journalId,
    });
    await this.record(trx, principal, tender, FinanceActions.refund.id, {
      reversalId,
      kind: 'refund',
      amountMinor: input.amountMinor,
      reason: input.reason,
      correlationId: input.correlationId,
      orderId: receipt.order_id,
    });
    return reversalId;
  }

  /** A role held for some facilities only covers the payments taken there (§2.1). */
  private async requireAtFacility(
    principal: Principal,
    action: ActionDefinition,
    tender: CashTenderRow,
  ): Promise<void> {
    await this.authorization.require(principal, action, {
      type: 'cash_tender',
      id: tender.id,
      organizationId: tender.organization_id,
      facilityId: tender.facility_id,
    });
  }

  /** The tender under a lock (reversals of one tender are serialized), with what is known of it. */
  private async loadForReversal(
    trx: Trx,
    organizationId: string,
    id: string,
  ): Promise<{ tender: CashTenderRow; facts: TenderFacts }> {
    const tender = await trx
      .selectFrom('cash_tenders')
      .selectAll()
      .where('organization_id', '=', organizationId)
      .where('id', '=', id)
      .forUpdate()
      .executeTakeFirst();
    if (!tender) throw errors.protectedNotFound('cash tender');
    const facts = await loadTenderFacts(trx, organizationId, [tender]);
    return { tender, facts: facts.get(id) as TenderFacts };
  }

  /** §4.11: while a registration is not finished its money goes back through its checkout only. */
  private assertCheckoutSettled(facts: TenderFacts): void {
    if (facts.checkoutStatus === null || facts.checkoutStatus === SETTLED_CHECKOUT) return;
    throw errors.resourceConflict(
      facts.checkoutStatus === 'compensated'
        ? 'This payment was already given back when the registration could not be completed.'
        : 'The registration this payment paid is not finished; finish it or give the money back from the checkout first.',
      { code: 'CHECKOUT_NOT_COMPLETED', status: facts.checkoutStatus },
    );
  }

  /**
   * A void: the credit the extra became ends, and where it was already approved that journal is
   * reversed too, so the receipt's own reversal leaves nothing behind.
   */
  private async endHeldCredit(
    trx: Trx,
    principal: Principal,
    facts: TenderFacts,
    label: string,
    reason: string,
    correlationId: string | null,
  ): Promise<void> {
    const credit = facts.excessCredit;
    if (!credit) return;
    if (credit.status === 'active') {
      await this.ledger.reverse(trx, {
        organizationId: credit.organization_id,
        sourceType: 'credit',
        sourceId: credit.id,
        purpose: 'overpayment_credit_approved',
        reversalPurpose: 'overpayment_credit_withdrawn',
        description: label,
        actor: principal,
        correlationId,
      });
    }
    await this.revokeCredit(trx, facts, label, reason, correlationId);
  }

  private async revokeCredit(
    trx: Trx,
    facts: TenderFacts,
    revokedReason: string,
    reason: string,
    correlationId: string | null,
  ): Promise<void> {
    const credit = facts.excessCredit;
    if (!credit) return;
    const updated = await trx
      .updateTable('credits')
      .set((eb) => ({
        status: 'revoked',
        revoked_at: this.clock.now(),
        revoked_reason: revokedReason,
        revision: eb('revision', '+', 1),
      }))
      .where('organization_id', '=', credit.organization_id)
      .where('id', '=', credit.id)
      .where('status', '=', credit.status)
      .where('remaining_minor', '=', credit.remaining_minor)
      .executeTakeFirst();
    if (Number(updated.numUpdatedRows) === 0) {
      throw errors.resourceConflict('The credit changed; nothing was taken back.', {
        code: 'OVERPAYMENT_CREDIT_USED',
      });
    }
    await resolveSettledExceptions(this.exceptions, trx, {
      organizationId: credit.organization_id,
      categories: ['finance.overpayment_review'],
      affectedType: 'credit',
      affectedId: credit.id,
      actorLabel: 'finance.cash_tenders',
      reason,
      resolution: { outcome: 'payment_taken_back', creditId: credit.id },
      correlationId,
    });
  }

  private async insert(
    trx: Trx,
    principal: Principal,
    tender: CashTenderRow,
    input: {
      id: string;
      kind: CashTenderReversalKind;
      amountMinor: number;
      obligationId: string | null;
      reopenedMinor: number;
      creditMinor: number;
      facilityId: string;
      evidence: Record<string, unknown>;
      reason: string;
      journalId: string;
    },
  ): Promise<void> {
    if (!principal.personId) {
      throw errors.accessDenied('A payment is taken back by a named staff member.');
    }
    await trx
      .insertInto('cash_tender_reversals')
      .values({
        id: input.id,
        organization_id: tender.organization_id,
        cash_tender_id: tender.id,
        kind: input.kind,
        amount_minor: input.amountMinor,
        obligation_id: input.obligationId,
        reopened_minor: input.reopenedMinor,
        credit_minor: input.creditMinor,
        currency: tender.currency,
        facility_id: input.facilityId,
        drawer_effect: drawerEffect(input.kind, tender),
        evidence: json(input.evidence),
        reason: input.reason,
        reversed_by: json(snapshotActor(principal)),
        reversed_by_person_id: principal.personId,
        reversed_at: this.clock.now(),
        journal_id: input.journalId,
      })
      .execute();
  }

  private async record(
    trx: Trx,
    principal: Principal,
    tender: CashTenderRow,
    action: string,
    input: {
      reversalId: string;
      kind: CashTenderReversalKind;
      amountMinor: number;
      reason: string;
      correlationId: string | null;
      orderId: string | null;
    },
  ): Promise<void> {
    await this.audit.record(trx, {
      organizationId: tender.organization_id,
      actor: principal,
      action,
      targetType: 'cash_tender',
      targetId: tender.id,
      reason: input.reason,
      correlationId: input.correlationId,
      details: {
        reversalId: input.reversalId,
        kind: input.kind,
        amountMinor: input.amountMinor,
        obligationId: tender.obligation_id,
        orderId: input.orderId,
      },
    });
    await this.outbox.enqueue(trx, FinanceEvents.cashTenderReversed, {
      organizationId: tender.organization_id,
      aggregateType: 'cash_tender',
      aggregateId: tender.id,
      correlationId: input.correlationId,
      payload: {
        organizationId: tender.organization_id,
        cashTenderId: tender.id,
        reversalId: input.reversalId,
        kind: input.kind,
        tenderKind: tender.tender_kind,
        amountMinor: input.amountMinor,
        currency: tender.currency,
        payerPersonId: tender.payer_person_id,
        obligationId: tender.obligation_id,
        orderId: input.orderId,
      },
    });
  }

  /** The follow-up of an accepted cancellation ends with the money it was about (§4.7 invariant 12). */
  private async settleCancellation(
    trx: Trx,
    organizationId: string,
    orderId: string | null,
    enrollmentId: string,
    resolution: Record<string, unknown>,
    reason: string,
    correlationId: string | null,
  ): Promise<void> {
    const line = orderId
      ? await trx
          .selectFrom('order_lines')
          .select('id')
          .where('organization_id', '=', organizationId)
          .where('order_id', '=', orderId)
          .where('enrollment_id', '=', enrollmentId)
          .executeTakeFirst()
      : undefined;
    if (!line) {
      throw errors.validation('That registration was not paid by this payment.', {
        field: 'settlesEnrollmentId',
      });
    }
    await resolveSettledExceptions(this.exceptions, trx, {
      organizationId,
      categories: [CANCELLATION_FOLLOW_UP],
      affectedType: 'enrollment',
      affectedId: enrollmentId,
      actorLabel: 'finance.cash_tenders',
      reason,
      resolution: { outcome: 'money_handed_back', ...resolution },
      correlationId,
    });
  }

  private async view(trx: Trx, organizationId: string, id: string): Promise<CashTender> {
    const row = await trx
      .selectFrom('cash_tenders')
      .selectAll()
      .where('organization_id', '=', organizationId)
      .where('id', '=', id)
      .executeTakeFirstOrThrow();
    const facts = await loadTenderFacts(trx, organizationId, [row]);
    return tenderView(row, facts.get(id) as TenderFacts);
  }
}

/** How a desk count sees the reversal; the database checks the same rule (0688). */
export function drawerEffect(
  kind: CashTenderReversalKind,
  tender: Pick<CashTenderRow, 'tender_kind' | 'status'>,
): 'with_tender' | 'own_day' | 'none' {
  if (kind === 'refund') return tender.tender_kind === 'check' ? 'none' : 'own_day';
  if (tender.status === 'recorded') return 'with_tender';
  return kind === 'void' ? 'own_day' : 'none';
}
