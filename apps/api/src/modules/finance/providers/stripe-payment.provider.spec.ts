import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { Logger } from '@nestjs/common';
import { PaymentOutcomeUnknownError } from '../finance.ports';
import { ProviderEventSchema } from '../provider-events';
import {
  CardServiceStub,
  STUB_PUBLISHABLE_KEY,
  STUB_SECRET_KEY,
  STUB_WEBHOOK_SECRET,
} from '../testing/card-service-stub';
import {
  paymentLookup,
  paymentRequest,
  RETURN_URL,
  savedMethodLookup,
  saveMethodRequest,
  SUBMITTED_AT,
} from '../testing/provider-requests';
import {
  STRIPE_API_VERSION,
  STRIPE_WEBHOOK_TOLERANCE_SECONDS,
  StripePaymentProvider,
} from './stripe-payment.provider';

/**
 * The card adapter over HTTP (§5.2, DEC-019), against a stub on 127.0.0.1 that behaves as the
 * documented service does. Nothing here can reach the service.
 */
describe('card processor adapter over plain HTTPS (§5.2)', () => {
  let stub: CardServiceStub;
  let adapter: StripePaymentProvider;

  beforeAll(async () => {
    stub = await CardServiceStub.start();
    stub.now = () => SUBMITTED_AT;
  });
  afterAll(async () => {
    await stub.stop();
  });
  beforeEach(() => {
    stub.requests.length = 0;
    stub.bookFeesLate = false;
    adapter = adapterFor();
  });

  function adapterFor(
    options: { timeoutMs?: number; apiUrl?: string; secretKey?: string; retry?: boolean } = {},
  ): StripePaymentProvider {
    return new StripePaymentProvider({
      secretKey: options.secretKey ?? STUB_SECRET_KEY,
      webhookSecret: STUB_WEBHOOK_SECRET,
      publishableKey: STUB_PUBLISHABLE_KEY,
      apiUrl: options.apiUrl ?? stub.url,
      pageOrigin: stub.url,
      timeoutMs: options.timeoutMs ?? 5_000,
      retryDelaysMs: options.retry === false ? [] : [1, 1],
    });
  }

  async function customer(): Promise<string> {
    const made = await adapter.createCustomer({
      idempotencyKey: `customer:${stub.customers.size}`,
      metadata: { organizationId: 'org', personId: 'person' },
    });
    return made.customerReference;
  }

  /** A charge of a card that customer has saved. */
  async function savedCharge(
    key: string,
    card: 'good' | 'declined' | 'asks_bank',
    offSession = false,
  ) {
    const customerReference = await customer();
    return paymentRequest(key, {
      paymentMethodRef: stub.saveCardFor(customerReference, card),
      savedMethod: { customerKey: 'person', customerReference },
      offSession,
    });
  }

  describe('a card entered on the hosted page', () => {
    it('SPK-PAY-007 §4.14: opens the page with our own ids and nothing about a person, under the attempt id as the idempotency key', async () => {
      const opened = await adapter.createPayment(
        paymentRequest('at_page', {
          page: {
            description: 'Registration 1042',
            closesAt: new Date(SUBMITTED_AT.getTime() + 60_000),
          },
        }),
      );
      expect(opened).toMatchObject({
        status: 'requires_action',
        amountMinor: 10_000,
        currency: 'USD',
        chargeReference: null,
        feeMinor: null,
        actionPayload: {
          type: 'hosted_page',
          // The shortest life a page may have, with one minute for clocks that differ.
          expiresAt: new Date(SUBMITTED_AT.getTime() + 31 * 60_000).toISOString(),
        },
      });
      expect(opened.providerReference).toMatch(/^cs_/u);
      const [asked] = stub.asked('POST', '/v1/checkout/sessions');
      expect(asked?.headers).toMatchObject({
        authorization: `Bearer ${STUB_SECRET_KEY}`,
        'idempotency-key': 'at_page',
        'stripe-version': STRIPE_API_VERSION,
        'content-type': 'application/x-www-form-urlencoded',
      });
      const ids = {
        organizationId: '00000000-0000-7000-8000-000000000001',
        paymentAttemptId: 'at_page',
        entry: 'hosted_page',
      };
      expect(asked?.form).toEqual({
        mode: 'payment',
        client_reference_id: 'at_page',
        allowed_payment_method_types: { 0: 'card' },
        line_items: {
          0: {
            quantity: '1',
            price_data: {
              currency: 'usd',
              unit_amount: '10000',
              product_data: { name: 'Registration 1042' },
            },
          },
        },
        success_url: RETURN_URL,
        cancel_url: RETURN_URL,
        expires_at: String(SUBMITTED_AT.getTime() / 1000 + 31 * 60),
        metadata: ids,
        payment_intent_data: { metadata: ids },
      });
    });

    it('SPK-PAY-007: reads the paid page with the payment behind it and its fee', async () => {
      const opened = await adapter.createPayment(paymentRequest('at_paid'));
      const page = opened.providerReference as string;
      const lookup = paymentLookup('at_paid', { providerReference: page, entry: 'hosted_page' });
      expect(await adapter.retrievePayment(lookup)).toMatchObject({ status: 'requires_action' });
      // A card refused on the page is not the end of the payment: another may follow.
      expect(stub.payOnPage(page, 'declined')).toBe('declined');
      expect(await adapter.retrievePayment(lookup)).toMatchObject({ status: 'requires_action' });
      expect(stub.payOnPage(page, 'good')).toBe('paid');
      const paid = await adapter.retrievePayment(lookup);
      expect(paid).toMatchObject({
        status: 'succeeded',
        providerReference: page,
        feeMinor: 320,
        actionPayload: null,
      });
      expect(paid?.chargeReference).toMatch(/^pi_/u);
    });

    it('SPK-PAY-011: a fee the processor has not booked yet is unknown, never zero, and is read later', async () => {
      stub.bookFeesLate = true;
      const opened = await adapter.createPayment(paymentRequest('at_late_fee'));
      const page = opened.providerReference as string;
      stub.payOnPage(page);
      const lookup = paymentLookup('at_late_fee', {
        providerReference: page,
        entry: 'hosted_page',
      });
      const paid = await adapter.retrievePayment(lookup);
      expect(paid).toMatchObject({ status: 'succeeded', feeMinor: null });
      stub.book(paid?.chargeReference as string);
      expect(await adapter.retrievePayment(lookup)).toMatchObject({ feeMinor: 320 });
    });

    it('SPK-PAY-007: closing the page expires it; a page paid a moment before answers that it was paid', async () => {
      const first = await adapter.createPayment(paymentRequest('at_close'));
      const open = paymentLookup('at_close', {
        providerReference: first.providerReference,
        entry: 'hosted_page',
      });
      expect(await adapter.cancelPayment(open)).toMatchObject({
        status: 'canceled',
        failureReason: 'hosted_page_expired',
      });
      expect(stub.payOnPage(first.providerReference as string)).toBe('closed');
      expect(await adapter.cancelPayment(open)).toMatchObject({ status: 'canceled' });

      const second = await adapter.createPayment(paymentRequest('at_race'));
      stub.payOnPage(second.providerReference as string);
      expect(
        await adapter.cancelPayment(
          paymentLookup('at_race', {
            providerReference: second.providerReference,
            entry: 'hosted_page',
          }),
        ),
      ).toMatchObject({ status: 'succeeded' });
    });

    it('SPK-PAY-007: a page left open expires by itself', async () => {
      const opened = await adapter.createPayment(paymentRequest('at_left'));
      stub.now = () => new Date(SUBMITTED_AT.getTime() + 32 * 60_000);
      try {
        expect(
          await adapter.retrievePayment(
            paymentLookup('at_left', {
              providerReference: opened.providerReference,
              entry: 'hosted_page',
            }),
          ),
        ).toMatchObject({ status: 'canceled', failureReason: 'hosted_page_expired' });
      } finally {
        stub.now = () => SUBMITTED_AT;
      }
    });
  });

  describe('a saved card', () => {
    it('SPK-PAY-017: charges the card for its own customer in one call and reports the fee', async () => {
      const request = await savedCharge('at_saved', 'good');
      const paid = await adapter.createPayment(request);
      expect(paid).toMatchObject({ status: 'succeeded', amountMinor: 10_000, feeMinor: 320 });
      expect(paid.chargeReference).toBe(paid.providerReference);
      expect(stub.asked('POST', '/v1/payment_intents')[0]?.form).toMatchObject({
        amount: '10000',
        currency: 'usd',
        customer: request.savedMethod?.customerReference,
        payment_method: request.paymentMethodRef,
        confirm: 'true',
        return_url: RETURN_URL,
        metadata: { paymentAttemptId: 'at_saved' },
      });
    });

    it('SPK-PAY-007: a declined card is a definite refusal that names its payment and the reason', async () => {
      const declined = await adapter.createPayment(await savedCharge('at_declined', 'declined'));
      expect(declined).toMatchObject({
        status: 'failed',
        failureReason: 'insufficient_funds',
        feeMinor: null,
      });
      expect(declined.providerReference).toMatch(/^pi_/u);
    });

    it('SPK-PAY-007: a bank that asks opens its page for the payer, and the answer is read afterwards', async () => {
      const asked = await adapter.createPayment(await savedCharge('at_bank', 'asks_bank'));
      expect(asked).toMatchObject({
        status: 'requires_action',
        actionPayload: { type: 'authenticate' },
      });
      const lookup = paymentLookup('at_bank', { providerReference: asked.providerReference });
      expect(await adapter.retrievePayment(lookup)).toMatchObject({ status: 'requires_action' });
      stub.answerBank(asked.providerReference as string, 'confirmed');
      expect(await adapter.retrievePayment(lookup)).toMatchObject({ status: 'succeeded' });

      const again = await adapter.createPayment(await savedCharge('at_bank_no', 'asks_bank'));
      stub.answerBank(again.providerReference as string, 'refused');
      expect(
        await adapter.retrievePayment(
          paymentLookup('at_bank_no', { providerReference: again.providerReference }),
        ),
      ).toMatchObject({
        status: 'failed',
        failureReason: 'payment_intent_authentication_failure',
      });
    });

    it('SPK-PAY-006: with nobody there, a card whose bank asks is declined instead of waiting', async () => {
      const declined = await adapter.createPayment(
        await savedCharge('at_installment', 'asks_bank', true),
      );
      expect(declined).toMatchObject({
        status: 'failed',
        failureReason: 'authentication_required',
      });
      const form = stub.asked('POST', '/v1/payment_intents')[0]?.form;
      expect(form).toMatchObject({ off_session: 'true' });
      expect(form).not.toHaveProperty('return_url');
    });

    it('SPK-PAY-007: canceling a payment that waits for the bank ends it, and one that is paid says so', async () => {
      const asked = await adapter.createPayment(await savedCharge('at_cancel', 'asks_bank'));
      const lookup = paymentLookup('at_cancel', { providerReference: asked.providerReference });
      expect(await adapter.cancelPayment(lookup)).toMatchObject({
        status: 'canceled',
        failureReason: 'abandoned',
      });
      const paid = await adapter.createPayment(await savedCharge('at_too_late', 'good'));
      expect(
        await adapter.cancelPayment(
          paymentLookup('at_too_late', { providerReference: paid.providerReference }),
        ),
      ).toMatchObject({ status: 'succeeded' });
    });

    it('§4.14: a one-time token has no meaning here: refused without a call', async () => {
      expect(
        await adapter.createPayment(paymentRequest('at_token', { paymentMethodRef: 'tok_1' })),
      ).toMatchObject({ status: 'failed', failureReason: 'payment_method_not_accepted' });
      expect(stub.requests).toHaveLength(0);
    });

    it('SPK-PAY-017: saves a card on the hosted page, lists it, and removes it', async () => {
      const customerReference = await customer();
      const request = saveMethodRequest('pm_1', 'person', { customerReference });
      const opened = await adapter.saveMethod(request);
      if (opened.status !== 'requires_action') throw new Error('expected a page');
      expect(opened.actionPayload.type).toBe('hosted_page');
      const lookup = savedMethodLookup('pm_1', 'person', {
        customerReference,
        setupReference: opened.setupReference,
      });
      expect(await adapter.retrieveSavedMethod(lookup)).toMatchObject({
        status: 'requires_action',
      });
      stub.payOnPage(opened.setupReference);
      const saved = await adapter.retrieveSavedMethod(lookup);
      expect(saved).toEqual({
        status: 'saved',
        methodReference: expect.stringMatching(/^pm_/u),
        display: { brand: 'visa', last4: '4242', expMonth: 12, expYear: 2031 },
      });
      if (saved?.status !== 'saved') throw new Error('expected a card');
      const owner = { customerKey: 'person', customerReference };
      expect(await adapter.listSavedMethods(owner)).toEqual([
        { methodReference: saved.methodReference, display: saved.display },
      ]);
      await adapter.removeSavedMethod(saved.methodReference);
      await adapter.removeSavedMethod(saved.methodReference); // idempotent
      expect(await adapter.listSavedMethods(owner)).toEqual([]);
      // A set-up whose answer was lost is found again by our own id.
      const lost = saveMethodRequest('pm_2', 'person', { customerReference });
      stub.next('done_but_silent');
      await expect(adapterFor({ timeoutMs: 150 }).saveMethod(lost)).rejects.toBeInstanceOf(
        PaymentOutcomeUnknownError,
      );
      expect(
        await adapter.retrieveSavedMethod(
          savedMethodLookup('pm_2', 'person', { customerReference }),
        ),
      ).toMatchObject({ status: 'requires_action' });
      expect(
        await adapter.retrieveSavedMethod(
          savedMethodLookup('pm_never', 'person', { customerReference }),
        ),
      ).toBeNull();
    });
  });

  describe('retries, time-outs and answers that never came', () => {
    it('SPK-PAY-007: the same attempt sent twice is charged once', async () => {
      const request = await savedCharge('at_twice', 'good');
      const before = stub.captured().length;
      const [first, second] = await Promise.all([
        adapter.createPayment(request),
        adapter.createPayment(request),
      ]);
      expect(second).toEqual(first);
      expect(stub.captured()).toHaveLength(before + 1);
    });

    it('SPK-PAY-007: a broken connection is tried again under the same key: one charge', async () => {
      const request = await savedCharge('at_dropped', 'good');
      const before = stub.captured().length;
      stub.next('done_but_dropped');
      expect(await adapter.createPayment(request)).toMatchObject({ status: 'succeeded' });
      const keys = stub
        .asked('POST', '/v1/payment_intents')
        .map((r) => r.headers['idempotency-key']);
      expect(keys).toEqual(['at_dropped', 'at_dropped']);
      expect(stub.captured()).toHaveLength(before + 1);
    });

    it('SPK-PAY-007: a time-out is unknown, never a failure; the lookup then finds the payment by our own id', async () => {
      const request = await savedCharge('at_silent', 'good');
      stub.next('done_but_silent');
      await expect(adapterFor({ timeoutMs: 150 }).createPayment(request)).rejects.toBeInstanceOf(
        PaymentOutcomeUnknownError,
      );
      expect(await adapter.retrievePayment(paymentLookup('at_silent'))).toMatchObject({
        status: 'succeeded',
      });
      // A page whose address never reached us is found the same way, and can be closed.
      stub.next('done_but_silent');
      await expect(
        adapterFor({ timeoutMs: 150 }).createPayment(paymentRequest('at_silent_page')),
      ).rejects.toBeInstanceOf(PaymentOutcomeUnknownError);
      expect(
        await adapter.cancelPayment(paymentLookup('at_silent_page', { entry: 'hosted_page' })),
      ).toMatchObject({ status: 'canceled' });
    });

    it('SPK-PAY-007: "no record" is an answer; a lookup that failed is not', async () => {
      expect(await adapter.retrievePayment(paymentLookup('at_nowhere'))).toBeNull();
      expect(
        await adapter.retrievePayment(paymentLookup('x', { providerReference: 'pi_missing' })),
      ).toBeNull();
      expect(await adapter.retrievePayment(paymentLookup('x', { submittedAt: null }))).toBeNull();
      stub.next(
        { status: 500, body: {} },
        { status: 502, raw: '<html>' },
        { status: 503, body: {} },
      );
      await expect(adapter.retrievePayment(paymentLookup('at_nowhere'))).rejects.toBeInstanceOf(
        PaymentOutcomeUnknownError,
      );
    });

    it('SPK-PAY-007: a 5xx or a conflict stays unknown; a request the service would not count is refused', async () => {
      const request = await savedCharge('at_500', 'good');
      stub.next(...Array.from({ length: 3 }, () => ({ status: 500, body: {} })));
      await expect(adapter.createPayment(request)).rejects.toBeInstanceOf(
        PaymentOutcomeUnknownError,
      );
      const conflict = {
        status: 409,
        body: { error: { code: 'idempotency_key_in_use', type: 'idempotency_error' } },
      };
      stub.next(conflict, conflict, conflict);
      await expect(adapter.createPayment(request)).rejects.toBeInstanceOf(
        PaymentOutcomeUnknownError,
      );
      const busy = { status: 429, body: { error: { code: 'rate_limit' } } };
      stub.next(busy, busy, busy);
      expect(await adapter.createPayment(request)).toMatchObject({
        status: 'failed',
        failureReason: 'provider_busy',
      });
    });

    it('SPK-PAY-007: a refused key after a try that got no answer proves nothing: the first try may have charged', async () => {
      const logged = vi.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
      for (const status of [401, 403]) {
        const request = await savedCharge(`at_key_${status}`, 'good');
        const before = stub.captured().length;
        const refused = { status, body: { error: { type: 'invalid_request_error' } } };
        stub.next('done_but_dropped', refused);
        await expect(adapter.createPayment(request)).rejects.toBeInstanceOf(
          PaymentOutcomeUnknownError,
        );
        expect(stub.captured()).toHaveLength(before + 1);
      }
      logged.mockRestore();
    });

    it('SPK-PAY-007: an attempt sent again with another amount is unknown, because the first one may have been paid', async () => {
      const request = await savedCharge('at_changed', 'good');
      const before = stub.captured().length;
      await adapter.createPayment(request);
      await expect(
        adapter.createPayment({ ...request, amountMinor: 9_999 }),
      ).rejects.toBeInstanceOf(PaymentOutcomeUnknownError);
      expect(stub.captured()).toHaveLength(before + 1);
    });

    it('SPK-PAY-007: a request that never left charged nothing and says so', async () => {
      const closed = await CardServiceStub.start();
      const nowhere = closed.url;
      await closed.stop();
      const offline = adapterFor({ apiUrl: nowhere });
      expect(await offline.createPayment(await savedCharge('at_off', 'good'))).toMatchObject({
        status: 'failed',
        failureReason: 'provider_unreachable',
      });
      await expect(offline.retrievePayment(paymentLookup('at_off'))).rejects.toBeInstanceOf(
        PaymentOutcomeUnknownError,
      );
    });

    it('§4.14: a refused key is reported to the operator without the key, and a lookup with it stays unknown', async () => {
      const logged = vi.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
      const secretKey = `sk_test_${'9'.repeat(16)}`;
      const wrong = adapterFor({ secretKey });
      expect(await wrong.createPayment(paymentRequest('at_key'))).toMatchObject({
        status: 'failed',
        failureReason: 'invalid_request_error',
      });
      await expect(wrong.retrievePayment(paymentLookup('at_key'))).rejects.toBeInstanceOf(
        PaymentOutcomeUnknownError,
      );
      expect(logged).toHaveBeenCalledWith(expect.stringContaining('PAYMENT_SECRET_KEY'));
      expect(JSON.stringify(logged.mock.calls)).not.toContain(secretKey);
      logged.mockRestore();
    });
  });

  describe('refunds', () => {
    it('SPK-PAY-011: refunds the payment behind the page once, and reads it back with or without its reference', async () => {
      const paid = await adapter.createPayment(await savedCharge('at_refunded', 'good'));
      const request = {
        idempotencyKey: 'rf_1',
        providerPaymentReference: paid.chargeReference as string,
        amountMinor: 4_000,
        currency: 'USD',
        metadata: { organizationId: 'org', refundAttemptId: 'rf_1' },
      };
      const refund = await adapter.createRefund(request);
      expect(refund).toMatchObject({ status: 'succeeded', amountMinor: 4_000, currency: 'USD' });
      expect(await adapter.createRefund(request)).toEqual(refund);
      expect(stub.refunds.size).toBe(1);
      const lookup = {
        idempotencyKey: 'rf_1',
        providerPaymentReference: request.providerPaymentReference,
      };
      expect(await adapter.retrieveRefund({ ...lookup, providerReference: null })).toEqual(refund);
      expect(
        await adapter.retrieveRefund({ ...lookup, providerReference: refund.providerReference }),
      ).toEqual(refund);
      expect(
        await adapter.retrieveRefund({
          ...lookup,
          idempotencyKey: 'rf_none',
          providerReference: null,
        }),
      ).toBeNull();
      // More than is left is a definite refusal.
      expect(
        await adapter.createRefund({ ...request, idempotencyKey: 'rf_2', amountMinor: 9_000 }),
      ).toMatchObject({ status: 'failed', providerReference: null });
    });
  });

  describe('signed events (§4.11)', () => {
    const request = (event: { rawBody: string; signature?: string }, now = SUBMITTED_AT) => ({
      headers: { 'stripe-signature': event.signature },
      rawBody: Buffer.from(event.rawBody),
      now,
    });
    /** What the module is told, checked against its own schema. */
    const read = (event: { rawBody: string; signature: string }) => {
      const reading = adapter.readWebhook(request(event));
      if (reading.outcome !== 'event') throw new Error(`read as ${reading.outcome}`);
      return ProviderEventSchema.parse(reading.event);
    };
    const attemptId = '00000000-0000-7000-8000-0000000000a1';

    it('§4.11: a signature is checked over the exact bytes, with either of two secrets in use, and within five minutes', async () => {
      const event = stub.event('customer.created', { id: 'cus_1' });
      const outcome = (r: ReturnType<typeof request>) => adapter.readWebhook(r).outcome;
      expect(outcome(request(event))).toBe('ignored');
      expect(outcome(request({ ...event, rawBody: `${event.rawBody} ` }))).toBe(
        'invalid_signature',
      );
      expect(outcome(request({ rawBody: event.rawBody }))).toBe('invalid_signature');
      expect(outcome(request({ ...event, signature: 'nonsense' }))).toBe('invalid_signature');
      const other = stub.event('customer.created', { id: 'cus_1' }, { secret: 'whsec_other' });
      expect(outcome(request(other))).toBe('invalid_signature');
      const [time, signed] = event.signature.split(',');
      expect(
        outcome(request({ ...event, signature: `${time},v1=${'0'.repeat(64)},${signed}` })),
      ).toBe('ignored');
      const late = (seconds: number) => new Date(SUBMITTED_AT.getTime() + seconds * 1000);
      expect(outcome(request(event, late(STRIPE_WEBHOOK_TOLERANCE_SECONDS)))).toBe('ignored');
      expect(outcome(request(event, late(STRIPE_WEBHOOK_TOLERANCE_SECONDS + 1)))).toBe(
        'invalid_signature',
      );
      expect(outcome(request(event, late(-STRIPE_WEBHOOK_TOLERANCE_SECONDS - 1)))).toBe(
        'invalid_signature',
      );
    });

    it('SPK-PAY-007: reads a paid, an expired and a refused hosted page, never the page address', async () => {
      const opened = await adapter.createPayment(paymentRequest(attemptId));
      const page = opened.providerReference as string;
      stub.payOnPage(page);
      const session = stub.sessions.get(page) as Record<string, unknown>;
      const paid = stub.event('checkout.session.completed', session);
      expect(read(paid)).toEqual({
        id: paid.id,
        type: 'payment.succeeded',
        data: {
          organizationId: '00000000-0000-7000-8000-000000000001',
          paymentAttemptId: attemptId,
          providerReference: page,
          chargeReference: session['payment_intent'],
          amountMinor: 10_000,
          currency: 'USD',
        },
      });
      expect(
        read(stub.event('checkout.session.completed', { ...session, payment_status: 'unpaid' }))
          .type,
      ).toBe('payment.processing');
      const expired = read(
        stub.event('checkout.session.expired', { ...session, url: 'https://pages.invalid/x' }),
      );
      expect(expired).toMatchObject({
        type: 'payment.canceled',
        data: { failureReason: 'hosted_page_expired' },
      });
      expect(JSON.stringify(expired)).not.toContain('pages.invalid');
      // The payment behind the page speaks of one card, not of the page: it is not read.
      const behind = stub.intents.get(String(session['payment_intent'])) as Record<string, unknown>;
      expect(
        adapter.readWebhook(request(stub.event('payment_intent.payment_failed', behind))).outcome,
      ).toBe('ignored');
    });

    it('SPK-PAY-017: reads the events of a saved card, and never its client secret', async () => {
      const savedAttempt = '00000000-0000-7000-8000-0000000000a2';
      const paid = await adapter.createPayment(await savedCharge(savedAttempt, 'good'));
      const intent = stub.intents.get(paid.providerReference as string) as Record<string, unknown>;
      const succeeded = read(stub.event('payment_intent.succeeded', intent));
      expect(succeeded).toMatchObject({
        type: 'payment.succeeded',
        data: { paymentAttemptId: savedAttempt, chargeReference: paid.providerReference },
      });
      expect(JSON.stringify(succeeded)).not.toContain('secret');
      expect(
        read(
          stub.event('payment_intent.payment_failed', {
            ...intent,
            last_payment_error: { code: 'card_declined', decline_code: 'expired_card' },
          }),
        ),
      ).toMatchObject({ type: 'payment.failed', data: { failureReason: 'expired_card' } });
    });

    it('SPK-PAY-011: reads refunds, made here or by hand', async () => {
      const refund = { id: 're_1', amount: 500, currency: 'usd', payment_intent: 'pi_1' };
      expect(
        read(stub.event('refund.updated', { ...refund, status: 'succeeded', metadata: {} })),
      ).toMatchObject({
        type: 'refund.succeeded',
        data: { providerReference: 're_1', chargeReference: 'pi_1', amountMinor: 500 },
      });
      expect(
        read(
          stub.event('refund.failed', {
            ...refund,
            status: 'failed',
            failure_reason: 'expired_or_canceled_card',
            metadata: { refundAttemptId: attemptId },
          }),
        ),
      ).toMatchObject({
        type: 'refund.failed',
        data: { refundAttemptId: attemptId, failureReason: 'expired_or_canceled_card' },
      });
      const pending = stub.event('refund.created', { ...refund, status: 'pending', metadata: {} });
      expect(adapter.readWebhook(request(pending)).outcome).toBe('ignored');
    });

    it('SPK-PAY-011: reads a dispute with its reply-by date and every movement of money', async () => {
      const paid = await adapter.createPayment(await savedCharge('at_disputed', 'good'));
      const id = stub.openDispute(paid.chargeReference as string);
      const dispute = () => stub.disputes.get(id) as Record<string, unknown>;
      expect(read(stub.event('charge.dispute.created', dispute()))).toMatchObject({
        type: 'dispute.changed',
        data: {
          providerReference: id,
          chargeReference: paid.chargeReference,
          status: 'needs_response',
          amountMinor: 10_000,
          reason: 'fraudulent',
          replyBy: new Date(SUBMITTED_AT.getTime() + 7 * 86_400_000).toISOString(),
          movements: [{ amountMinor: -10_000, feeMinor: 1500 }],
        },
      });
      stub.moveDispute(id, 'won');
      expect(read(stub.event('charge.dispute.closed', dispute()))).toMatchObject({
        data: { status: 'won', movements: [{ amountMinor: -10_000 }, { amountMinor: 10_000 }] },
      });
      const inquiry = stub.openDispute(paid.chargeReference as string, { inquiry: true });
      expect(
        read(
          stub.event(
            'charge.dispute.created',
            stub.disputes.get(inquiry) as Record<string, unknown>,
          ),
        ),
      ).toMatchObject({ data: { status: 'inquiry', movements: [] } });
    });

    it('§4.11: acknowledges what is not ours: other events, other accounts’ payments, and live events in a test set-up', async () => {
      const outcome = (event: { rawBody: string; signature: string }) =>
        adapter.readWebhook(request(event)).outcome;
      expect(outcome(stub.event('balance.available', { id: 'bal' }))).toBe('ignored');
      expect(
        outcome(
          stub.event('checkout.session.completed', {
            id: 'cs_other',
            mode: 'payment',
            metadata: {},
          }),
        ),
      ).toBe('ignored');
      const ours = { id: 'cs_1', mode: 'payment', metadata: { paymentAttemptId: attemptId } };
      expect(outcome(stub.event('checkout.session.expired', ours, { livemode: true }))).toBe(
        'ignored',
      );
      expect(outcome(stub.event('checkout.session.expired', ours))).toBe('event');
    });
  });
});
