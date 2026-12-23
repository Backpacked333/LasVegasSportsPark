import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { Inject, Injectable, Optional } from '@nestjs/common';
import type { PaymentWebhookInput } from '@sportspark/contracts';
import { MODULE_SETTINGS } from '../../../kernel';
import type { FinanceSettingsValue } from '../finance.settings';
import {
  PaymentOutcomeUnknownError,
  type CreatePaymentRequest,
  type CreateRefundRequest,
  type PaymentProviderPort,
  type ProviderPaymentResult,
  type ProviderPaymentStatus,
  type ProviderRefundResult,
  type ProviderRefundStatus,
  type ProviderMethodDisplay,
  type ProviderSaveMethodResult,
  type ProviderSavedMethod,
  type SaveMethodRequest,
} from '../finance.ports';

export const FAKE_PAYMENTS_PROVIDER = 'fake-payments';
/**
 * Published test constant for webhook signatures, the default on developer machines and in tests.
 * A host reachable from the internet overrides it with `FINANCE_FAKE_WEBHOOK_SECRET` (§4.14, §5.2):
 * the provider signs and verifies with the configured secret, so a webhook signed with this
 * constant is refused there. A real provider's secret arrives via the environment the same way.
 */
export const FAKE_PAYMENTS_WEBHOOK_SECRET = 'fake-payments-webhook-secret';
export const FAKE_PAYMENTS_SIGNATURE_HEADER = 'x-payments-signature';

/**
 * Deterministic payment-method tokens (what the provider's hosted fields would return). Card
 * details never exist in this system; a token selects the scenario:
 */
export const FakePaymentTokens = {
  /** Captured at once. */
  succeed: 'pm_fake_visa',
  /** The customer must complete a challenge; the outcome arrives by webhook. */
  requireAction: 'pm_fake_action',
  /** Declined by the issuer. */
  decline: 'pm_fake_decline',
  /** Accepted for asynchronous processing; the outcome arrives by webhook. */
  processing: 'pm_fake_processing',
  /** The call times out AFTER the provider captured the money (outcome unknown to us). */
  timeout: 'pm_fake_timeout',
  /** The call times out and the provider declined (outcome unknown to us). */
  timeoutDeclined: 'pm_fake_timeout_decline',
  /**
   * The call times out AFTER the provider opened a challenge (requires action): the payer never
   * saw it, and the provider keeps it open until it is canceled (R4-PROVIDER-OUTCOMES-01).
   */
  timeoutRequiresAction: 'pm_fake_timeout_action',
  /** The request never reaches the provider (outcome unknown to us; lookup finds nothing). */
  unreachable: 'pm_fake_unreachable',
} as const;

/**
 * Deterministic set-up tokens (what the provider's hosted fields would return once the customer
 * entered a card there, SPK-PAY-017). No card details exist in this system; a token selects the
 * scenario of the set-up and of every later charge of the saved method:
 */
export const FakeSetupTokens = {
  /** Saved: Visa ending 4242, expires 08/2028. Charges are captured at once. */
  visa: 'seti_fake_visa',
  /** Saved: Mastercard ending 8810, expires 02/2027. Charges are captured at once. */
  mastercard: 'seti_fake_mastercard',
  /** Saved: Visa ending 0341, expires 11/2027. Every charge is declined by the issuer. */
  declines: 'seti_fake_declines',
  /** The provider refuses the set-up (nothing is vaulted). */
  refused: 'seti_fake_refused',
  /** The call times out AFTER the provider vaulted the method (outcome unknown to us). */
  timeout: 'seti_fake_timeout',
  /** The request never reaches the provider (outcome unknown to us; lookup finds nothing). */
  unreachable: 'seti_fake_unreachable',
} as const;

interface FakeSavedCard {
  /** The card's word inside a vault reference (letters only). */
  code: string;
  display: ProviderMethodDisplay;
  chargeToken: string;
}

