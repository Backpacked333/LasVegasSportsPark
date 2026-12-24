import { newId } from '@sportspark/contracts';
import { json } from '@sportspark/db';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { TestApp } from '../../../testing';
import { createObligationFixture } from '../testing/finance-fixtures';
import { adult, financeTestApp, post, rejectsWith, staff, type Actor } from './support';

type Kind = 'cash' | 'check' | 'external_terminal';

/**
 * SPK-PAY-011, §4.11 step 10: a desk count compares cash, checks and card-terminal slips each with
 * what was taken; kinds are never netted, a wrong count is counted again, and nothing is counted
 * twice.
 */
describe('SPK-PAY-011: the count at the end of a desk day', () => {
  let t: TestApp;
  let desk: Actor;
  let finance: Actor;
  let dayStart: Date;

  beforeAll(async () => {
    t = await financeTestApp({ env: { PAYMENT_PROVIDER: 'none' } });
    desk = await staff(t, ['front_desk']);
    finance = await staff(t, ['finance_operator']);
  });
  afterAll(async () => {
    await t.close();
  });
  beforeEach(() => {
    // A new day for every test, so each starts with an empty drawer.
    t.clock.advance(24 * 3_600_000);
    dayStart = new Date(t.clock.now().getTime() - 60_000);
  });

  async function take(tenderKind: Kind, amountMinor: number): Promise<string> {
    const person = await adult(t);
    const obligationId = await createObligationFixture(t, {
      debtorPersonId: person.personId,
      amountMinor,
    });
    const res = await post(t, '/v1/cash-tenders', desk.header, {
      obligationId,
      facilityId: t.facilityId,
      tenderKind,
      amountMinor,
      currency: 'USD',
      evidence: { reference: `${tenderKind} ref` },
    });
    if (res.status !== 201) throw new Error(JSON.stringify(res.body));
    return res.body.id as string;
  }

  function count(
    counted: Partial<Record<Kind, number>>,
    extra: Record<string, unknown> = {},
    actor: Actor = finance,
  ) {
    return post(t, '/v1/settlement-reconciliations', actor.header, {
      kind: 'cash_drawer',
      facilityId: t.facilityId,
      periodStart: dayStart.toISOString(),
      periodEnd: new Date(t.clock.now().getTime() + 1).toISOString(),
      currency: 'USD',
      counted: { cash: 0, check: 0, external_terminal: 0, ...counted },
      ...extra,
    });
  }

  const kindOf = (body: { kinds: Array<{ tenderKind: Kind }> }, kind: Kind) =>
    body.kinds.find((k) => k.tenderKind === kind);

  const statusOf = async (id: string) =>
    (
      await t.db
        .selectFrom('cash_tenders')
        .select(['status', 'reconciliation_id'])
        .where('id', '=', id)
        .executeTakeFirstOrThrow()
    ).status;

  const openExceptions = (id: string) =>
    t.db
      .selectFrom('operational_exceptions')
      .select('status')
      .where('category', '=', 'finance.settlement_discrepancy')
      .where('affected_id', '=', id)
      .execute();

  it('each kind has its own expected, counted and difference; a match holds the payments', async () => {
    const taken = [
      await take('cash', 5_000),
      await take('cash', 2_500),
      await take('check', 10_000),
      await take('external_terminal', 40_000),
    ];
    const res = await count({ cash: 7_500, check: 10_000, external_terminal: 40_000 });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(res.body).toMatchObject({
      status: 'balanced',
      expectedMinor: 57_500,
      reportedMinor: 57_500,
      differenceMinor: 0,
      supersedesId: null,
      acceptedReason: null,
    });
    expect(kindOf(res.body, 'cash')).toMatchObject({
      tenderCount: 2,
      expectedMinor: 7_500,
      countedMinor: 7_500,
      differenceMinor: 0,
    });
    for (const id of taken) expect(await statusOf(id)).toBe('reconciled');
    // Nothing is counted twice: the same day counted again expects nothing.
    const again = await count({});
    expect(again.body).toMatchObject({ status: 'balanced', expectedMinor: 0 });
  });

  it('days counted before are not counted twice: the answer says when and by whom, not "too much"', async () => {
    await take('cash', 5_000);
    const other = await staff(t, ['finance_operator']);
    const countedAt = t.clock.now().toISOString();
    const first = await count({ cash: 5_000 }, {}, other);
    expect(first.body).toMatchObject({ status: 'balanced', countedBefore: null });
    t.clock.advance(3_600_000);
    const before = { countedAt, countedByPersonId: other.personId };
    const again = await count({ cash: 5_000 });
    expect(again.status, JSON.stringify(again.body)).toBe(409);
    expect(again.body).toMatchObject({
      code: 'RESOURCE_CONFLICT',
      details: { code: 'DESK_ALREADY_COUNTED', ...before },
    });
    // No second count was kept, and no false alarm reached the finance queue.
    const kept = await t.db
      .selectFrom('settlement_reconciliations')
      .select('id')
      .where('period_start', '=', dayStart)
      .execute();
    expect(kept).toEqual([{ id: first.body.id }]);
    // Money that belongs to no payment can still be written down, with a reason.
    const extra = await count(
      { cash: 1_000 },
      { acceptDifference: true, reason: 'Found under the drawer' },
    );
    expect(extra.body).toMatchObject({ differenceMinor: 1_000, countedBefore: before });
    // A payment since then is counted, and only that one is expected.
    await take('cash', 2_000);
    const evening = await count({ cash: 2_000 });
    expect(evening.body).toMatchObject({
      status: 'balanced',
      expectedMinor: 2_000,
      countedBefore: before,
    });
  });

  it('days of which only the last was counted still expect what was taken before it', async () => {
    await take('cash', 3_000);
    t.clock.advance(24 * 3_600_000);
    await take('cash', 5_000);
    const lastDay = new Date(t.clock.now().getTime() - 60_000).toISOString();
    const last = await count({ cash: 5_000 }, { periodStart: lastDay });
    expect(last.body).toMatchObject({ status: 'balanced', expectedMinor: 5_000 });
    // Older than the count that is named: not only "what was taken since then".
    expect((await count({ cash: 3_000 })).body).toMatchObject({
      status: 'balanced',
      expectedMinor: 3_000,
      countedBefore: { countedByPersonId: finance.personId },
    });
  });

  it('two counts of the same days at the same moment: one is kept, the other hears of it', async () => {
    const cash = await take('cash', 5_000);
    const both = await Promise.all([count({ cash: 5_000 }), count({ cash: 5_000 })]);
    const [kept, refused] = both.sort((a, b) => a.status - b.status);
    expect(kept.body).toMatchObject({ status: 'balanced', expectedMinor: 5_000 });
    expect(refused.status, JSON.stringify(refused.body)).toBe(409);
    expect(refused.body.details).toMatchObject({
      code: 'DESK_ALREADY_COUNTED',
      countedByPersonId: finance.personId,
    });
    expect(await statusOf(cash)).toBe('reconciled');
  });

  it('kinds that are off in opposite directions do not balance although the total does', async () => {
    const cash = await take('cash', 5_000);
    await take('external_terminal', 5_000);
    const res = await count({ cash: 4_000, external_terminal: 6_000 });
    expect(res.body).toMatchObject({ status: 'discrepancy', differenceMinor: 0 });
    expect(kindOf(res.body, 'cash')).toMatchObject({ differenceMinor: -1_000 });
    expect(kindOf(res.body, 'external_terminal')).toMatchObject({ differenceMinor: 1_000 });
    expect(await statusOf(cash)).toBe('recorded');
    expect((await openExceptions(res.body.id)).map((e) => e.status)).toEqual(['open']);
  });

  it('a wrong count holds nothing; the recount expects everything again and closes the first one', async () => {
    const cash = await take('cash', 8_000);
    const wrong = await count({ cash: 7_500 });
    expect(wrong.body).toMatchObject({ status: 'discrepancy', expectedMinor: 8_000 });
    expect(await statusOf(cash)).toBe('recorded');
    const recount = await count({ cash: 8_000 });
    expect(recount.body).toMatchObject({
      status: 'balanced',
      expectedMinor: 8_000,
      supersedesId: wrong.body.id,
    });
    expect(await statusOf(cash)).toBe('reconciled');
    expect((await openExceptions(wrong.body.id)).map((e) => e.status)).toEqual(['resolved']);
    const report = await t.http
      .get('/v1/finance/reconciliation-report')
      .query({
        from: dayStart.toISOString(),
        to: new Date(t.clock.now().getTime() + 1).toISOString(),
      })
      .set(finance.header);
    expect(report.status, JSON.stringify(report.body)).toBe(200);
    const first = report.body.settlements.find((s: { id: string }) => s.id === wrong.body.id);
    expect(first.supersededById).toBe(recount.body.id);
    expect(report.body.cash).toMatchObject({ recordedMinor: 8_000, unreconciledMinor: 0 });
  });

  it('a difference that stays is accepted with a reason and then holds the payments', async () => {
    const cash = await take('cash', 8_000);
    expect((await count({ cash: 7_500 }, { acceptDifference: true })).status).toBe(400);
    const accepted = await count(
      { cash: 7_500 },
      { acceptDifference: true, reason: 'Short five dollars, counted three times' },
    );
    expect(accepted.body).toMatchObject({
      status: 'discrepancy',
      differenceMinor: -500,
      acceptedReason: 'Short five dollars, counted three times',
    });
    expect(await statusOf(cash)).toBe('reconciled');
    expect((await openExceptions(accepted.body.id)).map((e) => e.status)).toEqual(['open']);
  });

  it('SPK-PAY-012: money handed back and mistakes are taken out of the day they belong to', async () => {
    const mistake = await take('cash', 9_000);
    const refunded = await take('cash', 6_000);
    const check = await take('check', 3_000);
    for (const [id, path, body] of [
      [mistake, 'void', { reason: 'Typed twice' }],
      [
        refunded,
        'refunds',
        { amountMinor: 2_000, evidence: { reference: 'Drawer 1' }, reason: 'Session canceled' },
      ],
      [
        check,
        'refunds',
        { amountMinor: 1_000, evidence: { reference: 'Check 900' }, reason: 'Session canceled' },
      ],
    ] as const) {
      const res = await post(t, `/v1/cash-tenders/${id}/${path}`, finance.header, body);
      expect(res.status, JSON.stringify(res.body)).toBe(201);
    }
    const before = await t.http
      .get('/v1/finance/reconciliation-report')
      .query({
        from: dayStart.toISOString(),
        to: new Date(t.clock.now().getTime() + 1).toISOString(),
      })
      .set(finance.header);
    expect(before.body.cash).toMatchObject({
      recordedMinor: 18_000,
      takenBackMinor: 12_000,
      unreconciledMinor: 7_000,
    });
    // The check the family wrote is still in the drawer: the complex paid back with its own check.
    const res = await count({ cash: 4_000, check: 3_000 });
    expect(res.body).toMatchObject({ status: 'balanced', expectedMinor: 7_000 });
    expect(kindOf(res.body, 'cash')).toMatchObject({
      expectedMinor: 4_000,
      takenBackMinor: 11_000,
    });

    // The next day, money of a counted payment is handed back: that day's drawer is short by it.
    t.clock.advance(24 * 3_600_000);
    dayStart = new Date(t.clock.now().getTime() - 60_000);
    await take('cash', 10_000);
    const late = await post(t, `/v1/cash-tenders/${refunded}/refunds`, finance.header, {
      amountMinor: 4_000,
      evidence: { reference: 'Drawer 1' },
      reason: 'The rest of the season is canceled',
    });
    expect(late.status, JSON.stringify(late.body)).toBe(201);
    const next = await count({ cash: 6_000 });
    expect(next.body).toMatchObject({ status: 'balanced', expectedMinor: 6_000 });
    expect((await count({})).body).toMatchObject({ status: 'balanced', expectedMinor: 0 });
  });

  it('SPK-PAY-011: a drawer sends what was counted of each kind, never one total', async () => {
    await take('cash', 1_000);
    const res = await post(t, '/v1/settlement-reconciliations', finance.header, {
      kind: 'cash_drawer',
      facilityId: t.facilityId,
      periodStart: dayStart.toISOString(),
      periodEnd: new Date(t.clock.now().getTime() + 1).toISOString(),
      currency: 'USD',
      reportedMinor: 1_000,
    });
    expect(res.status).toBe(400);
  });

  it('SPK-IAM-001: the front desk takes the money, a finance role counts it', async () => {
    expect((await count({}, {}, desk)).status).toBe(403);
  });

  describe('0689: the database refuses what the service must never write', () => {
    async function direct(extra: Record<string, unknown> = {}): Promise<string> {
      const id = newId();
      await t.db
        .insertInto('settlement_reconciliations')
        .values({
          id,
          organization_id: t.organizationId,
          kind: 'cash_drawer',
          provider: null,
          facility_id: t.facilityId,
          period_start: dayStart,
          period_end: new Date(t.clock.now().getTime() + 1),
          currency: 'USD',
          expected_minor: 1_000,
          reported_minor: 900,
          difference_minor: -100,
          breakdown: json({}),
          status: 'discrepancy',
          external_reference: null,
          notes: null,
          supersedes_id: null,
          accepted_reason: null,
          performed_by: json({ kind: 'staff' }),
          performed_by_person_id: finance.personId,
          performed_at: t.clock.now(),
          ...extra,
        } as never)
        .execute();
      return id;
    }

    it('a payment is held only by a count that matched or was accepted', async () => {
      const cash = await take('cash', 1_000);
      const id = await direct();
      expect(
        await rejectsWith(
          t.db
            .updateTable('cash_tenders')
            .set({ status: 'reconciled', reconciliation_id: id })
            .where('id', '=', cash)
            .execute(),
        ),
      ).toBe('23514');
    });

    it('a count is counted again once, and only while it did not match', async () => {
      const first = await direct();
      await direct({ supersedes_id: first });
      expect(await rejectsWith(direct({ supersedes_id: first }))).toBe('23505');
      const matched = await direct({
        reported_minor: 1_000,
        difference_minor: 0,
        status: 'balanced',
      });
      expect(await rejectsWith(direct({ supersedes_id: matched }))).toBe('23514');
      expect(await rejectsWith(direct({ status: 'balanced' }))).toBe('23514');
      expect(await rejectsWith(direct({ accepted_reason: ' ' }))).toBe('23514');
    });

    it('money handed back is counted by one settled count only', async () => {
      const cash = await take('cash', 1_000);
      await post(t, `/v1/cash-tenders/${cash}/refunds`, finance.header, {
        amountMinor: 400,
        evidence: { reference: 'Drawer 1' },
        reason: 'Session canceled',
      });
      const reversal = await t.db
        .selectFrom('cash_tender_reversals')
        .select('id')
        .where('cash_tender_id', '=', cash)
        .executeTakeFirstOrThrow();
      const hold = (reconciliationId: string) =>
        t.db
          .insertInto('drawer_count_reversals')
          .values({
            cash_tender_reversal_id: reversal.id,
            organization_id: t.organizationId,
            reconciliation_id: reconciliationId,
          })
          .execute();
      expect(await rejectsWith(hold(await direct()))).toBe('23514');
      const res = await count({ cash: 600 });
      expect(res.body.status, JSON.stringify(res.body)).toBe('balanced');
      expect(await rejectsWith(hold(res.body.id as string))).toBe('23505');
    });
  });
});
