import { z } from '../zod';
import { withCommandMeta } from '../commands';
import { CurrencyCode } from '../money';
import { ErrorResponseSchema, openApiRegistry } from '../openapi';
import { PageRequestSchema, pageSchema } from '../pagination';
import { Instant } from '../time';
import { PaymentDetailSchema } from './finance';

/**
 * Card payments through a payment provider's own page (SPK-PAY-007, §4.11, §5.2; DEC-019 pending)
 * and what follows from them: the configuration the apps read, the payer's own check and close
 * commands, and disputes (SPK-PAY-008/010/011). A card number never reaches this API (§4.14).
 */

export const PaymentConfigurationSchema = z
  .object({
    cards: z.object({
      /** False while no payment provider is selected: the apps then offer no card anywhere. */
      accepted: z.boolean(),
      /**
       * `hosted_page`: open the provider's page in the system browser (`cardPage`). `test_token`:
       * the deterministic stand-in of development installations. Null while not accepted.
       */
      entry: z.enum(['hosted_page', 'test_token']).nullable(),
      /** The provider's publishable key; it is meant for customers' devices. */
      publishableKey: z.string().nullable(),
      /** The only origin a card page may be opened from. */
      pageOrigin: z.string().nullable(),
    }),
  })
  .openapi('PaymentConfiguration');
export type PaymentConfiguration = z.infer<typeof PaymentConfigurationSchema>;

export const PaymentDisputeStatusSchema = z
  .enum(['inquiry', 'needs_response', 'under_review', 'appealed', 'won', 'lost', 'closed'])
  .openapi('PaymentDisputeStatus', {
    description:
      "inquiry: the customer's bank only asks. needs_response: it took the money back and waits for an answer. under_review: the answer was sent. appealed: a decision is being reviewed again. won: the money was given back. lost: it was not. closed: ended without a decision.",
  });
export type PaymentDisputeStatusValue = z.infer<typeof PaymentDisputeStatusSchema>;

export const PaymentDisputeSchema = z
  .object({
    id: z.uuid(),
    paymentAttemptId: z.uuid(),
    status: PaymentDisputeStatusSchema,
    /** The disputed amount. */
    amountMinor: z.number().int(),
    currency: CurrencyCode,
    /** The provider's word for the reason. */
    reason: z.string(),
    /** Until when the payment provider takes an answer; answers are given there. */
    replyBy: Instant.nullable(),
    openedAt: Instant,
    resolvedAt: Instant.nullable(),
    /** Held by the bank now (0 once decided). */
    withheldMinor: z.number().int(),
    /** Written off because the dispute was lost. */
    lostMinor: z.number().int(),
    /** What the payment provider charged for the dispute. */
    feeMinor: z.number().int(),
    /** The provider's id, to find it in the provider's own dashboard. */
    providerReference: z.string(),
  })
  .openapi('PaymentDispute');
export type PaymentDispute = z.infer<typeof PaymentDisputeSchema>;

export const ListPaymentDisputesQuery = PageRequestSchema.extend({
  paymentAttemptId: z.uuid().optional(),
  /** `open`: inquiry, needs_response, under_review and appealed. */
  state: z.enum(['open', 'decided', 'all']).default('all'),
});
export type ListPaymentDisputesQuery = z.infer<typeof ListPaymentDisputesQuery>;

export const CloseCardPageBody = withCommandMeta({}).strict().openapi('CloseCardPageRequest');
export type CloseCardPageInput = z.infer<typeof CloseCardPageBody>;

// ---------------------------------------------------------------------------------------------
// Routes
// ---------------------------------------------------------------------------------------------

const IdParams = z.object({ id: z.uuid() });
const IdempotencyHeaders = z.object({ 'Idempotency-Key': z.string().min(8).max(128) });
const ok = (description: string, schema: z.ZodType) => ({
  description,
  content: { 'application/json': { schema } },
});
const err = (description: string) => ok(description, ErrorResponseSchema);

openApiRegistry.registerPath({
  method: 'get',
  path: '/payment-configuration',
  summary: 'Whether a card can be used here, and how it is entered (SPK-PAY-007, §5.2)',
  description:
    'Read by the apps before they offer a card, so card payments are switched on or off for every installed app by the server. Holds no secret.',
  tags: ['Finance'],
  security: [],
  responses: { 200: ok('The configuration', PaymentConfigurationSchema) },
});
openApiRegistry.registerPath({
  method: 'get',
  path: '/payment-return',
  summary: "Where the browser goes after the payment provider's page: hands over to the app",
  description:
    'A web page. It knows nothing about the payment and says so: the outcome comes from the provider (§4.11 step 6), never from this address.',
  tags: ['Finance'],
  security: [],
  responses: {
    200: {
      description: 'A page that opens the customer app',
      content: { 'text/html': { schema: z.string() } },
    },
  },
});
openApiRegistry.registerPath({
  method: 'post',
  path: '/payments/{id}/check',
  summary: 'Ask the payment provider now what became of my payment (SPK-PAY-007)',
  tags: ['Finance'],
  request: { params: IdParams, headers: IdempotencyHeaders },
  responses: {
    201: ok('The payment as it is now', PaymentDetailSchema),
    404: err('Not found or not mine'),
    429: err('Asked too often'),
    503: err('Paused while the organization recovers from a restore'),
  },
});
openApiRegistry.registerPath({
  method: 'post',
  path: '/payments/{id}/close-page',
  summary: "Close a payment's card page so it can be paid another way (SPK-PAY-007, SPK-PAY-012)",
  description:
    'The payer, or staff who take payments at the desk. The provider is asked to close the page; a payment made meanwhile is recorded instead, and without an answer nothing is assumed.',
  tags: ['Finance'],
  request: {
    params: IdParams,
    headers: IdempotencyHeaders,
    body: { content: { 'application/json': { schema: CloseCardPageBody } } },
  },
  responses: {
    201: ok('The payment as it is now: canceled, or already paid', PaymentDetailSchema),
    404: err('Not found or not visible'),
    409: err('PAYMENT_PAGE_NOT_CLOSED: the provider did not answer; try again'),
    503: err('Paused while the organization recovers from a restore'),
  },
});
openApiRegistry.registerPath({
  method: 'get',
  path: '/payment-disputes',
  summary: "Card payments a customer's bank questioned, newest first (SPK-PAY-011)",
  tags: ['Finance'],
  request: { query: ListPaymentDisputesQuery },
  responses: {
    200: ok('Disputes', pageSchema(PaymentDisputeSchema)),
    403: err('Access denied'),
  },
});
openApiRegistry.registerPath({
  method: 'get',
  path: '/payment-disputes/{id}',
  summary: 'One disputed card payment',
  tags: ['Finance'],
  request: { params: IdParams },
  responses: { 200: ok('The dispute', PaymentDisputeSchema), 404: err('Not found') },
});
