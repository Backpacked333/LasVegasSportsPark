import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { TestApp } from '../../../testing';
import {
  addRosterMemberFixture,
  createCompetitionFixture,
  createSeasonFixture,
  createTeamEntryFixture,
} from '../../competition';
import {
  adult,
  deliver,
  financeTestApp,
  post,
  processInbox,
  provider,
  staff,
  worker,
  type Actor,
} from './support';

/**
 * SPK-PAY-004, SPK-PAY-007, SPK-PAY-012: a player's share of a team fee paid by card and at the
 * desk. Several players may pay one fee at once, so the share itself has to be guarded: money for
 * a share that is already on its way by card is not taken a second time, whichever way the desk
 * names it. PGlite and TEST_DATABASE_URL.
 */
describe('a team share between the card page and the desk', () => {
  let t: TestApp;
  let desk: Actor;
  let league: Actor;
  let seasonId: string;

  beforeAll(async () => {
    t = await financeTestApp();
    desk = await staff(t, ['front_desk']);
    league = await staff(t, ['league_manager']);
    const competitionId = await createCompetitionFixture(t);
    seasonId = (await createSeasonFixture(t, { competitionId })).seasonId;
  });
  afterAll(async () => {
    await t?.close();
  });

  /** A team fee of $900 with a share of `amountMinor` asked of one player. */
  async function shared(amountMinor = 3_000) {
    const captain = await adult(t);
    const { teamEntryId } = await createTeamEntryFixture(t, {
      seasonId,
      captainPersonId: captain.personId,
    });
    const player = await adult(t);
    await addRosterMemberFixture(t, { teamEntryId, personId: player.personId });
    const fee = await post(t, '/v1/obligations', league.header, {
      debtor: { kind: 'team_entry', teamEntryId },
      mode: 'team_with_contributions',
      amountMinor: 90_000,
      currency: 'USD',
      dueAt: '2026-12-01T00:00:00Z',
      description: 'Team fee, autumn season',
      source: { kind: 'team_fee', id: seasonId },
    });
    expect(fee.status, JSON.stringify(fee.body)).toBe(201);
    const obligationId = fee.body.id as string;
    const asked = await post(
      t,
      `/v1/obligations/${obligationId}/contribution-requests`,
      captain.header,
      { requestedPersonId: player.personId, amountMinor },
    );
    expect(asked.status, JSON.stringify(asked.body)).toBe(201);
    return { captain, player, obligationId, shareId: asked.body.id as string };
  }
  const openPage = (player: Actor, shareId: string) =>
    post(t, `/v1/contribution-requests/${shareId}/pay`, player.header, { cardPage: true });
  const cash = (obligationId: string, amountMinor: number, named: Record<string, string>) =>
    post(t, '/v1/cash-tenders', desk.header, {
      obligationId,
      amountMinor,
      currency: 'USD',
      tenderKind: 'cash',
      facilityId: t.facilityId,
      evidence: { reference: 'Drawer 1' },
      ...named,
    });
  const receiptsOf = (obligationId: string) =>
    t.db
      .selectFrom('receipts')
      .select(['source_kind', 'amount_minor'])
      .where('obligation_id', '=', obligationId)
      .execute();
  const paymentNow = async (player: Actor, id: string) =>
    (await t.http.get(`/v1/payments/${id}`).set(player.header)).body;

  it('SPK-PAY-007, SPK-PAY-012: cash for a share closes its open page, whether the desk names the share or the player', async () => {
    for (const by of ['share', 'player'] as const) {
      const { player, obligationId, shareId } = await shared();
      const page = await openPage(player, shareId);
      expect(page.status, JSON.stringify(page.body)).toBe(201);
      const paid = await cash(
        obligationId,
        3_000,
        by === 'share' ? { contributionRequestId: shareId } : { payerPersonId: player.personId },
      );
      expect(paid.status, JSON.stringify(paid.body)).toBe(201);
      expect(await paymentNow(player, page.body.payment.id)).toMatchObject({
        status: 'canceled',
        failureReason: 'card_page_closed_on_request',
      });
    }
  });

  it('SPK-PAY-007, SPK-PAY-012: no cash for a share whose card payment is on its way or unknown, so it is paid once', async () => {
    for (const by of ['share', 'player'] as const) {
      const { player, obligationId, shareId } = await shared();
      const page = await openPage(player, shareId);
      const paymentId = page.body.payment.id as string;
      provider(t).settlePayment(paymentId, 'processing');
      await deliver(t, provider(t).paymentWebhook(paymentId));
      await processInbox(t);
      expect(await paymentNow(player, paymentId)).toMatchObject({ status: 'processing' });
      const named: Record<string, string> =
        by === 'share' ? { contributionRequestId: shareId } : { payerPersonId: player.personId };
      const refused = await cash(obligationId, 3_000, named);
      expect(refused.status, JSON.stringify(refused.body)).toBe(409);
      expect(refused.body.code).toBe('PAYMENT_OUTCOME_UNKNOWN');
      provider(t).settlePayment(paymentId, 'succeeded');
      await deliver(t, provider(t).paymentWebhook(paymentId));
      await processInbox(t);
      expect(await receiptsOf(obligationId)).toEqual([
        { source_kind: 'payment_attempt', amount_minor: 3_000 },
      ]);
    }
  });

  it('SPK-PAY-005: another player’s share stays theirs to pay while the desk takes money for the fee', async () => {
    const { captain, player, obligationId, shareId } = await shared();
    const page = await openPage(player, shareId);
    const paid = await cash(obligationId, 10_000, { payerPersonId: captain.personId });
    expect(paid.status, JSON.stringify(paid.body)).toBe(201);
    expect(await paymentNow(player, page.body.payment.id)).toMatchObject({
      status: 'action_required',
    });
  });

  it('SPK-PAY-004, SPK-PAY-007: once the whole fee is paid, the page of a share nobody owes any more is closed', async () => {
    const { captain, player, obligationId, shareId } = await shared();
    const page = await openPage(player, shareId);
    const paid = await cash(obligationId, 90_000, { payerPersonId: captain.personId });
    expect(paid.status, JSON.stringify(paid.body)).toBe(201);
    await worker(t).runOnce();
    expect(await paymentNow(player, page.body.payment.id)).toMatchObject({ status: 'canceled' });
    expect(await receiptsOf(obligationId)).toEqual([
      { source_kind: 'cash_tender', amount_minor: 90_000 },
    ]);
  });

  it('SPK-PAY-007: cash for a share while its player opens a page: when the cash is taken, no page stays open', async () => {
    for (let round = 0; round < 6; round += 1) {
      const amount = 3_000 + round;
      const { player, obligationId, shareId } = await shared(amount);
      const [paid, page] = await Promise.all([
        cash(obligationId, amount, { contributionRequestId: shareId }),
        openPage(player, shareId),
      ]);
      expect([201, 409]).toContain(paid.status);
      expect([201, 409]).toContain(page.status);
      const open = await t.db
        .selectFrom('payment_attempts')
        .select('id')
        .where('contribution_request_id', '=', shareId)
        .where('status', 'not in', ['canceled', 'failed'])
        .execute();
      expect(open.length + (paid.status === 201 ? 1 : 0)).toBeLessThanOrEqual(1);
    }
  });

  it.skipIf(!process.env['TEST_DATABASE_URL'])(
    'SPK-PAY-007: a share is locked after its fee everywhere, so paying it never deadlocks with the desk (PostgreSQL)',
    async () => {
      const { player, obligationId, shareId } = await shared();
      const pid = sql<number>`pg_backend_pid()`;
      let page: ReturnType<typeof openPage> | undefined;
      // The desk's transaction as it runs: the fee first, then the share.
      await t.db.transaction().execute(async (trx) => {
        const fee = await trx
          .selectFrom('obligations')
          .select(pid.as('pid'))
          .where('id', '=', obligationId)
          .forUpdate()
          .executeTakeFirstOrThrow();
        page = openPage(player, shareId);
        void page.then(() => undefined);
        for (let waiting = 0; waiting === 0;) {
          const found = await sql<{ waiting: number }>`
            select count(*)::int as waiting from pg_stat_activity
             where ${fee.pid} = any(pg_blocking_pids(pid))`.execute(trx);
          waiting = found.rows[0]?.waiting ?? 0;
        }
        await trx
          .selectFrom('contribution_requests')
          .select('id')
          .where('id', '=', shareId)
          .forUpdate()
          .executeTakeFirstOrThrow();
      });
      const opened = await page;
      expect(opened?.status, JSON.stringify(opened?.body)).toBe(201);
    },
  );
});
