import { defineStateMachine } from '@sportspark/contracts';

/**
 * Finance Package G lifecycles (§4.6 "every command defines its allowed source state"; FIN-06
 * point of sale, FIN-07 accounting export). The database guards of migrations 0607 and 0608
 * (`pos_products_guard`, `pos_registers_guard`, `pos_register_sessions_guard`, `pos_sales_guard`,
 * `pos_tenders_guard`, `accounting_mappings_guard`, `accounting_export_batches_guard`) refuse
 * exactly the transitions these machines refuse. Sale lines and returns are append-only facts.
 */

export type PosProductState = 'active' | 'retired';
export type PosProductEvent = 'retire';
export const PosProductMachine = defineStateMachine<PosProductState, PosProductEvent>({
  name: 'PosProduct',
  initial: 'active',
  states: ['active', 'retired'],
  terminal: ['retired'],
  transitions: { active: { retire: 'retired' }, retired: {} },
});

export type PosRegisterState = 'active' | 'retired';
export type PosRegisterEvent = 'retire';
export const PosRegisterMachine = defineStateMachine<PosRegisterState, PosRegisterEvent>({
  name: 'PosRegister',
  initial: 'active',
  states: ['active', 'retired'],
  terminal: ['retired'],
  transitions: { active: { retire: 'retired' }, retired: {} },
});

export type PosRegisterSessionState = 'open' | 'closed';
export type PosRegisterSessionEvent = 'close';
export const PosRegisterSessionMachine = defineStateMachine<
  PosRegisterSessionState,
  PosRegisterSessionEvent
>({
  name: 'PosRegisterSession',
  initial: 'open',
  states: ['open', 'closed'],
  terminal: ['closed'],
  transitions: { open: { close: 'closed' }, closed: {} },
});

export type PosSaleState = 'open' | 'paid' | 'voided' | 'partially_returned' | 'returned';
export type PosSaleEvent = 'pay' | 'void' | 'return_part' | 'return_all';
export const PosSaleMachine = defineStateMachine<PosSaleState, PosSaleEvent>({
  name: 'PosSale',
  initial: 'open',
  states: ['open', 'paid', 'voided', 'partially_returned', 'returned'],
  terminal: ['voided', 'returned'],
  transitions: {
    open: { pay: 'paid', void: 'voided' },
    paid: { return_part: 'partially_returned', return_all: 'returned' },
    partially_returned: { return_part: 'partially_returned', return_all: 'returned' },
    voided: {},
    returned: {},
  },
});

/** A card tender waits for the provider; cash and external tenders are settled when recorded. */
export type PosTenderState = 'pending' | 'settled' | 'failed';
export type PosTenderEvent = 'settle' | 'fail';
export const PosTenderMachine = defineStateMachine<PosTenderState, PosTenderEvent>({
  name: 'PosTender',
  initial: 'pending',
  states: ['pending', 'settled', 'failed'],
  terminal: ['settled', 'failed'],
  transitions: { pending: { settle: 'settled', fail: 'failed' }, settled: {}, failed: {} },
});

export type AccountingMappingState = 'proposed' | 'approved' | 'retired';
export type AccountingMappingEvent = 'approve' | 'withdraw' | 'retire';
export const AccountingMappingMachine = defineStateMachine<
  AccountingMappingState,
  AccountingMappingEvent
>({
  name: 'AccountingMapping',
  initial: 'proposed',
  states: ['proposed', 'approved', 'retired'],
  terminal: ['retired'],
  transitions: {
    proposed: { approve: 'approved', withdraw: 'retired' },
    approved: { retire: 'retired' },
    retired: {},
  },
});

export type AccountingExportBatchState =
  'prepared' | 'submitted' | 'accepted' | 'rejected' | 'unknown' | 'canceled';
