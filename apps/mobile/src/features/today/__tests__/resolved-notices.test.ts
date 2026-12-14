/** Family walkthrough issue 29: an action notice whose matter is settled leaves Home's To do. */
import { releasedHoldNotices, settledNotices } from '../resolved-notices';
import { notice } from './fixtures';

const OFFER = '0192f1a0-0000-7000-8000-00000000aa01';
const PAYMENT = '0192f1a0-0000-7000-8000-00000000aa02';

describe('settled action notices (family walkthrough issue 29)', () => {
  it('SPK-UX-003: a waitlist offer no longer open, and a payment whose fee or order is paid since, are settled; unknown reads settle nothing', () => {
    const offer = notice({
      kind: 'waitlist_offer',
      subject: { type: 'waitlist_offer', id: OFFER },
    });
    const failed = notice({
      kind: 'payment_attention',
      subject: { type: 'payment_attempt', id: PAYMENT },
    });
    const items = [offer, failed] as never;
    expect(settledNotices(items, { openOffers: new Set(), paidFor: () => true })).toEqual(
      new Set([offer.attemptId, failed.attemptId]),
    );
    expect(settledNotices(items, { openOffers: new Set([OFFER]), paidFor: () => false })).toEqual(
      new Set(),
    );
    // Nothing known yet: nothing hidden on a guess.
    expect(settledNotices(items, { openOffers: undefined, paidFor: () => undefined })).toEqual(
      new Set(),
    );
  });
});

describe('a released hold is not an urgent cancellation (family walkthrough issue 33)', () => {
  it("SPK-COMMS-005: a cancellation of one of the family's own bookings that ended unconfirmed (expired, or its cart released) is not urgent; a confirmed booking the facility canceled still is", () => {
    const EVENT = '0192f1a0-0000-7000-8000-00000000ab01';
    const OTHER = '0192f1a0-0000-7000-8000-00000000ab02';
    const BASKET = '0192f1a0-0000-7000-8000-00000000ab03';
    const cancel = (id: string) => notice({ kind: 'cancellation', subject: { type: 'event', id } });
    const party = cancel(EVENT);
    const game = cancel(OTHER);
    const booking = (status: string, basketId: string | null, eventId: string) =>
      ({ status, basketId, occurrences: [{ eventId }] }) as never;
    const items = [party, game] as never;
    expect(
      releasedHoldNotices(items, [booking('canceled', BASKET, EVENT)], () => 'released'),
    ).toEqual(new Set([party.attemptId]));
    expect(releasedHoldNotices(items, [booking('expired', null, EVENT)], () => undefined)).toEqual(
      new Set([party.attemptId]),
    );
    // Paid and then canceled by the facility: urgent.
    expect(
      releasedHoldNotices(items, [booking('canceled', BASKET, EVENT)], () => 'fulfilled'),
    ).toEqual(new Set());
    expect(releasedHoldNotices(items, undefined, () => undefined)).toEqual(new Set());
  });
});
