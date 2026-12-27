import { newId } from '@sportspark/contracts';
import { json } from '@sportspark/db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { TestApp } from '../../../testing';
import { createOfferingFixture } from '../../catalog';
import {
  createDivisionFixture,
  createSeasonFixture,
  createTeamEntryFixture,
} from '../../competition';
import { FinanceModule } from '../../finance';
import { createPersonFixture } from '../../identity';
import {
  createFulfilledOrder,
  customer,
  DAY,
  get,
  post,
  reportingTestApp,
  staff,
  type Actor,
} from './support';

type Row = Record<string, string | number | boolean | null>;

/**
 * SPK-REPORT-004, SPK-PAY-004, SPK-PAY-011 (MET-109, MET-110): a league whose fees are paid at the
 * desk has sales. Charges that belong to no order are their own source in the sales report.
 */
describe('team fees and other charges in the sales report', () => {
  let t: TestApp;
  let league: Actor;
  let finance: Actor;
  let desk: Actor;
  let seasonId: string;
  let leagueOffering: { offeringId: string; priceRuleId: string | null };
  const FEE = 60_000;

  beforeAll(async () => {
    t = await reportingTestApp({ imports: [FinanceModule] });
    league = await staff(t, ['league_manager']);
    finance = await staff(t, ['finance_operator']);
    desk = await staff(t, ['front_desk']);
    leagueOffering = await createOfferingFixture(t, {
      responsibleManagerPersonId: (await staff(t, ['program_manager'])).personId,
      kind: 'season',
      basePriceMinor: 9_000,
    });
    seasonId = (
      await createSeasonFixture(t, {
        status: 'open',
        registrationOfferingRef: leagueOffering.offeringId,
      })
    ).seasonId;
  });
  afterAll(async () => {
    await t.close();
  });

  const day = (offset = 0) =>
    new Date(t.clock.now().getTime() + offset * DAY - 8 * 3_600_000).toISOString().slice(0, 10);

  const sales = async (from = day(), to = day(), facilityId = t.facilityId) => {
    const res = await get(t, '/v1/reports/sales-by-product-line', finance, {
      facilityId,
      from,
      to,
    });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    return res.body as { rows: Row[]; values: Array<Record<string, unknown>> };
  };
  const line = (rows: Row[], productLine: string) =>
    rows.find((r) => r.source === 'charge' && r.productLine === productLine);

  const charge = async (
    teamEntryId: string,
    amountMinor = FEE,
    extra: Record<string, unknown> = {},
  ) => {
    const res = await post(t, '/v1/obligations', league, {
      debtor: { kind: 'team_entry', teamEntryId },
      mode: 'team_with_contributions',
      amountMinor,
      currency: 'USD',
      dueAt: '2027-03-01T05:00:00Z',
      description: 'Winter league fee',
      source: { kind: 'team_fee', id: seasonId },
      ...extra,
    });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    return res.body as { id: string; revision: number };
  };
  const cancel = async (id: string) => {
    const { revision } = await t.db
      .selectFrom('obligations')
      .select('revision')
      .where('id', '=', id)
      .executeTakeFirstOrThrow();
    const res = await post(t, `/v1/obligations/${id}/cancel`, league, {
      reason: 'The team is not playing',
      expectedRevision: revision,
    });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
  };
  const pay = async (obligationId: string, payerPersonId: string, amountMinor = FEE) => {
    const res = await post(t, '/v1/cash-tenders', desk, {
      obligationId,
      facilityId: t.facilityId,
      tenderKind: 'cash',
      payerPersonId,
      amountMinor,
      currency: 'USD',
      evidence: { reference: 'Drawer 1' },
    });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    return res.body.id as string;
  };
  const giveBack = async (tenderId: string, amountMinor = FEE) => {
    const res = await post(t, `/v1/cash-tenders/${tenderId}/refunds`, finance, {
      amountMinor,
      evidence: { reference: 'Drawer 1' },
      reason: 'The team left the season',
    });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
  };

  it('SPK-REPORT-004 / SPK-PAY-004: a season of 8 teams at $600, one canceled and one withdrawn with a refund, reads $4,200 sold and $600 given back, on the day charged', async () => {
    const teams: Array<{ entryId: string; captainId: string; feeId: string }> = [];
    for (let i = 0; i < 8; i += 1) {
      const captainId = (await customer(t)).personId;
      const { teamEntryId } = await createTeamEntryFixture(t, {
        seasonId,
        captainPersonId: captainId,
      });
      teams.push({ entryId: teamEntryId, captainId, feeId: (await charge(teamEntryId)).id });
    }
    expect(line((await sales()).rows, 'team_fee')).toMatchObject({ lines: 8, salesMinor: 480_000 });

    // One is never paid and canceled; one pays, leaves the season and gets the money back.
    await cancel(teams[0]!.feeId);
    const tender = await pay(teams[1]!.feeId, teams[1]!.captainId);
    const { revision } = await t.db
      .selectFrom('team_entries')
      .select('revision')
      .where('id', '=', teams[1]!.entryId)
      .executeTakeFirstOrThrow();
    const left = await post(t, `/v1/team-entries/${teams[1]!.entryId}/withdraw`, league, {
      expectedRevision: revision,
      reason: 'Two players moved away',
    });
    expect(left.status, JSON.stringify(left.body)).toBe(200);
    await giveBack(tender);
    // Paying a fee changes nothing about what was sold.
    await pay(teams[2]!.feeId, teams[2]!.captainId);

    const report = await sales();
    expect(line(report.rows, 'team_fee')).toMatchObject({
      currency: 'USD',
      lines: 7,
      salesMinor: 420_000,
      returnsMinor: 60_000,
    });
    expect(report.values).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          metric: 'MET-109',
          value: 420_000,
          dimensions: { source: 'charge', productLine: 'team_fee' },
        }),
        expect.objectContaining({
          metric: 'MET-110',
          value: 60_000,
          dimensions: { source: 'charge', productLine: 'team_fee' },
        }),
      ]),
    );
    // Only on the day it was charged: not in the days before.
    expect(line((await sales(day(-7), day(-1))).rows, 'team_fee')).toBeUndefined();
  });

  it('SPK-PAY-010: a fee entered wrong and charged again counts once, at the right amount; a part paid of a canceled fee stays', async () => {
    t.clock.advance(3 * DAY);
    const captainId = (await customer(t)).personId;
    const { teamEntryId } = await createTeamEntryFixture(t, {
      seasonId,
      captainPersonId: captainId,
    });
    await cancel((await charge(teamEntryId, 600_000)).id);
    await charge(teamEntryId, 50_000);
    expect(line((await sales()).rows, 'team_fee')).toMatchObject({ lines: 1, salesMinor: 50_000 });

    const other = await createTeamEntryFixture(t, { seasonId, captainPersonId: captainId });
    const partly = (await charge(other.teamEntryId, 60_000)).id;
    await pay(partly, captainId, 20_000);
    await cancel(partly);
    expect(line((await sales()).rows, 'team_fee')).toMatchObject({ lines: 2, salesMinor: 70_000 });
  });

  it('SPK-PAY-011: an order is counted once, by its line: the obligation behind it is no charge', async () => {
    t.clock.advance(3 * DAY);
    const payer = (await customer(t)).personId;
    const player = await createPersonFixture(t, { kind: 'adult' });
    const order = await createFulfilledOrder(t, {
      payerPersonId: payer,
      fulfilledAt: t.clock.now(),
      lines: [
        {
          offeringId: leagueOffering.offeringId,
          participantPersonId: player,
          priceRuleId: leagueOffering.priceRuleId!,
          amountMinor: 9_000,
        },
      ],
    });
    await t.db
      .insertInto('obligations')
      .values({
        id: newId(),
        organization_id: t.organizationId,
        debtor_kind: 'person',
        debtor_person_id: payer,
        debtor_team_entry_id: null,
        mode: 'individual',
        responsible_payer_person_id: null,
        source_kind: 'order',
        source_id: null,
        order_id: order.orderId,
        installment_plan_id: null,
        description: 'Registration order',
        amount_minor: 9_000,
        currency: 'USD',
        due_at: t.clock.now(),
        settled_at: null,
        written_off_at: null,
        canceled_at: null,
        status_reason: null,
        created_by: json({ kind: 'system', actorLabel: 'reporting-tests' }),
        created_at: t.clock.now(),
      })
      .execute();
    const { rows } = await sales();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      source: 'registration',
      productLine: 'season',
      salesMinor: 9_000,
    });
  });

  it('SPK-REPORT-003: a charge is in the figures of the facility it belongs to, and in none when no facility is known', async () => {
    t.clock.advance(3 * DAY);
    // With one facility every charge belongs to it, one to a person with no season included.
    const person = (await customer(t)).personId;
    const manual = await post(t, '/v1/obligations', finance, {
      debtor: { kind: 'person', personId: person },
      mode: 'individual',
      amountMinor: 4_000,
      currency: 'USD',
      dueAt: '2027-03-01T05:00:00Z',
      description: 'Replacement shirt',
      source: { kind: 'manual' },
    });
    expect(manual.status, JSON.stringify(manual.body)).toBe(201);
    expect(line((await sales()).rows, 'manual')).toMatchObject({ salesMinor: 4_000 });

    const north = newId();
    await t.db
      .insertInto('facilities')
      .values({
        id: north,
        organization_id: t.organizationId,
        slug: 'north',
        name: 'North facility',
        timezone: 'America/Los_Angeles',
      })
      .execute();
    // A second facility: nobody can say any more where the person's charge belongs.
    expect(line((await sales()).rows, 'manual')).toBeUndefined();
    expect(line((await sales(day(), day(), north)).rows, 'manual')).toBeUndefined();
    const known = await t.db
      .selectFrom('reporting_charges_v')
      .select(['facility_id', 'amount_minor'])
      .where('obligation_id', '=', manual.body.id as string)
      .executeTakeFirstOrThrow();
    expect(known).toEqual({ facility_id: null, amount_minor: 4_000 });

    // A season without an offering: the team's division says where it plays.
    const bare = (await createSeasonFixture(t, { status: 'open' })).seasonId;
    const divisionId = await createDivisionFixture(t, {
      seasonId: bare,
      name: 'North',
      facilityId: north,
    });
    const { teamEntryId } = await createTeamEntryFixture(t, {
      seasonId: bare,
      captainPersonId: person,
      divisionId,
    });
    await charge(teamEntryId, 30_000, { source: { kind: 'team_fee', id: bare } });
    expect(line((await sales(day(), day(), north)).rows, 'team_fee')).toMatchObject({
      salesMinor: 30_000,
    });
    // The season's offering says it first: this season's teams stay at the first facility.
    const here = await createTeamEntryFixture(t, { seasonId, captainPersonId: person });
    await charge(here.teamEntryId, 45_000);
    expect(line((await sales()).rows, 'team_fee')).toMatchObject({ salesMinor: 45_000 });
  });
});
