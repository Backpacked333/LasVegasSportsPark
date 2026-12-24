import { createHmac } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DOMAIN_MODULES } from '../modules';
import { CHANNEL_PROVIDERS, type ChannelProviderPort } from '../modules/communications/ports';
import { ACCESS_DEVICE_PORT, type AccessDevicePort } from '../modules/entry/entry.ports';
import {
  ACCOUNTING_EXPORT_PORT,
  PAYMENT_PROVIDER_PORT,
  type AccountingExportPort,
  type PaymentProviderPort,
} from '../modules/finance/finance.ports';
import { paymentLookup, paymentRequest } from '../modules/finance/testing/provider-requests';
import {
  INTEGRATION_REGISTRY,
  loadConfig,
  PROVIDER_SELECTORS,
  type IntegrationRegistryPort,
} from '../kernel';
import { createTestApp, PRODUCTION_CONFIG_ENV, type TestApp } from '../testing';

/**
 * §5.2, §4.14 (DEC-018 to DEC-023): the assembled application boots with a production-shaped
 * configuration: managed identity with its decision recorded, a database URL, and every provider
 * gate explicitly set to `none` while its decision is pending. No fake adapter runs, and every
 * port that has no provider refuses its work with a recorded failure instead of a crash.
 */
describe('production boot without fake providers (§5.2, §4.14)', () => {
  let t: TestApp;

  beforeAll(async () => {
    t = await createTestApp({
      imports: DOMAIN_MODULES,
      principalResolver: 'module',
      env: PRODUCTION_CONFIG_ENV,
    });
  });
  afterAll(async () => {
    await t?.close();
  });

  it('§5.2: the assembled application boots in production with every gate set to none', async () => {
    expect(t.config.NODE_ENV).toBe('production');
    const res = await t.http.get('/v1/health');
    expect(res.status).toBe(200);
  });

  it('§5.2: no fake adapter is registered; only the managed identity adapter, under its decision', () => {
    const adapters = t.app.get<IntegrationRegistryPort>(INTEGRATION_REGISTRY).list();
    expect(adapters).toEqual([
      {
        id: 'kernel.identity_provider',
        gate: 'identity',
        port: 'IDENTITY_PROVIDER',
        adapter: { name: 'oidc-jwks', kind: 'provider' },
        productionAllowed: true,
        scenarios: [],
        reconciliationOwner: null,
      },
    ]);
  });

  it('§5.2, DEC-019: with no processor selected a payment fails with a readable reason and moves nothing', async () => {
    const payments = t.app.get<PaymentProviderPort>(PAYMENT_PROVIDER_PORT);
    expect(payments.name).toBe('none');
    const result = await payments.createPayment(
      paymentRequest('attempt-1', { amountMinor: 5000, paymentMethodRef: 'pm_anything' }),
    );
    expect(result).toMatchObject({
      status: 'failed',
      failureReason: 'no_payment_provider_selected',
      feeMinor: null,
    });
    expect(await payments.retrievePayment(paymentLookup('attempt-1'))).toBeNull();
    expect(
      payments.readWebhook({ headers: {}, rawBody: Buffer.from('{}'), now: t.clock.now() }).outcome,
    ).toBe('invalid_signature');
    // The apps are told that no card is taken, and no webhook address answers.
    const configuration = await t.http.get('/v1/payment-configuration');
    expect(configuration.status).toBe(200);
    expect(configuration.body).toEqual({
      cards: { accepted: false, entry: null, publishableKey: null, pageOrigin: null },
    });
    for (const name of ['none', 'fake-payments', 'stripe']) {
      expect((await t.http.post(`/v1/webhooks/payments/${name}`).send({})).status).toBe(404);
    }
  });

  it('§5.2, DEC-020, DEC-022, DEC-023: messaging has no channel adapters; accounting and hardware refuse with a reason', async () => {
    expect(t.app.get<ChannelProviderPort[]>(CHANNEL_PROVIDERS)).toEqual([]);
    const accounting = t.app.get<AccountingExportPort>(ACCOUNTING_EXPORT_PORT);
    await expect(accounting.submitBatch({} as never)).resolves.toEqual({
      outcome: 'rejected',
      error: 'no_accounting_connection_selected',
    });
    const devices = t.app.get<AccessDevicePort>(ACCESS_DEVICE_PORT);
    await expect(devices.sendCommand({} as never)).resolves.toEqual({
      outcome: 'failed',
      error: 'no_access_hardware_selected',
    });
  });
});

