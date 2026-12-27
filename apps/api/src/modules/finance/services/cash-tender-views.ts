import type { CashTender, CashTenderReversal } from '@sportspark/contracts';
import type { CashTenderReversalsTable } from '@sportspark/db';
import type { Selectable } from 'kysely';
import {
  iso,
  toCashTender,
  type CashTenderRow,
  type CreditRow,
  type Reader,
  type ReceiptRow,
} from '../finance.shared';

export type TenderReversalRow = Selectable<CashTenderReversalsTable>;

/** A checkout whose place was given (or that never had one to give): only then money is taken back. */
export const SETTLED_CHECKOUT = 'completed';

/** What is known of one desk payment: its receipt, the credit its extra became, what came back. */
export interface TenderFacts {
  receipt: ReceiptRow | null;
  /** The credit holding the excess of the payment (SPK-PAY-005), whatever became of it. */
  excessCredit: CreditRow | null;
  reversals: TenderReversalRow[];
  checkoutStatus: string | null;
}

const reference = (evidence: Record<string, unknown>): string | null =>
  typeof evidence.reference === 'string' ? evidence.reference : null;

export function toTenderReversal(row: TenderReversalRow): CashTenderReversal {
  return {
    id: row.id,
    kind: row.kind,
    amountMinor: row.amount_minor,
    reopenedMinor: row.reopened_minor,
    creditMinor: row.credit_minor,
    currency: row.currency,
    facilityId: row.facility_id,
    reference: reference(row.evidence),
    reason: row.reason,
    reversedByPersonId: row.reversed_by_person_id,
    reversedAt: iso(row.reversed_at),
  };
}

/** The part of the payment that can still be handed back; never the extra held as a credit. */
export function refundableTenderMinor(facts: TenderFacts): number {
  if (!facts.receipt) return 0;
  if (facts.checkoutStatus !== null && facts.checkoutStatus !== SETTLED_CHECKOUT) return 0;
  const returned = facts.reversals
    .filter((r) => r.kind === 'refund' && r.credit_minor === 0)
    .reduce((acc, r) => acc + r.amount_minor, 0);
  if (facts.reversals.some((r) => r.kind !== 'refund')) return 0;
  return Math.max(0, facts.receipt.allocated_minor - returned);
}

/** The extra of the payment still held as a credit and not used yet (SPK-PAY-005). */
export function heldExcessMinor(facts: TenderFacts): number {
  const credit = facts.excessCredit;
  if (!credit || !['pending_approval', 'active'].includes(credit.status)) return 0;
  return credit.remaining_minor;
}

/** The payment as a whole can be taken back: nothing came back yet and no extra was spent. */
export function voidable(facts: TenderFacts): boolean {
  if (!facts.receipt || facts.reversals.length > 0) return false;
  if (facts.checkoutStatus !== null && facts.checkoutStatus !== SETTLED_CHECKOUT) return false;
  return heldExcessMinor(facts) === facts.receipt.excess_minor;
}

export async function loadTenderFacts(
  db: Reader,
  organizationId: string,
  tenders: readonly Pick<CashTenderRow, 'id' | 'checkout_id'>[],
): Promise<Map<string, TenderFacts>> {
  const facts = new Map<string, TenderFacts>();
  if (tenders.length === 0) return facts;
  const ids = tenders.map((t) => t.id);
  const receipts = await db
    .selectFrom('receipts')
    .selectAll()
    .where('organization_id', '=', organizationId)
    .where('cash_tender_id', 'in', ids)
    .execute();
  const receiptIds = receipts.map((r) => r.id);
  const credits =
    receiptIds.length === 0
      ? []
      : await db
          .selectFrom('credits')
          .selectAll()
          .where('organization_id', '=', organizationId)
          .where('source_kind', '=', 'overpayment')
          .where('source_id', 'in', receiptIds)
          .execute();
  const reversals = await db
    .selectFrom('cash_tender_reversals')
    .selectAll()
    .where('organization_id', '=', organizationId)
    .where('cash_tender_id', 'in', ids)
    .orderBy('reversed_at')
    .orderBy('id')
    .execute();
  const checkoutIds = tenders.map((t) => t.checkout_id).filter((id): id is string => id !== null);
  const checkouts =
    checkoutIds.length === 0
      ? []
      : await db
          .selectFrom('checkouts')
          .select(['id', 'status'])
          .where('organization_id', '=', organizationId)
          .where('id', 'in', checkoutIds)
          .execute();
  const statuses = new Map<string, string>(checkouts.map((c) => [c.id, c.status]));
  for (const tender of tenders) {
    const receipt = receipts.find((r) => r.cash_tender_id === tender.id) ?? null;
    facts.set(tender.id, {
      receipt,
      excessCredit: credits.find((c) => c.source_id === receipt?.id) ?? null,
      reversals: reversals.filter((r) => r.cash_tender_id === tender.id),
      checkoutStatus: tender.checkout_id ? (statuses.get(tender.checkout_id) ?? null) : null,
    });
  }
  return facts;
}

export function tenderView(row: CashTenderRow, facts: TenderFacts): CashTender {
  return {
    ...toCashTender(row, facts.receipt, facts.excessCredit?.id ?? null),
    reversals: facts.reversals.map(toTenderReversal),
    refundableMinor: refundableTenderMinor(facts),
    heldCreditMinor: heldExcessMinor(facts),
    canVoid: voidable(facts),
  };
}

export async function tenderViews(
  db: Reader,
  organizationId: string,
  rows: readonly CashTenderRow[],
): Promise<CashTender[]> {
  const facts = await loadTenderFacts(db, organizationId, rows);
  return rows.map((row) => tenderView(row, facts.get(row.id) as TenderFacts));
}

export interface TakenBack {
  reversedMinor: number;
  returnedMinor: number;
  /** The last time money was handed back at the desk. */
  returnedAt: string | null;
}
export const NOTHING_TAKEN_BACK: Readonly<TakenBack> = {
  reversedMinor: 0,
  returnedMinor: 0,
  returnedAt: null,
};

/**
 * What voids and returned checks took back, and what was handed back, per receipt (SPK-PAY-012):
 * a receipt itself is append-only, so every sum of received money subtracts these.
 */
export async function takenBackByReceipt(
  db: Reader,
  organizationId: string,
  receiptIds: readonly string[],
): Promise<Map<string, TakenBack>> {
  const taken = new Map<string, TakenBack>();
  if (receiptIds.length === 0) return taken;
  const rows = await db
    .selectFrom('receipts')
    .innerJoin('cash_tender_reversals as r', (join) =>
      join
        .onRef('r.organization_id', '=', 'receipts.organization_id')
        .onRef('r.cash_tender_id', '=', 'receipts.cash_tender_id'),
    )
    .select([
      'receipts.id as receipt_id',
      'r.kind as kind',
      'r.amount_minor as amount_minor',
      'r.reversed_at as reversed_at',
    ])
    .where('receipts.organization_id', '=', organizationId)
    .where('receipts.id', 'in', [...receiptIds])
    .execute();
  for (const row of rows) {
    const entry = taken.get(row.receipt_id) ?? { ...NOTHING_TAKEN_BACK };
    if (row.kind === 'refund') {
      entry.returnedMinor += Number(row.amount_minor);
      const at = iso(row.reversed_at);
      if (entry.returnedAt === null || at > entry.returnedAt) entry.returnedAt = at;
    } else entry.reversedMinor += Number(row.amount_minor);
    taken.set(row.receipt_id, entry);
  }
  return taken;
}
