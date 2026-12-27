import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { TestApp } from '../../../testing';
import {
  adult,
  basketFor,
  drain,
  financeTestApp,
  offering,
  post,
  quoteFor,
  staff,
} from './support';

/**
 * SPK-PAY-012, SPK-REG-006: the pilot's whole path. A family reserves in the app, the desk finds
 * it by its code, takes the money on the complex's own terminal, by cash or by check, and the
 * registration is confirmed.
 */
describe('SPK-PAY-012: paying for a place that was reserved in the app', () => {
  let t: TestApp;

  beforeAll(async () => {
    t = await financeTestApp({ env: { PAYMENT_PROVIDER: 'none' } });
  });
  afterAll(async () => {
    await t.close();
  });

  it.each([
    ['cash', 'Drawer 1'],
    ['check', 'Check 1042'],
    ['external_terminal', 'Slip 88213'],
  ] as const)(
    'found by its code the next day, paid by %s: confirmed, with a receipt',
    async (tenderKind, reference) => {
      const parent = await adult(t);
      const desk = await staff(t, ['front_desk']);
      const setup = await offering(t, { basePriceMinor: 12_500 });
      const { basketId, body } = await basketFor(t, parent, [setup]);
      const reserved = await post(t, `/v1/baskets/${basketId}/reserve-for-desk`, parent.header, {
        expectedRevision: body['revision'],
      });
      expect(reserved.status, JSON.stringify(reserved.body)).toBe(200);
      const code = reserved.body.deskReservation.code as string;

      t.clock.advance(20 * 3_600_000);
      await drain(t);
      const found = await t.http.get('/v1/desk-reservations').query({ q: code }).set(desk.header);
      expect(found.body.items.map((i: { basketId: string }) => i.basketId)).toEqual([basketId]);

      const quote = await quoteFor(t, desk, basketId);
      expect(quote.payerPersonId).toBe(parent.personId);
      const checkout = await post(t, '/v1/registration-checkouts', desk.header, {
        quoteId: quote.id,
        payment: {
          method: 'cash',
          tenderKind,
          facilityId: t.facilityId,
          evidence: { reference },
        },
      });
      expect(checkout.status, JSON.stringify(checkout.body)).toBe(201);
      expect(checkout.body).toMatchObject({
        status: 'completed',
        receipt: { sourceKind: 'cash_tender', amountMinor: 12_500 },
      });
      await drain(t);
      const basket = await t.http.get(`/v1/baskets/${basketId}`).set(parent.header);
      expect(basket.body.status).toBe('fulfilled');
      expect(basket.body.deskReservation).toMatchObject({ code, status: 'paid' });
      // SPK-REG-006: nobody is reminded of a place that is paid, up to and past its deadline.
      t.clock.advance(20 * 3_600_000);
      await drain(t);
      // Paid is not "released": nobody is told the place is gone.
      const told = await t.db
        .selectFrom('notifications')
        .select('title')
        .where('subject_type', '=', 'desk_reservation')
        .where('subject_id', '=', basket.body.deskReservation.id as string)
        .orderBy('created_at')
        .orderBy('id')
        .execute();
      expect(told.map((n) => n.title.split(':')[0])).toEqual(['Reserved', 'Not paid yet']);
      const after = await t.http.get('/v1/desk-reservations').query({ q: code }).set(desk.header);
      expect(after.body.items).toEqual([]);
    },
  );
});
