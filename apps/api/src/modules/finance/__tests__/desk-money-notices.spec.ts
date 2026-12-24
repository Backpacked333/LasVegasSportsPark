import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { TestApp } from '../../../testing';
import {
  addRosterMemberFixture,
  createCompetitionFixture,
  createSeasonFixture,
  createTeamEntryFixture,
} from '../../competition';
import { createPersonFixture, createRelationshipFixture } from '../../identity';
import { createObligationFixture } from '../testing/finance-fixtures';
import {
  MINUTE,
  adult,
  balanceOf,
  basketFor,
  drain,
  financeTestApp,
  ledgerTotals,
  offering,
  post,
  rejectsWith,
  quoteFor,
  staff,
  type Actor,
} from './support';

/**
 * SPK-PAY-004, SPK-PAY-012, SPK-COMMS-002: a team hears about its fee and its shares, and a payer
 * about a desk payment that was taken back. Each is told once, to the people it concerns.
 */
describe('SPK-COMMS-002: what customers hear about money staff handled at the desk', () => {
  let t: TestApp;
  let league: Actor;
  let finance: Actor;
  let desk: Actor;
  let seasonId: string;

  beforeAll(async () => {
    t = await financeTestApp({ env: { PAYMENT_PROVIDER: 'none' } });
    league = await staff(t, ['league_manager']);
    finance = await staff(t, ['finance_operator']);
    desk = await staff(t, ['front_desk']);
    const competitionId = await createCompetitionFixture(t);
    seasonId = (await createSeasonFixture(t, { competitionId })).seasonId;
  });
  afterAll(async () => {
    await t?.close();
  });

  const noticesOf = async (personId: string) => {
    await drain(t);
    return t.db
      .selectFrom('notification_recipients')
      .innerJoin('notifications', 'notifications.id', 'notification_recipients.notification_id')
      .select([
        'notifications.kind as kind',
        'notifications.title as title',
        'notifications.body as body',
        'notifications.protected as protected',
        'notifications.subject_type as subjectType',
        'notifications.subject_id as subjectId',
        'notifications.details_after as detailsAfter',
        'notifications.source_event_id as sourceEventId',
      ])
      .where('notification_recipients.person_id', '=', personId)
      .orderBy('notifications.created_at')
      .orderBy('notifications.id')
      .execute();
  };

  async function team(options: { players?: number; payer?: Actor; mode?: string } = {}) {
    const captain = await adult(t);
    const { teamEntryId } = await createTeamEntryFixture(t, {
      seasonId,
      captainPersonId: captain.personId,
      teamName: 'Sparks',
    });
    const players: Actor[] = [];
    for (let i = 0; i < (options.players ?? 0); i += 1) {
      const player = await adult(t);
      await addRosterMemberFixture(t, { teamEntryId, personId: player.personId });
      players.push(player);
    }
    const res = await post(t, '/v1/obligations', league.header, {
      debtor: { kind: 'team_entry', teamEntryId },
      mode: options.mode ?? 'team_with_contributions',
      ...(options.payer ? { responsiblePayerPersonId: options.payer.personId } : {}),
      amountMinor: 60_000,
      currency: 'USD',
      dueAt: '2026-12-02T05:00:00Z',
      description: 'Fall league fee',
      source: { kind: 'team_fee', id: seasonId },
    });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    return { captain, players, obligationId: res.body.id as string };
  }

  const askShare = async (
    obligationId: string,
    captain: Actor,
    player: Actor,
    amountMinor = 20_000,
  ) => {
    const res = await post(
      t,
      `/v1/obligations/${obligationId}/contribution-requests`,
      captain.header,
      { requestedPersonId: player.personId, amountMinor },
    );
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    return res.body.id as string;
  };

  const pay = async (
    obligationId: string,
    amountMinor: number,
    extra: Record<string, unknown> = {},
  ) => {
    const res = await post(t, '/v1/cash-tenders', desk.header, {
      obligationId,
      facilityId: t.facilityId,
      tenderKind: 'cash',
      amountMinor,
      currency: 'USD',
      evidence: { reference: 'Drawer 1' },
      ...extra,
    });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    return res.body.id as string;
  };

  const takeBack = async (tenderId: string, extra: Record<string, unknown> = {}) => {
    const res = await post(t, `/v1/cash-tenders/${tenderId}/void`, finance.header, {
      reason: 'Recorded for the wrong team',
      ...extra,
    });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
  };

  it('SPK-PAY-004: a team fee is told to the captain and the responsible payer, once: amount, due date, how to pay', async () => {
    const payer = await adult(t);
    const { captain, players, obligationId } = await team({ players: 1, payer });
    for (const person of [captain, payer]) {
      const [notice, ...more] = await noticesOf(person.personId);
      expect(more).toEqual([]);
      expect(notice).toMatchObject({
        kind: 'payment_attention',
        protected: true,
        title: 'Team fee to pay',
        subjectType: 'obligation',
        subjectId: obligationId,
        // What was left when it was written: the app says so once that changed (SPK-UX-003).
        detailsAfter: { leftMinor: 60_000 },
      });
      expect(notice?.body).toContain('owes $600.00 for Fall league fee, due by');
      // The facility's own time (SPK-SCHED-008).
      expect(notice?.body).toContain('Dec 1, 2026, 9:00');
      // No card provider is connected: nobody is sent to a payment the app cannot take.
      expect(notice?.body).toContain('Pay it at the front desk.');
      expect(notice?.body).not.toContain('Pay it in the app');
    }
    // A player on the roster owes nothing yet and is told nothing.
    expect(await noticesOf(players[0]!.personId)).toEqual([]);

    const [first] = await noticesOf(captain.personId);
    await t.db
      .updateTable('outbox_events')
      .set({ status: 'pending', available_at: t.clock.now(), dispatched_at: null })
      .where('id', '=', first?.sourceEventId as string)
      .execute();
    expect(await noticesOf(captain.personId)).toHaveLength(1);
  });

  it('SPK-COMMS-002: a charge staff record for a person is told to that person, with how to pay', async () => {
    const person = await adult(t);
    const res = await post(t, '/v1/obligations', finance.header, {
      debtor: { kind: 'person', personId: person.personId },
      mode: 'individual',
      amountMinor: 4_000,
      currency: 'USD',
      dueAt: '2026-12-02T05:00:00Z',
      description: 'Replacement shirt',
      source: { kind: 'manual' },
      reason: 'Lost shirt',
    });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(await noticesOf(person.personId)).toMatchObject([
      {
        title: 'A payment is requested',
        body: expect.stringMatching(
          /^You owe \$40\.00 for Replacement shirt, due by Dec 1, 2026, 9:00.*Pay it at the front desk\.$/,
        ),
      },
    ]);
  });

  it('SPK-PAY-004: a player hears that a share is asked for, and that it is no longer needed once the fee is paid', async () => {
    const { captain, players, obligationId } = await team({ players: 2 });
    const [first, second] = players as [Actor, Actor];
    const share = await askShare(obligationId, captain, first);
    await askShare(obligationId, captain, second);
    const [asked] = await noticesOf(first.personId);
    expect(asked).toMatchObject({ title: 'Your share of a team fee', subjectId: share });
    expect(asked?.body).toBe(
      'Your team asks you to pay $200.00 toward Fall league fee. Pay it at the front desk.',
    );
    // The first player pays the share; the captain pays the rest.
    await pay(obligationId, 20_000, {
      payerPersonId: first.personId,
      contributionRequestId: share,
    });
    await pay(obligationId, 40_000, { payerPersonId: captain.personId });
    const told = await noticesOf(second.personId);
    expect(told.map((n) => n.title)).toEqual([
      'Your share of a team fee',
      'Your share is no longer needed',
    ]);
    expect(told[1]).toMatchObject({
      body: 'You do not need to pay the $200.00 asked of you toward Fall league fee: the fee is paid.',
      detailsAfter: { nothingToPay: true },
    });
    // The one who paid is not told that it was for nothing.
    expect((await noticesOf(first.personId)).map((n) => n.title)).toEqual([
      'Your share of a team fee',
    ]);
  });

  it('SPK-PAY-010: when the captain’s payment is taken back, the captain hears it and the player is asked again', async () => {
    const { captain, players, obligationId } = await team({ players: 1 });
    const player = players[0] as Actor;
    await askShare(obligationId, captain, player);
    await drain(t);
    const tender = await pay(obligationId, 60_000, { payerPersonId: captain.personId });
    await drain(t);
    await takeBack(tender);
    const told = await noticesOf(captain.personId);
    expect(told.map((n) => n.title)).toEqual(['Team fee to pay', 'A payment was taken back']);
    expect(told[1]).toMatchObject({
      kind: 'payment_attention',
      protected: true,
      subjectType: 'obligation',
      subjectId: obligationId,
      body: 'The front desk took back the cash payment of $600.00 for Fall league fee (Sparks), so it no longer counts. $600.00 is due again. Pay it at the front desk. Ask the front desk if you did not expect this.',
    });
    // The staff member's own words stay inside (§4.14).
    expect(told[1]?.body).not.toContain('wrong team');
    expect((await noticesOf(player.personId)).map((n) => n.title)).toEqual([
      'Your share of a team fee',
      'Your share is no longer needed',
      'Your share of a team fee',
    ]);
  });

  it('SPK-PAY-010: a captain with a share of their own who had paid the whole fee hears that the whole fee is open again', async () => {
    const { captain, obligationId } = await team();
    await askShare(obligationId, captain, captain);
    await drain(t);
    const tender = await pay(obligationId, 60_000, { payerPersonId: captain.personId });
    await drain(t);
    await takeBack(tender);
    const last = (await noticesOf(captain.personId)).at(-1);
    expect(last?.title).toBe('A payment was taken back');
    expect(last?.body).toBe(
      'The front desk took back the cash payment of $600.00 for Fall league fee (Sparks), so it no longer counts. $600.00 is due again, and your share of it is $200.00. Pay it at the front desk. Ask the front desk if you did not expect this.',
    );
  });

  it('SPK-PAY-012: a player whose check came back is told so and asked for the share again, in one notice', async () => {
    const { captain, players, obligationId } = await team({ players: 1 });
    const player = players[0] as Actor;
    const share = await askShare(obligationId, captain, player);
    const check = await pay(obligationId, 20_000, {
      payerPersonId: player.personId,
      contributionRequestId: share,
      tenderKind: 'check',
      evidence: { reference: 'Check 1042' },
    });
    await drain(t);
    await takeBack(check, { reason: 'No funds', kind: 'returned_check' });
    const told = await noticesOf(player.personId);
    expect(told.map((n) => n.title)).toEqual([
      'Your share of a team fee',
      'Your check came back unpaid',
    ]);
    expect(told[1]).toMatchObject({
      subjectType: 'contribution_request',
      subjectId: share,
      body: 'The bank returned your check of $200.00 for Fall league fee (Sparks), so it no longer counts. Your share of $200.00 is asked for again. Pay it at the front desk.',
    });
  });

  it('SPK-PAY-012: a payment taken back after the balance was paid another way asks for nothing', async () => {
    const person = await adult(t);
    const obligationId = await createObligationFixture(t, {
      debtorPersonId: person.personId,
      amountMinor: 5_000,
    });
    const wrong = await pay(obligationId, 5_000);
    await takeBack(wrong);
    await pay(obligationId, 5_000, { tenderKind: 'check', evidence: { reference: 'Check 7' } });
    const told = await noticesOf(person.personId);
    expect(told).toHaveLength(1);
    expect(told[0]?.body).toContain('You owe nothing because of this.');
    expect(told[0]?.detailsAfter).toEqual({ nothingToPay: true });
  });

  it('SPK-PAY-008: money handed back at the desk is told as a refund, with its amount', async () => {
    const person = await adult(t);
    const obligationId = await createObligationFixture(t, {
      debtorPersonId: person.personId,
      amountMinor: 5_000,
    });
    const tender = await pay(obligationId, 5_000);
    const back = await post(t, `/v1/cash-tenders/${tender}/refunds`, finance.header, {
      amountMinor: 2_000,
      facilityId: t.facilityId,
      evidence: { reference: 'Drawer 1' },
      reason: 'One class missed',
    });
    expect(back.status, JSON.stringify(back.body)).toBe(201);
    const told = await noticesOf(person.personId);
    expect(told).toHaveLength(1);
    expect(told[0]).toMatchObject({
      title: 'Your refund was made',
      body: expect.stringContaining('The front desk gave back $20.00 of your cash payment for '),
      detailsAfter: { refund: 'made' },
    });
  });

  /** Everything a person heard, once the notices of the payments so far are due. */
  const heard = async (personId: string) => {
    t.clock.advance(2 * MINUTE);
    return (await noticesOf(personId)).filter((n) => n.title === 'Your payment was received');
  };

  it('SPK-COMMS-002, SPK-PAY-012: a payment at the desk is told to its payer once: for what and whom, how much, how, and what is left', async () => {
    const { captain, obligationId } = await team();
    await pay(obligationId, 25_000, { payerPersonId: captain.personId });
    // Not before the desk had time to record the next fee of the same payment.
    expect(await noticesOf(captain.personId)).toHaveLength(1);
    const told = await heard(captain.personId);
    expect(told).toMatchObject([
      {
        kind: 'payment_attention',
        protected: true,
        subjectType: 'obligation',
        subjectId: obligationId,
        body: 'The front desk received your cash payment of $250.00 for Fall league fee (Sparks). $350.00 is still to pay.',
        // Asks for nothing in the words every version of the app knows: Home never says "Pay" to it.
        detailsAfter: { nothingToPay: true },
      },
    ]);
    await pay(obligationId, 40_000, {
      payerPersonId: captain.personId,
      tenderKind: 'check',
      evidence: { reference: 'Check 1043' },
      acceptExcess: true,
    });
    expect((await heard(captain.personId)).map((n) => n.body).slice(1)).toEqual([
      'The front desk received your check payment of $400.00 for Fall league fee (Sparks). Nothing is left to pay for this. You paid $50.00 more than was owed. It is kept for you as a credit until the facility decides about it.',
    ]);
    await t.db
      .updateTable('outbox_events')
      .set({ status: 'pending', available_at: t.clock.now(), dispatched_at: null })
      .where('id', '=', told[0]?.sourceEventId as string)
      .execute();
    expect(await heard(captain.personId)).toHaveLength(2);
  });

  it('SPK-COMMS-002: one payment for several fees is one notice that names each; the next payment is another', async () => {
    const parent = await adult(t);
    const maya = await createPersonFixture(t, { kind: 'child', givenName: 'Maya' });
    const leo = await createPersonFixture(t, { kind: 'child', givenName: 'Leo' });
    for (const childId of [maya, leo]) {
      await createRelationshipFixture(t, {
        actorPersonId: parent.personId,
        subjectPersonId: childId,
      });
    }
    const fee = (debtorPersonId: string, description: string) =>
      createObligationFixture(t, { debtorPersonId, amountMinor: 5_000, description });
    const fees = [
      await fee(maya, 'Goalkeeper camp'),
      await fee(leo, 'Fall soccer'),
      await fee(parent.personId, 'Replacement shirt'),
    ];
    // The desk records them one after the other, the last in part.
    for (const [i, obligationId] of fees.entries()) {
      await pay(obligationId, i === 2 ? 2_000 : 5_000, { payerPersonId: parent.personId });
      t.clock.advance(20_000);
      await drain(t);
    }
    const told = await heard(parent.personId);
    expect(told).toMatchObject([
      {
        subjectId: fees[0],
        body: 'The front desk received your cash payment of $120.00: $50.00 for Goalkeeper camp (Maya), $50.00 for Fall soccer (Leo) and $20.00 for Replacement shirt. $30.00 is still to pay for Replacement shirt.',
        // The names of children stay off a locked screen and go when a child's data is erased.
        detailsAfter: { nothingToPay: true, aboutPersonIds: [maya, leo] },
      },
    ]);
    await pay(fees[2] as string, 3_000, { payerPersonId: parent.personId });
    expect((await heard(parent.personId)).map((n) => n.body).slice(1)).toEqual([
      'The front desk received your cash payment of $30.00 for Replacement shirt. Nothing is left to pay for this.',
    ]);
  });

  it("SPK-COMMS-002, §4.14: a child's own fee paid with nobody named as payer tells the parent which child; two children's are not the same notice twice", async () => {
    const parent = await adult(t);
    for (const givenName of ['Maya', 'Leo']) {
      const childId = await createPersonFixture(t, { kind: 'child', givenName });
      await createRelationshipFixture(t, {
        actorPersonId: parent.personId,
        subjectPersonId: childId,
      });
      await pay(
        await createObligationFixture(t, {
          debtorPersonId: childId,
          amountMinor: 5_000,
          description: 'Replacement shirt',
        }),
        5_000,
      );
    }
    expect((await heard(parent.personId)).map((n) => n.body).sort()).toEqual(
      ['Leo', 'Maya'].map(
        (name) =>
          `The front desk received your cash payment of $50.00 for Replacement shirt (${name}). Nothing is left to pay for this.`,
      ),
    );
  });

  it('SPK-PAY-004: a player who pays a share hears what is left of the share, not of the team fee', async () => {
    const { captain, players, obligationId } = await team({ players: 1 });
    const player = players[0] as Actor;
    const share = await askShare(obligationId, captain, player);
    t.clock.advance(MINUTE);
    await pay(obligationId, 5_000, {
      payerPersonId: player.personId,
      contributionRequestId: share,
    });
    await heard(player.personId);
    await pay(obligationId, 15_000, { payerPersonId: player.personId });
    expect(await heard(player.personId)).toMatchObject([
      {
        subjectType: 'contribution_request',
        subjectId: share,
        body: 'The front desk received your cash payment of $50.00 for Fall league fee (Sparks). $150.00 of your share is still to pay.',
      },
      {
        body: 'The front desk received your cash payment of $150.00 for Fall league fee (Sparks). Your share is paid.',
      },
    ]);
  });

  it('SPK-PAY-012: a payment recorded wrong and taken back at once is told only as taken back; without a payer nothing is recorded or told', async () => {
    const { captain, obligationId } = await team();
    await takeBack(await pay(obligationId, 60_000, { payerPersonId: captain.personId }));
    expect(await heard(captain.personId)).toEqual([]);
    expect((await noticesOf(captain.personId)).map((n) => n.title)).toEqual([
      'Team fee to pay',
      'A payment was taken back',
    ]);
    const nobody = await post(t, '/v1/cash-tenders', desk.header, {
      obligationId,
      facilityId: t.facilityId,
      tenderKind: 'cash',
      amountMinor: 1_000,
      currency: 'USD',
      evidence: { reference: 'Drawer 1' },
    });
    expect(nobody.status).toBe(400);
  });

  it('SPK-COMMS-002, SPK-REG-006: a registration paid at the desk is told as one payment, with the child it is for', async () => {
    const parent = await adult(t);
    const setup = await offering(t, { basePriceMinor: 4_000 });
    const maya = await createPersonFixture(t, { kind: 'child', givenName: 'Maya' });
    await createRelationshipFixture(t, {
      actorPersonId: parent.personId,
      subjectPersonId: maya,
    });
    const { basketId } = await basketFor(t, parent, [setup], { participants: [maya] });
    const quote = await quoteFor(t, desk, basketId);
    const paid = await post(t, '/v1/registration-checkouts', desk.header, {
      quoteId: quote.id,
      payment: {
        method: 'cash',
        tenderKind: 'external_terminal',
        facilityId: t.facilityId,
        evidence: { reference: 'Slip 88' },
      },
    });
    expect(paid.status, JSON.stringify(paid.body)).toBe(201);
    const [told, ...more] = await heard(parent.personId);
    expect(more).toEqual([]);
    expect(told?.body).toMatch(
      /^The front desk received your card payment of \$40\.00 for .+ \(Maya\)\. Nothing is left to pay for this\.$/,
    );
  });

  const cancel = async (
    obligationId: string,
    by: Actor,
    body: Record<string, unknown> = {},
  ): Promise<{ status: number; body: Record<string, unknown> }> => {
    const { revision } = await t.db
      .selectFrom('obligations')
      .select('revision')
      .where('id', '=', obligationId)
      .executeTakeFirstOrThrow();
    const res = await post(t, `/v1/obligations/${obligationId}/cancel`, by.header, {
      reason: 'Entered with the wrong amount',
      expectedRevision: revision,
      ...body,
    });
    return { status: res.status, body: res.body as Record<string, unknown> };
  };

  it('SPK-PAY-004, SPK-PAY-010: a fee entered wrong is canceled, nobody is asked for it any more, and the right one can be charged', async () => {
    const receivable = await balanceOf(t, 'customer_receivable');
    const { captain, players, obligationId } = await team({ players: 1 });
    await askShare(obligationId, captain, players[0]!);
    await noticesOf(captain.personId);
    expect((await cancel(obligationId, captain)).status).toBe(403);
    expect((await cancel(obligationId, league, { expectedRevision: 99 })).status).toBe(409);
    const done = await cancel(obligationId, league);
    expect(done.status, JSON.stringify(done.body)).toBe(201);
    expect(done.body).toMatchObject({
      status: 'canceled',
      contributions: [{ status: 'canceled' }],
    });
    expect(await balanceOf(t, 'customer_receivable')).toBe(receivable);
    const captainHeard = await noticesOf(captain.personId);
    expect(captainHeard.map((n) => n.title)).toEqual(['Team fee to pay', 'A fee was canceled']);
    expect(captainHeard[1]).toMatchObject({
      body: '$600.00 for Fall league fee does not have to be paid any more.',
      detailsAfter: { nothingToPay: true },
    });
    expect((await noticesOf(players[0]!.personId)).at(-1)?.title).toBe(
      'Your share is no longer needed',
    );
    // Nothing of it is open: neither canceled twice nor paid.
    expect((await cancel(obligationId, league)).body).toMatchObject({
      details: { code: 'OBLIGATION_NOT_OPEN' },
    });
    const { debtor_team_entry_id: teamEntryId } = await t.db
      .selectFrom('obligations')
      .select('debtor_team_entry_id')
      .where('id', '=', obligationId)
      .executeTakeFirstOrThrow();
    const right = await post(t, '/v1/obligations', league.header, {
      debtor: { kind: 'team_entry', teamEntryId },
      mode: 'team_with_contributions',
      amountMinor: 50_000,
      currency: 'USD',
      dueAt: '2026-12-02T05:00:00Z',
      description: 'Fall league fee',
      source: { kind: 'team_fee', id: seasonId },
    });
    expect(right.status, JSON.stringify(right.body)).toBe(201);
  });

  it('SPK-PAY-010: canceling a partly paid fee ends only the rest; what was paid stays paid and can be handed back', async () => {
    const receivable = await balanceOf(t, 'customer_receivable');
    const deferred = await balanceOf(t, 'deferred_revenue');
    const { captain, obligationId } = await team();
    const tenderId = await pay(obligationId, 25_000, { payerPersonId: captain.personId });
    const done = await cancel(obligationId, finance, { reason: 'The team left' });
    expect(done.status, JSON.stringify(done.body)).toBe(201);
    expect(done.body).toMatchObject({ status: 'canceled', totals: { allocatedMinor: 25_000 } });
    // Only what was paid is left: nothing is owed, and $250.00 is held for the fee.
    expect(await balanceOf(t, 'customer_receivable')).toBe(receivable);
    expect(Math.abs((await balanceOf(t, 'deferred_revenue')) - deferred)).toBe(25_000);
    const totals = await ledgerTotals(t);
    expect(totals.debits).toBe(totals.credits);
    expect((await noticesOf(captain.personId)).at(-1)?.body).toBe(
      'The remaining $350.00 for Fall league fee does not have to be paid any more. $250.00 was paid before.',
    );
    const back = await post(t, `/v1/cash-tenders/${tenderId}/refunds`, finance.header, {
      amountMinor: 25_000,
      evidence: { reference: 'Drawer 1' },
      reason: 'The team left',
    });
    expect(back.status, JSON.stringify(back.body)).toBe(201);
  });

  it('SPK-PAY-012, SPK-PAY-010: a check that comes back after the rest of the fee was canceled is recorded; nobody owes the fee again and the books balance', async () => {
    const before = {
      receivable: await balanceOf(t, 'customer_receivable'),
      deferred: await balanceOf(t, 'deferred_revenue'),
      cash: await balanceOf(t, 'cash_on_hand'),
    };
    const { captain, players, obligationId } = await team({ players: 1 });
    const player = players[0]!;
    const shareId = await askShare(obligationId, captain, player);
    const checkId = await pay(obligationId, 20_000, {
      payerPersonId: player.personId,
      tenderKind: 'check',
      evidence: { reference: 'Check 101' },
    });
    const cashId = await pay(obligationId, 5_000, { payerPersonId: captain.personId });
    expect((await cancel(obligationId, finance, { reason: 'The team left' })).status).toBe(201);

    await takeBack(checkId, { kind: 'returned_check', reason: 'Not enough money on the account' });
    const read = await t.http.get(`/v1/obligations/${obligationId}`).set(finance.header);
    expect(read.body).toMatchObject({
      status: 'canceled',
      totals: { receivedMinor: 5_000, allocatedMinor: 5_000, remainingMinor: 0 },
      contributions: [{ id: shareId, status: 'canceled' }],
    });
    expect((await noticesOf(player.personId)).at(-1)).toMatchObject({
      title: 'Your check came back unpaid',
      body: 'The bank returned your check of $200.00 for Fall league fee (Sparks), so it no longer counts. You owe nothing because of this.',
      detailsAfter: { nothingToPay: true },
    });
    // A payment recorded by mistake too, and then nothing of the fee is left in the books.
    await takeBack(cashId);
    expect(await balanceOf(t, 'customer_receivable')).toBe(before.receivable);
    expect(await balanceOf(t, 'deferred_revenue')).toBe(before.deferred);
    expect(await balanceOf(t, 'cash_on_hand')).toBe(before.cash);
    const totals = await ledgerTotals(t);
    expect(totals.debits).toBe(totals.credits);
  });

  it('SPK-PAY-010, §4.9: two cancels at once end a fee once, and a payment at the same moment is either kept or refused', async () => {
    const receivable = await balanceOf(t, 'customer_receivable');
    const first = await team();
    const twice = await Promise.all([
      cancel(first.obligationId, finance),
      cancel(first.obligationId, league),
    ]);
    expect(twice.map((r) => r.status).sort()).toEqual([201, 409]);

    const second = await team();
    const [ended, paid] = await Promise.all([
      cancel(second.obligationId, finance),
      post(t, '/v1/cash-tenders', desk.header, {
        obligationId: second.obligationId,
        facilityId: t.facilityId,
        tenderKind: 'cash',
        amountMinor: 25_000,
        currency: 'USD',
        evidence: { reference: 'Drawer 1' },
        payerPersonId: second.captain.personId,
      }),
    ]);
    if (ended.status !== 201) {
      // The payment came first: the fee changed under the cancel, which is asked for again.
      expect(ended.status).toBe(409);
      expect(paid.status).toBe(201);
      expect((await cancel(second.obligationId, finance)).status).toBe(201);
    }
    const read = await t.http.get(`/v1/obligations/${second.obligationId}`).set(finance.header);
    expect(read.body).toMatchObject({
      status: 'canceled',
      totals: { allocatedMinor: paid.status === 201 ? 25_000 : 0 },
    });
    expect(await balanceOf(t, 'customer_receivable')).toBe(receivable);
    const totals = await ledgerTotals(t);
    expect(totals.debits).toBe(totals.credits);
  });

  it('§4.7: the database lets a canceled fee lose what was paid only by a recorded reversal, and never opens it again (0694)', async () => {
    const { captain, obligationId } = await team();
    await pay(obligationId, 25_000, { payerPersonId: captain.personId });
    await cancel(obligationId, finance);
    const write = (set: { allocated_minor: number; status?: 'open' }) =>
      rejectsWith(
        t.db.updateTable('obligations').set(set).where('id', '=', obligationId).execute(),
      );
    expect(await write({ allocated_minor: 0 })).toBe('23514');
    expect(await write({ allocated_minor: 25_000, status: 'open' })).toBe('23514');
  });

  it('SPK-PAY-004, SPK-UX-006: finance is asked once about the money of a team that was withdrawn, paid or still open; a team without a fee asks nothing', async () => {
    const asked = async (obligationId: string) => {
      await drain(t);
      return t.db
        .selectFrom('operational_exceptions')
        .select(['title', 'owner_queue', 'status', 'affected_type'])
        .where('category', '=', 'finance.withdrawn_team_money')
        .where('affected_id', '=', obligationId)
        .execute();
    };
    const withdraw = async (teamEntryId: string) => {
      const { revision } = await t.db
        .selectFrom('team_entries')
        .select('revision')
        .where('id', '=', teamEntryId)
        .executeTakeFirstOrThrow();
      const res = await post(t, `/v1/team-entries/${teamEntryId}/withdraw`, league.header, {
        expectedRevision: revision,
        reason: 'Two players moved away',
      });
      expect(res.status, JSON.stringify(res.body)).toBe(200);
    };
    const entryOf = async (obligationId: string) =>
      (
        await t.db
          .selectFrom('obligations')
          .select('debtor_team_entry_id')
          .where('id', '=', obligationId)
          .executeTakeFirstOrThrow()
      ).debtor_team_entry_id as string;

    const paid = await team();
    await pay(paid.obligationId, 60_000, { payerPersonId: paid.captain.personId });
    expect(await asked(paid.obligationId)).toEqual([]);
    await withdraw(await entryOf(paid.obligationId));
    await drain(t);
    expect(await asked(paid.obligationId)).toEqual([
      {
        title: expect.stringMatching(
          / was withdrawn from .+\. \$600\.00 was paid: decide what is returned$/,
        ) as string,
        owner_queue: 'finance_operator',
        status: 'open',
        affected_type: 'obligation',
      },
    ]);

    const partly = await team();
    await pay(partly.obligationId, 25_000, { payerPersonId: partly.captain.personId });
    await withdraw(await entryOf(partly.obligationId));
    expect((await asked(partly.obligationId)).map((e) => e.title)).toEqual([
      expect.stringMatching(
        /\$250\.00 was paid: decide what is returned; \$350\.00 is still asked for: collect or cancel it$/,
      ),
    ]);

    const { teamEntryId } = await createTeamEntryFixture(t, {
      seasonId,
      captainPersonId: (await adult(t)).personId,
    });
    await withdraw(teamEntryId);
    await drain(t);
    const all = await t.db
      .selectFrom('operational_exceptions')
      .select('id')
      .where('category', '=', 'finance.withdrawn_team_money')
      .execute();
    expect(all).toHaveLength(2);
  });

  it('SPK-PAY-004, SPK-UX-006: a canceled fee of a team that left is no longer to collect; only what was paid is still asked about', async () => {
    const asked = async (obligationId: string) => {
      await drain(t);
      return (
        await t.db
          .selectFrom('operational_exceptions')
          .select(['title', 'status'])
          .where('category', '=', 'finance.withdrawn_team_money')
          .where('affected_id', '=', obligationId)
          .orderBy('opened_at')
          .orderBy('id')
          .execute()
      ).map((e) => [e.status, e.title.replace(/^.+?\. (?=\$)/, '')]);
    };
    const withdraw = async (obligationId: string) => {
      const entry = await t.db
        .selectFrom('obligations')
        .innerJoin('team_entries', 'team_entries.id', 'obligations.debtor_team_entry_id')
        .select(['team_entries.id', 'team_entries.revision'])
        .where('obligations.id', '=', obligationId)
        .executeTakeFirstOrThrow();
      const res = await post(t, `/v1/team-entries/${entry.id}/withdraw`, league.header, {
        expectedRevision: entry.revision,
        reason: 'Two players moved away',
      });
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      await drain(t);
    };
    const [both, open, paid] = [
      '$250.00 was paid: decide what is returned; $350.00 is still asked for: collect or cancel it',
      '$600.00 is still asked for: collect or cancel it',
      '$250.00 was paid: decide what is returned',
    ];

    const unpaid = await team();
    await withdraw(unpaid.obligationId);
    expect(await asked(unpaid.obligationId)).toEqual([['open', open]]);
    await cancel(unpaid.obligationId, finance);
    expect(await asked(unpaid.obligationId)).toEqual([['resolved', open]]);

    const partly = await team();
    await pay(partly.obligationId, 25_000, { payerPersonId: partly.captain.personId });
    await withdraw(partly.obligationId);
    await cancel(partly.obligationId, finance);
    expect((await asked(partly.obligationId)).sort()).toEqual([
      ['open', paid],
      ['resolved', both],
    ]);

    // The fee was canceled first: what the team paid is asked about when it leaves.
    const first = await team();
    await pay(first.obligationId, 25_000, { payerPersonId: first.captain.personId });
    await cancel(first.obligationId, finance);
    expect(await asked(first.obligationId)).toEqual([]);
    await withdraw(first.obligationId);
    expect(await asked(first.obligationId)).toEqual([['open', paid]]);
  });
});

