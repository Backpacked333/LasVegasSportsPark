import { newId } from '@sportspark/contracts';
import { json, pgConstraintName, pgErrorCode } from '@sportspark/db';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { setCapability, type TestApp } from '../../../testing';
import {
  FAKE_SAVED_METHOD_PREFIX,
  FakePaymentTokens,
  FakeSetupTokens,
} from '../providers/fake-payment.provider';
import { createObligationFixture } from '../testing/finance-fixtures';
import {
  adult,
  basketFor,
  child,
  drain,
  financeTestApp,
  ledgerTotals,
  offering,
  post,
  provider,
  quoteFor,
  staff,
  worker,
  type Actor,
} from './support';

const DAY = 24 * 3_600_000;

interface Installment {
  id: string;
  sequence: number;
  obligationId: string;
  amountMinor: number;
  dueAt: string;
  status: string;
  attemptCount: number;
  lastFailureReason: string | null;
  revision: number;
}
interface Plan {
  id: string;
  orderId: string | null;
  sourceObligationId: string | null;
  paymentMethodId: string | null;
  payerPersonId: string;
  status: string;
  totalMinor: number;
  outstandingMinor: number;
  installments: Installment[];
  revision: number;
}

async function refusal(promise: Promise<unknown>): Promise<{ code?: string; constraint?: string }> {
  try {
    await promise;
  } catch (error) {
    return { code: pgErrorCode(error), constraint: pgConstraintName(error) };
  }
  throw new Error('expected the database to reject the statement');
}

/**
 * An installment plan chosen by the payer when paying a fee, and managing it (SPK-PAY-018,
 * proposed amendment PA-16; capability `pay_time_installments`, DEC-117 pending; handoff M 2b
 * "Pay in full / 3 × $40" and M 4a "Manage plan"). The clock only moves forward in this file.
 */
