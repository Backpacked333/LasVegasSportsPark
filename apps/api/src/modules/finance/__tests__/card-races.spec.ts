import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { Inbox } from '../../../kernel';
import type { TestApp } from '../../../testing';
import { PAYMENT_PROVIDER_PORT, type PaymentProviderPort } from '../finance.ports';
import { fakeFeeFor } from '../providers/fake-payment.provider';
import { ProviderCustomersService } from '../services/provider-customers.service';
import { createObligationFixture } from '../testing/finance-fixtures';
import {
  adult,
  balanceOf,
  deliver,
  drain,
  financeTestApp,
  ledgerTotals,
  MINUTE,
  post,
  processInbox,
  provider,
  savedCard,
  staff,
  worker,
  type Actor,
} from './support';

/**
 * SPK-PAY-007, SPK-PAY-008, SPK-PAY-012: what happens at the same moment to one card payment.
 * PGlite runs the transactions one after another; under TEST_DATABASE_URL they really overlap, and
 * the outcome must be the same: one payment of one debt, whoever comes first.
 */
describe('card payments under concurrency (PGlite and TEST_DATABASE_URL)', () => {
  let t: TestApp;
  let desk: Actor;
  let finance: Actor;
  const ROUNDS = [1, 2, 3, 4];

  beforeAll(async () => {
    t = await financeTestApp();
    desk = await staff(t, ['front_desk']);
    finance = await staff(t, ['finance_operator']);
  });
  afterAll(async () => {
    await t?.close();
  });

  async function onThePage(amountMinor: number) {
    const payer = await adult(t);
    const obligationId = await createObligationFixture(t, {
      debtorPersonId: payer.personId,
      amountMinor,
    });
    const res = await start(payer, obligationId);
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    return { payer, obligationId, paymentId: res.body.payment.id as string };
  }
  const start = (payer: Actor, obligationId: string) =>
    post(t, `/v1/obligations/${obligationId}/payments`, payer.header, { cardPage: true });
  const tender = (obligationId: string, amountMinor: number) =>
    post(t, '/v1/cash-tenders', desk.header, {
      obligationId,
      amountMinor,
      currency: 'USD',
      tenderKind: 'cash',
      facilityId: t.facilityId,
      evidence: { reference: 'Drawer 1' },
    });
  const receiptsOf = (obligationId: string) =>
    t.db
      .selectFrom('receipts')
      .select(['source_kind', 'amount_minor'])
      .where('obligation_id', '=', obligationId)
      .execute();
  const attemptsOf = (obligationId: string) =>
    t.db
      .selectFrom('payment_attempts')
      .select(['id', 'status'])
      .where('obligation_id', '=', obligationId)
      .execute();

  it('SPK-PAY-007: the webhook, the payer’s check and the worker all report one capture: one receipt', async () => {
    for (const round of ROUNDS) {
      const { payer, obligationId, paymentId } = await onThePage(1_000 + round);
      provider(t).settlePayment(paymentId, 'succeeded');
      await deliver(t, provider(t).paymentWebhook(paymentId));
      await deliver(t, provider(t).paymentWebhook(paymentId));
      const inbox = t.app.get(Inbox);
      const answers = await Promise.all([
        post(t, `/v1/payments/${paymentId}/check`, payer.header),
        post(t, `/v1/payments/${paymentId}/check`, payer.header),
        inbox.runOnce(50),
        inbox.runOnce(50),
      ]);
      expect([answers[0].status, answers[1].status]).toEqual([201, 201]);
      await processInbox(t);
      expect(await receiptsOf(obligationId)).toEqual([
        { source_kind: 'payment_attempt', amount_minor: 1_000 + round },
      ]);
    }
  });

  it('SPK-PAY-012: cash at the desk while the page is being paid: one of them, never both', async () => {
    for (const round of ROUNDS) {
      const amount = 2_000 + round;
      const { obligationId, paymentId } = await onThePage(amount);
      provider(t).settlePayment(paymentId, 'succeeded');
      await deliver(t, provider(t).paymentWebhook(paymentId));
      const [cash] = await Promise.all([
        tender(obligationId, amount),
        t.app.get(Inbox).runOnce(50),
      ]);
      expect(cash.status, JSON.stringify(cash.body)).toBe(409);
      await processInbox(t);
      expect(await receiptsOf(obligationId)).toEqual([
        { source_kind: 'payment_attempt', amount_minor: amount },
      ]);
    }
  });

  it('SPK-PAY-012: cash at the desk while the family opens another page: when the cash is taken, no page stays open', async () => {
    for (const round of ROUNDS) {
      const amount = 3_000 + round;
      const { payer, obligationId } = await onThePage(amount);
      const [cash, page] = await Promise.all([
        tender(obligationId, amount),
        start(payer, obligationId),
      ]);
      expect([201, 409]).toContain(cash.status);
      expect([201, 409]).toContain(page.status);
      const attempts = await attemptsOf(obligationId);
      const open = attempts.filter((a) => !['canceled', 'failed'].includes(a.status));
      const receipts = await receiptsOf(obligationId);
      if (cash.status === 201) {
        expect(receipts).toEqual([{ source_kind: 'cash_tender', amount_minor: amount }]);
        expect(open).toEqual([]);
      } else {
        expect(receipts).toEqual([]);
        expect(open.length).toBeLessThanOrEqual(1);
      }
    }
  });

  it('SPK-PAY-007: the payer starts twice at once: at most one page can take money', async () => {
    for (const round of ROUNDS) {
      const payer = await adult(t);
      const obligationId = await createObligationFixture(t, {
        debtorPersonId: payer.personId,
        amountMinor: 4_000 + round,
      });
      const answers = await Promise.all([start(payer, obligationId), start(payer, obligationId)]);
      expect(answers.some((a) => a.status === 201)).toBe(true);
      for (const a of answers) expect([201, 409]).toContain(a.status);
      const open = (await attemptsOf(obligationId)).filter((a) => a.status === 'action_required');
      expect(open).toHaveLength(1);
    }
  });

  it('SPK-PAY-011: two workers and a webhook learn the fee at once: booked once', async () => {
    for (const round of ROUNDS) {
      const { obligationId, paymentId } = await onThePage(5_000 + round);
      provider(t).scriptLateFees();
      provider(t).settlePayment(paymentId, 'succeeded');
      await deliver(t, provider(t).paymentWebhook(paymentId));
      await processInbox(t);
      expect(await receiptsOf(obligationId)).toHaveLength(1);
      const before = await balanceOf(t, 'processor_fees');
      provider(t).reportFee(paymentId);
      await deliver(t, provider(t).paymentWebhook(paymentId));
      t.clock.advance(11 * MINUTE);
      const passes = await Promise.all([
        worker(t).runOnce(),
        worker(t).runOnce(),
        t.app.get(Inbox).runOnce(50),
      ]);
      expect(passes[0].feesRecorded + passes[1].feesRecorded).toBeLessThanOrEqual(1);
      expect((await balanceOf(t, 'processor_fees')) - before).toBe(fakeFeeFor(5_000 + round));
    }
  });

  it('SPK-PAY-008: a refund and a dispute at once: whichever is second sees the first', async () => {
    for (const round of ROUNDS) {
      const amount = 6_000 + round;
      const { paymentId } = await onThePage(amount);
      provider(t).settlePayment(paymentId, 'succeeded');
      await deliver(t, provider(t).paymentWebhook(paymentId));
      await processInbox(t);
      const reference = provider(t).openDispute(paymentId, { at: t.clock.now() });
      await deliver(t, provider(t).disputeWebhook(reference));
      const refund = () =>
        post(t, `/v1/payments/${paymentId}/refunds`, finance.header, {
          amountMinor: 100,
          reason: 'Asked for',
        });
      const [first] = await Promise.all([refund(), t.app.get(Inbox).runOnce(50)]);
      expect([201, 409]).toContain(first.status);
      if (first.status === 409) expect(first.body.details.code).toBe('PAYMENT_DISPUTED');
      await processInbox(t);
      const [dispute] = await t.db
        .selectFrom('payment_disputes')
        .select('status')
        .where('payment_attempt_id', '=', paymentId)
        .execute();
      expect(dispute?.status).toBe('needs_response');
      expect((await refund()).body.details.code).toBe('PAYMENT_DISPUTED');
    }
    await worker(t).runOnce();
    await drain(t);
    const totals = await ledgerTotals(t);
    expect(totals.debits).toBe(totals.credits);
  });

  it('SPK-PAY-017: two cards added at once share one customer record at the provider', async () => {
    const customers = t.app.get(ProviderCustomersService);
    // Many rounds: the database reports the clash of two equal rows in either of two ways.
    for (let round = 0; round < 40; round += 1) {
      const { personId } = await adult(t);
      const found = await Promise.all(
        [1, 2, 3, 4, 5].map(() => customers.ensure(t.organizationId, personId)),
      );
      expect(new Set(found.map((c) => c.customerReference)).size).toBe(1);
    }
    const payer = await adult(t);
    const { customerReference } = await customers.ensure(t.organizationId, payer.personId);
    await savedCard(t, payer);
    const rows = await t.db
      .selectFrom('payment_provider_customers')
      .select('customer_ref')
      .where('person_id', '=', payer.personId)
      .execute();
    expect(rows).toEqual([{ customer_ref: customerReference }]);
  });

  it('SPK-PAY-017: a customer record of somebody else is refused, never used', async () => {
    const customers = t.app.get(ProviderCustomersService);
    const [first, second] = [await adult(t), await adult(t)];
    const { customerReference } = await customers.ensure(t.organizationId, first.personId);
    const answer = vi
      .spyOn(t.app.get<Required<PaymentProviderPort>>(PAYMENT_PROVIDER_PORT), 'createCustomer')
      .mockResolvedValue({ customerReference: customerReference! });
    await expect(customers.ensure(t.organizationId, second.personId)).rejects.toMatchObject({
      code: 'INTERNAL_ERROR',
    });
    answer.mockRestore();
    expect((await customers.known(t.organizationId, second.personId)).customerReference).toBeNull();
  });
});
