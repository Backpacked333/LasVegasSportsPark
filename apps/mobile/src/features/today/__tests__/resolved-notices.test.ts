/** Family walkthrough issue 29: an action notice whose matter is settled leaves Home's To do. */
import { feeNoticeNow, releasedHoldNotices, settledNotices } from '../resolved-notices';
import { notice } from './fixtures';

const OFFER = '0192f1a0-0000-7000-8000-00000000aa01';
const PAYMENT = '0192f1a0-0000-7000-8000-00000000aa02';

/** What the reads answered; everything not named is not known yet. */
const reads = (known: Partial<Parameters<typeof settledNotices>[1]>) => ({
  openOffers: undefined,
  paidFor: () => undefined,
  feeOpen: () => undefined,
  shareAsked: () => undefined,
  placeWaits: () => undefined,
  gameWaits: () => undefined,
  ...known,
});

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
    expect(settledNotices(items, reads({ openOffers: new Set(), paidFor: () => true }))).toEqual(
      new Set([offer.attemptId, failed.attemptId]),
    );
    expect(
      settledNotices(items, reads({ openOffers: new Set([OFFER]), paidFor: () => false })),
    ).toEqual(new Set());
    // Nothing known yet: nothing hidden on a guess.
    expect(settledNotices(items, reads({}))).toEqual(new Set());
  });

  it('SPK-FIX-002: "Postponed, no date yet" leaves Home once the game has its new date', () => {
    const postponed = notice({
      kind: 'cancellation',
      subject: { type: 'event', id: PAYMENT },
      detailsAfter: { waitsForDate: true, fixtureId: OFFER },
    });
    const items = [postponed] as never;
    expect(settledNotices(items, reads({ gameWaits: (id) => id !== OFFER }))).toEqual(
      new Set([postponed.attemptId]),
    );
    expect(settledNotices(items, reads({ gameWaits: () => true }))).toEqual(new Set());
    expect(settledNotices(items, reads({}))).toEqual(new Set());
  });

  it('SPK-UX-003, SPK-PAY-004: an amount due that is paid, and a share nobody asks for any more, are settled', () => {
    const fee = notice({ kind: 'payment_attention', subject: { type: 'obligation', id: OFFER } });
    const share = notice({
      kind: 'payment_attention',
      subject: { type: 'contribution_request', id: PAYMENT },
    });
    const items = [fee, share] as never;
    expect(settledNotices(items, reads({ feeOpen: () => false, shareAsked: () => true }))).toEqual(
      new Set([fee.attemptId]),
    );
    expect(settledNotices(items, reads({ feeOpen: () => true, shareAsked: () => false }))).toEqual(
      new Set([share.attemptId]),
    );
    expect(settledNotices(items, reads({}))).toEqual(new Set());
  });

  it('SPK-UX-003, SPK-PAY-004: the notice of a fee says what is left once a part was paid; one written since, a receipt and a fee not read yet keep their words', () => {
    const about = (detailsAfter?: object) =>
      notice({
        kind: 'payment_attention',
        body: 'Sparks owes $600.00 for Fall league fee, due now.',
        subject: { type: 'obligation', id: OFFER },
        ...(detailsAfter ? { detailsAfter } : {}),
      }) as never;
    const fee = (remainingMinor: number, status = 'open') =>
      ({
        status,
        description: 'Fall league fee',
        totals: { amountMinor: 60_000, remainingMinor, currency: 'USD' },
      }) as never;
    const left = { body: '$350.00 is still to pay for Fall league fee.' };
    expect(feeNoticeNow(about({ leftMinor: 60_000 }), fee(35_000))).toMatchObject(left);
    // One sent before the amount was kept with it asked for the whole fee.
    expect(feeNoticeNow(about(), fee(35_000))).toMatchObject(left);
    for (const [item, now] of [
      [about(), fee(60_000)],
      [about({ leftMinor: 35_000 }), fee(35_000)],
      [about({ paymentReceived: true }), fee(35_000)],
      [about({ leftMinor: 60_000 }), fee(0, 'settled')],
      [about({ leftMinor: 60_000 }), undefined],
    ] as const) {
      expect(feeNoticeNow(item, now)).toBe(item);
    }
  });

  it('SPK-REG-006, SPK-UX-003: "Reserved, pay by" leaves once the place is paid or given up; while it waits only the newest notice stays', () => {
    const about = (title: string) =>
      notice({
        kind: 'payment_attention',
        title,
        subject: { type: 'desk_reservation', id: OFFER },
        detailsAfter: { basketId: PAYMENT },
      });
    // Newest first, as the inbox lists them.
    const reminder = about('Not paid yet: Fall soccer');
    const first = about('Reserved: Fall soccer');
    const items = [reminder, first] as never;
    const placeWaits = jest.fn((_basketId: string) => true as boolean | undefined);
    expect(settledNotices(items, reads({ placeWaits }))).toEqual(new Set([first.attemptId]));
    expect(placeWaits).toHaveBeenCalledWith(PAYMENT);
    expect(settledNotices(items, reads({ placeWaits: () => false }))).toEqual(
      new Set([reminder.attemptId, first.attemptId]),
    );
    expect(settledNotices([first] as never, reads({}))).toEqual(new Set());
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
