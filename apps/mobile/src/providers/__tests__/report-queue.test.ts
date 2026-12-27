/**
 * Failure reports of the customer app (§5.11, SPK-UX-006, §4.14): kept on the phone until the API
 * has them, sent without anything about the person, and never the cause of another report.
 */
import { CLIENT_REPORTS_PER_RUN, type ClientReport } from '@sportspark/api-client';
import * as SecureStore from 'expo-secure-store';
import type { CrashReport } from '../crash-report';
import { apiCrashReporter, MemoryReportQueueStore, SecureReportQueueStore } from '../report-queue';

const CONFIG = {
  apiBaseUrl: 'https://api.example.test/v1',
  appVersion: '1.2.0',
  platform: 'ios',
} as const;
const failure = (overrides: Partial<CrashReport> = {}): CrashReport => ({
  source: 'render',
  message: 'boom',
  correlationId: null,
  fatal: false,
  at: new Date('2026-11-09T12:00:00Z'),
  ...overrides,
});
const waitingReport = (message: string): ClientReport => ({
  app: 'customer',
  source: 'global',
  message,
  route: null,
  appVersion: '1.1.0',
  platform: 'ios',
  correlationId: null,
  fatal: true,
});

/** A pretend API that answers each report with the next status, the last one repeating. */
function api(...statuses: (number | 'offline')[]) {
  const sent: { url: string; init: RequestInit; body: ClientReport }[] = [];
  const fetch = async (url: string, init: RequestInit): Promise<Response> => {
    const status = statuses.length > 1 ? statuses.shift() : statuses[0];
    if (status === 'offline') throw new TypeError('Network request failed');
    sent.push({ url, init, body: JSON.parse(init.body as string) as ClientReport });
    return { status } as Response;
  };
  return { fetch, sent };
}

const settle = () => new Promise<void>((resolve) => setImmediate(resolve));

let consoleError: jest.SpyInstance;
beforeEach(() => {
  consoleError = jest.spyOn(console, 'error').mockImplementation(() => undefined);
});
afterEach(() => consoleError.mockRestore());

describe('§5.11 failure reports of the customer app', () => {
  it('§4.14: sends what failed and where, with no token and nothing about the person', async () => {
    const { fetch, sent } = api(204);
    const store = new MemoryReportQueueStore();
    const reporter = apiCrashReporter({ config: CONFIG, store, fetch, route: () => 'people/[id]' });
    reporter.capture(
      failure({
        message:
          'No screen for 0192f1a0-0000-7000-8000-0000000000aa, asked by zoe@example.test, (702) 555-0148',
        correlationId: 'corr-mobile-1234',
      }),
    );
    await settle();
    expect(sent).toHaveLength(1);
    expect(sent[0]?.url).toBe('https://api.example.test/v1/client-reports');
    expect(sent[0]?.init.headers).toEqual({ 'Content-Type': 'application/json' });
    expect(sent[0]?.body).toEqual({
      app: 'customer',
      source: 'render',
      message: 'No screen for [id], asked by [email], [number]',
      route: 'people/[id]',
      appVersion: '1.2.0',
      platform: 'ios',
      correlationId: 'corr-mobile-1234',
      fatal: false,
    });
    expect(store.reports).toEqual([]);
  });

  it('SPK-UX-006: a report that cannot be sent waits on the phone and is sent when the app starts again', async () => {
    const store = new MemoryReportQueueStore();
    const offline = api('offline');
    const first = apiCrashReporter({
      config: CONFIG,
      store,
      fetch: offline.fetch,
      route: () => null,
    });
    first.capture(failure({ message: 'first', fatal: true }));
    first.capture(failure({ message: 'second' }));
    // Written before anything is sent: the app may close at once.
    expect(store.reports.map((r) => r.message)).toEqual(['first', 'second']);
    await settle();
    expect(store.reports).toHaveLength(2);

    const online = api(204);
    const next = apiCrashReporter({
      config: CONFIG,
      store,
      fetch: online.fetch,
      route: () => null,
    });
    await next.sendWaiting();
    expect(online.sent.map((r) => [r.body.message, r.body.fatal])).toEqual([
      ['first', true],
      ['second', false],
    ]);
    expect(store.reports).toEqual([]);
  });

  it('§4.14: told to wait (429) or answered with a failure, it keeps the rest and does not try again', async () => {
    for (const status of [429, 503]) {
      const store = new MemoryReportQueueStore([waitingReport('a'), waitingReport('b')]);
      const { fetch, sent } = api(204, status);
      await apiCrashReporter({ config: CONFIG, store, fetch, route: () => null }).sendWaiting();
      expect(sent.map((r) => r.body.message)).toEqual(['a', 'b']);
      expect(store.reports.map((r) => r.message)).toEqual(['b']);
    }
  });

  it('a report the API will never accept is dropped, so it cannot hold up the others', async () => {
    const store = new MemoryReportQueueStore([
      waitingReport('from an old build'),
      waitingReport('b'),
    ]);
    const { fetch, sent } = api(400, 204);
    await apiCrashReporter({ config: CONFIG, store, fetch, route: () => null }).sendWaiting();
    expect(sent).toHaveLength(2);
    expect(store.reports).toEqual([]);
  });

  it('§5.11: a failing report endpoint causes no further report, and a repeating failure is one report', async () => {
    const { fetch, sent } = api(500);
    const store = new MemoryReportQueueStore();
    const reporter = apiCrashReporter({ config: CONFIG, store, fetch, route: () => null });
    for (let i = 0; i < 5; i += 1) reporter.capture(failure());
    await settle();
    expect(sent).toHaveLength(1);
    expect(store.reports.map((r) => r.message)).toEqual(['boom']);
  });

  it(`at most ${CLIENT_REPORTS_PER_RUN} wait on the phone, and the first ones are kept`, () => {
    const store = new MemoryReportQueueStore();
    const { fetch } = api('offline');
    const reporter = apiCrashReporter({ config: CONFIG, store, fetch, route: () => null });
    for (let i = 0; i < 30; i += 1) reporter.capture(failure({ message: `failure ${i}` }));
    expect(store.reports).toHaveLength(CLIENT_REPORTS_PER_RUN);
    expect(store.reports[0]?.message).toBe('failure 0');
  });
});

describe('SecureReportQueueStore', () => {
  const entries = new Map<string, string>();
  beforeEach(() => {
    entries.clear();
    jest.spyOn(SecureStore, 'getItem').mockImplementation((key) => entries.get(key) ?? null);
    jest.spyOn(SecureStore, 'setItem').mockImplementation((key, value) => {
      entries.set(key, value);
    });
  });
  afterEach(() => jest.restoreAllMocks());

  it('keeps each report in an entry of its own and reads back what was kept last', () => {
    const store = new SecureReportQueueStore();
    expect(store.load()).toEqual([]);
    store.save([waitingReport('a'), waitingReport('b')]);
    expect(new SecureReportQueueStore().load().map((r) => r.message)).toEqual(['a', 'b']);
    store.save([waitingReport('b')]);
    expect(store.load().map((r) => r.message)).toEqual(['b']);
    store.save([]);
    expect(store.load()).toEqual([]);
  });

  it('a phone that cannot keep or read an entry never fails the app', () => {
    jest.spyOn(SecureStore, 'setItem').mockImplementation(() => {
      throw new Error('locked');
    });
    const store = new SecureReportQueueStore();
    expect(() => store.save([waitingReport('a')])).not.toThrow();
    entries.set('sportspark.failure-report.0', '{broken');
    expect(store.load()).toEqual([]);
  });
});
