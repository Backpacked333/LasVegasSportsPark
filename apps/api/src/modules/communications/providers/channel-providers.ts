import {
  providerSelection,
  type AppConfig,
  type IntegrationRegistration,
  type ProviderSelector,
} from '../../../kernel';
import type { ChannelProviderPort, ExternalChannel } from '../ports';
import { EXPO_PUSH_PROVIDER, ExpoPushProvider } from './expo-push.provider';
import { FAKE_MESSAGING_PROVIDER } from './fake-messaging.provider';
import { RESEND_EMAIL_PROVIDER, ResendEmailProvider } from './resend-email.provider';

/** The selector that chooses each external channel's adapter (§5.2, DEC-020). */
export const CHANNEL_SELECTORS: Record<ExternalChannel, ProviderSelector> = {
  push: 'MESSAGING_PUSH_PROVIDER',
  email: 'MESSAGING_EMAIL_PROVIDER',
  sms: 'MESSAGING_SMS_PROVIDER',
};

/**
 * Every provider whose delivery webhooks this build can apply, selected here or not: a receipt
 * recorded before the adapter was switched off is still applied by the worker (§4.12).
 */
export const WEBHOOK_PROVIDERS = [FAKE_MESSAGING_PROVIDER, RESEND_EMAIL_PROVIDER] as const;

/** The real adapters by name. `loadConfig` refuses one without every setting read here. */
const REAL_ADAPTERS: Record<string, (config: AppConfig) => ChannelProviderPort> = {
  [RESEND_EMAIL_PROVIDER]: (config) =>
    new ResendEmailProvider({
      apiKey: present(config.MESSAGING_EMAIL_API_KEY, 'MESSAGING_EMAIL_API_KEY'),
      from: present(config.MESSAGING_EMAIL_FROM, 'MESSAGING_EMAIL_FROM'),
      webhookSecret: present(
        config.MESSAGING_EMAIL_WEBHOOK_SECRET,
        'MESSAGING_EMAIL_WEBHOOK_SECRET',
      ),
      apiUrl: config.MESSAGING_EMAIL_API_URL,
    }),
  [EXPO_PUSH_PROVIDER]: (config) =>
    new ExpoPushProvider({
      accessToken: present(config.MESSAGING_PUSH_ACCESS_TOKEN, 'MESSAGING_PUSH_ACCESS_TOKEN'),
      apiUrl: config.MESSAGING_PUSH_API_URL,
    }),
};

/**
 * The adapters this process sends with: per channel the one its selector names. `fake` runs only
 * outside production (the configuration refuses it there); with `none` the channel has no
 * adapter, so no notice is approved for it and nothing is sent on it.
 */
export function selectChannelProviders(
  config: AppConfig,
  fakes: readonly ChannelProviderPort[],
): ChannelProviderPort[] {
  return (Object.keys(CHANNEL_SELECTORS) as ExternalChannel[]).flatMap((channel) => {
    const choice = providerSelection(config, CHANNEL_SELECTORS[channel]);
    if (choice === 'none') return [];
    if (choice === 'fake') return fakes.filter((fake) => fake.channel === channel);
    const build = REAL_ADAPTERS[choice];
    if (!build) throw new Error(`${CHANNEL_SELECTORS[channel]}=${choice} has no adapter`);
    return [build(config)];
  });
}

/**
 * The integration register's entry for each selected adapter (§5.1, §5.2, K-09). A real one
 * registers as kind `provider`, which the register refuses, and so the process with it, unless
 * PROVIDER_DECISIONS names the messaging decision (DEC-020). Failed and unknown deliveries of
 * essential notices reach the front desk's queue, which reconciles unknown ones.
 */
export function channelIntegrations(config: AppConfig): IntegrationRegistration[] {
  return (Object.keys(CHANNEL_SELECTORS) as ExternalChannel[]).flatMap((channel) => {
    const choice = providerSelection(config, CHANNEL_SELECTORS[channel]);
    if (choice === 'none') return [];
    const fake = choice === 'fake';
    return [
      {
        id: `communications.${channel}_provider`,
        gate: 'messaging' as const,
        port: 'CHANNEL_PROVIDERS',
        adapter: {
          name: fake ? FAKE_MESSAGING_PROVIDER : choice,
          kind: fake ? ('fake' as const) : ('provider' as const),
        },
        productionAllowed: !fake,
        scenarios: fake ? ['success', 'failure', 'timeout_unknown', 'duplicate'] : [],
        reconciliationOwner: 'front_desk' as const,
      },
    ];
  });
}

function present(value: string | undefined, name: string): string {
  if (value === undefined) throw new Error(`${name} is required by the selected adapter`);
  return value;
}
