/**
 * Entering a card (SPK-PAY-007, §4.11, §4.13, §4.14; DEC-019). The card is typed on the payment
 * provider's own page, never in this app: on a phone in the operating system's browser
 * (`hosted-page.ts`), and for the app in a browser in the same tab (`hosted-page.web.ts`).
 *
 * Coming back says nothing about the payment: a person can also just close the window. Every caller
 * asks the API what became of it (`POST /v1/payments/{id}/check`).
 *
 * The address of a page is a key to one payment, so it is never logged, stored or shown.
 */
import type { Schema } from '@sportspark/api-client';

export type PaymentAction = Schema<'PaymentAction'>;

/** What the page is opened for: a payment, or a card to be saved. */
export type CardPageSubject = { payment: string } | { card: string };

export interface CardEntry {
  /**
   * Shows the page until the person is back in the app: `returned` by the page's own way back,
   * `closed` by closing it. Rejects when the page could not be opened. In a browser the app itself
   * makes way for the page; the way back then opens `/payment-return` (`PaymentReturnScreen`).
   */
  open(url: string, subject: CardPageSubject): Promise<'returned' | 'closed'>;
}

/** Scheme and host of a web address, in lower case; null for anything else. */
function originOf(url: string): { origin: string; secure: boolean; loopback: boolean } | null {
  // An "@" before the first "/" would name a user, not the host that follows a glance at it.
  const match = /^(https?):\/\/([^/?#@\\\s]+)(?=$|[/?#])/i.exec(url);
  if (!match) return null;
  const scheme = (match[1] as string).toLowerCase();
  const host = (match[2] as string).toLowerCase();
  return {
    origin: `${scheme}://${host}`,
    secure: scheme === 'https',
    loopback: /^(?:localhost|127\.0\.0\.1|10\.0\.2\.2)(?::\d+)?$/.test(host),
  };
}

/**
 * Whether the app may open this address: a card page only on the origin the API names for the
 * provider (`GET /v1/payment-configuration`), a bank's own page on any encrypted address. A
 * development build may also open a page of the computer it is developed on.
 */
export function mayOpen(
  action: Pick<PaymentAction, 'type' | 'url'>,
  pageOrigin: string | null,
  development: boolean = __DEV__,
): boolean {
  const page = originOf(action.url);
  if (!page) return false;
  if (!page.secure && !(development && page.loopback)) return false;
  return action.type !== 'hosted_page' || page.origin === pageOrigin?.toLowerCase();
}

/** Payments started on this screen a moment ago, whose card page opens by itself, once. */
const justStarted = new Set<string>();
const waitingSteps = new Set<() => void>();

/**
 * After "Pay" answered with a card page: the `CardStep` of this payment opens it, whether it is
 * already on the screen (a refreshed read can show it before the answer arrives here) or next.
 */
export function openPageOf(payment: {
  id: string;
  actionRequired: Pick<PaymentAction, 'type'> | null;
}): void {
  if (payment.actionRequired?.type !== 'hosted_page') return;
  justStarted.add(payment.id);
  for (const step of [...waitingSteps]) step();
}

/** Tells a step on the screen when a payment was just started; returns how to stop. */
export function onStarted(step: () => void): () => void {
  waitingSteps.add(step);
  return () => void waitingSteps.delete(step);
}

/** Whether the page of this payment should open by itself now (true once). */
export function takeStarted(paymentId: string): boolean {
  return justStarted.delete(paymentId);
}
