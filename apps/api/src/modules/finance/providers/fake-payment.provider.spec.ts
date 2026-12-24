import { describe, expect, it } from 'vitest';
import { HOSTED_PAGE_METHOD_REF, PaymentOutcomeUnknownError } from '../finance.ports';
import { ProviderEventSchema } from '../provider-events';
import {
  paymentLookup,
  paymentRequest,
  savedMethodLookup,
  saveMethodRequest,
} from '../testing/provider-requests';
import {
  FAKE_PAYMENTS_SIGNATURE_HEADER,
  FakePaymentProvider,
  FakePaymentTokens,
  FakeSetupTokens,
  fakeFeeFor,
} from './fake-payment.provider';

const NOW = new Date('2026-11-02T15:00:00Z');
/** The webhook request a signed body arrives as. */
const request = (body: unknown, signature: string | undefined) => ({
  headers: { [FAKE_PAYMENTS_SIGNATURE_HEADER]: signature },
  rawBody: Buffer.from(JSON.stringify(body)),
  now: NOW,
});

describe('FakePaymentProvider (§5.2 deterministic provider scenarios)', () => {
  it('captures, deduplicates by idempotency key and never charges twice', async () => {
    const provider = new FakePaymentProvider();
    const charge = paymentRequest('a1', { paymentMethodRef: FakePaymentTokens.succeed });
    const first = await provider.createPayment(charge);
    const second = await provider.createPayment(charge);
    expect(first).toEqual(second);
    expect(first).toMatchObject({ status: 'succeeded', feeMinor: fakeFeeFor(10_000) });
    expect(provider.chargeCount()).toBe(1);
    expect(provider.paymentCalls).toHaveLength(2);
  });

  it('SPK-PAY-007: a timeout is not a failure — the provider may hold the money', async () => {
    const provider = new FakePaymentProvider();
    await expect(
      provider.createPayment(paymentRequest('a2', { paymentMethodRef: FakePaymentTokens.timeout })),
    ).rejects.toBeInstanceOf(PaymentOutcomeUnknownError);
    expect(await provider.retrievePayment(paymentLookup('a2'))).toMatchObject({
      status: 'succeeded',
    });
    expect(await provider.retrievePayment(paymentLookup('never-sent'))).toBeNull();
  });

  it('SPK-PAY-007: a provider that finds a payment only by its own reference gives no answer without it, which is not "no record"', async () => {
    const provider = new FakePaymentProvider();
    await provider.createPayment(
      paymentRequest('n1', { paymentMethodRef: FakePaymentTokens.succeed }),
    );
    provider.lookupByReferenceOnly = true;
    await expect(provider.retrievePayment(paymentLookup('n1'))).rejects.toBeInstanceOf(
      PaymentOutcomeUnknownError,
    );
    expect(
      await provider.retrievePayment(paymentLookup('n1', { providerReference: 'fp_n1' })),
    ).toMatchObject({ status: 'succeeded' });
  });

  it('signs webhooks and rejects tampered bodies', async () => {
    const provider = new FakePaymentProvider();
    await provider.createPayment(
      paymentRequest('a3', { paymentMethodRef: FakePaymentTokens.processing }),
    );
    provider.settlePayment('a3', 'succeeded');
    const event = provider.paymentWebhook('a3');
    expect(event.body.type).toBe('payment.succeeded');
    expect(provider.readWebhook(request(event.body, event.signature))).toEqual({
      outcome: 'event',
      event: event.body,
    });
    const tampered = { ...event.body, data: { ...event.body.data, amountMinor: 1 } };
    expect(provider.readWebhook(request(tampered, event.signature)).outcome).toBe(
      'invalid_signature',
    );
    expect(provider.readWebhook(request(event.body, undefined)).outcome).toBe('invalid_signature');
  });

  it('scripts refund outcomes deterministically', async () => {
    const provider = new FakePaymentProvider();
    provider.scriptRefunds('timeout', 'fail');
    const refund = (key: string) => ({
      idempotencyKey: key,
      providerPaymentReference: 'fp_x',
      amountMinor: 100,
      currency: 'USD',
      metadata: { organizationId: 'o', refundAttemptId: key },
    });
    await expect(provider.createRefund(refund('r1'))).rejects.toBeInstanceOf(
      PaymentOutcomeUnknownError,
    );
    expect(await provider.createRefund(refund('r2'))).toMatchObject({ status: 'failed' });
    expect(await provider.createRefund(refund('r3'))).toMatchObject({ status: 'succeeded' });
  });

  it('SPK-PAY-007 (DEC-019 pending): an abandoned challenge is canceled; a resolved payment is reported as it is', async () => {
    const provider = new FakePaymentProvider();
    const cancel = (key: string) => provider.cancelPayment(paymentLookup(key));
    await provider.createPayment(
      paymentRequest('c1', { paymentMethodRef: FakePaymentTokens.requireAction }),
    );
    expect(await cancel('c1')).toMatchObject({
      status: 'canceled',
      actionPayload: null,
      failureReason: 'action_abandoned',
    });
    // Idempotent: canceling again reports the same outcome.
    expect(await cancel('c1')).toMatchObject({ status: 'canceled' });
    await provider.createPayment(
      paymentRequest('c2', { paymentMethodRef: FakePaymentTokens.succeed }),
    );
    expect(await cancel('c2')).toMatchObject({ status: 'succeeded' });
    expect(await cancel('never-sent')).toBeNull();
    // Scripted: no answer (the challenge stays open), then a challenge completed just in time.
    await provider.createPayment(
      paymentRequest('c3', { paymentMethodRef: FakePaymentTokens.requireAction }),
    );
    provider.scriptCancels('timeout', 'succeed');
    await expect(cancel('c3')).rejects.toBeInstanceOf(PaymentOutcomeUnknownError);
    expect(await provider.retrievePayment(paymentLookup('c3'))).toMatchObject({
      status: 'requires_action',
    });
    expect(await cancel('c3')).toMatchObject({ status: 'succeeded' });
    expect(provider.cancelCalls).toEqual(['c1', 'c1', 'c2', 'never-sent', 'c3', 'c3']);
  });

  it('SPK-PAY-007: the hosted page waits for the customer; paid, the payment behind it has its own reference, and a page nobody used expires', async () => {
    const provider = new FakePaymentProvider();
    const opened = await provider.createPayment(paymentRequest('h1'));
    expect(opened).toMatchObject({
      status: 'requires_action',
      chargeReference: null,
      actionPayload: { type: 'hosted_page', expiresAt: '2026-11-02T15:30:00.000Z' },
    });
    expect(provider.paymentCalls[0]?.paymentMethodRef).toBe(HOSTED_PAGE_METHOD_REF);
    provider.settlePayment('h1', 'succeeded');
    const paid = provider.paymentWebhook('h1').body;
    expect(paid).toMatchObject({
      type: 'payment.succeeded',
      data: { providerReference: 'fp_h1', chargeReference: 'fpc_h1', feeMinor: fakeFeeFor(10_000) },
    });
    await provider.createPayment(paymentRequest('h2'));
    provider.expirePage('h2');
    expect(await provider.retrievePayment(paymentLookup('h2'))).toMatchObject({
      status: 'canceled',
      failureReason: 'hosted_page_expired',
      actionPayload: null,
    });
  });

  it('SPK-PAY-011: a fee scripted to come later is missing at the capture and known afterwards', async () => {
    const provider = new FakePaymentProvider();
    provider.scriptLateFees();
    const captured = await provider.createPayment(
      paymentRequest('l1', { paymentMethodRef: FakePaymentTokens.succeed }),
    );
    expect(captured).toMatchObject({ status: 'succeeded', feeMinor: null });
    expect(provider.paymentWebhook('l1').body.data.feeMinor).toBeUndefined();
    provider.reportFee('l1');
    expect(await provider.retrievePayment(paymentLookup('l1'))).toMatchObject({
      feeMinor: fakeFeeFor(10_000),
    });
  });

  it('SPK-PAY-017: a card is saved on the hosted page, or the page expires without one', async () => {
    const provider = new FakePaymentProvider();
    const opened = await provider.saveMethod(saveMethodRequest('s1', 'someone'));
    expect(opened).toMatchObject({
      status: 'requires_action',
      setupReference: 'fps_s1',
      actionPayload: { type: 'hosted_page' },
    });
    provider.finishSetup('s1', FakeSetupTokens.visa);
    expect(await provider.retrieveSavedMethod(savedMethodLookup('s1', 'someone'))).toMatchObject({
      status: 'saved',
      display: { brand: 'visa', last4: '4242' },
    });
    await provider.saveMethod(saveMethodRequest('s2', 'someone'));
    provider.finishSetup('s2', 'expired');
    expect(await provider.retrieveSavedMethod(savedMethodLookup('s2', 'someone'))).toMatchObject({
      status: 'failed',
    });
  });

  it('SPK-PAY-011: a dispute takes the money and a fee, and a won one gives the money back; its events carry every movement', async () => {
    const provider = new FakePaymentProvider();
    await provider.createPayment(
      paymentRequest('d1', { paymentMethodRef: FakePaymentTokens.succeed }),
    );
    const reference = provider.openDispute('d1', { at: NOW });
    const opened = provider.disputeWebhook(reference);
    expect(ProviderEventSchema.parse(opened.body)).toMatchObject({
      type: 'dispute.changed',
      data: {
        status: 'needs_response',
        chargeReference: 'fp_d1',
        replyBy: '2026-11-09T15:00:00.000Z',
        movements: [{ amountMinor: -10_000, feeMinor: 1500 }],
      },
    });
    provider.moveDispute(reference, 'won');
    expect(provider.disputeWebhook(reference).body.data.movements).toHaveLength(2);
    expect(provider.readWebhook(request(opened.body, opened.signature)).outcome).toBe('event');
  });

  it('§4.14 / §5.2: a configured webhook secret replaces the published constant: a webhook signed with the constant is refused, one signed by the provider verifies', async () => {
    const secret = 's'.repeat(40);
    const provider = new FakePaymentProvider({
      ACCOUNTING_SUBMIT_STALE_SECONDS: 300,
      FAKE_WEBHOOK_SECRET: secret,
    });
    await provider.createPayment(
      paymentRequest('w1', { paymentMethodRef: FakePaymentTokens.succeed }),
    );
    const { body, signature } = provider.paymentWebhook('w1');
    const reads = (by: FakePaymentProvider, given: string) =>
      by.readWebhook(request(body, given)).outcome;
    expect(reads(provider, signature)).toBe('event');
    expect(reads(provider, FakePaymentProvider.sign(body))).toBe('invalid_signature');
    expect(FakePaymentProvider.verify(body, signature)).toBe(false);
    expect(FakePaymentProvider.verify(body, signature, secret)).toBe(true);
    // Unset, the constant stays the default so developer machines and tests keep working.
    expect(reads(new FakePaymentProvider(), FakePaymentProvider.sign(body))).toBe('event');
  });
});
