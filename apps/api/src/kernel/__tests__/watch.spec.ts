import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createServer, type RequestListener, type Server } from 'node:http';
import net, { type AddressInfo } from 'node:net';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import {
  checkSite,
  pageProblems,
  requiredHeaders,
} from '../../../../../scripts/check-staff-headers.mjs';
import {
  AlertBook,
  composeMessage,
  deliver,
  FailureReports,
  look,
  metricsProblems,
  PROBLEMS,
  readinessProblems,
  readSettings,
  reasonProblem,
  sendMail,
  type Problem,
} from '../../../../../scripts/watch.mjs';
import {
  adult,
  basketFor,
  financeTestApp,
  offering,
  post,
  quoteFor,
} from '../../modules/finance/__tests__/support';
import { FakePaymentTokens } from '../../modules/finance/providers/fake-payment.provider';
import { createTestApp } from '../../testing/test-app';

const servers: Array<Server | net.Server> = [];
afterEach(async () => {
  for (const server of servers.splice(0)) {
    await new Promise((resolve) => server.close(resolve));
  }
});
async function listen(server: Server | net.Server): Promise<number> {
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return (server.address() as AddressInfo).port;
}
const serve = (handler: RequestListener): Promise<number> => listen(createServer(handler));

const settings = (env: Record<string, string>) =>
  readSettings({ WATCH_URL: 'http://127.0.0.1:1/v1/ready', WATCH_NAME: 'Park', ...env });

