import {
  HOSTED_PAGE_METHOD_REF,
  type CreatePaymentRequest,
  type ProviderCustomer,
  type ProviderMethodLookup,
  type ProviderPaymentLookup,
  type SaveMethodRequest,
} from '../finance.ports';

/** Requests to a payment provider for tests that speak to an adapter directly. */

const ORGANIZATION = '00000000-0000-7000-8000-000000000001';
export const SUBMITTED_AT = new Date('2026-11-02T15:00:00Z');
export const RETURN_URL = 'https://app.example.test/v1/payment-return';

/** A payment of `key` (the attempt's id) with a method, or on the hosted page without one. */
export function paymentRequest(
  key: string,
  options: Partial<CreatePaymentRequest> = {},
): CreatePaymentRequest {
  const hosted = (options.paymentMethodRef ?? HOSTED_PAGE_METHOD_REF) === HOSTED_PAGE_METHOD_REF;
  return {
    idempotencyKey: key,
    amountMinor: 10_000,
    currency: 'USD',
    entry: hosted ? 'hosted_page' : 'method',
    paymentMethodRef: HOSTED_PAGE_METHOD_REF,
    offSession: false,
    returnUrl: RETURN_URL,
    submittedAt: SUBMITTED_AT,
    metadata: { organizationId: ORGANIZATION, paymentAttemptId: key },
    ...options,
  };
}

export function paymentLookup(
  key: string,
  options: Partial<ProviderPaymentLookup> = {},
): ProviderPaymentLookup {
  return {
    idempotencyKey: key,
    providerReference: null,
    entry: 'method',
    submittedAt: SUBMITTED_AT,
    ...options,
  };
}

/** Whose saved cards they are, for an adapter whose vault needs no customer of its own. */
export function vaultCustomer(customerKey: string): ProviderCustomer {
  return { customerKey, customerReference: null };
}

export function savedMethodLookup(
  key: string,
  customerKey: string,
  options: Partial<ProviderMethodLookup> = {},
): ProviderMethodLookup {
  return {
    ...vaultCustomer(customerKey),
    idempotencyKey: key,
    setupReference: null,
    submittedAt: SUBMITTED_AT,
    ...options,
  };
}

/** A card to save for `customerKey`: with a test token, or on the hosted page without one. */
export function saveMethodRequest(
  key: string,
  customerKey: string,
  options: Partial<SaveMethodRequest> = {},
): SaveMethodRequest {
  return {
    idempotencyKey: key,
    setupToken: null,
    ...vaultCustomer(customerKey),
    returnUrl: RETURN_URL,
    submittedAt: SUBMITTED_AT,
    metadata: { organizationId: ORGANIZATION, paymentMethodId: key },
    ...options,
  };
}
