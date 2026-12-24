import { newId } from '@sportspark/contracts';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { TestApp } from '../../../testing';
import { FakePaymentTokens, FakeSetupTokens, fakeFeeFor } from '../providers/fake-payment.provider';
import { createObligationFixture } from '../testing/finance-fixtures';
import {
  adult,
  balanceOf,
  basketFor,
  child,
  deliver,
  drain,
  financeTestApp,
  ledgerTotals,
  MINUTE,
  offering,
  post,
  processInbox,
  provider,
  quoteFor,
  savedCard,
  staff,
  worker,
  type Actor,
} from './support';

/**
 * Cards entered on the payment provider's own page (SPK-PAY-007, §4.11, §4.14, §5.2; DEC-019
 * pending), end to end through the API with the deterministic provider.
 */
describe('SPK-PAY-007: paying on the provider’s card page', () => {
  let t: TestApp;
  let desk: Actor;
  let finance: Actor;
  let parent: Actor;

  beforeAll(async () => {
    t = await financeTestApp({ env: { PUBLIC_LINK_BASE_URL: 'https://api.fields.example.test' } });
    desk = await staff(t, ['front_desk']);
    finance = await staff(t, ['finance_operator']);
  });
  afterAll(async () => {
    await t?.close();
  });
  beforeEach(async () => {
    parent = await adult(t);
    provider(t).lookupByReferenceOnly = false;
  });

  /** A registration whose payer went to the card page. */
  async function onThePage(price = 12_000, capacity?: number, participants?: string[]) {
    const setup = await offering(t, {
      basePriceMinor: price,
      ...(capacity ? { capacityUnits: [{ unit: 'seats', limit: capacity }] } : {}),
    });
    const { basketId } = await basketFor(t, parent, [setup], { participants });
    const quote = await quoteFor(t, parent, basketId);
    const started = await post(t, '/v1/registration-checkouts', parent.header, {
      quoteId: quote.id,
      payment: { method: 'card_page' },
    });
    expect(started.status, JSON.stringify(started.body)).toBe(201);
    return {
      setup,
      basketId,
      quoteId: quote.id,
      checkout: started.body as {
        id: string;
        orderId: string;
        status: string;
        payment: { id: string; status: string; actionRequired: { url: string } | null };
      },
      paymentId: started.body.payment.id as string,
    };
  }

  const cash = () => ({
    tenderKind: 'cash',
    facilityId: t.facilityId,
    evidence: { reference: 'Drawer 1' },
  });
  const read = async (path: string, actor: Actor = parent) =>
    (await t.http.get(path).set(actor.header)).body;
  const checkoutNow = (id: string, actor?: Actor) =>
    read(`/v1/registration-checkouts/${id}`, actor);
  const fee = (actor: Actor, amountMinor: number) =>
    createObligationFixture(t, { debtorPersonId: actor.personId, amountMinor });

  it('SPK-PAY-007: the registration waits while the payer is on the page, and only the provider’s word finishes it', async () => {
    const { checkout, paymentId } = await onThePage();
    expect(checkout).toMatchObject({
      status: 'awaiting_payment',
      payment: {
        status: 'action_required',
        waitingFor: 'card_page',
        actionRequired: { type: 'hosted_page', url: expect.stringMatching(/^https:\/\//u) },
      },
    });
    const sent = provider(t).paymentCalls.at(-1);
    expect(sent).toMatchObject({
      entry: 'hosted_page',
      offSession: false,
      returnUrl: 'https://api.fields.example.test/v1/payment-return',
      metadata: { organizationId: t.organizationId, paymentAttemptId: paymentId },
    });
    // Nothing about a person goes with it.
    expect(JSON.stringify(sent)).not.toContain(parent.personId);

    // Coming back proves nothing: the page says so and no payment changes, whatever is appended.
    const back = await t.http.get('/v1/payment-return?status=paid&session_id=x');
    expect(back.status).toBe(200);
    expect(back.text).toContain('sportspark://payment-return');
    expect(back.text).not.toMatch(/paid|success|thank/iu);
    expect(back.headers['cache-control']).toBe('no-store');
    expect((await checkoutNow(checkout.id)).status).toBe('awaiting_payment');
    const early = await post(t, `/v1/payments/${paymentId}/check`, parent.header);
    expect(early.status).toBe(201);
    expect(early.body.status).toBe('action_required');

    provider(t).settlePayment(paymentId, 'succeeded');
    const event = provider(t).paymentWebhook(paymentId);
    expect((await deliver(t, event)).status).toBe(202);
    expect((await deliver(t, event)).body.duplicate).toBe(true);
    await processInbox(t);
    expect(await checkoutNow(checkout.id)).toMatchObject({
      status: 'completed',
      payment: { status: 'succeeded', actionRequired: null, waitingFor: null },
      receipt: { amountMinor: 12_000 },
    });
    expect(provider(t).paymentCalls.filter((c) => c.idempotencyKey === paymentId)).toHaveLength(1);
  });

  it('SPK-PAY-007: "check now" settles it from the provider’s own record when no webhook came', async () => {
    const { checkout, paymentId } = await onThePage();
    provider(t).settlePayment(paymentId, 'succeeded');
    const checked = await post(t, `/v1/payments/${paymentId}/check`, parent.header);
    expect(checked.body).toMatchObject({ status: 'succeeded', actionRequired: null });
    await drain(t);
    expect((await checkoutNow(checkout.id)).status).toBe('completed');
    // The webhook that comes after changes nothing.
    await deliver(t, provider(t).paymentWebhook(paymentId));
    await processInbox(t);
    const receipts = await t.db
      .selectFrom('receipts')
      .select('id')
      .where('payment_attempt_id', '=', paymentId)
      .execute();
    expect(receipts).toHaveLength(1);
  });

  it('§4.10, §4.14: only the payer receives the page address: not staff, not another guardian, and it is in no record that is kept', async () => {
    const other = await adult(t);
    const kid = await child(t, [parent, other]);
    const { checkout, paymentId, basketId } = await onThePage(4_000, undefined, [kid]);
    const url = checkout.payment.actionRequired?.url as string;
    expect(url).toMatch(/^https:\/\//u);

    const mine = await read(`/v1/payments/${paymentId}`);
    expect(mine.actionRequired.url).toBe(url);
    for (const reader of [desk, finance]) {
      const seen = await t.http.get(`/v1/payments/${paymentId}`).set(reader.header);
      if (seen.status === 200) {
        expect(seen.body).toMatchObject({ actionRequired: null, waitingFor: 'card_page' });
      }
      expect(JSON.stringify(seen.body)).not.toContain(url);
      for (const path of [
        '/v1/payments',
        `/v1/registration-checkouts/${checkout.id}`,
        `/v1/orders/${checkout.orderId}`,
      ]) {
        const list = await t.http.get(path).set(reader.header);
        expect(JSON.stringify(list.body)).not.toContain(url);
      }
    }
    const financeSees = await read(`/v1/payments/${paymentId}`, finance);
    expect(financeSees).toMatchObject({ actionRequired: null, waitingFor: 'card_page' });
    // The other guardian of the same child sees the registration at most, never the address, and
    // can neither read nor check nor close the payer's payment.
    for (const path of [
      `/v1/registration-checkouts/${checkout.id}`,
      `/v1/baskets/${basketId}`,
      `/v1/orders/${checkout.orderId}`,
    ]) {
      const seen = await t.http.get(path).set(other.header);
      expect(JSON.stringify(seen.body)).not.toContain(url);
    }
    for (const attempt of [
      () => t.http.get(`/v1/payments/${paymentId}`).set(other.header),
      () => post(t, `/v1/payments/${paymentId}/check`, other.header),
      () => post(t, `/v1/payments/${paymentId}/close-page`, other.header, {}),
    ]) {
      const res = await attempt();
      expect(res.status).toBe(404);
      expect(JSON.stringify(res.body)).not.toContain(url);
    }
    // Staff cannot ask as the payer, so they never get the address that way either.
    const asked = await post(t, `/v1/payments/${paymentId}/check`, finance.header);
    expect(asked.status).toBe(404);

    // The page tells of a payment, so it is kept with the attempt alone.
    await drain(t);
    for (const table of [
      'audit_records',
      'outbox_events',
      'inbox_events',
      'operational_exceptions',
    ] as const) {
      const rows = await t.db.selectFrom(table).selectAll().execute();
      expect(JSON.stringify(rows)).not.toContain(url);
    }
  });

  it('§4.11 step 10: a page nobody pays on is closed when the held place ends, and the place is free again', async () => {
    const { checkout, paymentId, setup } = await onThePage(9_000, 1);
    const waiting = await adult(t);
    const early = await basketFor(t, waiting, [setup], { hold: false });
    const refused = await post(t, `/v1/baskets/${early.basketId}/hold`, waiting.header, {
      expectedRevision: early.body['revision'],
    });
    expect(refused.status).toBe(409);

    t.clock.advance(41 * MINUTE);
    await drain(t);
    // Until the provider has closed the page, the registration waits for it.
    expect((await checkoutNow(checkout.id)).status).toBe('awaiting_payment');
    await worker(t).runOnce();
    expect(provider(t).cancelCalls).toContain(paymentId);
    t.clock.advance(5 * MINUTE);
    await drain(t);
    expect(await checkoutNow(checkout.id)).toMatchObject({
      status: 'aborted',
      payment: { status: 'canceled', actionRequired: null },
    });
    // Nobody can pay on the page any more, and another family gets the place.
    expect(() => provider(t).expirePage(paymentId)).toThrow(/no open fake page/u);
    const basket = await read(`/v1/baskets/${early.basketId}`, waiting);
    const held = await post(t, `/v1/baskets/${early.basketId}/hold`, waiting.header, {
      expectedRevision: basket.revision,
    });
    expect(held.status, JSON.stringify(held.body)).toBe(200);
  });

  it('§4.11 step 10: the payer is told the page closes when their held place ends, not when the provider would close it', async () => {
    const { basketId, checkout } = await onThePage();
    const { holdExpiresAt } = await read(`/v1/baskets/${basketId}`);
    expect(holdExpiresAt).toEqual(expect.any(String));
    const { payment } = await checkoutNow(checkout.id);
    expect(payment.actionRequired).toMatchObject({ expiresAt: holdExpiresAt });
  });

  it('SPK-PAY-007: a page the provider let run out is told by its event, and the place is given up', async () => {
    const { checkout, paymentId } = await onThePage();
    provider(t).expirePage(paymentId);
    await deliver(t, provider(t).paymentWebhook(paymentId));
    await processInbox(t);
    const now = await checkoutNow(checkout.id);
    expect(now.payment).toMatchObject({
      status: 'canceled',
      failureReason: 'hosted_page_expired',
    });
    expect(now.receipt).toBeNull();
  });

  it('SPK-PAY-012: a family on the card page pays at the desk: the page is closed first and one payment is taken', async () => {
    const { checkout, paymentId } = await onThePage();
    const paid = await post(t, `/v1/registration-checkouts/${checkout.id}/payments`, desk.header, {
      tender: cash(),
    });
    expect(paid.status, JSON.stringify(paid.body)).toBe(201);
    expect(paid.body).toMatchObject({
      status: 'completed',
      receipt: { sourceKind: 'cash_tender', amountMinor: 12_000 },
    });
    expect(provider(t).cancelCalls).toContain(paymentId);
    expect(await read(`/v1/payments/${paymentId}`)).toMatchObject({
      status: 'canceled',
      failureReason: 'card_page_closed_on_request',
    });
    const charge = await provider(t).retrievePayment({
      idempotencyKey: paymentId,
      providerReference: null,
      entry: 'hosted_page',
      submittedAt: null,
    });
    expect(charge?.status).toBe('canceled');
  });

  it('SPK-PAY-012: paid on the page a moment before: the desk is told, and no cash is recorded', async () => {
    const { checkout, paymentId } = await onThePage();
    provider(t).scriptCancels('succeed');
    const late = await post(t, `/v1/registration-checkouts/${checkout.id}/payments`, desk.header, {
      tender: cash(),
    });
    expect(late.status).toBe(409);
    expect(late.body.details).toEqual({
      code: 'PAID_BY_CARD_MEANWHILE',
      paymentAttemptId: paymentId,
    });
    await drain(t);
    expect(await checkoutNow(checkout.id)).toMatchObject({
      status: 'completed',
      receipt: { sourceKind: 'payment_attempt' },
    });
    const tenders = await t.http
      .get('/v1/cash-tenders')
      .query({ orderId: checkout.orderId })
      .set(desk.header);
    expect(tenders.body.items).toEqual([]);
  });

  it('SPK-PAY-007, SPK-PAY-012: when the provider does not say that the page is closed, no other money is taken', async () => {
    const { checkout, paymentId } = await onThePage();
    provider(t).scriptCancels('timeout');
    const refused = await post(
      t,
      `/v1/registration-checkouts/${checkout.id}/payments`,
      desk.header,
      { tender: cash() },
    );
    expect(refused.status).toBe(409);
    expect(refused.body.details).toEqual({
      code: 'PAYMENT_PAGE_NOT_CLOSED',
      paymentAttemptId: paymentId,
    });
    expect(refused.body.message).toMatch(/still open.*no other payment was taken/iu);
    expect(await checkoutNow(checkout.id)).toMatchObject({
      status: 'awaiting_payment',
      payment: { status: 'action_required' },
    });
    // The next try closes it and takes the cash.
    const paid = await post(t, `/v1/registration-checkouts/${checkout.id}/payments`, desk.header, {
      tender: cash(),
    });
    expect(paid.status).toBe(201);
  });

  it('SPK-PAY-012: the same for a fee: cash at the desk closes the family’s page, and a page paid meanwhile stops the cash', async () => {
    const tender = (obligationId: string, amountMinor: number) =>
      post(t, '/v1/cash-tenders', desk.header, {
        obligationId,
        amountMinor,
        currency: 'USD',
        ...cash(),
      });
    const open = async (amount: number) => {
      const obligationId = await fee(parent, amount);
      const started = await post(t, `/v1/obligations/${obligationId}/payments`, parent.header, {
        cardPage: true,
      });
      expect(started.status, JSON.stringify(started.body)).toBe(201);
      return { obligationId, paymentId: started.body.payment.id as string };
    };
    const first = await open(3_000);
    const taken = await tender(first.obligationId, 3_000);
    expect(taken.status, JSON.stringify(taken.body)).toBe(201);
    expect((await read(`/v1/payments/${first.paymentId}`)).status).toBe('canceled');

    const second = await open(3_100);
    provider(t).scriptCancels('succeed');
    const late = await tender(second.obligationId, 3_100);
    expect(late.body.details?.code).toBe('PAID_BY_CARD_MEANWHILE');
    expect((await read(`/v1/obligations/${second.obligationId}`)).status).toBe('settled');

    const third = await open(3_200);
    provider(t).scriptCancels('timeout');
    const unanswered = await tender(third.obligationId, 3_200);
    expect(unanswered.body.details?.code).toBe('PAYMENT_PAGE_NOT_CLOSED');
    const recorded = await t.db
      .selectFrom('cash_tenders')
      .select('obligation_id')
      .where('obligation_id', 'in', [second.obligationId, third.obligationId])
      .execute();
    expect(recorded).toEqual([]);
  });

  it('SPK-PAY-012: an amount the desk mistyped is refused before anything happens to the family’s page', async () => {
    const obligationId = await fee(parent, 4_200);
    const started = await post(t, `/v1/obligations/${obligationId}/payments`, parent.header, {
      cardPage: true,
    });
    const paymentId = started.body.payment.id as string;
    const refused = await post(t, '/v1/cash-tenders', desk.header, {
      ...cash(),
      obligationId,
      amountMinor: 42_000,
      currency: 'USD',
    });
    expect(refused.status).toBe(409);
    expect(refused.body.details.code).toBe('TENDER_EXCEEDS_BALANCE');
    expect(provider(t).cancelCalls).not.toContain(paymentId);
    expect(await read(`/v1/payments/${paymentId}`)).toMatchObject({ status: 'action_required' });
  });

  it('SPK-PAY-012, §4.10: a desk payment that names an unknown person or facility, or a share nobody asked for, leaves the family’s page open', async () => {
    const obligationId = await fee(parent, 4_300);
    const started = await post(t, `/v1/obligations/${obligationId}/payments`, parent.header, {
      cardPage: true,
    });
    const paymentId = started.body.payment.id as string;
    const good = { ...cash(), obligationId, amountMinor: 4_300, currency: 'USD' };
    for (const [wrong, status] of [
      [{ payerPersonId: newId() }, 404],
      [{ facilityId: newId() }, 404],
      [{ obligationId: newId() }, 404],
      [{ contributionRequestId: newId() }, 400],
    ] as const) {
      const refused = await post(t, '/v1/cash-tenders', desk.header, { ...good, ...wrong });
      expect(refused.status, JSON.stringify(refused.body)).toBe(status);
    }
    const checkout = await onThePage();
    const elsewhere = await post(
      t,
      `/v1/registration-checkouts/${checkout.checkout.id}/payments`,
      desk.header,
      { tender: { ...cash(), facilityId: newId() } },
    );
    expect(elsewhere.status, JSON.stringify(elsewhere.body)).toBe(404);
    for (const id of [paymentId, checkout.paymentId]) {
      expect(provider(t).cancelCalls).not.toContain(id);
      expect(await read(`/v1/payments/${id}`)).toMatchObject({ status: 'action_required' });
    }
    expect((await post(t, '/v1/cash-tenders', desk.header, good)).status).toBe(201);
    expect((await read(`/v1/payments/${paymentId}`)).status).toBe('canceled');
  });

  it('SPK-PAY-009, §4.9: a credit that is refused, from a stale view or for too much, leaves the family’s page open', async () => {
    const issued = await post(t, '/v1/credits', finance.header, {
      ownerPersonId: parent.personId,
      amountMinor: 3_000,
      currency: 'USD',
      sourceKind: 'goodwill',
      permittedUses: ['obligation'],
      reason: 'Made-up goodwill',
    });
    expect(issued.status, JSON.stringify(issued.body)).toBe(201);
    const obligationId = await fee(parent, 3_500);
    const started = await post(t, `/v1/obligations/${obligationId}/payments`, parent.header, {
      cardPage: true,
    });
    const paymentId = started.body.payment.id as string;
    const redeem = (body: object) =>
      post(t, `/v1/credits/${issued.body.id as string}/redeem`, desk.header, {
        obligationId,
        amountMinor: 2_500,
        ...body,
      });
    for (const [wrong, code] of [
      [{ expectedRevision: 99 }, 'STALE_REVISION'],
      [{ amountMinor: 3_600 }, 'VALIDATION_FAILED'],
      [{ amountMinor: 3_100 }, 'RESOURCE_CONFLICT'],
    ] as const) {
      const refused = await redeem(wrong);
      expect(refused.body.code, JSON.stringify(refused.body)).toBe(code);
      expect(await read(`/v1/payments/${paymentId}`)).toMatchObject({ status: 'action_required' });
    }
    expect((await redeem({ expectedRevision: issued.body.revision })).status).toBe(201);
    expect((await read(`/v1/payments/${paymentId}`)).status).toBe('canceled');
  });

  it('SPK-PAY-007: a payer who starts again has their own page closed, so only one can be paid', async () => {
    const obligationId = await fee(parent, 5_000);
    const pay = (body: object) =>
      post(t, `/v1/obligations/${obligationId}/payments`, parent.header, body);
    const first = await pay({ cardPage: true });
    const second = await pay({ cardPage: true });
    expect(second.status, JSON.stringify(second.body)).toBe(201);
    expect(second.body.payment.id).not.toBe(first.body.payment.id);
    expect((await read(`/v1/payments/${first.body.payment.id}`)).status).toBe('canceled');
    const card = await savedCard(t, parent);
    const third = await pay({ paymentMethodId: card.paymentMethodId });
    expect(third.body.payment.status).toBe('succeeded');
    const live = await t.db
      .selectFrom('payment_attempts')
      .select('status')
      .where('obligation_id', '=', obligationId)
      .orderBy('created_at')
      .execute();
    expect(live.map((a) => a.status)).toEqual(['canceled', 'canceled', 'succeeded']);
  });

  it('SPK-PAY-007, §4.8: the payer or the desk may close the page on its own, and it is audited', async () => {
    const { checkout, paymentId } = await onThePage();
    const closed = await post(t, `/v1/payments/${paymentId}/close-page`, desk.header, {});
    expect(closed.status, JSON.stringify(closed.body)).toBe(201);
    expect(closed.body).toMatchObject({ status: 'canceled', actionRequired: null });
    // Closing it again is no error, and the registration can still be paid.
    expect((await post(t, `/v1/payments/${paymentId}/close-page`, parent.header, {})).status).toBe(
      201,
    );
    expect((await checkoutNow(checkout.id)).status).toBe('awaiting_payment');
    const again = await post(
      t,
      `/v1/registration-checkouts/${checkout.id}/payments`,
      parent.header,
      { cardPage: true },
    );
    expect(again.status, JSON.stringify(again.body)).toBe(201);
    expect(again.body.payment).toMatchObject({
      status: 'action_required',
      waitingFor: 'card_page',
    });
    const audits = await t.db
      .selectFrom('audit_records')
      .select('action')
      .where('target_id', '=', paymentId)
      .execute();
    expect(audits.map((a) => a.action)).toContain('finance.payment_canceled');
  });

  it('SPK-PAY-007: an answer lost while the page was being opened leaves the payment unknown; the payer’s check closes that unseen page so they can start again', async () => {
    const obligationId = await fee(parent, 2_600);
    provider(t).scriptPayments(FakePaymentTokens.timeoutRequiresAction);
    const started = await post(t, `/v1/obligations/${obligationId}/payments`, parent.header, {
      cardPage: true,
    });
    expect(started.body.payment).toMatchObject({ status: 'unknown', actionRequired: null });
    const checked = await post(
      t,
      `/v1/payments/${started.body.payment.id as string}/check`,
      parent.header,
    );
    expect(checked.body.status).toBe('canceled');
    const again = await post(t, `/v1/obligations/${obligationId}/payments`, parent.header, {
      cardPage: true,
    });
    expect(again.body.payment.status).toBe('action_required');
  });

  it('SPK-PAY-007: a provider that finds a payment only by its own reference is asked with it, and without it the payment stays unknown', async () => {
    const { paymentId } = await onThePage();
    provider(t).lookupByReferenceOnly = true;
    provider(t).settlePayment(paymentId, 'succeeded');
    const checked = await post(t, `/v1/payments/${paymentId}/check`, parent.header);
    expect(checked.body.status).toBe('succeeded');

    const obligationId = await fee(parent, 2_700);
    const lost = await post(t, `/v1/obligations/${obligationId}/payments`, parent.header, {
      paymentMethodToken: FakePaymentTokens.timeout,
    });
    expect(lost.body.payment.status).toBe('unknown');
    const lostId = lost.body.payment.id as string;
    expect((await post(t, `/v1/payments/${lostId}/check`, parent.header)).body.status).toBe(
      'unknown',
    );
    provider(t).lookupByReferenceOnly = false;
    expect((await post(t, `/v1/payments/${lostId}/check`, parent.header)).body.status).toBe(
      'succeeded',
    );
  });

  it('SPK-PAY-010/011: a fee named after the capture is recorded once, with a journal of its own', async () => {
    const before = {
      fees: await balanceOf(t, 'processor_fees'),
      cash: await balanceOf(t, 'cash_processor'),
    };
    provider(t).scriptLateFees();
    const obligationId = await fee(parent, 8_000);
    const paid = await post(t, `/v1/obligations/${obligationId}/payments`, parent.header, {
      paymentMethodToken: FakePaymentTokens.succeed,
    });
    const paymentId = paid.body.payment.id as string;
    expect(paid.body.payment.status).toBe('succeeded');
    expect(await balanceOf(t, 'processor_fees')).toBe(before.fees);
    // Asked before the processor knows: nothing is recorded, and nothing is guessed.
    expect((await worker(t).runOnce()).feesRecorded).toBe(0);
    const feeMinor = provider(t).reportFee(paymentId);
    expect(feeMinor).toBe(fakeFeeFor(8_000));
    t.clock.advance(11 * MINUTE);
    expect((await worker(t).runOnce()).feesRecorded).toBe(1);
    expect((await worker(t).runOnce()).feesRecorded).toBe(0);
    expect(await balanceOf(t, 'processor_fees')).toBe(before.fees + feeMinor);
    expect(await balanceOf(t, 'cash_processor')).toBe(before.cash + 8_000 - feeMinor);
    const row = await t.db
      .selectFrom('payment_attempts')
      .select('processor_fee_minor')
      .where('id', '=', paymentId)
      .executeTakeFirstOrThrow();
    expect(row.processor_fee_minor).toBe(feeMinor);
    // A late event that names the fee again adds nothing.
    await deliver(t, provider(t).paymentWebhook(paymentId));
    await processInbox(t);
    expect(await balanceOf(t, 'processor_fees')).toBe(before.fees + feeMinor);
    const totals = await ledgerTotals(t);
    expect(totals.debits).toBe(totals.credits);
  });

  it('SPK-PAY-006, SPK-PAY-017: a payment plan needs a saved card: a one-time token and the card page are refused, and no later installment is ever charged with either', async () => {
    const setup = await offering(t, { basePriceMinor: 30_000 });
    const { basketId } = await basketFor(t, parent, [setup]);
    const quote = await quoteFor(t, parent, basketId, {
      paymentPlan: { kind: 'installments', count: 3 },
    });
    const start = (payment: object) =>
      post(t, '/v1/registration-checkouts', parent.header, {
        quoteId: quote.id,
        payment,
        authorizeFutureInstallments: true,
      });
    const calls = provider(t).paymentCalls.length;
    for (const payment of [
      { method: 'provider', paymentMethodToken: FakePaymentTokens.succeed },
      { method: 'card_page' },
    ]) {
      const refused = await start(payment);
      expect(refused.status).toBe(409);
      expect(refused.body.details.code).toBe('SAVED_METHOD_REQUIRED');
    }
    expect(provider(t).paymentCalls).toHaveLength(calls);
    // Where cards cannot be saved, nobody is sent to save one.
    await t.disableCapability('saved_payment_methods');
    const noWay = await start({ method: 'card_page' });
    expect(noWay.body.message).toBe(
      'A payment plan needs a saved card, and cards cannot be saved here yet. Pay in full, or ask the front desk.',
    );
    await t.enableCapability('saved_payment_methods');
    const accepted = await start(await savedCard(t, parent));
    expect(accepted.status, JSON.stringify(accepted.body)).toBe(201);
    await drain(t);
    t.clock.advance(70 * 24 * 60 * MINUTE);
    await worker(t).runOnce();
    const charged = provider(t).paymentCalls.slice(calls);
    expect(charged.length).toBeGreaterThan(1);
    const oneTime = new Set<string>(Object.values(FakePaymentTokens));
    for (const [i, call] of charged.entries()) {
      expect(call.savedMethod?.customerKey).toBe(parent.personId);
      expect(oneTime.has(call.paymentMethodRef)).toBe(false);
      // The first is paid with the family present, the later ones with nobody there.
      expect(call.offSession).toBe(i > 0);
    }
  });

  it('SPK-PAY-017: a card is saved on the provider’s page; the address is told once and kept nowhere', async () => {
    await t.enableCapability('saved_payment_methods');
    const added = await post(t, '/v1/me/payment-methods', parent.header, {
      cardPage: true,
      makeDefault: true,
    });
    expect(added.status, JSON.stringify(added.body)).toBe(201);
    expect(added.body).toMatchObject({
      status: 'pending',
      actionRequired: { type: 'hosted_page' },
    });
    const id = added.body.id as string;
    const url = added.body.actionRequired.url as string;
    const listed = await t.http.get('/v1/me/payment-methods').set(parent.header);
    expect(JSON.stringify(listed.body)).toContain(id);
    expect(JSON.stringify(listed.body)).not.toContain(url);
    const kept = await t.db.selectFrom('payment_method_setup_pages').selectAll().execute();
    expect(JSON.stringify(kept)).not.toContain(url);
    // Asking again while the page is open gives the payer the address again, so they can go on.
    const open = await post(t, `/v1/me/payment-methods/${id}/check`, parent.header);
    expect(open.body).toMatchObject({ status: 'pending', actionRequired: { url } });
    const stranger = await adult(t);
    expect((await post(t, `/v1/me/payment-methods/${id}/check`, stranger.header)).status).toBe(404);
    provider(t).finishSetup(id, FakeSetupTokens.visa);
    const saved = await post(t, `/v1/me/payment-methods/${id}/check`, parent.header);
    expect(saved.body).toMatchObject({
      status: 'active',
      last4: '4242',
      isDefault: true,
      actionRequired: null,
    });

    // A page nobody finished is settled by the worker, and says so.
    const second = await post(t, '/v1/me/payment-methods', parent.header, { cardPage: true });
    provider(t).finishSetup(second.body.id as string, 'expired');
    t.clock.advance(45 * MINUTE);
    await worker(t).runOnce();
    const after = (await t.http.get('/v1/me/payment-methods').set(parent.header)).body;
    expect(JSON.stringify(after)).not.toContain('"pending"');
  });

  it('SPK-PAY-017: one customer record per person at the provider, whatever the number of cards', async () => {
    await savedCard(t, parent);
    await savedCard(t, parent);
    expect(provider(t).customerCalls.filter((id) => id === parent.personId)).toHaveLength(1);
    const rows = await t.db
      .selectFrom('payment_provider_customers')
      .selectAll()
      .where('person_id', '=', parent.personId)
      .execute();
    expect(rows).toHaveLength(1);
  });
});
