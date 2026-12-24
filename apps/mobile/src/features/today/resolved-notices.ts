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
 *   open, or its order `GET /v1/orders/{id}` paid);
 * - an amount due (`payment_attention`, subject the fee): the fee is no longer open; while it is,
 *   its row says what is left to pay now (`useFeeNoticesNow`);
 * - a share of a team fee (subject the share): no longer asked for
 *   (`GET /v1/contribution-requests/{id}`);
 * - a place to pay at the front desk (subject the reservation, SPK-REG-006): paid, given up or
 *   released (`GET /v1/baskets/{id}`). Of several notices about one place that still waits, only
 *   the newest stays;
 * - a postponed game (`cancellation` that waits for a date, SPK-FIX-002): it has its new date, or
 *   was called off (`GET /v1/fixtures/{id}`); a newer notice says which.
 *
 * While a read is loading or failed, the notice stays (never hidden on a guess).
 */
import type { Schema } from '@sportspark/api-client';
import { useMemo } from 'react';
import { useApiQuery } from '../../api/useApiQuery';
import { feeName, formatMoney } from '../money/format';
import { waitingReservation } from '../registration/desk-words';
import { useMyOffers } from '../registration/in-progress';
import { useApiRecords } from '../registration/queries';
import { asksForNothing, postponedFixtureOf, refundOf, reservedBasketOf } from './notices';

type InboxItem = Schema<'InboxItem'>;

/** Pure: the notices settled by what the reads answered (attempt ids). */
export function settledNotices(
  items: readonly InboxItem[],
  reads: {
    /** Offer ids still open, or undefined while the list is not known. */
    openOffers: ReadonlySet<string> | undefined;
    /** Per payment id: whether what it paid for is paid now (undefined while not known). */
    paidFor: (paymentId: string) => boolean | undefined;
    /** Per fee, share and cart: whether it still waits to be paid (undefined while not known). */
    feeOpen: (obligationId: string) => boolean | undefined;
    shareAsked: (requestId: string) => boolean | undefined;
    placeWaits: (basketId: string) => boolean | undefined;
    /** Per game: whether it still waits for a date (undefined while not known). */
    gameWaits: (fixtureId: string) => boolean | undefined;
  },
): Set<string> {
  const out = new Set<string>();
  // The inbox is newest first: the first notice about a reserved place is the one to keep.
  const places = new Set<string>();
  for (const item of items) {
    const postponed = postponedFixtureOf(item);
    if (postponed && reads.gameWaits(postponed) === false) out.add(item.attemptId);
    const subject = item.subject;
    if (!subject) continue;
    if (item.kind === 'waitlist_offer' && subject.type === 'waitlist_offer') {
      if (reads.openOffers && !reads.openOffers.has(subject.id)) out.add(item.attemptId);
    } else if (item.kind === 'payment_attention' && subject.type === 'payment_attempt') {
      if (reads.paidFor(subject.id) === true) out.add(item.attemptId);
    } else if (item.kind === 'payment_attention' && subject.type === 'obligation') {
      if (reads.feeOpen(subject.id) === false) out.add(item.attemptId);
    } else if (item.kind === 'payment_attention' && subject.type === 'contribution_request') {
      if (reads.shareAsked(subject.id) === false) out.add(item.attemptId);
    } else if (item.kind === 'payment_attention' && subject.type === 'desk_reservation') {
      const basketId = reservedBasketOf(item);
      const older = places.has(subject.id);
      places.add(subject.id);
      if (older || (basketId !== null && reads.placeWaits(basketId) === false)) {
        out.add(item.attemptId);
      }
    }
  }
  return out;
}

/** The ids of what the payment notices of one subject type are about. */
function dueIds(items: readonly InboxItem[], type: string): string[] {
  return items.flatMap((i) =>
    i.kind === 'payment_attention' && i.subject?.type === type ? [i.subject.id] : [],
  );
}

export function useSettledNotices(items: readonly InboxItem[]): Set<string> {
  const offers = useMyOffers(items.some((i) => i.kind === 'waitlist_offer'));
  const paymentIds = dueIds(items, 'payment_attempt');
  const payments = useApiRecords('/payments/{id}', paymentIds, paymentIds.length > 0);
  const obligationIds = [
    ...dueIds(items, 'obligation'),
    ...Object.values(payments).flatMap((p) => (p.data?.obligationId ? [p.data.obligationId] : [])),
  ];
  const orderIds = Object.values(payments).flatMap((p) =>
    p.data?.orderId && !p.data.obligationId ? [p.data.orderId] : [],
  );
  const obligations = useApiRecords('/obligations/{id}', obligationIds, obligationIds.length > 0);
  const orders = useApiRecords('/orders/{id}', orderIds, orderIds.length > 0);
  const shareIds = dueIds(items, 'contribution_request');
  const shares = useApiRecords('/contribution-requests/{id}', shareIds, shareIds.length > 0);
  const basketIds = items.flatMap((i) =>
    i.kind === 'payment_attention' ? (reservedBasketOf(i) ?? []) : [],
  );
  const baskets = useApiRecords('/baskets/{id}', basketIds, basketIds.length > 0);
  const gameIds = items.flatMap((i) => postponedFixtureOf(i) ?? []);
  const games = useApiRecords('/fixtures/{id}', gameIds, gameIds.length > 0);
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
    feeOpen: (id) => {
      const fee = obligations[id]?.data;
      return fee ? fee.status === 'open' : undefined;
    },
    shareAsked: (id) => {
      const share = shares[id]?.data;
      return share ? share.status === 'requested' : undefined;
    },
    placeWaits: (basketId) => {
      const basket = baskets[basketId]?.data;
      return basket ? waitingReservation(basket) !== null : undefined;
    },
    gameWaits: (id) => {
      const game = games[id]?.data;
      return game ? game.status === 'postponed' || game.status === 'unscheduled' : undefined;
    },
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

/**
 * A fee's notice as Home shows it once the fee changed (SPK-UX-003, SPK-PAY-004): the notice keeps
 * the words it was sent with, "The Sparks owe $600.00", also after a part of it was paid. Its row
 * says what is left now instead. Pure: `fee` is the fee as the API answered it, if it did. The
 * notice names what was left when it was written (`leftMinor`); one without it asked for the whole
 * fee.
 */
export function feeNoticeNow(
  item: InboxItem,
  fee: Pick<Schema<'Obligation'>, 'status' | 'description' | 'totals'> | undefined,
): InboxItem {
  if (fee?.status !== 'open' || refundOf(item) !== null || asksForNothing(item)) return item;
  const { remainingMinor, amountMinor, currency } = fee.totals;
  const told = item.detailsAfter?.leftMinor;
  if ((typeof told === 'number' ? told : amountMinor) === remainingMinor) return item;
  return {
    ...item,
    body: `${formatMoney(remainingMinor, currency)} is still to pay for ${feeName(fee.description)}.`,
  };
}

/** The notices with those about a fee renewed where the fee has changed since. */
export function useFeeNoticesNow(items: readonly InboxItem[]): InboxItem[] {
  const ids = dueIds(items, 'obligation');
  const fees = useApiRecords('/obligations/{id}', ids, ids.length > 0);
  return items.map((item) =>
    item.kind === 'payment_attention' && item.subject?.type === 'obligation'
      ? feeNoticeNow(item, fees[item.subject.id]?.data)
      : item,
  );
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