describe('§5.11 the health watch tells a person', () => {
  it('reads the API’s own answers: every readiness reason and count has an entry with a first step', async () => {
    const TOKEN = 'metrics-token-of-32-characters-xx';
    const t = await createTestApp({ env: { METRICS_TOKEN: TOKEN } });
    try {
      const ready = await t.http.get('/v1/ready');
      expect(readinessProblems(ready.status, ready.body)).toEqual([]);
      t.clock.advance(3_600_000);
      const idle = await t.http.get('/v1/ready');
      expect(readinessProblems(idle.status, idle.body)).toMatchObject([
        { id: 'worker', urgent: true, first: expect.stringContaining('restart worker') },
      ]);
      const metrics = await t.http.get('/v1/metrics').set('X-Metrics-Token', TOKEN);
      expect(metricsProblems(metrics.text)).toEqual([]);
    } finally {
      await t.close();
    }
  });

  it('SPK-PAY-007: a payment whose outcome is unknown reaches a person, with "do not charge again"', async () => {
    const TOKEN = 'metrics-token-of-32-characters-xx';
    const t = await financeTestApp({ env: { METRICS_TOKEN: TOKEN } });
    try {
      const parent = await adult(t);
      const program = await offering(t, {
        basePriceMinor: 10_000,
        capacityUnits: [{ unit: 'seats', limit: 5 }],
      });
      const quote = await quoteFor(t, parent, (await basketFor(t, parent, [program])).basketId);
      const started = await post(t, '/v1/registration-checkouts', parent.header, {
        quoteId: quote.id,
        payment: { method: 'provider', paymentMethodToken: FakePaymentTokens.timeout },
      });
      expect(started.body.payment.status).toBe('unknown');
      const metrics = await t.http.get('/v1/metrics').set('X-Metrics-Token', TOKEN);
      expect(metricsProblems(metrics.text)).toContainEqual(
        expect.objectContaining({
          id: 'unknown_payments',
          urgent: true,
          what: '1 payment(s) or refund(s) with an unknown outcome',
          first: expect.stringContaining('Do not charge or refund again'),
        }),
      );
    } finally {
      await t.close();
    }
  });

  it('the look from outside tells what is urgent and leaves the rest to the server', async () => {
    let asked = 0;
    const port = await serve((_request, response) => {
      asked += 1;
      response.setHeader('content-type', 'application/json');
      response.end(
        '{"status":"degraded","reasons":["outbox backlog: oldest due event waited 900s"]}',
      );
    });
    const script = path.resolve(__dirname, '../../../../../scripts/watch.mjs');
    const { stderr } = await promisify(execFile)(process.execPath, [script, '--once'], {
      env: { PATH: process.env['PATH'], WATCH_URL: `http://127.0.0.1:${port}/v1/ready` },
      timeout: 15_000,
    });
    expect(asked).toBe(1);
    expect(stderr).toContain('nothing urgent is wrong');
  }, 30_000);

  it('repeats what can wait until tomorrow once a day, not every hour of the night', () => {
    const book = new AlertBook();
    const HOUR = 3_600_000;
    const dead: Problem = { id: 'dead_letters', urgent: false, what: 'x', first: 'y' };
    const down: Problem = { id: 'site_down', urgent: true, what: 'x', first: 'y' };
    book.update([dead, down], 0);
    const first = book.update([dead, down], 60_000);
    expect(first.started).toEqual([dead, down]);
    book.told(first, 60_000);
    const hour = book.update([dead, down], 60_000 + HOUR);
    expect(hour.lasting).toEqual([down]);
    book.told(hour, 60_000 + HOUR);
    expect(book.update([dead], 60_000 + 24 * HOUR).lasting).toEqual([dead]);
  });

  it('§5.11: the watch compares each look at the counts of failing screens with the last one', async () => {
    let failed = 7;
    const port = await serve((request, response) => {
      response.end(
        request.url === '/v1/metrics'
          ? `sportspark_client_reports_total{app="staff",source="render"} ${failed}\n`
          : '{"status":"ready","reasons":[]}',
      );
    });
    const at = settings({
      WATCH_URL: `http://127.0.0.1:${port}/v1/ready`,
      WATCH_METRICS_URL: `http://127.0.0.1:${port}/v1/metrics`,
      METRICS_TOKEN: 'x',
    });
    const reports = new FailureReports();
    const MINUTE = 60_000;
    // What was there before the watch started is what the rest is compared with.
    expect(await look(at, 0, reports)).toEqual([]);
    failed += 4;
    expect(await look(at, MINUTE, reports)).toEqual([]);
    failed += 1;
    expect(await look(at, 2 * MINUTE, reports)).toMatchObject([
      {
        id: 'app_failures',
        urgent: false,
        what: 'screens failed in the last 15 minutes: customer app 0, staff site 5',
      },
    ]);
    // Nothing new for a quarter of an hour: over.
    expect(await look(at, 17 * MINUTE, reports)).toEqual([]);
    // A single look from outside has nothing to compare with.
    expect(await look(at, 18 * MINUTE)).toEqual([]);
  });

  it('§5.11: an API that started again counts from 0, which hides no failing screen', () => {
    const series = (count: number) =>
      `sportspark_client_reports_total{app="staff",source="render"} ${count}`;
    const reports = new FailureReports();
    expect(reports.problems(series(40), 0)).toEqual([]);
    expect(reports.problems(series(0), 60_000)).toEqual([]);
    expect(reports.problems(series(5), 120_000)).toMatchObject([{ id: 'app_failures' }]);
    // Two starts between two looks: the five it shows are new, the rest cannot be known.
    const again = new FailureReports();
    again.problems(series(40), 0);
    expect(again.problems(series(5), 60_000)).toMatchObject([{ id: 'app_failures' }]);
  });

  it('names what is wrong and never a person or a setting', () => {
    const reasons = {
      'outbox backlog: oldest due event waited 900s': 'queue',
      'no database backups are configured': 'backup',
      'the last database backup succeeded 30h ago': 'backup',
      'the last test restore of a database backup failed': 'backup_check',
      'the database backup failed 5 times in a row: the disk of the server is full':
        'backup_failing',
      'migrations applied but missing from this build: 0030': 'newer_migrations',
      'something new': 'other',
    };
    for (const [reason, id] of Object.entries(reasons)) {
      expect(readinessProblems(200, { status: 'degraded', reasons: [reason] })).toMatchObject([
        { id, what: reason },
      ]);
    }
    expect(
      readinessProblems(503, { status: 'not_ready', reasons: ['database unavailable'] }),
    ).toMatchObject([{ id: 'not_ready', urgent: true }]);
    expect(readinessProblems(502, null)).toMatchObject([{ id: 'site_down', urgent: true }]);
    // A parked domain or an error page answers 200 too.
    expect(readinessProblems(200, null)).toMatchObject([{ id: 'site_down' }]);
    const problems = metricsProblems(
      [
        'sportspark_queue_dead_events{queue="outbox"} 2',
        'sportspark_queue_dead_events{queue="inbox"} 1',
        'sportspark_critical_exceptions_unacknowledged 1',
        'sportspark_open_operational_exceptions{category="finance.unknown_payment_outcome",severity="critical",owner_queue="finance_operator"} 3',
        'sportspark_open_operational_exceptions{category="finance.unknown_refund_outcome",severity="critical",owner_queue="finance_operator"} 1',
        'sportspark_periodic_job_consecutive_failures{job="identity.expire"} 3',
        'sportspark_periodic_job_consecutive_failures{job="entry.sweep"} 2',
      ].join('\n'),
    );
    expect(problems.map((p) => [p.id, p.what])).toEqual([
      ['dead_letters', '3 event(s) failed for good'],
      ['critical_exceptions', '1 critical exception(s) nobody has acknowledged'],
      ['unknown_payments', '4 payment(s) or refund(s) with an unknown outcome'],
      ['failing_jobs', 'background job(s) keep failing: identity.expire'],
    ]);
  });

  it('every alert has its entry in the alerts runbook, with the same urgency', () => {
    const runbook = readFileSync(
      path.join(__dirname, '../../../../../docs/runbooks/alerts.md'),
      'utf8',
    );
    const entries = [...runbook.matchAll(/^\| `(\w+)`\s*\| (yes|no)\s*\|/gm)].map((m) => [
      m[1],
      m[2] === 'yes',
    ]);
    expect(entries).toEqual(Object.entries(PROBLEMS).map(([id, p]) => [id, p.urgent]));
  });

  it('a service that does not answer is a problem, and its counts are not a second one', async () => {
    const found = await look(
      settings({ WATCH_METRICS_URL: 'http://127.0.0.1:1/v1/metrics', METRICS_TOKEN: 'x' }),
    );
    expect(found.map((p) => p.id)).toEqual(['site_down']);
  });

  it('ADR-012: the browser app’s own address is looked at too, while it is on', async () => {
    const READY = '{"status":"ready","reasons":[]}';
    const site = await serve((_, res) => res.end(READY));
    let page: { status: number; text: string } = {
      status: 200,
      text: '<script src="/_expo/a.js">',
    };
    let api: { status: number; text: string } = { status: 200, text: READY };
    const app = await serve((req, res) => {
      const { status, text } = req.url === '/v1/ready' ? api : page;
      res.writeHead(status).end(text);
    });
    const env = {
      WATCH_URL: `http://127.0.0.1:${site}/v1/ready`,
      WATCH_APP_URL: `http://127.0.0.1:${app}`,
    };
    const told = async (more: Record<string, string> = {}) =>
      (await look(settings({ ...env, ...more }))).map((p) => `${p.id}: ${p.what}`);
    expect(await told({ CUSTOMER_WEB: 'on' })).toEqual([]);
    // What the API itself says is wrong is told once, by the first address.
    api = { status: 503, text: '{"status":"not_ready","reasons":["database unavailable"]}' };
    expect(await told()).toEqual([]);
    api = { status: 502, text: '' };
    expect(await told()).toEqual([expect.stringMatching(/^browser_app: .*does not reach the API/)]);
    page = { status: 200, text: 'the staff site' };
    expect(await told()).toEqual([expect.stringMatching(/^browser_app: .*is not served/)]);
    expect(await told({ WATCH_APP_URL: 'http://127.0.0.1:1' })).toEqual([
      expect.stringMatching(/^browser_app: .*does not answer/),
    ]);
    // Closed, or everything away: nothing to say about it.
    expect(await told({ CUSTOMER_WEB: 'off' })).toEqual([]);
    expect(await told({ WATCH_URL: 'http://127.0.0.1:1/v1/ready' })).toEqual([
      expect.stringMatching(/^site_down/),
    ]);
  });

  it('tells a problem once when it is confirmed, once an hour while it lasts, and once when it is over', () => {
    const book = new AlertBook({ confirm: 2, repeatMs: 3_600_000 });
    const down: Problem = { id: 'site_down', urgent: true, what: 'down', first: 'look' };
    const minute = 60_000;
    // One slow answer is not an alert.
    expect(book.update([down], 0).started).toEqual([]);
    expect(book.update([], minute)).toEqual({ started: [], lasting: [], over: [] });
    book.update([down], 2 * minute);
    const start = book.update([down], 3 * minute);
    expect(start.started).toEqual([down]);
    // Not delivered: it is offered again.
    const again = book.update([down], 4 * minute);
    expect(again.started).toEqual([down]);
    book.told(again, 4 * minute);
    expect(book.update([down], 63 * minute)).toEqual({ started: [], lasting: [], over: [] });
    const hour = book.update([down], 64 * minute);
    expect(hour.lasting).toEqual([down]);
    book.told(hour, 64 * minute);
    const end = book.update([], 65 * minute);
    expect(end.over).toEqual([down]);
    book.told(end, 65 * minute);
    expect(book.update([], 66 * minute)).toEqual({ started: [], lasting: [], over: [] });
    // A release under way is told only when it takes too long.
    const release = { ...down, id: 'newer_migrations', waitSeconds: 900 };
    expect(book.update([release], 0).started).toEqual([]);
    expect(book.update([release], 10 * minute).started).toEqual([]);
    expect(book.update([release], 15 * minute).started).toEqual([release]);
  });

  it('§5.8: a failing backup is told once with its reason and what to do, and once when it works again', () => {
    const why = (words: string, times = 4) => [
      reasonProblem(`the database backup failed ${times} times in a row: ${words}`),
    ];
    expect(why('the disk of the server is full')[0]?.first).toContain('df -h');
    expect(why('the backup folder cannot be written')[0]?.first).toContain('BACKUP_HOST_DIR');
    expect(why('the storage for the copies refuses them')[0]?.first).toContain('is the key valid');
    expect(why('the storage for the copies does not answer')[0]?.first).toContain('status page');
    expect(why('a backup setting is missing or wrong')[0]?.first).toContain('BACKUP_');
    expect(why('the log of the backup service says why')[0]?.first).toContain('logs --tail 50');

    const book = new AlertBook();
    const MINUTE = 60_000;
    book.update(why('the disk of the server is full'), 0);
    const start = book.update(why('the disk of the server is full'), MINUTE);
    book.told(start, MINUTE);
    const told = composeMessage('Park', start);
    expect(told.title).toBe('Park: needs a look today');
    expect(told.text).toContain('failed 4 times in a row: the disk of the server is full');
    // It keeps failing for the rest of the day, and nobody hears it twice.
    for (let minute = 2; minute < 20 * 60; minute += 1) {
      const next = book.update(
        why('the disk of the server is full', 4 + Math.floor(minute / 15)),
        minute * MINUTE,
      );
      expect(next).toEqual({ started: [], lasting: [], over: [] });
    }
    const end = book.update([], 20 * 60 * MINUTE);
    expect(composeMessage('Park', end).text).toBe(
      'Park: back to normal\n- Over: the database backup works again.',
    );
  });

  it('§5.11: what cannot be looked at is not called over', () => {
    const MINUTE = 60_000;
    const failing = reasonProblem('the database backup failed 4 times in a row: x');
    const dead: Problem = { id: 'dead_letters', urgent: false, what: '3 events', first: 'y' };
    const started = () => {
      const book = new AlertBook();
      book.update([failing, dead], 0);
      book.told(book.update([failing, dead], MINUTE), MINUTE);
      return book;
    };
    const problem = (id: string): Problem => ({ id, urgent: true, what: id, first: 'y' });
    for (const away of [problem('site_down'), problem('not_ready')]) {
      const book = started();
      expect(book.update([away], 2 * MINUTE).over).toEqual([]);
      book.told(book.update([away], 3 * MINUTE), 3 * MINUTE);
      // It answers again: what is still wrong stays quiet, what is gone is over.
      const back = book.update([dead], 4 * MINUTE);
      expect(back.started).toEqual([]);
      expect(back.over).toEqual([failing, away]);
    }
    // The counts cannot be read, the readiness reasons can.
    expect(started().update([problem('metrics')], 2 * MINUTE).over).toEqual([failing]);
    // The site answers again and says that it is not ready: that it was gone is over.
    const book = new AlertBook();
    book.update([problem('site_down')], 0);
    book.told(book.update([problem('site_down')], MINUTE), MINUTE);
    expect(book.update([problem('not_ready')], 2 * MINUTE).over).toEqual([problem('site_down')]);
  });

  it('§5.11: "back to normal" is said when nothing is left, not when one of several ends', () => {
    const problem = (id: string): Problem => ({ id, urgent: true, what: id, first: 'y' });
    const [queue, payments] = [problem('queue'), problem('unknown_payments')];
    const book = new AlertBook();
    book.update([queue, payments], 0);
    book.told(book.update([queue, payments], 60_000), 60_000);
    const one = book.update([payments], 120_000);
    const better = composeMessage('Park', one, book.stillOpen(one));
    expect(better.title).toBe('Park: better, 1 still open');
    expect(better.text).toContain('- Over: queue.\n- Not over yet (alerts.md): unknown_payments.');
    book.told(one, 120_000);
    const all = book.update([], 180_000);
    expect(composeMessage('Park', all, book.stillOpen(all)).title).toBe('Park: back to normal');
  });

  it('sends the message to a webhook and keeps trying when it is refused', async () => {
    const received: Array<{ type: string | undefined; body: string }> = [];
    let refusals = 1;
    const port = await serve((request, response) => {
      let body = '';
      request.on('data', (chunk) => (body += chunk));
      request.on('end', () => {
        if (refusals-- > 0) response.statusCode = 500;
        else received.push({ type: request.headers['content-type'], body });
        response.end();
      });
    });
    const message = composeMessage('Park', {
      started: readinessProblems(503, { status: 'not_ready', reasons: ['database unavailable'] }),
    });
    expect(message.title).toBe('Park: URGENT, someone must look now');
    const at = { ALERT_WEBHOOK_URL: `http://127.0.0.1:${port}/hook` };
    const noWait = async (): Promise<void> => undefined;
    expect(await deliver(settings(at), message, noWait)).toBe(true);
    expect(JSON.parse(received[0]?.body ?? '')).toEqual({ text: message.text });
    expect(message.text).toContain('First step: On the server run ./stack.sh logs');
    expect(await deliver(settings({ ...at, ALERT_WEBHOOK_FORMAT: 'plain' }), message)).toBe(true);
    expect(received[1]).toEqual({ type: 'text/plain; charset=utf-8', body: message.text });
    refusals = 10;
    expect(await deliver(settings(at), message, noWait)).toBe(false);
    expect(refusals).toBe(7);
  });

  it('sends the message by mail, with the lines a mail server expects', async () => {
    const lines: string[] = [];
    let data = false;
    const port = await listen(
      net.createServer((socket) => {
        socket.write('220 ready\r\n');
        let buffer = '';
        socket.on('data', (chunk) => {
          buffer += chunk;
          let end: number;
          while ((end = buffer.indexOf('\r\n')) >= 0) {
            const line = buffer.slice(0, end);
            buffer = buffer.slice(end + 2);
            lines.push(line);
            if (data) {
              if (line === '.') {
                data = false;
                socket.write('250 queued\r\n');
              }
            } else if (line.startsWith('EHLO')) socket.write('250-here\r\n250 AUTH PLAIN\r\n');
            else if (line.startsWith('AUTH')) socket.write('235 ok\r\n');
            else if (line === 'DATA') {
              data = true;
              socket.write('354 go\r\n');
            } else if (line === 'QUIT') socket.end('221 bye\r\n');
            else socket.write('250 ok\r\n');
          }
        });
      }),
    );
    await sendMail(
      {
        smtpUrl: `smtp://user%40park:p%24w@127.0.0.1:${port}`,
        from: 'watch@park.example',
        to: 'desk@park.example, owner@park.example',
      },
      { title: 'Park: back to normal', text: 'Park: back to normal\n- Over: down.' },
      new Date('2026-12-23T10:30:00Z'),
    );
    expect(lines).toEqual(
      expect.arrayContaining([
        `AUTH PLAIN ${Buffer.from('\0user@park\0p$w').toString('base64')}`,
        'MAIL FROM:<watch@park.example>',
        'RCPT TO:<desk@park.example>',
        'RCPT TO:<owner@park.example>',
        'Date: Wed, 23 Dec 2026 10:30:00 +0000',
      ]),
    );
    const body = lines.slice(lines.indexOf('') + 1, lines.indexOf('.')).join('');
    expect(Buffer.from(body, 'base64').toString()).toBe('Park: back to normal\n- Over: down.');
  });

  it('§4.14: mail beyond this machine is refused without encryption or with a forged address', async () => {
    const message = { title: 't', text: 't' };
    await expect(
      sendMail({ smtpUrl: 'smtps://h', from: 'a@b>\r\nRCPT TO:<x@y', to: 'c@d' }, message),
    ).rejects.toThrow(/is not an address/);
    await expect(
      sendMail({ smtpUrl: 'http://h', from: 'a@b', to: 'c@d' }, message),
    ).rejects.toThrow(/smtps/);
    expect(() => settings({ ALERT_SMTP_URL: 'smtps://h' })).toThrow(/mail needs all of/);
    expect(() => settings({ ALERT_WEBHOOK_FORMAT: 'xml' })).toThrow(/ALERT_WEBHOOK_FORMAT/);
  });
});

