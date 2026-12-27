#!/usr/bin/env node
/**
 * The health watch (spec §5.11: operational issues must have owners): asks the running service how
 * it is and tells a person when something needs one. It uses nothing but Node, so it runs the same
 * in the `watch` service of the deployment stack (every minute, sees the API's own counts) and in
 * a scheduled workflow outside the server (which also notices that the server itself is gone).
 *
 *   node scripts/watch.mjs            keep watching: one message when a problem starts, one an hour
 *                                     while it lasts, one when it is over
 *   node scripts/watch.mjs --once     look once (three tries); a message and exit 1 on a problem
 *   node scripts/watch.mjs --test     send a test message to every configured destination
 *
 * Settings (environment):
 *   WATCH_URL            the public readiness address, https://<site>/v1/ready
 *   WATCH_APP_URL        the address of the browser app, https://<its own name> (optional; ADR-012).
 *                        Not looked at while CUSTOMER_WEB=off is set beside it
 *   WATCH_NAME           how messages name this installation (default: the host in WATCH_URL)
 *   WATCH_METRICS_URL    GET /v1/metrics, with METRICS_TOKEN: dead letters, urgent exceptions,
 *                        payments with an unknown outcome, failing jobs, messages the email or push
 *                        service refuses, and failing screens (optional)
 *   ALERT_WEBHOOK_URL    an incoming webhook of any chat or paging tool
 *   ALERT_WEBHOOK_FORMAT text (default: JSON {"text": ...}), content (JSON {"content": ...}) or plain
 *   ALERT_SMTP_URL       smtps://user:password@host:465 or smtp://user:password@host:587 (STARTTLS)
 *   ALERT_EMAIL_FROM, ALERT_EMAIL_TO   addresses (several recipients: comma separated)
 *
 * Messages hold counts, names of checks and what to do first; never a person's data and never a
 * setting. docs/runbooks/alerts.md has one entry for each problem named here.
 */
import { writeFileSync } from 'node:fs';
import net from 'node:net';
import { hostname } from 'node:os';
import { setTimeout as sleep } from 'node:timers/promises';
import tls from 'node:tls';
import { pathToFileURL } from 'node:url';

const HEARTBEAT_FILE = '/tmp/watch-heartbeat';
const CERTIFICATE_DAYS = 14;
/** The sender goes over them every second; a service that asks to come back gets about this long. */
const CODE_EMAIL_WAIT_SECONDS = 900;

/**
 * @typedef {{ id: string, urgent: boolean, what: string, first: string, waitSeconds?: number, over?: string }} Problem
 */

export const PROBLEMS = {
  site_down: {
    urgent: true,
    first: 'On the server run ./stack.sh ps. If the server itself does not answer, restart it.',
  },
  // The rest runs; only the families' own address is wrong.
  browser_app: {
    urgent: true,
    first:
      'On the server run ./stack.sh logs --tail 50 web. The name must still point at this server.',
  },
  not_ready: {
    urgent: true,
    first:
      'On the server run ./stack.sh logs --tail 50 api. Database unavailable: check its console.',
  },
  worker: {
    urgent: true,
    first: 'On the server run ./stack.sh restart worker, then ./stack.sh logs --tail 50 worker.',
  },
  queue: {
    urgent: false,
    first: 'Messages and follow-ups are late. Check that the worker runs: ./stack.sh ps.',
  },
  backup: {
    urgent: true,
    first: 'On the server run ./stack.sh logs --tail 50 backup, then take one by hand.',
  },
  // Before the last copy is too old, which is `backup`: said once, there is time to look today.
  backup_failing: {
    urgent: false,
    first: 'On the server run ./stack.sh logs --tail 50 backup, which says why.',
    over: 'the database backup works again',
  },
  backup_check: {
    urgent: true,
    first: 'Do not rely on the newest backup. Take a new one and check it.',
  },
  newer_migrations: {
    urgent: false,
    // Normal while a release is under way.
    waitSeconds: 900,
    first: 'An older release runs on a newer database. Finish or repeat the release.',
  },
  data_interface: {
    urgent: true,
    first:
      "In the database provider's console turn its Data API off. On the server run ./stack.sh run --rm --no-deps migrate.",
  },
  certificate: {
    urgent: false,
    first: 'The certificate is not being renewed. On the server run ./stack.sh logs web.',
  },
  dead_letters: {
    urgent: false,
    first:
      'In the staff site open Today, Needs action: each has an owner. Replay after the cause is fixed.',
  },
  critical_exceptions: {
    urgent: true,
    first:
      'In the staff site open Today, Needs action, and acknowledge each one, so others see who has it.',
  },
  unknown_payments: {
    urgent: true,
    first:
      'Do not charge or refund again. Compare with the payment provider, then resolve each one.',
  },
  failing_jobs: {
    urgent: false,
    first: 'On the server run ./stack.sh logs worker and look for the job by name.',
  },
  messages_refused: {
    urgent: false,
    first:
      'Sign in to the email or push service named here: is the key valid, the sending domain verified, the account open?',
  },
  code_emails: {
    urgent: false,
    first:
      'Hand waiting people a new code yourself. On the server run ./stack.sh logs --tail 50 worker.',
  },
  app_failures: {
    urgent: false,
    first: 'On the server run ./stack.sh logs --since 1h api | grep "client report".',
  },
  metrics: {
    urgent: false,
    first: 'The counts cannot be read. Check that METRICS_TOKEN is set and the API runs.',
  },
  other: { urgent: false, first: 'Open the readiness address and read the reasons.' },
};