const FAKE_SAVED_CARDS: Record<string, FakeSavedCard> = {
  [FakeSetupTokens.visa]: {
    code: 'visa',
    display: { brand: 'visa', last4: '4242', expMonth: 8, expYear: 2028 },
    chargeToken: FakePaymentTokens.succeed,
  },
  [FakeSetupTokens.mastercard]: {
    code: 'mc',
    display: { brand: 'mastercard', last4: '8810', expMonth: 2, expYear: 2027 },
    chargeToken: FakePaymentTokens.succeed,
  },
  [FakeSetupTokens.declines]: {
    code: 'dcl',
    display: { brand: 'visa', last4: '0341', expMonth: 11, expYear: 2027 },
    chargeToken: FakePaymentTokens.decline,
  },
  [FakeSetupTokens.timeout]: {
    code: 'tmo',
    display: { brand: 'visa', last4: '1881', expMonth: 5, expYear: 2029 },
    chargeToken: FakePaymentTokens.succeed,
  },
};

/** The prefix of a reference the fake vault issues (a charge naming one is a saved-method charge). */
export const FAKE_SAVED_METHOD_PREFIX = 'pmv_fake_';

interface FakeVaultEntry {
  idempotencyKey: string;
  customerKey: string;
  /** Null when the set-up was refused. */
  saved: (ProviderSavedMethod & { chargeToken: string }) | null;
  removed: boolean;
}

export type FakeRefundOutcome = 'succeed' | 'fail' | 'processing' | 'timeout';
/**
 * Scripted behaviour of the next cancel calls: `timeout` answers nothing (the payment is left as
 * it was); `succeed` means the customer completed the challenge just before the cancel arrived.
 */
export type FakeCancelOutcome = 'timeout' | 'succeed';

interface FakeCharge {
  reference: string;
  idempotencyKey: string;
  amountMinor: number;
  currency: string;
  status: ProviderPaymentStatus;
  feeMinor: number | null;
  failureReason: string | null;
  actionPayload: Record<string, unknown> | null;
  metadata: { organizationId: string; paymentAttemptId: string };
  sequence: number;
}

interface FakeRefund {
  reference: string;
  idempotencyKey: string;
  paymentReference: string;
  amountMinor: number;
  currency: string;
  status: ProviderRefundStatus;
  failureReason: string | null;
  metadata: { organizationId: string; refundAttemptId: string };
  sequence: number;
}

/** 2.9% + 30 minor units, rounded half up: a deterministic stand-in for processor pricing. */
export function fakeFeeFor(amountMinor: number): number {
  return Math.floor((2 * amountMinor * 290 + 10_000) / 20_000) + 30;
}

/**
 * Deterministic fake payment processor (specification §5.2: no processor is selected, DEC-019).
 * Supports success, required action, decline, asynchronous processing, timeout with an unknown
 * outcome (after a capture, a decline or an opened challenge), unreachable provider, refunds (scriptable), and signed webhooks including duplicates
 * and out-of-order deliveries. A repeated call with the same idempotency key returns the original
 * outcome and never charges again (the property a real processor must also provide).
 *
 * The vault (SPK-PAY-017, `FakeSetupTokens`): a set-up that saves a method, one the provider
 * refuses, one that times out after the method was vaulted (unknown to us, found again by its
 * key), an unreachable provider, a repeated set-up answering the first outcome, and a saved card
 * every charge of which is declined. A saved method is charged only for the customer it was
 * vaulted under.
 */
