import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { setCapability, type TestApp } from '../../../testing';
import {
  FAKE_SAVED_METHOD_PREFIX,
  FakePaymentTokens,
  FakeSetupTokens,
} from '../providers/fake-payment.provider';
import { createObligationFixture } from '../testing/finance-fixtures';
import {
  MINUTE,
  adult,
  child,
  financeTestApp,
  post,
  provider,
  staff,
  worker,
  type Actor,
} from './support';

interface Method {
  id: string;
  status: string;
  brand: string | null;
  last4: string | null;
  expMonth: number | null;
  expYear: number | null;
  isDefault: boolean;
  inUseByPlan: boolean;
  failureReason: string | null;
  revision: number;
}

/**
 * Saved payment methods (SPK-PAY-017, proposed amendment PA-16; capability
 * `saved_payment_methods`, DEC-116 pending; handoff M 2b and M 3b).
 */
describe('saved payment methods behind the payments port (SPK-PAY-017, PA-16)', () => {
  let t: TestApp;

  beforeAll(async () => {
    t = await financeTestApp({ capabilities: ['pickup_sessions', 'saved_payment_methods'] });
  });
  afterAll(async () => {
    await t.close();
  });
  beforeEach(async () => {
    await setCapability(t.db, t.organizationId, 'saved_payment_methods', true);
  });

  async function save(actor: Actor, setupToken: string, extra: Record<string, unknown> = {}) {
    return post(t, '/v1/me/payment-methods', actor.header, { setupToken, ...extra });
  }
  async function saved(actor: Actor, setupToken: string = FakeSetupTokens.visa): Promise<Method> {
    const res = await save(actor, setupToken);
    expect(res.status).toBe(201);
    expect(res.body.status).toBe('active');
    return res.body as Method;
  }
  async function listOf(actor: Actor, include?: string): Promise<Method[]> {
    const res = await t.http
      .get(`/v1/me/payment-methods${include ? `?include=${include}` : ''}`)
      .set(actor.header);
    expect(res.status).toBe(200);
    return res.body.items as Method[];
  }
  const fee = (payer: Actor, amountMinor = 12_000) =>
    createObligationFixture(t, { debtorPersonId: payer.personId, amountMinor });

  it('SPK-PAY-017: a set-up saves the provider reference and display facts only; the first method is the default', async () => {
    const dana = await adult(t);
    const visa = await saved(dana);
    expect(visa).toMatchObject({
      status: 'active',
      brand: 'visa',
      last4: '4242',
      expMonth: 8,
      expYear: 2028,
      isDefault: true,
      inUseByPlan: false,
      failureReason: null,
    });
    // The answer carries no provider reference and no token.
    expect(JSON.stringify(visa)).not.toContain(FAKE_SAVED_METHOD_PREFIX);
    expect(JSON.stringify(visa)).not.toContain('seti_');
    const row = await t.db
      .selectFrom('payment_methods')
      .selectAll()
      .where('id', '=', visa.id)
      .executeTakeFirstOrThrow();
    expect(row.provider_method_ref).toMatch(new RegExp(`^${FAKE_SAVED_METHOD_PREFIX}`));
    expect(row.owner_person_id).toBe(dana.personId);
    // Nothing of the set-up token is kept anywhere on the row or in its audit trail.
    expect(JSON.stringify(row)).not.toContain(FakeSetupTokens.visa);
    const audits = await t.db
      .selectFrom('audit_records')
      .selectAll()
      .where('target_id', '=', visa.id)
      .execute();
    expect(audits.map((a) => a.action).sort()).toEqual([
      'finance.payment_method_saved',
      'finance.save_payment_method',
    ]);
    expect(JSON.stringify(audits)).not.toContain(FakeSetupTokens.visa);
    expect(JSON.stringify(audits)).not.toContain('4242');
    // A second method is not the default unless asked.
    const second = await saved(dana, FakeSetupTokens.mastercard);
    expect(second).toMatchObject({ brand: 'mastercard', last4: '8810', isDefault: false });
    expect((await listOf(dana)).map((m) => m.last4)).toEqual(['4242', '8810']);
  });

  it('SPK-PAY-017 §4.14: a value that could hold a card number is refused by the contract', async () => {
    const dana = await adult(t);
    for (const setupToken of ['4242424242424242', 'seti_4242424242424242', 'pm_fake_visa', '']) {
      const res = await save(dana, setupToken);
      expect(res.status).toBe(400);
    }
    const extra = await save(dana, FakeSetupTokens.visa, { cardNumber: '4242424242424242' });
    expect(extra.status).toBe(400);
    expect(provider(t).saveCalls.filter((c) => c.customerKey === dana.personId)).toHaveLength(0);
  });

  it('SPK-PAY-017: a refused set-up is recorded failed with its reason and is never usable', async () => {
    const dana = await adult(t);
    const res = await save(dana, FakeSetupTokens.refused);
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({
      status: 'failed',
      failureReason: 'setup_refused',
      brand: null,
      last4: null,
      isDefault: false,
    });
    expect(await listOf(dana)).toEqual([]);
    expect((await listOf(dana, 'all')).map((m) => m.status)).toEqual(['failed']);
    const obligationId = await fee(dana);
    const paid = await post(t, `/v1/obligations/${obligationId}/payments`, dana.header, {
      paymentMethodId: res.body.id,
    });
    expect(paid.status).toBe(409);
    expect(paid.body.details.code).toBe('PAYMENT_METHOD_NOT_ACTIVE');
  });

  it('SPK-PAY-017, SPK-PAY-007: a set-up with no answer is unknown, never failed; the sweep asks again by the same key and nothing is vaulted twice', async () => {
    const dana = await adult(t);
    const res = await save(dana, FakeSetupTokens.timeout);
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ status: 'unknown', failureReason: null, last4: null });
    // Shown as being confirmed, and not chargeable meanwhile.
    expect((await listOf(dana)).map((m) => m.status)).toEqual(['unknown']);
    const obligationId = await fee(dana);
    const early = await post(t, `/v1/obligations/${obligationId}/payments`, dana.header, {
      paymentMethodId: res.body.id,
    });
    expect(early.status).toBe(409);
    // Too soon: the sweep leaves it.
    await worker(t).runOnce();
    expect((await listOf(dana))[0]?.status).toBe('unknown');
    t.clock.advance(16 * MINUTE);
    const summary = await worker(t).runOnce();
    expect(summary.paymentMethodsSettled).toBe(1);
    const [confirmed] = await listOf(dana);
    expect(confirmed).toMatchObject({ status: 'active', last4: '1881', isDefault: true });
    expect(provider(t).vaultedCount(dana.personId)).toBe(1);

    // The provider never received this one: recorded failed, nothing vaulted.
    const erin = await adult(t);
    const lost = await save(erin, FakeSetupTokens.unreachable);
    expect(lost.body.status).toBe('unknown');
    t.clock.advance(16 * MINUTE);
    await worker(t).runOnce();
    expect((await listOf(erin, 'all'))[0]).toMatchObject({
      status: 'failed',
      failureReason: 'setup_not_received',
    });
    expect(provider(t).vaultedCount(erin.personId)).toBe(0);
  });

  it('SPK-PAY-017 §4.9: a repeated set-up under the same Idempotency-Key answers the first outcome and vaults one method', async () => {
    const dana = await adult(t);
    const idempotencyKey = 'k-save-once-0001';
    const first = await post(
      t,
      '/v1/me/payment-methods',
      dana.header,
      { setupToken: FakeSetupTokens.visa },
      idempotencyKey,
    );
    const again = await post(
      t,
      '/v1/me/payment-methods',
      dana.header,
      { setupToken: FakeSetupTokens.visa },
      idempotencyKey,
    );
    expect(first.status).toBe(201);
    expect(again.status).toBe(201);
    expect(again.body.id).toBe(first.body.id);
    expect(await listOf(dana)).toHaveLength(1);
    expect(provider(t).vaultedCount(dana.personId)).toBe(1);
    // The provider itself deduplicates on the record id.
    const direct = await provider(t).saveMethod({
      idempotencyKey: first.body.id,
      setupToken: FakeSetupTokens.mastercard,
      customerKey: dana.personId,
      metadata: { organizationId: t.organizationId, paymentMethodId: first.body.id },
    });
    expect(direct).toMatchObject({ status: 'saved', display: { last4: '4242' } });
    expect(provider(t).vaultedCount(dana.personId)).toBe(1);
  });

  it('SPK-PAY-017 §4.10: a customer only ever sees and uses their own methods', async () => {
    const dana = await adult(t);
    const erin = await adult(t);
    const danas = await saved(dana);
    expect(await listOf(erin)).toEqual([]);
    // Another person's method id is not confirmed to exist.
    const removed = await post(t, `/v1/me/payment-methods/${danas.id}/remove`, erin.header, {
      expectedRevision: danas.revision,
    });
    expect(removed.status).toBe(404);
    const madeDefault = await post(
      t,
      `/v1/me/payment-methods/${danas.id}/make-default`,
      erin.header,
      {},
    );
    expect(madeDefault.status).toBe(404);
    // Erin cannot pay her own fee with Dana's method.
    const erinsFee = await fee(erin);
    const stolen = await post(t, `/v1/obligations/${erinsFee}/payments`, erin.header, {
      paymentMethodId: danas.id,
    });
    expect(stolen.status).toBe(404);
    expect(provider(t).paymentCalls.filter((c) => c.savedMethod)).toHaveLength(0);
    // A guardian with pay authority over a child pays the child's fee with the guardian's own
    // method; the child's account holds none and cannot save one.
    const kid = await child(t, [dana]);
    const kidsFee = await createObligationFixture(t, { debtorPersonId: kid, amountMinor: 4_000 });
    const paid = await post(t, `/v1/obligations/${kidsFee}/payments`, dana.header, {
      paymentMethodId: danas.id,
    });
    expect(paid.status).toBe(201);
    expect(paid.body.payment).toMatchObject({
      status: 'succeeded',
      payerPersonId: dana.personId,
      paymentMethodId: danas.id,
    });
    // Staff hold no action over anyone's saved methods (a card on file at the desk is not built).
    const desk = await staff(t, ['front_desk', 'finance_operator']);
    const deskFee = await post(t, `/v1/obligations/${erinsFee}/payments`, desk.header, {
      paymentMethodId: danas.id,
    });
    expect([403, 404]).toContain(deskFee.status);
  });

  it('SPK-PAY-017: paying a fee with a saved method charges that method for its owner and records it on the attempt', async () => {
    const dana = await adult(t);
    const visa = await saved(dana);
    const obligationId = await fee(dana, 12_000);
    const paid = await post(t, `/v1/obligations/${obligationId}/payments`, dana.header, {
      paymentMethodId: visa.id,
    });
    expect(paid.status).toBe(201);
    expect(paid.body.payment).toMatchObject({
      status: 'succeeded',
      amountMinor: 12_000,
      paymentMethodId: visa.id,
    });
    expect(paid.body.obligation.status).toBe('settled');
    const call = provider(t).paymentCalls.at(-1);
    expect(call?.paymentMethodRef).toMatch(new RegExp(`^${FAKE_SAVED_METHOD_PREFIX}`));
    expect(call?.savedMethod).toEqual({ customerKey: dana.personId });
    // Exactly one of a token and a saved method.
    const other = await fee(dana);
    const both = await post(t, `/v1/obligations/${other}/payments`, dana.header, {
      paymentMethodId: visa.id,
      paymentMethodToken: FakePaymentTokens.succeed,
    });
    expect(both.status).toBe(400);
    const neither = await post(t, `/v1/obligations/${other}/payments`, dana.header, {});
    expect(neither.status).toBe(400);
    // A one-time token still pays as before.
    const token = await post(t, `/v1/obligations/${other}/payments`, dana.header, {
      paymentMethodToken: FakePaymentTokens.succeed,
    });
    expect(token.status).toBe(201);
    expect(token.body.payment.paymentMethodId).toBeNull();
  });

  it('SPK-PAY-017, M 3b: a declined saved card is a failed attempt with its reason; nothing was charged and another saved card pays', async () => {
    const dana = await adult(t);
    const declining = await saved(dana, FakeSetupTokens.declines);
    const good = await saved(dana, FakeSetupTokens.mastercard);
    const obligationId = await fee(dana, 12_000);
    const declined = await post(t, `/v1/obligations/${obligationId}/payments`, dana.header, {
      paymentMethodId: declining.id,
    });
    expect(declined.status).toBe(201);
    expect(declined.body.payment).toMatchObject({
      status: 'failed',
      failureReason: 'card_declined',
      paymentMethodId: declining.id,
    });
    expect(declined.body.receipt).toBeNull();
    expect(declined.body.obligation).toMatchObject({
      status: 'open',
      totals: { receivedMinor: 0, remainingMinor: 12_000 },
      liveAttempt: null,
    });
    // The decline is a fact of the provider too: that charge never succeeded.
    expect(await provider(t).retrievePayment(declined.body.payment.id)).toMatchObject({
      status: 'failed',
      failureReason: 'card_declined',
    });
    const paid = await post(t, `/v1/obligations/${obligationId}/payments`, dana.header, {
      paymentMethodId: good.id,
    });
    expect(paid.body.payment).toMatchObject({ status: 'succeeded', paymentMethodId: good.id });
    expect(paid.body.obligation.status).toBe('settled');
  });

  it('SPK-PAY-017 §4.9, SPK-PAY-007: a retry under the same key charges once; an unknown outcome blocks a second charge with another card', async () => {
    const dana = await adult(t);
    const visa = await saved(dana);
    const other = await saved(dana, FakeSetupTokens.mastercard);
    const obligationId = await fee(dana, 9_000);
    const idempotencyKey = 'k-pay-saved-0001';
    const before = provider(t).chargeCount();
    const first = await post(
      t,
      `/v1/obligations/${obligationId}/payments`,
      dana.header,
      { paymentMethodId: visa.id },
      idempotencyKey,
    );
    const again = await post(
      t,
      `/v1/obligations/${obligationId}/payments`,
      dana.header,
      { paymentMethodId: visa.id },
      idempotencyKey,
    );
    expect(first.status).toBe(201);
    expect(again.body.payment.id).toBe(first.body.payment.id);
    expect(provider(t).chargeCount() - before).toBe(1);

    // The provider takes the money but its answer is lost: the attempt is unknown.
    const second = await fee(dana, 5_000);
    provider(t).scriptPayments(FakePaymentTokens.timeout);
    const unknown = await post(t, `/v1/obligations/${second}/payments`, dana.header, {
      paymentMethodId: visa.id,
    });
    expect(unknown.status).toBe(201);
    expect(unknown.body.payment.status).toBe('unknown');
    const retry = await post(t, `/v1/obligations/${second}/payments`, dana.header, {
      paymentMethodId: other.id,
    });
    expect(retry.status).toBe(409);
    expect(retry.body.code).toBe('PAYMENT_OUTCOME_UNKNOWN');
    // The method cannot be removed while its charge is being confirmed.
    const removal = await post(t, `/v1/me/payment-methods/${visa.id}/remove`, dana.header, {
      expectedRevision: visa.revision,
    });
    expect(removal.status).toBe(409);
    expect(removal.body.code).toBe('PAYMENT_OUTCOME_UNKNOWN');
    // Reconciliation finds the capture: one charge, the fee settled.
    t.clock.advance(16 * MINUTE);
    await worker(t).runOnce();
    const settled = await t.http.get(`/v1/obligations/${second}`).set(dana.header);
    expect(settled.body.status).toBe('settled');
  });

  it('SPK-PAY-017: removing a method forbids later charges, hands the default on and deletes it from the vault', async () => {
    const dana = await adult(t);
    const visa = await saved(dana);
    const mastercard = await saved(dana, FakeSetupTokens.mastercard);
    const stale = await post(t, `/v1/me/payment-methods/${visa.id}/remove`, dana.header, {
      expectedRevision: visa.revision + 5,
    });
    expect(stale.status).toBe(409);
    expect(stale.body.code).toBe('STALE_REVISION');
    const removed = await post(t, `/v1/me/payment-methods/${visa.id}/remove`, dana.header, {
      expectedRevision: visa.revision,
    });
    expect(removed.status).toBe(201);
    expect(removed.body).toMatchObject({ status: 'removed', isDefault: false });
    const remaining = await listOf(dana);
    expect(remaining).toHaveLength(1);
    expect(remaining[0]).toMatchObject({ id: mastercard.id, isDefault: true });
    expect(provider(t).vaultedCount(dana.personId)).toBe(1);
    const row = await t.db
      .selectFrom('payment_methods')
      .select(['provider_removed_at', 'removed_at'])
      .where('id', '=', visa.id)
      .executeTakeFirstOrThrow();
    expect(row.provider_removed_at).not.toBeNull();
    const obligationId = await fee(dana);
    const paid = await post(t, `/v1/obligations/${obligationId}/payments`, dana.header, {
      paymentMethodId: visa.id,
    });
    expect(paid.status).toBe(409);
    expect(paid.body.details.code).toBe('PAYMENT_METHOD_NOT_ACTIVE');
    // Removing twice is refused by the machine.
    const twice = await post(t, `/v1/me/payment-methods/${visa.id}/remove`, dana.header, {
      expectedRevision: removed.body.revision,
    });
    expect(twice.status).toBe(409);
    expect(twice.body.code).toBe('INVALID_TRANSITION');
  });

  it('SPK-PAY-017: a removal the vault did not confirm is repeated by the sweep', async () => {
    const dana = await adult(t);
    const visa = await saved(dana);
    provider(t).scriptRemovals('timeout');
    const removed = await post(t, `/v1/me/payment-methods/${visa.id}/remove`, dana.header, {
      expectedRevision: visa.revision,
    });
    expect(removed.status).toBe(201);
    expect(removed.body.status).toBe('removed');
    expect(provider(t).vaultedCount(dana.personId)).toBe(1);
    const summary = await worker(t).runOnce();
    expect(summary.paymentMethodsSettled).toBeGreaterThanOrEqual(1);
    expect(provider(t).vaultedCount(dana.personId)).toBe(0);
  });

  it('SPK-PAY-017: one default per person, chosen by its owner', async () => {
    const dana = await adult(t);
    const visa = await saved(dana);
    const mastercard = await saved(dana, FakeSetupTokens.mastercard);
    const made = await post(
      t,
      `/v1/me/payment-methods/${mastercard.id}/make-default`,
      dana.header,
      {},
    );
    expect(made.status).toBe(201);
    expect(made.body.isDefault).toBe(true);
    const listed = await listOf(dana);
    expect(listed.map((m) => [m.id, m.isDefault])).toEqual([
      [mastercard.id, true],
      [visa.id, false],
    ]);
    // Asked at set-up: the new one takes over.
    const third = await save(dana, FakeSetupTokens.declines, { makeDefault: true });
    expect(third.body.isDefault).toBe(true);
    expect((await listOf(dana)).filter((m) => m.isDefault)).toHaveLength(1);
  });

  it('SPK-PAY-017: two set-ups of one person confirmed at once both save; exactly one becomes the default and neither answers an internal error', async () => {
    const dana = await adult(t);
    const results = await Promise.all([
      save(dana, FakeSetupTokens.visa),
      save(dana, FakeSetupTokens.mastercard),
    ]);
    expect(
      results.map((r) => r.status),
      JSON.stringify(results.map((r) => r.body)),
    ).toEqual([201, 201]);
    expect(results.map((r) => r.body.status)).toEqual(['active', 'active']);
    expect(results.filter((r) => r.body.isDefault === true)).toHaveLength(1);
    const rows = await t.db
      .selectFrom('payment_methods')
      .select(['status', 'is_default'])
      .where('organization_id', '=', t.organizationId)
      .where('owner_person_id', '=', dana.personId)
      .execute();
    expect(rows).toHaveLength(2);
    expect(rows.every((r) => r.status === 'active')).toBe(true);
    expect(rows.filter((r) => r.is_default)).toHaveLength(1);
    // A set-up confirmed while the default is being removed (the default handed on) leaves one too.
    const current = (await listOf(dana)).find((m) => m.isDefault) as Method;
    const [removed, third] = await Promise.all([
      post(t, `/v1/me/payment-methods/${current.id}/remove`, dana.header, {
        expectedRevision: current.revision,
      }),
      save(dana, FakeSetupTokens.declines),
    ]);
    expect(removed.status, JSON.stringify(removed.body)).toBe(201);
    expect(third.status, JSON.stringify(third.body)).toBe(201);
    expect((await listOf(dana)).filter((m) => m.isDefault)).toHaveLength(1);
  });

  it('SPK-PAY-017 §4.14: set-ups are limited per person (card testing) and so is the list', async () => {
    const dana = await adult(t);
    for (let i = 0; i < 5; i += 1) {
      const res = await save(dana, FakeSetupTokens.refused);
      expect(res.status).toBe(201);
    }
    const limited = await save(dana, FakeSetupTokens.visa);
    expect(limited.status).toBe(429);
    expect(limited.body.code).toBe('RATE_LIMITED');
    // Another person is not affected.
    const erin = await adult(t);
    for (let hour = 0; hour < 2; hour += 1) {
      for (const token of [FakeSetupTokens.visa, FakeSetupTokens.mastercard]) {
        expect((await save(erin, token)).status).toBe(201);
      }
      t.clock.advance(61 * MINUTE);
    }
    expect((await save(erin, FakeSetupTokens.declines)).status).toBe(201);
    const full = await save(erin, FakeSetupTokens.visa);
    expect(full.status).toBe(409);
    expect(full.body.details.code).toBe('PAYMENT_METHOD_LIMIT');
  });

  it('ADR-002: with the switch off nothing is saved or charged with a saved method; reading, removing and tokens still work', async () => {
    const dana = await adult(t);
    const visa = await saved(dana);
    await setCapability(t.db, t.organizationId, 'saved_payment_methods', false);
    const refused = await save(dana, FakeSetupTokens.mastercard);
    expect(refused.status).toBe(403);
    expect(refused.body.details.code).toBe('CAPABILITY_DISABLED');
    const obligationId = await fee(dana);
    const charge = await post(t, `/v1/obligations/${obligationId}/payments`, dana.header, {
      paymentMethodId: visa.id,
    });
    expect(charge.status).toBe(403);
    expect(charge.body.details.code).toBe('CAPABILITY_DISABLED');
    expect(await listOf(dana)).toHaveLength(1);
    const token = await post(t, `/v1/obligations/${obligationId}/payments`, dana.header, {
      paymentMethodToken: FakePaymentTokens.succeed,
    });
    expect(token.status).toBe(201);
    expect(token.body.payment.status).toBe('succeeded');
    const removed = await post(t, `/v1/me/payment-methods/${visa.id}/remove`, dana.header, {
      expectedRevision: visa.revision,
    });
    expect(removed.status).toBe(201);
  });

  it('SPK-PAY-017: the fake vault lists a customer’s methods and charges one only for the customer it was vaulted under', async () => {
    const fake = provider(t);
    const key = 'vault-direct-0001';
    const result = await fake.saveMethod({
      idempotencyKey: key,
      setupToken: FakeSetupTokens.visa,
      customerKey: 'customer-a',
      metadata: { organizationId: t.organizationId, paymentMethodId: key },
    });
    if (result.status !== 'saved') throw new Error('expected a saved method');
    // A reference never holds a run of digits that could be a card number.
    expect(result.methodReference).not.toMatch(/\d{12,19}/u);
    expect(await fake.listSavedMethods('customer-a')).toEqual([
      { methodReference: result.methodReference, display: result.display },
    ]);
    expect(await fake.listSavedMethods('customer-b')).toEqual([]);
    const charge = (idempotencyKey: string, customerKey: string) =>
      fake.createPayment({
        idempotencyKey,
        amountMinor: 1_000,
        currency: 'USD',
        paymentMethodRef: result.methodReference,
        savedMethod: { customerKey },
        metadata: { organizationId: t.organizationId, paymentAttemptId: idempotencyKey },
      });
    expect((await charge('charge-a', 'customer-a')).status).toBe('succeeded');
    expect(await charge('charge-b', 'customer-b')).toMatchObject({
      status: 'failed',
      failureReason: 'payment_method_unavailable',
    });
    await fake.removeSavedMethod(result.methodReference);
    await fake.removeSavedMethod(result.methodReference);
    expect(await fake.listSavedMethods('customer-a')).toEqual([]);
    expect(await charge('charge-c', 'customer-a')).toMatchObject({
      status: 'failed',
      failureReason: 'payment_method_unavailable',
    });
    expect(await fake.retrieveSavedMethod(key)).toMatchObject({ status: 'saved' });
    expect(await fake.retrieveSavedMethod('never-seen')).toBeNull();
  });

  it('SPK-PAY-017: a saved method outlives a restart of the fake provider (its vault is not ours), still only for its own customer', async () => {
    const dana = await adult(t);
    const visa = await saved(dana);
    const fake = provider(t);
    const row = await t.db
      .selectFrom('payment_methods')
      .select('provider_method_ref')
      .where('id', '=', visa.id)
      .executeTakeFirstOrThrow();
    const reference = row.provider_method_ref as string;
    expect(reference).not.toMatch(/\d{12,19}/u);
    // The process that vaulted the method is gone: the fake remembers nothing (the demo seeds in
    // one process and serves from another; a development server is restarted).
    fake.reset();
    expect(fake.vaultedCount()).toBe(0);
    const obligationId = await fee(dana);
    const paid = await post(t, `/v1/obligations/${obligationId}/payments`, dana.header, {
      paymentMethodId: visa.id,
    });
    expect(paid.status).toBe(201);
    expect(paid.body.payment.status).toBe('succeeded');
    // The reference is honoured for the customer it was vaulted for and nobody else, a reference
    // that was altered is not honoured at all, and a removed one never is again.
    const charge = (idempotencyKey: string, paymentMethodRef: string, customerKey: string) =>
      fake.createPayment({
        idempotencyKey,
        amountMinor: 1_000,
        currency: 'USD',
        paymentMethodRef,
        savedMethod: { customerKey },
        metadata: { organizationId: t.organizationId, paymentAttemptId: idempotencyKey },
      });
    const unavailable = { status: 'failed', failureReason: 'payment_method_unavailable' };
    expect(await charge('restart-other', reference, 'someone-else')).toMatchObject(unavailable);
    const altered = reference.replace(/_visa_/u, '_mc_');
    expect(altered).not.toBe(reference);
    expect(await charge('restart-altered', altered, dana.personId)).toMatchObject(unavailable);
    expect(await charge('restart-own', reference, dana.personId)).toMatchObject({
      status: 'succeeded',
    });
    const flipped = `${reference.slice(0, -1)}${reference.endsWith('0') ? '1' : '0'}`;
    expect(await charge('restart-flipped', flipped, dana.personId)).toMatchObject(unavailable);
    expect(await charge('restart-unknown', 'pmv_fake_made_up', dana.personId)).toMatchObject(
      unavailable,
    );
    await fake.removeSavedMethod(reference);
    expect(await charge('restart-removed', reference, dana.personId)).toMatchObject(unavailable);
  });
});