/** The first step for each thing that stands in the way of a backup (health.controller.ts). */
const BACKUP_FIRST = [
  [/disk .* full/, 'On the server run df -h and make room. It tries again every 15 minutes.'],
  [
    /folder cannot be written/,
    'On the server look at the folder named in BACKUP_HOST_DIR: is it there, is its disk connected?',
  ],
  [
    /storage .* refuses/,
    "Sign in to the storage provider's console: is the key valid, the bucket there, the bill paid?",
  ],
  [/storage .* does not answer/, "Look at the storage provider's status page."],
  [
    /setting is missing or wrong/,
    'Correct the BACKUP_ lines in the environment file, then ./stack.sh up -d. ./stack.sh logs --tail 50 backup names the line.',
  ],
];

/** Problems that only GET /v1/metrics can show: while it is not read, nobody knows about them. */
const COUNTED = new Set([
  'dead_letters',
  'critical_exceptions',
  'unknown_payments',
  'failing_jobs',
  'messages_refused',
  'code_emails',
  'app_failures',
]);

/** @returns {Problem} */
function problem(id, what) {
  return { id, what, ...PROBLEMS[id] };
}

/** Which check a readiness reason belongs to (apps/api health.controller.ts writes them). */
export function reasonProblem(reason) {
  const text = String(reason).slice(0, 300);
  if (/^(no periodic job)/.test(text)) return problem('worker', text);
  if (/^(outbox|inbox) backlog/.test(text)) return problem('queue', text);
  if (/test restore/.test(text)) return problem('backup_check', text);
  if (/backup failed \d+ times/.test(text)) {
    const step = BACKUP_FIRST.find(([why]) => why.test(text))?.[1];
    return { ...problem('backup_failing', text), ...(step ? { first: step } : {}) };
  }
  if (/backup/.test(text)) return problem('backup', text);
  if (/missing from this build/.test(text)) return problem('newer_migrations', text);
  if (/data interface/.test(text)) return problem('data_interface', text);
  return problem('other', text);
}

/** The problems in one answer of GET /v1/ready. */
export function readinessProblems(status, body) {
  const reasons = Array.isArray(body?.reasons) ? body.reasons : [];
  if (status === 503 && body?.status === 'not_ready') {
    return [problem('not_ready', `the API takes no traffic: ${reasons.join('; ').slice(0, 300)}`)];
  }
  if (status !== 200 || !['ready', 'degraded'].includes(body?.status)) {
    return [problem('site_down', `the readiness address answers ${status} and not the API`)];
  }
  return reasons.map(reasonProblem);
}

/** The samples of a Prometheus text. */
const samplesOf = (text) =>
  [...text.matchAll(/^(\w+)(?:\{(.*)\})? (-?[\d.]+)$/gm)].map((m) => ({
    name: m[1],
    labels: m[2] ?? '',
    value: Number(m[3]),
  }));

