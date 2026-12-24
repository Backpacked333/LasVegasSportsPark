/**
 * Handoff M 4a / 4b: the payment history as a family reads it (SPK-PAY-005, SPK-PAY-007,
 * SPK-PAY-008). Pure: the screen reads, this decides the words.
 *
 * - A payment is named by what it paid for: a registration order's lines (`GET /v1/orders/{id}`:
 *   the first place's description, "+ 1 more" for the other places, add-ons and uniforms not
 *   counted, and the participant), or a fee
 *   (`GET /v1/obligations/{id}`: its description and debtor).
 * - A refund is its own row, green with a "+" (`GET /v1/payments/{id}` `refunds`, succeeded only:
 *   one being processed is never shown as money back).
 * - Only payments that went through are history; one being processed or unknown is shown on the
 *   older Payments views with "Do not pay again" (SPK-PAY-007), never as paid here.
 * - Cash, a check or a card taken at the front desk is history like any other payment
 *   (SPK-PAY-005, SPK-PAY-012; `GET /v1/me/receipts`): "At the front desk", with what was handed
 *   back as its own row. A payment the desk took back (a wrong entry, a returned check) stays and
 *   says that it no longer counts, because its receipt was sent and the fee is open again.
 */
import type { Schema } from '@sportspark/api-client';
import { feeName, formatMoney } from '../../features/money/format';

type PaymentAttempt = Schema<'PaymentAttempt'>;
type PaymentDetail = Schema<'PaymentDetail'>;
type Receipt = Schema<'Receipt'>;
type Order = Schema<'Order'>;
type Obligation = Schema<'Obligation'>;

export interface HistoryRow {
  key: string;
  kind: 'payment' | 'refund';
  /** The payment whose receipt the row opens; null for one taken at the front desk. */
  paymentId: string | null;
  /** SPK-PAY-012: taken or handed back at the front desk; the row opens what it was for. */
  desk: { orderId: string | null; obligationId: string | null } | null;
  title: string;
  personId: string | null;
  at: string;
  amountMinor: number;
  currency: string;
  /** A desk payment that was taken back: "No longer counts", said after the day. */
  note?: string;
}

/**
 * An order named by its places (weeks, classes): an add-on (hot lunch) or a uniform rides on a
 * place and is not "one more" of them (tour issue 3-9: two weeks with two hot lunches read
 * "week 1 + 3 more"). The order must have lines.
 */
export function orderWords(order: Order): { title: string; personId: string | null } {
  const places = order.lines.filter((l) => l.lineKind !== 'addon' && l.lineKind !== 'uniform');
  const counted = places.length > 0 ? places : order.lines;
  const first = counted[0] as Order['lines'][number];
  const more = counted.length - 1;
  return {
    title: more > 0 ? `${first.description} + ${more} more` : first.description,
    personId: first.participantPersonId,
  };
}

/** What a payment paid for, and for whom. */
export function paidFor(
  payment: Pick<PaymentAttempt, 'id'>,
  order: Order | undefined,
  obligation: Obligation | undefined,
): { title: string; personId: string | null } {
  if (order && order.lines.length > 0) return orderWords(order);
  if (obligation) {
    return { title: feeName(obligation.description), personId: obligation.debtor.personId ?? null };
  }
  return { title: 'Payment', personId: null };
}

/** What was paid at the front desk; every other receipt has its payment in `GET /v1/me/payments`. */
export function deskReceipts(receipts: readonly Receipt[]): Receipt[] {
  return receipts.filter((r) => r.sourceKind === 'cash_tender');
}

export function historyRows(
  payments: readonly PaymentAttempt[],
  details: Readonly<Record<string, PaymentDetail | undefined>>,
  orders: Readonly<Record<string, Order | undefined>>,
  obligations: Readonly<Record<string, Obligation | undefined>>,
  receipts: readonly Receipt[] = [],
): HistoryRow[] {
  const rows: HistoryRow[] = [];
  for (const receipt of deskReceipts(receipts)) {
    const reversed = receipt.reversedMinor ?? 0;
    const orderId = receipt.orderId ?? null;
    const obligationId = receipt.obligationId ?? null;
    const what = paidFor(
      receipt,
      orderId ? orders[orderId] : undefined,
      obligationId ? obligations[obligationId] : undefined,
    );
    const row = {
      paymentId: null,
      desk: { orderId, obligationId },
      personId: what.personId,
      currency: receipt.currency,
    };
    rows.push({
      ...row,
      key: receipt.id,
      kind: 'payment',
      title: what.title,
      at: receipt.receivedAt,
      amountMinor: receipt.amountMinor,
      ...(reversed > 0
        ? {
            note:
              reversed >= receipt.amountMinor
                ? 'No longer counts'
                : `${formatMoney(reversed, receipt.currency)} of it no longer counts`,
          }
        : {}),
    });
    if (receipt.returnedMinor) {
      rows.push({
        ...row,
        key: `${receipt.id}:returned`,
        kind: 'refund',
        title: `Refund · ${what.title}`,
        at: receipt.returnedAt ?? receipt.receivedAt,
        amountMinor: receipt.returnedMinor,
      });
    }
  }
  for (const payment of payments) {
    if (payment.status !== 'succeeded') continue;
    const what = paidFor(
      payment,
      payment.orderId ? orders[payment.orderId] : undefined,
      payment.obligationId ? obligations[payment.obligationId] : undefined,
    );
    rows.push({
      key: payment.id,
      kind: 'payment',
      paymentId: payment.id,
      desk: null,
      title: what.title,
      personId: what.personId,
      at: payment.resolvedAt ?? payment.createdAt,
      amountMinor: payment.amountMinor,
      currency: payment.currency,
    });
    for (const refund of details[payment.id]?.refunds ?? []) {
      if (refund.status !== 'succeeded') continue;
      rows.push({
        key: refund.id,
        kind: 'refund',
        paymentId: payment.id,
        desk: null,
        title: `Refund · ${what.title}`,
        personId: what.personId,
        at: refund.requestedAt,
        amountMinor: refund.amountMinor,
        currency: refund.currency,
      });
    }
  }
  return rows.sort((a, b) => b.at.localeCompare(a.at));
}

/** "$40.00", "+$12.00" for money back. */
export function rowAmount(row: Pick<HistoryRow, 'kind' | 'amountMinor' | 'currency'>): string {
  const text = new Intl.NumberFormat('en-US', { style: 'currency', currency: row.currency }).format(
    row.amountMinor / 100,
  );
  return row.kind === 'refund' ? `+${text}` : text;
}

/** The refund rule of a place in words, from its cancellation preview (SPK-REG-010). */
export function refundWords(
  consequence: Schema<'FinancialConsequence'> | undefined,
  money: (minor: number, currency: string) => string,
): string {
  if (!consequence) return 'Checking what you would get back…';
  const amount =
    consequence.amountMinor !== null && consequence.currency
      ? money(consequence.amountMinor, consequence.currency)
      : null;
  switch (consequence.kind) {
    case 'refund':
      return amount ? `${amount} back to your card` : 'A refund to your card';
    case 'credit':
      return amount ? `${amount} as camp credit` : 'Camp credit';
    case 'charge':
      return amount ? `A ${amount} cancellation charge` : 'A cancellation charge';
    case 'review_required':
      return 'The desk decides what comes back';
    default:
      return 'No money back';
  }
}
