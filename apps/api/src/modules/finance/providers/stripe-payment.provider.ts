import { createHmac, timingSafeEqual } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { Logger } from '@nestjs/common';
import {
  PaymentOutcomeUnknownError,
  type CreatePaymentRequest,
  type CreateRefundRequest,
  type PaymentProviderPort,
  type PaymentWebhookReading,
  type PaymentWebhookRequest,
  type ProviderClientConfiguration,
  type ProviderCustomer,
  type ProviderMethodLookup,
  type ProviderPaymentLookup,
  type ProviderPaymentResult,
  type ProviderRefundLookup,
  type ProviderRefundResult,
  type ProviderSaveMethodResult,
  type ProviderSavedMethod,
  type SaveMethodRequest,
} from '../finance.ports';
import type { ProviderDisputeStatus, ProviderEvent } from '../provider-events';
import { exchangeForm, type FormAnswer, type FormValue } from './form-http';

export const STRIPE_PAYMENTS_PROVIDER = 'stripe';
export const STRIPE_SIGNATURE_HEADER = 'stripe-signature';
/**
 * The API version every request names, so an account's own default never changes an answer's shape
 * (https://docs.stripe.com/api/versioning). A webhook endpoint has a version of its own: create it
 * with this one (https://docs.stripe.com/webhooks#api-versions).
 */
export const STRIPE_API_VERSION = '2026-12-16.endive';
/** A signature older or newer than this is refused (https://docs.stripe.com/webhooks#replay-attacks). */
export const STRIPE_WEBHOOK_TOLERANCE_SECONDS = 300;
/**
 * A Checkout Session's `expires_at` is between 30 minutes and 24 hours after its creation
 * (https://docs.stripe.com/api/checkout/sessions/create). One minute more allows for clocks.
 */
const PAGE_SHORTEST_MS = 31 * 60_000;
const PAGE_LONGEST_MS = 24 * 60 * 60_000 - 60_000;
/** A lookup without a reference reads what was created around the call, at most this many pages. */
const LOOKUP_BEFORE_MS = 10 * 60_000;
const LOOKUP_AFTER_MS = 60 * 60_000;
const LOOKUP_PAGES = 10;
/** Marks the payment behind a hosted page: a card refused there is not the end of the payment. */
const ENTRY_HOSTED_PAGE = 'hosted_page';

export interface StripePaymentSettings {
  secretKey: string;
  webhookSecret: string;
  publishableKey: string;
  /** `https://api.stripe.com`, or a local stub in tests. */
  apiUrl: string;
  /** Where the provider's own card page is served from. */
  pageOrigin: string;
  /** All tries of one call together. */
  timeoutMs: number;
  /** Waits between tries of one call (https://docs.stripe.com/error-low-level#idempotency). */
  retryDelaysMs?: readonly number[];
}

type Json = Record<string, unknown>;

/** What a call came to: an object, a definite refusal, or nothing certain (thrown). */
type CallResult =
  { ok: true; object: Json } | { ok: false; status: number | null; code: string; error: Json };

/**
 * The card processor over plain HTTPS (§5.2; DEC-019 is pending, so it runs only where
 * `PAYMENT_PROVIDER` selects it, `PROVIDER_DECISIONS` records the decision and every setting is
 * present). It speaks the documented REST API with no SDK:
 *
 * - **A card is entered on the provider's own page** (a Checkout Session,
 *   https://docs.stripe.com/payments/checkout, https://docs.stripe.com/api/checkout/sessions). No
 *   card number reaches this process, so none can be stored or logged (§4.14).
 * - **A saved card** is charged with a PaymentIntent created and confirmed in one call
 *   (https://docs.stripe.com/api/payment_intents/create,
 *   https://docs.stripe.com/payments/save-and-reuse#charge-saved-payment-method).
 * - **One charge per attempt**: the attempt's id is the `Idempotency-Key`, so a repeated call
 *   answers the first outcome (https://docs.stripe.com/api/idempotent_requests). A session takes
 *   at most one payment, and the page is closed (expired) before money is taken another way.
 * - **Unknown stays unknown** (SPK-PAY-007): a time-out, a broken connection, a 5xx or a 409
 *   throws. It is settled by a webhook or a lookup, never by assuming
 *   (https://docs.stripe.com/error-low-level). Only a 4xx is a refusal, with nothing charged.
 * - **What a person sees or is** never leaves: metadata carries this system's ids only.
 *
 * Tests run against a local stub that behaves as documented; nothing in them can reach the
 * service.
 */
