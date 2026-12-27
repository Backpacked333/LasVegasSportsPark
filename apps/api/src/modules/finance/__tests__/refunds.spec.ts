import { newId } from '@sportspark/contracts';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { TestApp } from '../../../testing';
import { PaymentOutcomeUnknownError, type CreateRefundRequest } from '../finance.ports';
import { createCapturedPaymentFixture, createCreditFixture } from '../testing/finance-fixtures';
import {
  MINUTE,
  adult,
  balanceOf,
  basketFor,
  deliver,
  drain,
  financeTestApp,
  ledgerTotals,
  offering,
  post,
  processInbox,
  provider,
  quoteFor,
  staff,
  worker,
  type Actor,
  savedCard,
} from './support';

async function refundable(t: TestApp, paymentAttemptId: string) {
  return t.db
    .selectFrom('payment_refundables')
    .selectAll()
    .where('payment_attempt_id', '=', paymentAttemptId)
    .executeTakeFirstOrThrow();
}

describe('refunds: reserve before execution (SPK-PAY-008, §4.7 invariant 6, SPK-AT-007)', () => {
  let t: TestApp;
  let payer: Actor;
  let finance: Actor;

  beforeAll(async () => {
    t = await financeTestApp();
    payer = await adult(t);
    finance = await staff(t, ['finance_operator']);
  });
  afterAll(async () => {
    await t.close();
  });

  it('SPK-PAY-008: a refund reserves, executes outside the transaction and settles with a journal entry', async () => {
    const { paymentAttemptId } = await createCapturedPaymentFixture(t, {
      payerPersonId: payer.personId,
      amountMinor: 10_000,
    });
    const before = await balanceOf(t, 'refunds');
    const res = await post(t, `/v1/payments/${paymentAttemptId}/refunds`, finance.header, {
      amountMinor: 4_000,
      reason: 'Partial refund after injury',
    });
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({
      status: 'succeeded',
      reservationStatus: 'settled',
      amountMinor: 4_000,
      refundable: {
        capturedMinor: 10_000,
        refundedMinor: 4_000,
        reservedMinor: 0,
        compensatedMinor: 0,
        availableMinor: 6_000,
      },
    });
    expect(await balanceOf(t, 'refunds')).toBe(before + 4_000);
    const operation = await t.http
      .get(`/v1/operations/${res.body.operationId as string}`)
      .set(finance.header);
    expect(operation.body.status).toBe('succeeded');
    // Beyond the refundable amount is refused.
    const over = await post(t, `/v1/payments/${paymentAttemptId}/refunds`, finance.header, {
      amountMinor: 6_001,
      reason: 'Too much',
    });
    expect(over.status).toBe(409);
    expect(over.body.details.code).toBe('REFUND_EXCEEDS_REFUNDABLE');
    const totals = await ledgerTotals(t);
    expect(totals.debits).toBe(totals.credits);
  });

  it('SPK-AT-007: two concurrent 60% refunds — exactly one reserves; nothing is over-refunded', async () => {
    const { paymentAttemptId } = await createCapturedPaymentFixture(t, {
      payerPersonId: payer.personId,
      amountMinor: 10_000,
    });
    const [a, b] = await Promise.all([
      post(t, `/v1/payments/${paymentAttemptId}/refunds`, finance.header, {
        amountMinor: 6_000,
        reason: 'A',
      }),
      post(t, `/v1/payments/${paymentAttemptId}/refunds`, finance.header, {
        amountMinor: 6_000,
        reason: 'B',
      }),
    ]);
    const statuses = [a.status, b.status].sort();
    expect(statuses).toEqual([201, 409]);
    const loser = a.status === 409 ? a : b;
    expect(['REFUND_PENDING', 'RESOURCE_CONFLICT']).toContain(loser.body.code);
    const funds = await refundable(t, paymentAttemptId);
    expect(funds.refunded_minor + funds.reserved_minor).toBeLessThanOrEqual(funds.captured_minor);
    expect(funds.refunded_minor).toBe(6_000);
    const attempts = await t.db
      .selectFrom('refund_attempts')
      .select('id')
      .where('payment_attempt_id', '=', paymentAttemptId)
      .execute();
    expect(attempts).toHaveLength(1);
  });

  it('SPK-AT-007 / SPK-PAY-008: an unknown refund result keeps its reservation until authoritative evidence', async () => {
    const { paymentAttemptId } = await createCapturedPaymentFixture(t, {
      payerPersonId: payer.personId,
      amountMinor: 10_000,
    });
    provider(t).scriptRefunds('timeout');
    const uncertain = await post(t, `/v1/payments/${paymentAttemptId}/refunds`, finance.header, {
      amountMinor: 6_000,
      reason: 'Uncertain refund',
    });
    expect(uncertain.status).toBe(201);
    expect(uncertain.body).toMatchObject({
      status: 'unknown',
      reservationStatus: 'reserved',
      refundable: { reservedMinor: 6_000, availableMinor: 4_000 },
    });
    const exceptions = await t.db
      .selectFrom('operational_exceptions')
      .select(['severity', 'owner_queue'])
      .where('category', '=', 'finance.unknown_refund_outcome')
      .where('affected_id', '=', uncertain.body.id as string)
      .execute();
    expect(exceptions).toEqual([{ severity: 'critical', owner_queue: 'finance_operator' }]);
    // The reserved funds cannot be refunded again while the outcome is unknown.
    const blocked = await post(t, `/v1/payments/${paymentAttemptId}/refunds`, finance.header, {
      amountMinor: 5_000,
      reason: 'Second attempt',
    });
    expect(blocked.status).toBe(409);
    expect(blocked.body.code).toBe('REFUND_PENDING');
    // MONEY-02: the details name what a compensation credit took (nothing here).
    expect(blocked.body.details).toEqual({
      availableMinor: 4_000,
      reservedMinor: 6_000,
      compensatedMinor: 0,
    });
    // The provider's webhook settles it; a duplicate delivery changes nothing.
    const event = provider(t).refundWebhook(uncertain.body.id as string);
    await deliver(t, event);
    await deliver(t, event);
    await processInbox(t);
    const settled = await t.http
      .get(`/v1/refunds/${uncertain.body.id as string}`)
      .set(finance.header);
    expect(settled.body).toMatchObject({
      status: 'succeeded',
      reservationStatus: 'settled',
      refundable: { refundedMinor: 6_000, reservedMinor: 0, availableMinor: 4_000 },
    });
    const postings = await t.db
      .selectFrom('journals')
      .select('id')
      .where('source_id', '=', uncertain.body.id as string)
      .where('purpose', '=', 'refund_settled')
      .execute();
    expect(postings).toHaveLength(1);
  });

  it('R4-PROVIDER-OUTCOMES-04 (§4.11 rule 4, §5.11): the exception of a lost refund outcome is resolved once evidence settles it', async () => {
    const { paymentAttemptId } = await createCapturedPaymentFixture(t, {
      payerPersonId: payer.personId,
      amountMinor: 10_000,
    });
    provider(t).scriptRefunds('timeout');
    const uncertain = await post(t, `/v1/payments/${paymentAttemptId}/refunds`, finance.header, {
      amountMinor: 2_500,
      reason: 'Refund whose answer is lost',
    });
    expect(uncertain.body.status).toBe('unknown');
    const refundId = uncertain.body.id as string;
    const ofRefund = () =>
      t.db
        .selectFrom('operational_exceptions')
        .select(['id', 'status', 'resolution'])
        .where('category', '=', 'finance.unknown_refund_outcome')
        .where('affected_id', '=', refundId)
        .execute();
    expect(await ofRefund()).toEqual([expect.objectContaining({ status: 'open' })]);
    await deliver(t, provider(t).refundWebhook(refundId));
    await processInbox(t);
    const settled = await ofRefund();
    expect(settled).toEqual([expect.objectContaining({ status: 'resolved' })]);
    expect(settled[0]?.resolution).toMatchObject({
      from: 'unknown',
      to: 'succeeded',
      source: 'webhook',
    });
    // The resolution is audited under the finance system actor.
    const trail = await t.db
      .selectFrom('audit_records')
      .select(['action', 'actor'])
      .where('target_type', '=', 'operational_exception')
      .where('target_id', '=', settled[0]?.id as string)
      .execute();
    expect(trail).toEqual([
      expect.objectContaining({
        action: 'exceptions.resolved',
        actor: expect.objectContaining({ kind: 'system' }),
      }),
    ]);
  });

  it('§4.11 step 6, SPK-PAY-001 (MONEY-09): refund evidence naming another amount or currency changes nothing and is put in front of finance', async () => {
    const { paymentAttemptId } = await createCapturedPaymentFixture(t, {
      payerPersonId: payer.personId,
      amountMinor: 10_000,
    });
    provider(t).scriptRefunds('processing');
    const pending = await post(t, `/v1/payments/${paymentAttemptId}/refunds`, finance.header, {
      amountMinor: 6_000,
      reason: 'Refund in processing',
    });
    expect(pending.body).toMatchObject({ status: 'processing', reservationStatus: 'reserved' });
    const refundId = pending.body.id as string;
    const refundsBefore = await balanceOf(t, 'refunds');
    provider(t).settleRefund(refundId, 'succeeded');
    // The provider reports 6.00 instead of 60.00, then the right amount in another currency.
    await deliver(t, provider(t).refundWebhook(refundId, { amountMinor: 600 }));
    await deliver(t, provider(t).refundWebhook(refundId, { currency: 'EUR' }));
    await processInbox(t);
    const still = await t.http.get(`/v1/refunds/${refundId}`).set(finance.header);
    expect(still.body).toMatchObject({
      status: 'processing',
      reservationStatus: 'reserved',
      refundable: { refundedMinor: 0, reservedMinor: 6_000 },
    });
    expect(await balanceOf(t, 'refunds')).toBe(refundsBefore);
    const conflicts = await t.db
      .selectFrom('operational_exceptions')
      .select(['severity', 'owner_queue', 'details'])
      .where('category', '=', 'finance.refund_evidence_conflict')
      .where('affected_id', '=', refundId)
      .execute();
    expect(conflicts).toHaveLength(1);
    expect(conflicts[0]).toMatchObject({ severity: 'critical', owner_queue: 'finance_operator' });
    expect(conflicts[0]?.details).toMatchObject({
      reason: 'amount or currency mismatch',
      recordedAmountMinor: 6_000,
      reportedAmountMinor: 600,
    });
    // The provider's consistent report settles it as requested.
    await deliver(t, provider(t).refundWebhook(refundId));
    await processInbox(t);
    const settled = await t.http.get(`/v1/refunds/${refundId}`).set(finance.header);
    expect(settled.body).toMatchObject({ status: 'succeeded', reservationStatus: 'settled' });
    expect((await balanceOf(t, 'refunds')) - refundsBefore).toBe(6_000);
  });

  it('SPK-PAY-008: a failed refund releases its reservation; a refund without a provider record is reconciled as failed', async () => {
    const { paymentAttemptId } = await createCapturedPaymentFixture(t, {
      payerPersonId: payer.personId,
      amountMinor: 5_000,
    });
    provider(t).scriptRefunds('fail');
    const failed = await post(t, `/v1/payments/${paymentAttemptId}/refunds`, finance.header, {
      amountMinor: 5_000,
      reason: 'Rejected by the processor',
    });
    expect(failed.body).toMatchObject({ status: 'failed', reservationStatus: 'released' });
    expect((await refundable(t, paymentAttemptId)).reserved_minor).toBe(0);
    provider(t).scriptRefunds('processing');
    const pending = await post(t, `/v1/payments/${paymentAttemptId}/refunds`, finance.header, {
      amountMinor: 2_000,
      reason: 'Processing',
    });
    expect(pending.body).toMatchObject({ status: 'processing', reservationStatus: 'reserved' });
    provider(t).settleRefund(pending.body.id as string, 'succeeded');
    const reconciled = await post(
      t,
      `/v1/refunds/${pending.body.id as string}/reconcile`,
      finance.header,
    );
    expect(reconciled.body).toMatchObject({
      status: 'succeeded',
      refundable: { refundedMinor: 2_000 },
    });
  });

  it('staff role matrix: only finance roles refund; customers and desk staff cannot', async () => {
    const { paymentAttemptId } = await createCapturedPaymentFixture(t, {
      payerPersonId: payer.personId,
      amountMinor: 3_000,
    });
    const desk = await staff(t, ['front_desk']);
    const byDesk = await post(t, `/v1/payments/${paymentAttemptId}/refunds`, desk.header, {
      amountMinor: 100,
      reason: 'x',
    });
    expect(byDesk.status).toBe(403);
    const byPayer = await post(t, `/v1/payments/${paymentAttemptId}/refunds`, payer.header, {
      amountMinor: 100,
      reason: 'x',
    });
    expect(byPayer.status).toBe(403);
    const manager = await staff(t, ['general_manager']);
    const byManager = await post(t, `/v1/payments/${paymentAttemptId}/refunds`, manager.header, {
      amountMinor: 100,
      reason: 'Goodwill',
    });
    expect(byManager.status).toBe(201);
    // Payer privacy: another adult learns nothing about the payment (§4.10).
    const stranger = await adult(t);
    expect((await t.http.get(`/v1/payments/${paymentAttemptId}`).set(stranger.header)).status).toBe(
      404,
    );
    expect((await t.http.get(`/v1/payments/${paymentAttemptId}`).set(payer.header)).status).toBe(
      200,
    );
  });

  it('§4.10 / §4.14: finance-only money commands answer a customer the same way whether or not the record exists', async () => {
    const { paymentAttemptId } = await createCapturedPaymentFixture(t, {
      payerPersonId: payer.personId,
      amountMinor: 30_000,
    });
    const refund = await post(t, `/v1/payments/${paymentAttemptId}/refunds`, finance.header, {
      amountMinor: 100,
      reason: 'Goodwill',
    });
    expect(refund.status).toBe(201);
    const creditId = await createCreditFixture(t, {
      ownerPersonId: payer.personId,
      amountMinor: 500,
      status: 'pending_approval',
    });
    const setup = await offering(t, { basePriceMinor: 30_000 });
    const { basketId } = await basketFor(t, payer, [setup]);
    const quote = await quoteFor(t, payer, basketId, {
      paymentPlan: { kind: 'installments', count: 3 },
    });
    const checkout = await post(t, '/v1/registration-checkouts', payer.header, {
      quoteId: quote.id,
      payment: await savedCard(t, payer),
      authorizeFutureInstallments: true,
    });
    const order = await t.http
      .get(`/v1/orders/${checkout.body.orderId as string}`)
      .set(payer.header);
    const plan = await t.http
      .get(`/v1/installment-plans/${order.body.installmentPlanId as string}`)
      .set(payer.header);
    const installmentId = plan.body.installments[1].id as string;
    const stranger = await adult(t);
    const commands: Array<[(id: string) => string, string, Record<string, unknown>]> = [
      [(id) => `/v1/payments/${id}/reconcile`, paymentAttemptId, {}],
      [(id) => `/v1/payments/${id}/refunds`, paymentAttemptId, { amountMinor: 1, reason: 'x' }],
      [(id) => `/v1/refunds/${id}/reconcile`, refund.body.id as string, {}],
      [(id) => `/v1/credits/${id}/approve`, creditId, {}],
      [(id) => `/v1/installments/${id}/collect`, installmentId, {}],
      [
        (id) => `/v1/installments/${id}/extend`,
        installmentId,
        { dueAt: '2027-06-01T15:00:00Z', reason: 'x', expectedRevision: 1 },
      ],
      [
        (id) => `/v1/registration-checkouts/${id}/recover`,
        checkout.body.id as string,
        { reason: 'x' },
      ],
      [
        (id) => `/v1/registration-checkouts/${id}/compensate`,
        checkout.body.id as string,
        { method: 'credit', reason: 'x' },
      ],
    ];
    for (const [path, existingId, body] of commands) {
      const existing = await post(t, path(existingId), stranger.header, body);
      const missing = await post(t, path(newId()), stranger.header, body);
      expect({ path: path(':id'), status: existing.status, code: existing.body.code }).toEqual({
        path: path(':id'),
        status: missing.status,
        code: missing.body.code,
      });
      expect(existing.status).toBe(403);
    }
  });

  it('SPK-PAY-008 / SPK-AT-007: reconciling a refund whose provider call is still in flight keeps its reservation; no second refund over-refunds', async () => {
    const { paymentAttemptId } = await createCapturedPaymentFixture(t, {
      payerPersonId: payer.personId,
      amountMinor: 10_000,
    });
    const p = provider(t);
    const original = p.createRefund.bind(p);
    let entered!: () => void;
    const inFlight = new Promise<void>((resolve) => (entered = resolve));
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const spy = vi.spyOn(p, 'createRefund').mockImplementationOnce(async (request) => {
      entered();
      await gate;
      return original(request);
    });
    const firstCall = post(t, `/v1/payments/${paymentAttemptId}/refunds`, finance.header, {
      amountMinor: 6_000,
      reason: 'A',
    }).then((r) => r);
    await inFlight; // the refund is `processing`; the provider call has not returned yet
    const pending = await t.db
      .selectFrom('refund_attempts')
      .select('id')
      .where('payment_attempt_id', '=', paymentAttemptId)
      .executeTakeFirstOrThrow();
    const reconciled = await post(t, `/v1/refunds/${pending.id}/reconcile`, finance.header);
    expect(reconciled.status).toBe(201);
    expect(reconciled.body).toMatchObject({
      status: 'processing',
      reservationStatus: 'reserved',
      refundable: { reservedMinor: 6_000, availableMinor: 4_000 },
    });
    const second = await post(t, `/v1/payments/${paymentAttemptId}/refunds`, finance.header, {
      amountMinor: 6_000,
      reason: 'B',
    });
    expect(second.status).toBe(409);
    expect(second.body.code).toBe('REFUND_PENDING');
    release();
    const first = await firstCall;
    spy.mockRestore();
    expect(first.body).toMatchObject({
      status: 'succeeded',
      refundable: { refundedMinor: 6_000, reservedMinor: 0 },
    });
    const sent = p.refundCalls.filter((c) => c.metadata.refundAttemptId === pending.id);
    expect(sent.map((c) => c.amountMinor)).toEqual([6_000]);
    const attempts = await t.db
      .selectFrom('refund_attempts')
      .select('id')
      .where('payment_attempt_id', '=', paymentAttemptId)
      .execute();
    expect(attempts).toHaveLength(1);
  });

  it('SPK-PAY-008 / SPK-AT-007: right after a timeout the provider\'s "no record yet" keeps the reservation; the refund settles once the provider shows it', async () => {
    const { paymentAttemptId } = await createCapturedPaymentFixture(t, {
      payerPersonId: payer.personId,
      amountMinor: 10_000,
    });
    const p = provider(t);
    let unsent: CreateRefundRequest | null = null;
    const spy = vi.spyOn(p, 'createRefund').mockImplementationOnce(async (request) => {
      unsent = request; // the request timed out before the provider recorded it
      throw new PaymentOutcomeUnknownError('timeout (simulated)');
    });
    const uncertain = await post(t, `/v1/payments/${paymentAttemptId}/refunds`, finance.header, {
      amountMinor: 6_000,
      reason: 'Timed out',
    });
    spy.mockRestore();
    expect(uncertain.body).toMatchObject({ status: 'unknown', reservationStatus: 'reserved' });
    const early = await post(
      t,
      `/v1/refunds/${uncertain.body.id as string}/reconcile`,
      finance.header,
    );
    expect(early.body).toMatchObject({
      status: 'unknown',
      reservationStatus: 'reserved',
      refundable: { reservedMinor: 6_000 },
    });
    const second = await post(t, `/v1/payments/${paymentAttemptId}/refunds`, finance.header, {
      amountMinor: 6_000,
      reason: 'Second',
    });
    expect(second.status).toBe(409);
    expect(second.body.code).toBe('REFUND_PENDING');
    // The provider then records the refund; the sweep finds it after the threshold.
    await p.createRefund(unsent as unknown as CreateRefundRequest);
    t.clock.advance(16 * MINUTE);
    await worker(t).runOnce();
    const settled = await t.http
      .get(`/v1/refunds/${uncertain.body.id as string}`)
      .set(finance.header);
    expect(settled.body).toMatchObject({
      status: 'succeeded',
      reservationStatus: 'settled',
      refundable: { refundedMinor: 6_000, reservedMinor: 0 },
    });
    await drain(t);
  });

  it('SPK-PAY-008: a refund the provider still has no record of after the threshold is failed and released, forced or swept', async () => {
    const { paymentAttemptId } = await createCapturedPaymentFixture(t, {
      payerPersonId: payer.personId,
      amountMinor: 10_000,
    });
    const p = provider(t);
    const spy = vi.spyOn(p, 'createRefund').mockImplementation(async () => {
      throw new PaymentOutcomeUnknownError('never reached the provider (simulated)');
    });
    const forced = await post(t, `/v1/payments/${paymentAttemptId}/refunds`, finance.header, {
      amountMinor: 3_000,
      reason: 'Forced',
    });
    const swept = await post(t, `/v1/payments/${paymentAttemptId}/refunds`, finance.header, {
      amountMinor: 3_000,
      reason: 'Swept',
    });
    spy.mockRestore();
    expect([forced.body.status, swept.body.status]).toEqual(['unknown', 'unknown']);
    t.clock.advance(16 * MINUTE);
    const reconciled = await post(
      t,
      `/v1/refunds/${forced.body.id as string}/reconcile`,
      finance.header,
    );
    expect(reconciled.body).toMatchObject({
      status: 'failed',
      reservationStatus: 'released',
      failureReason: 'provider_has_no_record',
    });
    await worker(t).runOnce();
    const sweptNow = await t.http.get(`/v1/refunds/${swept.body.id as string}`).set(finance.header);
    expect(sweptNow.body).toMatchObject({
      status: 'failed',
      reservationStatus: 'released',
      refundable: { reservedMinor: 0, refundedMinor: 0, availableMinor: 10_000 },
    });
    await drain(t);
  });

  it('SPK-PAY-008 (§5.2): a refund an earlier provider holds is never asked about at this one, and keeps its reservation', async () => {
    const { paymentAttemptId } = await createCapturedPaymentFixture(t, {
      payerPersonId: payer.personId,
      amountMinor: 10_000,
    });
    const p = provider(t);
    const lost = vi.spyOn(p, 'createRefund').mockImplementation(async () => {
      throw new PaymentOutcomeUnknownError('no answer (simulated)');
    });
    const refund = await post(t, `/v1/payments/${paymentAttemptId}/refunds`, finance.header, {
      amountMinor: 3_000,
      reason: 'Before the change of provider',
    });
    lost.mockRestore();
    expect(refund.body.status).toBe('unknown');
    await t.db
      .updateTable('refund_attempts')
      .set({ provider: 'earlier-payments' })
      .where('id', '=', refund.body.id as string)
      .execute();
    t.clock.advance(16 * MINUTE);
    const asked = vi.spyOn(p, 'retrieveRefund');
    await worker(t).runOnce();
    const byHand = await post(
      t,
      `/v1/refunds/${refund.body.id as string}/reconcile`,
      finance.header,
    );
    expect(asked).not.toHaveBeenCalled();
    asked.mockRestore();
    // "No record" at another provider says nothing about it: nothing is released, nothing failed.
    expect(byHand.body).toMatchObject({
      status: 'unknown',
      refundable: { reservedMinor: 3_000, availableMinor: 7_000 },
    });
    await drain(t);
  });

  it('R4-PROVIDER-OUTCOMES-02 (§4.11, SPK-PAY-008, SPK-PAY-010): a refund the provider reports failed after it succeeded is reversed once: refundable again, a reversing journal, the conflict open for finance', async () => {
    const { paymentAttemptId } = await createCapturedPaymentFixture(t, {
      payerPersonId: payer.personId,
      amountMinor: 10_000,
    });
    const refundsBefore = await balanceOf(t, 'refunds');
    const processorBefore = await balanceOf(t, 'cash_processor');
    const first = await post(t, `/v1/payments/${paymentAttemptId}/refunds`, finance.header, {
      amountMinor: 6_000,
      reason: 'Refund the provider later reports failed',
    });
    expect(first.body).toMatchObject({ status: 'succeeded', reservationStatus: 'settled' });
    const refundId = first.body.id as string;
    // The provider reports the refund failed after all; the webhook is delivered twice.
    provider(t).settleRefund(refundId, 'failed');
    const event = provider(t).refundWebhook(refundId);
    await deliver(t, event);
    await deliver(t, event);
    await processInbox(t);
    // A later failure report of the same refund (another event) books nothing more.
    await deliver(t, provider(t).refundWebhook(refundId, { eventId: `evt_${newId()}` }));
    await processInbox(t);
    const reversed = await t.http.get(`/v1/refunds/${refundId}`).set(finance.header);
    expect(reversed.body).toMatchObject({
      status: 'succeeded',
      reservationStatus: 'settled',
      refundable: {
        capturedMinor: 10_000,
        refundedMinor: 0,
        reversedMinor: 6_000,
        reservedMinor: 0,
        availableMinor: 10_000,
      },
    });
    expect(reversed.body.reversedAt).toEqual(t.clock.now().toISOString());
    const payment = await t.http.get(`/v1/payments/${paymentAttemptId}`).set(finance.header);
    expect(payment.body.refundableMinor).toBe(10_000);
    // The payment's refund list (staff and the payer read the same detail) shows the refund as
    // reversed, so no client reads it as money returned.
    const reversedSummary = {
      id: refundId,
      status: 'succeeded',
      amountMinor: 6_000,
      reversedAt: t.clock.now().toISOString(),
    };
    expect(payment.body.refunds).toEqual([expect.objectContaining(reversedSummary)]);
    const mine = await t.http.get(`/v1/payments/${paymentAttemptId}`).set(payer.header);
    expect(mine.status).toBe(200);
    expect(mine.body.refunds).toEqual([expect.objectContaining(reversedSummary)]);
    // An event names the reversal for its consumers, once however often the provider repeats it.
    const reversedEvents = await t.db
      .selectFrom('outbox_events')
      .select('payload')
      .where('event_type', '=', 'finance.refund_reversed')
      .where('aggregate_id', '=', refundId)
      .execute();
    expect(reversedEvents).toHaveLength(1);
    expect(reversedEvents[0]?.payload).toMatchObject({
      refundAttemptId: refundId,
      paymentAttemptId,
      amountMinor: 6_000,
      currency: 'USD',
      purpose: 'customer_refund',
      checkoutId: null,
    });
    // The ledger: one reversing journal of the refund's posting; the books balance again.
    const journals = await t.db
      .selectFrom('journals')
      .select(['purpose', 'reversal_of_journal_id'])
      .where('source_type', '=', 'refund')
      .where('source_id', '=', refundId)
      .orderBy('purpose')
      .execute();
    expect(journals.map((j) => j.purpose)).toEqual(['refund_reversed', 'refund_settled']);
    expect(journals[0]?.reversal_of_journal_id).not.toBeNull();
    expect(await balanceOf(t, 'refunds')).toBe(refundsBefore);
    expect(await balanceOf(t, 'cash_processor')).toBe(processorBefore);
    const totals = await ledgerTotals(t);
    expect(totals.debits).toBe(totals.credits);
    // The finance operator still reviews it.
    const conflicts = await t.db
      .selectFrom('operational_exceptions')
      .select(['severity', 'status', 'details'])
      .where('category', '=', 'finance.refund_evidence_conflict')
      .where('affected_id', '=', refundId)
      .execute();
    expect(conflicts).toHaveLength(1);
    expect(conflicts[0]).toMatchObject({ severity: 'critical', status: 'open' });
    expect(conflicts[0]?.details).toMatchObject({ reversed: true, reportedStatus: 'failed' });
    // The money is refundable again: a new refund of the same amount is accepted.
    const again = await post(t, `/v1/payments/${paymentAttemptId}/refunds`, finance.header, {
      amountMinor: 10_000,
      reason: 'Refund again in full',
    });
    expect(again.status).toBe(201);
    expect(again.body).toMatchObject({
      status: 'succeeded',
      refundable: { refundedMinor: 10_000, reversedMinor: 6_000, availableMinor: 0 },
    });
    // A later success report of the reversed refund contradicts it again; nothing is booked.
    provider(t).settleRefund(refundId, 'succeeded');
    await deliver(t, provider(t).refundWebhook(refundId, { eventId: `evt_${newId()}` }));
    await processInbox(t);
    const funds = await refundable(t, paymentAttemptId);
    expect(funds).toMatchObject({
      refunded_minor: 16_000,
      reversed_minor: 6_000,
      reserved_minor: 0,
    });
    const reopened = await t.db
      .selectFrom('operational_exceptions')
      .select('title')
      .where('category', '=', 'finance.refund_evidence_conflict')
      .where('affected_id', '=', refundId)
      .orderBy('opened_at')
      .execute();
    expect(reopened.map((e) => e.title)).toContain(
      'Conflicting refund evidence (succeeded after reversal); nothing was changed',
    );
    await drain(t);
  });
});
