import type { ImportEntityTypeValue } from '@sportspark/contracts';
import type { Trx } from '../../kernel';

/**
 * Payment provider port (specification §5.2; the processor is proposed, DEC-019 is pending). Code
 * runs against this interface: the deterministic `FakePaymentProvider` in development and tests,
 * `unselectedPaymentProvider` while `PAYMENT_PROVIDER=none`, and the real adapter only when the
 * configuration selects it. Every call happens OUTSIDE a database transaction (§4.11) and carries
 * an idempotency key, so a repeated call never charges twice. A thrown error means the outcome is
 * unknown (SPK-PAY-007), never "failed"; `null` from a lookup means the provider answered that it
 * has no such record.
 */
export const PAYMENT_PROVIDER_PORT = Symbol('PAYMENT_PROVIDER_PORT');

export type ProviderPaymentStatus =
  'succeeded' | 'requires_action' | 'processing' | 'failed' | 'canceled';

/**
 * How the card of a payment is named: `hosted_page` lets the customer enter it on the provider's
 * own page (a card number never reaches this system, §4.14), `method` charges a reference this
 * system already holds (a saved method, or the fake's one-time test token).
 */
export type ProviderPaymentEntry = 'hosted_page' | 'method';

/** `payment_attempts.payment_method_ref` of an attempt whose card is entered on the hosted page. */
export const HOSTED_PAGE_METHOD_REF = 'hosted_page';

/** What the apps may offer (GET /payment-configuration, SPK-PAY-007). Nothing here is a secret. */
export interface ProviderClientConfiguration {
  /**
   * How a customer enters a card: on the provider's hosted page, with a deterministic test token
   * (the fake, outside production), or not at all.
   */
  cardEntry: 'hosted_page' | 'test_token' | 'none';
  /** The provider's publishable key, meant for customers' devices; null when there is none. */
  publishableKey: string | null;
  /** The only origin a card page may be opened from (`https://…`); null without hosted pages. */
  pageOrigin: string | null;
}

export interface ProviderPaymentResult {
  /** The provider's id of what was created; null when it refused before creating anything. */
  providerReference: string | null;
  /**
   * The provider's id of the money movement when it is another object than `providerReference`
   * (the payment behind a hosted page). Refunds and disputes name this one.
   */
  chargeReference?: string | null;
  status: ProviderPaymentStatus;
  amountMinor: number;
  currency: string;
  /**
   * Processor fee the provider reports for a captured payment (SPK-PAY-011 "processor fees").
   * Null on a captured payment means the provider has not said yet, never zero: it is recorded
   * later by PaymentFeesService.
   */
  feeMinor: number | null;
  /**
   * What the payer must do next (open the hosted page, authenticate with the bank); never card
   * data. It goes to the payer alone and never into a log or an audit record.
   */
  actionPayload: ProviderActionPayload | null;
  failureReason: string | null;
}

/** `hosted_page`: enter a card there. `authenticate`: confirm with the bank. `challenge`: the fake's. */
export type ProviderActionPayload = {
  type: 'hosted_page' | 'authenticate' | 'challenge';
  url: string;
  /** When the page stops taking a payment (hosted pages). */
  expiresAt?: string;
};

export interface CreatePaymentRequest {
  /** The payment attempt id: the provider deduplicates on it. */
  idempotencyKey: string;
  amountMinor: number;
  currency: string;
  entry: ProviderPaymentEntry;
  /** Opaque reference to charge, or `HOSTED_PAGE_METHOD_REF` (card details never touch this API). */
  paymentMethodRef: string;
  /**
   * SPK-PAY-017: set when `paymentMethodRef` is a saved method's reference from the provider's
   * vault (`saveMethod`), charged for the customer it was vaulted under. Absent for a one-time
   * test token and for the hosted page.
   */
  savedMethod?: ProviderCustomer;
  /**
   * SPK-PAY-006: the payer is not there (a scheduled installment), so a bank that wants to hear
   * from them declines instead of opening a challenge nobody would see.
   */
  offSession: boolean;
  /** Where the browser goes after the hosted page or the bank's page. It proves nothing. */
  returnUrl: string | null;
  /** The hosted page: the line the payer reads, and until when it may take a payment. */
  page?: { description: string; closesAt: Date | null };
  /** When the call is made (the injected clock's time). */
  submittedAt: Date;
  metadata: { organizationId: string; paymentAttemptId: string };
}

/** Finds a payment again: by the provider's reference when we have it, else by our own key. */
export interface ProviderPaymentLookup {
  idempotencyKey: string;
  providerReference: string | null;
  entry: ProviderPaymentEntry;
  /** When the payment was handed to the provider; bounds a lookup without a reference. */
  submittedAt: Date | null;
}

