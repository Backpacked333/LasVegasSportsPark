import { newId } from '@sportspark/contracts';
import { json } from '@sportspark/db';
import { sql } from 'kysely';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { Logger } from '@nestjs/common';
import type { TestApp } from '../../../testing';
import { STRIPE_WEBHOOK_TOLERANCE_SECONDS } from '../providers/stripe-payment.provider';
import {
  CardServiceStub,
  STUB_PUBLISHABLE_KEY,
  STUB_SECRET_KEY,
  STUB_WEBHOOK_SECRET,
  type Json,
} from '../testing/card-service-stub';
import { createObligationFixture } from '../testing/finance-fixtures';
import {
  adult,
  basketFor,
  drain,
  financeTestApp,
  MINUTE,
  offering,
  post,
  processInbox,
  quoteFor,
  staff,
  worker,
  type Actor,
} from './support';

/**
 * The real card adapter inside the application (§5.2, §4.11; DEC-019 pending), against a stub on
 * 127.0.0.1 that behaves as the documented service does: the whole way from the card page to the
 * receipt, and every kind of webhook. Nothing here can reach the service.
 */
describe('§5.2: card payments through the real adapter', () => {
  let stub: CardServiceStub;
  let t: TestApp;
  let parent: Actor;
  let desk: Actor;
  let finance: Actor;

  const env = (): NodeJS.ProcessEnv => ({
    PAYMENT_PROVIDER: 'stripe',
    PROVIDER_DECISIONS: 'payments=DEC-019',
    PAYMENT_SECRET_KEY: STUB_SECRET_KEY,
    PAYMENT_WEBHOOK_SECRET: STUB_WEBHOOK_SECRET,
    PAYMENT_PUBLISHABLE_KEY: STUB_PUBLISHABLE_KEY,
    PAYMENT_API_URL: stub.url,
    PAYMENT_PAGE_ORIGIN: stub.url,
    PAYMENT_CALL_TIMEOUT_MS: '400',
    PUBLIC_LINK_BASE_URL: 'https://api.fields.example.test',
  });

  beforeAll(async () => {
    stub = await CardServiceStub.start();
    t = await financeTestApp({ env: env(), capabilities: ['saved_payment_methods'] });
    stub.now = () => t.clock.now();
    desk = await staff(t, ['front_desk']);
    finance = await staff(t, ['finance_operator']);
  });
  afterAll(async () => {
    await t?.close();
    await stub?.stop();
  });
  beforeEach(async () => {
    parent = await adult(t);
    stub.bookFeesLate = false;
  });

  const send = (event: { rawBody: string; signature?: string }, provider = 'stripe') => {
    const request = t.http
      .post(`/v1/webhooks/payments/${provider}`)
      .set('content-type', 'application/json');
    if (event.signature) request.set('stripe-signature', event.signature);
    return request.send(event.rawBody);
  };
  /** The service reports an object as it is now, and the inbox applies it. */
  async function told(type: string, object: Json | undefined) {
    const event = stub.event(type, object as Json);
    const res = await send(event);
    expect(res.status, JSON.stringify(res.body)).toBe(202);
    await processInbox(t);
    return { event, body: res.body as { inboxEventId: string | null; duplicate: boolean } };
  }
  const read = async (path: string, actor: Actor = parent) =>
    (await t.http.get(path).set(actor.header)).body;
  const fee = (amountMinor: number, actor = parent) =>
    createObligationFixture(t, { debtorPersonId: actor.personId, amountMinor });
  async function pageFor(amountMinor: number) {
    const obligationId = await fee(amountMinor);
    const res = await post(t, `/v1/obligations/${obligationId}/payments`, parent.header, {
      cardPage: true,
    });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(res.body.payment.status).toBe('action_required');
    const paymentId = res.body.payment.id as string;
    return { obligationId, paymentId, session: sessionOf(paymentId) };
  }
  const sessionOf = (paymentId: string) =>
    [...stub.sessions.values()].find((s) => s['client_reference_id'] === paymentId) as Json & {
      id: string;
    };
  async function savedCard(card: 'good' | 'declined' | 'asks_bank' = 'good'): Promise<string> {
    const added = await post(t, '/v1/me/payment-methods', parent.header, { cardPage: true });
    expect(added.status, JSON.stringify(added.body)).toBe(201);
    const id = added.body.id as string;
    const page = sessionOf(id);
    expect(added.body.actionRequired.url).toBe(page['url']);
    stub.payOnPage(page.id, 'good');
    const saved = await post(t, `/v1/me/payment-methods/${id}/check`, parent.header);
    expect(saved.body).toMatchObject({ status: 'active', brand: 'visa', last4: '4242' });
    const method = [...stub.methods.values()].at(-1) as Json;
    method['_card'] = card;
    return id;
  }

  it('§5.2, DEC-019: the adapter needs its decision recorded in every environment', async () => {
    await expect(
      financeTestApp({ env: { ...env(), PROVIDER_DECISIONS: undefined } }),
    ).rejects.toThrow(/gate payments.*DEC-019/u);
  }, 60_000);

  it('SPK-PAY-007 §4.14: the apps are told to use the page, a registration is paid on it, and the webhook finishes it with the fee read afterwards', async () => {
    const configuration = await t.http.get('/v1/payment-configuration');
    expect(configuration.body).toEqual({
      cards: {
        accepted: true,
        entry: 'hosted_page',
        publishableKey: STUB_PUBLISHABLE_KEY,
        pageOrigin: stub.url,
      },
    });
    const setup = await offering(t, { basePriceMinor: 14_000 });
    const { basketId } = await basketFor(t, parent, [setup]);
    const quote = await quoteFor(t, parent, basketId);
    const started = await post(t, '/v1/registration-checkouts', parent.header, {
      quoteId: quote.id,
      payment: { method: 'card_page' },
    });
    expect(started.status, JSON.stringify(started.body)).toBe(201);
    const { payment } = started.body;
    const session = sessionOf(payment.id as string);
    expect(payment.actionRequired).toEqual({
      type: 'hosted_page',
      url: session['url'],
      expiresAt: expect.any(String),
    });
    expect(session['amount_total']).toBe(14_000);

    stub.payOnPage(session.id);
    await told('checkout.session.completed', session);
    const done = await read(`/v1/registration-checkouts/${started.body.id as string}`);
    expect(done).toMatchObject({
      status: 'completed',
      payment: { status: 'succeeded', providerReference: session.id, actionRequired: null },
      receipt: { amountMinor: 14_000 },
    });
    expect(
      stub
        .asked('POST', '/v1/checkout/sessions')
        .filter((r) => r.form['client_reference_id'] === payment.id),
    ).toHaveLength(1);
    // The event names no fee; it is read from the service and booked once.
    expect((await worker(t).runOnce()).feesRecorded).toBe(1);
    const row = await t.db
      .selectFrom('payment_attempts')
      .select(['processor_fee_minor', 'charge_reference'])
      .where('id', '=', payment.id)
      .executeTakeFirstOrThrow();
    expect(row).toEqual({
      processor_fee_minor: 436,
      charge_reference: session['payment_intent'],
    });

    // The refund names the payment behind the page.
    const refund = await post(t, `/v1/payments/${payment.id as string}/refunds`, finance.header, {
      amountMinor: 14_000,
      reason: 'The program was canceled',
    });
    expect(refund.status, JSON.stringify(refund.body)).toBe(201);
    await worker(t).runOnce();
    const [made] = [...stub.refunds.values()];
    expect(made).toMatchObject({ payment_intent: session['payment_intent'], amount: 14_000 });
    await told('refund.updated', made);
    expect((await read(`/v1/refunds/${refund.body.id as string}`, finance)).status).toBe(
      'succeeded',
    );
  });

  it('§4.11: a wrong, missing or old signature is refused with 401 and nothing is recorded', async () => {
    const { session, paymentId } = await pageFor(2_000);
    stub.payOnPage(session.id);
    const good = stub.event('checkout.session.completed', session);
    const count = async () => (await t.db.selectFrom('inbox_events').select('id').execute()).length;
    const before = await count();
    const old = stub.event('checkout.session.completed', session, {
      at: new Date(t.clock.now().getTime() - (STRIPE_WEBHOOK_TOLERANCE_SECONDS + 1) * 1000),
    });
    for (const event of [
      { rawBody: good.rawBody },
      { ...good, signature: good.signature.replace(/v1=./u, 'v1=x') },
      { ...good, rawBody: good.rawBody.replace('2000', '2001') },
      stub.event('checkout.session.completed', session, { secret: 'whsec_someone_else' }),
      old,
    ]) {
      const res = await send(event);
      expect(res.status).toBe(401);
    }
    expect(await count()).toBe(before);
    expect((await read(`/v1/payments/${paymentId}`)).status).toBe('action_required');
    // A signature close to the limit is still taken.
    const late = stub.event('checkout.session.completed', session, {
      at: new Date(t.clock.now().getTime() - (STRIPE_WEBHOOK_TOLERANCE_SECONDS - 5) * 1000),
    });
    expect((await send(late)).status).toBe(202);
    await processInbox(t);
    expect((await read(`/v1/payments/${paymentId}`)).status).toBe('succeeded');
  });

  it('§4.11: a repeated event is acknowledged as a duplicate and has one effect', async () => {
    const { session, paymentId } = await pageFor(2_100);
    stub.payOnPage(session.id);
    const { event, body } = await told('checkout.session.completed', session);
    expect(body.duplicate).toBe(false);
    const again = await send(event);
    expect(again.status).toBe(202);
    expect(again.body).toEqual({ inboxEventId: body.inboxEventId, duplicate: true });
    await processInbox(t);
    const receipts = await t.db
      .selectFrom('receipts')
      .select('id')
      .where('payment_attempt_id', '=', paymentId)
      .execute();
    expect(receipts).toHaveLength(1);
  });

  it('§4.11: events out of order: what a page said before it was paid never takes the payment back', async () => {
    const { session, paymentId, obligationId } = await pageFor(2_200);
    const before = { ...session, status: 'complete', payment_status: 'unpaid' };
    stub.payOnPage(session.id);
    await told('checkout.session.completed', session);
    await told('checkout.session.completed', before); // processing, delivered late
    expect((await read(`/v1/payments/${paymentId}`)).status).toBe('succeeded');
    expect((await read(`/v1/obligations/${obligationId}`)).status).toBe('settled');
    // A contradiction is raised for finance; the payment stays as it is.
    await told('checkout.session.expired', session);
    expect((await read(`/v1/payments/${paymentId}`)).status).toBe('succeeded');
    const raised = await t.db
      .selectFrom('operational_exceptions')
      .select('category')
      .where('affected_id', '=', paymentId)
      .execute();
    expect(raised.map((e) => e.category)).toContain('finance.payment_evidence_conflict');
  });

  it('§4.11: a signed event about something else is acknowledged and not kept; another service’s address answers nothing', async () => {
    const event = stub.event('customer.updated', { id: 'cus_x', metadata: {} });
    const res = await send(event);
    expect(res.status).toBe(202);
    expect(res.body).toEqual({ inboxEventId: null, duplicate: false });
    expect((await send(event, 'fake-payments')).status).toBe(404);
    expect((await send(event, 'none')).status).toBe(404);
    // The same account may serve another installation: its payments are not ours.
    const elsewhere = stub.event('payment_intent.succeeded', {
      id: 'pi_elsewhere',
      amount: 1_000,
      currency: 'usd',
      metadata: { organizationId: newId(), paymentAttemptId: newId() },
    });
    expect((await send(elsewhere)).body).toEqual({ inboxEventId: null, duplicate: false });
  });

  it('§4.11: a signed event that cannot be read is refused, so the service sends it again', async () => {
    const res = await send(
      stub.event('charge.dispute.created', { id: 'dp_x', payment_intent: 'pi_x' }),
    );
    expect(res.status).toBe(400);
    expect(res.body.message).toBe('The event cannot be read.');
  });

  it('§4.11: money reported for a payment nobody here knows is recorded and raised for finance', async () => {
    const unknown = {
      id: 'pi_nobody',
      amount: 9_900,
      currency: 'usd',
      metadata: { organizationId: t.organizationId, paymentAttemptId: newId() },
    };
    const { body } = await told('payment_intent.succeeded', unknown);
    expect(body.inboxEventId).not.toBeNull();
    const raised = await t.db
      .selectFrom('operational_exceptions')
      .select(['category', 'owner_queue', 'title'])
      .where('affected_id', '=', body.inboxEventId)
      .execute();
    expect(raised).toEqual([
      {
        category: 'finance.unmatched_provider_event',
        owner_queue: 'finance_operator',
        title: 'A payment event from the provider matches no recorded payment',
      },
    ]);
  });

  it('SPK-PAY-011: a refund made by hand at the service is told to finance with its payment', async () => {
    const { session, paymentId } = await pageFor(2_300);
    stub.payOnPage(session.id);
    await told('checkout.session.completed', session);
    const { body } = await told('refund.created', {
      id: 're_by_hand',
      amount: 500,
      currency: 'usd',
      status: 'succeeded',
      payment_intent: session['payment_intent'],
      metadata: {},
    });
    const raised = await t.db
      .selectFrom('operational_exceptions')
      .select(['title', 'details'])
      .where('affected_id', '=', body.inboxEventId)
      .executeTakeFirstOrThrow();
    expect(raised.title).toBe(
      'Money of a card payment was given back at the provider, not here; record it',
    );
    expect(raised.details).toMatchObject({ paymentAttemptId: paymentId });
  });

  it('SPK-PAY-011: every event about one refund made by hand is one task, and one that failed gave nothing back', async () => {
    const { session, paymentId } = await pageFor(2_400);
    stub.payOnPage(session.id);
    await told('checkout.session.completed', session);
    const byHand = (id: string, status: string) => ({
      id,
      amount: 500,
      currency: 'usd',
      status,
      ...(status === 'failed' ? { failure_reason: 'declined' } : {}),
      payment_intent: session['payment_intent'],
      metadata: {},
    });
    const raised = () =>
      t.db
        .selectFrom('operational_exceptions')
        .select(['title', 'status'])
        .where('category', '=', 'finance.unmatched_provider_event')
        .where(sql<boolean>`details->>'paymentAttemptId' = ${paymentId}`)
        .orderBy('created_at')
        .execute();
    await told('refund.created', byHand('re_hand_twice', 'succeeded'));
    await told('refund.updated', byHand('re_hand_twice', 'succeeded'));
    expect(await raised()).toHaveLength(1);
    // A refund that came back later: the money is here again, and finance has to know that too.
    await told('refund.failed', byHand('re_hand_twice', 'failed'));
    const titles = (await raised()).map((r) => r.title);
    expect(titles).toEqual([
      'Money of a card payment was given back at the provider, not here; record it',
      'A refund made at the provider, not here, did not go through; the money was not given back',
    ]);
  });

  it('SPK-PAY-017: a card saved on the page is charged later; the bank’s question goes to the payer alone, and the answer is read', async () => {
    const card = await savedCard('asks_bank');
    const obligationId = await fee(3_300);
    const asked = await post(t, `/v1/obligations/${obligationId}/payments`, parent.header, {
      paymentMethodId: card,
    });
    expect(asked.body.payment).toMatchObject({
      status: 'action_required',
      waitingFor: 'bank',
      actionRequired: { type: 'authenticate', url: expect.stringContaining('/c/bank/') },
    });
    const paymentId = asked.body.payment.id as string;
    expect(await read(`/v1/payments/${paymentId}`, finance)).toMatchObject({
      actionRequired: null,
      waitingFor: 'bank',
    });
    const intent = [...stub.intents.values()].at(-1) as Json & { id: string };
    stub.answerBank(intent.id, 'confirmed');
    const checked = await post(t, `/v1/payments/${paymentId}/check`, parent.header);
    expect(checked.body.status).toBe('succeeded');
    expect((await read(`/v1/obligations/${obligationId}`)).status).toBe('settled');
  });

  it('SPK-PAY-007: a payer whose payment nobody can ask about is told there is no answer yet, not to pay; asking again finds it', async () => {
    const card = await savedCard('asks_bank');
    const obligationId = await fee(3_350);
    const asked = await post(t, `/v1/obligations/${obligationId}/payments`, parent.header, {
      paymentMethodId: card,
    });
    const paymentId = asked.body.payment.id as string;
    const intent = [...stub.intents.values()].at(-1) as Json & { id: string };
    stub.answerBank(intent.id, 'confirmed');
    const captured = stub.captured().length;
    const key = `check-${paymentId}`;
    const check = () =>
      t.http
        .post(`/v1/payments/${paymentId}/check`)
        .set({ ...parent.header, 'Idempotency-Key': key })
        .send({});
    const before = stub.requests.length;
    stub.next('drop', 'drop');
    const unanswered = await check();
    expect(stub.requests.length - before).toBe(2);
    expect(unanswered.status).toBe(503);
    expect(unanswered.body.code).toBe('INTEGRATION_UNAVAILABLE');
    expect(await read(`/v1/payments/${paymentId}`)).toMatchObject({ status: 'action_required' });
    // The same request again, as the app sends it: nothing was kept of the one without an answer.
    expect((await check()).body.status).toBe('succeeded');
    expect(stub.captured()).toHaveLength(captured);
  });

  it('SPK-PAY-017: a card an earlier provider keeps is not offered and never charged through this one', async () => {
    const kept = newId();
    await t.db
      .insertInto('payment_methods')
      .values({
        id: kept,
        organization_id: t.organizationId,
        owner_person_id: parent.personId,
        provider: 'fake-payments',
        provider_method_ref: `earlier-${kept}`,
        brand: 'visa',
        last4: '4242',
        exp_month: 8,
        exp_year: 2031,
        status: 'active',
        is_default: true,
        activated_at: t.clock.now(),
        created_by: json({ kind: 'system', actorLabel: 'card-adapter' }),
      } as never)
      .execute();
    const usable = await read('/v1/me/payment-methods?include=usable');
    expect(usable.items).toEqual([]);
    const obligationId = await fee(3_350);
    const asked = stub.requests.length;
    const refused = await post(t, `/v1/obligations/${obligationId}/payments`, parent.header, {
      paymentMethodId: kept,
    });
    expect(refused.status).toBe(409);
    expect(refused.body.details.code).toBe('PAYMENT_METHOD_NOT_ACTIVE');
    expect(refused.body.message).toMatch(/earlier payment service/);
    expect(stub.requests).toHaveLength(asked);
  });

  it('SPK-PAY-007: an answer that never came leaves the payment unknown, refuses a second one, and the lookup by our own id finds it', async () => {
    const card = await savedCard();
    const obligationId = await fee(3_400);
    stub.next('done_but_silent');
    const lost = await post(t, `/v1/obligations/${obligationId}/payments`, parent.header, {
      paymentMethodId: card,
    });
    expect(lost.body.payment.status).toBe('unknown');
    const captured = stub.captured().length;
    const second = await post(t, `/v1/obligations/${obligationId}/payments`, parent.header, {
      paymentMethodId: card,
    });
    expect(second.status).toBe(409);
    const checked = await post(
      t,
      `/v1/payments/${lost.body.payment.id as string}/check`,
      parent.header,
    );
    expect(checked.body.status).toBe('succeeded');
    expect(stub.captured()).toHaveLength(captured);
  });

  it('SPK-PAY-012: cash at the desk expires the page at the service first; paid meanwhile or unanswered, no cash is taken', async () => {
    const tender = (obligationId: string, amountMinor: number) =>
      post(t, '/v1/cash-tenders', desk.header, {
        obligationId,
        amountMinor,
        currency: 'USD',
        tenderKind: 'cash',
        facilityId: t.facilityId,
        evidence: { reference: 'Drawer 1' },
      });
    const first = await pageFor(3_500);
    expect((await tender(first.obligationId, 3_500)).status).toBe(201);
    expect(first.session['status']).toBe('expired');
    expect(stub.payOnPage(first.session.id)).toBe('closed');
    // The event the service sends about the page it closed changes nothing.
    await told('checkout.session.expired', first.session);
    expect((await read(`/v1/payments/${first.paymentId}`)).failureReason).toBe(
      'card_page_closed_on_request',
    );

    const second = await pageFor(3_600);
    stub.payOnPage(second.session.id);
    const late = await tender(second.obligationId, 3_600);
    expect(late.status).toBe(409);
    expect(late.body.details.code).toBe('PAID_BY_CARD_MEANWHILE');

    const third = await pageFor(3_700);
    stub.next('hang');
    const unanswered = await tender(third.obligationId, 3_700);
    expect(unanswered.status).toBe(409);
    expect(unanswered.body.details.code).toBe('PAYMENT_PAGE_NOT_CLOSED');
  });

  it('§4.11 step 10: a page left open is closed when its time is up, by the service or by the worker', async () => {
    const { paymentId, session } = await pageFor(3_800);
    t.clock.advance(45 * MINUTE);
    await worker(t).runOnce();
    await drain(t);
    expect(session['status']).toBe('expired');
    expect(await read(`/v1/payments/${paymentId}`)).toMatchObject({
      status: 'canceled',
      actionRequired: null,
    });
  });

  it('SPK-PAY-011: a dispute opened at the service holds the money and blocks a refund until the bank decides', async () => {
    const { session, paymentId } = await pageFor(4_000);
    stub.payOnPage(session.id);
    await told('checkout.session.completed', session);
    const id = stub.openDispute(String(session['payment_intent']));
    await told('charge.dispute.created', stub.disputes.get(id));
    const refused = await post(t, `/v1/payments/${paymentId}/refunds`, finance.header, {
      amountMinor: 100,
      reason: 'Asked for',
    });
    expect(refused.body.details.code).toBe('PAYMENT_DISPUTED');
    stub.moveDispute(id, 'won');
    await told('charge.dispute.funds_reinstated', stub.disputes.get(id));
    const [dispute] = (await read(`/v1/payment-disputes?paymentAttemptId=${paymentId}`, finance))
      .items;
    expect(dispute).toMatchObject({ status: 'won', withheldMinor: 0, feeMinor: 1_500 });
  });

  it('§4.14: neither a key, a page address nor a client secret is logged or kept in a record', async () => {
    const written: string[] = [];
    const spies = (['log', 'warn', 'error', 'debug'] as const).map((level) =>
      vi.spyOn(Logger.prototype, level).mockImplementation((...args: unknown[]) => {
        written.push(JSON.stringify(args));
      }),
    );
    const { session, paymentId } = await pageFor(4_100);
    const address = String(session['url']);
    stub.next('drop', 'drop', 'drop');
    await post(t, `/v1/payments/${paymentId}/check`, parent.header);
    stub.payOnPage(session.id);
    await told('checkout.session.completed', session);
    for (const spy of spies) spy.mockRestore();
    const kept: string[] = [];
    for (const table of ['audit_records', 'outbox_events', 'inbox_events'] as const) {
      kept.push(JSON.stringify(await t.db.selectFrom(table).selectAll().execute()));
    }
    for (const text of [...written, ...kept]) {
      expect(text).not.toContain(address);
      expect(text).not.toContain(STUB_SECRET_KEY);
      expect(text).not.toContain(STUB_WEBHOOK_SECRET);
      expect(text).not.toContain('_secret_stub');
    }
    // Once it is over, the address is gone from the payment too.
    const row = await t.db
      .selectFrom('payment_attempts')
      .select('action_required_payload')
      .where('id', '=', paymentId)
      .executeTakeFirstOrThrow();
    expect(row.action_required_payload).toBeNull();
  });
});
