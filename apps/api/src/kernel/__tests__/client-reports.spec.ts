import { Logger } from '@nestjs/common';
import { CLIENT_REPORT_LIMIT_BYTES, maskFailureText } from '@sportspark/contracts';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { FailureReports } from '../../../../../scripts/watch.mjs';
import { createTestApp, TEST_CONFIG_ENV, type TestApp } from '../../testing/test-app';
import { loadConfig } from '../config';
import { DEFAULT_RATE_LIMITS } from '../http/rate-limit';

const METRICS_TOKEN = 'metrics-token-for-tests-only-0123456789';
const REPORT = {
  app: 'customer',
  source: 'render',
  message: "Cannot read properties of undefined (reading 'startsAt')",
  route: 'people/[id]',
  appVersion: '1.2.0',
  platform: 'ios',
  correlationId: 'corr-0001',
  fatal: false,
} as const;

describe('failure reports from the apps (§5.11, §4.14)', () => {
  let t: TestApp;
  let warn: ReturnType<typeof vi.spyOn>;
  beforeAll(async () => {
    t = await createTestApp({
      env: {
        METRICS_TOKEN,
        RATE_LIMITS: 'client_reports=6/60',
        CLIENT_MIN_VERSIONS: 'mobile-ios=9.0.0',
      },
    });
  });
  afterAll(async () => {
    await t?.close();
  });
  beforeEach(() => {
    // A new window, so one test's reports never use up another's.
    t.clock.advance(60_000);
    warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  });
  afterEach(() => {
    warn.mockRestore();
  });
  const send = (body: unknown) => t.http.post('/v1/client-reports').send(body as object);
  const lines = () =>
    warn.mock.calls
      .map(([line]: unknown[]) => line as { message?: string })
      .filter((line: { message?: string }) => line?.message === 'client report');
  const count = async (series: string) => {
    const { text } = await t.http.get('/v1/metrics').set('X-Metrics-Token', METRICS_TOKEN);
    const line = text.split('\n').find((l: string) => l.startsWith(series)) ?? '';
    return Number(line.slice(series.length));
  };

  it('§5.11: a report needs no sign-in, writes one structured line, and stores nothing', async () => {
    const res = await send(REPORT);
    expect(res.status).toBe(204);
    expect(res.text).toBe('');
    expect(lines()).toEqual([
      {
        message: 'client report',
        app: 'customer',
        appVersion: '1.2.0',
        platform: 'ios',
        source: 'render',
        fatal: false,
        route: 'people/[id]',
        failure: "Cannot read properties of undefined (reading 'startsAt')",
        failedCorrelationId: 'corr-0001',
      },
    ]);
  });

  it('§5.11: each report raises the count of its app and source on GET /v1/metrics', async () => {
    const customer = 'sportspark_client_reports_total{app="customer",source="global"}';
    const staff = 'sportspark_client_reports_total{app="staff",source="unhandled_rejection"}';
    const [customerBefore, staffBefore] = [await count(customer), await count(staff)];
    expect(customerBefore).toBe(0);
    await send({ ...REPORT, source: 'global', fatal: true });
    await send({ ...REPORT, app: 'staff', source: 'unhandled_rejection', platform: 'web' });
    await send({ ...REPORT, app: 'staff', source: 'unhandled_rejection', platform: 'web' });
    expect(await count(customer)).toBe(customerBefore + 1);
    expect(await count(staff)).toBe(staffBefore + 2);
  });

  it('§5.11: a rise of the reports is an alert of the health watch, without what they said', async () => {
    const watch = new FailureReports();
    const look = async (now: number) =>
      watch.problems(
        (await t.http.get('/v1/metrics').set('X-Metrics-Token', METRICS_TOKEN)).text,
        now,
      );
    expect(await look(0)).toEqual([]);
    for (let i = 0; i < 4; i += 1) await send({ ...REPORT, app: 'staff', platform: 'web' });
    expect(await look(60_000)).toEqual([]);
    await send(REPORT);
    const found = await look(120_000);
    expect(found).toMatchObject([
      {
        id: 'app_failures',
        what: 'screens failed in the last 15 minutes: customer app 1, staff site 4',
      },
    ]);
    expect(JSON.stringify(found)).not.toMatch(/startsAt|people|corr-/);
  });

  it('§4.14: a field the contract does not name is refused, so nobody can add who or what it was about', async () => {
    for (const extra of [
      { accountId: '0192f1a0-0000-7000-8000-0000000000aa' },
      { formContents: { name: 'Zoe' } },
    ]) {
      const res = await send({ ...REPORT, ...extra });
      expect(res.status).toBe(400);
      expect(res.body.code).toBe('VALIDATION_FAILED');
    }
    expect(lines()).toEqual([]);
  });

  it('§4.14: a message over 500 characters and a body over the limit are refused', async () => {
    const long = await send({ ...REPORT, message: 'x'.repeat(501) });
    expect(long.status).toBe(400);
    const large = await send({ ...REPORT, message: 'x'.repeat(CLIENT_REPORT_LIMIT_BYTES) });
    expect(large.status).toBe(400);
    expect(large.body.details).toEqual({
      code: 'body_too_large',
      limitBytes: CLIENT_REPORT_LIMIT_BYTES,
    });
    expect(lines()).toEqual([]);
  });

  it('§4.14: past the limit one address is told to wait, and nothing more is written', async () => {
    for (let i = 0; i < 6; i += 1) expect((await send(REPORT)).status).toBe(204);
    const refused = await send(REPORT);
    expect(refused.status).toBe(429);
    expect(refused.body.code).toBe('RATE_LIMITED');
    expect(refused.headers['retry-after']).toBeDefined();
    expect(lines()).toHaveLength(6);
  });

  it('§4.14: what a client forgot to take out is taken out before the line is written', async () => {
    await send({
      ...REPORT,
      message:
        'GET https://api.example.test/v1/people/0192f1a0-0000-7000-8000-0000000000aa?q=Zoe for zoe@example.test, call (702) 555-0148',
      route: 'people/0192f1a0-0000-7000-8000-0000000000aa',
    });
    expect(lines()).toEqual([
      expect.objectContaining({
        failure: 'GET https://api.example.test/v1/people/[id] for [email], call [number]',
        route: 'people/[id]',
      }),
    ]);
  });

  it('SPK-AT-027: a build that is no longer supported may still report', async () => {
    const res = await t.http
      .post('/v1/client-reports')
      .set('X-Sportspark-Client', 'sportspark-mobile/1.2.0 (ios)')
      .send(REPORT);
    expect(res.status).toBe(204);
  });

  it('§4.14: `client_reports` is one of the named limits, with a default and an override', () => {
    expect(DEFAULT_RATE_LIMITS.client_reports).toEqual({ limit: 60, windowSeconds: 600 });
    expect(
      loadConfig({ ...TEST_CONFIG_ENV, RATE_LIMITS: 'client_reports=5/60' }).RATE_LIMITS,
    ).toEqual({ client_reports: { limit: 5, windowSeconds: 60 } });
  });

  it('§4.14: masking keeps what went wrong and drops what could name a person or open a record', () => {
    const masked = (text: string) => maskFailureText(text);
    expect(masked('Element type is invalid: got undefined')).toBe(
      'Element type is invalid: got undefined',
    );
    expect(masked('version 0.86.3 of 2026')).toBe('version 0.86.3 of 2026');
    expect(masked('code 482913 is wrong')).toBe('code [number] is wrong');
    expect(masked('Unexpected token Z, "Zoe Ortiz, born 2018" is not valid JSON')).toBe(
      'Unexpected token Z, "[data]" is not valid JSON',
    );
    // A phrase in single quotes is data; one word is the name of something in the code.
    expect(masked("Could not show 'Zoe O'Hara Ortiz' (reading 'startsAt') of 'x'")).toBe(
      "Could not show '[data]' (reading 'startsAt') of 'x'",
    );
    expect(masked("Can't read the child's name of 'Zoe Ortiz")).toBe(
      "Can't read the child's name of '[data]'",
    );
    expect(masked('claims/AbCdEfGhIjKlMnOpQrStUvWxYz_0123456789/accept')).toBe(
      'claims/[code]/accept',
    );
    expect(masked('two\nlines\t here')).toBe('two lines here');
    expect(masked('y'.repeat(900))).toHaveLength(500);
  });
});