@Injectable()
export class FakePaymentProvider implements PaymentProviderPort {
  readonly name = FAKE_PAYMENTS_PROVIDER;
  private readonly charges = new Map<string, FakeCharge>();
  private readonly refunds = new Map<string, FakeRefund>();
  private readonly refundScript: FakeRefundOutcome[] = [];
  private readonly paymentScript: string[] = [];
  private readonly cancelScript: FakeCancelOutcome[] = [];
  /** Every createPayment call, including deduplicated repeats (tests assert on it). */
  readonly paymentCalls: CreatePaymentRequest[] = [];
  readonly refundCalls: CreateRefundRequest[] = [];
  /** Every cancelPayment call (idempotency keys), including repeats. */
  readonly cancelCalls: string[] = [];
  /** The vault: one entry per set-up idempotency key (SPK-PAY-017). */
  private readonly vault = new Map<string, FakeVaultEntry>();
  /** References removed in this process (a removed method is never honoured again). */
  private readonly removedReferences = new Set<string>();
  private readonly removeScript: Array<'timeout'> = [];
  /** Every saveMethod call, including deduplicated repeats. */
  readonly saveCalls: SaveMethodRequest[] = [];
  /** Every removeSavedMethod call (method references), including repeats. */
  readonly removeCalls: string[] = [];
  private eventCounter = 0;
  /** The webhook signing secret in force: configured per host, else the published constant. */
  private readonly webhookSecret: string;

  constructor(@Optional() @Inject(MODULE_SETTINGS('finance')) settings?: FinanceSettingsValue) {
    this.webhookSecret = settings?.FAKE_WEBHOOK_SECRET ?? FAKE_PAYMENTS_WEBHOOK_SECRET;
  }

  reset(): void {
    this.charges.clear();
    this.refunds.clear();
    this.refundScript.length = 0;
    this.paymentScript.length = 0;
    this.cancelScript.length = 0;
    this.paymentCalls.length = 0;
    this.refundCalls.length = 0;
    this.cancelCalls.length = 0;
    this.vault.clear();
    this.removedReferences.clear();
    this.removeScript.length = 0;
    this.saveCalls.length = 0;
    this.removeCalls.length = 0;
  }

  /** The next removeSavedMethod calls, in order, give no answer (the method stays vaulted). */
  scriptRemovals(...outcomes: Array<'timeout'>): void {
    this.removeScript.push(...outcomes);
  }

  /** Methods the vault holds now (a deduplicated repeat is not a second method). */
  vaultedCount(customerKey?: string): number {
    return [...this.vault.values()].filter(
      (e) => e.saved && !e.removed && (!customerKey || e.customerKey === customerKey),
    ).length;
  }

  /**
   * The reference the fake vault issues for a set-up: stable, and never a run of 12 digits. It
   * says which card it is and is bound to the customer it was vaulted for
   * (`pmv_fake_<card>_<set-up key hash>_<customer binding>`), so the fake can honour it after its
   * process was restarted, as a real provider's vault outlives ours (`heldMethod`).
   */
  static methodReferenceFor(idempotencyKey: string, card: string, customerKey: string): string {
    const hex = createHash('sha256').update(idempotencyKey).digest('hex').slice(0, 24);
    const key = (hex.match(/.{6}/gu) ?? []).join('_');
    return `${FAKE_SAVED_METHOD_PREFIX}${card}_${key}_${customerBinding(customerKey, `${card}_${key}`)}`;
  }

  /**
   * The card behind a vault reference for this customer, or null when the vault does not hold it
   * for them: never saved, removed, or vaulted under another customer. A reference this process
   * did not issue itself (the fake's memory was lost with its process) is read from its own text:
   * the card it names, if its binding is this customer's.
   */
  private heldMethod(
    reference: string,
    customerKey: string | undefined,
  ): { chargeToken: string } | null {
    if (!customerKey || this.removedReferences.has(reference)) return null;
    const entry = [...this.vault.values()].find((e) => e.saved?.methodReference === reference);
    if (entry) {
      return entry.saved && !entry.removed && entry.customerKey === customerKey
        ? entry.saved
        : null;
    }
    const parsed = /^([a-z]+)_((?:[0-9a-f]{6}_){3}[0-9a-f]{6})_([0-9a-f]{6})$/u.exec(
      reference.slice(FAKE_SAVED_METHOD_PREFIX.length),
    );
    if (!parsed || parsed[3] !== customerBinding(customerKey, `${parsed[1]}_${parsed[2]}`)) {
      return null;
    }
    return Object.values(FAKE_SAVED_CARDS).find((card) => card.code === parsed[1]) ?? null;
  }

