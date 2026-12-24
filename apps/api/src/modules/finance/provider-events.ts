import { CurrencyCode, z } from '@sportspark/contracts';

/**
 * A payment provider's event in this module's own words (§4.11 step 6): what an adapter's
 * `readWebhook` answers and what the kernel inbox stores (`{ sequence, data }`, with the event's id
 * and type in their own columns). It is internal: the public route takes whatever the selected
 * provider signs, and this schema refuses an adapter that read it wrongly before anything is
 * recorded.
 *
 * It never holds what the payer must do next (a page address), a card's facts or a person's
 * details, because inbox events are kept.
 */
const reference = z.string().min(1).max(200);

/** Provider-side ordering of events for one object, when the provider has one. */
const sequence = z.number().int().min(0).optional();

const MoneyFact = {
  /** From our own metadata on the provider's object; absent on events that do not carry it. */
  organizationId: z.uuid().optional(),
  providerReference: reference,
  amountMinor: z.number().int().optional(),
  currency: CurrencyCode.optional(),
  failureReason: z.string().max(500).optional(),
};

export const PAYMENT_EVENT_TYPES = [
  'payment.succeeded',
  'payment.failed',
  'payment.canceled',
  'payment.processing',
  'payment.requires_action',
] as const;
export const REFUND_EVENT_TYPES = ['refund.succeeded', 'refund.failed'] as const;

export const PaymentEventSchema = z.object({
  id: z.string().min(1).max(200),
  type: z.enum(PAYMENT_EVENT_TYPES),
  sequence,
  data: z.object({
    ...MoneyFact,
    chargeReference: reference.optional(),
    paymentAttemptId: z.uuid().optional(),
    feeMinor: z.number().int().min(0).optional(),
  }),
});

export const RefundEventSchema = z.object({
  id: z.string().min(1).max(200),
  type: z.enum(REFUND_EVENT_TYPES),
  sequence,
  data: z.object({
    ...MoneyFact,
    refundAttemptId: z.uuid().optional(),
    /** The payment it returns money of, for a refund made by hand at the provider. */
    chargeReference: reference.optional(),
  }),
});

export const PROVIDER_DISPUTE_STATUSES = [
  'inquiry',
  'needs_response',
  'under_review',
  'appealed',
  'won',
  'lost',
  'closed',
] as const;
export type ProviderDisputeStatus = (typeof PROVIDER_DISPUTE_STATUSES)[number];

/**
 * A customer's bank questions or takes back a payment (a dispute or chargeback). Every event
 * carries the whole state and every money movement so far, so one lost or late event is made good
 * by the next.
 */
export const DisputeEventSchema = z.object({
  id: z.string().min(1).max(200),
  type: z.literal('dispute.changed'),
  sequence,
  data: z.object({
    organizationId: z.uuid().optional(),
    /** The provider's id of the dispute. */
    providerReference: reference,
    /** The payment it is about (`payment_attempts.charge_reference` or `provider_reference`). */
    chargeReference: reference,
    status: z.enum(PROVIDER_DISPUTE_STATUSES),
    amountMinor: z.number().int().min(0),
    currency: CurrencyCode,
    /** The provider's word for the reason, as it is. */
    reason: z.string().max(100),
    /** Until when the provider takes an answer. */
    replyBy: z.iso.datetime({ offset: true }).nullable(),
    openedAt: z.iso.datetime({ offset: true }),
    /** Money taken from (negative) or given back to (positive) the account, and its fees. */
    movements: z
      .array(
        z.object({
          reference,
          amountMinor: z.number().int(),
          feeMinor: z.number().int(),
        }),
      )
      .max(20),
  }),
});

export const ProviderEventSchema = z.discriminatedUnion('type', [
  PaymentEventSchema,
  RefundEventSchema,
  DisputeEventSchema,
]);
export type ProviderEvent = z.infer<typeof ProviderEventSchema>;
export type ProviderPaymentEvent = z.infer<typeof PaymentEventSchema>;
export type ProviderRefundEvent = z.infer<typeof RefundEventSchema>;
export type ProviderDisputeEvent = z.infer<typeof DisputeEventSchema>;
