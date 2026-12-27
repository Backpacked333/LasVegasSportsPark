/**
 * The provider's page for the app in a browser (SPK-PAY-007 and SPK-UX-001 as PA-23 proposes, §4.11,
 * ADR-010; Metro picks this file on the web only): the same tab goes there and comes back to
 * `/payment-return`, as for signing in. A window on top would be blocked by some browsers and lost by
 * others.
 *
 * A payment says itself where it belongs. A card does not, so the place it was asked for waits in the
 * tab's `sessionStorage`: the card's opaque id and an address inside the app, gone with the tab and at
 * sign-out. Without it the way back leads to the saved cards.
 */
import { browserPage } from '../../../session/browser/environment';
import { returnAddress } from '../../../session/browser/browser-sign-in';
import type { CardEntry } from './card-entry';

export const CARD_PLACE_STORAGE_KEY = 'sportspark.card-page-from';

export const hostedCardEntry: CardEntry = {
  open(url, subject) {
    if ('card' in subject) keepPlace(subject.card);
    browserPage.visit(url);
    // This page is gone now, unless the person steps back and the browser still has it as it was.
    return new Promise((resolve) => {
      const stop = browserPage.onShownAgain(() => {
        stop();
        resolve('closed');
      });
    });
  },
};

function keepPlace(card: string): void {
  const { pathname, search } = new URL(browserPage.href());
  try {
    browserPage
      .storage()
      ?.setItem(CARD_PLACE_STORAGE_KEY, JSON.stringify({ card, at: pathname + search }));
  } catch {
    // Storage that is full or refused: the way back leads to the saved cards.
  }
}

/** Where this card was asked for, once; null when this tab does not know. */
export function takeCardPlace(card: string): string | null {
  try {
    const raw = browserPage.storage()?.getItem(CARD_PLACE_STORAGE_KEY);
    browserPage.storage()?.removeItem(CARD_PLACE_STORAGE_KEY);
    const kept = JSON.parse(raw ?? 'null') as { card?: unknown; at?: unknown } | null;
    return kept?.card === card ? returnAddress(kept.at) : null;
  } catch {
    return null;
  }
}
