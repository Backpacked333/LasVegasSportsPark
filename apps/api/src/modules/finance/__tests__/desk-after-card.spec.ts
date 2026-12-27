import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { TestApp } from '../../../testing';
import { FakePaymentTokens } from '../providers/fake-payment.provider';
import { createCreditFixture } from '../testing/finance-fixtures';
import {
  adult,
  basketFor,
  drain,
  financeTestApp,
  offering,
  post,
  quoteFor,
  staff,
  type Actor,
} from './support';

/**
 * SPK-PAY-012, §4.11: a card payment failed and the family pays at the desk instead. The same
 * checkout is finished with the money taken; nothing is registered or charged twice.
 */
describe('SPK-PAY-012: paying at the desk after a card payment failed', () => {
  let t: TestApp;
  let desk: Actor;

  beforeAll(async () => {
    t = await financeTestApp();
    desk = await staff(t, ['front_desk']);
  });
  afterAll(async () => {
    await t.close();
  });

  const cash = () => ({
    tenderKind: 'cash',
    facilityId: t.facilityId,
    evidence: { reference: 'Drawer 1' },
  });

  async function started(paymentMethodToken: string, quoteExtra: Record<string, unknown> = {}) {
    const parent = await adult(t);
    const setup = await offering(t, { basePriceMinor: 12_000 });
    const { basketId } = await basketFor(t, parent, [setup]);
    const quote = await quoteFor(t, parent, basketId, quoteExtra);
    const checkout = await post(t, '/v1/registration-checkouts', parent.header, {
      quoteId: quote.id,
      payment: { method: 'provider', paymentMethodToken },
    });
    expect(checkout.status, JSON.stringify(checkout.body)).toBe(201);
    return { parent, basketId, quoteId: quote.id, checkout: checkout.body };
  }

  it('the desk is told the checkout exists, finishes it with cash, and one place is confirmed', async () => {
    const { parent, basketId, quoteId, checkout } = await started(FakePaymentTokens.decline);
    expect(checkout.status).toBe('awaiting_payment');
    // Before, this answered 201 with the unpaid checkout and the cash was recorded nowhere.
    const again = await post(t, '/v1/registration-checkouts', desk.header, {
      quoteId,
      payment: { method: 'cash', ...cash() },
    });
    expect(again.status).toBe(409);
    expect(again.body.details).toEqual({
      code: 'CHECKOUT_EXISTS',
      checkoutId: checkout.id,
      status: 'awaiting_payment',
      paymentKind: 'provider',
    });
    const paid = await post(t, `/v1/registration-checkouts/${checkout.id}/payments`, desk.header, {
      tender: cash(),
    });
    expect(paid.status, JSON.stringify(paid.body)).toBe(201);
    expect(paid.body).toMatchObject({
      id: checkout.id,
      status: 'completed',
      receipt: { sourceKind: 'cash_tender', amountMinor: 12_000 },
    });
    await drain(t);
    const basket = await t.http.get(`/v1/baskets/${basketId}`).set(parent.header);
    expect(basket.body.status).toBe('fulfilled');
    const orders = await t.db
      .selectFrom('orders')
      .select('id')
      .where('basket_id', '=', basketId)
      .execute();
    expect(orders).toHaveLength(1);
    const enrollments = await t.db
      .selectFrom('enrollments')
      .select('status')
      .where('id', 'in', paid.body.enrollmentIds as string[])
      .execute();
    expect(enrollments.map((e) => e.status)).toEqual(['confirmed']);
    const tenders = await t.http
      .get('/v1/cash-tenders')
      .query({ orderId: checkout.orderId })
      .set(desk.header);
    expect(tenders.body.items).toHaveLength(1);
    // A second press takes nothing more.
    const twice = await post(t, `/v1/registration-checkouts/${checkout.id}/payments`, desk.header, {
      tender: cash(),
    });
    expect(twice.status).toBe(409);
    const later = await post(t, '/v1/registration-checkouts', parent.header, {
      quoteId,
      payment: { method: 'provider', paymentMethodToken: FakePaymentTokens.succeed },
    });
    expect(later.status).toBe(409);
    expect(later.body).toMatchObject({
      message: 'This registration is already paid.',
      details: { code: 'CHECKOUT_EXISTS', status: 'completed' },
    });
  });

  it('SPK-PAY-007: no money is taken at the desk while the outcome of the card payment is not known', async () => {
    for (const token of [FakePaymentTokens.timeout, FakePaymentTokens.processing]) {
      const { checkout } = await started(token);
      const paid = await post(
        t,
        `/v1/registration-checkouts/${checkout.id}/payments`,
        desk.header,
        { tender: cash() },
      );
      expect(paid.status).toBe(409);
      expect(paid.body.code).toBe('PAYMENT_OUTCOME_UNKNOWN');
      const tenders = await t.http
        .get('/v1/cash-tenders')
        .query({ orderId: checkout.orderId })
        .set(desk.header);
      expect(tenders.body.items).toEqual([]);
    }
  });

  it('SPK-IAM-001: a family cannot record its own cash, and one way of paying is named', async () => {
    const { parent, checkout } = await started(FakePaymentTokens.decline);
    const own = await post(t, `/v1/registration-checkouts/${checkout.id}/payments`, parent.header, {
      tender: cash(),
    });
    expect(own.status).toBe(403);
    const both = await post(t, `/v1/registration-checkouts/${checkout.id}/payments`, desk.header, {
      tender: cash(),
      paymentMethodToken: FakePaymentTokens.succeed,
    });
    expect(both.status).toBe(400);
  });

  it('the money is refused when the hold on the place ended', async () => {
    const { checkout } = await started(FakePaymentTokens.decline);
    t.clock.advance(24 * 3_600_000);
    const paid = await post(t, `/v1/registration-checkouts/${checkout.id}/payments`, desk.header, {
      tender: cash(),
    });
    expect(paid.status).toBe(409);
  });

  it('SPK-PAY-009: a credit that covers the whole price completes the registration with no payment', async () => {
    const parent = await adult(t);
    const creditId = await createCreditFixture(t, {
      ownerPersonId: parent.personId,
      amountMinor: 20_000,
    });
    const setup = await offering(t, { basePriceMinor: 12_000 });
    const { basketId } = await basketFor(t, parent, [setup]);
    const quote = await quoteFor(t, desk, basketId, { creditIds: [creditId] });
    expect(quote.dueNowMinor).toBe(0);
    const checkout = await post(t, '/v1/registration-checkouts', desk.header, {
      quoteId: quote.id,
    });
    expect(checkout.status, JSON.stringify(checkout.body)).toBe(201);
    expect(checkout.body).toMatchObject({ status: 'completed', receipt: null });
    const credit = await t.http.get(`/v1/credits/${creditId}`).set(parent.header);
    expect(credit.body).toMatchObject({ remainingMinor: 8_000, status: 'active' });
  });
});
