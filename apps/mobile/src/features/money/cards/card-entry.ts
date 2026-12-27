/**
 * Entering a card (SPK-PAY-007, §4.11, §4.13, §4.14; DEC-019). The card is typed on the payment
 * provider's own page, in the operating system's browser (expo-web-browser: the system sign-in
 * window on iOS, a Custom Tab on Android), never in this app. The provider's page returns to the
 * API's return page, which opens `sportspark://payment-return`; the browser window hands that
 * address straight back here.
 *
 * Coming back says nothing about the payment: a person can also just close the window. Every caller
 * asks the API what became of it (`POST /v1/payments/{id}/check`).
 *
 * The address of a page is a key to one payment, so it is never logged, stored or shown.
 *
 * Not verified on a device: backgrounding while the page is open and the Android return path are
 * §6.2 native acceptance scenarios (native-acceptance-matrix.md).
 */
import type { Schema } from '@sportspark/api-client';
import * as WebBrowser from 'expo-web-browser';

export type PaymentAction = Schema<'PaymentAction'>;

/** Where the API's return page sends the phone (`PAYMENT_RETURN_APP_LINK` in the API). */
export const PAYMENT_RETURN_ADDRESS = 'sportspark://payment-return';

export interface CardEntry {
  /**
   * Shows the page until the person is back in the app: `returned` by the page's own way back,
   * `closed` by closing it. Rejects when the browser could not be opened.
   */
  open(url: string): Promise<'returned' | 'closed'>;
}

/** The provider's page in the system browser. */
export const hostedCardEntry: CardEntry = {
  async open(url) {
    // Ephemeral (iOS): no cookies stay behind on a shared phone, and no "wants to sign in" question.
    const result = await WebBrowser.openAuthSessionAsync(url, PAYMENT_RETURN_ADDRESS, {
      preferEphemeralSession: true,
    });
    return result.type === 'success' ? 'returned' : 'closed';
  },
};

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
