/**
 * Saved payment methods as the parent reads them (handoff M 2b "Visa ending 4242 · Saved · expires
 * 08/28", M 3b "Mastercard ending 8810 · Expires 02/27"; SPK-PAY-017 **Proposed**, PA-16, DEC-116;
 * capability `saved_payment_methods`). The API holds a provider reference and these display facts
 * only (§4.14): there is no card number to show, here or anywhere.
 *
 * Pure functions: no reads, no clock.
 */
import type { Schema } from '@sportspark/api-client';

export type SavedMethod = Schema<'SavedPaymentMethod'>;

/** The read every surface shares, so adding or removing a card refreshes all of them. */
export const SAVED_METHOD_KEYS: readonly (readonly unknown[])[] = [['api', '/me/payment-methods']];

const BRANDS: Record<string, string> = {
  visa: 'Visa',
  mastercard: 'Mastercard',
  amex: 'American Express',
  discover: 'Discover',
};

/** "Visa", "Mastercard"; an unknown network is "Card" (never the provider's raw word). */
export function brandName(brand: string | null): string {
  return (brand && BRANDS[brand.toLowerCase()]) || 'Card';
}

/** "Visa ending 4242"; "Saved card" while the provider has not stated the display facts. */
export function savedMethodLabel(method: Pick<SavedMethod, 'brand' | 'last4'>): string {
  return method.last4 ? `${brandName(method.brand)} ending ${method.last4}` : 'Saved card';
}

/** "08/28", or null when the provider stated no expiry. */
export function expiry(method: Pick<SavedMethod, 'expMonth' | 'expYear'>): string | null {
  if (method.expMonth === null || method.expYear === null) return null;
  return `${String(method.expMonth).padStart(2, '0')}/${String(method.expYear % 100).padStart(2, '0')}`;
}

/** The line under the chosen card: "Saved · expires 08/28". */
export function savedCaption(method: Pick<SavedMethod, 'expMonth' | 'expYear'>): string {
  const exp = expiry(method);
  return exp ? `Saved · expires ${exp}` : 'Saved';
}

/** The line under another saved card: "Expires 02/27". */
export function expiresCaption(method: Pick<SavedMethod, 'expMonth' | 'expYear'>): string | null {
  const exp = expiry(method);
  return exp ? `Expires ${exp}` : null;
}

/** The cards that can be charged, the default first (the API's order is kept otherwise). */
export function chargeable(methods: readonly SavedMethod[] | undefined): SavedMethod[] {
  const active = (methods ?? []).filter((m) => m.status === 'active');
  return [...active.filter((m) => m.isDefault), ...active.filter((m) => !m.isDefault)];
}

/** What adding a card answered, in the parent's words (never success before the provider says so). */
export function setupOutcomeText(method: Pick<SavedMethod, 'status'>): string | null {
  switch (method.status) {
    case 'active':
      return null;
    case 'failed':
      return "The card wasn't saved. Check the details with your bank, or try another card.";
    case 'removed':
      return 'This card was removed.';
    default:
      return "We're still confirming this card. It will appear here once it is saved.";
  }
}