export interface ProviderRefundLookup {
  idempotencyKey: string;
  providerReference: string | null;
  /** The provider's payment the refund returns money of. */
  providerPaymentReference: string | null;
}

// ---------------------------------------------------------------------------------------------
// The provider's vault (SPK-PAY-017, proposed amendment PA-16): saved payment methods
// ---------------------------------------------------------------------------------------------

/** Whose saved methods they are, at the provider. */
export interface ProviderCustomer {
  /** An opaque id of this system, never a name, an email address or a phone number. */
  customerKey: string;
  /** The provider's own customer id (`payment_provider_customers`); null for an adapter without. */
  customerReference: string | null;
}

/** What a customer recognises a saved method by. Never a full number, a name or an address. */
export interface ProviderMethodDisplay {
  /** The provider's word for the network or method kind, lower case (`visa`, `mastercard`). */
  brand: string;
  last4: string;
  expMonth: number;
  expYear: number;
}

export interface ProviderSavedMethod {
  /** The provider's own reference of the vaulted method; the only thing a later charge names. */
  methodReference: string;
  display: ProviderMethodDisplay;
}

export type ProviderSaveMethodResult =
  | ({ status: 'saved' } & ProviderSavedMethod)
  /** The customer still has to enter the card on the hosted page `setupReference` names. */
  | { status: 'requires_action'; setupReference: string; actionPayload: ProviderActionPayload }
  | { status: 'failed'; failureReason: string };

export interface SaveMethodRequest extends ProviderCustomer {
  /** The saved-method record id: the provider deduplicates on it. */
  idempotencyKey: string;
  /**
   * The fake's single-use set-up token (never card data), or null: the customer enters the card
   * on the provider's hosted page.
   */
  setupToken: string | null;
  returnUrl: string | null;
  submittedAt: Date;
  metadata: { organizationId: string; paymentMethodId: string };
}

export interface ProviderMethodLookup extends ProviderCustomer {
  idempotencyKey: string;
  /** The hosted set-up page's reference when one was opened. */
  setupReference: string | null;
  submittedAt: Date | null;
}

export type ProviderRefundStatus = 'succeeded' | 'processing' | 'failed';

export interface ProviderRefundResult {
  /** Null when the provider refused the refund before creating anything. */
  providerReference: string | null;
  status: ProviderRefundStatus;
  amountMinor: number;
  currency: string;
  failureReason: string | null;
}

export interface CreateRefundRequest {
  /** The refund attempt id: the provider deduplicates on it. */
  idempotencyKey: string;
  /** The payment's `chargeReference`, or its `providerReference` when they are the same object. */
  providerPaymentReference: string;
  amountMinor: number;
  currency: string;
  metadata: { organizationId: string; refundAttemptId: string };
}

/** One webhook request as it arrived: every header, and the exact bytes the signature covers. */
export interface PaymentWebhookRequest {
  headers: Record<string, string | string[] | undefined>;
  rawBody: Buffer;
  /** The injected clock's time: a signature older than the provider's tolerance is refused. */
  now: Date;
}

/**
 * What an adapter read from a webhook request. `ignored` is a correctly signed event that says
 * nothing about a payment, refund or dispute of ours; it is acknowledged, or the provider would
 * repeat it and in the end switch the webhook off. `event` is checked against
 * `ProviderEventSchema` before anything is recorded.
 */
export type PaymentWebhookReading =
  | { outcome: 'invalid_signature'; reason: string }
  | { outcome: 'ignored'; eventId: string | null; eventType: string | null }
  | { outcome: 'event'; event: unknown };