export class StripePaymentProvider implements PaymentProviderPort {
  readonly name = STRIPE_PAYMENTS_PROVIDER;
  readonly hostsCardEntry = true;
  readonly clientConfiguration: ProviderClientConfiguration;
  private readonly logger = new Logger('StripePaymentProvider');
  private readonly livemode: boolean;
  private readonly retryDelaysMs: readonly number[];

  constructor(private readonly settings: StripePaymentSettings) {
    this.clientConfiguration = {
      cardEntry: 'hosted_page',
      publishableKey: settings.publishableKey,
      pageOrigin: settings.pageOrigin,
    };
    this.livemode = /^[sr]k_live_/u.test(settings.secretKey);
    this.retryDelaysMs = settings.retryDelaysMs ?? [300, 1000];
  }

  // -------------------------------------------------------------------------------------------
  // Payments
  // -------------------------------------------------------------------------------------------

  async createPayment(request: CreatePaymentRequest): Promise<ProviderPaymentResult> {
    const metadata = {
      organizationId: request.metadata.organizationId,
      paymentAttemptId: request.metadata.paymentAttemptId,
    };
    const refused = (code: string): ProviderPaymentResult => ({
      providerReference: null,
      status: 'failed',
      amountMinor: request.amountMinor,
      currency: request.currency,
      feeMinor: null,
      actionPayload: null,
      failureReason: code,
    });
    if (request.entry === 'hosted_page') {
      if (!request.returnUrl) throw new Error('a hosted page needs an address to return to');
      const marked = { ...metadata, entry: ENTRY_HOSTED_PAGE };
      const created = await this.post('/v1/checkout/sessions', request.idempotencyKey, {
        mode: 'payment',
        client_reference_id: request.metadata.paymentAttemptId,
        // One card payment, nothing that settles days later while a place is held.
        allowed_payment_method_types: ['card'],
        line_items: [
          {
            quantity: 1,
            price_data: {
              currency: request.currency.toLowerCase(),
              unit_amount: request.amountMinor,
              product_data: { name: request.page?.description ?? 'Payment' },
            },
          },
        ],
        // Both ways back are the same address on purpose: it proves nothing about the payment
        // (https://docs.stripe.com/checkout/fulfillment).
        success_url: request.returnUrl,
        cancel_url: request.returnUrl,
        expires_at: pageCloses(request.submittedAt, request.page?.closesAt ?? null),
        metadata: marked,
        payment_intent_data: { metadata: marked },
      });
      return created.ok ? this.fromSession(created.object) : refused(created.code);
    }
    if (!request.savedMethod?.customerReference) {
      // Card details are entered on the hosted page; a one-time token has no meaning here.
      return refused('payment_method_not_accepted');
    }
    const created = await this.post('/v1/payment_intents', request.idempotencyKey, {
      amount: request.amountMinor,
      currency: request.currency.toLowerCase(),
      customer: request.savedMethod.customerReference,
      payment_method: request.paymentMethodRef,
      allowed_payment_method_types: ['card'],
      confirm: true,
      // Nobody is there to answer the bank: it declines instead of opening a challenge
      // (https://docs.stripe.com/api/payment_intents/create#create_payment_intent-off_session).
      ...(request.offSession ? { off_session: true } : { return_url: request.returnUrl }),
      metadata,
      expand: ['latest_charge.balance_transaction'],
    });
    if (created.ok) return this.fromIntent(created.object);
    // A declined card answers 402 with the payment it refused
    // (https://docs.stripe.com/api/errors#errors-payment_intent).
    const intent = record(created.error['payment_intent']);
    return {
      ...refused(created.code),
      providerReference: text(intent?.['id']),
      chargeReference: text(intent?.['id']),
    };
  }

  async retrievePayment(lookup: ProviderPaymentLookup): Promise<ProviderPaymentResult | null> {
    const reference = lookup.providerReference ?? (await this.findPayment(lookup));
    if (!reference) return null;
    return isSession(reference) ? this.readSession(reference) : this.readIntent(reference);
  }

  async cancelPayment(lookup: ProviderPaymentLookup): Promise<ProviderPaymentResult | null> {
    const reference = lookup.providerReference ?? (await this.findPayment(lookup));
    if (!reference) return null;
    // A session's payment cannot be canceled by itself; the page is expired
    // (https://docs.stripe.com/api/checkout/sessions/expire). Each is refused with a 4xx once it
    // is too late, and the object then says what happened instead.
    const closed = isSession(reference)
      ? await this.post(`/v1/checkout/sessions/${enc(reference)}/expire`, null, {})
      : await this.post(`/v1/payment_intents/${enc(reference)}/cancel`, null, {
          cancellation_reason: 'abandoned',
        });
    if (closed.ok) {
      return isSession(reference)
        ? this.fromSession(closed.object)
        : this.fromIntent(closed.object);
    }
    return isSession(reference) ? this.readSession(reference) : this.readIntent(reference);
  }

