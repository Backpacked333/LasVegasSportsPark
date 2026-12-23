/**
 * Failure reports of the staff site (§5.11, SPK-UX-006, §4.14): told to the park's own API, without
 * a token, a record id or what somebody typed, and never the cause of another report.
 */
import { ApiError, CLIENT_REPORTS_PER_RUN, type ClientReport } from '@sportspark/api-client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { apiCrashReporter, describeFailure, type CrashReport } from '../crash-report';

const failure = (overrides: Partial<CrashReport> = {}): CrashReport => ({
  source: 'window_error',
  message: 'boom',
  correlationId: null,
  path: '/people/0192f1a0-0000-7000-8000-0000000000aa',
  at: new Date('2026-11-09T12:00:00Z'),
  ...overrides,
});

function api(status: number | 'offline') {
  const sent: { url: string; init: RequestInit; body: ClientReport }[] = [];
  const reporter = apiCrashReporter({
    apiBaseUrl: '/v1',
    appVersion: '1.2.0',
    fetch: async (url, init) => {
      sent.push({ url, init, body: JSON.parse(init.body as string) as ClientReport });
      if (status === 'offline') throw new TypeError('Failed to fetch');
      return new Response(null, { status });
    },
  });
  return { reporter, sent };
}

beforeEach(() => {
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
});
afterEach(() => {
  vi.restoreAllMocks();
});

describe('§5.11 failure reports of the staff site', () => {
  it('§4.14: sends the failure and the page without its record, also while the page is being left', () => {
    const { reporter, sent } = api(204);
    reporter.capture(
      failure({ message: 'No row for "Zoe Ortiz", zoe@example.test', correlationId: 'corr-0001' }),
    );
    expect(sent).toHaveLength(1);
    expect(sent[0]?.url).toBe('/v1/client-reports');
    expect(sent[0]?.init).toMatchObject({
      method: 'POST',
      keepalive: true,
      credentials: 'omit',
      headers: { 'Content-Type': 'application/json' },
    });
    expect(sent[0]?.body).toEqual({
      app: 'staff',
      source: 'window_error',
      message: 'No row for "[data]", [email]',
      route: '/people/[id]',
      appVersion: '1.2.0',
      platform: 'web',
      correlationId: 'corr-0001',
      fatal: false,
    });
  });

  it('§5.11: a report that fails is not reported, and a repeating failure is one report', async () => {
    for (const answer of ['offline', 429, 500] as const) {
      const { reporter, sent } = api(answer);
      for (let i = 0; i < 5; i += 1) reporter.capture(failure());
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(sent).toHaveLength(1);
    }
  });

  it('a page sends a bounded number of reports, and none for a note that nothing failed', () => {
    const { reporter, sent } = api(204);
    reporter.capture(
      failure({ message: 'ResizeObserver loop completed with undelivered notifications.' }),
    );
    expect(sent).toHaveLength(0);
    for (let i = 0; i < 40; i += 1) reporter.capture(failure({ message: `failure ${i}` }));
    expect(sent).toHaveLength(CLIENT_REPORTS_PER_RUN);
  });

  it('§4.14: an API answer is described by its code and reference, never by its words', () => {
    expect(
      describeFailure(
        new ApiError({
          kind: 'api',
          status: 409,
          code: 'STALE_REVISION',
          message: 'Zoe Ortiz was changed by someone else.',
          nextAction: 'reload_and_retry',
          correlationId: 'corr-0002',
        }),
      ),
    ).toEqual({ message: 'STALE_REVISION', correlationId: 'corr-0002' });
  });
});
