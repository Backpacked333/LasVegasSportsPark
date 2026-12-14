/**
 * Instalment plans in the parent's words (handoff M 2b "Pay in full / 3 × $40", "Today, then 2
 * monthly", "Pay $40.00 today"; M 4a "Manage plan"; SPK-PAY-018 **Proposed**, PA-16, DEC-117;
 * capability `pay_time_installments`). The option, its amounts and its dates are the API's
 * (`GET /v1/obligations/{id}/installment-options`); nothing here computes money.
 *
 * Pure functions: no reads, no clock.
 */
import type { Schema } from '@sportspark/api-client';
import { formatMoney } from './format';

export type InstallmentOption = Schema<'InstallmentOption'>;
export type InstallmentPlan = Schema<'InstallmentPlan'>;

/** The reads a plan changes, on top of what any payment changes. */
export const PLAN_KEYS: readonly (readonly unknown[])[] = [
  ['api', '/me/installment-plans'],
  ['api', '/obligations/{id}/installment-options'],
  ['api', '/me/payment-methods'],
];

/** "$40" for whole amounts, "$33.34" otherwise (the segment's short figure). */
export function shortMoney(amountMinor: number, currency: string): string {
  return formatMoney(amountMinor, currency).replace(/\.00$/u, '');
}

/** "3 × $40"; when the parts differ by the rounding cent, the first part is named ("3 × about $33.34"). */
export function splitLabel(option: InstallmentOption): string {
  const amounts = option.schedule.map((s) => s.amountMinor);
  const first = amounts[0] ?? 0;
  const even = amounts.every((a) => a === first);
  return `${option.count} × ${even ? '' : 'about '}${shortMoney(first, option.currency)}`;
}

/** "monthly" for an interval of about a month, else "every 14 days". */
export function intervalWord(intervalDays: number): string {
  if (intervalDays >= 28 && intervalDays <= 31) return 'monthly';
  if (intervalDays === 7) return 'weekly';
  return `every ${intervalDays} days`;
}

/** "Today, then 2 monthly". */
export function scheduleLabel(option: InstallmentOption): string {
  return `Today, then ${option.count - 1} ${intervalWord(option.intervalDays)}`;
}

/** The instalments of a plan still to be paid, in order. */
export function remainingSteps(plan: InstallmentPlan): InstallmentPlan['installments'] {
  return plan.installments.filter((i) => i.status === 'scheduled' || i.status === 'failed');
}

/** "2 of 3 paid · $40.00 left". */
export function planProgress(plan: InstallmentPlan): string {
  const paid = plan.installments.filter((i) => i.status === 'paid').length;
  return `${paid} of ${plan.installments.length} paid · ${formatMoney(plan.outstandingMinor, plan.currency)} left`;
}