  private async readSession(id: string): Promise<ProviderPaymentResult | null> {
    const session = await this.read(`/v1/checkout/sessions/${enc(id)}`, {
      expand: ['payment_intent.latest_charge.balance_transaction'],
    });
    return session ? this.fromSession(session) : null;
  }

  private async readIntent(id: string): Promise<ProviderPaymentResult | null> {
    const intent = await this.read(`/v1/payment_intents/${enc(id)}`, {
      expand: ['latest_charge.balance_transaction'],
    });
    return intent ? this.fromIntent(intent) : null;
  }

  /**
   * The provider's id of a payment whose creation we never heard about. An idempotent call is not
   * repeated to find out, because that would make the payment if the first call never arrived;
   * what was created around that time is read instead and matched on our own id
   * (https://docs.stripe.com/error-low-level#network-errors).
   */
  private async findPayment(lookup: ProviderPaymentLookup): Promise<string | null> {
    if (!lookup.submittedAt) return null; // never handed over
    const path = lookup.entry === 'hosted_page' ? '/v1/checkout/sessions' : '/v1/payment_intents';
    return this.search(path, createdAround(lookup.submittedAt), (item) => {
      return record(item['metadata'])?.['paymentAttemptId'] === lookup.idempotencyKey;
    });
  }

  private fromSession(session: Json): ProviderPaymentResult {
    const intent = session['payment_intent'];
    const expanded = record(intent);
    const base = {
      providerReference: must(session['id']),
      chargeReference: text(expanded?.['id'] ?? intent),
      amountMinor: number(session['amount_total']),
      currency: currency(session['currency']),
      feeMinor: null,
      actionPayload: null,
      failureReason: null,
    };
    switch (session['status']) {
      case 'open': {
        const url = address(session['url']);
        if (url && originOf(url) !== this.settings.pageOrigin) {
          // The apps open pages of the configured origin only: say which setting is wrong.
          this.logger.error(
            `card pages are served from ${originOf(url)}, not PAYMENT_PAGE_ORIGIN (${this.settings.pageOrigin})`,
          );
        }
        return {
          ...base,
          status: 'requires_action',
          actionPayload: url
            ? { type: 'hosted_page', url, expiresAt: instant(session['expires_at']) }
            : null,
        };
      }
      case 'expired':
        return { ...base, status: 'canceled', failureReason: 'hosted_page_expired' };
      case 'complete':
        return session['payment_status'] === 'paid'
          ? { ...base, status: 'succeeded', feeMinor: expanded ? feeOf(expanded) : null }
          : { ...base, status: 'processing' };
      default:
        throw new PaymentOutcomeUnknownError(
          'the processor answered a page state it does not name',
        );
    }
  }

  private fromIntent(intent: Json): ProviderPaymentResult {
    const id = must(intent['id']);
    const base = {
      providerReference: id,
      chargeReference: id,
      amountMinor: number(intent['amount']),
      currency: currency(intent['currency']),
      feeMinor: null,
      actionPayload: null,
      failureReason: null,
    };
    switch (intent['status']) {
      case 'succeeded':
        return { ...base, status: 'succeeded', feeMinor: feeOf(intent) };
      case 'processing':
        return { ...base, status: 'processing' };
      case 'canceled':
        return {
          ...base,
          status: 'canceled',
          failureReason: text(intent['cancellation_reason']) ?? 'canceled',
        };
      case 'requires_action': {
        // https://docs.stripe.com/api/payment_intents/object#payment_intent_object-next_action
        const redirect = record(record(intent['next_action'])?.['redirect_to_url']);
        const url = address(redirect?.['url']);
        return {
          ...base,
          status: 'requires_action',
          actionPayload: url ? { type: 'authenticate', url } : null,
        };
      }
      case 'requires_payment_method': {
        const error = record(intent['last_payment_error']);
        return {
          ...base,
          status: 'failed',
          failureReason: text(error?.['decline_code']) ?? text(error?.['code']) ?? 'card_declined',
        };
      }
      default:
        throw new PaymentOutcomeUnknownError(
          'the processor answered a payment state this adapter does not use',
        );
    }
  }

  // -------------------------------------------------------------------------------------------
  // Refunds (https://docs.stripe.com/api/refunds, https://docs.stripe.com/refunds)
  // -------------------------------------------------------------------------------------------

