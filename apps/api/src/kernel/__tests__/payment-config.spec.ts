import { describe, expect, it } from 'vitest';
import { PRODUCTION_CONFIG_ENV } from '../../testing';
import { loadConfig } from '../config';

/** Made-up keys: the shape of the service's own, and nothing it ever issued. */
const LIVE: NodeJS.ProcessEnv = {
  PAYMENT_PROVIDER: 'stripe',
  PAYMENT_SECRET_KEY: `sk_live_${'0'.repeat(16)}`,
  PAYMENT_WEBHOOK_SECRET: `whsec_${'0'.repeat(24)}`,
  PAYMENT_PUBLISHABLE_KEY: `pk_live_${'0'.repeat(16)}`,
  PUBLIC_LINK_BASE_URL: 'https://api.fields.example.test',
};
const TEST: NodeJS.ProcessEnv = {
  ...LIVE,
  PAYMENT_SECRET_KEY: `sk_test_${'0'.repeat(16)}`,
  PAYMENT_PUBLISHABLE_KEY: `pk_test_${'0'.repeat(16)}`,
};
const DEVELOPMENT: NodeJS.ProcessEnv = {
  NODE_ENV: 'development',
  AUTH_LOCAL_SECRET: 'x'.repeat(40),
};

describe('card adapter settings (§5.2, DEC-019)', () => {
  it('§5.2, DEC-019: no card provider is the default, and it needs none of the settings', () => {
    expect(loadConfig(PRODUCTION_CONFIG_ENV).PAYMENT_PROVIDER).toBe('none');
    expect(loadConfig({ ...DEVELOPMENT, PAYMENT_PROVIDER: 'none' }).PAYMENT_SECRET_KEY).toBe(
      undefined,
    );
  });

  it('§5.2: the adapter is accepted in production with everything it needs', () => {
    expect(loadConfig({ ...PRODUCTION_CONFIG_ENV, ...LIVE })).toMatchObject({
      PAYMENT_PROVIDER: 'stripe',
      PAYMENT_API_URL: 'https://api.stripe.com',
      PAYMENT_PAGE_ORIGIN: 'https://checkout.stripe.com',
      PAYMENT_CALL_TIMEOUT_MS: 20_000,
    });
    // A key with limited permissions is a secret key too.
    expect(
      loadConfig({
        ...PRODUCTION_CONFIG_ENV,
        ...LIVE,
        PAYMENT_SECRET_KEY: `rk_live_${'0'.repeat(16)}`,
      }).PAYMENT_PROVIDER,
    ).toBe('stripe');
  });

  it.each(Object.keys(LIVE).filter((key) => key !== 'PAYMENT_PROVIDER'))(
    '§5.2: refuses to boot without %s, in every environment',
    (key) => {
      for (const base of [
        { ...PRODUCTION_CONFIG_ENV, ...LIVE },
        { ...DEVELOPMENT, ...TEST },
      ]) {
        for (const value of [undefined, '', '  ']) {
          expect(() => loadConfig({ ...base, [key]: value })).toThrow(
            new RegExp(`${key} is required when PAYMENT_PROVIDER=stripe`),
          );
        }
      }
    },
  );

  it('§5.2: production refuses test keys and everything else refuses live keys', () => {
    for (const key of ['PAYMENT_SECRET_KEY', 'PAYMENT_PUBLISHABLE_KEY']) {
      expect(() => loadConfig({ ...PRODUCTION_CONFIG_ENV, ...LIVE, [key]: TEST[key] })).toThrow(
        new RegExp(`${key} is a test key`),
      );
      for (const NODE_ENV of ['development', 'test']) {
        expect(() => loadConfig({ ...DEVELOPMENT, NODE_ENV, ...TEST, [key]: LIVE[key] })).toThrow(
          new RegExp(`${key} is a live key`),
        );
      }
    }
    expect(loadConfig({ ...DEVELOPMENT, ...TEST }).PAYMENT_PROVIDER).toBe('stripe');
  });

  it('§4.14: a value of the wrong kind is refused, and the message never repeats it', () => {
    const wrong = {
      PAYMENT_SECRET_KEY: LIVE['PAYMENT_PUBLISHABLE_KEY'],
      PAYMENT_PUBLISHABLE_KEY: LIVE['PAYMENT_SECRET_KEY'],
      PAYMENT_WEBHOOK_SECRET: 'not-the-signing-secret',
    };
    for (const [key, value] of Object.entries(wrong)) {
      try {
        loadConfig({ ...PRODUCTION_CONFIG_ENV, ...LIVE, [key]: value });
        expect.unreachable(`${key} was accepted`);
      } catch (error) {
        expect(String(error)).toContain(key);
        expect(String(error)).not.toContain(value);
      }
    }
  });

  it('§5.2, SPK-PAY-007: an address written with a slash or a path at its end means the same place', () => {
    // The apps open a card page only on exactly this origin; with a slash left on, none would open.
    expect(
      loadConfig({
        ...PRODUCTION_CONFIG_ENV,
        ...LIVE,
        PAYMENT_PAGE_ORIGIN: 'https://Checkout.stripe.com/c/pay/',
        PAYMENT_API_URL: 'https://api.stripe.com/',
      }),
    ).toMatchObject({
      PAYMENT_PAGE_ORIGIN: 'https://checkout.stripe.com',
      PAYMENT_API_URL: 'https://api.stripe.com',
    });
  });

  it('§4.14: its addresses are https; only a stub on this machine is not, outside production', () => {
    for (const key of ['PAYMENT_API_URL', 'PAYMENT_PAGE_ORIGIN', 'PUBLIC_LINK_BASE_URL']) {
      expect(() =>
        loadConfig({ ...PRODUCTION_CONFIG_ENV, ...LIVE, [key]: 'http://127.0.0.1:9000' }),
      ).toThrow(new RegExp(`${key} must be an https address`));
      expect(() =>
        loadConfig({ ...DEVELOPMENT, ...TEST, [key]: 'http://payments.example.test' }),
      ).toThrow(new RegExp(`${key} must be an https address`));
      expect(
        loadConfig({ ...DEVELOPMENT, ...TEST, [key]: 'http://127.0.0.1:9000' }).PAYMENT_PROVIDER,
      ).toBe('stripe');
    }
  });
});
