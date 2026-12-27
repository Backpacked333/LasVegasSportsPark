import type { PersonErased, PrivacyRequestDetail } from '@sportspark/contracts';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { FakePaymentTokens, createObligationFixture } from '../../modules/finance';
import { deliver, provider } from '../../modules/finance/__tests__/support';
import type { TestApp } from '../../testing';
import { adult, get, journeyApp, ok, post, processInbox, staff, type Actor } from './support';

/**
 * §4.14, §4.7: what is still going on with somebody holds their deletion up, whichever part of the
 * application it is in. On the assembled application, over HTTP, with made-up people.
 */
describe('a deletion waits for business that is still open (assembled application)', () => {
  let t: TestApp;
  let manager: Actor;
  let admin: Actor;

  beforeAll(async () => {
    t = await journeyApp({ clockStart: '2026-11-02T15:00:00Z' });
    manager = await staff(t, ['general_manager']);
    admin = await staff(t, ['system_administrator']);
  });
  afterAll(async () => {
    await t?.close();
  });

  async function askedAndStarted(who: Actor): Promise<PrivacyRequestDetail> {
    const asked = await ok<{ id: string; revision: number }>(
      post(t, '/v1/me/privacy-requests', who.header, { kind: 'delete' }),
      201,
    );
    return ok<PrivacyRequestDetail>(
      post(t, `/v1/privacy-requests/${asked.id}/start`, manager.header, {
        expectedRevision: asked.revision,
      }),
    );
  }
  const erase = (request: PrivacyRequestDetail) =>
    post(t, `/v1/privacy-requests/${request.id}/erase`, admin.header, {
      expectedRevision: request.revision,
      reason: 'Reviewed and confirmed by phone',
    });

  it('SPK-PAY-011: a card payment the bank is still deciding about; carried out once it decided, with the money untouched', async () => {
    const payer = await adult(t);
    const obligationId = await createObligationFixture(t, {
      debtorPersonId: payer.personId,
      amountMinor: 20_000,
    });
    const paid = await ok<{ payment: { id: string } }>(
      post(t, `/v1/obligations/${obligationId}/payments`, payer.header, {
        paymentMethodToken: FakePaymentTokens.succeed,
      }),
      201,
    );
    const reference = provider(t).openDispute(paid.payment.id, { at: t.clock.now() });
    expect((await deliver(t, provider(t).disputeWebhook(reference))).status).toBe(202);
    await processInbox(t);

    const request = await askedAndStarted(payer);
    expect(request.blockers).toEqual([
      expect.objectContaining({
        code: 'PAYMENT_DISPUTED',
        person: expect.objectContaining({ personId: payer.personId }),
      }),
    ]);
    const early = await erase(request);
    expect([early.status, early.body.details?.code]).toEqual([409, 'ERASURE_BLOCKED']);

    provider(t).moveDispute(reference, 'lost');
    expect((await deliver(t, provider(t).disputeWebhook(reference))).status).toBe(202);
    await processInbox(t);
    const disputes = () =>
      t.db.selectFrom('payment_disputes').select(['status', 'amount_minor']).execute();
    expect(await disputes()).toEqual([{ status: 'lost', amount_minor: 20_000 }]);
    const now = await ok<PrivacyRequestDetail>(
      get(t, `/v1/privacy-requests/${request.id}`, manager.header),
    );
    expect(now.blockers).toEqual([]);
    expect((await ok<PersonErased>(erase(now))).request.status).toBe('completed');
    expect(await disputes()).toEqual([{ status: 'lost', amount_minor: 20_000 }]);
  });
});