  async createRefund(request: CreateRefundRequest): Promise<ProviderRefundResult> {
    const created = await this.post('/v1/refunds', request.idempotencyKey, {
      payment_intent: request.providerPaymentReference,
      amount: request.amountMinor,
      metadata: {
        organizationId: request.metadata.organizationId,
        refundAttemptId: request.metadata.refundAttemptId,
      },
    });
    if (created.ok) return fromRefund(created.object);
    return {
      providerReference: null,
      status: 'failed',
      amountMinor: request.amountMinor,
      currency: request.currency,
      failureReason: created.code,
    };
  }

  async retrieveRefund(lookup: ProviderRefundLookup): Promise<ProviderRefundResult | null> {
    let reference = lookup.providerReference;
    if (!reference && lookup.providerPaymentReference) {
      reference = await this.search(
        '/v1/refunds',
        { payment_intent: lookup.providerPaymentReference },
        (item) => record(item['metadata'])?.['refundAttemptId'] === lookup.idempotencyKey,
      );
    }
    if (!reference) return null;
    const refund = await this.read(`/v1/refunds/${enc(reference)}`, {});
    return refund ? fromRefund(refund) : null;
  }

  // -------------------------------------------------------------------------------------------
  // Saved cards (SPK-PAY-017)
  // -------------------------------------------------------------------------------------------

  /** https://docs.stripe.com/api/customers/create — with our ids only, no name or address. */
  async createCustomer(request: {
    idempotencyKey: string;
    metadata: { organizationId: string; personId: string };
  }): Promise<{ customerReference: string }> {
    const created = await this.post('/v1/customers', request.idempotencyKey, {
      metadata: request.metadata,
    });
    if (!created.ok) {
      throw new PaymentOutcomeUnknownError(`the processor refused a customer (${created.code})`);
    }
    return { customerReference: must(created.object['id']) };
  }

  /**
   * A Checkout Session in setup mode saves a card without charging it
   * (https://docs.stripe.com/payments/checkout/save-and-reuse).
   */
  async saveMethod(request: SaveMethodRequest): Promise<ProviderSaveMethodResult> {
    if (request.setupToken !== null || !request.customerReference || !request.returnUrl) {
      return { status: 'failed', failureReason: 'payment_method_not_accepted' };
    }
    const metadata = {
      organizationId: request.metadata.organizationId,
      paymentMethodId: request.metadata.paymentMethodId,
    };
    const created = await this.post('/v1/checkout/sessions', request.idempotencyKey, {
      mode: 'setup',
      customer: request.customerReference,
      client_reference_id: request.metadata.paymentMethodId,
      allowed_payment_method_types: ['card'],
      success_url: request.returnUrl,
      cancel_url: request.returnUrl,
      expires_at: pageCloses(request.submittedAt, null),
      metadata,
      setup_intent_data: { metadata },
    });
    if (!created.ok) return { status: 'failed', failureReason: created.code };
    return this.fromSetup(created.object);
  }

  async retrieveSavedMethod(
    lookup: ProviderMethodLookup,
  ): Promise<ProviderSaveMethodResult | null> {
    const reference =
      lookup.setupReference ??
      (lookup.submittedAt
        ? await this.search(
            '/v1/checkout/sessions',
            createdAround(lookup.submittedAt),
            (item) => record(item['metadata'])?.['paymentMethodId'] === lookup.idempotencyKey,
          )
        : null);
    if (!reference) return null;
    const session = await this.read(`/v1/checkout/sessions/${enc(reference)}`, {
      expand: ['setup_intent.payment_method'],
    });
    return session ? this.fromSetup(session) : null;
  }

  private fromSetup(session: Json): ProviderSaveMethodResult {
    if (session['status'] === 'open') {
      const url = address(session['url']);
      if (!url)
        throw new PaymentOutcomeUnknownError('the processor answered a page with no address');
      return {
        status: 'requires_action',
        setupReference: must(session['id']),
        actionPayload: { type: 'hosted_page', url, expiresAt: instant(session['expires_at']) },
      };
    }
    if (session['status'] === 'expired') {
      return { status: 'failed', failureReason: 'hosted_page_expired' };
    }
    const saved = savedCard(record(record(session['setup_intent'])?.['payment_method']));
    if (session['status'] !== 'complete' || !saved) {
      throw new PaymentOutcomeUnknownError('the processor has not said which card was saved');
    }
    return { status: 'saved', ...saved };
  }

  /** https://docs.stripe.com/api/payment_methods/customer_list */
  async listSavedMethods(customer: ProviderCustomer): Promise<ProviderSavedMethod[]> {
    if (!customer.customerReference) return [];
    const found: ProviderSavedMethod[] = [];
    await this.search(
      `/v1/customers/${enc(customer.customerReference)}/payment_methods`,
      { type: 'card' },
      (item) => {
        const saved = savedCard(item);
        if (saved) found.push(saved);
        return false;
      },
    );
    return found;
  }

