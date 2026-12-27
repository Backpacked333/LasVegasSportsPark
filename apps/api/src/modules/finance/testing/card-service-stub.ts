import { createHmac } from 'node:crypto';
import {
  createServer,
  type IncomingHttpHeaders,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from 'node:http';
import type { AddressInfo } from 'node:net';

/**
 * A card processor on 127.0.0.1 that behaves as the documented one does (§5.2), for the adapter's
 * contract tests, the webhook tests and the hosted-page flow in a browser. Nothing here can reach
 * the real service, and every id, key and card is made up. What it follows:
 *
 * - objects and parameters: https://docs.stripe.com/api/checkout/sessions,
 *   https://docs.stripe.com/api/payment_intents, https://docs.stripe.com/api/refunds,
 *   https://docs.stripe.com/api/payment_methods, https://docs.stripe.com/api/disputes. A parameter
 *   the documentation does not name for a request is refused, as the service does.
 * - idempotency keys (https://docs.stripe.com/api/idempotent_requests): the first answer is kept
 *   and replayed; the same key with other parameters is refused.
 * - errors (https://docs.stripe.com/api/errors) and expandable fields
 *   (https://docs.stripe.com/api/expanding_objects).
 * - signed events (https://docs.stripe.com/webhooks#verify-manually).
 */
export type Json = Record<string, unknown>;

export interface CardServiceRequest {
  method: string;
  path: string;
  query: Json;
  headers: IncomingHttpHeaders;
  form: Json;
}

/** What happens to the next request instead of the ordinary answer. */
export type CardServiceFault =
  /** Take the request, do nothing and never answer. */
  | 'hang'
  /** Break the connection before anything is done. */
  | 'drop'
  /** Do what was asked, then never answer: the caller cannot know. */
  | 'done_but_silent'
  /** Do what was asked, then break the connection. */
  | 'done_but_dropped'
  | { status: number; body?: unknown; headers?: Record<string, string>; raw?: string };

/** The card a customer enters on the hosted page, or has saved. */
export type StubCard = 'good' | 'declined' | 'asks_bank';
const CARDS: Record<StubCard, { brand: string; last4: string }> = {
  good: { brand: 'visa', last4: '4242' },
  declined: { brand: 'visa', last4: '0002' },
  asks_bank: { brand: 'mastercard', last4: '3155' },
};

export const STUB_SECRET_KEY = `sk_test_${'1'.repeat(16)}`;
export const STUB_PUBLISHABLE_KEY = `pk_test_${'1'.repeat(16)}`;
export const STUB_WEBHOOK_SECRET = `whsec_${'1'.repeat(24)}`;

const SESSION_PARAMETERS = new Set([
  'mode',
  'client_reference_id',
  'allowed_payment_method_types',
  'line_items',
  'success_url',
  'cancel_url',
  'expires_at',
  'metadata',
  'payment_intent_data',
  'setup_intent_data',
  'customer',
  'currency',
]);
const INTENT_PARAMETERS = new Set([
  'amount',
  'currency',
  'customer',
  'payment_method',
  'allowed_payment_method_types',
  'confirm',
  'off_session',
  'return_url',
  'metadata',
  'expand',
]);
const REFUND_PARAMETERS = new Set(['payment_intent', 'amount', 'metadata']);

/** An answer that is an error of the service. */
class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly error: Json,
    /** Refused before it ran: such an answer is not kept for its idempotency key. */
    readonly beforeRunning = false,
  ) {
    super(String(error['message'] ?? error['code']));
  }
}

const invalid = (message: string, extra: Json = {}): ApiError =>
  new ApiError(400, { type: 'invalid_request_error', message, ...extra }, true);

export class CardServiceStub {
  readonly requests: CardServiceRequest[] = [];
  readonly sessions = new Map<string, Json>();
  readonly intents = new Map<string, Json>();
  readonly charges = new Map<string, Json>();
  readonly bookings = new Map<string, Json>();
  readonly refunds = new Map<string, Json>();
  readonly customers = new Map<string, Json>();
  readonly methods = new Map<string, Json>();
  readonly setups = new Map<string, Json>();
  readonly disputes = new Map<string, Json>();
  /** The service books a charge and its fee a little after the capture when this is on. */
  bookFeesLate = false;
  /** The stub's clock: tests move it with the application's. */
  now: () => Date = () => new Date();
  /** Where signed events are posted when a customer uses a page in a browser; null posts none. */
  webhookUrl: string | null = null;
  private readonly faults: CardServiceFault[] = [];
  private readonly kept = new Map<string, { asked: string; status: number; body: unknown }>();
  private readonly held = new Set<ServerResponse>();
  private counter = 0;