describe('production configuration refuses fakes and unset gates (§5.2)', () => {
  it('§5.2: every provider selector must be set explicitly in production, naming its decision', () => {
    const { PAYMENT_PROVIDER: _p, ...withoutPayments } = PRODUCTION_CONFIG_ENV;
    expect(() => loadConfig(withoutPayments)).toThrow(
      /PAYMENT_PROVIDER must be set explicitly.*DEC-019/,
    );
    for (const [key, selector] of Object.entries(PROVIDER_SELECTORS)) {
      expect(() => loadConfig({ ...PRODUCTION_CONFIG_ENV, [key]: 'fake' })).toThrow(
        new RegExp(`${key}=fake .*cannot run in production.*${selector.decisionRef}`),
      );
    }
    expect(loadConfig(PRODUCTION_CONFIG_ENV).PAYMENT_PROVIDER).toBe('none');
  });

  it('§5.2: outside production an unset selector runs the deterministic fake', () => {
    const development = loadConfig({
      NODE_ENV: 'development',
      AUTH_LOCAL_SECRET: 'x'.repeat(40),
    });
    for (const key of Object.keys(PROVIDER_SELECTORS)) {
      expect(development[key as keyof typeof development]).toBeUndefined();
    }
  });
});

describe('production boot with the real card adapter (§5.2, DEC-019)', () => {
  const PAYMENT_ENV: NodeJS.ProcessEnv = {
    ...PRODUCTION_CONFIG_ENV,
    PROVIDER_DECISIONS: 'identity=DEC-018,payments=DEC-019',
    PAYMENT_PROVIDER: 'stripe',
    // Made up, in the shape of real ones; the address below answers nobody.
    PAYMENT_SECRET_KEY: `sk_live_${'0'.repeat(16)}`,
    PAYMENT_WEBHOOK_SECRET: `whsec_${'0'.repeat(24)}`,
    PAYMENT_PUBLISHABLE_KEY: `pk_live_${'0'.repeat(16)}`,
    PAYMENT_API_URL: 'https://payments.invalid',
    PUBLIC_LINK_BASE_URL: 'https://api.fields.example.test',
    PUBLIC_LINK_SECRET: 'l'.repeat(40),
  };
  const boot = (env: NodeJS.ProcessEnv) =>
    createTestApp({ imports: DOMAIN_MODULES, principalResolver: 'module', env });

  it('§5.2, DEC-019: refuses to boot until the payments decision is recorded', async () => {
    await expect(boot({ ...PAYMENT_ENV, PROVIDER_DECISIONS: 'identity=DEC-018' })).rejects.toThrow(
      /gate payments.*DEC-019/,
    );
  }, 90_000);

  it.each([
    'PAYMENT_SECRET_KEY',
    'PAYMENT_WEBHOOK_SECRET',
    'PAYMENT_PUBLISHABLE_KEY',
    'PUBLIC_LINK_BASE_URL',
  ])(
    '§5.2, DEC-019: refuses to boot without %s',
    async (key) => {
      await expect(boot({ ...PAYMENT_ENV, [key]: undefined })).rejects.toThrow(
        new RegExp(`${key} is required when PAYMENT_PROVIDER=stripe`),
      );
    },
    90_000,
  );

  it('§4.11, §5.2: with everything, the adapter runs, the apps are told to use its page, and only its own webhook address answers', async () => {
    const t = await boot(PAYMENT_ENV);
    try {
      expect(
        t.app
          .get<IntegrationRegistryPort>(INTEGRATION_REGISTRY)
          .list()
          .filter((i) => i.gate === 'payments')
          .map((i) => [i.id, i.adapter]),
      ).toEqual([['finance.payment_provider', { name: 'stripe', kind: 'provider' }]]);
      const configuration = await t.http.get('/v1/payment-configuration');
      expect(configuration.body).toEqual({
        cards: {
          accepted: true,
          entry: 'hosted_page',
          publishableKey: PAYMENT_ENV['PAYMENT_PUBLISHABLE_KEY'],
          pageOrigin: 'https://checkout.stripe.com',
        },
      });
      expect(JSON.stringify(configuration.body)).not.toContain('sk_live');
      const rawBody = JSON.stringify({
        id: 'evt_boot_1',
        type: 'customer.created',
        livemode: true,
        data: { object: { id: 'cus_1' } },
      });
      const timestamp = Math.floor(t.clock.now().getTime() / 1000);
      const signature = createHmac('sha256', String(PAYMENT_ENV['PAYMENT_WEBHOOK_SECRET']))
        .update(`${timestamp}.${rawBody}`)
        .digest('hex');
      const call = (name: string, header: string) =>
        t.http
          .post(`/v1/webhooks/payments/${name}`)
          .set('content-type', 'application/json')
          .set('stripe-signature', header)
          .send(rawBody);
      const accepted = await call('stripe', `t=${timestamp},v1=${signature}`);
      expect(accepted.status).toBe(202);
      expect(accepted.body).toEqual({ inboxEventId: null, duplicate: false });
      expect((await call('stripe', `t=${timestamp},v1=${'0'.repeat(64)}`)).status).toBe(401);
      expect((await call('fake-payments', `t=${timestamp},v1=${signature}`)).status).toBe(404);
    } finally {
      await t.close();
    }
  }, 90_000);
});

