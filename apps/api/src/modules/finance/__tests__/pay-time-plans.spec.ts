import { newId } from '@sportspark/contracts';
import { json, pgConstraintName, pgErrorCode } from '@sportspark/db';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { setCapability, type TestApp } from '../../../testing';
import {
  FAKE_SAVED_METHOD_PREFIX,
  FakePaymentTokens,
  FakeSetupTokens,
} from '../providers/fake-payment.provider';
import { PLAN_FIRST_CHARGE_FAILED } from '../services/pay-time-plan-undo.service';
import { createObligationFixture } from '../testing/finance-fixtures';
import {
  MINUTE,
  adult,
  basketFor,
  child,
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
  /** The person's fees outside any plan, oldest first (a fee and, once undone, the fee owed again). */
  const feesOf = (debtorPersonId: string) =>
    t.db
      .selectFrom('obligations')
      .select([
        'id',
        'status',
        'status_reason',
        'amount_minor',
        'allocated_minor',
        'currency',
        'description',
        'source_kind',
        'source_id',
        'order_id',
        'responsible_payer_person_id',
        'due_at',
      ])
      .where('debtor_person_id', '=', debtorPersonId)
      .where('installment_plan_id', 'is', null)
      .orderBy('created_at')
      .orderBy('id')
      .execute();
  const undoAudits = (planId: string) =>
    t.db
      .selectFrom('audit_records')
      .select(['before_revision', 'after_revision', 'details'])
      .where('action', '=', 'finance.undo_installment_plan')
      .where('target_id', '=', planId)
      .execute();
  const undoEvents = (planId: string) =>
    t.db
      .selectFrom('outbox_events')
      .select('payload')
      .where('event_type', '=', 'finance.installment_plan_undone')
      .where('aggregate_id', '=', planId)
      .execute();
  /** Open work for finance about the plan or its installments. */
  const planExceptions = (plan: Plan) =>
    t.db
      .selectFrom('operational_exceptions')
      .select('category')
      .where('status', '=', 'open')
      .where('affected_id', 'in', [plan.id, ...plan.installments.map((i) => i.id)])
      .execute();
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
      savedMethod: { customerKey: dana.personId, customerReference: expect.any(String) },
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
    // SPK-REPORT-004: the sales report counts the fee once, as the charge it was (migration 1312).
    const charged = await t.db
      .selectFrom('reporting_charges_v')
      .innerJoin('obligations', 'obligations.id', 'reporting_charges_v.obligation_id')
      .select(['reporting_charges_v.charge_kind', 'reporting_charges_v.amount_minor'])
      .where((eb) =>
        eb.or([
          eb('obligations.id', '=', obligationId),
          eb('obligations.installment_plan_id', '=', plan.id),
        ]),
      )
      .execute();
    expect(charged).toEqual([1, 2, 3].map(() => ({ charge_kind: 'manual', amount_minor: 4_000 })));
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

  it('SPK-PAY-009, SPK-PAY-018 (tour issue 2-12): after the plan replaces the fee, what the child owes is the installments still to pay, never the fee as well', async () => {
    const { dana, maya, cardId } = await family();
    const obligationId = await fee(maya);
    const owed = async () => {
      const res = await t.http.get(`/v1/people/${maya}/money-summary`).set(dana.header);
      expect(res.status).toBe(200);
      return res.body as {
        accountBalance: Array<{ currency: string; amountMinor: number }>;
        openObligations: number;
      };
    };
    // Before: the whole fee, once.
    expect(await owed()).toMatchObject({
      accountBalance: [{ currency: 'USD', amountMinor: 12_000 }],
      openObligations: 1,
    });
    const res = await choose(dana, obligationId, { paymentMethodId: cardId });
    expect(res.status).toBe(201);
    // After: the first part paid now, two parts of 40.00 still owed; the replaced fee counts
    // nowhere (120.00 + 80.00 would be the double count the tour suspected).
    expect(await owed()).toMatchObject({
      accountBalance: [{ currency: 'USD', amountMinor: 8_000 }],
      openObligations: 2,
    });
    const open = await t.http
      .get(`/v1/obligations?debtorPersonId=${maya}&status=open`)
      .set(dana.header);
    expect(open.status).toBe(200);
    expect(
      (open.body.items as Array<{ description: string; totals: { remainingMinor: number } }>)
        .map((o) => [o.description, o.totals.remainingMinor])
        .sort(),
    ).toEqual([
      ['Spring Rec League · 2 of 3', 4_000],
      ['Spring Rec League · 3 of 3', 4_000],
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
      expect.objectContaining({
        amountMinor: 10_000,
        savedMethod: { customerKey: dana.personId, customerReference: expect.any(String) },
      }),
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

  it('SPK-PAY-018: a declined first charge undoes the plan in one unit of work: the plan and its installments are canceled, the fee is owed again in full, the payer pays it another way and the card can be removed; a replay changes nothing', async () => {
    // The plan's card is one whose every charge is declined.
    const { dana, maya, cardId } = await family(FakeSetupTokens.declines);
    const obligationId = await fee(maya);
    // The fee names what billed it: the fee owed again names the same source.
    const sourceId = newId();
    await t.db
      .updateTable('obligations')
      .set({ source_id: sourceId })
      .where('id', '=', obligationId)
      .execute();
    const original = await t.db
      .selectFrom('obligations')
      .select(['due_at', 'responsible_payer_person_id'])
      .where('id', '=', obligationId)
      .executeTakeFirstOrThrow();
    const idempotencyKey = `k-${newId()}`;
    const callsBefore = provider(t).paymentCalls.length;
    const res = await choose(dana, obligationId, { paymentMethodId: cardId }, idempotencyKey);
    expect(res.status).toBe(201);
    expect(res.body.firstPayment.payment).toMatchObject({
      status: 'failed',
      failureReason: 'card_declined',
      amountMinor: 4_000,
    });
    expect(res.body.firstPayment.receipt).toBeNull();
    const plan = res.body.plan as Plan;
    // Nothing of the plan is owed any more.
    expect(plan).toMatchObject({ status: 'canceled', outstandingMinor: 0 });
    expect(statuses(plan)).toEqual(['canceled', 'canceled', 'canceled']);
    const attemptId = res.body.firstPayment.payment.id as string;
    const steps = await t.db
      .selectFrom('obligations')
      .select(['status', 'status_reason', 'allocated_minor'])
      .where('installment_plan_id', '=', plan.id)
      .execute();
    expect(steps).toHaveLength(3);
    expect(
      steps.every(
        (o) =>
          o.status === 'canceled' &&
          o.status_reason === PLAN_FIRST_CHARGE_FAILED &&
          o.allocated_minor === 0,
      ),
    ).toBe(true);
    // The fee is owed again: one open fee of the child for the whole amount, the same source,
    // description and due date; the one the plan replaced stays canceled as a fact.
    const fees = await feesOf(maya);
    expect(fees).toHaveLength(2);
    expect(fees.find((f) => f.id === obligationId)).toMatchObject({
      status: 'canceled',
      status_reason: 'replaced_by_installment_plan',
    });
    const restored = fees.find((f) => f.id !== obligationId)!;
    expect(restored).toMatchObject({
      status: 'open',
      amount_minor: 12_000,
      allocated_minor: 0,
      currency: 'USD',
      description: 'Spring Rec League',
      source_kind: 'manual',
      source_id: sourceId,
      order_id: null,
      responsible_payer_person_id: original.responsible_payer_person_id,
    });
    expect(new Date(restored.due_at).toISOString()).toBe(new Date(original.due_at).toISOString());
    const totals = await ledgerTotals(t);
    expect(totals.debits).toBe(totals.credits);
    // Audited on the plan, and announced.
    const undone = await undoAudits(plan.id);
    expect(undone).toHaveLength(1);
    expect(undone[0]).toMatchObject({
      before_revision: plan.revision - 1,
      after_revision: plan.revision,
      details: {
        paymentAttemptId: attemptId,
        failureReason: 'card_declined',
        sourceObligationId: obligationId,
        restoredObligationId: restored.id,
        feeAlreadyStanding: false,
      },
    });
    expect(JSON.stringify(undone[0]?.details)).not.toContain(FAKE_SAVED_METHOD_PREFIX);
    const events = await undoEvents(plan.id);
    expect(events).toHaveLength(1);
    expect(events[0]?.payload).toEqual({
      organizationId: t.organizationId,
      planId: plan.id,
      sourceObligationId: obligationId,
      restoredObligationId: restored.id,
      payerPersonId: dana.personId,
      paymentAttemptId: attemptId,
    });
    // A decline of the payer's own choice is not a collection failure: no finance exception.
    expect(await planExceptions(plan)).toEqual([]);

    // Replay of the command (same key): the stored answer, no second charge, no second undo.
    const replay = await choose(dana, obligationId, { paymentMethodId: cardId }, idempotencyKey);
    expect(replay.status).toBe(201);
    expect(replay.body.plan.id).toBe(plan.id);
    expect(provider(t).paymentCalls.slice(callsBefore)).toHaveLength(1);
    // Replay of the evidence (the provider's webhook for the decline, twice; a reconciliation).
    await deliver(t, provider(t).paymentWebhook(attemptId));
    await deliver(t, provider(t).paymentWebhook(attemptId));
    await processInbox(t);
    const reconciled = await post(t, `/v1/payments/${attemptId}/reconcile`, finance.header);
    expect(reconciled.body.status).toBe('failed');
    expect(await undoAudits(plan.id)).toHaveLength(1);
    expect(await undoEvents(plan.id)).toHaveLength(1);
    expect(await feesOf(maya)).toHaveLength(2);

    // The payer is back where they started. The canceled plan no longer holds the card...
    const listed = await t.http.get('/v1/me/payment-methods').set(dana.header);
    const method = (
      listed.body.items as Array<{ id: string; revision: number; inUseByPlan: boolean }>
    ).find((m) => m.id === cardId);
    expect(method?.inUseByPlan).toBe(false);
    const removed = await post(t, `/v1/me/payment-methods/${cardId}/remove`, dana.header, {
      expectedRevision: method?.revision,
    });
    expect(removed.status).toBe(201);
    expect(removed.body.status).toBe('removed');
    // ...no plan is listed as running, and the worker has nothing to collect, now or later.
    expect((await t.http.get('/v1/me/installment-plans').set(dana.header)).body.items).toEqual([]);
    t.clock.set(
      new Date(
        new Date((plan.installments[1] as Installment).dueAt).getTime() + 1_000,
      ).toISOString(),
    );
    await worker(t).runOnce();
    expect(await collections(plan)).toEqual([]);
    // ...and the fee can be put on a plan again with a card that works, or paid in full.
    const visa = await card(dana, FakeSetupTokens.visa);
    const offered = await options(dana, restored.id);
    expect(offered.body).toMatchObject({ available: true, option: { totalMinor: 12_000 } });
    const again = await choose(dana, restored.id, { paymentMethodId: visa });
    expect(again.status).toBe(201);
    expect(again.body.plan).toMatchObject({
      status: 'active',
      sourceObligationId: restored.id,
      outstandingMinor: 8_000,
    });
    expect(statuses(again.body.plan as Plan)).toEqual(['paid', 'scheduled', 'scheduled']);
    await drain(t);
  });

  it('SPK-PAY-018: after a declined first charge the fee owed again is paid in full another way', async () => {
    const { dana, maya, cardId } = await family(FakeSetupTokens.declines);
    const obligationId = await fee(maya);
    const res = await choose(dana, obligationId, { paymentMethodId: cardId });
    expect(res.status).toBe(201);
    expect(res.body.plan.status).toBe('canceled');
    const restored = (await feesOf(maya)).find((f) => f.status === 'open')!;
    // The replaced fee cannot be paid; the fee owed again can, by token or by another saved card.
    const old = await post(t, `/v1/obligations/${obligationId}/payments`, dana.header, {
      paymentMethodToken: FakePaymentTokens.succeed,
    });
    expect(old.status).toBe(409);
    const paid = await post(t, `/v1/obligations/${restored.id}/payments`, dana.header, {
      paymentMethodToken: FakePaymentTokens.succeed,
    });
    expect(paid.status).toBe(201);
    expect(paid.body.payment).toMatchObject({ status: 'succeeded', amountMinor: 12_000 });
    expect(paid.body.obligation).toMatchObject({ status: 'settled' });
    const totals = await ledgerTotals(t);
    expect(totals.debits).toBe(totals.credits);
    await drain(t);
  });

  it("SPK-PAY-018 (family walkthrough issue 32): after a declined first charge the payer reads the fee owed again among their open fees, with the replaced fee's source, description, amount and due date, and neither the plan nor its first part is open", async () => {
    const { dana, maya, cardId } = await family(FakeSetupTokens.declines);
    const obligationId = await fee(maya);
    const replaced = await t.http.get(`/v1/obligations/${obligationId}`).set(dana.header);
    expect(replaced.status).toBe(200);
    const res = await choose(dana, obligationId, { paymentMethodId: cardId });
    expect(res.status).toBe(201);
    expect(res.body.plan.status).toBe('canceled');
    expect(res.body.firstPayment.payment.status).toBe('failed');
    expect(res.body.firstPayment.obligation.status).toBe('canceled');
    const open = await t.http
      .get('/v1/obligations')
      .query({ debtorPersonId: maya, status: 'open' })
      .set(dana.header);
    expect(open.status).toBe(200);
    const items = open.body.items as Array<Record<string, unknown>>;
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      status: 'open',
      source: replaced.body.source,
      description: replaced.body.description,
      dueAt: replaced.body.dueAt,
      totals: { amountMinor: 12_000, remainingMinor: 12_000, currency: 'USD' },
    });
    expect(items[0]?.id).not.toBe(obligationId);
    // The replaced fee and the plan's first part are closed: paying either is refused.
    for (const closed of [obligationId, res.body.firstPayment.obligation.id as string]) {
      const again = await post(t, `/v1/obligations/${closed}/payments`, dana.header, {
        paymentMethodToken: FakePaymentTokens.succeed,
      });
      expect(again.status).toBe(409);
    }
    await drain(t);
  });

  it('SPK-PAY-018, SPK-PAY-007: an unknown first charge undoes nothing; once reconciliation settles it as failed the plan is undone and the fee owed again, once', async () => {
    const { dana, maya, cardId } = await family();
    const obligationId = await fee(maya);
    // The call times out after the provider declined: unknown to us.
    provider(t).scriptPayments(FakePaymentTokens.timeoutDeclined);
    const res = await choose(dana, obligationId, { paymentMethodId: cardId });
    expect(res.status).toBe(201);
    expect(res.body.firstPayment.payment).toMatchObject({ status: 'unknown' });
    const attemptId = res.body.firstPayment.payment.id as string;
    let plan = res.body.plan as Plan;
    // Unknown is not failure: the plan stands as chosen and the fee stays replaced.
    expect(plan).toMatchObject({ status: 'active', outstandingMinor: 12_000 });
    expect(statuses(plan)).toEqual(['scheduled', 'scheduled', 'scheduled']);
    expect(await feesOf(maya)).toEqual([
      expect.objectContaining({ id: obligationId, status: 'canceled' }),
    ]);
    expect(await undoAudits(plan.id)).toEqual([]);
    // No second charge of the first installment while the outcome is unknown, and the card stays.
    const first = plan.installments[0] as Installment;
    const retry = await post(t, `/v1/obligations/${first.obligationId}/payments`, dana.header, {
      paymentMethodToken: FakePaymentTokens.succeed,
    });
    expect(retry.status).toBe(409);
    expect(retry.body.code).toBe('PAYMENT_OUTCOME_UNKNOWN');
    const listed = await t.http.get('/v1/me/payment-methods').set(dana.header);
    const method = (listed.body.items as Array<{ id: string; revision: number }>).find(
      (m) => m.id === cardId,
    );
    const kept = await post(t, `/v1/me/payment-methods/${cardId}/remove`, dana.header, {
      expectedRevision: method?.revision,
    });
    expect(kept.status).toBe(409);
    // Too early for the worker to ask the provider: still nothing is undone.
    await worker(t).runOnce();
    plan = await planOf(dana, plan.id);
    expect(plan.status).toBe('active');
    expect(await undoAudits(plan.id)).toEqual([]);
    // The worker's reconciliation finds the decline: the same restoration as a decline at once.
    t.clock.advance(16 * MINUTE);
    await worker(t).runOnce();
    const attempt = await t.db
      .selectFrom('payment_attempts')
      .select(['status', 'failure_reason', 'evidence_source'])
      .where('id', '=', attemptId)
      .executeTakeFirstOrThrow();
    expect(attempt).toEqual({
      status: 'failed',
      failure_reason: 'card_declined',
      evidence_source: 'reconciliation',
    });
    plan = await planOf(dana, plan.id);
    expect(plan).toMatchObject({ status: 'canceled', outstandingMinor: 0 });
    expect(statuses(plan)).toEqual(['canceled', 'canceled', 'canceled']);
    const fees = await feesOf(maya);
    expect(fees).toHaveLength(2);
    const restored = fees.find((f) => f.id !== obligationId)!;
    expect(restored).toMatchObject({ status: 'open', amount_minor: 12_000, allocated_minor: 0 });
    expect(await undoAudits(plan.id)).toHaveLength(1);
    expect(await undoEvents(plan.id)).toHaveLength(1);
    // The lost outcome's exception is settled by the evidence; none is left on the plan.
    const unknown = await t.db
      .selectFrom('operational_exceptions')
      .select('status')
      .where('category', '=', 'finance.unknown_payment_outcome')
      .where('affected_id', '=', attemptId)
      .executeTakeFirstOrThrow();
    expect(unknown.status).toBe('resolved');
    expect(await planExceptions(plan)).toEqual([]);
    // Replay: another reconciliation, another worker pass and the provider's late webhook.
    const again = await post(t, `/v1/payments/${attemptId}/reconcile`, finance.header);
    expect(again.body.status).toBe('failed');
    await worker(t).runOnce();
    await deliver(t, provider(t).paymentWebhook(attemptId));
    await processInbox(t);
    expect(await undoAudits(plan.id)).toHaveLength(1);
    expect(await undoEvents(plan.id)).toHaveLength(1);
    expect(await feesOf(maya)).toHaveLength(2);
    // The card is free again and the fee can be paid.
    const freed = (
      (await t.http.get('/v1/me/payment-methods').set(dana.header)).body.items as Array<{
        id: string;
        revision: number;
      }>
    ).find((m) => m.id === cardId);
    const removed = await post(t, `/v1/me/payment-methods/${cardId}/remove`, dana.header, {
      expectedRevision: freed?.revision,
    });
    expect(removed.status).toBe(201);
    const totals = await ledgerTotals(t);
    expect(totals.debits).toBe(totals.credits);
    await drain(t);
  });

  it('SPK-PAY-018, SPK-PAY-007: an unknown first charge that reconciliation settles as succeeded pays the first installment and the plan runs on; nothing is undone, however often it is replayed', async () => {
    const { dana, maya, cardId } = await family();
    const obligationId = await fee(maya);
    // The call times out after the provider captured the money: unknown to us.
    provider(t).scriptPayments(FakePaymentTokens.timeout);
    const res = await choose(dana, obligationId, { paymentMethodId: cardId });
    expect(res.status).toBe(201);
    expect(res.body.firstPayment.payment).toMatchObject({ status: 'unknown' });
    const attemptId = res.body.firstPayment.payment.id as string;
    let plan = res.body.plan as Plan;
    expect(plan).toMatchObject({ status: 'active', outstandingMinor: 12_000 });
    // The second comes due while the first is unsettled: the worker charges nothing for it.
    const second = plan.installments[1] as Installment;
    t.clock.set(new Date(new Date(second.dueAt).getTime() + 1_000).toISOString());
    // (the same pass reconciles the unknown charge: it was captured)
    await worker(t).runOnce();
    const attempt = await t.db
      .selectFrom('payment_attempts')
      .select(['status', 'evidence_source'])
      .where('id', '=', attemptId)
      .executeTakeFirstOrThrow();
    expect(attempt).toEqual({ status: 'succeeded', evidence_source: 'reconciliation' });
    await drain(t);
    plan = await planOf(dana, plan.id);
    expect(plan.status).toBe('active');
    expect(plan.installments[0]).toMatchObject({ status: 'paid' });
    // Nothing was undone: the fee stays replaced, one receipt for the first installment.
    expect(await undoAudits(plan.id)).toEqual([]);
    expect(await undoEvents(plan.id)).toEqual([]);
    expect(await feesOf(maya)).toEqual([
      expect.objectContaining({ id: obligationId, status: 'canceled' }),
    ]);
    // Replay of the evidence: a second reconciliation and the provider's webhook, twice.
    const again = await post(t, `/v1/payments/${attemptId}/reconcile`, finance.header);
    expect(again.body.status).toBe('succeeded');
    await deliver(t, provider(t).paymentWebhook(attemptId));
    await deliver(t, provider(t).paymentWebhook(attemptId));
    await processInbox(t);
    const receipts = await t.db
      .selectFrom('receipts')
      .select('amount_minor')
      .where('obligation_id', '=', (plan.installments[0] as Installment).obligationId)
      .execute();
    expect(receipts).toEqual([{ amount_minor: 4_000 }]);
    expect(await undoAudits(plan.id)).toEqual([]);
    // With the first paid the plan collects as usual: the second, due, is charged once.
    await worker(t).runOnce();
    await worker(t).runOnce();
    expect(await collections(plan)).toEqual([{ installment_id: second.id, status: 'succeeded' }]);
    plan = await planOf(dana, plan.id);
    expect(statuses(plan)).toEqual(['paid', 'paid', 'scheduled']);
    const totals = await ledgerTotals(t);
    expect(totals.debits).toBe(totals.credits);
    await drain(t);
  });

  it('SPK-PAY-018, SPK-PAY-011: money already received on a later installment is never undone: the plan is kept and the finance operator decides', async () => {
    const { dana, maya, cardId } = await family();
    const obligationId = await fee(maya);
    provider(t).scriptPayments(FakePaymentTokens.timeoutDeclined);
    const res = await choose(dana, obligationId, { paymentMethodId: cardId });
    expect(res.status).toBe(201);
    expect(res.body.firstPayment.payment).toMatchObject({ status: 'unknown' });
    const attemptId = res.body.firstPayment.payment.id as string;
    let plan = res.body.plan as Plan;
    const first = plan.installments[0] as Installment;
    const second = plan.installments[1] as Installment;
    // While the first charge is unknown the payer pays the second installment early.
    const early = await post(t, `/v1/obligations/${second.obligationId}/payments`, dana.header, {
      paymentMethodToken: FakePaymentTokens.succeed,
    });
    expect(early.status).toBe(201);
    expect(early.body.payment).toMatchObject({ status: 'succeeded', amountMinor: 4_000 });
    // The first charge is settled as declined: received money stays where it is.
    const reconciled = await post(t, `/v1/payments/${attemptId}/reconcile`, finance.header);
    expect(reconciled.body.status).toBe('failed');
    await drain(t);
    plan = await planOf(dana, plan.id);
    expect(plan).toMatchObject({ status: 'active', outstandingMinor: 8_000 });
    expect(statuses(plan)).toEqual(['scheduled', 'paid', 'scheduled']);
    expect(await undoAudits(plan.id)).toEqual([]);
    expect(await feesOf(maya)).toEqual([
      expect.objectContaining({ id: obligationId, status: 'canceled' }),
    ]);
    const raised = await t.db
      .selectFrom('operational_exceptions')
      .select(['owner_queue', 'status', 'severity', 'details'])
      .where('category', '=', 'finance.pay_time_plan_first_charge_failed')
      .where('affected_id', '=', plan.id)
      .execute();
    expect(raised).toHaveLength(1);
    expect(raised[0]).toMatchObject({
      owner_queue: 'finance_operator',
      status: 'open',
      severity: 'high',
      details: { paymentAttemptId: attemptId, firstObligationId: first.obligationId },
    });
    // The first installment is still an open fee: paid with another method, the plan runs on.
    const paid = await post(t, `/v1/obligations/${first.obligationId}/payments`, dana.header, {
      paymentMethodToken: FakePaymentTokens.succeed,
    });
    expect(paid.status).toBe(201);
    await drain(t);
    plan = await planOf(dana, plan.id);
    expect(statuses(plan)).toEqual(['paid', 'paid', 'scheduled']);
  });

  it('SPK-PAY-018, SPK-PAY-006, M 3b: a later installment the card declines reaches the payer and finance; the payer changes the card and pays early', async () => {
    const { dana, maya, cardId: visa } = await family();
    const res = await choose(dana, await fee(maya), { paymentMethodId: visa });
    expect(res.status).toBe(201);
    let plan = res.body.plan as Plan;
    expect(statuses(plan)).toEqual(['paid', 'scheduled', 'scheduled']);
    const first = plan.installments[0] as Installment;
    const second = plan.installments[1] as Installment;
    // Finance staff cannot collect the payer's own first installment.
    const forced = await post(t, `/v1/installments/${first.id}/collect`, finance.header, {});
    expect(forced.status).toBe(409);
    // The plan is moved to a card whose every charge is declined.
    const declining = await card(dana, FakeSetupTokens.declines);
    const toDeclining = await post(
      t,
      `/v1/installment-plans/${plan.id}/payment-method`,
      dana.header,
      {
        paymentMethodId: declining,
        authorizeFutureInstallments: true,
        expectedRevision: plan.revision,
      },
    );
    expect(toDeclining.status).toBe(201);
    // The worker collects the second from the plan's card, which declines: a failed installment
    // with its retry, the payer's notice event and the finance operator's exception. The plan
    // stands: only the first charge of a plan undoes it.
    t.clock.set(new Date(new Date(second.dueAt).getTime() + 1_000).toISOString());
    await worker(t).runOnce();
    expect(await collections(plan)).toEqual([{ installment_id: second.id, status: 'failed' }]);
    plan = await planOf(dana, plan.id);
    expect(plan.status).toBe('active');
    expect(plan.installments[1]).toMatchObject({
      status: 'failed',
      attemptCount: 1,
      lastFailureReason: 'card_declined',
    });
    expect(await undoAudits(plan.id)).toEqual([]);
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
    // A direct payment of a later installment that is declined is an ordinary failed payment.
    const declined = await post(t, `/v1/obligations/${second.obligationId}/payments`, dana.header, {
      paymentMethodId: declining,
    });
    expect(declined.status).toBe(201);
    expect(declined.body.payment).toMatchObject({ status: 'failed' });
    expect((await planOf(dana, plan.id)).status).toBe('active');
    expect(await undoAudits(plan.id)).toEqual([]);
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

  it('SPK-PAY-006, SPK-PAY-017 (§5.2): an installment is not charged to a card an earlier provider keeps; it is recorded as not collected', async () => {
    const { dana, maya, cardId } = await family();
    const res = await choose(dana, await fee(maya), { paymentMethodId: cardId });
    expect(res.status).toBe(201);
    const second = (res.body.plan as Plan).installments[1] as Installment;
    // Another provider is selected from now on; the card's own provider never changes.
    const selected = provider(t) as { name: string };
    const earlier = selected.name;
    const before = provider(t).paymentCalls.length;
    t.clock.set(new Date(new Date(second.dueAt).getTime() + 1_000).toISOString());
    selected.name = 'newer-payments';
    try {
      await worker(t).runOnce();
    } finally {
      selected.name = earlier;
    }
    expect(provider(t).paymentCalls.length).toBe(before);
    const plan = await planOf(dana, (res.body.plan as Plan).id);
    expect(plan.status).toBe('active');
    expect(plan.installments[1]).toMatchObject({
      status: 'failed',
      attemptCount: 1,
      lastFailureReason: 'payment_method_unavailable',
    });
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
