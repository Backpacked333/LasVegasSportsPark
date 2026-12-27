import { z } from '../zod';
import { Revision, withCommandMeta } from '../commands';
import { ErrorResponseSchema, openApiRegistry } from '../openapi';
import { Instant } from '../time';
import { PaymentActionSchema } from './finance';

/**
 * Saved payment methods (SPK-PAY-017, proposed amendment PA-16; capability
 * `saved_payment_methods`, DEC-116 pending; handoff M 2b, M 3b). A customer saves a method with the
 * payment provider through the provider's own hosted fields and pays with it afterwards. This API
 * receives the single-use set-up token those fields return and keeps the provider's reference with
 * the display facts (brand, last four digits, expiry). A card number never reaches it (§4.14): a
 * value that could hold one is rejected outright.
 *
 * Every route is the signed-in person's own: nobody lists, uses, removes or changes another
 * person's method, and another person's method id answers NOT_FOUND (§4.10). Adding a method and
 * paying with one need the capability; listing, removing and choosing the default never do.
 */

/** The single-use token the provider's hosted fields return for a set-up; never card data. */
export const PaymentMethodSetupToken = z
  .string()
  .trim()
  .regex(/^seti_[A-Za-z0-9_]{3,100}$/, 'must be a provider set-up token (seti_…)')
  .refine((v) => !/\d{12,19}/.test(v), 'card details must never be sent to this API')
  .openapi('PaymentMethodSetupToken');

export const SavedPaymentMethodStatusSchema = z
  .enum(['pending', 'active', 'failed', 'unknown', 'removed'])
  .openapi('SavedPaymentMethodStatus', {
    description:
      "pending: the set-up was sent to the provider, or waits for the card on the provider's page. active: saved and usable. failed: the provider refused the set-up (failureReason). unknown: the provider gave no answer; it is asked again and nothing can be charged meanwhile. removed: no longer usable.",
  });
export type SavedPaymentMethodStatus = z.infer<typeof SavedPaymentMethodStatusSchema>;

export const SavedPaymentMethodSchema = z
  .object({
    id: z.uuid(),
    status: SavedPaymentMethodStatusSchema,
    /** The provider's word for the card network or method kind, lower case (`visa`). */
    brand: z.string().nullable(),
    last4: z.string().nullable(),
    expMonth: z.number().int().nullable(),
    expYear: z.number().int().nullable(),
    isDefault: z.boolean(),
    /** An active installment plan charges this method: it cannot be removed until the plan names another. */
    inUseByPlan: z.boolean(),
    failureReason: z.string().nullable(),
    /**
     * While `pending`: the provider's page the card is entered on. Sent only by the commands that
     * just asked the provider for it (add, check); a list never holds it.
     */
    actionRequired: PaymentActionSchema.nullable(),
    revision: Revision,
    createdAt: Instant,
    removedAt: Instant.nullable(),
  })
  .openapi('SavedPaymentMethod');
export type SavedPaymentMethod = z.infer<typeof SavedPaymentMethodSchema>;

export const SavedPaymentMethodListSchema = z
  .object({ items: z.array(SavedPaymentMethodSchema) })
  .openapi('SavedPaymentMethodList');
export type SavedPaymentMethodList = z.infer<typeof SavedPaymentMethodListSchema>;

export const ListMyPaymentMethodsQuery = z.object({
  /** `usable` (default): active methods and set-ups still being confirmed. `all`: removed and failed ones too. */
  include: z.enum(['usable', 'all']).default('usable'),
});
export type ListMyPaymentMethodsQuery = z.infer<typeof ListMyPaymentMethodsQuery>;

export const AddPaymentMethodBody = withCommandMeta({
  setupToken: PaymentMethodSetupToken.optional(),
  /** Enter the card on the payment provider's own page (`actionRequired` of the answer). */
  cardPage: z.literal(true).optional(),
  makeDefault: z.boolean().default(false),
})
  .strict()
  .refine((v) => (v.setupToken === undefined) !== (v.cardPage === undefined), {
    message: 'name exactly one of setupToken and cardPage',
    path: ['setupToken'],
  })
  .openapi('AddPaymentMethodRequest');
