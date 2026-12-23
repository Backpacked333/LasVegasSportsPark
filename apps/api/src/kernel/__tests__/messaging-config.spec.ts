import { describe, expect, it } from 'vitest';
import { PRODUCTION_CONFIG_ENV } from '../../testing';
import { loadConfig } from '../config';

const EMAIL: NodeJS.ProcessEnv = {
  MESSAGING_EMAIL_PROVIDER: 'resend',
  MESSAGING_EMAIL_API_KEY: 're_test_key',
  MESSAGING_EMAIL_FROM: 'notices@fields.example.test',
  MESSAGING_EMAIL_REPLY_TO: 'desk@fields.example.test',
  MESSAGING_EMAIL_WEBHOOK_SECRET: `whsec_${Buffer.from('0123456789abcdef0123').toString('base64')}`,
  PUBLIC_LINK_BASE_URL: 'https://api.fields.example.test',
  PUBLIC_LINK_SECRET: 'l'.repeat(40),
};
const PUSH: NodeJS.ProcessEnv = {
  MESSAGING_PUSH_PROVIDER: 'expo',
  MESSAGING_PUSH_ACCESS_TOKEN: 'push-access-token',
};

describe('messaging adapter settings (§5.2, DEC-020)', () => {
  it('§5.2: a real email or push adapter is accepted in production with everything it needs', () => {
    const config = loadConfig({ ...PRODUCTION_CONFIG_ENV, ...EMAIL, ...PUSH });
    expect(config).toMatchObject({
      MESSAGING_EMAIL_PROVIDER: 'resend',
      MESSAGING_PUSH_PROVIDER: 'expo',
      MESSAGING_SMS_PROVIDER: 'none',
      MESSAGING_EMAIL_API_URL: 'https://api.resend.com',
      MESSAGING_PUSH_API_URL: 'https://exp.host/--/api/v2',
      MESSAGING_SEND_TIMEOUT_MS: 15_000,
    });
  });

  it.each(Object.keys(EMAIL).filter((key) => key !== 'MESSAGING_EMAIL_PROVIDER'))(
    '§5.2: the email adapter refuses to boot without %s, in every environment',
    (key) => {
      for (const base of [
        PRODUCTION_CONFIG_ENV,
        { NODE_ENV: 'development', AUTH_LOCAL_SECRET: 'x'.repeat(40) },
      ]) {
        for (const value of [undefined, '', '  ']) {
          expect(() => loadConfig({ ...base, ...EMAIL, [key]: value })).toThrow(
            new RegExp(`${key} is required when MESSAGING_EMAIL_PROVIDER=resend`),
          );
        }
      }
    },
  );

  it('§5.2: the push adapter refuses to boot without its access token', () => {
    expect(() =>
      loadConfig({ ...PRODUCTION_CONFIG_ENV, ...PUSH, MESSAGING_PUSH_ACCESS_TOKEN: '' }),
    ).toThrow(/MESSAGING_PUSH_ACCESS_TOKEN is required when MESSAGING_PUSH_PROVIDER=expo/);
  });

  it('§4.14: links and provider calls use https in production, and the webhook secret is the whole one', () => {
    for (const key of [
      'PUBLIC_LINK_BASE_URL',
      'MESSAGING_EMAIL_API_URL',
      'MESSAGING_PUSH_API_URL',
    ]) {
      expect(() =>
        loadConfig({ ...PRODUCTION_CONFIG_ENV, ...EMAIL, [key]: 'http://fields.example.test' }),
      ).toThrow(new RegExp(`${key} must be an https address in production`));
    }
    expect(() =>
      loadConfig({
        ...PRODUCTION_CONFIG_ENV,
        ...EMAIL,
        MESSAGING_EMAIL_WEBHOOK_SECRET: 'not-the-signing-secret',
      }),
    ).toThrow(/starting with whsec_/);
  });

  it('§5.2: text messages have no real adapter, and an unknown name is refused', () => {
    expect(() => loadConfig({ ...PRODUCTION_CONFIG_ENV, MESSAGING_SMS_PROVIDER: 'expo' })).toThrow(
      /MESSAGING_SMS_PROVIDER/,
    );
    expect(() =>
      loadConfig({ ...PRODUCTION_CONFIG_ENV, MESSAGING_EMAIL_PROVIDER: 'other' }),
    ).toThrow(/MESSAGING_EMAIL_PROVIDER/);
  });

  it('empty variables, as env files carry them, mean unset', () => {
    const config = loadConfig({
      ...PRODUCTION_CONFIG_ENV,
      ...Object.fromEntries(
        Object.keys(EMAIL)
          .filter((key) => key !== 'MESSAGING_EMAIL_PROVIDER')
          .map((key) => [key, '']),
      ),
    });
    expect(config.MESSAGING_EMAIL_FROM).toBeUndefined();
    expect(config.PUBLIC_LINK_BASE_URL).toBeUndefined();
  });
});
