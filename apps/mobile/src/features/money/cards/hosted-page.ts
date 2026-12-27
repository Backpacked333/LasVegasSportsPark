/**
 * The provider's page on a phone (SPK-PAY-007, §4.13): the operating system's browser
 * (expo-web-browser: the system sign-in window on iOS, a Custom Tab on Android). The provider's page
 * returns to the API's return page, which opens `sportspark://payment-return`; the browser window
 * hands that address straight back here. In a browser: `hosted-page.web.ts`.
 *
 * Not verified on a device: backgrounding while the page is open and the Android return path are
 * §6.2 native acceptance scenarios (native-acceptance-matrix.md).
 */
import * as WebBrowser from 'expo-web-browser';
import type { CardEntry } from './card-entry';

/** Where the API's return page sends the phone (`PAYMENT_RETURN_APP_LINK` in the API). */
export const PAYMENT_RETURN_ADDRESS = 'sportspark://payment-return';

export const hostedCardEntry: CardEntry = {
  async open(url) {
    // Ephemeral (iOS): no cookies stay behind on a shared phone, and no "wants to sign in" question.
    const result = await WebBrowser.openAuthSessionAsync(url, PAYMENT_RETURN_ADDRESS, {
      preferEphemeralSession: true,
    });
    return result.type === 'success' ? 'returned' : 'closed';
  },
};

/** A phone comes back to the screen it left by itself. */
export function takeCardPlace(_card: string): string | null {
  return null;
}