describe('production boot with the real messaging adapters (§5.2, DEC-020)', () => {
  const SIGNING_KEY = Buffer.from('0123456789abcdef0123456789');
  const MESSAGING_ENV: NodeJS.ProcessEnv = {
    ...PRODUCTION_CONFIG_ENV,
    PROVIDER_DECISIONS: 'identity=DEC-018,messaging=DEC-020',
    MESSAGING_EMAIL_PROVIDER: 'resend',
    MESSAGING_EMAIL_API_KEY: 're_test_key',
    MESSAGING_EMAIL_FROM: 'notices@fields.example.test',
    MESSAGING_EMAIL_REPLY_TO: 'desk@fields.example.test',
    MESSAGING_EMAIL_WEBHOOK_SECRET: `whsec_${SIGNING_KEY.toString('base64')}`,
    // Nothing listens there: this test never sends, and could not reach the real services.
    MESSAGING_EMAIL_API_URL: 'https://email.invalid',
    MESSAGING_PUSH_PROVIDER: 'expo',
    MESSAGING_PUSH_ACCESS_TOKEN: 'push-access-token',
    MESSAGING_PUSH_API_URL: 'https://push.invalid',
    PUBLIC_LINK_BASE_URL: 'https://api.fields.example.test',
    PUBLIC_LINK_SECRET: 'l'.repeat(40),
  };
  const boot = (env: NodeJS.ProcessEnv) =>
    createTestApp({ imports: DOMAIN_MODULES, principalResolver: 'module', env });

  it('§5.2, DEC-020: refuses to boot until the messaging decision is recorded', async () => {
    await expect(
      boot({ ...MESSAGING_ENV, PROVIDER_DECISIONS: 'identity=DEC-018' }),
    ).rejects.toThrow(/gate messaging.*DEC-020/);
  }, 90_000);

  it('§4.11, §5.2: with it, both adapters run, and the webhook answers for the one that has signed events', async () => {
    const t = await boot(MESSAGING_ENV);
    try {
      expect(
        t.app
          .get<ChannelProviderPort[]>(CHANNEL_PROVIDERS)
          .map((p) => [p.channel, p.name])
          .sort(),
      ).toEqual([
        ['email', 'resend'],
        ['push', 'expo'],
      ]);
      expect(
        t.app
          .get<IntegrationRegistryPort>(INTEGRATION_REGISTRY)
          .list()
          .filter((i) => i.gate === 'messaging')
          .map((i) => [i.id, i.adapter, i.reconciliationOwner]),
      ).toEqual([
        ['communications.email_provider', { name: 'resend', kind: 'provider' }, 'front_desk'],
        ['communications.push_provider', { name: 'expo', kind: 'provider' }, 'front_desk'],
      ]);
      const rawBody = JSON.stringify({ type: 'email.opened', data: { email_id: 'x' } });
      const timestamp = String(Math.floor(t.clock.now().getTime() / 1000));
      const signedWith = (key: Buffer | string) =>
        createHmac('sha256', key).update(`msg_1.${timestamp}.${rawBody}`).digest('base64');
      const signature = signedWith(SIGNING_KEY);
      const call = (name: string, signed: string) =>
        t.http
          .post(`/v1/webhooks/messaging/${name}`)
          .set('content-type', 'application/json')
          .set('svix-id', 'msg_1')
          .set('svix-timestamp', timestamp)
          .set('svix-signature', `v1,${signed}`)
          .send(rawBody);
      expect((await call('resend', signature)).status).toBe(202);
      expect((await call('resend', signedWith('another key'))).status).toBe(401);
      expect((await call('fake-messaging', signature)).status).toBe(404);
      expect((await call('expo', signature)).status).toBe(404);
    } finally {
      await t.close();
    }
  }, 90_000);
});
