/** Family walkthrough issue 29: an action notice whose matter is settled leaves Home's To do. */
import { settledNotices } from '../resolved-notices';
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