/** The problems in one answer of GET /v1/metrics (Prometheus text). */
export function metricsProblems(text) {
  const samples = samplesOf(text);
  const sum = (name, label = '') =>
    samples
      .filter((s) => s.name === name && s.labels.includes(label))
      .reduce((total, s) => total + s.value, 0);
  const found = [];
  const dead = sum('sportspark_queue_dead_events');
  if (dead > 0) found.push(problem('dead_letters', `${dead} event(s) failed for good`));
  const critical = sum('sportspark_critical_exceptions_unacknowledged');
  if (critical > 0) {
    found.push(
      problem('critical_exceptions', `${critical} critical exception(s) nobody has acknowledged`),
    );
  }
  // The exceptions the finance module raises when a provider did not answer (§4.11 rule 4).
  const unknown = ['finance.unknown_payment_outcome', 'finance.unknown_refund_outcome'].reduce(
    (total, category) =>
      total + sum('sportspark_open_operational_exceptions', `category="${category}"`),
    0,
  );
  if (unknown > 0) {
    found.push(
      problem('unknown_payments', `${unknown} payment(s) or refund(s) with an unknown outcome`),
    );
  }
  const failing = samples
    .filter((s) => s.name === 'sportspark_periodic_job_consecutive_failures' && s.value >= 3)
    .map((s) => /job="([^"]*)"/.exec(s.labels)?.[1] ?? '?');
  if (failing.length > 0) {
    found.push(problem('failing_jobs', `background job(s) keep failing: ${failing.join(', ')}`));
  }
  // Since the last one the service took: one is enough, because it does not pass by itself.
  const refused = [
    ['email notices', sum('sportspark_deliveries_refused_in_a_row', 'channel="email"')],
    ['emails with a code', sum('sportspark_code_mails_refused_in_a_row')],
    ['notices on phones', sum('sportspark_deliveries_refused_in_a_row', 'channel="push"')],
    [
      'notices on iPhones (Apple credentials)',
      sum('sportspark_push_credentials_refused_in_a_row', 'platform="ios"'),
    ],
    [
      'notices on Android phones (Google credentials)',
      sum('sportspark_push_credentials_refused_in_a_row', 'platform="android"'),
    ],
    ['text messages', sum('sportspark_deliveries_refused_in_a_row', 'channel="sms"')],
  ].filter(([, count]) => count > 0);
  if (refused.length > 0) {
    const list = refused.map(([kind, count]) => `${kind}: ${count}`).join(', ');
    found.push(
      problem(
        'messages_refused',
        `the service refuses our messages, none got through since (${list})`,
      ),
    );
  }
  const waiting = sum('sportspark_code_mails_oldest_waiting_seconds');
  if (waiting >= CODE_EMAIL_WAIT_SECONDS) {
    const minutes = Math.floor(waiting / 60);
    found.push(
      problem('code_emails', `an email with an invitation code has waited ${minutes} minutes`),
    );
  }
  return found;
}

/**
 * Failing screens (§5.11). The apps report each one and the API counts them in memory, from 0 at
 * every start, so only a rise says something: this remembers the last look and adds up what came
 * since, by app. The first look tells nothing; it is what the rest is compared with.
 */
export class FailureReports {
  constructor({ windowMs = 900_000, atLeast = 5 } = {}) {
    this.windowMs = windowMs;
    this.atLeast = atLeast;
    this.last = null;
    this.rises = [];
  }

  /** @returns {Problem[]} */
  problems(text, now) {
    const counts = new Map();
    for (const { name, labels, value } of samplesOf(text)) {
      if (name === 'sportspark_client_reports_total') counts.set(labels, value);
    }
    if (this.last !== null) {
      for (const [labels, value] of counts) {
        const before = this.last.get(labels) ?? 0;
        // Fewer than before: the API started again and counts from 0.
        const count = value < before ? value : value - before;
        if (count > 0) this.rises.push({ at: now, labels, count });
      }
    }
    this.last = counts;
    this.rises = this.rises.filter((rise) => now - rise.at < this.windowMs);
    const total = (app) =>
      this.rises
        .filter((rise) => rise.labels.includes(`app="${app}"`))
        .reduce((all, rise) => all + rise.count, 0);
    const [customer, staff] = [total('customer'), total('staff')];
    if (customer + staff < this.atLeast) return [];
    const minutes = Math.round(this.windowMs / 60_000);
    return [
      problem(
        'app_failures',
        `screens failed in the last ${minutes} minutes: customer app ${customer}, staff site ${staff}`,
      ),
    ];
  }
}