  private constructor(
    private readonly server: Server,
    readonly url: string,
  ) {}

  static async start(port = 0): Promise<CardServiceStub> {
    let stub: CardServiceStub | null = null;
    const server = createServer((req, res) => {
      void stub?.handle(req, res).catch((error: unknown) => {
        res.writeHead(500, { 'content-type': 'text/plain' });
        res.end(String(error));
      });
    });
    await new Promise<void>((resolve) => server.listen(port, '127.0.0.1', resolve));
    const address = server.address() as AddressInfo;
    stub = new CardServiceStub(server, `http://127.0.0.1:${address.port}`);
    return stub;
  }

  async stop(): Promise<void> {
    for (const res of this.held) res.destroy();
    this.server.closeAllConnections();
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }

  /** What becomes of the next requests, in order. */
  next(...faults: CardServiceFault[]): void {
    this.faults.push(...faults);
  }

  /** Requests of one kind so far (`POST /v1/refunds`). */
  asked(method: string, path: string): CardServiceRequest[] {
    return this.requests.filter((r) => r.method === method && r.path === path);
  }

  /** How many payments really took money. */
  captured(): Json[] {
    return [...this.intents.values()].filter((i) => i['status'] === 'succeeded');
  }

  // -------------------------------------------------------------------------------------------
  // What a customer, a bank or the passing of time does
  // -------------------------------------------------------------------------------------------

  /** The customer enters a card on the hosted page. A declined one leaves the page open. */
  payOnPage(sessionId: string, card: StubCard = 'good'): 'paid' | 'declined' | 'closed' {
    const session = this.one(this.sessions, sessionId);
    this.expireIfDue(session);
    if (session['status'] !== 'open') return 'closed';
    if (session['mode'] === 'setup') {
      if (card === 'declined') return 'declined';
      const method = this.attach(card, String(session['customer']));
      const setup = {
        id: this.id('seti'),
        object: 'setup_intent',
        status: 'succeeded',
        customer: session['customer'],
        payment_method: method['id'],
        metadata: session['metadata'],
      };
      this.setups.set(setup.id, setup);
      Object.assign(session, { status: 'complete', setup_intent: setup.id, url: null });
      return 'paid';
    }
    const hidden = session['_intent_data'] as Json;
    let intent = session['payment_intent']
      ? this.one(this.intents, String(session['payment_intent']))
      : null;
    if (!intent) {
      intent = this.newIntent({
        amount: session['amount_total'],
        currency: session['currency'],
        metadata: (hidden['metadata'] as Json | undefined) ?? {},
      });
      session['payment_intent'] = intent['id'];
    }
    if (card === 'declined') {
      this.refuse(intent, 'card_declined', 'generic_decline');
      return 'declined';
    }
    this.capture(intent);
    Object.assign(session, { status: 'complete', payment_status: 'paid', url: null });
    return 'paid';
  }

  /** The page ran out of time (the service then says so with an event). */
  expirePage(sessionId: string): void {
    const session = this.one(this.sessions, sessionId);
    if (session['status'] === 'open') Object.assign(session, { status: 'expired', url: null });
  }

  /** The customer answers their bank about a payment that waits for it. */
  answerBank(intentId: string, outcome: 'confirmed' | 'refused'): void {
    const intent = this.one(this.intents, intentId);
    if (intent['status'] !== 'requires_action') throw new Error(`${intentId} waits for nobody`);
    intent['next_action'] = null;
    if (outcome === 'confirmed') this.capture(intent);
    else this.refuse(intent, 'payment_intent_authentication_failure', null);
  }