export type AddPaymentMethodInput = z.infer<typeof AddPaymentMethodBody>;

export const RemovePaymentMethodBody = withCommandMeta({})
  .extend({ expectedRevision: Revision })
  .strict()
  .openapi('RemovePaymentMethodRequest');
export type RemovePaymentMethodInput = z.infer<typeof RemovePaymentMethodBody>;

export const MakeDefaultPaymentMethodBody = withCommandMeta({})
  .strict()
  .openapi('MakeDefaultPaymentMethodRequest');
export type MakeDefaultPaymentMethodInput = z.infer<typeof MakeDefaultPaymentMethodBody>;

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
  path: '/me/payment-methods',
  summary:
    'My saved payment methods: display facts only, never a card number (SPK-PAY-017, Proposed PA-16)',
  tags: ['Finance'],
  request: { query: ListMyPaymentMethodsQuery },
  responses: {
    200: ok('My saved payment methods, the default first', SavedPaymentMethodListSchema),
    403: err('Access denied'),
  },
});
openApiRegistry.registerPath({
  method: 'post',
  path: '/me/payment-methods',
  summary:
    "Save a payment method from the provider's hosted-fields set-up token (capability saved_payment_methods; SPK-PAY-017, Proposed PA-16)",
  tags: ['Finance'],
  request: {
    headers: IdempotencyHeaders,
    body: { content: { 'application/json': { schema: AddPaymentMethodBody } } },
  },
  responses: {
    201: ok(
      'The method as the provider answered: active, pending (actionRequired: enter the card there), failed (failureReason) or unknown (being confirmed)',
      SavedPaymentMethodSchema,
    ),
    400: err('Validation failed'),
    403: err('Access denied, or CAPABILITY_DISABLED'),
    409: err('PAYMENT_METHOD_LIMIT or IDEMPOTENCY_*'),
    429: err('Too many set-ups; try again later'),
    503: err('Paused while the organization recovers from a restore'),
  },
});
openApiRegistry.registerPath({
  method: 'post',
  path: '/me/payment-methods/{id}/remove',
  summary:
    'Remove one of my saved payment methods (refused while an active installment plan charges it)',
  tags: ['Finance'],
  request: {
    params: IdParams,
    headers: IdempotencyHeaders,
    body: { content: { 'application/json': { schema: RemovePaymentMethodBody } } },
  },
  responses: {
    201: ok('The removed method', SavedPaymentMethodSchema),
    400: err('Validation failed'),
    404: err('Not found or not mine'),
    409: err(
      'PAYMENT_METHOD_IN_USE, PAYMENT_OUTCOME_UNKNOWN, STALE_REVISION, INVALID_TRANSITION or IDEMPOTENCY_*',
    ),
    503: err('Paused while the organization recovers from a restore'),
  },
});
openApiRegistry.registerPath({
  method: 'post',
  path: '/me/payment-methods/{id}/make-default',
  summary: 'Make one of my saved payment methods the default',
  tags: ['Finance'],
  request: {
    params: IdParams,
    headers: IdempotencyHeaders,
    body: { content: { 'application/json': { schema: MakeDefaultPaymentMethodBody } } },
  },
  responses: {
    201: ok('The method, now the default', SavedPaymentMethodSchema),
    400: err('Validation failed'),
    404: err('Not found or not mine'),
    409: err('INVALID_TRANSITION or IDEMPOTENCY_*'),
    503: err('Paused while the organization recovers from a restore'),
  },
});
openApiRegistry.registerPath({
  method: 'post',
  path: '/me/payment-methods/{id}/check',
  summary:
    'Ask the payment provider again about a payment method I am saving (after its page, or when nothing was heard)',
  tags: ['Finance'],
  request: { params: IdParams, headers: IdempotencyHeaders },
  responses: {
    201: ok('The method as it is now', SavedPaymentMethodSchema),
    404: err('Not found or not mine'),
    429: err('Asked too often'),
    503: err('Paused while the organization recovers from a restore'),
  },
});