  /**
   * The next NEW payment calls, in order, behave as if made with these tokens regardless of the
   * stored payment method (for example a saved card that is declined at installment collection).
   */
  scriptPayments(
    ...tokens: Array<(typeof FakePaymentTokens)[keyof typeof FakePaymentTokens]>
  ): void {
    this.paymentScript.push(...tokens);
  }

  /** The next refund calls, in order, produce these outcomes (default `succeed`). */
  scriptRefunds(...outcomes: FakeRefundOutcome[]): void {
    this.refundScript.push(...outcomes);
  }

  /** The next cancel calls, in order, behave like this (default: cancel what can be canceled). */
  scriptCancels(...outcomes: FakeCancelOutcome[]): void {
    this.cancelScript.push(...outcomes);
  }

  /** Distinct charges the provider holds (a deduplicated repeat is not a second charge). */
  chargeCount(status?: ProviderPaymentStatus): number {
    return [...this.charges.values()].filter((c) => !status || c.status === status).length;
  }

  static referenceFor(idempotencyKey: string): string {
    return `fp_${idempotencyKey}`;
  }

  async createPayment(request: CreatePaymentRequest): Promise<ProviderPaymentResult> {
    this.paymentCalls.push(request);
    const existing = this.charges.get(request.idempotencyKey);
    if (existing) return this.paymentResult(existing);
    // SPK-PAY-017: a saved method is charged as the card behind it; one the vault does not hold
    // for this customer (never saved, removed, another customer's) is declined as unavailable.
    let unavailable = false;
    let stored = request.paymentMethodRef;
    if (request.paymentMethodRef.startsWith(FAKE_SAVED_METHOD_PREFIX)) {
      const held = this.heldMethod(request.paymentMethodRef, request.savedMethod?.customerKey);
      if (held) stored = held.chargeToken;
      else unavailable = true;
    }
    const token = this.paymentScript.shift() ?? stored;
    if (token === FakePaymentTokens.unreachable) {
      throw new PaymentOutcomeUnknownError('fake provider unreachable (scenario)');
    }
    const charge: FakeCharge = {
      reference: FakePaymentProvider.referenceFor(request.idempotencyKey),
      idempotencyKey: request.idempotencyKey,
      amountMinor: request.amountMinor,
      currency: request.currency,
      status: 'succeeded',
      feeMinor: null,
      failureReason: null,
      actionPayload: null,
      metadata: request.metadata,
      sequence: 1,
    };
    switch (unavailable ? 'unavailable' : token) {
      case 'unavailable':
        charge.status = 'failed';
        charge.failureReason = 'payment_method_unavailable';
        break;
      case FakePaymentTokens.decline:
      case FakePaymentTokens.timeoutDeclined:
        charge.status = 'failed';
        charge.failureReason = 'card_declined';
        break;
      case FakePaymentTokens.requireAction:
      case FakePaymentTokens.timeoutRequiresAction:
        charge.status = 'requires_action';
        charge.actionPayload = {
          type: 'challenge',
          url: `https://fake-payments.invalid/challenge/${charge.reference}`,
        };
        break;
      case FakePaymentTokens.processing:
        charge.status = 'processing';
        break;
      default:
        charge.status = 'succeeded';
        charge.feeMinor = fakeFeeFor(request.amountMinor);
    }
    this.charges.set(request.idempotencyKey, charge);
    if (
      token === FakePaymentTokens.timeout ||
      token === FakePaymentTokens.timeoutDeclined ||
      token === FakePaymentTokens.timeoutRequiresAction
    ) {
      throw new PaymentOutcomeUnknownError('fake provider timed out (scenario)');
    }
    return this.paymentResult(charge);
  }

