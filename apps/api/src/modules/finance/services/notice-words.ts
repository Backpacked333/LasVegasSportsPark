import { formatMoney, money } from '@sportspark/contracts';
import { providerSelection, type AppConfig } from '../../../kernel';

/** The words finance's customer notices share (FIN-05, SPK-COMMS-002). */

/** "Mar 1, 2027, 5:00 PM PST": facility-local, with the zone as people name it (SPK-SCHED-008). */
export function localDateTime(instant: Date, timezone: string | null): string {
  if (!timezone) return `${instant.toISOString().slice(0, 16).replace('T', ' ')} UTC`;
  return new Intl.DateTimeFormat('en-US', {
    timeZone: timezone,
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
    timeZoneName: 'short',
  }).format(instant);
}

export function amount(amountMinor: number, currency: string): string {
  try {
    return formatMoney(money(amountMinor, currency));
  } catch {
    return `${amountMinor} ${currency} (minor units)`;
  }
}

/**
 * What a notice says about money going back, for the app: `payment_attention` otherwise asks for a
 * payment, and nobody is asked to pay because they were refunded (SPK-UX-003).
 */
export function moneyBack(refund: 'made' | 'credited' | 'failed') {
  return { refund };
}

/** The same for a notice about money that asks for nothing: a share that is no longer needed. */
export const NOTHING_TO_PAY = { nothingToPay: true } as const;

/** The same for a receipt: the money was taken, whatever is still to pay beside it. */
export const PAYMENT_RECEIVED = { paymentReceived: true } as const;

/** What a desk calls each kind of money, in a customer's words. */
export const PAID_BY = { cash: 'cash', check: 'check', external_terminal: 'card' } as const;

/**
 * What was still to pay of the fee when a notice about it was written: the app shows what is left
 * now instead once that has changed (SPK-UX-003).
 */
export function stillToPay(leftMinor: number) {
  return { leftMinor };
}

/** Whom a text names beside the people it goes to; communications guards those names (§4.14). */
export function aboutPeople(personIds: readonly string[]): { aboutPersonIds?: string[] } {
  return personIds.length > 0 ? { aboutPersonIds: [...new Set(personIds)] } : {};
}

/** "A", "A and B", "A, B and C". */
export function listed(names: readonly string[]): string {
  if (names.length < 2) return names[0] ?? '';
  return `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
}

/**
 * How a customer pays what a notice names (SPK-PAY-012): in the app only when a card provider is
 * connected, and always at the front desk.
 */
export function howToPay(config: AppConfig): string {
  return providerSelection(config, 'PAYMENT_PROVIDER') === 'none'
    ? 'Pay it at the front desk.'
    : 'Pay it in the app or at the front desk.';
}
