import type { PaymentDispute } from '@sportspark/contracts';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { TestApp } from '../../../testing';
import { FAKE_DISPUTE_FEE_MINOR, FakePaymentTokens } from '../providers/fake-payment.provider';
import { createObligationFixture } from '../testing/finance-fixtures';
import {
  adult,
  balanceOf,
  deliver,
  financeTestApp,
  ledgerTotals,
  post,
  processInbox,
  provider,
  staff,
  worker,
  type Actor,
} from './support';

const DAY = 86_400_000;

/**
 * Disputes (chargebacks) from the provider's events (SPK-PAY-008/010/011, §4.11 "provider money
 * facts stay visible"; DEC-019 pending).
 */
describe('SPK-PAY-011: disputed card payments', () => {
  let t: TestApp;
  let finance: Actor;
  let desk: Actor;
  let payer: Actor;

  beforeAll(async () => {
    t = await financeTestApp();
    finance = await staff(t, ['finance_operator']);
    desk = await staff(t, ['front_desk']);
  });
  afterAll(async () => {
    await t?.close();
  });
  beforeEach(async () => {
    payer = await adult(t);
  });

  async function paid(amountMinor: number): Promise<{ paymentId: string; obligationId: string }> {
    const obligationId = await createObligationFixture(t, {
      debtorPersonId: payer.personId,
      amountMinor,
    });
    const res = await post(t, `/v1/obligations/${obligationId}/payments`, payer.header, {
      paymentMethodToken: FakePaymentTokens.succeed,
    });
    expect(res.body.payment.status).toBe('succeeded');
    return { paymentId: res.body.payment.id as string, obligationId };
  }
  const open = (paymentId: string, options: { inquiry?: boolean } = {}) =>
    provider(t).openDispute(paymentId, { at: t.clock.now(), ...options });
  /** The provider says how the dispute stands, and the inbox applies it. */
  async function told(reference: string, event = provider(t).disputeWebhook(reference)) {
    const res = await deliver(t, event);
    expect(res.status, JSON.stringify(res.body)).toBe(202);
    await processInbox(t);
    return event;
  }
  const accounts = async () => ({
    held: await balanceOf(t, 'disputed_funds'),
    lost: await balanceOf(t, 'dispute_losses'),
    fees: await balanceOf(t, 'processor_fees'),
    cash: await balanceOf(t, 'cash_processor'),
  });
  const change = (a: Awaited<ReturnType<typeof accounts>>, b: typeof a) => ({
    held: b.held - a.held,
    lost: b.lost - a.lost,
    fees: b.fees - a.fees,
    cash: b.cash - a.cash,
  });
  const disputesOf = async (paymentId: string) =>
    (
      await t.http
        .get('/v1/payment-disputes')
        .query({ paymentAttemptId: paymentId })
        .set(finance.header)
    ).body.items as Array<Record<string, unknown> & { id: string }>;
  const refund = (paymentId: string, amountMinor: number) =>
    post(t, `/v1/payments/${paymentId}/refunds`, finance.header, {
      amountMinor,
      reason: 'The family asked for it back',
    });
  const openTasks = async (category: string, disputeId: string) =>
    t.db
      .selectFrom('operational_exceptions')
      .select(['title', 'severity', 'owner_queue', 'details'])
      .where('category', '=', category)
      .where('affected_id', '=', disputeId)
      .where('status', 'in', ['open', 'acknowledged'] as never)
      .execute();

  it('SPK-PAY-010/011: opened: the money and the fee leave the processor account, finance is told until when to answer', async () => {
    const { paymentId, obligationId } = await paid(20_000);
    const before = await accounts();
    const reference = open(paymentId);
    await told(reference);
    expect(change(before, await accounts())).toEqual({
      held: 20_000,
      lost: 0,
      fees: FAKE_DISPUTE_FEE_MINOR,
      cash: -20_000 - FAKE_DISPUTE_FEE_MINOR,
    });
    const [dispute] = await disputesOf(paymentId);
    const replyBy = new Date(t.clock.now().getTime() + 7 * DAY).toISOString();
    expect(dispute).toMatchObject({
      paymentAttemptId: paymentId,
      status: 'needs_response',
      amountMinor: 20_000,
      withheldMinor: 20_000,
      lostMinor: 0,
      feeMinor: FAKE_DISPUTE_FEE_MINOR,
      replyBy,
      resolvedAt: null,
      providerReference: reference,
    });
    const tasks = await openTasks('finance.payment_disputed', dispute?.id as string);
    expect(tasks).toHaveLength(1);
    expect(tasks[0]).toMatchObject({ severity: 'critical', owner_queue: 'finance_operator' });
    expect(tasks[0]?.title).toContain(replyBy.slice(0, 10));
    // The family still paid: nothing is asked of them again while the bank decides.
    const obligation = await t.http.get(`/v1/obligations/${obligationId}`).set(payer.header);
    expect(obligation.body.status).toBe('settled');
  });

  it('SPK-PAY-008: no refund of a disputed payment while it is undecided, by the service and by the database', async () => {
    const { paymentId } = await paid(9_000);
    const reference = open(paymentId);
    await told(reference);
    for (const status of ['needs_response', 'under_review'] as const) {
      if (status === 'under_review') {
        provider(t).moveDispute(reference, status);
        await told(reference);
      }
      const refused = await refund(paymentId, 1_000);
      expect(refused.status, JSON.stringify(refused.body)).toBe(409);
      expect(refused.body.details.code).toBe('PAYMENT_DISPUTED');
      expect(refused.body.message).toMatch(/bank/u);
    }
    const rows = await t.db
      .selectFrom('refund_attempts')
      .select('id')
      .where('payment_attempt_id', '=', paymentId)
      .execute();
    expect(rows).toEqual([]);
  });

  it('SPK-PAY-010/011: won: the money comes back, the fee does not, the task closes and refunds work again', async () => {
    const { paymentId } = await paid(7_000);
    const before = await accounts();
    const reference = open(paymentId);
    await told(reference);
    provider(t).moveDispute(reference, 'won');
    await told(reference);
    expect(change(before, await accounts())).toEqual({
      held: 0,
      lost: 0,
      fees: FAKE_DISPUTE_FEE_MINOR,
      cash: -FAKE_DISPUTE_FEE_MINOR,
    });
    const [dispute] = await disputesOf(paymentId);
    expect(dispute).toMatchObject({ status: 'won', withheldMinor: 0, lostMinor: 0 });
    expect(dispute?.['resolvedAt']).not.toBeNull();
    expect(await openTasks('finance.payment_disputed', dispute?.id as string)).toEqual([]);
    const refunded = await refund(paymentId, 7_000);
    expect(refunded.status, JSON.stringify(refunded.body)).toBe(201);
    await worker(t).runOnce();
  });

  it('SPK-PAY-008/010/011: lost: what the bank kept is written off, is not refundable, and finance decides about the family', async () => {
    const { paymentId, obligationId } = await paid(6_000);
    const before = await accounts();
    const reference = open(paymentId);
    await told(reference);
    provider(t).moveDispute(reference, 'lost');
    await told(reference);
    expect(change(before, await accounts())).toEqual({
      held: 0,
      lost: 6_000,
      fees: FAKE_DISPUTE_FEE_MINOR,
      cash: -6_000 - FAKE_DISPUTE_FEE_MINOR,
    });
    const [dispute] = await disputesOf(paymentId);
    expect(dispute).toMatchObject({ status: 'lost', withheldMinor: 0, lostMinor: 6_000 });
    const tasks = await openTasks('finance.dispute_lost', dispute?.id as string);
    expect(tasks.map((x) => x.title)).toEqual([
      'A disputed card payment was lost; decide whether the customer still owes it',
    ]);
    expect((await refund(paymentId, 1)).status).toBe(409);
    const obligation = await t.http.get(`/v1/obligations/${obligationId}`).set(payer.header);
    expect(obligation.body.status).toBe('settled');
  });

  it('§4.11 step 6: a repeated event, and the same news under another event id, change nothing', async () => {
    const { paymentId } = await paid(5_000);
    const reference = open(paymentId);
    const event = await told(reference);
    const after = await accounts();
    expect((await deliver(t, event)).body.duplicate).toBe(true);
    await told(reference, provider(t).disputeWebhook(reference));
    expect(await accounts()).toEqual(after);
    expect(await disputesOf(paymentId)).toHaveLength(1);
  });

  it('§4.11 step 6: events out of order end in the same place: the decision first, its opening later', async () => {
    const { paymentId } = await paid(5_500);
    const before = await accounts();
    const reference = open(paymentId);
    const opening = provider(t).disputeWebhook(reference);
    provider(t).moveDispute(reference, 'won');
    await told(reference); // the decision overtakes the opening
    await told(reference, opening);
    const [dispute] = await disputesOf(paymentId);
    expect(dispute).toMatchObject({ status: 'won', withheldMinor: 0 });
    expect(change(before, await accounts())).toEqual({
      held: 0,
      lost: 0,
      fees: FAKE_DISPUTE_FEE_MINOR,
      cash: -FAKE_DISPUTE_FEE_MINOR,
    });

    const other = await paid(5_600);
    const second = open(other.paymentId);
    const demand = provider(t).disputeWebhook(second);
    provider(t).moveDispute(second, 'lost');
    await told(second);
    await told(second, demand);
    expect((await disputesOf(other.paymentId))[0]).toMatchObject({
      status: 'lost',
      lostMinor: 5_600,
    });
  });

  it('SPK-PAY-011: a question of the bank takes no money and blocks no refund; it can become a dispute or close', async () => {
    const { paymentId } = await paid(4_000);
    const before = await accounts();
    const reference = open(paymentId, { inquiry: true });
    await told(reference);
    expect(change(before, await accounts())).toEqual({ held: 0, lost: 0, fees: 0, cash: 0 });
    const [dispute] = await disputesOf(paymentId);
    expect(dispute).toMatchObject({ status: 'inquiry', withheldMinor: 0 });
    expect(await openTasks('finance.payment_disputed', dispute?.id as string)).toHaveLength(1);
    const refunded = await refund(paymentId, 500);
    expect(refunded.status, JSON.stringify(refunded.body)).toBe(201);
    await worker(t).runOnce();
    provider(t).moveDispute(reference, 'closed');
    await told(reference);
    expect((await disputesOf(paymentId))[0]).toMatchObject({ status: 'closed' });
    expect(await openTasks('finance.payment_disputed', dispute?.id as string)).toEqual([]);
  });

  it('SPK-PAY-011: a lost dispute looked at again and won gives the written-off money back', async () => {
    const { paymentId } = await paid(3_500);
    const before = await accounts();
    const reference = open(paymentId);
    await told(reference);
    provider(t).moveDispute(reference, 'lost');
    await told(reference);
    provider(t).moveDispute(reference, 'appealed');
    await told(reference);
    expect((await disputesOf(paymentId))[0]).toMatchObject({
      status: 'appealed',
      withheldMinor: 3_500,
      lostMinor: 0,
    });
    provider(t).moveDispute(reference, 'won');
    await told(reference);
    expect(change(before, await accounts())).toMatchObject({ held: 0, lost: 0 });
    const totals = await ledgerTotals(t);
    expect(totals.debits).toBe(totals.credits);
  });

  it('§4.11: a dispute about a payment nobody here knows is raised for finance, not dropped', async () => {
    const { paymentId } = await paid(1_200);
    const reference = open(paymentId);
    const event = provider(t).disputeWebhook(reference, { chargeReference: 'fp_unknown' });
    await told(reference, event);
    expect(await disputesOf(paymentId)).toEqual([]);
    const raised = await t.db
      .selectFrom('operational_exceptions')
      .select(['title', 'owner_queue'])
      .where('category', '=', 'finance.unmatched_provider_event')
      .execute();
    expect(raised).toContainEqual({
      title: 'A dispute event from the provider matches no recorded dispute',
      owner_queue: 'finance_operator',
    });
  });

  it('SPK-IAM-001, §4.10: the desk and finance read disputes; a program manager and the payer do not', async () => {
    const { paymentId } = await paid(1_100);
    await told(open(paymentId));
    const [dispute] = await disputesOf(paymentId);
    for (const reader of [desk, finance]) {
      const one = await t.http.get(`/v1/payment-disputes/${dispute?.id}`).set(reader.header);
      expect(one.status).toBe(200);
    }
    for (const reader of [await staff(t, ['program_manager']), payer]) {
      expect((await t.http.get('/v1/payment-disputes').set(reader.header)).status).toBe(403);
      expect(
        (await t.http.get(`/v1/payment-disputes/${dispute?.id}`).set(reader.header)).status,
      ).toBe(403);
    }
  });

  it('SPK-PAY-011: the reconciliation report shows the disputes of the period and what is held now', async () => {
    const { paymentId } = await paid(10_000);
    await told(open(paymentId));
    const at = t.clock.now().getTime();
    const report = await t.http
      .get('/v1/finance/reconciliation-report')
      .query({ from: new Date(at - DAY).toISOString(), to: new Date(at + DAY).toISOString() })
      .set(finance.header);
    expect(report.status, JSON.stringify(report.body)).toBe(200);
    const all = (await t.http.get('/v1/payment-disputes?limit=100').set(finance.header)).body
      .items as PaymentDispute[];
    const undecided = ['inquiry', 'needs_response', 'under_review', 'appealed'];
    const sum = (pick: (d: (typeof all)[number]) => number) =>
      all.reduce((total, d) => total + pick(d), 0);
    expect(report.body.disputes).toEqual({
      count: all.length,
      openCount: all.filter((d) => undecided.includes(d.status)).length,
      withheldMinor: sum((d) => d.withheldMinor),
      lostMinor: sum((d) => d.lostMinor),
      feesMinor: sum((d) => d.feeMinor),
      nextReplyBy: expect.any(String),
    });
  });
});