/** The problems of the browser app's address: its page, and the API behind the same name (ADR-010). */
async function appProblems(address, now) {
  const base = new URL(address);
  const get = async (path) => {
    const response = await fetch(new URL(path, base), {
      signal: AbortSignal.timeout(20_000),
      headers: { 'user-agent': 'sportspark-watch' },
      redirect: 'manual',
    });
    return { status: response.status, text: await response.text() };
  };
  const wrong = (what) => [problem('browser_app', `the app in the browser ${what}`)];
  try {
    const page = await get('/');
    if (page.status !== 200 || !page.text.includes('/_expo/')) {
      return wrong(`is not served at its address (it answers ${page.status})`);
    }
    const ready = await get('/v1/ready');
    // Whether the API is well is told once, by the look at the first address.
    if (![200, 503].includes(ready.status) || !/"status":/.test(ready.text)) {
      return wrong(`does not reach the API at its address (it answers ${ready.status})`);
    }
  } catch (error) {
    return wrong(`does not answer: ${cause(error)}`);
  }
  return certificateProblems(base, now);
}

async function certificateProblems(url, now) {
  if (url.protocol !== 'https:') return [];
  const days = await certificateDaysLeft(url, now);
  if (days === null || days >= CERTIFICATE_DAYS) return [];
  return [
    problem('certificate', `the certificate of ${url.hostname} ends in ${Math.floor(days)} day(s)`),
  ];
}

const cause = (error) => String(error?.cause?.message ?? error?.message ?? error).slice(0, 200);

function certificateDaysLeft(url, now) {
  return new Promise((resolve) => {
    const socket = tls.connect({
      host: url.hostname,
      port: Number(url.port || 443),
      servername: net.isIP(url.hostname) ? undefined : url.hostname,
    });
    const done = (value) => {
      socket.destroy();
      resolve(value);
    };
    socket.setTimeout(10_000, () => done(null));
    socket.on('error', () => done(null));
    socket.on('secureConnect', () => {
      const until = Date.parse(socket.getPeerCertificate().valid_to ?? '');
      // A short-lived certificate (rehearsals, some authorities) is renewed late by design.
      const from = Date.parse(socket.getPeerCertificate().valid_from ?? '');
      const short = until - from < 30 * 86_400_000;
      done(Number.isNaN(until) || short ? null : (until - now) / 86_400_000);
    });
  });
}

/** Everything wrong right now; `reports` remembers the count of failing screens between looks. */
export async function look(settings, now = Date.now(), reports = null) {
  const url = new URL(settings.url);
  const found = [];
  try {
    const response = await fetch(url, {
      signal: AbortSignal.timeout(20_000),
      headers: { 'user-agent': 'sportspark-watch' },
      redirect: 'manual',
    });
    const text = await response.text();
    let body = null;
    try {
      body = JSON.parse(text);
    } catch {
      // Not the API: readinessProblems says so.
    }
    found.push(...readinessProblems(response.status, body));
  } catch (error) {
    found.push(problem('site_down', `the site does not answer: ${cause(error)}`));
  }
  // Both addresses are served by one proxy: when all of it is away that is one message, not two.
  if (!found.some((p) => p.id === 'site_down')) {
    found.push(...(await certificateProblems(url, now)));
    if (settings.appUrl) found.push(...(await appProblems(settings.appUrl, now)));
  }
  // While the API is down its counts are too: one message, not two.
  if (
    settings.metricsUrl &&
    settings.metricsToken &&
    !found.some((p) => p.urgent && /down|ready/.test(p.id))
  ) {
    try {
      const response = await fetch(settings.metricsUrl, {
        signal: AbortSignal.timeout(20_000),
        headers: { 'x-metrics-token': settings.metricsToken },
      });
      if (!response.ok) throw new Error(`it answers ${response.status}`);
      const text = await response.text();
      found.push(...metricsProblems(text), ...(reports?.problems(text, now) ?? []));
    } catch (error) {
      found.push(problem('metrics', `the operational counts cannot be read: ${cause(error)}`));
    }
  }
  // One entry for each check, with every reason it has.
  const byId = new Map();
  for (const p of found) {
    const same = byId.get(p.id);
    if (same) same.what += `; ${p.what}`;
    else byId.set(p.id, { ...p });
  }
  return [...byId.values()];
}

/**
 * Decides what to tell and when: a problem seen `confirm` times in a row (and for its own waiting
 * time) is told once, again every `repeatMs` while it lasts (once a day when it is not urgent, so
 * the urgent ones stay worth reading), and once more when it is over.
 */
