/**
 * Development-only payment method for SCR-C-34 (pay a balance). The payment provider and its
 * hosted card entry are not selected (DEC-019, Technical lead/account owners; §5.2), so release
 * builds cannot collect a payment method and show that pending decision instead. Development
 * builds pick one of the API's fake provider tokens, which select a scenario; no card details
 * exist anywhere (§4.14). `__DEV__` is false in release bundles and Metro drops this module from
 * them (scripts/check-release-bundle.mjs looks for its markers).
 */
import type { ComponentType } from 'react';
import type * as SetupModule from './DevCardSetup';
import type * as PickerModule from './DevPaymentMethodPicker';

export interface PaymentMethodPickerProps {
  /** The selected provider payment-method token, or null. */
  value: string | null;
  onChange: (token: string) => void;
}

export const DevPaymentMethodPicker: ComponentType<PaymentMethodPickerProps> | null = __DEV__
  ? // eslint-disable-next-line @typescript-eslint/no-require-imports -- must stay a conditional require so release bundles drop the module
    (require('./DevPaymentMethodPicker') as typeof PickerModule).DevPaymentMethodPickerView
  : null;

/**
 * The same fake provider scenarios as a list of payment methods, for the Pay sheet (handoff 2b's
 * "card row"); null in release builds, which show the DEC-019 pay-at-desk notice instead.
 */
export const DEV_PAYMENT_METHODS: readonly { token: string; label: string }[] | null = __DEV__
  ? // eslint-disable-next-line @typescript-eslint/no-require-imports -- must stay a conditional require so release bundles drop the module
    (require('./DevPaymentMethodPicker') as typeof PickerModule).DEV_PAYMENT_SCENARIOS
  : null;

/**
 * The captions under a development method on the Pay sheet; null in release builds, which never
 * list methods (the words stay out of the release bundle, scripts/check-release-bundle.mjs).
 */
export const DEV_PAYMENT_CAPTIONS: { method: string; selected: string } | null = __DEV__
  ? // eslint-disable-next-line @typescript-eslint/no-require-imports -- must stay a conditional require so release bundles drop the module
    (require('./DevPaymentMethodPicker') as typeof PickerModule).DEV_PAYMENT_CAPTIONS
  : null;

/**
 * The stand-in for the provider's hosted card fields (SPK-PAY-017 **Proposed**, PA-16): the fake
 * provider's set-up scenarios, each a one-time set-up token. Null in release builds, which cannot
 * add a card until the provider is selected (DEC-019).
 */
export const DEV_CARD_SETUPS: {
  caption: string;
  scenarios: readonly { token: string; label: string }[];
} | null = __DEV__
  ? {
      // eslint-disable-next-line @typescript-eslint/no-require-imports -- must stay a conditional require so release bundles drop the module
      caption: (require('./DevCardSetup') as typeof SetupModule).DEV_CARD_ENTRY_CAPTION,
      // eslint-disable-next-line @typescript-eslint/no-require-imports -- must stay a conditional require so release bundles drop the module
      scenarios: (require('./DevCardSetup') as typeof SetupModule).DEV_CARD_SETUP_SCENARIOS,
    }
  : null;
