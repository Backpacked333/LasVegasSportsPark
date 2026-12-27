import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { newId } from '@sportspark/contracts';
import type { TestApp } from '../../../testing';
import {
  addRosterMemberFixture,
  createCompetitionFixture,
  createSeasonFixture,
  createTeamEntryFixture,
} from '../../competition';
import { FakePaymentTokens } from '../providers/fake-payment.provider';
import { createCreditFixture, createObligationFixture } from '../testing/finance-fixtures';
import {
  adult,
  balanceOf,
  child,
  financeTestApp,
  post,
  provider,
  staff,
  type Actor,
} from './support';

describe('obligations and team billing (SPK-PAY-004/005, SPK-AT-022)', () => {
  let t: TestApp;
  let leagueManager: Actor;
  let finance: Actor;
  let seasonId: string;

  beforeAll(async () => {
    t = await financeTestApp();
    leagueManager = await staff(t, ['league_manager']);
    finance = await staff(t, ['finance_operator']);
    const competitionId = await createCompetitionFixture(t);
    seasonId = (await createSeasonFixture(t, { competitionId })).seasonId;
  });
  afterAll(async () => {
    await t.close();
  });

  async function team(players: number) {
    const captain = await adult(t);
    const entry = await createTeamEntryFixture(t, { seasonId, captainPersonId: captain.personId });
    const roster: Actor[] = [];
    for (let i = 0; i < players; i += 1) {
      const player = await adult(t);
      await addRosterMemberFixture(t, {
        teamEntryId: entry.teamEntryId,
        personId: player.personId,
      });
      roster.push(player);
    }
    return { captain, teamEntryId: entry.teamEntryId, roster };
  }

  async function teamObligation(
    teamEntryId: string,
    amountMinor: number,
    mode = 'team_with_contributions',
    extra = {},
  ) {
    const res = await post(t, '/v1/obligations', leagueManager.header, {
      debtor: { kind: 'team_entry', teamEntryId },
      mode,
      amountMinor,
      currency: 'USD',
      dueAt: '2026-12-01T00:00:00Z',
      description: 'Team fee, autumn season',
      source: { kind: 'team_fee', id: seasonId },
      ...extra,
    });
    expect(res.status).toBe(201);
    return res.body as Record<string, unknown> & { id: string };
  }

  it('SPK-PAY-004: one team obligation; contribution requests are allocations against it, never copies of the debt', async () => {
    const { captain, teamEntryId, roster } = await team(3);
    const obligation = await teamObligation(teamEntryId, 90_000);
    expect(obligation).toMatchObject({
      mode: 'team_with_contributions',
      status: 'open',
      totals: {
        amountMinor: 90_000,
        receivedMinor: 0,
        allocatedMinor: 0,
        remainingMinor: 90_000,
        excessMinor: 0,
      },
    });
    for (const player of roster) {
      const requested = await post(
        t,
        `/v1/obligations/${obligation.id}/contribution-requests`,
        captain.header,
        {
          requestedPersonId: player.personId,
          amountMinor: 30_000,
        },
      );
      expect(requested.status).toBe(201);
    }
    const debts = await t.db
      .selectFrom('obligations')
      .select('id')
      .where('debtor_team_entry_id', '=', teamEntryId)
      .execute();
    expect(debts).toHaveLength(1);
    // Someone off the team cannot be asked to contribute.
    const outsider = await adult(t);
    const notMember = await post(
      t,
      `/v1/obligations/${obligation.id}/contribution-requests`,
      captain.header,
      {
        requestedPersonId: outsider.personId,
        amountMinor: 30_000,
      },
    );
    expect(notMember.status).toBe(400);
    // A player pays their contribution; the captain sees totals and statuses, not the payer's account.
    const [first] = roster as [Actor];
    const request = (
      await t.db
        .selectFrom('contribution_requests')
        .select('id')
        .where('requested_person_id', '=', first.personId)
        .executeTakeFirstOrThrow()
    ).id;
    const paid = await post(t, `/v1/contribution-requests/${request}/pay`, first.header, {
      paymentMethodToken: FakePaymentTokens.succeed,
    });
    expect(paid.status).toBe(201);
    expect(paid.body).toMatchObject({
      payment: { status: 'succeeded' },
      receipt: { amountMinor: 30_000, allocatedMinor: 30_000, excessMinor: 0 },
      overpaymentCreditId: null,
    });
    const captainView = await t.http.get(`/v1/obligations/${obligation.id}`).set(captain.header);
    expect(captainView.status).toBe(200);
    expect(captainView.body.totals).toMatchObject({
      amountMinor: 90_000,
      receivedMinor: 30_000,
      allocatedMinor: 30_000,
      remainingMinor: 60_000,
    });
    expect(captainView.body.contributions).toHaveLength(3);
    expect(
      captainView.body.contributions.find(
        (c: { requestedPersonId: string }) => c.requestedPersonId === first.personId,
      ),
    ).toMatchObject({ status: 'paid', amountMinor: 30_000 });
    expect(JSON.stringify(captainView.body)).not.toContain('pm_fake');
    // The captain gains no access to the player's payment (payer privacy).
    const paymentId = paid.body.payment.id as string;
    expect((await t.http.get(`/v1/payments/${paymentId}`).set(captain.header)).status).toBe(404);
    // A player sees their own request and the team totals, not the obligation's contribution list.
    const second = roster[1] as Actor;
    expect((await t.http.get(`/v1/obligations/${obligation.id}`).set(second.header)).status).toBe(
      404,
    );
    const own = await t.db
      .selectFrom('contribution_requests')
      .select('id')
      .where('requested_person_id', '=', second.personId)
      .executeTakeFirstOrThrow();
    const ownView = await t.http.get(`/v1/contribution-requests/${own.id}`).set(second.header);
    expect(ownView.body).toMatchObject({
      status: 'requested',
      obligation: { totals: { remainingMinor: 60_000 } },
    });
    expect(
      (await t.http.get(`/v1/contribution-requests/${request}`).set(second.header)).status,
    ).toBe(404);
  });

  it('SPK-AT-022 / SPK-PAY-005: concurrent contributions beyond the remaining balance keep the excess visible as a credit pending approval', async () => {
    const { captain, teamEntryId, roster } = await team(2);
    const obligation = await teamObligation(teamEntryId, 100_000);
    const requests: string[] = [];
    for (const player of roster) {
      const res = await post(
        t,
        `/v1/obligations/${obligation.id}/contribution-requests`,
        captain.header,
        {
          requestedPersonId: player.personId,
          amountMinor: 60_000,
        },
      );
      requests.push(res.body.id as string);
    }
    const liabilityBefore = await balanceOf(t, 'overpayment_liability');
    const [a, b] = await Promise.all(
      roster.map((player, i) =>
        post(t, `/v1/contribution-requests/${requests[i] as string}/pay`, player.header, {
          paymentMethodToken: FakePaymentTokens.succeed,
        }),
      ),
    );
    expect([a?.status, b?.status]).toEqual([201, 201]);
    const outcomes = [a?.body, b?.body];
    const excesses = outcomes.map((o) => o.receipt.excessMinor as number).sort((x, y) => x - y);
    expect(excesses).toEqual([0, 20_000]);
    const overpaid = outcomes.find((o) => o.receipt.excessMinor === 20_000);
    expect(overpaid.overpaymentCreditId).toEqual(expect.any(String));
    const view = await t.http.get(`/v1/obligations/${obligation.id}`).set(captain.header);
    expect(view.body).toMatchObject({
      status: 'settled',
      totals: {
        amountMinor: 100_000,
        receivedMinor: 120_000,
        allocatedMinor: 100_000,
        remainingMinor: 0,
        excessMinor: 20_000,
      },
    });
    // Reconciled: receipts = allocations + visible excess; the excess sits in a liability.
    expect(await balanceOf(t, 'overpayment_liability')).toBe(liabilityBefore - 20_000);
    const credit = await t.http
      .get(`/v1/credits/${overpaid.overpaymentCreditId as string}`)
      .set(finance.header);
    expect(credit.body).toMatchObject({
      status: 'pending_approval',
      sourceKind: 'overpayment',
      originalMinor: 20_000,
      remainingMinor: 20_000,
    });
    const review = await t.db
      .selectFrom('operational_exceptions')
      .select(['owner_queue', 'status'])
      .where('category', '=', 'finance.overpayment_review')
      .where('affected_id', '=', overpaid.overpaymentCreditId as string)
      .executeTakeFirstOrThrow();
    expect(review).toEqual({ owner_queue: 'finance_operator', status: 'open' });
    // POL-015 approval: the credit becomes usable and the liability moves to credits payable.
    const stale = await post(
      t,
      `/v1/credits/${overpaid.overpaymentCreditId as string}/approve`,
      finance.header,
      {
        expectedRevision: 99,
      },
    );
    expect(stale.status).toBe(409);
    expect(stale.body.code).toBe('STALE_REVISION');
    const approved = await post(
      t,
      `/v1/credits/${overpaid.overpaymentCreditId as string}/approve`,
      finance.header,
      {
        expectedRevision: credit.body.revision,
      },
    );
    expect(approved.body.status).toBe('active');
    expect(await balanceOf(t, 'overpayment_liability')).toBe(liabilityBefore);
  });

  it('SPK-PAY-004: one responsible team payer pays; the captain cannot pay that model', async () => {
    const { captain, teamEntryId } = await team(1);
    const treasurer = await adult(t);
    const obligation = await teamObligation(teamEntryId, 40_000, 'single_team_payer', {
      responsiblePayerPersonId: treasurer.personId,
      source: { kind: 'team_fee' },
    });
    const byCaptain = await post(t, `/v1/obligations/${obligation.id}/payments`, captain.header, {
      paymentMethodToken: FakePaymentTokens.succeed,
    });
    expect(byCaptain.status).toBe(404);
    const contribution = await post(
      t,
      `/v1/obligations/${obligation.id}/contribution-requests`,
      captain.header,
      {
        requestedPersonId: captain.personId,
        amountMinor: 1_000,
      },
    );
    expect(contribution.status).toBe(400);
    const tooMuch = await post(t, `/v1/obligations/${obligation.id}/payments`, treasurer.header, {
      paymentMethodToken: FakePaymentTokens.succeed,
      amountMinor: 40_001,
    });
    expect(tooMuch.status).toBe(400);
    const paid = await post(t, `/v1/obligations/${obligation.id}/payments`, treasurer.header, {
      paymentMethodToken: FakePaymentTokens.succeed,
    });
    expect(paid.status).toBe(201);
    expect(paid.body.obligation).toMatchObject({
      status: 'settled',
      totals: { remainingMinor: 0 },
    });
  });

  it('SPK-PAY-004 individual billing: a guardian with pay pays the child; others learn nothing', async () => {
    const guardian = await adult(t);
    const kid = await child(t, [guardian]);
    const obligationId = await createObligationFixture(t, {
      debtorPersonId: kid,
      amountMinor: 12_000,
    });
    const viewOnly = await adult(t);
    await child(t, [viewOnly]);
    const stranger = await adult(t);
    expect((await t.http.get(`/v1/obligations/${obligationId}`).set(stranger.header)).status).toBe(
      404,
    );
    const byStranger = await post(t, `/v1/obligations/${obligationId}/payments`, stranger.header, {
      paymentMethodToken: FakePaymentTokens.succeed,
    });
    expect(byStranger.status).toBe(404);
    const paid = await post(t, `/v1/obligations/${obligationId}/payments`, guardian.header, {
      paymentMethodToken: FakePaymentTokens.succeed,
      amountMinor: 5_000,
    });
    expect(paid.body.obligation).toMatchObject({
      status: 'open',
      totals: { allocatedMinor: 5_000, remainingMinor: 7_000 },
    });
    const list = await t.http.get(`/v1/obligations?debtorPersonId=${kid}`).set(guardian.header);
    expect(list.body.items).toHaveLength(1);
  });

  it('SPK-PAY-012: desk staff record a cash tender with evidence against an existing obligation; customers cannot', async () => {
    const debtor = await adult(t);
    const obligationId = await createObligationFixture(t, {
      debtorPersonId: debtor.personId,
      amountMinor: 8_000,
    });
    const desk = await staff(t, ['front_desk']);
    const tender = {
      obligationId,
      facilityId: t.facilityId,
      tenderKind: 'cash',
      amountMinor: 8_000,
      currency: 'USD',
      evidence: { reference: 'DRAWER-1-0042' },
    };
    expect((await post(t, '/v1/cash-tenders', debtor.header, tender)).status).toBe(403);
    expect(
      (await post(t, '/v1/cash-tenders', desk.header, { ...tender, evidence: {} })).status,
    ).toBe(400);
    const recorded = await post(t, '/v1/cash-tenders', desk.header, tender);
    expect(recorded.status).toBe(201);
    expect(recorded.body).toMatchObject({
      status: 'recorded',
      recordedByPersonId: desk.personId,
      receipt: { sourceKind: 'cash_tender', allocatedMinor: 8_000 },
    });
    // The drawer is reconciled against the recorded tenders (SPK-PAY-011).
    const drawer = await post(t, '/v1/settlement-reconciliations', finance.header, {
      kind: 'cash_drawer',
      facilityId: t.facilityId,
      periodStart: new Date(t.clock.now().getTime() - 3_600_000).toISOString(),
      periodEnd: new Date(t.clock.now().getTime() + 1).toISOString(),
      currency: 'USD',
      counted: { cash: 7_500, check: 0, external_terminal: 0 },
      acceptDifference: true,
      reason: 'Short by five dollars after three counts',
    });
    expect(drawer.status).toBe(201);
    expect(drawer.body).toMatchObject({
      status: 'discrepancy',
      expectedMinor: 8_000,
      differenceMinor: -500,
    });
    const tenderRow = await t.db
      .selectFrom('cash_tenders')
      .select(['status', 'reconciliation_id'])
      .where('id', '=', recorded.body.id as string)
      .executeTakeFirstOrThrow();
    expect(tenderRow).toEqual({ status: 'reconciled', reconciliation_id: drawer.body.id });
    const discrepancy = await t.db
      .selectFrom('operational_exceptions')
      .select('owner_queue')
      .where('category', '=', 'finance.settlement_discrepancy')
      .where('affected_id', '=', drawer.body.id as string)
      .executeTakeFirstOrThrow();
    expect(discrepancy.owner_queue).toBe('finance_operator');
  });

  it('staff role matrix: league managers bill teams; desk staff and schedulers cannot create obligations', async () => {
    const { teamEntryId } = await team(0);
    const body = {
      debtor: { kind: 'team_entry', teamEntryId },
      mode: 'team_with_contributions',
      amountMinor: 1_000,
      currency: 'USD',
      dueAt: '2026-12-01T00:00:00Z',
      description: 'Fee',
    };
    expect(
      (await post(t, '/v1/obligations', (await staff(t, ['front_desk'])).header, body)).status,
    ).toBe(403);
    expect(
      (await post(t, '/v1/obligations', (await staff(t, ['scheduler'])).header, body)).status,
    ).toBe(403);
    expect((await post(t, '/v1/obligations', finance.header, body)).status).toBe(201);
  });

  it('SPK-PAY-004 / SPK-PAY-005: a contribution request cannot be paid once its team obligation is settled; no charge is made', async () => {
    const { captain, teamEntryId, roster } = await team(1);
    const [player] = roster as [Actor];
    const obligation = await teamObligation(teamEntryId, 50_000);
    const requested = await post(
      t,
      `/v1/obligations/${obligation.id}/contribution-requests`,
      captain.header,
      { requestedPersonId: player.personId, amountMinor: 25_000 },
    );
    expect(requested.status).toBe(201);
    // The captain pays the whole team balance (allowed in the contributions model).
    const settled = await post(t, `/v1/obligations/${obligation.id}/payments`, captain.header, {
      paymentMethodToken: FakePaymentTokens.succeed,
    });
    expect(settled.status).toBe(201);
    expect(settled.body.obligation.status).toBe('settled');
    const charges = provider(t).chargeCount('succeeded');
    const liability = await balanceOf(t, 'overpayment_liability');
    const paid = await post(
      t,
      `/v1/contribution-requests/${requested.body.id as string}/pay`,
      player.header,
      { paymentMethodToken: FakePaymentTokens.succeed },
    );
    expect(paid.status).toBe(409);
    expect(paid.body.code).toBe('INVALID_TRANSITION');
    expect(provider(t).chargeCount('succeeded')).toBe(charges);
    expect(await balanceOf(t, 'overpayment_liability')).toBe(liability);
    const receipts = await t.db
      .selectFrom('receipts')
      .select('id')
      .where('obligation_id', '=', obligation.id)
      .execute();
    expect(receipts).toHaveLength(1);
    const view = await t.http
      .get(`/v1/contribution-requests/${requested.body.id as string}`)
      .set(player.header);
    // SPK-PAY-004: nobody is still asked for a share of a fee that is paid.
    expect(view.body).toMatchObject({
      status: 'canceled',
      obligation: { status: 'settled', totals: { remainingMinor: 0 } },
    });
  });

  it('SPK-PAY-004: a second team fee for the same team and season is refused', async () => {
    const { teamEntryId } = await team(0);
    await teamObligation(teamEntryId, 60_000);
    const second = await post(t, '/v1/obligations', leagueManager.header, {
      debtor: { kind: 'team_entry', teamEntryId },
      mode: 'team_with_contributions',
      amountMinor: 60_000,
      currency: 'USD',
      dueAt: '2026-12-01T00:00:00Z',
      description: 'Team fee, autumn season',
      source: { kind: 'team_fee', id: seasonId },
    });
    expect(second.status).toBe(409);
    const debts = await t.db
      .selectFrom('obligations')
      .select('id')
      .where('debtor_team_entry_id', '=', teamEntryId)
      .execute();
    expect(debts).toHaveLength(1);
  });

  it('SPK-REG-010: the difference of a transfer is charged once, whoever tries again, and paid at the desk', async () => {
    const payer = await adult(t);
    const toEnrollmentId = newId();
    const body = {
      debtor: { kind: 'person', personId: payer.personId },
      mode: 'individual',
      amountMinor: 3_000,
      currency: 'USD',
      dueAt: '2026-12-01T00:00:00Z',
      description: 'Difference for the new class',
      source: { kind: 'manual', id: toEnrollmentId },
    };
    const first = await post(t, '/v1/obligations', finance.header, body);
    expect(first.status).toBe(201);
    const again = await post(t, '/v1/obligations', finance.header, body);
    expect(again.status).toBe(409);
    expect(again.body.details).toMatchObject({ code: 'DUPLICATE_OBLIGATION' });
    const paid = await post(t, '/v1/cash-tenders', (await staff(t, ['front_desk'])).header, {
      obligationId: first.body.id,
      facilityId: t.facilityId,
      tenderKind: 'check',
      amountMinor: 3_000,
      currency: 'USD',
      payerPersonId: payer.personId,
      evidence: { reference: '1042' },
    });
    expect(paid.status).toBe(201);
    const list = await t.http
      .get(`/v1/obligations?payablePersonId=${payer.personId}`)
      .set(finance.header);
    expect(list.body.items).toMatchObject([{ status: 'settled', totals: { remainingMinor: 0 } }]);
  });

  describe('SPK-PAY-004, SPK-PAY-012: a team fee paid at the desk', () => {
    async function sharedFee(players: number, share: number) {
      const members = await team(players);
      const fee = await teamObligation(members.teamEntryId, 90_000);
      const requests: string[] = [];
      for (const player of members.roster) {
        const requested = await post(
          t,
          `/v1/obligations/${fee.id}/contribution-requests`,
          members.captain.header,
          { requestedPersonId: player.personId, amountMinor: share },
        );
        expect(requested.status).toBe(201);
        requests.push(requested.body.id as string);
      }
      return { ...members, fee, requests };
    }
    async function atTheDesk(desk: Actor, body: Record<string, unknown>) {
      return post(t, '/v1/cash-tenders', desk.header, {
        facilityId: t.facilityId,
        tenderKind: 'cash',
        currency: 'USD',
        evidence: { reference: 'Drawer 1' },
        ...body,
      });
    }
    const shares = async (feeId: string) => {
      const rows = await t.db
        .selectFrom('contribution_requests')
        .select(['id', 'status'])
        .where('obligation_id', '=', feeId)
        .execute();
      return new Map(rows.map((r) => [r.id, r.status]));
    };

    it('a share paid at the desk is no longer asked for; a part of it still is', async () => {
      const desk = await staff(t, ['front_desk']);
      const { fee, roster, requests } = await sharedFee(2, 30_000);
      const [first, second] = roster as [Actor, Actor];
      const [firstShare, secondShare] = requests as [string, string];
      const named = await atTheDesk(desk, {
        obligationId: fee.id,
        amountMinor: 30_000,
        contributionRequestId: firstShare,
      });
      expect(named.status, JSON.stringify(named.body)).toBe(201);
      // The player is the payer, not the team's captain.
      expect(named.body.payerPersonId).toBe(first.personId);
      expect(await shares(fee.id)).toEqual(
        new Map([
          [firstShare, 'paid'],
          [secondShare, 'requested'],
        ]),
      );
      const twice = await atTheDesk(desk, {
        obligationId: fee.id,
        amountMinor: 30_000,
        contributionRequestId: firstShare,
      });
      expect(twice.status).toBe(409);
      expect(twice.body.details.code).toBe('CONTRIBUTION_NOT_OPEN');

      // The second player pays in two parts and is recognized by who paid.
      for (const amountMinor of [10_000, 20_000]) {
        expect((await shares(fee.id)).get(secondShare)).toBe('requested');
        const part = await atTheDesk(desk, {
          obligationId: fee.id,
          amountMinor,
          payerPersonId: second.personId,
        });
        expect(part.status).toBe(201);
      }
      expect((await shares(fee.id)).get(secondShare)).toBe('paid');
      const mine = await t.http.get('/v1/me/contribution-requests').set(second.header);
      expect(mine.body.items[0]).toMatchObject({ id: secondShare, status: 'paid' });

      // SPK-PAY-010: taken back, the share is asked for again.
      const back = await post(t, `/v1/cash-tenders/${named.body.id}/void`, finance.header, {
        reason: 'Recorded for the wrong team',
      });
      expect(back.status, JSON.stringify(back.body)).toBe(201);
      expect((await shares(fee.id)).get(firstShare)).toBe('requested');
    });

    it('SPK-PAY-004: money given for a team mate’s share is not counted for the payer’s own share', async () => {
      const desk = await staff(t, ['front_desk']);
      const { fee, roster, requests } = await sharedFee(2, 30_000);
      const [payer] = roster as [Actor, Actor];
      const [own, mates] = requests as [string, string];
      const give = async (body: Record<string, unknown>) => {
        const given = await atTheDesk(desk, {
          obligationId: fee.id,
          payerPersonId: payer.personId,
          ...body,
        });
        expect(given.status, JSON.stringify(given.body)).toBe(201);
      };
      // In two parts, both for the other player.
      await give({ amountMinor: 25_000, contributionRequestId: mates });
      await give({ amountMinor: 5_000, contributionRequestId: mates });
      expect((await shares(fee.id)).get(mates)).toBe('paid');
      await give({ amountMinor: 1_000 });
      expect((await shares(fee.id)).get(own)).toBe('requested');
      await give({ amountMinor: 29_000 });
      expect((await shares(fee.id)).get(own)).toBe('paid');
      // 0692: which share a payment named is a fact like its amount.
      await expect(
        t.db
          .updateTable('cash_tenders')
          .set({ contribution_request_id: own })
          .where('contribution_request_id', '=', mates)
          .execute(),
      ).rejects.toThrow(/immutable/);
    });

    it('SPK-PAY-010: a share paid in parts is asked for again when one part is taken back, and stays paid while the rest reaches it', async () => {
      const desk = await staff(t, ['front_desk']);
      const { fee, roster, requests } = await sharedFee(1, 30_000);
      const [player] = roster as [Actor];
      const [share] = requests as [string];
      const give = async (amountMinor: number) => {
        const given = await atTheDesk(desk, {
          obligationId: fee.id,
          payerPersonId: player.personId,
          amountMinor,
        });
        expect(given.status, JSON.stringify(given.body)).toBe(201);
        return given.body.id as string;
      };
      const takeBack = async (id: string) => {
        const back = await post(t, `/v1/cash-tenders/${id}/void`, finance.header, {
          reason: 'Entered twice',
        });
        expect(back.status, JSON.stringify(back.body)).toBe(201);
      };
      const first = await give(10_000);
      await give(20_000);
      expect((await shares(fee.id)).get(share)).toBe('paid');
      await takeBack(first);
      expect((await shares(fee.id)).get(share)).toBe('requested');
      const third = await give(10_000);
      expect((await shares(fee.id)).get(share)).toBe('paid');
      await give(10_000);
      await takeBack(third);
      expect((await shares(fee.id)).get(share)).toBe('paid');
      // The receipt that pays it is one that was not taken back.
      const paying = await t.db
        .selectFrom('contribution_requests')
        .innerJoin('receipts', 'receipts.id', 'contribution_requests.receipt_id')
        .select('receipts.cash_tender_id')
        .where('contribution_requests.id', '=', share)
        .executeTakeFirstOrThrow();
      expect(paying.cash_tender_id).not.toBe(third);
    });

    it('SPK-PAY-010: when the payment that settled the fee is taken back, the players are asked for their shares again', async () => {
      const desk = await staff(t, ['front_desk']);
      const { captain, fee, roster, requests } = await sharedFee(2, 45_000);
      const settle = () =>
        atTheDesk(desk, {
          obligationId: fee.id,
          amountMinor: 90_000,
          payerPersonId: captain.personId,
        });
      const paid = await settle();
      expect(paid.status, JSON.stringify(paid.body)).toBe(201);
      expect([...(await shares(fee.id)).values()]).toEqual(requests.map(() => 'canceled'));
      const back = await post(t, `/v1/cash-tenders/${paid.body.id}/void`, finance.header, {
        reason: 'Recorded for the wrong team',
      });
      expect(back.status, JSON.stringify(back.body)).toBe(201);
      expect([...(await shares(fee.id)).values()]).toEqual(requests.map(() => 'requested'));
      const mine = await t.http
        .get('/v1/me/contribution-requests')
        .set((roster[0] as Actor).header);
      expect(mine.body.items[0]).toMatchObject({ status: 'requested' });
      // Settled again, they end again.
      expect((await settle()).status).toBe(201);
      expect([...(await shares(fee.id)).values()]).toEqual(requests.map(() => 'canceled'));
    });

    it('when the fee is paid in full nobody is asked for a share any more', async () => {
      const desk = await staff(t, ['front_desk']);
      const { captain, fee, requests } = await sharedFee(2, 45_000);
      const paid = await atTheDesk(desk, {
        obligationId: fee.id,
        amountMinor: 90_000,
        payerPersonId: captain.personId,
      });
      expect(paid.status, JSON.stringify(paid.body)).toBe(201);
      expect([...(await shares(fee.id)).values()]).toEqual(requests.map(() => 'canceled'));
      const closed = await t.db
        .selectFrom('audit_records')
        .select('target_id')
        .where('action', '=', 'finance.contribution_request_closed')
        .where('target_id', 'in', requests)
        .execute();
      expect(closed).toHaveLength(2);
    });

    it('SPK-PAY-009: a credit that pays the rest of the fee ends the requests too; one that pays a part does not', async () => {
      const { captain, fee, requests } = await sharedFee(2, 45_000);
      // One credit is applied to one fee once, so each part is a credit of its own.
      const use = async (amountMinor: number) => {
        const creditId = await createCreditFixture(t, {
          ownerPersonId: captain.personId,
          amountMinor,
        });
        const applied = await post(t, `/v1/credits/${creditId}/redeem`, captain.header, {
          obligationId: fee.id,
          amountMinor,
        });
        expect(applied.status, JSON.stringify(applied.body)).toBe(201);
      };
      await use(30_000);
      expect([...(await shares(fee.id)).values()]).toEqual(requests.map(() => 'requested'));
      await use(60_000);
      expect([...(await shares(fee.id)).values()]).toEqual(requests.map(() => 'canceled'));
    });

    it('the desk finds the fee by the captain, the responsible payer or a player with a share; a stranger has none', async () => {
      const desk = await staff(t, ['front_desk']);
      const { captain, fee, roster } = await sharedFee(1, 30_000);
      const payer = await adult(t);
      const other = await team(0);
      const paidByOne = await teamObligation(other.teamEntryId, 40_000, 'single_team_payer', {
        responsiblePayerPersonId: payer.personId,
      });
      const payable = async (personId: string, actor = desk) =>
        t.http
          .get('/v1/obligations')
          .query({ payablePersonId: personId, status: 'open' })
          .set(actor.header);
      const ids = async (personId: string) => {
        const res = await payable(personId);
        expect(res.status, JSON.stringify(res.body)).toBe(200);
        return res.body.items.map((o: { id: string }) => o.id);
      };
      expect(await ids(captain.personId)).toEqual([fee.id]);
      expect(await ids((roster[0] as Actor).personId)).toEqual([fee.id]);
      expect(await ids(payer.personId)).toEqual([paidByOne.id]);
      expect(await ids((await adult(t)).personId)).toEqual([]);
      // Staff only: a family cannot look up whose fees a person could pay.
      const denied = await payable(captain.personId, captain);
      expect(denied.status).toBeGreaterThanOrEqual(400);
      expect(denied.status).toBeLessThan(404);
    });
  });

  it("§4.10 / §4.14: a stranger cannot redeem a credit into another team's obligation nor learn its balance; the captain can", async () => {
    const { captain, teamEntryId } = await team(0);
    const obligation = await teamObligation(teamEntryId, 70_000);
    const stranger = await adult(t);
    const strangerCredit = await createCreditFixture(t, {
      ownerPersonId: stranger.personId,
      amountMinor: 100_000,
    });
    expect((await t.http.get(`/v1/obligations/${obligation.id}`).set(stranger.header)).status).toBe(
      404,
    );
    for (const amountMinor of [99_999, 1_000]) {
      const probe = await post(t, `/v1/credits/${strangerCredit}/redeem`, stranger.header, {
        obligationId: obligation.id,
        amountMinor,
      });
      expect(probe.status).toBe(404);
      expect(probe.body.code).toBe('NOT_FOUND');
      expect(probe.body.details).toBeUndefined();
    }
    const untouched = await t.db
      .selectFrom('obligations')
      .select('allocated_minor')
      .where('id', '=', obligation.id)
      .executeTakeFirstOrThrow();
    expect(untouched.allocated_minor).toBe(0);
    // The captain may apply a credit they own to the team balance (SPK-PAY-004).
    const captainCredit = await createCreditFixture(t, {
      ownerPersonId: captain.personId,
      amountMinor: 10_000,
    });
    const applied = await post(t, `/v1/credits/${captainCredit}/redeem`, captain.header, {
      obligationId: obligation.id,
      amountMinor: 10_000,
    });
    expect(applied.status).toBe(201);
    const after = await t.http.get(`/v1/obligations/${obligation.id}`).set(captain.header);
    expect(after.body.totals).toMatchObject({ allocatedMinor: 10_000, remainingMinor: 60_000 });
  });

  it("R4-AUTHZ-TARGETS-01 / SPK-IAM-001 / §4.10: a credit owner who holds a staff role without finance.redeem_credit cannot pay into another household's debt nor learn its balance", async () => {
    const stranger = await adult(t);
    const obligationId = await createObligationFixture(t, {
      debtorPersonId: stranger.personId,
      amountMinor: 9_000,
    });
    for (const roles of [['coach'], ['official'], ['scheduler']] as const) {
      const holder = await staff(t, [...roles]);
      const credit = await createCreditFixture(t, {
        ownerPersonId: holder.personId,
        amountMinor: 5_000,
      });
      for (const amountMinor of [99_000, 1_000]) {
        const probe = await post(t, `/v1/credits/${credit}/redeem`, holder.header, {
          obligationId,
          amountMinor,
        });
        expect(probe.status).toBe(404);
        expect(probe.body.code).toBe('NOT_FOUND');
        expect(probe.body.details).toBeUndefined();
      }
    }
    const untouched = await t.db
      .selectFrom('obligations')
      .select('allocated_minor')
      .where('id', '=', obligationId)
      .executeTakeFirstOrThrow();
    expect(untouched.allocated_minor).toBe(0);
    // Desk staff apply a credit to any obligation through their role.
    const desk = await staff(t, ['front_desk']);
    const deskCredit = await createCreditFixture(t, {
      ownerPersonId: stranger.personId,
      amountMinor: 1_000,
    });
    const applied = await post(t, `/v1/credits/${deskCredit}/redeem`, desk.header, {
      obligationId,
      amountMinor: 1_000,
    });
    expect(applied.status).toBe(201);
  });

  it('R4-AUTHZ-TARGETS-05 / SPK-PAY-004 / SPK-IAM-001: a responsible team payer who also holds a staff role reads the debt they pay', async () => {
    for (const roles of [['coach'], ['official']] as const) {
      const { teamEntryId } = await team(0);
      const treasurer = await staff(t, [...roles]);
      const obligation = await teamObligation(teamEntryId, 40_000, 'single_team_payer', {
        responsiblePayerPersonId: treasurer.personId,
        source: { kind: 'team_fee' },
      });
      const read = await t.http.get(`/v1/obligations/${obligation.id}`).set(treasurer.header);
      expect(read.status).toBe(200);
      expect(read.body).toMatchObject({
        id: obligation.id,
        responsiblePayerPersonId: treasurer.personId,
        totals: { remainingMinor: 40_000 },
      });
      const paid = await post(t, `/v1/obligations/${obligation.id}/payments`, treasurer.header, {
        paymentMethodToken: FakePaymentTokens.processing,
        amountMinor: 1_000,
      });
      expect(paid.status).toBe(201);
      const again = await t.http.get(`/v1/obligations/${obligation.id}`).set(treasurer.header);
      expect(again.status).toBe(200);
      expect(again.body.liveAttempt).toMatchObject({ amountMinor: 1_000 });
    }
  });

  it("R4-AUTHZ-TARGETS-01 / SPK-PAY-004: a captain who also holds a staff role without finance reads never sees a player's live contribution payment", async () => {
    for (const roles of [[], ['coach']] as const) {
      const captain = roles.length === 0 ? await adult(t) : await staff(t, [...roles]);
      const entry = await createTeamEntryFixture(t, {
        seasonId,
        captainPersonId: captain.personId,
      });
      const player = await adult(t);
      await addRosterMemberFixture(t, {
        teamEntryId: entry.teamEntryId,
        personId: player.personId,
      });
      const obligation = await teamObligation(entry.teamEntryId, 40_000);
      const request = await post(
        t,
        `/v1/obligations/${obligation.id}/contribution-requests`,
        captain.header,
        { requestedPersonId: player.personId, amountMinor: 10_000 },
      );
      expect(request.status).toBe(201);
      const paying = await post(
        t,
        `/v1/contribution-requests/${request.body.id as string}/pay`,
        player.header,
        { paymentMethodToken: FakePaymentTokens.processing },
      );
      expect(paying.status).toBe(201);
      const byCaptain = await t.http.get(`/v1/obligations/${obligation.id}`).set(captain.header);
      expect(byCaptain.status).toBe(200);
      expect(byCaptain.body.contributions).toHaveLength(1);
      expect(byCaptain.body.liveAttempt).toBeNull();
      const byFinance = await t.http.get(`/v1/obligations/${obligation.id}`).set(finance.header);
      expect(byFinance.body.liveAttempt).toMatchObject({ amountMinor: 10_000 });
    }
  });
  it("R2-JOURNEYS-05 / SPK-COMP-004 / SPK-CAP-002: a team obligation is the entry's financial status reference, outstanding until its contributions settle it, then clear", async () => {
    const { captain, teamEntryId, roster } = await team(2);
    const workspace = async () => {
      const res = await t.http.get(`/v1/team-entries/${teamEntryId}`).set(captain.header);
      expect(res.status).toBe(200);
      const readiness = res.body.readiness as {
        financialStatusRef: string | null;
        issues: Array<{ code: string; severity: string; message: string }>;
      };
      return {
        ref: readiness.financialStatusRef,
        financial: readiness.issues.filter(
          (i) => i.code === 'financial_status_unknown' || i.code === 'team_obligation_outstanding',
        ),
      };
    };
    // before finance bills the team: no obligation, so the status cannot be confirmed
    const before = await workspace();
    expect(before.ref).toBeNull();
    expect(before.financial.map((i) => i.code)).toEqual(['financial_status_unknown']);

    const obligation = await teamObligation(teamEntryId, 60_000);
    const billed = await workspace();
    expect(billed.ref).toBe(obligation.id);
    expect(billed.financial).toEqual([
      expect.objectContaining({ code: 'team_obligation_outstanding', severity: 'warning' }),
    ]);
    expect(billed.financial[0]?.message).toContain('$600.00');
    // the reference was written in finance's transaction, with competition's audit record
    const audits = await t.db
      .selectFrom('audit_records')
      .select(['details'])
      .where('target_type', '=', 'team_entry')
      .where('target_id', '=', teamEntryId)
      .where('action', '=', 'competition.record_financial_status')
      .execute();
    expect(audits).toEqual([
      expect.objectContaining({
        details: expect.objectContaining({ financialStatusRef: obligation.id }),
      }),
    ]);

    for (const player of roster) {
      const requested = await post(
        t,
        `/v1/obligations/${obligation.id}/contribution-requests`,
        captain.header,
        { requestedPersonId: player.personId, amountMinor: 30_000 },
      );
      expect(requested.status).toBe(201);
      const paid = await post(
        t,
        `/v1/contribution-requests/${requested.body.id as string}/pay`,
        player.header,
        { paymentMethodToken: FakePaymentTokens.succeed },
      );
      expect(paid.status).toBe(201);
    }
    const settled = await t.http.get(`/v1/obligations/${obligation.id}`).set(captain.header);
    expect(settled.body.status).toBe('settled');
    const after = await workspace();
    expect(after.ref).toBe(obligation.id);
    expect(after.financial).toEqual([]);
  });
});
