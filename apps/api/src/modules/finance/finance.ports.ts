import type { ImportEntityTypeValue } from '@sportspark/contracts';
import type { Trx } from '../../kernel';

/**
 * Payment provider port (specification §5.2: the processor is not selected, DEC-019). Code runs
 * against this interface with the deterministic `FakePaymentProvider`; a real adapter implements
 * the same contract once the processor and merchant account are decided. Every call happens
 * OUTSIDE a database transaction (§4.11) and carries an idempotency key, so a repeated call never
 * charges twice. A thrown error means the outcome is unknown (SPK-PAY-007), never "failed".
 */
export const PAYMENT_PROVIDER_PORT = Symbol('PAYMENT_PROVIDER_PORT');

export type ProviderPaymentStatus =
  'succeeded' | 'requires_action' | 'processing' | 'failed' | 'canceled';

export interface ProviderPaymentResult {
  providerReference: string;
  status: ProviderPaymentStatus;
  amountMinor: number;
  currency: string;
  /** Processor fee the provider reports for a captured payment (SPK-PAY-011 "processor fees"). */
  feeMinor: number | null;
  /** What the customer must do next (a challenge); never card data. */
  actionPayload: Record<string, unknown> | null;
  failureReason: string | null;
}

export interface CreatePaymentRequest {
  /** The payment attempt id: the provider deduplicates on it. */
  idempotencyKey: string;
  amountMinor: number;
  currency: string;
  /** Opaque token from the provider's hosted fields (card details never touch this API). */
  paymentMethodRef: string;
  /**
   * SPK-PAY-017: set when `paymentMethodRef` is a saved method's reference from the provider's
   * vault (`saveMethod`), charged for the customer it was vaulted under. Absent for a one-time
   * hosted-fields token.
   */
  savedMethod?: { customerKey: string };
  metadata: { organizationId: string; paymentAttemptId: string };
}

// ---------------------------------------------------------------------------------------------
// The provider's vault (SPK-PAY-017, proposed amendment PA-16): saved payment methods
// ---------------------------------------------------------------------------------------------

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
  ({ status: 'saved' } & ProviderSavedMethod) | { status: 'failed'; failureReason: string };

export interface SaveMethodRequest {
  /** The saved-method record id: the provider deduplicates on it. */
  idempotencyKey: string;
  /** The single-use token the provider's hosted fields returned for this set-up (never card data). */
  setupToken: string;
  /**
   * The provider-side customer the method is vaulted under: an opaque id of this system, never a
   * name, an email address or a phone number.
   */
  customerKey: string;
  metadata: { organizationId: string; paymentMethodId: string };
}

export type ProviderRefundStatus = 'succeeded' | 'processing' | 'failed';

export interface ProviderRefundResult {
  providerReference: string;
  status: ProviderRefundStatus;
  amountMinor: number;
  currency: string;
  failureReason: string | null;
}

export interface CreateRefundRequest {
  /** The refund attempt id: the provider deduplicates on it. */
  idempotencyKey: string;
  providerPaymentReference: string;
  amountMinor: number;
  currency: string;
  metadata: { organizationId: string; refundAttemptId: string };
}

export interface PaymentProviderPort {
  readonly name: string;
  /** Throws when the outcome is not known (timeout, transport failure): the caller records `unknown`. */
  createPayment(request: CreatePaymentRequest): Promise<ProviderPaymentResult>;
  /** Authoritative lookup by idempotency key for reconciliation; null when the provider has no record. */
  retrievePayment(idempotencyKey: string): Promise<ProviderPaymentResult | null>;
  /**
   * Cancels a payment that still waits for the customer (an abandoned challenge, SPK-PAY-007).
   * Returns `canceled`, or the state the payment already reached when it can no longer be canceled
   * (succeeded, failed, processing); null when the provider has no record. Idempotent per key.
   * Throws when no answer arrives (unknown outcome). The challenge validity window and the exact
   * cancel semantics depend on the processor (DEC-019 pending).
   */
  cancelPayment(idempotencyKey: string): Promise<ProviderPaymentResult | null>;
  /**
   * An adapter must bound this call well below `reconcileAfterMinutes`: reconciliation treats a
   * refund the provider still has no record of after that threshold as never received.
   */
  createRefund(request: CreateRefundRequest): Promise<ProviderRefundResult>;
  retrieveRefund(idempotencyKey: string): Promise<ProviderRefundResult | null>;
  /**
   * Authenticates a webhook body (§4.11 "Webhook handlers must authenticate provider events").
   * `rawBody` holds the exact bytes received, which a real provider's signature covers.
   */
  verifyWebhook(body: unknown, signature: string | undefined, rawBody?: Buffer): boolean;
  /**
   * SPK-PAY-017: completes a set-up the customer made in the provider's hosted fields and vaults
   * the method. Answers the method's reference and display facts, or that the provider refused it.
   * A repeated call with the same idempotency key answers the first outcome and never vaults a
   * second method. Throws when no answer arrives: the caller records `unknown` and asks again
   * through `retrieveSavedMethod`.
   */
  saveMethod(request: SaveMethodRequest): Promise<ProviderSaveMethodResult>;
  /** Authoritative lookup of a set-up by its idempotency key; null when the provider has no record. */
  retrieveSavedMethod(idempotencyKey: string): Promise<ProviderSaveMethodResult | null>;
  /** The methods the vault holds for a customer (removed ones are not listed). */
  listSavedMethods(customerKey: string): Promise<ProviderSavedMethod[]>;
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