export class AlertBook {
  constructor({ confirm = 2, repeatMs = 3_600_000, quietRepeatMs = 86_400_000 } = {}) {
    this.confirm = confirm;
    this.repeatMs = repeatMs;
    this.quietRepeatMs = quietRepeatMs;
    this.entries = new Map();
  }

  /** @returns {{ started: Problem[], lasting: Problem[], over: Problem[] }} */
  update(found, now) {
    const out = { started: [], lasting: [], over: [] };
    const present = new Set(found.map((p) => p.id));
    for (const p of found) {
      const entry = this.entries.get(p.id) ?? { since: now, seen: 0, toldAt: null, problem: p };
      entry.seen += 1;
      entry.problem = p;
      this.entries.set(p.id, entry);
      if (entry.toldAt === null) {
        const waited = now - entry.since >= (p.waitSeconds ?? 0) * 1000;
        if (entry.seen >= this.confirm && waited) out.started.push(p);
      } else if (now - entry.toldAt >= (p.urgent ? this.repeatMs : this.quietRepeatMs)) {
        out.lasting.push(p);
      }
    }
    // What could not be looked at is not over: the counts, or everything while the API is away.
    const unseen = (id) =>
      present.has('site_down') ||
      (present.has('not_ready') && id !== 'site_down') ||
      (present.has('metrics') && COUNTED.has(id));
    for (const [id, entry] of this.entries) {
      if (present.has(id) || unseen(id)) continue;
      if (entry.toldAt !== null) out.over.push(entry.problem);
      else this.entries.delete(id);
    }
    return out;
  }

  /** The checks a person was told about that are neither over nor in this message. */
  stillOpen(update) {
    const named = new Set([...update.started, ...update.lasting, ...update.over].map((p) => p.id));
    return [...this.entries]
      .filter(([id, e]) => e.toldAt !== null && !named.has(id))
      .map(([id]) => id);
  }

  /** Call only after the message was delivered, so a lost message is sent again. */
  told(update, now) {
    for (const p of [...update.started, ...update.lasting]) {
      const entry = this.entries.get(p.id);
      if (entry) entry.toldAt = now;
    }
    for (const p of update.over) this.entries.delete(p.id);
  }
}

/**
 * One message: a first line that says how bad it is, then a line for each problem. `stillOpen` names
 * the others that go on (`AlertBook.stillOpen`), so that one that ends is not taken for all of them.
 */
export function composeMessage(name, { started = [], lasting = [], over = [] }, stillOpen = []) {
  const open = [...started, ...lasting];
  const urgent = open.some((p) => p.urgent);
  const state =
    open.length > 0
      ? urgent
        ? 'URGENT, someone must look now'
        : 'needs a look today'
      : stillOpen.length > 0
        ? `better, ${stillOpen.length} still open`
        : 'back to normal';
  const title = `${name}: ${state}`;
  const lines = [
    ...started.map((p) => `- ${p.what}.\n  First step: ${p.first} (alerts.md: ${p.id})`),
    ...lasting.map((p) => `- Still: ${p.what}.\n  First step: ${p.first} (alerts.md: ${p.id})`),
    ...over.map((p) => `- Over: ${p.over ?? p.what}.`),
    ...(over.length > 0 && stillOpen.length > 0
      ? [`- Not over yet (alerts.md): ${stillOpen.join(', ')}.`]
      : []),
  ];
  return { title, text: [title, ...lines].join('\n') };
}

async function sendWebhook(url, format, message) {
  const [type, body] =
    format === 'plain'
      ? ['text/plain; charset=utf-8', message.text]
      : ['application/json', JSON.stringify({ [format]: message.text })];
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': type },
    body,
    signal: AbortSignal.timeout(20_000),
  });
  await response.arrayBuffer();
  if (!response.ok) throw new Error(`the webhook answered ${response.status}`);
}

const ADDRESS = /^[^\s<>"(),:;@\\]+@[^\s<>"(),:;@\\]+$/;
const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]']);