describe('SPK-PAY-012: how to pay, when a card provider is connected', () => {
  it('the notice names the app and the front desk', async () => {
    const t = await financeTestApp();
    try {
      const captain = await adult(t);
      const league = await staff(t, ['league_manager']);
      const competitionId = await createCompetitionFixture(t);
      const { seasonId } = await createSeasonFixture(t, { competitionId });
      const { teamEntryId } = await createTeamEntryFixture(t, {
        seasonId,
        captainPersonId: captain.personId,
      });
      const res = await post(t, '/v1/obligations', league.header, {
        debtor: { kind: 'team_entry', teamEntryId },
        mode: 'single_team_payer',
        responsiblePayerPersonId: captain.personId,
        amountMinor: 60_000,
        currency: 'USD',
        dueAt: '2026-12-02T05:00:00Z',
        description: 'Fall league fee',
        source: { kind: 'team_fee', id: seasonId },
      });
      expect(res.status, JSON.stringify(res.body)).toBe(201);
      await drain(t);
      const notice = await t.db
        .selectFrom('notifications')
        .select('body')
        .where('subject_id', '=', res.body.id as string)
        .executeTakeFirstOrThrow();
      expect(notice.body).toMatch(/Pay it in the app or at the front desk\.$/);
    } finally {
      await t.close();
    }
  });
});