  /** The service books the money of a captured payment: its fee is known from now on. */
  book(intentId: string): number {
    const intent = this.one(this.intents, intentId);
    const charge = this.one(this.charges, String(intent['latest_charge']));
    if (charge['balance_transaction'] === null) this.bookCharge(charge);
    return Number(this.one(this.bookings, String(charge['balance_transaction']))['fee']);
  }

  saveCardFor(customer: string, card: StubCard): string {
    return String(this.attach(card, customer)['id']);
  }

  settleRefund(refundId: string, outcome: 'succeeded' | 'failed'): void {
    const refund = this.one(this.refunds, refundId);
    refund['status'] = outcome;
    if (outcome === 'failed') refund['failure_reason'] = 'lost_or_stolen_card';
  }

  /** The bank takes a payment back (or only asks: `warning_needs_response`, no money moves). */
  openDispute(intentId: string, options: { inquiry?: boolean; amount?: number } = {}): string {
    const intent = this.one(this.intents, intentId);
    const amount = options.amount ?? Number(intent['amount']);
    const id = this.id('dp');
    this.disputes.set(id, {
      id,
      object: 'dispute',
      amount,
      balance_transactions: options.inquiry ? [] : [this.booking(-amount, 1500, 'adjustment', id)],
      charge: intent['latest_charge'],
      created: this.seconds(),
      currency: intent['currency'],
      evidence_details: { due_by: this.seconds() + 7 * 86_400, has_evidence: false },
      is_charge_refundable: Boolean(options.inquiry),
      livemode: false,
      metadata: {},
      payment_intent: intentId,
      reason: 'fraudulent',
      status: options.inquiry ? 'warning_needs_response' : 'needs_response',
    });
    return id;
  }

  moveDispute(disputeId: string, status: string): void {
    const dispute = this.one(this.disputes, disputeId);
    dispute['status'] = status;
    const moved = dispute['balance_transactions'] as Json[];
    if (status === 'won' && moved.length === 1) {
      moved.push(this.booking(Number(dispute['amount']), 0, 'adjustment', disputeId));
    }
  }

  /**
   * A signed event about an object as it is now: the exact bytes and the header the service would
   * send. `at` is the time it was signed.
   */
  event(
    type: string,
    object: Json,
    options: { id?: string; at?: Date; secret?: string; livemode?: boolean } = {},
  ): { rawBody: string; signature: string; id: string } {
    const id = options.id ?? this.id('evt');
    const at = Math.floor((options.at ?? this.now()).getTime() / 1000);
    const rawBody = JSON.stringify({
      id,
      object: 'event',
      api_version: '2026-12-16.endive',
      created: at,
      data: { object: shown(object) },
      livemode: options.livemode ?? false,
      pending_webhooks: 1,
      request: { id: null, idempotency_key: null },
      type,
    });
    const signed = createHmac('sha256', options.secret ?? STUB_WEBHOOK_SECRET)
      .update(`${at}.${rawBody}`)
      .digest('hex');
    return { rawBody, signature: `t=${at},v1=${signed}`, id };
  }

