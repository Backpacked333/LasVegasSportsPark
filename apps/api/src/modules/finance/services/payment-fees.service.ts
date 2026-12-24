import { Inject, Injectable } from '@nestjs/common';
import { newId } from '@sportspark/contracts';
import type { Db, EvidenceSource } from '@sportspark/db';
import { AuditWriter, CLOCK, DATABASE, type Clock, type Trx } from '../../../kernel';
import { financeSystem, type PaymentAttemptRow } from '../finance.shared';
import { LedgerService } from '../ledger/ledger.service';

/**
 * Processor fees named after the capture (SPK-PAY-010/011). A processor can report a payment
 * before it has worked out its fee; the receipt and its journal are written then and never change,
 * so a fee that comes later is a fact of its own with a journal of its own, at most one per
 * payment (0618).
 */
@Injectable()
export class PaymentFeesService {
  constructor(
    @Inject(DATABASE) private readonly db: Db,
    @Inject(CLOCK) private readonly clock: Clock,
    private readonly ledger: LedgerService,
    private readonly audit: AuditWriter,
  ) {}

  /** Captured payments of `provider` since `since` whose fee nobody has named, oldest first. */
  missing(provider: string, since: Date, limit: number): Promise<PaymentAttemptRow[]> {
    return (
      this.db
        .selectFrom('payment_attempts')
        .innerJoin('payment_refundables', (join) =>
          join
            .onRef('payment_refundables.payment_attempt_id', '=', 'payment_attempts.id')
            .onRef('payment_refundables.organization_id', '=', 'payment_attempts.organization_id'),
        )
        .leftJoin('receipts', (join) =>
          join
            .onRef('receipts.payment_attempt_id', '=', 'payment_attempts.id')
            .onRef('receipts.organization_id', '=', 'payment_attempts.organization_id'),
        )
        .selectAll('payment_attempts')
        .where('payment_attempts.provider', '=', provider)
        .where('payment_attempts.processor_fee_minor', 'is', null)
        .where('payment_attempts.resolved_at', '>=', since)
        // A capture recorded after its attempt had failed kept its fee on the receipt before 0618.
        .where((eb) =>
          eb.or([
            eb('receipts.processor_fee_minor', 'is', null),
            eb('receipts.processor_fee_minor', '=', 0),
          ]),
        )
        .orderBy('payment_attempts.resolved_at')
        .orderBy('payment_attempts.id')
        .limit(limit)
        .execute()
    );
  }

  /**
   * Records the fee of a captured payment once: on the attempt, as its own row and, unless it is
   * nothing, as its own journal. The caller holds the attempt's row lock. Answers whether anything
   * was recorded; a fee already known, or not named yet, changes nothing.
   */
  async recordLate(
    trx: Trx,
    attempt: PaymentAttemptRow,
    feeMinor: number | null | undefined,
    source: EvidenceSource,
    correlationId: string | null,
  ): Promise<boolean> {
    if (feeMinor === null || feeMinor === undefined || attempt.processor_fee_minor !== null) {
      return false;
    }
    const organizationId = attempt.organization_id;
    const captured = await trx
      .selectFrom('payment_refundables')
      .select('payment_attempt_id')
      .where('organization_id', '=', organizationId)
      .where('payment_attempt_id', '=', attempt.id)
      .executeTakeFirst();
    if (!captured) return false;
    const booked = await trx
      .selectFrom('receipts')
      .select('processor_fee_minor')
      .where('organization_id', '=', organizationId)
      .where('payment_attempt_id', '=', attempt.id)
      .executeTakeFirst();
    if (Number(booked?.processor_fee_minor ?? 0) > 0) return false;
    const updated = await trx
      .updateTable('payment_attempts')
      .set((eb) => ({ processor_fee_minor: feeMinor, revision: eb('revision', '+', 1) }))
      .where('organization_id', '=', organizationId)
      .where('id', '=', attempt.id)
      .where('processor_fee_minor', 'is', null)
      .executeTakeFirst();
    if (Number(updated.numUpdatedRows) !== 1) return false;
    const id = newId();
    const actor = financeSystem(organizationId, `finance.fee.${source}`);
    await trx
      .insertInto('payment_processor_fees')
      .values({
        id,
        organization_id: organizationId,
        payment_attempt_id: attempt.id,
        amount_minor: feeMinor,
        currency: attempt.currency,
        evidence_source: source === 'webhook' ? 'webhook' : 'reconciliation',
        recorded_at: this.clock.now(),
      })
      .execute();
    if (feeMinor > 0) {
      await this.ledger.post(trx, {
        organizationId,
        sourceType: 'payment_processor_fee',
        sourceId: id,
        purpose: 'processor_fee_recorded',
        description: 'Processor fee reported after the payment',
        currency: attempt.currency,
        actor,
        correlationId,
        lines: [
          { account: 'processor_fees', debitMinor: feeMinor, memo: 'card processing fees' },
          { account: 'cash_processor', creditMinor: feeMinor, memo: 'card processing fees' },
        ],
      });
    }
    await this.audit.record(trx, {
      organizationId,
      actor,
      action: 'finance.processor_fee_recorded',
      targetType: 'payment_attempt',
      targetId: attempt.id,
      beforeRevision: attempt.revision,
      afterRevision: attempt.revision + 1,
      correlationId,
      details: { feeMinor, currency: attempt.currency, source },
    });
    return true;
  }
}