/** Sends one plain message over SMTP; the connection is always encrypted beyond this machine. */
export async function sendMail({ smtpUrl, from, to }, message, now = new Date()) {
  const url = new URL(smtpUrl);
  const recipients = to
    .split(',')
    .map((a) => a.trim())
    .filter(Boolean);
  for (const address of [from, ...recipients]) {
    if (!ADDRESS.test(address))
      throw new Error('ALERT_EMAIL_FROM or ALERT_EMAIL_TO is not an address');
  }
  if (!['smtp:', 'smtps:'].includes(url.protocol)) {
    throw new Error('ALERT_SMTP_URL must start with smtps:// or smtp://');
  }
  const host = url.hostname.replace(/^\[|\]$/g, '');
  const secure = { host, servername: net.isIP(host) ? undefined : host };
  const port = Number(url.port || (url.protocol === 'smtps:' ? 465 : 587));
  let socket =
    url.protocol === 'smtps:' ? tls.connect({ ...secure, port }) : net.connect({ host, port });
  let buffer = '';
  let wake = () => undefined;
  let failure = null;
  const listen = (s) => {
    s.setTimeout(20_000, () => s.destroy(new Error('the mail server did not answer in time')));
    s.on('data', (chunk) => {
      buffer += chunk;
      wake();
    });
    s.on('error', (error) => {
      failure = error;
      wake();
    });
    s.on('close', () => {
      failure ??= new Error('the mail server closed the connection');
      wake();
    });
  };
  listen(socket);
  const reply = async (expected) => {
    for (;;) {
      const complete = /^(?:\d{3}-.*\r?\n)*(\d{3})(?: .*)?\r?\n/.exec(buffer);
      if (complete) {
        buffer = buffer.slice(complete[0].length);
        if (!expected.includes(Number(complete[1]))) {
          // The code only: the text may repeat what was sent.
          throw new Error(`the mail server answered ${complete[1]}`);
        }
        return complete[0];
      }
      if (failure) throw failure;
      await new Promise((resolve) => (wake = resolve));
    }
  };
  const say = async (line, expected) => {
    socket.write(`${line}\r\n`);
    return reply(expected);
  };
  try {
    await reply([220]);
    let offers = await say(`EHLO ${hostname()}`, [250]);
    if (url.protocol === 'smtp:' && !LOOPBACK.has(url.hostname)) {
      if (!/STARTTLS/i.test(offers)) throw new Error('the mail server offers no encryption');
      await say('STARTTLS', [220]);
      socket.removeAllListeners();
      socket = tls.connect({ ...secure, socket });
      listen(socket);
      offers = await say(`EHLO ${hostname()}`, [250]);
    }
    if (url.username) {
      const user = decodeURIComponent(url.username);
      const password = decodeURIComponent(url.password);
      await say(`AUTH PLAIN ${Buffer.from(`\0${user}\0${password}`).toString('base64')}`, [235]);
    }
    await say(`MAIL FROM:<${from}>`, [250]);
    for (const address of recipients) await say(`RCPT TO:<${address}>`, [250, 251]);
    await say('DATA', [354]);
    const subject = `=?utf-8?B?${Buffer.from(message.title).toString('base64')}?=`;
    const body = Buffer.from(message.text).toString('base64').replace(/.{76}/g, '$&\r\n');
    await say(
      [
        `From: ${from}`,
        `To: ${recipients.join(', ')}`,
        `Subject: ${subject}`,
        `Date: ${now.toUTCString().replace('GMT', '+0000')}`,
        `Message-ID: <${now.getTime()}.${Math.random().toString(36).slice(2)}@${from.split('@')[1]}>`,
        'MIME-Version: 1.0',
        'Content-Type: text/plain; charset=utf-8',
        'Content-Transfer-Encoding: base64',
        '',
        body,
        '.',
      ].join('\r\n'),
      [250],
    );
    socket.write('QUIT\r\n');
  } finally {
    socket.removeAllListeners('close');
    socket.on('error', () => undefined);
    socket.end();
  }
}

export function readSettings(env) {
  if (!env.WATCH_URL) throw new Error('WATCH_URL is required: https://<site>/v1/ready');
  const format = env.ALERT_WEBHOOK_FORMAT || 'text';
  if (!['text', 'content', 'plain'].includes(format)) {
    throw new Error('ALERT_WEBHOOK_FORMAT must be text, content or plain');
  }
  const mail = [env.ALERT_SMTP_URL, env.ALERT_EMAIL_FROM, env.ALERT_EMAIL_TO];
  if (mail.some(Boolean) && !mail.every(Boolean)) {
    throw new Error('mail needs all of ALERT_SMTP_URL, ALERT_EMAIL_FROM and ALERT_EMAIL_TO');
  }
  return {
    url: env.WATCH_URL,
    appUrl: env.CUSTOMER_WEB === 'off' ? '' : env.WATCH_APP_URL || '',
    name: env.WATCH_NAME || new URL(env.WATCH_URL).hostname,
    metricsUrl: env.WATCH_METRICS_URL || '',
    metricsToken: env.METRICS_TOKEN || '',
    everySeconds: Math.max(10, Number(env.WATCH_EVERY_SECONDS) || 60),
    webhookUrl: env.ALERT_WEBHOOK_URL || '',
    webhookFormat: format,
    mail: env.ALERT_SMTP_URL
      ? { smtpUrl: env.ALERT_SMTP_URL, from: env.ALERT_EMAIL_FROM, to: env.ALERT_EMAIL_TO }
      : null,
  };
}