export type AccountingExportBatchEvent = 'submit' | 'cancel' | 'accept' | 'reject' | 'lose';
export const AccountingExportBatchMachine = defineStateMachine<
  AccountingExportBatchState,
  AccountingExportBatchEvent
>({
  name: 'AccountingExportBatch',
  initial: 'prepared',
  states: ['prepared', 'submitted', 'accepted', 'rejected', 'unknown', 'canceled'],
  terminal: ['accepted', 'rejected', 'canceled'],
  transitions: {
    prepared: { submit: 'submitted', cancel: 'canceled' },
    submitted: { accept: 'accepted', reject: 'rejected', lose: 'unknown' },
    unknown: { accept: 'accepted', reject: 'rejected' },
    accepted: {},
    rejected: {},
    canceled: {},
  },
});

/**
 * A saved payment method (SPK-PAY-017, proposed amendment PA-16; migration 0698 lists the same
 * states). `pending`: the set-up was sent to the provider. `unknown`: no answer arrived; the
 * provider is asked again and nothing can be charged meanwhile. `active`: vaulted and usable.
 * `failed`: the provider refused the set-up. `removed`: no longer usable (the record stays for the
 * payments that named it).
 */
export type SavedPaymentMethodState = 'pending' | 'active' | 'failed' | 'unknown' | 'removed';
export type SavedPaymentMethodEvent = 'activate' | 'fail' | 'lose_track' | 'remove';
export const SavedPaymentMethodMachine = defineStateMachine<
  SavedPaymentMethodState,
  SavedPaymentMethodEvent
>({
  name: 'SavedPaymentMethod',
  initial: 'pending',
  states: ['pending', 'active', 'failed', 'unknown', 'removed'],
  terminal: ['failed', 'removed'],
  transitions: {
    pending: { activate: 'active', fail: 'failed', lose_track: 'unknown' },
    unknown: { activate: 'active', fail: 'failed' },
    active: { remove: 'removed' },
    failed: {},
    removed: {},
  },
});

/**
 * An installment plan (SPK-PAY-006, SPK-PAY-018; migration 0600 lists the same states in the
 * `installment_plans.status` check). `active`: its installments are still owed or collected.
 * `completed`: every installment was paid. `defaulted`: collection was given up. `canceled`: the
 * plan was ended and what it still asked for is no longer owed through it (an aborted or
 * compensated checkout, or a plan chosen at pay time whose first charge failed).
 */
export type InstallmentPlanState = 'active' | 'completed' | 'defaulted' | 'canceled';
export type InstallmentPlanEvent = 'complete' | 'default' | 'cancel';
export const InstallmentPlanMachine = defineStateMachine<
  InstallmentPlanState,
  InstallmentPlanEvent
>({
  name: 'InstallmentPlan',
  initial: 'active',
  states: ['active', 'completed', 'defaulted', 'canceled'],
  terminal: ['completed', 'defaulted', 'canceled'],
  transitions: {
    active: { complete: 'completed', default: 'defaulted', cancel: 'canceled' },
    completed: {},
    defaulted: {},
    canceled: {},
  },
});

/**
 * One installment of a plan (the database guard `installments_machine` of migration 0600 refuses
 * exactly the transitions this machine refuses). A failed collection that fails again stays
 * `failed`; an extension reschedules it.
 */
export type InstallmentState = 'scheduled' | 'paid' | 'failed' | 'canceled';
export type InstallmentEvent = 'pay' | 'fail' | 'reschedule' | 'cancel';
export const InstallmentMachine = defineStateMachine<InstallmentState, InstallmentEvent>({
  name: 'Installment',
  initial: 'scheduled',
  states: ['scheduled', 'paid', 'failed', 'canceled'],
  terminal: ['paid', 'canceled'],
  transitions: {
    scheduled: { pay: 'paid', fail: 'failed', cancel: 'canceled' },
    failed: { pay: 'paid', reschedule: 'scheduled', cancel: 'canceled' },
    paid: {},
    canceled: {},
  },
});
