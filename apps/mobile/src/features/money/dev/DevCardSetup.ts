/**
 * Development stand-in for the payment provider's hosted card fields (development builds only;
 * DEC-019: the provider is not selected, so no real card entry exists). A real provider collects
 * the card on its own page and hands the app a one-time set-up token; here the tokens are the fake
 * provider's set-up scenarios (apps/api/src/modules/finance/providers/fake-payment.provider.ts).
 * No card details exist anywhere (§4.14).
 */
export const DEV_CARD_ENTRY_CAPTION = 'Development card entry · no real card';

export const DEV_CARD_SETUP_SCENARIOS = [
  { token: 'seti_fake_visa', label: 'Visa ending 4242' },
  { token: 'seti_fake_mastercard', label: 'Mastercard ending 8810' },
  { token: 'seti_fake_declines', label: 'Visa ending 0341 (every charge is declined)' },
  { token: 'seti_fake_refused', label: 'A card the bank refuses to save' },
  { token: 'seti_fake_timeout', label: 'A card whose set-up gets no answer' },
] as const;
