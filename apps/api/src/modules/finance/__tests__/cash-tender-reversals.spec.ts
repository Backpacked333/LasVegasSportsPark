import { json } from '@sportspark/db';
import { newId } from '@sportspark/contracts';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { TestApp } from '../../../testing';
import { authHeaderForPerson, createStaffMemberFixture } from '../../identity';
import { createObligationFixture } from '../testing/finance-fixtures';
import {
  adult,
  balanceOf,
  basketFor,
  drain,
  financeTestApp,
  ledgerTotals,
  offering,
  post,
  quoteFor,
  rejectsWith,
  staff,
  type Actor,
} from './support';

/**
 * SPK-PAY-012, SPK-PAY-010, SPK-PAY-008: a payment taken at the desk is corrected, its check is
 * returned, or its money is handed back; each is a new fact with its own journal, and never more
 * than was taken.
 */
describe('SPK-PAY-012: taking back a payment recorded at the desk', () => {
  let t: TestApp;
  let desk: Actor;
  let finance: Actor;

  beforeAll(async () => {
    t = await financeTestApp({ env: { PAYMENT_PROVIDER: 'none' } });
    desk = await staff(t, ['front_desk']);
    finance = await staff(t, ['finance_operator']);
  });
  afterAll(async () => {
    await t.close();
  });

  async function balance(amountMinor: number, debtor?: Actor) {
    const person = debtor ?? (await adult(t));
    const obligationId = await createObligationFixture(t, {
      debtorPersonId: person.personId,
      amountMinor,
    });
    return { person, obligationId };
  }

  function tender(
    obligationId: string,
    amountMinor: number,
    extra: Record<string, unknown> = {},
    actor: Actor = desk,
  ) {
    return post(t, '/v1/cash-tenders', actor.header, {
      obligationId,
      facilityId: t.facilityId,
      tenderKind: 'cash',
      amountMinor,
      currency: 'USD',
      evidence: { reference: 'Drawer 1' },
      ...extra,
    });
  }

  const readObligation = async (id: string) =>
    (await t.http.get(`/v1/obligations/${id}`).set(finance.header)).body;

  it('SPK-PAY-005: more than is owed is refused until the extra is confirmed', async () => {
    const { obligationId } = await balance(15_000);
    const refused = await tender(obligationId, 150_000);
    expect(refused.status).toBe(409);
    expect(refused.body.details).toMatchObject({
      code: 'TENDER_EXCEEDS_BALANCE',
      remainingMinor: 15_000,
      excessMinor: 135_000,
    });
    expect((await readObligation(obligationId)).totals.receivedMinor).toBe(0);
    const confirmed = await tender(obligationId, 16_000, { acceptExcess: true });
    expect(confirmed.status, JSON.stringify(confirmed.body)).toBe(201);
    expect(confirmed.body).toMatchObject({
      receipt: { allocatedMinor: 15_000, excessMinor: 1_000 },
      refundableMinor: 15_000,
      heldCreditMinor: 1_000,
      canVoid: true,
    });
  });

  it('SPK-PAY-010: a payment recorded by mistake is taken back whole; the balance is owed again and the books balance', async () => {
    const cashBefore = await balanceOf(t, 'cash_on_hand');
    const owedBefore = await balanceOf(t, 'customer_receivable');
    const heldBefore = await balanceOf(t, 'overpayment_liability');
    const { person, obligationId } = await balance(15_000);
    const recorded = await tender(obligationId, 15_500, { acceptExcess: true });
    expect(recorded.status).toBe(201);
    const id = recorded.body.id as string;
    const creditId = recorded.body.overpaymentCreditId as string;

    expect((await post(t, `/v1/cash-tenders/${id}/void`, finance.header, {})).status).toBe(400);
    const voided = await post(t, `/v1/cash-tenders/${id}/void`, finance.header, {
      reason: 'Typed the wrong amount',
    });
    expect(voided.status, JSON.stringify(voided.body)).toBe(201);
    expect(voided.body).toMatchObject({
      amountMinor: 15_500,
      refundableMinor: 0,
      heldCreditMinor: 0,
      canVoid: false,
      reversals: [
        {
          kind: 'void',
          amountMinor: 15_500,
          reopenedMinor: 15_000,
          creditMinor: 500,
          reason: 'Typed the wrong amount',
          reversedByPersonId: finance.personId,
        },
      ],
    });
    expect(await readObligation(obligationId)).toMatchObject({
      status: 'open',
      totals: { receivedMinor: 0, allocatedMinor: 0, remainingMinor: 15_000, excessMinor: 0 },
    });
    const credit = await t.db
      .selectFrom('credits')
      .select(['status', 'remaining_minor'])
      .where('id', '=', creditId)
      .executeTakeFirstOrThrow();
    expect(credit.status).toBe('revoked');
    const review = await t.db
      .selectFrom('operational_exceptions')
      .select('status')
      .where('category', '=', 'finance.overpayment_review')
      .where('affected_id', '=', creditId)
      .execute();
    expect(review.map((r) => r.status)).toEqual(['resolved']);
    expect(await balanceOf(t, 'cash_on_hand')).toBe(cashBefore);
    expect(await balanceOf(t, 'overpayment_liability')).toBe(heldBefore);
    expect(await balanceOf(t, 'customer_receivable')).toBe(owedBefore + 15_000);
    const totals = await ledgerTotals(t);
    expect(totals.debits).toBe(totals.credits);

    // Once only, and the right payment is then recorded.
    const again = await post(t, `/v1/cash-tenders/${id}/void`, finance.header, { reason: 'Again' });
    expect(again.status).toBe(409);
    const right = await tender(obligationId, 15_000);
    expect(right.status).toBe(201);
    expect((await readObligation(obligationId)).status).toBe('settled');
    // The family sees the payment that counts, and the other one as taken back.
    const mine = await t.http.get('/v1/me/receipts').set(person.header);
    expect(mine.status, JSON.stringify(mine.body)).toBe(200);
    expect(
      mine.body.items.map((r: { amountMinor: number; reversedMinor: number }) => [
        r.amountMinor,
        r.reversedMinor,
      ]),
    ).toEqual([
      [15_000, 0],
      [15_500, 15_500],
    ]);
    const money = await t.http
      .get(`/v1/people/${person.personId}/money-summary`)
      .set(finance.header);
    if (money.status === 200) {
      expect(money.body.paidThisYear).toEqual([{ currency: 'USD', amountMinor: 15_000 }]);
    }
  });

  it('SPK-PAY-012: a returned check reopens the balance; only a check can be returned', async () => {
    const { obligationId } = await balance(9_000);
    const cash = await tender(obligationId, 4_000);
    const check = await tender(obligationId, 5_000, {
      tenderKind: 'check',
      evidence: { reference: 'Check 1042' },
    });
    expect((await readObligation(obligationId)).status).toBe('settled');
    const wrong = await post(t, `/v1/cash-tenders/${cash.body.id}/void`, finance.header, {
      kind: 'returned_check',
      reason: 'Bank notice',
    });
    expect(wrong.status).toBe(400);
    const returned = await post(t, `/v1/cash-tenders/${check.body.id}/void`, finance.header, {
      kind: 'returned_check',
      reason: 'Insufficient funds',
    });
    expect(returned.status, JSON.stringify(returned.body)).toBe(201);
    expect(await readObligation(obligationId)).toMatchObject({
      status: 'open',
      totals: { allocatedMinor: 4_000, remainingMinor: 5_000, receivedMinor: 4_000 },
    });
  });

  it('SPK-PAY-012, SPK-PAY-002: a registration whose check came back keeps its place and says what is owed again, until it is paid', async () => {
    const parent = await adult(t);
    const { basketId } = await basketFor(t, parent, [
      await offering(t, { basePriceMinor: 12_500 }),
    ]);
    const quote = await quoteFor(t, desk, basketId);
    const checkout = await post(t, '/v1/registration-checkouts', desk.header, {
      quoteId: quote.id,
      payment: {
        method: 'cash',
        tenderKind: 'check',
        facilityId: t.facilityId,
        evidence: { reference: '1077' },
      },
    });
    expect(checkout.body.status, JSON.stringify(checkout.body)).toBe('completed');
    await drain(t);
    const orderId = checkout.body.orderId as string;
    const readOrder = async (actor: Actor) =>
      (await t.http.get(`/v1/orders/${orderId}`).set(actor.header)).body;
    expect(await readOrder(parent)).not.toHaveProperty('owedAgainMinor');
    const [paid] = (await t.http.get('/v1/cash-tenders').query({ orderId }).set(desk.header)).body
      .items as Array<{ id: string; obligationId: string }>;
    if (!paid) throw new Error('no payment');
    const returned = await post(t, `/v1/cash-tenders/${paid.id}/void`, finance.header, {
      kind: 'returned_check',
      reason: 'Insufficient funds',
    });
    expect(returned.status, JSON.stringify(returned.body)).toBe(201);
    for (const actor of [parent, finance]) {
      expect(await readOrder(actor)).toMatchObject({
        fulfillmentStatus: 'fulfilled',
        owedAgainMinor: 12_500,
      });
    }
    const mine = await t.http.get('/v1/me/orders').set(parent.header);
    expect(mine.body.items[0]).toMatchObject({ id: orderId, owedAgainMinor: 12_500 });
    expect((await tender(paid.obligationId, 5_000)).status).toBe(201);
    expect(await readOrder(parent)).toMatchObject({ owedAgainMinor: 7_500 });
    expect((await tender(paid.obligationId, 7_500)).status).toBe(201);
    expect(await readOrder(parent)).not.toHaveProperty('owedAgainMinor');
  });

  it('SPK-PAY-008: money is handed back in parts, never more than was paid, and the balance stays paid', async () => {
    const { obligationId } = await balance(10_000);
    const recorded = await tender(obligationId, 10_000, {
      tenderKind: 'external_terminal',
      evidence: { reference: 'Slip 88213' },
    });
    const id = recorded.body.id as string;
    const cash = await balanceOf(t, 'cash_on_hand');
    const refunds = await balanceOf(t, 'refunds');
    const part = await post(t, `/v1/cash-tenders/${id}/refunds`, finance.header, {
      amountMinor: 4_000,
      evidence: { reference: 'Refund slip 7' },
      reason: 'Coach canceled two sessions',
    });
    expect(part.status, JSON.stringify(part.body)).toBe(201);
    expect(part.body).toMatchObject({
      refundableMinor: 6_000,
      canVoid: false,
      reversals: [{ kind: 'refund', amountMinor: 4_000, reference: 'Refund slip 7' }],
    });
    const tooMuch = await post(t, `/v1/cash-tenders/${id}/refunds`, finance.header, {
      amountMinor: 6_001,
      evidence: { reference: 'Refund slip 8' },
      reason: 'Too much',
    });
    expect(tooMuch.status).toBe(409);
    expect(tooMuch.body.details).toMatchObject({
      code: 'REFUND_EXCEEDS_REFUNDABLE',
      availableMinor: 6_000,
    });
    expect(await balanceOf(t, 'cash_on_hand')).toBe(cash - 4_000);
    expect(await balanceOf(t, 'refunds')).toBe(refunds + 4_000);
    expect((await readObligation(obligationId)).status).toBe('settled');
    // A payment partly handed back can no longer be called a mistake.
    const voided = await post(t, `/v1/cash-tenders/${id}/void`, finance.header, { reason: 'No' });
    expect(voided.status).toBe(409);
  });

  it('SPK-PAY-008: refunds of one payment at the same moment never return more than was taken', async () => {
    const { obligationId } = await balance(10_000);
    const recorded = await tender(obligationId, 10_000);
    const id = recorded.body.id as string;
    const results = await Promise.all(
      [1, 2, 3].map((n) =>
        post(t, `/v1/cash-tenders/${id}/refunds`, finance.header, {
          amountMinor: 6_000,
          evidence: { reference: `Drawer 1, ${n}` },
          reason: 'Pressed twice',
        }),
      ),
    );
    expect(results.map((r) => r.status).sort()).toEqual([201, 409, 409]);
    const returned = await t.db
      .selectFrom('cash_tender_reversals')
      .select('amount_minor')
      .where('cash_tender_id', '=', id)
      .execute();
    expect(returned.map((r) => Number(r.amount_minor))).toEqual([6_000]);
  });

  it('SPK-PAY-005: the extra held as a credit is handed back whole and that credit ends', async () => {
    const { person, obligationId } = await balance(5_000);
    const recorded = await tender(obligationId, 7_000, { acceptExcess: true });
    const id = recorded.body.id as string;
    const held = await balanceOf(t, 'overpayment_liability');
    const partly = await post(t, `/v1/cash-tenders/${id}/refunds`, finance.header, {
      amountMinor: 500,
      from: 'held_credit',
      evidence: { reference: 'Drawer 1' },
      reason: 'Change',
    });
    expect(partly.status).toBe(409);
    const back = await post(t, `/v1/cash-tenders/${id}/refunds`, finance.header, {
      amountMinor: 2_000,
      from: 'held_credit',
      evidence: { reference: 'Drawer 1' },
      reason: 'The family wants the change in cash',
    });
    expect(back.status, JSON.stringify(back.body)).toBe(201);
    expect(back.body).toMatchObject({ refundableMinor: 5_000, heldCreditMinor: 0 });
    // Handed back out of what was held for the family, not booked as a refund of the balance.
    expect(await balanceOf(t, 'overpayment_liability')).toBe(held + 2_000);
    expect(await readObligation(obligationId)).toMatchObject({
      status: 'settled',
      totals: { excessMinor: 0 },
    });
    const credits = await t.http
      .get('/v1/credits')
      .query({ ownerPersonId: person.personId })
      .set(finance.header);
    expect(credits.body.items.map((c: { status: string }) => c.status)).toEqual(['revoked']);
  });

  it('§2.1, SPK-IAM-001: the front desk takes payments and reads them; taking one back needs a finance role', async () => {
    const { person, obligationId } = await balance(3_000);
    const recorded = await tender(obligationId, 3_000);
    const id = recorded.body.id as string;
    for (const actor of [desk, person]) {
      for (const [path, body] of [
        ['void', { reason: 'Mistake' }],
        ['refunds', { amountMinor: 1, evidence: { reference: 'x' }, reason: 'Mistake' }],
      ] as const) {
        const res = await post(t, `/v1/cash-tenders/${id}/${path}`, actor.header, body);
        expect(res.status).toBe(403);
      }
    }
    const list = await t.http.get('/v1/cash-tenders').query({ obligationId }).set(desk.header);
    expect(list.status, JSON.stringify(list.body)).toBe(200);
    expect(list.body.items).toHaveLength(1);
    expect(list.body.items[0]).toMatchObject({ id, evidence: { reference: 'Drawer 1' } });
    expect((await t.http.get(`/v1/cash-tenders/${id}`).set(desk.header)).body.id).toBe(id);
    // The reference staff wrote down is not a family's to read (§4.14).
    expect((await t.http.get('/v1/cash-tenders').set(person.header)).status).toBe(403);
    expect((await t.http.get(`/v1/cash-tenders/${id}`).set(person.header)).status).toBe(403);
    const manager = await staff(t, ['general_manager']);
    const voided = await post(t, `/v1/cash-tenders/${id}/void`, manager.header, {
      reason: 'Entered for the wrong family',
    });
    expect(voided.status).toBe(201);
  });

  it('§4.3, §4.14: a desk scoped to another facility neither lists nor reads the payments taken here', async () => {
    const { obligationId } = await balance(5_000);
    const recorded = await tender(obligationId, 5_000);
    const annex = newId();
    await t.db
      .insertInto('facilities')
      .values({
        id: annex,
        organization_id: t.organizationId,
        slug: `annex-${annex.slice(-8)}`,
        name: 'Annex',
        timezone: 'America/Los_Angeles',
      })
      .execute();
    const at = async (facilityId: string) => {
      const member = await createStaffMemberFixture(t, {
        roles: ['front_desk'],
        facilityIds: [facilityId],
      });
      return authHeaderForPerson(t, member.personId);
    };
    const elsewhere = await at(annex);
    expect((await t.http.get(`/v1/cash-tenders/${recorded.body.id}`).set(elsewhere)).status).toBe(
      403,
    );
    for (const query of [{}, { obligationId }]) {
      const list = await t.http.get('/v1/cash-tenders').query(query).set(elsewhere);
      expect(list.status, JSON.stringify(list.body)).toBe(200);
      expect(list.body.items).toEqual([]);
    }
    const here = await t.http
      .get('/v1/cash-tenders')
      .query({ obligationId })
      .set(await at(t.facilityId));
    expect(here.body.items.map((i: { id: string }) => i.id)).toEqual([recorded.body.id]);
  });

  it('SPK-PAY-012, §4.7 invariant 12: a canceled registration paid in cash is settled by handing the money back', async () => {
    const parent = await adult(t);
    const setup = await offering(t, { basePriceMinor: 12_500 });
    const { basketId, body } = await basketFor(t, parent, [setup]);
    const enrollmentId = (body['lines'] as Array<{ enrollmentId: string }>)[0]
      ?.enrollmentId as string;
    const quote = await quoteFor(t, desk, basketId);
    const checkout = await post(t, '/v1/registration-checkouts', desk.header, {
      quoteId: quote.id,
      payment: {
        method: 'cash',
        tenderKind: 'cash',
        facilityId: t.facilityId,
        evidence: { reference: 'Drawer 1' },
      },
    });
    expect(checkout.body.status, JSON.stringify(checkout.body)).toBe('completed');
    await drain(t);
    const manager = await staff(t, ['program_manager']);
    const enrollment = await t.http.get(`/v1/enrollments/${enrollmentId}`).set(manager.header);
    const preview = await t.http
      .get(`/v1/enrollments/${enrollmentId}/cancellation-preview`)
      .set(manager.header);
    const { kind, amountMinor, currency } = preview.body.financialConsequence;
    const canceled = await post(t, `/v1/enrollments/${enrollmentId}/cancel`, manager.header, {
      expectedRevision: enrollment.body.revision,
      acceptedConsequence: { kind, amountMinor, currency },
      reason: 'The family moved away',
    });
    expect(canceled.status, JSON.stringify(canceled.body)).toBe(200);
    await drain(t);
    const pending = () =>
      t.db
        .selectFrom('operational_exceptions')
        .select(['status', 'resolution', 'title'])
        .where('category', '=', 'enrollment.cancellation_consequence_pending')
        .where('affected_id', '=', enrollmentId)
        .execute();
    // SPK-UX-010: where the policy names no amount, the title says what to do, not a code.
    expect(await pending()).toMatchObject([
      { status: 'open', title: 'Registration canceled: decide what goes back to the family' },
    ]);

    const found = await t.http
      .get('/v1/cash-tenders')
      .query({ orderId: checkout.body.orderId })
      .set(finance.header);
    expect(found.body.items).toHaveLength(1);
    const id = found.body.items[0].id as string;
    const foreign = await post(t, `/v1/cash-tenders/${id}/refunds`, finance.header, {
      amountMinor: 12_500,
      evidence: { reference: 'Drawer 1' },
      settlesEnrollmentId: newId(),
      reason: 'Another registration',
    });
    expect(foreign.status).toBe(400);
    const refunded = await post(t, `/v1/cash-tenders/${id}/refunds`, finance.header, {
      amountMinor: 12_500,
      evidence: { reference: 'Drawer 1' },
      settlesEnrollmentId: enrollmentId,
      reason: 'The family moved away',
    });
    expect(refunded.status, JSON.stringify(refunded.body)).toBe(201);
    expect((await pending()).map((e) => e.status)).toEqual(['resolved']);
    const receipts = await t.http.get('/v1/me/receipts').set(parent.header);
    // SPK-PAY-002, SPK-PAY-005: the family's list says what it was for and when it came back.
    expect(receipts.body.items[0]).toMatchObject({
      sourceKind: 'cash_tender',
      amountMinor: 12_500,
      returnedMinor: 12_500,
      returnedAt: expect.any(String),
      orderId: expect.any(String),
    });
    // SPK-COMMS-002: the notice names the activity and the child, never the internal name of its
    // balance.
    await drain(t);
    const { name, given_name: child } = await t.db
      .selectFrom('enrollments')
      .innerJoin('offerings', 'offerings.id', 'enrollments.offering_id')
      .innerJoin('persons', 'persons.id', 'enrollments.participant_person_id')
      .select(['offerings.name', 'persons.given_name'])
      .where('enrollments.id', '=', enrollmentId)
      .executeTakeFirstOrThrow();
    const told = await t.db
      .selectFrom('notifications')
      .innerJoin('notification_recipients as r', 'r.notification_id', 'notifications.id')
      .select('notifications.body')
      .where('r.person_id', '=', parent.personId)
      .where('notifications.title', '=', 'Your refund was made')
      .execute();
    expect(told.map((n) => n.body)).toEqual([
      `The front desk gave back $125.00 of your cash payment for ${name} (${child}).`,
    ]);
  });

  describe('0688: the database refuses what the service must never write', () => {
    async function row(
      tenderId: string,
      extra: Record<string, unknown> = {},
    ): Promise<Promise<unknown>> {
      const journal = await t.db
        .selectFrom('journals')
        .select('id')
        .where('organization_id', '=', t.organizationId)
        .executeTakeFirstOrThrow();
      return t.db
        .insertInto('cash_tender_reversals')
        .values({
          id: newId(),
          organization_id: t.organizationId,
          cash_tender_id: tenderId,
          kind: 'refund',
          amount_minor: 1_000,
          obligation_id: null,
          reopened_minor: 0,
          credit_minor: 0,
          currency: 'USD',
          facility_id: t.facilityId,
          drawer_effect: 'own_day',
          evidence: json({ reference: 'x' }),
          reason: 'direct write',
          reversed_by: json({ kind: 'staff' }),
          reversed_by_person_id: finance.personId,
          reversed_at: t.clock.now(),
          journal_id: journal.id,
          ...extra,
        } as never)
        .execute();
    }
    const paid = async (amountMinor = 5_000, extra: Record<string, unknown> = {}) => {
      const { obligationId } = await balance(amountMinor);
      const recorded = await tender(obligationId, amountMinor, extra);
      return { id: recorded.body.id as string, obligationId };
    };

    it('SPK-PAY-008: reversals never add up to more than the payment', async () => {
      const { id } = await paid();
      await row(id, { amount_minor: 3_000 });
      expect(await rejectsWith(row(id, { amount_minor: 2_001 }))).toBe('23514');
      await row(id, { amount_minor: 2_000 });
      expect(await rejectsWith(row(id, { amount_minor: 1 }))).toBe('23514');
    });

    it('a void takes the whole payment, a returned check is a check, the currency is the payment’s', async () => {
      const { id, obligationId } = await paid();
      const whole = {
        kind: 'void',
        obligation_id: obligationId,
        amount_minor: 4_000,
        reopened_minor: 4_000,
        drawer_effect: 'with_tender',
      };
      expect(await rejectsWith(row(id, whole))).toBe('23514');
      expect(
        await rejectsWith(
          row(id, {
            ...whole,
            kind: 'returned_check',
            amount_minor: 5_000,
            reopened_minor: 5_000,
          }),
        ),
      ).toBe('23514');
      expect(await rejectsWith(row(id, { currency: 'EUR' }))).toBe('23514');
      expect(await rejectsWith(row(id, { drawer_effect: 'none' }))).toBe('23514');
      expect(await rejectsWith(row(id, { evidence: json({}) }))).toBe('23514');
    });

    it('what a void reopens must be owed again on the obligation in the same transaction', async () => {
      const { id, obligationId } = await paid();
      expect(
        await rejectsWith(
          row(id, {
            kind: 'void',
            obligation_id: obligationId,
            amount_minor: 5_000,
            reopened_minor: 5_000,
            drawer_effect: 'with_tender',
          }),
        ),
      ).toBe('23514');
    });

    it('SPK-PAY-010: a reversal is never edited, and an obligation is not reopened without one', async () => {
      const { id, obligationId } = await paid();
      await row(id);
      expect(
        await rejectsWith(
          t.db
            .updateTable('cash_tender_reversals')
            .set({ reason: 'other' })
            .where('cash_tender_id', '=', id)
            .execute(),
        ),
      ).toBe('23001');
      expect(
        await rejectsWith(
          t.db
            .updateTable('obligations')
            .set({ status: 'open', settled_at: null, allocated_minor: 0 })
            .where('id', '=', obligationId)
            .execute(),
        ),
      ).toBe('23514');
    });
  });
});
