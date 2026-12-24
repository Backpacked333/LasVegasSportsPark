import type { RecoveryBlocker } from '@sportspark/contracts';
import type { Db } from '@sportspark/db';
import type { Trx } from '../../../kernel';
import { UNSELECTED_PROVIDER } from '../providers/unselected.providers';

/**
 * Finance's answer to the kernel recovery gate (§5.8 "reconcile external facts", SPK-AT-028,
 * SPK-PAY-007, SPK-PAY-010). After a restore the database may not know what the provider did
 * since the backup, so normal operation resumes only when:
 *
 * 1. no payment attempt is still `created`, `action_required`, `processing` or `unknown`: each is
 *    resolved from provider evidence (the worker's reconciliation by idempotency key, a webhook, or
 *    `POST /v1/payments/{id}/reconcile`);
 * 2. no refund attempt is still `requested`, `processing` or `unknown` (likewise);
 * 3. a processor settlement reconciliation performed since recovery began is balanced for every
 *    processor that has payments here and for the one in use (`processorInUse`): its reported totals
 *    equal the local receipts, so no charge or refund made after the backup is missing locally
 *    (§5.5 "Finance accepts the balances"). With no processor at all, one for "none" with total 0.
 *
 * A provider feed that recreates the missing per-payment facts is pending (DEC-019); until it
 * exists a discrepancy keeps recovery open for Finance to resolve.
 */
export async function financeRecoveryBlockers(
  db: Db | Trx,
  organizationId: string,
  since: Date,
  processorInUse: string = UNSELECTED_PROVIDER,
): Promise<RecoveryBlocker[]> {
  const blockers: RecoveryBlocker[] = [];
  const payments = await db
    .selectFrom('payment_attempts')
    .select((eb) => eb.fn.countAll<string>().as('n'))
    .where('organization_id', '=', organizationId)
    .where('status', 'in', ['created', 'action_required', 'processing', 'unknown'])
    .executeTakeFirstOrThrow();
  if (Number(payments.n) > 0) {
    blockers.push({
      check: 'finance.provider_facts',
      code: 'payment_outcomes_unresolved',
      message: 'Payment attempts whose provider outcome is not recorded yet must be reconciled.',
      count: Number(payments.n),
    });
  }
  const refunds = await db
    .selectFrom('refund_attempts')
    .select((eb) => eb.fn.countAll<string>().as('n'))
    .where('organization_id', '=', organizationId)
    .where('status', 'in', ['requested', 'processing', 'unknown'])
    .executeTakeFirstOrThrow();
  if (Number(refunds.n) > 0) {
    blockers.push({
      check: 'finance.provider_facts',
      code: 'refund_outcomes_unresolved',
      message: 'Refunds whose provider outcome is not recorded yet must be reconciled.',
      count: Number(refunds.n),
    });
  }
  const paidThrough = await db
    .selectFrom('payment_attempts')
    .select('provider')
    .distinct()
    .where('organization_id', '=', organizationId)
    .execute();
  const processors = [...new Set([processorInUse, ...paidThrough.map((p) => p.provider)])]
    .filter((name) => name !== UNSELECTED_PROVIDER)
    .sort();
  const settlements = await db
    .selectFrom('settlement_reconciliations')
    .select(['provider', 'status'])
    .where('organization_id', '=', organizationId)
    .where('kind', '=', 'processor_settlement')
    .where('performed_at', '>=', since)
    .orderBy('performed_at', 'desc')
    .orderBy('created_at', 'desc')
    .execute();
  for (const processor of processors.length > 0 ? processors : [undefined]) {
    const latest = settlements.find((s) => !processor || s.provider === processor);
    if (latest?.status === 'balanced') continue;
    const named = processor ? ` of ${processor}` : '';
    blockers.push({
      check: 'finance.provider_facts',
      code: latest ? 'processor_settlement_discrepancy' : 'processor_settlement_missing',
      message: latest
        ? `The latest processor settlement reconciliation${named} since the restore shows a discrepancy.`
        : `Record a processor settlement reconciliation${named} since the restore (POST /v1/settlement-reconciliations).`,
      ...(processor ? { processor } : {}),
    });
  }
  return blockers;
}
