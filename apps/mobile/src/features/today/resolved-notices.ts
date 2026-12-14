/**
 * Action notices whose matter is settled, so Home's To do stops asking (family walkthrough issue
 * 29: "A place is available · Accept" stayed after the place was taken, and "A payment did not go
 * through · Pay" after another card paid). A notice is a message and stays in the inbox; only its
 * row on Home goes, and only once a read the API answered says the matter is settled:
 *
 * - a waitlist offer (`waitlist_offer`, subject the offer): no longer `offered` among the
 *   account's waitlist places (`GET /v1/me/waitlist-entries?status=offered`);
 * - a payment that did not go through (`payment_attention`, subject the payment): what it was for
 *   is paid since (`GET /v1/payments/{id}`, then its fee `GET /v1/obligations/{id}` no longer
 *   open, or its order `GET /v1/orders/{id}` paid).
 *
 * While a read is loading or failed, the notice stays (never hidden on a guess).
 */
import type { Schema } from '@sportspark/api-client';
import { useMemo } from 'react';
import { useApiQuery } from '../../api/useApiQuery';
import { useMyOffers } from '../registration/in-progress';
import { useApiRecords } from '../registration/queries';

type InboxItem = Schema<'InboxItem'>;

/** Pure: the notices settled by what the reads answered (attempt ids). */
export function settledNotices(
  items: readonly InboxItem[],
  reads: {
    /** Offer ids still open, or undefined while the list is not known. */
    openOffers: ReadonlySet<string> | undefined;
    /** Per payment id: whether what it paid for is paid now (undefined while not known). */
    paidFor: (paymentId: string) => boolean | undefined;
  },
): Set<string> {
  const out = new Set<string>();
  for (const item of items) {
    const subject = item.subject;
    if (!subject) continue;
    if (item.kind === 'waitlist_offer' && subject.type === 'waitlist_offer') {
      if (reads.openOffers && !reads.openOffers.has(subject.id)) out.add(item.attemptId);
    } else if (item.kind === 'payment_attention' && subject.type === 'payment_attempt') {
      if (reads.paidFor(subject.id) === true) out.add(item.attemptId);
    }
  }
  return out;
}

export function useSettledNotices(items: readonly InboxItem[]): Set<string> {
  const offers = useMyOffers(items.some((i) => i.kind === 'waitlist_offer'));
  const paymentIds = items.flatMap((i) =>
    i.kind === 'payment_attention' && i.subject?.type === 'payment_attempt' ? [i.subject.id] : [],
  );
  const payments = useApiRecords('/payments/{id}', paymentIds, paymentIds.length > 0);
  const obligationIds = Object.values(payments).flatMap((p) =>
    p.data?.obligationId ? [p.data.obligationId] : [],
  );
  const orderIds = Object.values(payments).flatMap((p) =>
    p.data?.orderId && !p.data.obligationId ? [p.data.orderId] : [],
  );
  const obligations = useApiRecords('/obligations/{id}', obligationIds, obligationIds.length > 0);
  const orders = useApiRecords('/orders/{id}', orderIds, orderIds.length > 0);
  const openOffers = useMemo(
    () =>
      offers.data
        ? new Set(
            offers.data.items.flatMap((e) =>
              e.offers.filter((o) => o.status === 'offered').map((o) => o.id),
            ),
          )
        : undefined,
    [offers.data],
  );
  return settledNotices(items, {
    openOffers,
    paidFor: (paymentId) => {
      const payment = payments[paymentId]?.data;
      if (!payment) return undefined;
      if (payment.obligationId) {
        const fee = obligations[payment.obligationId]?.data;
        return fee ? fee.status !== 'open' : undefined;
      }
      if (payment.orderId) {
        const order = orders[payment.orderId]?.data;
        return order ? order.paymentStatus === 'paid' : undefined;
      }
      return undefined;
    },
  });
}

type Booking = Schema<'Booking'>;

/**
 * Cancellation notices about a hold the family let go of (family walkthrough issue 33: releasing
 * a held party slot from the cart put "✕ Canceled: Birthday party" at the top of Home as an
 * urgent change). The notice is about one of the account's own bookings (its occurrence's
 * event) that ended unconfirmed: expired, or canceled with its cart released. A booking the
 * facility canceled after it was confirmed stays urgent. Pure.
 */
export function releasedHoldNotices(
  items: readonly InboxItem[],
  bookings: readonly Booking[] | undefined,
  basketStatus: (basketId: string) => string | undefined,
): Set<string> {
  const out = new Set<string>();
  if (!bookings) return out;
  for (const item of items) {
    if (item.kind !== 'cancellation' || item.subject?.type !== 'event') continue;
    const eventId = item.subject.id;
    const booking = bookings.find((b) => b.occurrences.some((o) => o.eventId === eventId));
    if (!booking) continue;
    const released =
      booking.status === 'expired' ||
      (booking.status === 'canceled' &&
        booking.basketId !== null &&
        ['released', 'expired', 'abandoned'].includes(basketStatus(booking.basketId) ?? ''));
    if (released) out.add(item.attemptId);
  }
  return out;
}

export function useReleasedHoldNotices(items: readonly InboxItem[]): Set<string> {
  const asked = items.some((i) => i.kind === 'cancellation' && i.subject?.type === 'event');
  const bookings = useApiQuery({
    path: '/me/bookings',
    request: { query: { limit: 50 } },
    enabled: asked,
  });
  const basketIds = (bookings.data?.items ?? []).flatMap((b) =>
    b.status === 'canceled' && b.basketId ? [b.basketId] : [],
  );
  const baskets = useApiRecords('/baskets/{id}', basketIds, asked && basketIds.length > 0);
  return releasedHoldNotices(items, bookings.data?.items, (id) => baskets[id]?.data?.status);
}