describe('installments chosen at pay time (SPK-PAY-018, PA-16)', () => {
  let t: TestApp;
  let finance: Actor;

  beforeAll(async () => {
    t = await financeTestApp({
      capabilities: ['pickup_sessions', 'saved_payment_methods', 'pay_time_installments'],
    });
    finance = await staff(t, ['finance_operator']);
  });
  afterAll(async () => {
    await t.close();
  });
  beforeEach(async () => {
    await setCapability(t.db, t.organizationId, 'saved_payment_methods', true);
    await setCapability(t.db, t.organizationId, 'pay_time_installments', true);
  });

  async function card(actor: Actor, setupToken: string = FakeSetupTokens.visa): Promise<string> {
    const res = await post(t, '/v1/me/payment-methods', actor.header, { setupToken });
    expect(res.status).toBe(201);
    expect(res.body.status).toBe('active');
    return res.body.id as string;
  }
  /** A parent with a saved card and a child whose fee she may pay. */
  async function family(setupToken?: string) {
    const dana = await adult(t);
    const maya = await child(t, [dana]);
    const cardId = await card(dana, setupToken);
    return { dana, maya, cardId };
  }
  const fee = (debtorPersonId: string, amountMinor = 12_000) =>
    createObligationFixture(t, {
      debtorPersonId,
      amountMinor,
      description: 'Spring Rec League',
      dueAt: new Date(t.clock.now().getTime() + 6 * DAY),
    });
  const options = (actor: Actor, obligationId: string) =>
    t.http.get(`/v1/obligations/${obligationId}/installment-options`).set(actor.header);
  const choose = (
    actor: Actor,
    obligationId: string,
    body: Record<string, unknown>,
    idempotencyKey?: string,
  ) =>
    post(
      t,
      `/v1/obligations/${obligationId}/installment-plan`,
      actor.header,
      { count: 3, authorizeFutureInstallments: true, ...body },
      idempotencyKey,
    );
  async function planOf(actor: Actor, planId: string): Promise<Plan> {
    const res = await t.http.get(`/v1/installment-plans/${planId}`).set(actor.header);
    expect(res.status).toBe(200);
    return res.body as Plan;
  }
  const statuses = (plan: Plan) => plan.installments.map((i) => i.status);
  /**
   * The worker's collection charges of this plan (other tests' plans share the organization and
   * come due as the clock moves, so the worker's own count is not this plan's).
   */
  const collections = (plan: Plan) =>
    t.db
      .selectFrom('payment_attempts')
      .select(['installment_id', 'status'])
      .where('purpose', '=', 'installment')
      .where(
        'installment_id',
        'in',
        plan.installments.map((i) => i.id),
      )
      .orderBy('created_at')
      .execute();

  it('SPK-PAY-018, M 2b: the option is the installment policy’s: three parts, the first today, then monthly; no option where the rule does not allow one', async () => {
    const { dana, maya } = await family();
    const obligationId = await fee(maya);
    const now = t.clock.now().getTime();
    const offered = await options(dana, obligationId);
    expect(offered.status).toBe(200);
    expect(offered.body).toEqual({
      obligationId,
      available: true,
      reason: null,
      option: {
        count: 3,
        intervalDays: 30,
        currency: 'USD',
        totalMinor: 12_000,
        schedule: [
          { sequence: 1, dueAt: new Date(now).toISOString(), amountMinor: 4_000 },
          { sequence: 2, dueAt: new Date(now + 30 * DAY).toISOString(), amountMinor: 4_000 },
          { sequence: 3, dueAt: new Date(now + 60 * DAY).toISOString(), amountMinor: 4_000 },
        ],
      },
    });
    // The parts always add up to the fee (the remainder goes to a part, never lost).
    const odd = await options(dana, await fee(maya, 10_000));
    const parts = (odd.body.option.schedule as Array<{ amountMinor: number }>).map(
      (s) => s.amountMinor,
    );
    expect(parts.reduce((a, b) => a + b, 0)).toBe(10_000);
    expect(Math.max(...parts) - Math.min(...parts)).toBeLessThanOrEqual(1);
    // Too small to split (the proposed minimum is 10.00 an installment).
    const small = await options(dana, await fee(maya, 2_500));
    expect(small.body).toMatchObject({
      available: false,
      reason: 'amount_too_small',
      option: null,
    });
    // Part of it is already paid.
    const partly = await fee(maya, 12_000);
    const part = await post(t, `/v1/obligations/${partly}/payments`, dana.header, {
      paymentMethodToken: FakePaymentTokens.succeed,
      amountMinor: 2_000,
    });
    expect(part.status).toBe(201);
    expect((await options(dana, partly)).body).toMatchObject({
      available: false,
      reason: 'partly_paid',
    });
    // An installment is never split again.
    const chosen = await choose(dana, obligationId, {
      paymentMethodId: (await t.http.get('/v1/me/payment-methods').set(dana.header)).body.items[0]
        .id,
    });
    expect(chosen.status).toBe(201);
    const second = (chosen.body.plan as Plan).installments[1] as Installment;
    expect((await options(dana, second.obligationId)).body).toMatchObject({
      available: false,
      reason: 'already_in_plan',
    });
    // Someone who may not pay the fee learns nothing about it.
    const stranger = await adult(t);
    expect((await options(stranger, partly)).status).toBe(404);
    await drain(t);
  });

  it('SPK-PAY-018: choosing the plan replaces the fee by its installments on the payer’s saved card and charges the first one now', async () => {
    const { dana, maya, cardId } = await family();
    const obligationId = await fee(maya);
    const callsBefore = provider(t).paymentCalls.length;
    const res = await choose(dana, obligationId, { paymentMethodId: cardId });
    expect(res.status).toBe(201);
    const plan = res.body.plan as Plan;
    expect(plan).toMatchObject({
      status: 'active',
      orderId: null,
      sourceObligationId: obligationId,
      paymentMethodId: cardId,
      payerPersonId: dana.personId,
      totalMinor: 12_000,
      outstandingMinor: 8_000,
    });
    expect(statuses(plan)).toEqual(['paid', 'scheduled', 'scheduled']);
    expect(plan.installments.map((i) => i.amountMinor)).toEqual([4_000, 4_000, 4_000]);
    expect(res.body.firstPayment.payment).toMatchObject({
      status: 'succeeded',
      purpose: 'obligation',
      amountMinor: 4_000,
      paymentMethodId: cardId,
      payerPersonId: dana.personId,
    });
    expect(res.body.firstPayment.receipt).toMatchObject({ amountMinor: 4_000 });
    expect(res.body.firstPayment.obligation).toMatchObject({
      status: 'settled',
      description: 'Spring Rec League · 1 of 3',
    });
    // Nothing of the provider's reference leaves the API.
    expect(JSON.stringify(res.body)).not.toContain(FAKE_SAVED_METHOD_PREFIX);
    // One charge, of the first installment only, with the saved method for its owner.
    const calls = provider(t).paymentCalls.slice(callsBefore);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      amountMinor: 4_000,
      savedMethod: { customerKey: dana.personId },
    });
    // The fee it replaced is canceled with its reason, never deleted; the installments are the
    // child's fees, as the fee was.
    const source = await t.db
      .selectFrom('obligations')
      .select(['status', 'status_reason', 'allocated_minor'])
      .where('id', '=', obligationId)
      .executeTakeFirstOrThrow();
    expect(source).toEqual({
      status: 'canceled',
      status_reason: 'replaced_by_installment_plan',
      allocated_minor: 0,
    });
    const steps = await t.db
      .selectFrom('obligations')
      .select(['debtor_person_id', 'source_kind', 'order_id', 'description', 'amount_minor'])
      .where('installment_plan_id', '=', plan.id)
      .orderBy('due_at')
      .execute();
    expect(steps.map((s) => s.description)).toEqual([
      'Spring Rec League · 1 of 3',
      'Spring Rec League · 2 of 3',
      'Spring Rec League · 3 of 3',
    ]);
    expect(new Set(steps.map((s) => s.debtor_person_id))).toEqual(new Set([maya]));
    expect(steps.every((s) => s.source_kind === 'installment' && s.order_id === null)).toBe(true);
    // The ledger still balances: the fee's posting was reversed and each installment posted.
    const totals = await ledgerTotals(t);
    expect(totals.debits).toBe(totals.credits);
    const audit = await t.db
      .selectFrom('audit_records')
      .select(['action', 'details'])
      .where('target_id', '=', plan.id)
      .executeTakeFirstOrThrow();
    expect(audit.action).toBe('finance.choose_installment_plan');
    expect(JSON.stringify(audit.details)).not.toContain(FAKE_SAVED_METHOD_PREFIX);
    // The payer's list of plans names what the plan pays for.
    const mine = await t.http.get('/v1/me/installment-plans').set(dana.header);
    expect(mine.status).toBe(200);
    expect(mine.body.items).toEqual([
      expect.objectContaining({
        description: 'Spring Rec League',
        plan: expect.objectContaining({ id: plan.id }),
      }),
    ]);
    await drain(t);
  });

  it('SPK-PAY-018 §4.9: a repeated choice under the same key answers the same plan and charges once; the fee is never planned twice', async () => {
    const { dana, maya, cardId } = await family();
    const obligationId = await fee(maya);
    const idempotencyKey = `k-${newId()}`;
    const callsBefore = provider(t).paymentCalls.length;
    const first = await choose(dana, obligationId, { paymentMethodId: cardId }, idempotencyKey);
    const replay = await choose(dana, obligationId, { paymentMethodId: cardId }, idempotencyKey);
    expect(first.status).toBe(201);
    expect(replay.status).toBe(201);
    expect(replay.body.plan.id).toBe(first.body.plan.id);
    expect(replay.body.firstPayment.payment.id).toBe(first.body.firstPayment.payment.id);
    expect(provider(t).paymentCalls.slice(callsBefore)).toHaveLength(1);
    // A new intent for the same fee is refused: the fee is no longer open.
    const again = await choose(dana, obligationId, { paymentMethodId: cardId });
    expect(again.status).toBe(409);
    expect(again.body.code).toBe('INVALID_TRANSITION');
    const plans = await t.db
      .selectFrom('installment_plans')
      .select('id')
      .where('source_obligation_id', '=', obligationId)
      .execute();
    expect(plans).toHaveLength(1);
    expect(provider(t).paymentCalls.slice(callsBefore)).toHaveLength(1);
    await drain(t);
  });

  it('SPK-PAY-018: a plan needs the payer’s saved card and the explicit authorization; a count that is not offered and any amount are refused', async () => {
    const { dana, maya, cardId } = await family();
    const obligationId = await fee(maya);
    const path = `/v1/obligations/${obligationId}/installment-plan`;
    const unauthorized = await post(t, path, dana.header, { count: 3, paymentMethodId: cardId });
    expect(unauthorized.status).toBe(400);
    const token = await post(t, path, dana.header, {
      count: 3,
      paymentMethodToken: FakePaymentTokens.succeed,
      authorizeFutureInstallments: true,
    });
    expect(token.status).toBe(400);
    const amount = await choose(dana, obligationId, { paymentMethodId: cardId, amountMinor: 100 });
    expect(amount.status).toBe(400);
    const two = await choose(dana, obligationId, { paymentMethodId: cardId, count: 2 });
    expect(two.status).toBe(400);
    expect(two.body.details).toMatchObject({ offeredCount: 3 });
    // Another person's card is not found, and nothing was written by any refusal.
    const erin = await adult(t);
    const erinCard = await card(erin);
    const foreign = await choose(dana, obligationId, { paymentMethodId: erinCard });
    expect(foreign.status).toBe(404);
    const untouched = await t.http.get(`/v1/obligations/${obligationId}`).set(dana.header);
    expect(untouched.body.status).toBe('open');
    expect(
      await t.db
        .selectFrom('installment_plans')
        .select('id')
        .where('source_obligation_id', '=', obligationId)
        .execute(),
    ).toHaveLength(0);
  });

  it('SPK-PAY-018 §4.10: only someone who may pay the fee chooses a plan, as the payer; staff never do, and only the payer manages the plan', async () => {
    const { dana, maya, cardId } = await family();
    const obligationId = await fee(maya);
    // A stranger with a card of their own: the fee does not exist for them.
    const erin = await adult(t);
    const erinCard = await card(erin);
    expect((await choose(erin, obligationId, { paymentMethodId: erinCard })).status).toBe(404);
    // Finance staff cannot put a customer on a plan or use a customer's card.
    const byStaff = await choose(finance, obligationId, { paymentMethodId: cardId });
    expect([403, 404]).toContain(byStaff.status);
    const res = await choose(dana, obligationId, { paymentMethodId: cardId });
    expect(res.status).toBe(201);
    const plan = res.body.plan as Plan;
    // Moving the plan to another card: its payer only, with one of her own cards.
    const move = (actor: Actor, paymentMethodId: string, expectedRevision: number) =>
      post(t, `/v1/installment-plans/${plan.id}/payment-method`, actor.header, {
        paymentMethodId,
        authorizeFutureInstallments: true,
        expectedRevision,
      });
    expect((await move(erin, erinCard, plan.revision)).status).toBe(404);
    expect([403, 404]).toContain((await move(finance, cardId, plan.revision)).status);
    expect((await move(dana, erinCard, plan.revision)).status).toBe(404);
    const other = await card(dana, FakeSetupTokens.mastercard);
    const stale = await move(dana, other, plan.revision + 5);
    expect(stale.status).toBe(409);
    expect(stale.body.code).toBe('STALE_REVISION');
    const moved = await move(dana, other, plan.revision);
    expect(moved.status).toBe(201);
    expect(moved.body).toMatchObject({ paymentMethodId: other, revision: plan.revision + 1 });
    expect(moved.body.authorization.authorizedByPersonId).toBe(dana.personId);
    // The list of plans is the payer's own.
    expect((await t.http.get('/v1/me/installment-plans').set(erin.header)).body.items).toEqual([]);
    await drain(t);
  });

  it('SPK-PAY-018, SPK-PAY-017: a card a plan charges cannot be removed until the plan names another, and the database refuses it too', async () => {
    const { dana, maya, cardId } = await family();
    const res = await choose(dana, await fee(maya), { paymentMethodId: cardId });
    const plan = res.body.plan as Plan;
    const listed = await t.http.get('/v1/me/payment-methods').set(dana.header);
    const method = (
      listed.body.items as Array<{ id: string; revision: number; inUseByPlan: boolean }>
    )[0];
    expect(method?.inUseByPlan).toBe(true);
    const refused = await post(t, `/v1/me/payment-methods/${cardId}/remove`, dana.header, {
      expectedRevision: method?.revision,
    });
    expect(refused.status).toBe(409);
    expect(refused.body.details).toMatchObject({ code: 'PAYMENT_METHOD_IN_USE' });
    expect(
      await refusal(
        t.db
          .updateTable('payment_methods')
          .set({ status: 'removed', removed_at: t.clock.now(), is_default: false })
          .where('id', '=', cardId)
          .execute(),
      ),
    ).toMatchObject({ constraint: 'payment_methods_in_use_by_plan' });
    const other = await card(dana, FakeSetupTokens.mastercard);
    const moved = await post(t, `/v1/installment-plans/${plan.id}/payment-method`, dana.header, {
      paymentMethodId: other,
      authorizeFutureInstallments: true,
      expectedRevision: plan.revision,
    });
    expect(moved.status).toBe(201);
    const again = await t.http.get('/v1/me/payment-methods').set(dana.header);
    const freed = (again.body.items as Array<{ id: string; revision: number }>).find(
      (m) => m.id === cardId,
    );
    const removed = await post(t, `/v1/me/payment-methods/${cardId}/remove`, dana.header, {
      expectedRevision: freed?.revision,
    });
    expect(removed.status).toBe(201);
    expect(removed.body.status).toBe('removed');
    await drain(t);
  });

  it('ADR-002: with the switch off no plan is offered or chosen, and paying in full is unchanged', async () => {
    const { dana, maya, cardId } = await family();
    const obligationId = await fee(maya);
    await setCapability(t.db, t.organizationId, 'pay_time_installments', false);
    expect((await options(dana, obligationId)).body).toMatchObject({
      available: false,
      reason: 'capability_off',
      option: null,
    });
    const refused = await choose(dana, obligationId, { paymentMethodId: cardId });
    expect(refused.status).toBe(403);
    expect(refused.body.details).toMatchObject({ code: 'CAPABILITY_DISABLED' });
    const full = await post(t, `/v1/obligations/${obligationId}/payments`, dana.header, {
      paymentMethodId: cardId,
    });
    expect(full.status).toBe(201);
    expect(full.body.payment).toMatchObject({ status: 'succeeded', amountMinor: 12_000 });
    await drain(t);
  });

  it('§4.7: the database refuses a pay-time plan without a saved method, with two sources, with another person’s method, or that does not match the fee it replaces; one fee has one plan', async () => {
    const { dana, maya, cardId } = await family();
    const erin = await adult(t);
    const erinCard = await card(erin);
    const obligationId = await fee(maya, 9_000);
    const insert = (overrides: Record<string, unknown>) =>
      t.db
        .insertInto('installment_plans')
        .values({
          id: newId(),
          organization_id: t.organizationId,
          order_id: null,
          source_obligation_id: obligationId,
          payer_person_id: dana.personId,
          currency: 'USD',
          total_minor: 9_000,
          installment_count: 3,
          payment_authorization: json({
            paymentMethodRef: 'pmv_test_ref',
            authorizedAt: t.clock.now().toISOString(),
            authorizedByPersonId: dana.personId,
          }),
          payment_method_id: cardId,
          retry_policy: json({ maxAttempts: 3, retryIntervalHours: 72 }),
          notice_policy: json({ daysBefore: 3 }),
          policy_version_id: null,
          created_by: json({ kind: 'system', actorLabel: 'schema-test' }),
          completed_at: null,
          defaulted_at: null,
          canceled_at: null,
          ...overrides,
        } as never)
        .execute();
    expect(await refusal(insert({ payment_method_id: null }))).toMatchObject({
      constraint: 'installment_plans_pay_time_method',
    });
    expect(await refusal(insert({ source_obligation_id: null }))).toMatchObject({
      constraint: 'installment_plans_one_source',
    });
    expect(await refusal(insert({ payment_method_id: erinCard }))).toMatchObject({
      constraint: 'installment_plans_saved_method_owner',
    });
    expect(await refusal(insert({ total_minor: 8_000 }))).toMatchObject({
      constraint: 'installment_plans_source_matches_fee',
    });
    expect(await refusal(insert({ currency: 'EUR' }))).toMatchObject({
      constraint: 'installment_plans_source_matches_fee',
    });
    // The service's own plan, then a second one for the same fee written past the service.
    const res = await choose(dana, obligationId, { paymentMethodId: cardId });
    expect(res.status).toBe(201);
    expect(await refusal(insert({}))).toMatchObject({
      constraint: 'installment_plans_source_obligation_idx',
    });
    // A plan's source never changes afterwards.
    expect(
      await refusal(
        t.db
          .updateTable('installment_plans')
          .set({ source_obligation_id: await fee(maya, 9_000) })
          .where('id', '=', res.body.plan.id as string)
          .execute(),
      ),
    ).toMatchObject({ constraint: 'installment_plans_source_immutable' });
    await drain(t);
  });

  it('SPK-PAY-017: a checkout paid with a saved method charges it, and its installment plan keeps charging that method', async () => {
    const dana = await adult(t);
    const cardId = await card(dana);
    const setup = await offering(t, { basePriceMinor: 30_000 });
    const { basketId } = await basketFor(t, dana, [setup]);
    const quote = await quoteFor(t, dana, basketId, {
      paymentPlan: { kind: 'installments', count: 3 },
    });
    const callsBefore = provider(t).paymentCalls.length;
    const res = await post(t, '/v1/registration-checkouts', dana.header, {
      quoteId: quote.id,
      payment: { method: 'saved', paymentMethodId: cardId },
      authorizeFutureInstallments: true,
    });
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({
      status: 'completed',
      payment: { amountMinor: 10_000, status: 'succeeded', paymentMethodId: cardId },
    });
    expect(provider(t).paymentCalls.slice(callsBefore)).toEqual([
      expect.objectContaining({ amountMinor: 10_000, savedMethod: { customerKey: dana.personId } }),
    ]);
    const order = await t.http.get(`/v1/orders/${res.body.orderId as string}`).set(dana.header);
    const plan = await planOf(dana, order.body.installmentPlanId as string);
    expect(plan).toMatchObject({ paymentMethodId: cardId, sourceObligationId: null });
    expect(JSON.stringify(plan)).not.toContain(FAKE_SAVED_METHOD_PREFIX);
    // Another person's saved method never pays a checkout.
    const erin = await adult(t);
    const erinCard = await card(erin);
    const other = await basketFor(t, dana, [await offering(t, { basePriceMinor: 5_000 })]);
    const otherQuote = await quoteFor(t, dana, other.basketId);
    const foreign = await post(t, '/v1/registration-checkouts', dana.header, {
      quoteId: otherQuote.id,
      payment: { method: 'saved', paymentMethodId: erinCard },
    });
    expect(foreign.status).toBe(404);
    await drain(t);
  });

  it('SPK-PAY-018, SPK-PAY-006, M 3b: a declined first installment moves no money; nothing is collected until the payer pays it, later failures reach the payer and finance, and the payer changes the card and pays early', async () => {
    // The plan's card is one whose every charge is declined.
    const { dana, maya, cardId } = await family(FakeSetupTokens.declines);
    const obligationId = await fee(maya);
    const res = await choose(dana, obligationId, { paymentMethodId: cardId });
    expect(res.status).toBe(201);
    expect(res.body.firstPayment.payment).toMatchObject({
      status: 'failed',
      failureReason: 'card_declined',
      amountMinor: 4_000,
    });
    expect(res.body.firstPayment.receipt).toBeNull();
    let plan = res.body.plan as Plan;
    expect(plan).toMatchObject({ status: 'active', outstandingMinor: 12_000 });
    expect(statuses(plan)).toEqual(['scheduled', 'scheduled', 'scheduled']);
    // The decline of the payer's own payment is not an installment failure: no retry count, no
    // finance exception.
    expect(plan.installments[0]).toMatchObject({ attemptCount: 0, lastFailureReason: null });
    const first = plan.installments[0] as Installment;
    const second = plan.installments[1] as Installment;
    expect(
      await t.db
        .selectFrom('operational_exceptions')
        .select('id')
        .where('category', '=', 'finance.installment_failed')
        .where(
          'affected_id',
          'in',
          plan.installments.map((i) => i.id),
        )
        .execute(),
    ).toHaveLength(0);
    // The first installment is an ordinary open fee of the child, due today.
    const open = await t.http.get(`/v1/obligations/${first.obligationId}`).set(dana.header);
    expect(open.body).toMatchObject({
      status: 'open',
      description: 'Spring Rec League · 1 of 3',
      totals: { remainingMinor: 4_000 },
    });
    // The second comes due while the first is unpaid: the worker charges nothing.
    t.clock.set(new Date(new Date(second.dueAt).getTime() + 1_000).toISOString());
    await worker(t).runOnce();
    expect(await collections(plan)).toEqual([]);
    // Finance staff cannot collect the payer's first installment either.
    const forced = await post(t, `/v1/installments/${first.id}/collect`, finance.header, {});
    expect(forced.status).toBe(409);
    expect(forced.body.details).toMatchObject({ code: 'FIRST_INSTALLMENT_PAID_BY_PAYER' });
    // The payer pays the first installment with another saved card, through the ordinary command.
    const visa = await card(dana, FakeSetupTokens.visa);
    const paid = await post(t, `/v1/obligations/${first.obligationId}/payments`, dana.header, {
      paymentMethodId: visa,
    });
    expect(paid.status).toBe(201);
    expect(paid.body.payment).toMatchObject({ status: 'succeeded', amountMinor: 4_000 });
    await drain(t);
    plan = await planOf(dana, plan.id);
    expect(statuses(plan)).toEqual(['paid', 'scheduled', 'scheduled']);
    // Now the worker collects the second from the plan's card, which declines: a failed
    // installment with its retry, the payer's notice event and the finance operator's exception.
    await worker(t).runOnce();
    expect(await collections(plan)).toEqual([{ installment_id: second.id, status: 'failed' }]);
    plan = await planOf(dana, plan.id);
    expect(plan.installments[1]).toMatchObject({
      status: 'failed',
      attemptCount: 1,
      lastFailureReason: 'card_declined',
    });
    const exception = await t.db
      .selectFrom('operational_exceptions')
      .select(['owner_queue', 'status'])
      .where('category', '=', 'finance.installment_failed')
      .where('affected_id', '=', second.id)
      .executeTakeFirstOrThrow();
    expect(exception).toEqual({ owner_queue: 'finance_operator', status: 'open' });
    const failedEvent = await t.db
      .selectFrom('outbox_events')
      .select('payload')
      .where('event_type', '=', 'finance.installment_failed')
      .where('aggregate_id', '=', second.id)
      .executeTakeFirstOrThrow();
    expect(failedEvent.payload).toMatchObject({ orderId: null, payerPersonId: dana.personId });
    await drain(t);
    // M 4a "Manage plan": change the card, then pay the rest early with the ordinary command.
    const moved = await post(t, `/v1/installment-plans/${plan.id}/payment-method`, dana.header, {
      paymentMethodId: visa,
      authorizeFutureInstallments: true,
      expectedRevision: plan.revision,
    });
    expect(moved.status).toBe(201);
    for (const step of plan.installments.slice(1)) {
      const early = await post(t, `/v1/obligations/${step.obligationId}/payments`, dana.header, {
        paymentMethodId: visa,
      });
      expect(early.status).toBe(201);
      expect(early.body.payment).toMatchObject({ status: 'succeeded', amountMinor: 4_000 });
    }
    await drain(t);
    plan = await planOf(dana, plan.id);
    expect(plan).toMatchObject({ status: 'completed', outstandingMinor: 0 });
    expect(statuses(plan)).toEqual(['paid', 'paid', 'paid']);
    // Paid early: when the third comes due nothing is charged again.
    t.clock.set(
      new Date(
        new Date((plan.installments[2] as Installment).dueAt).getTime() + 1_000,
      ).toISOString(),
    );
    await worker(t).runOnce();
    expect(await collections(plan)).toHaveLength(1);
    expect((await t.http.get('/v1/me/installment-plans').set(dana.header)).body.items).toEqual([]);
    await drain(t);
  });

  it('SPK-PAY-018, SPK-PAY-006: later installments are collected by the worker from the saved card when due, once each', async () => {
    const { dana, maya, cardId } = await family();
    const res = await choose(dana, await fee(maya), { paymentMethodId: cardId });
    expect(res.status).toBe(201);
    let plan = res.body.plan as Plan;
    const second = plan.installments[1] as Installment;
    const third = plan.installments[2] as Installment;
    // Not due yet: nothing is charged.
    await worker(t).runOnce();
    expect(await collections(plan)).toEqual([]);
    t.clock.set(new Date(new Date(second.dueAt).getTime() + 1_000).toISOString());
    await worker(t).runOnce();
    expect(await collections(plan)).toEqual([{ installment_id: second.id, status: 'succeeded' }]);
    // A second run at the same time charges nothing more.
    const afterSecond = provider(t).paymentCalls.length;
    expect((await worker(t).runOnce()).installmentsCollected).toBe(0);
    expect(provider(t).paymentCalls.length).toBe(afterSecond);
    plan = await planOf(dana, plan.id);
    expect(statuses(plan)).toEqual(['paid', 'paid', 'scheduled']);
    const attempt = await t.db
      .selectFrom('payment_attempts')
      .select(['purpose', 'payment_method_id', 'payer_person_id', 'status', 'amount_minor'])
      .where('installment_id', '=', second.id)
      .executeTakeFirstOrThrow();
    expect(attempt).toEqual({
      purpose: 'installment',
      payment_method_id: cardId,
      payer_person_id: dana.personId,
      status: 'succeeded',
      amount_minor: 4_000,
    });
    t.clock.set(new Date(new Date(third.dueAt).getTime() + 1_000).toISOString());
    await worker(t).runOnce();
    expect(await collections(plan)).toEqual([
      { installment_id: second.id, status: 'succeeded' },
      { installment_id: third.id, status: 'succeeded' },
    ]);
    await drain(t);
    plan = await planOf(dana, plan.id);
    expect(plan).toMatchObject({ status: 'completed', outstandingMinor: 0 });
    const totals = await ledgerTotals(t);
    expect(totals.debits).toBe(totals.credits);
  });
});
