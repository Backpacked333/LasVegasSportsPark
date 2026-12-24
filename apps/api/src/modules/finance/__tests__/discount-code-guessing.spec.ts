import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { TestApp } from '../../../testing';
import { createDiscountFixture } from '../../catalog';
import { adult, basketFor, financeTestApp, offering, post, quoteFor, type Actor } from './support';

/**
 * §4.14, SPK-PAY-003: a promo code is a word people chose, and the price answers which words are
 * codes. A login gets a few tries, never a dictionary.
 */
describe('trying promo codes (§4.14, SPK-PAY-003)', () => {
  let t: TestApp;

  beforeAll(async () => {
    t = await financeTestApp();
  });
  afterAll(async () => {
    await t.close();
  });

  const price = (actor: Actor, basketId: string, discountCodes: string[]) =>
    post(t, '/v1/registration-quotes', actor.header, { basketId, discountCodes });

  it('§4.14: one login tries 60 times in ten minutes, and nobody else has to wait for it', async () => {
    const place = await offering(t, { basePriceMinor: 10_000 });
    const code = 'SUMMERCAMP';
    await createDiscountFixture(t, {
      code,
      amountKind: 'percentage',
      amountValue: 1_000,
      eligibilityRules: { offeringIds: [place.offeringId] },
    });
    const guesser = await adult(t);
    const { basketId } = await basketFor(t, guesser, [place]);
    for (let i = 0; i < 60; i += 1) {
      const wrong = await price(guesser, basketId, [`GUESS${i}`]);
      expect(wrong.status, JSON.stringify(wrong.body)).toBe(400);
    }
    const line = { lineId: 'a', offeringId: place.offeringId };
    const preview = { currency: 'USD', lines: [line], codes: [code] };
    for (const stopped of [
      await price(guesser, basketId, [code]),
      await post(t, '/v1/discounts/evaluate', guesser.header, preview),
    ]) {
      expect(stopped.status, JSON.stringify(stopped.body)).toBe(429);
      expect(stopped.body.code).toBe('RATE_LIMITED');
    }

    // The guesser still pays the plain price, and another family on the same address uses the code.
    expect(await quoteFor(t, guesser, basketId)).toMatchObject({ totalMinor: 10_000 });
    const family = await adult(t);
    const theirs = await basketFor(t, family, [place]);
    expect(await quoteFor(t, family, theirs.basketId, { discountCodes: [code] })).toMatchObject({
      totalMinor: 9_000,
    });

    // The app presses the same button again later, with the key of the refused try.
    const again = () =>
      t.http
        .post('/v1/registration-quotes')
        .set(guesser.header)
        .set('Idempotency-Key', 'the-same-press')
        .send({ basketId, discountCodes: [code] });
    expect((await again()).status).toBe(429);
    t.clock.advance(10 * 60_000);
    const answered = await again();
    expect(answered.status, JSON.stringify(answered.body)).toBe(201);
    expect(answered.body.totalMinor).toBe(9_000);
    const later = await basketFor(t, guesser, [place]);
    expect(await quoteFor(t, guesser, later.basketId, { discountCodes: [code] })).toMatchObject({
      totalMinor: 9_000,
    });
  });
});
