import { newId } from '@sportspark/contracts';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { TestApp } from '../../../testing';
import { createRelationshipFixture } from '../../identity';
import { FakePaymentTokens } from '../providers/fake-payment.provider';
import { createCapturedPaymentFixture } from '../testing/finance-fixtures';
import {
  adult,
  basketFor,
  deliver,
  drain,
  financeTestApp,
  offering,
  post,
  processInbox,
  provider,
  quoteFor,
  staff,
  type Actor,
} from './support';

/**
 * SPK-COMMS-002, SPK-PAY-008: the person who paid hears that a refund was made, and only then;
 * nobody else is told the amount.
 */
describe('a refund staff made is announced to the payer (SPK-COMMS-002, SPK-PAY-008)', () => {
  let t: TestApp;
  let finance: Actor;
  let payer: Actor;

  beforeAll(async () => {
    t = await financeTestApp();
    finance = await staff(t, ['finance_operator']);
    payer = await adult(t);
  });
  afterAll(async () => {
    await t?.close();
  });

  const refundNotices = async (personId: string) =>
    t.db
      .selectFrom('notification_recipients')
      .innerJoin('notifications', 'notifications.id', 'notification_recipients.notification_id')
      .select([
        'notifications.id as id',
        'notifications.kind as kind',
        'notifications.title as title',
        'notifications.body as body',
        'notifications.protected as protected',
        'notifications.details_after as detailsAfter',
        'notifications.source_event_id as sourceEventId',
      ])
      .where('notification_recipients.person_id', '=', personId)
      .where('notifications.title', 'like', 'Your refund%')
      .orderBy('notifications.created_at')
      .execute();

  const refund = (paymentAttemptId: string, amountMinor: number) =>
    post(t, `/v1/payments/${paymentAttemptId}/refunds`, finance.header, {
      amountMinor,
      reason: 'Doctor told her to rest',
    });

  it('SPK-COMMS-002: a refund of a registration names the amount and the activity, once, to the payer only', async () => {
    const setup = await offering(t, { basePriceMinor: 12_500 });
    const { basketId, participants } = await basketFor(t, payer, [setup]);
    const quote = await quoteFor(t, payer, basketId);
    const paid = await post(t, '/v1/registration-checkouts', payer.header, {
      quoteId: quote.id,
      payment: { method: 'provider', paymentMethodToken: FakePaymentTokens.succeed },
    });
    expect(paid.status, JSON.stringify(paid.body)).toBeLessThan(300);
    await drain(t);
    // Another guardian of the same child, who did not pay.
    const other = await adult(t);
    await createRelationshipFixture(t, {
      actorPersonId: other.personId,
      subjectPersonId: participants[0] as string,
    });
    const attempt = await t.db
      .selectFrom('payment_attempts')
      .select('id')
      .where('payer_person_id', '=', payer.personId)
      .where('order_id', 'is not', null)
      .executeTakeFirstOrThrow();
    const { name } = await t.db
      .selectFrom('offerings')
      .select('name')
      .where('id', '=', setup.offeringId)
      .executeTakeFirstOrThrow();
    expect((await refund(attempt.id, 12_500)).body).toMatchObject({ status: 'succeeded' });
    await drain(t);

    const notices = await refundNotices(payer.personId);
    expect(notices).toHaveLength(1);
    expect(notices[0]).toMatchObject({
      kind: 'payment_attention',
      protected: true,
      title: 'Your refund was made',
      body: `A refund of $125.00 for ${name} was made to the payment method you used. It can take a few days until your bank shows it.`,
      // What tells the app not to list it as something to pay (SPK-UX-003).
      detailsAfter: { refund: 'made' },
    });
    expect(await refundNotices(other.personId)).toEqual([]);

    await t.db
      .updateTable('outbox_events')
      .set({ status: 'pending', available_at: t.clock.now(), dispatched_at: null })
      .where('id', '=', notices[0]?.sourceEventId as string)
      .execute();
    await drain(t);
    expect(await refundNotices(payer.personId)).toHaveLength(1);
  });

  it('SPK-PAY-008: a refund that failed is announced to nobody', async () => {
    const debtor = await adult(t);
    const { paymentAttemptId } = await createCapturedPaymentFixture(t, {
      payerPersonId: debtor.personId,
      amountMinor: 5_000,
    });
    provider(t).scriptRefunds('fail');
    expect((await refund(paymentAttemptId, 5_000)).body).toMatchObject({ status: 'failed' });
    await drain(t);
    expect(await refundNotices(debtor.personId)).toEqual([]);
  });

  it('R4-PROVIDER-OUTCOMES-02, SPK-COMMS-002: a payer told that a refund was made is told when it did not go through after all', async () => {
    const debtor = await adult(t);
    const { paymentAttemptId } = await createCapturedPaymentFixture(t, {
      payerPersonId: debtor.personId,
      amountMinor: 8_000,
    });
    const made = await refund(paymentAttemptId, 3_000);
    expect(made.body).toMatchObject({ status: 'succeeded' });
    await drain(t);
    provider(t).settleRefund(made.body.id as string, 'failed');
    await deliver(
      t,
      provider(t).refundWebhook(made.body.id as string, { eventId: `evt_${newId()}` }),
    );
    await processInbox(t);
    expect((await refundNotices(debtor.personId)).map((n) => [n.title, n.detailsAfter])).toEqual([
      ['Your refund was made', { refund: 'made' }],
      ['Your refund did not go through', { refund: 'failed' }],
    ]);
  });
});