describe('§4.14, SPK-UX-014 the check of a deployed staff site', () => {
  // As built: a small script beside the page, which is not in the folder of built files.
  const page =
    '<script src="/theme.js"></script><div id="root"></div><script type="module" src="/assets/index-1.js"></script>';
  const linkPage = '<title>A link</title><script src="/link/link.js" defer></script>';
  function site(
    options: {
      drop?: string;
      map?: boolean;
      fallback?: boolean;
      keepMissing?: boolean;
      /** The site answers the app's links itself, as it did before they had a page. */
      linksUnknown?: boolean;
      /** The links are redirected to the browser app at this address. */
      linksTo?: string;
      /** The two files for the phones: absent, there, or there with another type. */
      association?: 'json' | 'text';
    } = {},
  ) {
    return serve((request, response) => {
      const { pathname } = new URL(request.url ?? '/', 'http://site');
      for (const { key, value } of requiredHeaders()) {
        if (key !== options.drop) response.setHeader(key, value);
      }
      if (pathname === '/v1/ready') return response.end('{"status":"ready"}');
      if (pathname === '/assets/index-1.js' || pathname === '/theme.js') {
        response.setHeader('content-type', 'text/javascript');
        return response.end('ok');
      }
      if (pathname.endsWith('.map') && options.map) return response.end('{"mappings":""}');
      if (pathname.startsWith('/assets/') && !options.fallback) response.statusCode = 404;
      if (options.keepMissing) response.setHeader('cache-control', 'max-age=31536000, immutable');
      if (pathname.startsWith('/.well-known/') && !options.linksUnknown) {
        if (options.association === undefined) {
          response.statusCode = 404;
          return response.end();
        }
        response.setHeader(
          'content-type',
          options.association === 'json' ? 'application/json' : 'text/plain',
        );
        return response.end('[]');
      }
      if (options.linksTo && /^\/link(?!\/link\.)/.test(pathname)) {
        response.statusCode = 302;
        response.setHeader('location', `${options.linksTo}${request.url}`);
        return response.end();
      }
      if (/^\/link(\/|$)/.test(pathname) && !options.linksUnknown) {
        if (pathname === '/link/link.js') response.setHeader('content-type', 'text/javascript');
        return response.end(linkPage);
      }
      return response.end(page);
    });
  }
  const check = async (
    options?: Parameters<typeof site>[0],
    asked?: Parameters<typeof checkSite>[1],
  ) =>
    // Plain http is itself refused; the rehearsal checks the real thing over TLS.
    (await checkSite(`http://127.0.0.1:${await site(options)}`, asked)).filter(
      (w) => w !== 'the site must be served over https',
    );

  it('passes when every header is there, and names the one that is not', async () => {
    expect(await check()).toEqual([]);
    const wrong = await check({ drop: 'Content-Security-Policy' });
    // The page, a deep link, two scripts, and the page behind the app's links at three addresses.
    expect(wrong).toHaveLength(7);
    expect(wrong[0]).toMatch(/^\/: Content-Security-Policy is missing/);
  });

  it('SCR-C-39: fails when a link of the customer app opens the staff site', async () => {
    const wrong = await check({ linksUnknown: true });
    expect(wrong).toEqual([
      '/link: a link of the customer app must open its own page (the staff site answers)',
      '/link/: a link of the customer app must open its own page (the staff site answers)',
      expect.stringMatching(/^\/link\/of-another-version/),
      "/link/link.js: the link page's own script is not served",
      '/.well-known/apple-app-site-association: must be the file as application/json, or 404 (the staff site answers)',
      '/.well-known/assetlinks.json: must be the file as application/json, or 404 (the staff site answers)',
    ]);
  });

  it('ADR-012: with the browser app on, its links lead there and nowhere else', async () => {
    const browserApp = 'https://play.example.test';
    expect(await check({ linksTo: browserApp }, { browserApp })).toEqual([]);
    expect((await check({}, { browserApp })).slice(0, 3)).toEqual([
      expect.stringMatching(/^\/link: must lead to the browser app \(answers 200/),
      expect.stringMatching(/^\/link\/: must lead to the browser app/),
      expect.stringMatching(/^\/link\/of-another-version.*must lead to the browser app/),
    ]);
    expect(await check({ linksTo: 'https://elsewhere.test' }, { browserApp })).toHaveLength(3);
    // And a site that sends its links away while the browser app is off.
    expect((await check({ linksTo: browserApp })).join()).toMatch(/must open its own page/);
  });

  it('DEC-061: the files that let the app open links are JSON, and may be asked for by name', async () => {
    expect(await check({ association: 'json' }, { appLinks: true })).toEqual([]);
    expect((await check({ association: 'text' })).join()).toMatch(
      /assetlinks\.json: must be the file as application\/json, or 404/,
    );
    // Not there yet is right until the app is in the stores, and wrong from then on.
    expect(await check()).toEqual([]);
    expect(await check({}, { appLinks: true })).toHaveLength(2);
  });

  it('fails when a source map is served or a missing file answers with the page', async () => {
    expect((await check({ map: true })).join()).toMatch(/the source map is served/);
    expect((await check({ fallback: true })).join()).toMatch(/a missing file must be 404/);
  });

  it('§4.14: the page has no script inside it, and its own policy names every place it sends data to', () => {
    const policy = (content: string) =>
      `<meta http-equiv="Content-Security-Policy" content="${content}">`;
    expect(pageProblems('<script src="/theme.js"></script>')).toEqual([]);
    expect(pageProblems('<script type="module">go()</script>')).toHaveLength(1);
    expect(
      pageProblems(policy('connect-src &#39;self&#39; https://identity.example.test/auth/v1/')),
    ).toEqual([]);
    for (const wide of [
      "connect-src 'self' https:",
      'connect-src *',
      "connect-src 'self' https://*.example.test/",
      "connect-src 'self' http://identity.example.test/",
      "script-src 'self'",
    ]) {
      expect(pageProblems(policy(wide)), wide).toHaveLength(1);
    }
  });

  it('fails when a browser may keep the answer that a file is missing', async () => {
    expect((await check({ keepMissing: true })).join()).toMatch(/told to keep the answer/);
  });
});