  async retrievePayment(idempotencyKey: string): Promise<ProviderPaymentResult | null> {
    const charge = this.charges.get(idempotencyKey);
    return charge ? this.paymentResult(charge) : null;
  }

  /**
   * Cancels a payment still waiting for the customer's challenge; any other state is returned as
   * it is (it can no longer be canceled). Null when no charge exists for the key.
   */
  async cancelPayment(idempotencyKey: string): Promise<ProviderPaymentResult | null> {
    this.cancelCalls.push(idempotencyKey);
    const outcome = this.cancelScript.shift();
    if (outcome === 'timeout') {
      throw new PaymentOutcomeUnknownError('fake provider cancel timed out (scenario)');
    }
    const charge = this.charges.get(idempotencyKey);
    if (!charge) return null;
    if (outcome === 'succeed' && charge.status === 'requires_action') {
      this.settlePayment(idempotencyKey, 'succeeded');
    } else if (charge.status === 'requires_action') {
      charge.status = 'canceled';
      charge.sequence += 1;
      charge.actionPayload = null;
      charge.failureReason = 'action_abandoned';
    }
    return this.paymentResult(charge);
  }

  async createRefund(request: CreateRefundRequest): Promise<ProviderRefundResult> {
    this.refundCalls.push(request);
    const existing = this.refunds.get(request.idempotencyKey);
    if (existing) return this.refundResult(existing);
    const outcome = this.refundScript.shift() ?? 'succeed';
    const refund: FakeRefund = {
      reference: `fr_${request.idempotencyKey}`,
      idempotencyKey: request.idempotencyKey,
      paymentReference: request.providerPaymentReference,
      amountMinor: request.amountMinor,
      currency: request.currency,
      status: outcome === 'fail' ? 'failed' : outcome === 'processing' ? 'processing' : 'succeeded',
      failureReason: outcome === 'fail' ? 'refund_rejected' : null,
      metadata: request.metadata,
      sequence: 1,
    };
    this.refunds.set(request.idempotencyKey, refund);
    if (outcome === 'timeout') {
      throw new PaymentOutcomeUnknownError('fake provider refund timed out (scenario)');
    }
    return this.refundResult(refund);
  }

  async retrieveRefund(idempotencyKey: string): Promise<ProviderRefundResult | null> {
    const refund = this.refunds.get(idempotencyKey);
    return refund ? this.refundResult(refund) : null;
  }

  verifyWebhook(body: unknown, signature: string | undefined): boolean {
    return FakePaymentProvider.verify(body, signature, this.webhookSecret);
  }

  /** Signs a webhook body with the secret in force (what this host's provider would post). */
  sign(body: unknown): string {
    return FakePaymentProvider.sign(body, this.webhookSecret);
  }

  // -------------------------------------------------------------------------------------------
  // The vault (SPK-PAY-017): success, refusal, timeout with an unknown outcome, duplicates
  // -------------------------------------------------------------------------------------------

  async saveMethod(request: SaveMethodRequest): Promise<ProviderSaveMethodResult> {
    this.saveCalls.push(request);
    const existing = this.vault.get(request.idempotencyKey);
    if (existing) return saveResult(existing);
    if (request.setupToken === FakeSetupTokens.unreachable) {
      throw new PaymentOutcomeUnknownError('fake provider unreachable (set-up scenario)');
    }
    const card = FAKE_SAVED_CARDS[request.setupToken];
    const entry: FakeVaultEntry = {
      idempotencyKey: request.idempotencyKey,
      customerKey: request.customerKey,
      saved: card
        ? {
            methodReference: FakePaymentProvider.methodReferenceFor(
              request.idempotencyKey,
              card.code,
              request.customerKey,
            ),
            display: { ...card.display },
            chargeToken: card.chargeToken,
          }
        : null,
      removed: false,
    };
    this.vault.set(request.idempotencyKey, entry);
    if (request.setupToken === FakeSetupTokens.timeout) {
      throw new PaymentOutcomeUnknownError('fake provider timed out (set-up scenario)');
    }
    return saveResult(entry);
  }