function log(level, message, extra = {}) {
  console.error(
    JSON.stringify({ at: new Date().toISOString(), level, context: 'Watch', message, ...extra }),
  );
}

/** Sends to every destination; true when at least one took it, so one broken channel is not all. */
export async function deliver(settings, message, wait = sleep) {
  const channels = [
    ...(settings.webhookUrl
      ? [['webhook', () => sendWebhook(settings.webhookUrl, settings.webhookFormat, message)]]
      : []),
    ...(settings.mail ? [['mail', () => sendMail(settings.mail, message)]] : []),
  ];
  let delivered = false;
  for (const [channel, send] of channels) {
    for (let attempt = 1; ; attempt += 1) {
      try {
        await send();
        delivered = true;
        break;
      } catch (error) {
        log('error', `an alert could not be sent by ${channel}`, { attempt, error: cause(error) });
        if (attempt >= 3) break;
        await wait(attempt * 2_000);
      }
    }
  }
  return delivered;
}

async function watchForever(settings) {
  const book = new AlertBook();
  const reports = new FailureReports();
  let warnedAt = 0;
  for (const signal of ['SIGTERM', 'SIGINT']) process.on(signal, () => process.exit(0));
  log('info', `watching ${settings.url}`, {
    app: settings.appUrl || false,
    webhook: Boolean(settings.webhookUrl),
    mail: Boolean(settings.mail),
    counts: Boolean(settings.metricsToken),
  });
  for (;;) {
    const now = Date.now();
    if (!settings.webhookUrl && !settings.mail && now - warnedAt >= 3_600_000) {
      warnedAt = now;
      log('error', 'ALERTS REACH NOBODY: set ALERT_WEBHOOK_URL, or ALERT_SMTP_URL and addresses');
    }
    const found = await look(settings, now, reports);
    const update = book.update(found, now);
    if (update.started.length + update.lasting.length + update.over.length > 0) {
      const message = composeMessage(settings.name, update, book.stillOpen(update));
      log(update.started.length + update.lasting.length > 0 ? 'error' : 'info', message.text);
      if (await deliver(settings, message)) book.told(update, now);
    }
    writeFileSync(HEARTBEAT_FILE, new Date().toISOString());
    await sleep(settings.everySeconds * 1000);
  }
}

/**
 * One look, for a schedule outside the server. It remembers nothing between two looks, so it tells
 * only what is urgent; the watch on the server tells the rest, once a day.
 */
async function watchOnce(settings) {
  let told = [];
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    // A release under way is not a problem for a single look.
    told = (await look(settings)).filter((p) => p.urgent && !p.waitSeconds);
    if (told.length === 0) {
      log('info', 'nothing urgent is wrong');
      return;
    }
    if (attempt < 3) await sleep(20_000);
  }
  const message = composeMessage(settings.name, { started: told });
  console.error(message.text);
  await deliver(settings, message);
  process.exitCode = 1;
}

async function main() {
  const settings = readSettings(process.env);
  if (process.argv.includes('--test')) {
    if (!settings.webhookUrl && !settings.mail) {
      throw new Error('no destination: set ALERT_WEBHOOK_URL, or ALERT_SMTP_URL and addresses');
    }
    const title = `${settings.name}: test message, nothing is wrong`;
    const ok = await deliver(settings, {
      title,
      text: `${title}\nAlerts from the health watch will arrive here.`,
    });
    log(ok ? 'info' : 'error', ok ? 'the test message was sent' : 'the test message was not sent');
    process.exitCode = ok ? 0 : 1;
  } else if (process.argv.includes('--once')) await watchOnce(settings);
  else await watchForever(settings);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  main().catch((error) => {
    log('error', cause(error));
    process.exit(2);
  });
}