  /** https://docs.stripe.com/api/payment_methods/detach — a detached card can never be charged. */
  async removeSavedMethod(methodReference: string): Promise<void> {
    const path = `/v1/payment_methods/${enc(methodReference)}`;
    const detached = await this.post(`${path}/detach`, null, {});
    if (detached.ok) return;
    const current = await this.read(path, {});
    if (current && current['customer']) {
      throw new PaymentOutcomeUnknownError(`the card is still saved there (${detached.code})`);
    }
  }

  // -------------------------------------------------------------------------------------------
  // Webhooks (https://docs.stripe.com/webhooks)
  // -------------------------------------------------------------------------------------------

  readWebhook(request: PaymentWebhookRequest): PaymentWebhookReading {
    const problem = signatureProblem(request, this.settings.webhookSecret);
    if (problem) return { outcome: 'invalid_signature', reason: problem };
    let event: Json | null = null;
    try {
      event = record(JSON.parse(request.rawBody.toString('utf8')));
    } catch {
      // Signed, but no JSON: nothing of it can be a payment of ours.
    }
    const eventId = text(event?.['id']);
    const eventType = text(event?.['type']);
    const ignored: PaymentWebhookReading = { outcome: 'ignored', eventId, eventType };
    const object = record(record(event?.['data'])?.['object']);
    if (!event || !eventId || !eventType || !object) return ignored;
    // A test-mode event never speaks for live money, nor the other way round.
    if (event['livemode'] !== this.livemode) return ignored;
    const read = readEvent(eventType, object);
    return read ? { outcome: 'event', event: { ...read, id: eventId } } : ignored;
  }

  // -------------------------------------------------------------------------------------------
  // Calls
  // -------------------------------------------------------------------------------------------

  /**
   * A command. Tried again within the time allowed when the processor asks for it or the
   * connection fails, always with the same idempotency key, so every try is the same request
   * (https://docs.stripe.com/error-low-level). Commands without a key are the ones the API makes
   * safe to repeat by themselves (expire, cancel, detach).
   */
  private async post(
    path: string,
    idempotencyKey: string | null,
    fields: Record<string, FormValue>,
  ): Promise<CallResult> {
    return this.call('POST', path, fields, idempotencyKey);
  }

  /** An object by id, or null when the processor has none. Any other refusal is not an answer. */
  private async read(path: string, fields: Record<string, FormValue>): Promise<Json | null> {
    const answer = await this.call('GET', path, fields, null);
    if (answer.ok) return answer.object;
    if (answer.status === 404) return null;
    throw new PaymentOutcomeUnknownError(`the processor refused a lookup (${answer.code})`);
  }

  /**
   * Walks a list until `matches` says so and answers that object's id
   * (https://docs.stripe.com/api/pagination). A list longer than the walk is not proof of absence.
   */
  private async search(
    path: string,
    fields: Record<string, FormValue>,
    matches: (item: Json) => boolean,
  ): Promise<string | null> {
    let after: string | null = null;
    for (let page = 0; page < LOOKUP_PAGES; page += 1) {
      const list: Json | null = await this.read(path, {
        ...fields,
        limit: 100,
        starting_after: after,
      });
      const items = Array.isArray(list?.['data']) ? (list['data'] as unknown[]) : [];
      for (const item of items) {
        const object = record(item);
        if (object && matches(object)) return must(object['id']);
      }
      if (list?.['has_more'] !== true || items.length === 0) return null;
      after = must(record(items[items.length - 1])?.['id']);
    }
    throw new PaymentOutcomeUnknownError('too many records to be sure there is none');
  }