  async retrieveSavedMethod(idempotencyKey: string): Promise<ProviderSaveMethodResult | null> {
    const entry = this.vault.get(idempotencyKey);
    return entry ? saveResult(entry) : null;
  }

  async listSavedMethods(customerKey: string): Promise<ProviderSavedMethod[]> {
    return [...this.vault.values()]
      .filter((e) => e.customerKey === customerKey && e.saved && !e.removed)
      .map((e) => ({
        methodReference: (e.saved as ProviderSavedMethod).methodReference,
        display: { ...(e.saved as ProviderSavedMethod).display },
      }));
  }

  async removeSavedMethod(methodReference: string): Promise<void> {
    this.removeCalls.push(methodReference);
    if (this.removeScript.shift() === 'timeout') {
      throw new PaymentOutcomeUnknownError('fake provider removal timed out (scenario)');
    }
    this.removedReferences.add(methodReference);
    for (const entry of this.vault.values()) {
      if (entry.saved?.methodReference === methodReference) entry.removed = true;
    }
  }

  // -------------------------------------------------------------------------------------------
  // Scenario drivers: what the provider does later, and the signed webhook it would post
  // -------------------------------------------------------------------------------------------

  /** The customer completed (or failed) the challenge / asynchronous processing finished. */
  settlePayment(paymentAttemptId: string, outcome: 'succeeded' | 'failed'): void {
    const charge = this.charges.get(paymentAttemptId);
    if (!charge) throw new Error(`no fake charge for ${paymentAttemptId}`);
    charge.status = outcome;
    charge.sequence += 1;
    if (outcome === 'succeeded') charge.feeMinor = fakeFeeFor(charge.amountMinor);
    else charge.failureReason = 'card_declined';
    charge.actionPayload = null;
  }

  settleRefund(refundAttemptId: string, outcome: 'succeeded' | 'failed'): void {
    const refund = this.refunds.get(refundAttemptId);
    if (!refund) throw new Error(`no fake refund for ${refundAttemptId}`);
    refund.status = outcome;
    refund.sequence += 1;
    refund.failureReason = outcome === 'failed' ? 'refund_rejected' : null;
  }

  /**
   * The signed webhook the provider would post about a payment. `type` defaults to the charge's
   * current state; `sequence` defaults to its current sequence (pass a lower one to simulate an
   * older event delivered late). Event ids are deterministic unless given.
   */
  paymentWebhook(
    paymentAttemptId: string,
    options: {
      type?: PaymentWebhookInput['type'];
      sequence?: number;
      eventId?: string;
    } = {},
  ): { body: PaymentWebhookInput; signature: string } {
    const charge = this.charges.get(paymentAttemptId);
    if (!charge) throw new Error(`no fake charge for ${paymentAttemptId}`);
    const type = options.type ?? paymentEventType(charge.status);
    this.eventCounter += 1;
    const body: PaymentWebhookInput = {
      id: options.eventId ?? `evt_${charge.reference}_${type}_${this.eventCounter}`,
      type,
      sequence: options.sequence ?? charge.sequence,
      data: {
        organizationId: charge.metadata.organizationId,
        providerReference: charge.reference,
        paymentAttemptId: charge.metadata.paymentAttemptId,
        amountMinor: charge.amountMinor,
        currency: charge.currency,
        ...(type === 'payment.succeeded'
          ? { feeMinor: charge.feeMinor ?? fakeFeeFor(charge.amountMinor) }
          : {}),
        ...(type === 'payment.failed'
          ? { failureReason: charge.failureReason ?? 'card_declined' }
          : {}),
      },
    };
    return { body, signature: this.sign(body) };
  }

