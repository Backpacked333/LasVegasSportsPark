import { newId } from '@sportspark/contracts';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { TestApp } from '../../../testing';
import { createObligationFixture } from '../testing/finance-fixtures';
import { adult, financeTestApp, key, provider, type Actor } from './support';

/**
 * The way back from the card page for the app in a browser (SPK-PAY-007, §4.11; ADR-010, PA-23
 * proposed): the API picks one of its own two addresses by the client that started the payment.
 */
describe('SPK-PAY-007: the way back from the card page leads to the client that started it', () => {
  const SITE = 'https://play.example.test';
  const APP_PAGE = 'https://api.fields.example.test/v1/payment-return';
  const BROWSER = 'sportspark-mobile/1.0.0 (web)';
  let t: TestApp;
  let parent: Actor;

  beforeAll(async () => {
    t = await financeTestApp({
      env: { PUBLIC_LINK_BASE_URL: 'https://api.fields.example.test' },
      capabilities: ['saved_payment_methods'],
    });
    // The browser app is on only with a managed sign-in service (config.spec.ts); this file signs in
    // locally, so the two settings are put in place after that check.
    Object.assign(t.config, { CUSTOMER_WEB: true, CUSTOMER_WEB_ORIGIN: SITE });
  });
  afterAll(async () => {
    await t?.close();
  });
  beforeEach(async () => {
    Object.assign(t.config, { CUSTOMER_WEB: true });
    parent = await adult(t);
  });

  const send = (path: string, client: string | null, body: object, idempotencyKey = key()) => {
    const request = t.http
      .post(path)
      .set(parent.header)
      .set('Idempotency-Key', idempotencyKey)
      // Nothing a request says about addresses counts.
      .set('Origin', 'https://evil.example')
      .set('Referer', 'https://evil.example/back');
    if (client) request.set('X-Sportspark-Client', client);
    return request.send(body);
  };
  async function pay(client: string | null) {
    const obligationId = await createObligationFixture(t, {
      debtorPersonId: parent.personId,
      amountMinor: 3_000,
    });
    const started = await send(`/v1/obligations/${obligationId}/payments`, client, {
      cardPage: true,
    });
    expect(started.status, JSON.stringify(started.body)).toBe(201);
    const id = started.body.payment.id as string;
    const row = await t.db
      .selectFrom('payment_attempts')
      .select('started_from')
      .where('id', '=', id)
      .executeTakeFirstOrThrow();
    return { id, from: row.started_from, to: provider(t).paymentCalls.at(-1)?.returnUrl };
  }

  it('a payment started in the browser comes back to the browser app, named by its id only', async () => {
    const paid = await pay(BROWSER);
    expect(paid).toMatchObject({
      from: 'browser',
      to: `${SITE}/payment-return?payment=${paid.id}`,
    });
  });

  it('every other client comes back to the page that opens the phone app', async () => {
    for (const client of [
      null,
      'sportspark-mobile/1.0.0 (ios)',
      'sportspark-mobile/1.0.0 (android)',
      'sportspark-staff/1.0.0 (web)',
    ]) {
      expect(await pay(client)).toMatchObject({ from: 'app', to: APP_PAGE });
    }
  });

  it('while the browser app is off nobody is sent to it', async () => {
    Object.assign(t.config, { CUSTOMER_WEB: false });
    expect((await pay(BROWSER)).to).toBe(APP_PAGE);
  });

  it('SPK-PAY-017: a card saved in the browser comes back there, on a phone to the app', async () => {
    const add = async (client: string) => {
      const added = await send('/v1/me/payment-methods', client, { cardPage: true });
      expect(added.status, JSON.stringify(added.body)).toBe(201);
      return { id: added.body.id as string, to: provider(t).saveCalls.at(-1)?.returnUrl };
    };
    const saved = await add(BROWSER);
    expect(saved.to).toBe(`${SITE}/payment-return?card=${saved.id}`);
    expect((await add('sportspark-mobile/1.0.0 (ios)')).to).toBe(APP_PAGE);
  });

  it('the database knows the two clients only and keeps where a payment was started', async () => {
    const { id } = await pay(BROWSER);
    const change = (started_from: string) =>
      t.db
        .updateTable('payment_attempts')
        .set({ started_from: started_from as never })
        .where('id', '=', id)
        .execute();
    await expect(change('app')).rejects.toMatchObject({
      constraint: 'payment_attempts_started_from_immutable',
    });
    const row = await t.db
      .selectFrom('payment_attempts')
      .selectAll()
      .where('id', '=', id)
      .executeTakeFirstOrThrow();
    await expect(
      t.db
        .insertInto('payment_attempts')
        .values({ ...row, id: newId(), started_from: 'https://evil.example' } as never)
        .execute(),
    ).rejects.toMatchObject({ constraint: 'payment_attempts_started_from_known' });
  });
});