  private async call(
    method: 'GET' | 'POST',
    path: string,
    fields: Record<string, FormValue>,
    idempotencyKey: string | null,
  ): Promise<CallResult> {
    const signal = AbortSignal.timeout(this.settings.timeoutMs);
    let everSent = false;
    /** An earlier try of this command may have been carried out, and nothing said so. */
    let unanswered: boolean;
    let last: FormAnswer;
    for (let attempt = 0; ; attempt += 1) {
      unanswered = everSent && method === 'POST';
      last = await exchangeForm(method, `${this.settings.apiUrl}${path}`, {
        headers: {
          authorization: `Bearer ${this.settings.secretKey}`,
          'stripe-version': STRIPE_API_VERSION,
          'user-agent': 'sportspark-api',
          ...(idempotencyKey ? { 'idempotency-key': idempotencyKey } : {}),
        },
        fields,
        signal,
      });
      if (last.kind !== 'not_sent' && !tooBusy(last)) everSent = true;
      const wait = this.retryDelaysMs[attempt];
      if (!mayTryAgain(last) || wait === undefined || signal.aborted) break;
      try {
        await delay(wait, undefined, { signal });
      } catch {
        break; // the time for the call is up
      }
    }
    if (last.kind === 'answered') {
      const { status } = last;
      if (status >= 200 && status < 300) {
        const object = record(last.body);
        if (!object) throw new PaymentOutcomeUnknownError('the processor answered no object');
        return { ok: true, object };
      }
      const error = record(record(last.body)?.['error']) ?? {};
      const code = text(error['decline_code']) ?? text(error['code']) ?? text(error['type']);
      if (status === 401 || status === 403) {
        this.logger.error(
          `the processor refused PAYMENT_SECRET_KEY (${status}, ${code ?? 'no code'})`,
        );
        // The key is judged before the idempotency key is looked at, so this says nothing about an
        // earlier try that got no answer: that one may have charged.
        if (unanswered) throw new PaymentOutcomeUnknownError(`the processor answered ${status}`);
      }
      // Not run at all: the limit counts requests, it does not start them
      // (https://docs.stripe.com/rate-limits).
      if (status === 429 && !everSent) {
        return { ok: false, status, code: 'provider_busy', error };
      }
      // The key was used before with other parameters: what became of that first request is not in
      // this answer (https://docs.stripe.com/api/idempotent_requests).
      const usedBefore = error['type'] === 'idempotency_error';
      // A 4xx was judged and refused; 409 is a second copy of a request still running.
      if (status >= 400 && status < 500 && status !== 409 && status !== 429 && !usedBefore) {
        return { ok: false, status, code: code ?? `provider_refused_${status}`, error };
      }
      throw new PaymentOutcomeUnknownError(`the processor answered ${status}`);
    }
    if (last.kind === 'not_sent' && !everSent && method === 'POST') {
      return { ok: false, status: null, code: 'provider_unreachable', error: {} };
    }
    throw new PaymentOutcomeUnknownError(last.error);
  }
}

// ---------------------------------------------------------------------------------------------
// Reading the processor's objects
// ---------------------------------------------------------------------------------------------

function tooBusy(answer: FormAnswer): boolean {
  return answer.kind === 'answered' && answer.status === 429;
}

function mayTryAgain(answer: FormAnswer): boolean {
  if (answer.kind !== 'answered') return true;
  const asked = answer.headers.get('stripe-should-retry');
  if (asked !== null) return asked === 'true';
  return answer.status === 409 || answer.status === 429 || answer.status >= 500;
}

function record(value: unknown): Json | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Json)
    : null;
}

function text(value: unknown): string | null {
  return typeof value === 'string' && value !== '' ? value.slice(0, 200) : null;
}

/** An address keeps its whole length (a hosted page's is long). */
function address(value: unknown): string | null {
  return typeof value === 'string' && value !== '' ? value : null;
}

function must(value: unknown): string {
  const id = text(value);
  if (!id) throw new PaymentOutcomeUnknownError('the processor answered an object without an id');
  return id;
}

function number(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value)) {
    throw new PaymentOutcomeUnknownError('the processor answered no amount');
  }
  return value;
}

function currency(value: unknown): string {
  return must(value).toUpperCase();
}

function instant(value: unknown): string {
  return new Date(number(value) * 1000).toISOString();
}

function enc(id: string): string {
  return encodeURIComponent(id);
}

function originOf(url: string): string {
  try {
    return new URL(url).origin;
  } catch {
    return 'an address that is no address';
  }
}

/** Ids carry their kind (https://docs.stripe.com/api/checkout/sessions/object#checkout_session_object-id). */
function isSession(reference: string): boolean {
  return reference.startsWith('cs_');
}

function pageCloses(opened: Date, closesAt: Date | null): number {
  const from = opened.getTime();
  const wanted = closesAt?.getTime() ?? 0;
  return Math.floor(
    Math.min(Math.max(wanted, from + PAGE_SHORTEST_MS), from + PAGE_LONGEST_MS) / 1000,
  );
}

function createdAround(submittedAt: Date): Record<string, FormValue> {
  return {
    created: {
      gte: Math.floor((submittedAt.getTime() - LOOKUP_BEFORE_MS) / 1000),
      lte: Math.ceil((submittedAt.getTime() + LOOKUP_AFTER_MS) / 1000),
    },
  };
}

/**
 * The processor's fee of a captured payment (https://docs.stripe.com/api/balance_transactions/object
 * `fee`). Null until the processor has booked it, which can be after the capture.
 */
