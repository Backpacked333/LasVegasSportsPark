/**
 * An installment plan the payer chooses when paying a fee, and managing a plan (SPK-PAY-018,
 * **Proposed** amendment PA-16; capability `pay_time_installments`, DEC-117; redesign handoff
 * M 2b "Pay in full / 3 × $40" and M 4a "Manage plan").
 *
 * - The option is the server's: the count, the amounts and the dates come from the installment
 *   policy in force (POL-016, DEC-008). A client never sends an amount or a date.
 * - A plan chosen this way always charges one of the payer's own saved payment methods
 *   (SPK-PAY-017), with the future charges explicitly authorized.
 * - The first installment is charged in the same command; its outcome is an ordinary payment
 *   outcome (a decline moves no money and leaves the first installment an open balance).
 */
import { z } from '../zod';
import { Revision, withCommandMeta } from '../commands';
import { CurrencyCode } from '../money';
import { ErrorResponseSchema, openApiRegistry } from '../openapi';
import { Instant } from '../time';
import { InstallmentPlanSchema, PaymentOutcomeSchema } from './finance';

export const InstallmentOptionReasonSchema = z
  .enum([
    'capability_off',
    'policy_disabled',
    'not_open',
    'team_fee',
    'part_of_order',
    'already_in_plan',
    'partly_paid',
    'payment_in_progress',
    'amount_too_small',
  ])
  .openapi('InstallmentOptionReason', {
    description:
      'Why no plan is offered for this fee: the organization does not use plans chosen when paying; the installment policy is off; the fee is not open; it is a team fee; it belongs to an order (whose checkout decides its plan); it is itself an installment; part of it is already paid; a payment of it is in progress; each installment would be under the minimum.',
  });
export type InstallmentOptionReason = z.infer<typeof InstallmentOptionReasonSchema>;

export const InstallmentScheduleStepSchema = z
  .object({ sequence: z.number().int(), dueAt: Instant, amountMinor: z.number().int() })
  .openapi('InstallmentScheduleStep');

export const InstallmentOptionSchema = z
  .object({
    count: z.number().int(),
    intervalDays: z.number().int(),
    currency: CurrencyCode,
    totalMinor: z.number().int(),
    /** The first step is due now and is charged when the plan is chosen. */
    schedule: z.array(InstallmentScheduleStepSchema),
  })
  .openapi('InstallmentOption');
export type InstallmentOption = z.infer<typeof InstallmentOptionSchema>;

export const InstallmentOptionsSchema = z
  .object({
    obligationId: z.uuid(),
    available: z.boolean(),
    reason: InstallmentOptionReasonSchema.nullable(),
    option: InstallmentOptionSchema.nullable(),
  })
  .openapi('InstallmentOptions');
export type InstallmentOptions = z.infer<typeof InstallmentOptionsSchema>;

export const ChooseInstallmentPlanBody = withCommandMeta({
  /** Must be the count the options read offered; anything else is refused. */
  count: z.number().int().min(2).max(24),
  /** One of the payer's own saved payment methods (SPK-PAY-017): charged now and for each later installment. */
  paymentMethodId: z.uuid(),
  /** The payer's explicit authorization of the later charges; a plan is never created without it. */
  authorizeFutureInstallments: z.literal(true),
})
  .strict()
  .openapi('ChooseInstallmentPlanRequest');
export type ChooseInstallmentPlanInput = z.infer<typeof ChooseInstallmentPlanBody>;

export const ChosenInstallmentPlanSchema = z
  .object({
    plan: InstallmentPlanSchema,
    /** The charge of the first installment, as any payment outcome (never success before evidence). */
    firstPayment: PaymentOutcomeSchema,
  })
  .openapi('ChosenInstallmentPlan');
export type ChosenInstallmentPlan = z.infer<typeof ChosenInstallmentPlanSchema>;

export const ChangePlanPaymentMethodBody = withCommandMeta({
  paymentMethodId: z.uuid(),
  authorizeFutureInstallments: z.literal(true),
})
  .extend({ expectedRevision: Revision })
  .strict()
  .openapi('ChangePlanPaymentMethodRequest');
