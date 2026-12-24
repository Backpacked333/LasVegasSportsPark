import { providerSelection, type AppConfig, type IntegrationRegistration } from '../../../kernel';
import type { PaymentProviderPort } from '../finance.ports';
import { FAKE_PAYMENTS_PROVIDER, type FakePaymentProvider } from './fake-payment.provider';
import { STRIPE_PAYMENTS_PROVIDER, StripePaymentProvider } from './stripe-payment.provider';
import { unselectedPaymentProvider } from './unselected.providers';

/**
 * Every payment adapter of this build by name. Provider events are applied for all of them, so an
 * event recorded before the selection changed is still consumed after it.
 */
export const PAYMENT_ADAPTERS = [FAKE_PAYMENTS_PROVIDER, STRIPE_PAYMENTS_PROVIDER] as const;

/**
 * The adapter `PAYMENT_PROVIDER` selects (§5.2; DEC-019 pending). `none`, the default in
 * production, takes no card. The real one runs only when it is chosen, its decision is named in
 * PROVIDER_DECISIONS and every setting it needs is present: the configuration refuses to load
 * otherwise (`checkPaymentSettings`), and the fake is refused in production there too.
 */
export function paymentProvider(config: AppConfig, fake: FakePaymentProvider): PaymentProviderPort {
  switch (providerSelection(config, 'PAYMENT_PROVIDER')) {
    case 'fake':
      return fake;
    case 'stripe':
      return new StripePaymentProvider({
        secretKey: present(config.PAYMENT_SECRET_KEY, 'PAYMENT_SECRET_KEY'),
        webhookSecret: present(config.PAYMENT_WEBHOOK_SECRET, 'PAYMENT_WEBHOOK_SECRET'),
        publishableKey: present(config.PAYMENT_PUBLISHABLE_KEY, 'PAYMENT_PUBLISHABLE_KEY'),
        apiUrl: config.PAYMENT_API_URL,
        pageOrigin: config.PAYMENT_PAGE_ORIGIN,
        timeoutMs: config.PAYMENT_CALL_TIMEOUT_MS,
      });
    default:
      return unselectedPaymentProvider;
  }
}

/** The selected adapter's entry in the integration register; null with `none` (none runs). */
export function paymentIntegration(config: AppConfig): IntegrationRegistration | null {
  const choice = providerSelection(config, 'PAYMENT_PROVIDER');
  if (choice === 'none') return null;
  const fake = choice === 'fake';
  return {
    id: 'finance.payment_provider',
    gate: 'payments',
    port: 'PAYMENT_PROVIDER_PORT',
    adapter: fake
      ? { name: FAKE_PAYMENTS_PROVIDER, kind: 'fake' }
      : { name: STRIPE_PAYMENTS_PROVIDER, kind: 'provider' },
    productionAllowed: !fake,
    scenarios: fake ? ['success', 'failure', 'timeout_unknown', 'duplicate'] : [],
    reconciliationOwner: 'finance_operator',
  };
}

function present(value: string | undefined, name: string): string {
  if (value === undefined) throw new Error(`${name} is required by the selected adapter`);
  return value;
}