function feeOf(intent: Json): number | null {
  const booked = record(record(intent['latest_charge'])?.['balance_transaction']);
  const fee = booked?.['fee'];
  return typeof fee === 'number' && Number.isSafeInteger(fee) && fee >= 0 ? fee : null;
}

/** https://docs.stripe.com/api/refunds/object#refund_object-status */
function refundStatus(value: unknown): ProviderRefundResult['status'] {
  if (value === 'succeeded') return 'succeeded';
  if (value === 'failed' || value === 'canceled') return 'failed';
  return 'processing';
}

function fromRefund(refund: Json): ProviderRefundResult {
  const status = refundStatus(refund['status']);
  return {
    providerReference: must(refund['id']),
    status,
    amountMinor: number(refund['amount']),
    currency: currency(refund['currency']),
    failureReason:
      status === 'failed'
        ? (text(refund['failure_reason']) ?? text(refund['status']) ?? 'failed')
        : null,
  };
}

/** What a customer recognises a card by; null when the method is no card. */
function savedCard(method: Json | null): ProviderSavedMethod | null {
  const card = record(method?.['card']);
  const reference = text(method?.['id']);
  const last4 = text(card?.['last4']);
  if (!card || !reference || !last4) return null;
  return {
    methodReference: reference,
    display: {
      brand: text(card['brand']) ?? 'card',
      last4,
      expMonth: number(card['exp_month']),
      expYear: number(card['exp_year']),
    },
  };
}

type EventRead = ProviderEvent extends infer E
  ? E extends unknown
    ? Omit<E, 'id'>
    : never
  : never;

/** An event of ours in this module's words, or null when it says nothing a payment here needs. */
function readEvent(type: string, object: Json): EventRead | null {
  if (type.startsWith('charge.dispute.')) return readDispute(object);
  const metadata = record(object['metadata']) ?? {};
  const organizationId = text(metadata['organizationId']) ?? undefined;
  if (type.startsWith('checkout.session.')) {
    const paymentAttemptId = text(metadata['paymentAttemptId']);
    // A page that saves a card is read when the customer comes back, or by the worker.
    if (object['mode'] !== 'payment' || !paymentAttemptId) return null;
    const read = SESSION_EVENTS[type]?.(object);
    if (!read) return null;
    return {
      type: read,
      data: {
        organizationId,
        paymentAttemptId,
        providerReference: must(object['id']),
        ...(read === 'payment.succeeded'
          ? { chargeReference: text(object['payment_intent']) ?? undefined }
          : {}),
        ...amounts(object['amount_total'], object['currency']),
        ...(read === 'payment.canceled' ? { failureReason: 'hosted_page_expired' } : {}),
        ...(read === 'payment.failed' ? { failureReason: 'payment_failed' } : {}),
      },
    };
  }
  if (type.startsWith('payment_intent.')) {
    const paymentAttemptId = text(metadata['paymentAttemptId']);
    const read = INTENT_EVENTS[type];
    // Behind a hosted page the session speaks: a card refused there may be followed by another.
    if (!read || !paymentAttemptId || metadata['entry'] === ENTRY_HOSTED_PAGE) return null;
    const error = record(object['last_payment_error']);
    return {
      type: read,
      data: {
        organizationId,
        paymentAttemptId,
        providerReference: must(object['id']),
        ...(read === 'payment.succeeded' ? { chargeReference: must(object['id']) } : {}),
        ...amounts(object['amount'], object['currency']),
        ...(read === 'payment.failed'
          ? {
              failureReason:
                text(error?.['decline_code']) ?? text(error?.['code']) ?? 'card_declined',
            }
          : {}),
        ...(read === 'payment.canceled'
          ? { failureReason: text(object['cancellation_reason']) ?? 'canceled' }
          : {}),
      },
    };
  }
  if (type.startsWith('refund.')) {
    const status = refundStatus(object['status']);
    if (status === 'processing') return null;
    return {
      type: status === 'succeeded' ? 'refund.succeeded' : 'refund.failed',
      data: {
        organizationId,
        // Absent on a refund made by hand at the processor: finance is told of it.
        refundAttemptId: text(metadata['refundAttemptId']) ?? undefined,
        providerReference: must(object['id']),
        chargeReference: text(object['payment_intent']) ?? undefined,
        ...amounts(object['amount'], object['currency']),
        ...(status === 'failed'
          ? { failureReason: text(object['failure_reason']) ?? 'refund_failed' }
          : {}),
      },
    };
  }
  return null;
}