  // -------------------------------------------------------------------------------------------
  // The service
  // -------------------------------------------------------------------------------------------

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const url = new URL(req.url ?? '/', this.url);
    const request: CardServiceRequest = {
      method: req.method ?? '',
      path: url.pathname,
      query: decodeForm(url.searchParams),
      headers: req.headers,
      form: decodeForm(new URLSearchParams(Buffer.concat(chunks).toString('utf8'))),
    };
    if (request.path.startsWith('/c/pay/')) return this.page(request, res);
    if (request.path.startsWith('/c/bank/')) return this.bankPage(request, res);
    if (request.path === '/favicon.ico') {
      // A browser's own request, which no fault is meant for.
      res.writeHead(204).end();
      return;
    }
    this.requests.push(request);
    const fault = this.faults.shift();
    if (fault === 'hang') {
      this.held.add(res);
      return;
    }
    if (fault === 'drop') {
      res.destroy();
      return;
    }
    if (typeof fault === 'object') {
      res.writeHead(fault.status, { 'content-type': 'application/json', ...fault.headers });
      res.end(fault.raw ?? JSON.stringify(fault.body ?? {}));
      return;
    }
    const answer = this.answer(request);
    if (fault === 'done_but_silent') {
      this.held.add(res);
      return;
    }
    if (fault === 'done_but_dropped') {
      res.destroy();
      return;
    }
    res.writeHead(answer.status, {
      'content-type': 'application/json',
      ...(answer.replayed ? { 'idempotent-replayed': 'true' } : {}),
    });
    res.end(JSON.stringify(answer.body));
  }

  private answer(request: CardServiceRequest): {
    status: number;
    body: unknown;
    replayed?: boolean;
  } {
    if (request.headers.authorization !== `Bearer ${STUB_SECRET_KEY}`) {
      return {
        status: 401,
        body: { error: { type: 'invalid_request_error', message: 'Invalid API Key provided' } },
      };
    }
    const key = request.method === 'POST' ? request.headers['idempotency-key'] : undefined;
    const asked = JSON.stringify([request.path, request.form]);
    const before = typeof key === 'string' ? this.kept.get(key) : undefined;
    if (before) {
      if (before.asked !== asked) {
        return {
          status: 400,
          body: {
            error: {
              type: 'idempotency_error',
              message: 'Keys for idempotent requests can only be used with the same parameters.',
            },
          },
        };
      }
      return { status: before.status, body: before.body, replayed: true };
    }
    let status = 200;
    let body: unknown;
    let keep = true;
    try {
      body = this.run(request);
    } catch (error) {
      if (!(error instanceof ApiError)) throw error;
      status = error.status;
      body = { error: error.error };
      keep = !error.beforeRunning;
    }
    body = JSON.parse(JSON.stringify(body));
    if (typeof key === 'string' && keep) this.kept.set(key, { asked, status, body });
    return { status, body };
  }

  private run(request: CardServiceRequest): unknown {
    const { method, path, form, query } = request;
    const at = `${method} ${path}`;
    const expand = Object.values((method === 'GET' ? query : form)['expand'] ?? {}).map(String);
    if (at === 'POST /v1/checkout/sessions') return this.createSession(form);
    if (at === 'POST /v1/payment_intents') return this.expanded(this.createIntent(form), expand);
    if (at === 'POST /v1/refunds') return this.createRefund(form);
    if (at === 'POST /v1/customers') {
      const id = this.id('cus');
      const customer = { id, object: 'customer', metadata: form['metadata'] ?? {}, name: null };
      this.customers.set(id, customer);
      return customer;
    }
    if (at === 'GET /v1/checkout/sessions') return this.list(this.sessions, query);
    if (at === 'GET /v1/payment_intents') return this.list(this.intents, query);
    if (at === 'GET /v1/refunds') return this.list(this.refunds, query);
    const one =
      /^\/v1\/(checkout\/sessions|payment_intents|refunds|payment_methods)\/([^/]+)$/u.exec(path);
    if (method === 'GET' && one) {
      const from = {
        'checkout/sessions': this.sessions,
        payment_intents: this.intents,
        refunds: this.refunds,
        payment_methods: this.methods,
      }[one[1] as string] as Map<string, Json>;
      const object = this.found(from, decodeURIComponent(one[2] as string));
      if (from === this.sessions) this.expireIfDue(object);
      return this.expanded(object, expand);
    }
    const held = /^\/v1\/customers\/([^/]+)\/payment_methods$/u.exec(path);
    if (method === 'GET' && held) {
      const customer = decodeURIComponent(held[1] as string);
      this.found(this.customers, customer);
      return this.list(
        new Map([...this.methods].filter(([, m]) => m['customer'] === customer)),
        query,
      );
    }
    const act = /^\/v1\/(.+)\/([^/]+)\/(expire|cancel|detach)$/u.exec(path);
    if (method === 'POST' && act) {
      const id = decodeURIComponent(act[2] as string);
      if (act[3] === 'expire') return this.expire(id);
      if (act[3] === 'cancel') return this.cancel(id, form);
      const card = this.found(this.methods, id);
      if (card['customer'] === null) {
        throw new ApiError(400, {
          type: 'invalid_request_error',
          message: 'The payment method you provided is not attached to a customer.',
        });
      }
      card['customer'] = null;
      return card;
    }
    throw new ApiError(404, {
      type: 'invalid_request_error',
      message: `Unrecognized request URL (${at}).`,
    });
  }

  private createSession(form: Json): Json {
    this.refuseUnknown(form, SESSION_PARAMETERS);
    const mode = form['mode'];
    if (mode !== 'payment' && mode !== 'setup') throw invalid('Invalid mode');
    if (!form['success_url']) throw invalid('Missing required param: success_url.');
    const expiresAt = Number(form['expires_at'] ?? this.seconds() + 86_400);
    if (expiresAt < this.seconds() + 30 * 60 || expiresAt > this.seconds() + 86_400) {
      throw invalid(
        'The `expires_at` timestamp must be between 30 minutes and 24 hours from creation.',
      );
    }
    let amount: number | null = null;
    let currency: unknown = null;
    if (mode === 'payment') {
      const lines = Object.values((form['line_items'] as Json | undefined) ?? {}) as Json[];
      if (lines.length === 0) throw invalid('Missing required param: line_items.');
      amount = 0;
      for (const line of lines) {
        const price = line['price_data'] as Json;
        if (!(price['product_data'] as Json | undefined)?.['name']) {
          throw invalid('Missing required param: line_items[0][price_data][product_data][name].');
        }
        amount += Number(price['unit_amount']) * Number(line['quantity']);
        currency = price['currency'];
      }
      if (amount < 50) {
        throw invalid('The Checkout Session total must be at least $0.50.', {
          code: 'amount_too_small',
        });
      }
    } else if (form['line_items'] || form['payment_intent_data']) {
      throw invalid('You can not pass payment parameters in setup mode.');
    }
    if (form['customer']) this.found(this.customers, String(form['customer']));
    const id = this.id('cs_test');
    const session: Json = {
      id,
      object: 'checkout.session',
      amount_subtotal: amount,
      amount_total: amount,
      cancel_url: form['cancel_url'] ?? null,
      client_reference_id: form['client_reference_id'] ?? null,
      created: this.seconds(),
      currency,
      customer: form['customer'] ?? null,
      customer_details: null,
      expires_at: expiresAt,
      livemode: false,
      metadata: form['metadata'] ?? {},
      mode,
      payment_intent: null,
      payment_method_types: ['card'],
      payment_status: mode === 'payment' ? 'unpaid' : 'no_payment_required',
      setup_intent: null,
      status: 'open',
      success_url: form['success_url'],
      ui_mode: 'hosted_page',
      url: `${this.url}/c/pay/${id}`,
      _intent_data: form['payment_intent_data'] ?? {},
      _line: lineName(form),
    };
    this.sessions.set(id, session);
    return session;
  }

  private createIntent(form: Json): Json {
    this.refuseUnknown(form, INTENT_PARAMETERS);
    const amount = Number(form['amount']);
    if (!Number.isInteger(amount) || amount < 50) {
      throw invalid('Amount must be at least $0.50 usd', { code: 'amount_too_small' });
    }
    const customer = String(form['customer']);
    this.found(this.customers, customer);
    const method = this.methods.get(String(form['payment_method']));
    if (!method || method['customer'] !== customer) {
      throw invalid(`No such PaymentMethod: '${String(form['payment_method'])}'`, {
        code: 'resource_missing',
        param: 'payment_method',
      });
    }
    const intent = this.newIntent({
      amount,
      currency: form['currency'],
      customer,
      payment_method: method['id'],
      metadata: (form['metadata'] as Json | undefined) ?? {},
    });
    const card = String(method['_card']) as StubCard;
    if (card === 'declined' || (card === 'asks_bank' && form['off_session'] === 'true')) {
      const code = card === 'declined' ? 'card_declined' : 'authentication_required';
      const why = card === 'declined' ? 'insufficient_funds' : 'authentication_required';
      this.refuse(intent, code, why);
      throw new ApiError(402, {
        type: 'card_error',
        code,
        decline_code: why,
        message: 'Your card was declined.',
        payment_intent: shown(intent),
      });
    }
    if (card === 'asks_bank') {
      Object.assign(intent, {
        status: 'requires_action',
        next_action: {
          type: 'redirect_to_url',
          redirect_to_url: {
            url: `${this.url}/c/bank/${String(intent['id'])}`,
            return_url: form['return_url'] ?? null,
          },
        },
      });
      return intent;
    }
    this.capture(intent);
    return intent;
  }

  private createRefund(form: Json): Json {
    this.refuseUnknown(form, REFUND_PARAMETERS);
    const intent = this.found(this.intents, String(form['payment_intent']));
    if (intent['status'] !== 'succeeded') {
      throw new ApiError(400, {
        type: 'invalid_request_error',
        message: `This PaymentIntent (${String(intent['id'])}) does not have a successful charge to refund.`,
      });
    }
    const already = [...this.refunds.values()]
      .filter((r) => r['payment_intent'] === intent['id'] && r['status'] !== 'failed')
      .reduce((sum, r) => sum + Number(r['amount']), 0);
    const amount = Number(form['amount'] ?? intent['amount']);
    if (already + amount > Number(intent['amount'])) {
      throw new ApiError(400, {
        type: 'invalid_request_error',
        code: already === Number(intent['amount']) ? 'charge_already_refunded' : undefined,
        message: 'Refund amount is greater than unrefunded amount on charge',
      });
    }
    const id = this.id('re');
    const refund: Json = {
      id,
      object: 'refund',
      amount,
      balance_transaction: null,
      charge: intent['latest_charge'],
      created: this.seconds(),
      currency: intent['currency'],
      metadata: form['metadata'] ?? {},
      payment_intent: intent['id'],
      reason: null,
      status: 'succeeded',
    };
    this.refunds.set(id, refund);
    return refund;
  }

  private expire(id: string): Json {
    const session = this.found(this.sessions, id);
    this.expireIfDue(session);
    if (session['status'] !== 'open') {
      throw new ApiError(400, {
        type: 'invalid_request_error',
        message: `Only Checkout Sessions with a status in ["open"] can be expired. This Checkout Session has a status of ${String(session['status'])}.`,
      });
    }
    Object.assign(session, { status: 'expired', url: null });
    return session;
  }

  private cancel(id: string, form: Json): Json {
    const intent = this.found(this.intents, id);
    if (!['requires_action', 'requires_payment_method'].includes(String(intent['status']))) {
      throw new ApiError(400, {
        type: 'invalid_request_error',
        code: 'payment_intent_unexpected_state',
        message: `You cannot cancel this PaymentIntent because it has a status of ${String(intent['status'])}.`,
      });
    }
    Object.assign(intent, {
      status: 'canceled',
      canceled_at: this.seconds(),
      cancellation_reason: form['cancellation_reason'] ?? null,
      next_action: null,
    });
    return intent;
  }

  // -------------------------------------------------------------------------------------------
  // The hosted page, for a person or a browser
  // -------------------------------------------------------------------------------------------

  private async page(request: CardServiceRequest, res: ServerResponse): Promise<void> {
    const id = request.path.slice('/c/pay/'.length);
    const session = this.sessions.get(id);
    if (session) this.expireIfDue(session);
    const html = (main: string) => this.html(res, 'Test card page', main);
    if (!session || session['status'] !== 'open') {
      return html('<h1>This page has expired</h1><p>Nothing was charged here.</p>');
    }
    if (request.method === 'POST') {
      const card = String(request.form['card'] ?? '');
      if (card === 'back') {
        res.writeHead(303, { location: String(session['cancel_url']) });
        res.end();
        return;
      }
      const outcome = this.payOnPage(id, card as StubCard);
      if (outcome === 'paid') {
        await this.post(this.event('checkout.session.completed', session));
        res.writeHead(303, { location: String(session['success_url']) });
        res.end();
        return;
      }
    }
    const refused = request.method === 'POST' ? '<p role="alert">Your card was declined.</p>' : '';
    const amount =
      session['mode'] === 'payment'
        ? `<p id="amount">${(Number(session['amount_total']) / 100).toFixed(2)} ${String(session['currency']).toUpperCase()}</p>`
        : '<p>Save a card</p>';
    html(
      `<h1>Test card page</h1><p>${escapeHtml(String(session['_line'] ?? ''))}</p>${amount}${refused}<form method="post"><button name="card" value="good">Pay with a card that works</button><button name="card" value="declined">Pay with a card that is declined</button>${session['mode'] === 'setup' ? '<button name="card" value="asks_bank">Save a card whose bank asks</button>' : ''}<button name="card" value="back">Go back</button></form>`,
    );
  }

  /** The bank's own page for a payment that waits for its customer. */
  private async bankPage(request: CardServiceRequest, res: ServerResponse): Promise<void> {
    const intent = this.intents.get(request.path.slice('/c/bank/'.length));
    const html = (main: string) => this.html(res, 'Test bank page', main);
    if (intent?.['status'] !== 'requires_action') {
      return html('<h1>Nothing to confirm</h1><p>This payment does not wait for you.</p>');
    }
    if (request.method === 'POST') {
      const confirmed = request.form['answer'] === 'confirm';
      const back = ((intent['next_action'] as Json)['redirect_to_url'] as Json)['return_url'];
      this.answerBank(String(intent['id']), confirmed ? 'confirmed' : 'refused');
      await this.post(
        this.event(
          confirmed ? 'payment_intent.succeeded' : 'payment_intent.payment_failed',
          intent,
        ),
      );
      res.writeHead(303, { location: String(back) });
      res.end();
      return;
    }
    html(
      '<h1>Test bank page</h1><form method="post"><button name="answer" value="confirm">Yes, it was me</button><button name="answer" value="refuse">No, refuse it</button></form>',
    );
  }

  private html(res: ServerResponse, title: string, main: string): void {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(
      `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${title}</title></head><body><main>${main}</main></body></html>`,
    );
  }

  private async post(event: { rawBody: string; signature: string }): Promise<void> {
    if (!this.webhookUrl) return;
    await fetch(this.webhookUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'stripe-signature': event.signature },
      body: event.rawBody,
    });
  }

  // -------------------------------------------------------------------------------------------
  // Objects
  // -------------------------------------------------------------------------------------------

  private newIntent(fields: Json): Json {
    const id = this.id('pi');
    const intent: Json = {
      id,
      object: 'payment_intent',
      amount_received: 0,
      canceled_at: null,
      cancellation_reason: null,
      client_secret: `${id}_secret_stub`,
      created: this.seconds(),
      customer: null,
      last_payment_error: null,
      latest_charge: null,
      livemode: false,
      next_action: null,
      payment_method: null,
      payment_method_types: ['card'],
      status: 'requires_payment_method',
      ...fields,
    };
    this.intents.set(id, intent);
    return intent;
  }

  private capture(intent: Json): void {
    const charge: Json = {
      id: this.id('ch'),
      object: 'charge',
      amount: intent['amount'],
      balance_transaction: null,
      currency: intent['currency'],
      payment_intent: intent['id'],
      status: 'succeeded',
    };
    this.charges.set(String(charge['id']), charge);
    if (!this.bookFeesLate) this.bookCharge(charge);
    Object.assign(intent, {
      status: 'succeeded',
      amount_received: intent['amount'],
      latest_charge: charge['id'],
      last_payment_error: null,
    });
  }

  private bookCharge(charge: Json): void {
    const amount = Number(charge['amount']);
    const booked = this.booking(
      amount,
      Math.round(amount * 0.029) + 30,
      'charge',
      String(charge['id']),
    );
    charge['balance_transaction'] = booked['id'];
  }

  private booking(amount: number, fee: number, type: string, source: string): Json {
    const id = this.id('txn');
    const booked: Json = {
      id,
      object: 'balance_transaction',
      amount,
      created: this.seconds(),
      currency: 'usd',
      fee,
      net: amount - fee,
      source,
      status: 'pending',
      type,
    };
    this.bookings.set(id, booked);
    return booked;
  }

  private refuse(intent: Json, code: string, declineCode: string | null): void {
    Object.assign(intent, {
      status: 'requires_payment_method',
      last_payment_error: {
        type: 'card_error',
        code,
        ...(declineCode ? { decline_code: declineCode } : {}),
        message: 'Your card was declined.',
      },
    });
  }

  private attach(card: StubCard, customer: string): Json {
    const id = this.id('pm');
    const method: Json = {
      id,
      object: 'payment_method',
      card: { ...CARDS[card], exp_month: 12, exp_year: 2031, funding: 'credit' },
      created: this.seconds(),
      customer,
      livemode: false,
      metadata: {},
      type: 'card',
      _card: card,
    };
    this.methods.set(id, method);
    return method;
  }

  private expireIfDue(session: Json): void {
    if (session['status'] === 'open' && Number(session['expires_at']) <= this.seconds()) {
      Object.assign(session, { status: 'expired', url: null });
    }
  }

  private expanded(object: Json, paths: string[]): Json {
    const copy: Json = { ...shown(object) };
    const sources: Record<string, Map<string, Json>> = {
      payment_intent: this.intents,
      setup_intent: this.setups,
      latest_charge: this.charges,
      balance_transaction: this.bookings,
      payment_method: this.methods,
    };
    const byFirst = new Map<string, string[]>();
    for (const path of paths) {
      const [first = '', ...rest] = path.split('.');
      byFirst.set(first, [...(byFirst.get(first) ?? []), ...(rest.length ? [rest.join('.')] : [])]);
    }
    for (const [field, rest] of byFirst) {
      const id = copy[field];
      const target = typeof id === 'string' ? sources[field]?.get(id) : undefined;
      if (target) copy[field] = this.expanded(target, rest);
    }
    return copy;
  }

  /** Newest first, as the service lists. */
  private list(from: Map<string, Json>, query: Json): Json {
    const created = (query['created'] ?? {}) as Json;
    let items = [...from.values()].reverse().filter((item) => {
      const at = Number(item['created']);
      return (
        (created['gte'] === undefined || at >= Number(created['gte'])) &&
        (created['lte'] === undefined || at <= Number(created['lte'])) &&
        (query['payment_intent'] === undefined ||
          item['payment_intent'] === query['payment_intent']) &&
        (query['type'] === undefined || item['type'] === query['type'])
      );
    });
    if (query['starting_after'] !== undefined) {
      const index = items.findIndex((item) => item['id'] === query['starting_after']);
      items = items.slice(index + 1);
    }
    const limit = Number(query['limit'] ?? 10);
    if (limit > 100) throw invalid('This value must be less than or equal to 100.');
    return {
      object: 'list',
      data: items.slice(0, limit).map((item) => shown(item)),
      has_more: items.length > limit,
    };
  }

  private refuseUnknown(form: Json, known: Set<string>): void {
    for (const name of Object.keys(form)) {
      if (!known.has(name)) {
        throw invalid(`Received unknown parameter: ${name}`, {
          code: 'parameter_unknown',
          param: name,
        });
      }
    }
  }

  private one(from: Map<string, Json>, id: string): Json {
    const object = from.get(id);
    if (!object) throw new Error(`the stub holds no ${id}`);
    return object;
  }

  private found(from: Map<string, Json>, id: string): Json {
    const object = from.get(id);
    if (!object) {
      throw new ApiError(404, {
        type: 'invalid_request_error',
        code: 'resource_missing',
        message: `No such object: '${id}'`,
      });
    }
    return object;
  }

  private id(kind: string): string {
    this.counter += 1;
    return `${kind}_stub${String(this.counter).padStart(6, '0')}`;
  }

  private seconds(): number {
    return Math.floor(this.now().getTime() / 1000);
  }
}

/** An object as the service shows it: the stub's own notes (`_…`) stay inside. */
function shown(object: Json): Json {
  return Object.fromEntries(Object.entries(object).filter(([key]) => !key.startsWith('_')));
}

/** `a[b][0]=1` as `{ a: { b: { 0: '1' } } }`: the form encoding the service reads. */
export function decodeForm(params: URLSearchParams): Json {
  const out: Json = {};
  for (const [name, value] of params) {
    const keys = [...name.matchAll(/[^[\]]+/gu)].map((m) => m[0]);
    let into = out;
    keys.forEach((key, i) => {
      if (i === keys.length - 1) into[key] = value;
      else into = (into[key] ??= {}) as Json;
    });
  }
  return out;
}

function lineName(form: Json): string | null {
  const [line] = Object.values((form['line_items'] as Json | undefined) ?? {}) as Json[];
  const product = (line?.['price_data'] as Json | undefined)?.['product_data'] as Json | undefined;
  return typeof product?.['name'] === 'string' ? product['name'] : null;
}

function escapeHtml(text: string): string {
  return text.replace(/[&<>"]/gu, (c) => `&#${c.charCodeAt(0)};`);
}