export type ChangePlanPaymentMethodInput = z.infer<typeof ChangePlanPaymentMethodBody>;

export const MyInstallmentPlansQuery = z.object({
  /** `active` (default): plans still being paid. `all`: completed, defaulted and canceled ones too. */
  status: z.enum(['active', 'all']).default('active'),
});
export type MyInstallmentPlansQuery = z.infer<typeof MyInstallmentPlansQuery>;

export const MyInstallmentPlanSchema = z
  .object({
    plan: InstallmentPlanSchema,
    /** What the plan pays for: the fee it replaced, or "Registration order". */
    description: z.string(),
  })
  .openapi('MyInstallmentPlan');
export type MyInstallmentPlan = z.infer<typeof MyInstallmentPlanSchema>;

export const MyInstallmentPlanListSchema = z
  .object({ items: z.array(MyInstallmentPlanSchema) })
  .openapi('MyInstallmentPlanList');
export type MyInstallmentPlanList = z.infer<typeof MyInstallmentPlanListSchema>;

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
  path: '/obligations/{id}/installment-options',
  summary:
    'Whether this fee can be paid in installments, and the schedule offered (SPK-PAY-018, Proposed PA-16)',
  tags: ['Finance'],
  request: { params: IdParams },
  responses: {
    200: ok('The option, or why none is offered', InstallmentOptionsSchema),
    403: err('Access denied'),
    404: err('Not found or not visible'),
  },
});
openApiRegistry.registerPath({
  method: 'post',
  path: '/obligations/{id}/installment-plan',
  summary:
    'Replace an open fee by an installment plan on a saved payment method and charge the first installment (capability pay_time_installments; SPK-PAY-018, Proposed PA-16)',
  tags: ['Finance'],
  request: {
    params: IdParams,
    headers: IdempotencyHeaders,
    body: { content: { 'application/json': { schema: ChooseInstallmentPlanBody } } },
  },
  responses: {
    201: ok('The plan and the outcome of the first charge', ChosenInstallmentPlanSchema),
    400: err('Validation failed (the count is not the one offered; amounts are never accepted)'),
    403: err('Access denied, or CAPABILITY_DISABLED'),
    404: err('Not found or not visible'),
    409: err(
      'INSTALLMENT_PLAN_NOT_AVAILABLE, PAYMENT_METHOD_NOT_ACTIVE, PAYMENT_OUTCOME_UNKNOWN, INVALID_TRANSITION or IDEMPOTENCY_*',
    ),
    503: err('Paused while the organization recovers from a restore'),
  },
});
openApiRegistry.registerPath({
  method: 'get',
  path: '/me/installment-plans',
  summary: 'The installment plans I pay (SPK-PAY-018, Proposed PA-16)',
  tags: ['Finance'],
  request: { query: MyInstallmentPlansQuery },
  responses: {
    200: ok(
      'My plans, the one with the earliest open installment first',
      MyInstallmentPlanListSchema,
    ),
    403: err('Access denied'),
  },
});
openApiRegistry.registerPath({
  method: 'post',
  path: '/installment-plans/{id}/payment-method',
  summary:
    'Charge the rest of my installment plan to another of my saved payment methods (SPK-PAY-018, Proposed PA-16)',
  tags: ['Finance'],
  request: {
    params: IdParams,
    headers: IdempotencyHeaders,
    body: { content: { 'application/json': { schema: ChangePlanPaymentMethodBody } } },
  },
  responses: {
    201: ok('The plan, now charging the method named', InstallmentPlanSchema),
    400: err('Validation failed'),
    403: err('Access denied, or CAPABILITY_DISABLED'),
    404: err('Not found or not mine'),
    409: err('PAYMENT_METHOD_NOT_ACTIVE, STALE_REVISION, INVALID_TRANSITION or IDEMPOTENCY_*'),
    503: err('Paused while the organization recovers from a restore'),
  },
});