/** https://docs.stripe.com/api/events/types and https://docs.stripe.com/checkout/fulfillment */
const SESSION_EVENTS: Record<
  string,
  (
    session: Json,
  ) => 'payment.succeeded' | 'payment.processing' | 'payment.failed' | 'payment.canceled'
> = {
  'checkout.session.completed': (session) =>
    session['payment_status'] === 'paid' ? 'payment.succeeded' : 'payment.processing',
  'checkout.session.async_payment_succeeded': () => 'payment.succeeded',
  'checkout.session.async_payment_failed': () => 'payment.failed',
  'checkout.session.expired': () => 'payment.canceled',
};
const INTENT_EVENTS: Record<
  string,
  'payment.succeeded' | 'payment.processing' | 'payment.failed' | 'payment.canceled'
> = {
  'payment_intent.succeeded': 'payment.succeeded',
  'payment_intent.processing': 'payment.processing',
  'payment_intent.payment_failed': 'payment.failed',
  'payment_intent.canceled': 'payment.canceled',
};

function amounts(amount: unknown, code: unknown): { amountMinor?: number; currency?: string } {
  return {
    ...(typeof amount === 'number' ? { amountMinor: amount } : {}),
    ...(typeof code === 'string' ? { currency: code.toUpperCase() } : {}),
  };
}

/**
 * https://docs.stripe.com/api/disputes/object#dispute_object-status. A `warning_*` dispute is an
 * inquiry: the bank asks and no money has moved. A status this list does not know is treated as
 * one still being looked at, never as decided.
 */
const DISPUTE_STATUS: Record<string, ProviderDisputeStatus> = {
  warning_needs_response: 'inquiry',
  warning_under_review: 'inquiry',
  warning_closed: 'closed',
  prevented: 'closed',
  needs_response: 'needs_response',
  appeal_needs_response: 'appealed',
  under_review: 'under_review',
  appeal_under_review: 'appealed',
  won: 'won',
  lost: 'lost',
};

function readDispute(dispute: Json): EventRead | null {
  const payment = text(dispute['payment_intent']) ?? text(dispute['charge']);
  if (!payment) return null;
  const dueBy = record(dispute['evidence_details'])?.['due_by'];
  const booked = Array.isArray(dispute['balance_transactions'])
    ? (dispute['balance_transactions'] as unknown[])
    : [];
  return {
    type: 'dispute.changed',
    data: {
      providerReference: must(dispute['id']),
      chargeReference: payment,
      status: DISPUTE_STATUS[String(dispute['status'])] ?? 'under_review',
      amountMinor: number(dispute['amount']),
      currency: currency(dispute['currency']),
      reason: text(dispute['reason'])?.slice(0, 100) ?? 'general',
      replyBy: typeof dueBy === 'number' ? instant(dueBy) : null,
      openedAt: instant(dispute['created']),
      // https://docs.stripe.com/api/disputes/object#dispute_object-balance_transactions: the money
      // and the fee taken, and given back when the dispute is won.
      movements: booked.map((item) => {
        const entry = record(item) ?? {};
        return {
          reference: must(entry['id']),
          amountMinor: number(entry['amount']),
          feeMinor: number(entry['fee']),
        };
      }),
    },
  };
}

/**
 * The documented manual check (https://docs.stripe.com/webhooks#verify-manually): HMAC-SHA256 of
 * `<timestamp>.<exact body>` with the endpoint's secret, compared in constant time with every `v1`
 * entry (there are two while a secret is being replaced), and a timestamp within the tolerance.
 */
function signatureProblem(request: PaymentWebhookRequest, secret: string): string | null {
  const header = request.headers[STRIPE_SIGNATURE_HEADER];
  const value = Array.isArray(header) ? header.join(',') : header;
  if (!value) return 'the signature header is missing';
  const entries = value.split(',').map((part) => part.trim().split('=', 2) as [string, string?]);
  const timestamp = entries.find(([key]) => key === 't')?.[1];
  const given = entries.filter(([key]) => key === 'v1').map(([, signature]) => signature ?? '');
  if (!timestamp || !/^\d{1,12}$/u.test(timestamp) || given.length === 0) {
    return 'the signature header has no time or no signature';
  }
  const expected = createHmac('sha256', secret)
    .update(`${timestamp}.`)
    .update(request.rawBody)
    .digest();
  const matches = given.some((signature) => {
    const bytes = Buffer.from(signature, 'hex');
    return bytes.length === expected.length && timingSafeEqual(bytes, expected);
  });
  if (!matches) return 'the signature does not match';
  const age = Math.abs(request.now.getTime() / 1000 - Number(timestamp));
  return age > STRIPE_WEBHOOK_TOLERANCE_SECONDS ? 'the signature is too old' : null;
}