export interface PaymentProviderPort {
  readonly name: string;
  readonly clientConfiguration: ProviderClientConfiguration;
  /** Whether the provider can open its own page for a card (`entry: 'hosted_page'`). */
  readonly hostsCardEntry: boolean;
  /** Throws when the outcome is not known (timeout, transport failure): the caller records `unknown`. */
  createPayment(request: CreatePaymentRequest): Promise<ProviderPaymentResult>;
  /** Authoritative lookup for reconciliation; null when the provider has no record. */
  retrievePayment(lookup: ProviderPaymentLookup): Promise<ProviderPaymentResult | null>;
  /**
   * Cancels a payment that still waits for the customer (an abandoned challenge, a hosted page
   * that must not take money any more, SPK-PAY-007). Returns `canceled`, or the state the payment
   * already reached when it can no longer be canceled (succeeded, failed, processing); null when
   * the provider has no record. Idempotent. Throws when no answer arrives (unknown outcome).
   */
  cancelPayment(lookup: ProviderPaymentLookup): Promise<ProviderPaymentResult | null>;
  /**
   * An adapter must bound this call well below `reconcileAfterMinutes`: reconciliation treats a
   * refund the provider still has no record of after that threshold as never received.
   */
  createRefund(request: CreateRefundRequest): Promise<ProviderRefundResult>;
  retrieveRefund(lookup: ProviderRefundLookup): Promise<ProviderRefundResult | null>;
  /** Authenticates and reads one webhook request (§4.11 "must authenticate provider events"). */
  readWebhook(request: PaymentWebhookRequest): PaymentWebhookReading;
  /**
   * SPK-PAY-017: opens the provider-side customer a person's methods are saved under. Carries ids
   * of this system only. An adapter whose vault needs none leaves it out.
   */
  createCustomer?(request: {
    idempotencyKey: string;
    metadata: { organizationId: string; personId: string };
  }): Promise<{ customerReference: string }>;
  /**
   * SPK-PAY-017: vaults a method: answers its reference and display facts, the hosted page the
   * customer enters the card on, or that the provider refused it. A repeated call with the same
   * idempotency key answers the first outcome and never vaults a second method. Throws when no
   * answer arrives: the caller records `unknown` and asks again through `retrieveSavedMethod`.
   */
  saveMethod(request: SaveMethodRequest): Promise<ProviderSaveMethodResult>;
  /** Authoritative lookup of a set-up; null when the provider has no record. */
  retrieveSavedMethod(lookup: ProviderMethodLookup): Promise<ProviderSaveMethodResult | null>;
  /** The methods the vault holds for a customer (removed ones are not listed). */
  listSavedMethods(customer: ProviderCustomer): Promise<ProviderSavedMethod[]>;
  /**
   * Deletes a method from the vault. Idempotent: a reference the vault no longer holds is not an
   * error. Throws when no answer arrives (the caller asks again later).
   */
  removeSavedMethod(methodReference: string): Promise<void>;
}

/** The provider did not answer with an outcome (timeout or transport failure). */
export class PaymentOutcomeUnknownError extends Error {
  override readonly name = 'PaymentOutcomeUnknownError';
}

/**
 * Record authority for money records finance writes (§5.6 "a synchronized copy does not become an
 * independent writer", §4.7 invariant 11, authority matrix row 15). MigrationModule registers
 * RECORD_AUTHORITY_IMPL (its AuthorityGuard); finance resolves it lazily at call time through
 * RECORD_AUTHORITY_PORT, so every in-process caller of a guarded command (support's refund
 * helper, automation's refund proposal) is refused exactly like the HTTP route. Without the
 * migration module there is no assignment and SportsPark is authoritative.
 */
export const RECORD_AUTHORITY_IMPL = Symbol('RECORD_AUTHORITY_IMPL');
export const RECORD_AUTHORITY_PORT = Symbol('RECORD_AUTHORITY_PORT');

export interface RecordAuthorityPort {
  /**
   * Throws ACCESS_DENIED (`nextAction: write_in_authoritative_system`, `details.code:
   * LEGACY_AUTHORITY`) while any assignment of the category in effect names the legacy system.
   */
  assertNoLegacyAuthorityInEffect(
    organizationId: string,
    category: ImportEntityTypeValue,
    trx?: Trx,
  ): Promise<void>;
}

// ---------------------------------------------------------------------------------------------
// Accounting export (FIN-07, IF-37; §3.16 Accounting, SPK-PAY-010/011, §5.2 accounting gate)
// ---------------------------------------------------------------------------------------------

/**
 * Accounting export port (the accounting connection is not selected, DEC-022). Calls happen
 * OUTSIDE any database transaction (§4.11), carry the batch's idempotency key and never throw for
 * an outcome: a lost answer is `unknown`, reconciled later through `batchStatus`. The only adapter
 * is `FakeAccountingProvider` (success, failure, timeout with an unknown outcome, duplicate
 * submissions returning the first outcome); a real one waits for DEC-022.
 */
export const ACCOUNTING_EXPORT_PORT = Symbol('ACCOUNTING_EXPORT_PORT');

export interface AccountingExportLine {
  journalEntryId: string;
  externalAccountRef: string;
  debitMinor: number;
  creditMinor: number;
  currency: string;
  /** ISO instant the journal entry was posted. */
  postedAt: string;
  memo: string;
}

export interface AccountingBatchSubmission {
  organizationId: string;
  batchId: string;
  idempotencyKey: string;
  periodStart: string;
  periodEnd: string;
  lines: AccountingExportLine[];
  checksum: string;
}

export type AccountingSubmitResult =
  | { outcome: 'accepted'; providerReference: string }
  | { outcome: 'rejected' | 'unknown'; error: string };

export type AccountingBatchStatusResult = AccountingSubmitResult | { outcome: 'not_found' };

export interface AccountingExportPort {
  readonly name: string;
  submitBatch(submission: AccountingBatchSubmission): Promise<AccountingSubmitResult>;
  batchStatus(query: {
    organizationId: string;
    batchId: string;
    idempotencyKey: string;
  }): Promise<AccountingBatchStatusResult>;
}