  refundWebhook(
    refundAttemptId: string,
    options: {
      type?: 'refund.succeeded' | 'refund.failed';
      sequence?: number;
      eventId?: string;
      /** A contradicting report (MONEY-09): the provider names another amount or currency. */
      amountMinor?: number;
      currency?: string;
    } = {},
  ): { body: PaymentWebhookInput; signature: string } {
    const refund = this.refunds.get(refundAttemptId);
    if (!refund) throw new Error(`no fake refund for ${refundAttemptId}`);
    const type =
      options.type ?? (refund.status === 'failed' ? 'refund.failed' : 'refund.succeeded');
    this.eventCounter += 1;
    const body: PaymentWebhookInput = {
      id: options.eventId ?? `evt_${refund.reference}_${type}_${this.eventCounter}`,
      type,
      sequence: options.sequence ?? refund.sequence,
      data: {
        organizationId: refund.metadata.organizationId,
        providerReference: refund.reference,
        refundAttemptId: refund.metadata.refundAttemptId,
        amountMinor: options.amountMinor ?? refund.amountMinor,
        currency: options.currency ?? refund.currency,
        ...(type === 'refund.failed'
          ? { failureReason: refund.failureReason ?? 'refund_rejected' }
          : {}),
      },
    };
    return { body, signature: this.sign(body) };
  }

  /** Signs with the published constant unless a secret is given (tests and scenario drivers). */
  static sign(body: unknown, secret: string = FAKE_PAYMENTS_WEBHOOK_SECRET): string {
    return createHmac('sha256', secret).update(stableStringify(body)).digest('hex');
  }

  static verify(
    body: unknown,
    signature: string | undefined,
    secret: string = FAKE_PAYMENTS_WEBHOOK_SECRET,
  ): boolean {
    if (!signature) return false;
    const expected = Buffer.from(FakePaymentProvider.sign(body, secret), 'utf8');
    const given = Buffer.from(signature, 'utf8');
    return expected.length === given.length && timingSafeEqual(expected, given);
  }

  private paymentResult(charge: FakeCharge): ProviderPaymentResult {
    return {
      providerReference: charge.reference,
      status: charge.status,
      amountMinor: charge.amountMinor,
      currency: charge.currency,
      feeMinor: charge.status === 'succeeded' ? charge.feeMinor : null,
      actionPayload: charge.actionPayload,
      failureReason: charge.failureReason,
    };
  }

  private refundResult(refund: FakeRefund): ProviderRefundResult {
    return {
      providerReference: refund.reference,
      status: refund.status,
      amountMinor: refund.amountMinor,
      currency: refund.currency,
      failureReason: refund.failureReason,
    };
  }
}

/** Six hex characters that tie a vault reference (its card and set-up key) to its customer. */
function customerBinding(customerKey: string, cardAndKey: string): string {
  return createHash('sha256').update(`${customerKey}|${cardAndKey}`).digest('hex').slice(0, 6);
}

function saveResult(entry: FakeVaultEntry): ProviderSaveMethodResult {
  if (!entry.saved) return { status: 'failed', failureReason: 'setup_refused' };
  return {
    status: 'saved',
    methodReference: entry.saved.methodReference,
    display: { ...entry.saved.display },
  };
}

function paymentEventType(status: ProviderPaymentStatus): PaymentWebhookInput['type'] {
  switch (status) {
    case 'succeeded':
      return 'payment.succeeded';
    case 'failed':
      return 'payment.failed';
    case 'canceled':
      return 'payment.canceled';
    case 'requires_action':
      return 'payment.requires_action';
    case 'processing':
      return 'payment.processing';
  }
}

/** Key-order independent JSON so the signature survives re-serialization. */
export function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value ?? null);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([k, v]) => `${JSON.stringify(k)}:${stableStringify(v)}`);
  return `{${entries.join(',')}}`;
}
