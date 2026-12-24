import { newId } from '@sportspark/contracts';
import { json } from '@sportspark/db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createFixtureFixture,
  createSeasonFixture,
  createTeamEntryFixture,
} from '../../modules/competition';
import { createObligationFixture } from '../../modules/finance';
import { basketFor, offering, quoteFor } from '../../modules/finance/__tests__/support';
import type { TestApp } from '../../testing';
import { adult, child, journeyApp, ok, post, staff, type Actor } from './support';

/**
 * §4.10, §4.7: a command that names a record the organization does not have says which one, in place
 * of "an unexpected error". The database keeps such a row out either way. On the assembled
 * application, over HTTP.
 */
describe('commands that name an unknown record (assembled application)', () => {
  let t: TestApp;
  let manager: Actor;
  let desk: Actor;
  let parent: Actor;
  let childId: string;
  let otherFacilityId: string;

  beforeAll(async () => {
    t = await journeyApp({ capabilities: ['youth_progression', 'contact_log'] });
    manager = await staff(t, ['general_manager', 'league_manager', 'program_manager']);
    desk = await staff(t, ['front_desk', 'finance_operator']);
    parent = await adult(t);
    childId = await child(t, [parent]);
    const organizationId = newId();
    otherFacilityId = newId();
    await t.db
      .insertInto('organizations')
      .values({ id: organizationId, name: 'Other Park', slug: 'other-park', settings: json({}) })
      .execute();
    await t.db
      .insertInto('facilities')
      .values({
        id: otherFacilityId,
        organization_id: organizationId,
        name: 'Other Park',
        slug: 'other-park',
        timezone: 'America/Los_Angeles',
        address: null,
      })
      .execute();
  });
  afterAll(async () => {
    await t?.close();
  });

  /** 404 with the record's name; a person or another private record is never named by its id. */
  async function unknown(
    path: string,
    actor: Actor,
    body: Record<string, unknown>,
    record: string,
    id?: string,
  ): Promise<void> {
    const res = await post(t, `/v1${path}`, actor.header, body);
    expect([res.status, res.body.code], `${path} ${JSON.stringify(res.body)}`).toEqual([
      404,
      'NOT_FOUND',
    ]);
    expect(res.body.message).toBe(
      id ? `${record} ${id} was not found.` : `The requested ${record} was not found.`,
    );
  }

  it('SPK-DISC-001: an incident, a decision and a suspension', async () => {
    const incident = { kind: 'misconduct', severity: 'low', summary: 'Pushing' };
    const id = newId();
    await unknown('/incidents', manager, { ...incident, seasonId: id }, 'season', id);
    await unknown('/incidents', manager, { ...incident, competitionId: id }, 'competition', id);
    await unknown('/incidents', manager, { ...incident, teamEntryId: id }, 'team_entry', id);
    await unknown('/incidents', manager, { ...incident, subjectPersonId: id }, 'person');
    const decision = { basis: 'Rule 12', decision: 'warning' };
    const about = { ...decision, subjectPersonId: parent.personId };
    await unknown(
      '/disciplinary-decisions',
      manager,
      { ...decision, subjectPersonId: id },
      'person',
    );
    await unknown('/disciplinary-decisions', manager, { ...about, ruleSetId: id }, 'rule_set', id);
    await unknown(
      '/suspensions',
      manager,
      {
        subjectPersonId: id,
        basis: 'Rule 12',
        terms: { scope: 'all', matchCount: 1, completionCriteria: 'One game' },
      },
      'person',
    );
    expect(await t.db.selectFrom('incidents').select('id').execute()).toEqual([]);
  });

  it('SPK-COMP-001: a bracket game with a team or division of another season, and a place already used', async () => {
    const { seasonId } = await createSeasonFixture(t, { name: 'Cup' });
    const league = await createSeasonFixture(t, { name: 'League' });
    const { teamEntryId } = await createTeamEntryFixture(t, {
      seasonId: league.seasonId,
      captainPersonId: parent.personId,
      teamName: 'Lions',
    });
    const node = {
      round: 1,
      slot: 1,
      home: { kind: 'seed', seed: 1 },
      away: { kind: 'seed', seed: 2 },
    };
    const path = `/seasons/${seasonId}/bracket-nodes`;
    const id = newId();
    await unknown(path, manager, { ...node, divisionId: id }, 'division', id);
    for (const side of ['homeEntryId', 'awayEntryId']) {
      await unknown(path, manager, { ...node, [side]: teamEntryId }, 'team_entry', teamEntryId);
    }
    await ok(post(t, `/v1${path}`, manager.header, node), 201);
    const taken = await post(t, `/v1${path}`, manager.header, node);
    expect([taken.status, taken.body.code, taken.body.details]).toEqual([
      409,
      'RESOURCE_CONFLICT',
      { code: 'BRACKET_PLACE_TAKEN', round: 1, slot: 1 },
    ]);
    const entry = await createTeamEntryFixture(t, {
      seasonId,
      captainPersonId: parent.personId,
      teamName: 'Tigers',
    });
    const fixtureId = await createFixtureFixture(t, { seasonId, homeEntryId: entry.teamEntryId });
    await ok(post(t, `/v1${path}`, manager.header, { ...node, slot: 2, fixtureId }), 201);
    const twice = await post(t, `/v1${path}`, manager.header, { ...node, slot: 3, fixtureId });
    expect([twice.status, twice.body.details]).toEqual([
      409,
      { code: 'FIXTURE_IN_BRACKET', fixtureId },
    ]);
  });

  it('SPK-REG-009: an application for an unknown payer or team', async () => {
    const { offeringId } = await offering(t);
    const application = { offeringId, participantPersonId: childId, intent: 'youth' };
    const id = newId();
    await unknown('/applications', desk, { ...application, payerPersonId: id }, 'person');
    await unknown('/applications', parent, { ...application, teamEntryId: id }, 'team_entry');
  });

  it('SPK-YOUTH-005: a recommendation for a next program', async () => {
    const { offeringId } = await offering(t);
    const recommendation = {
      participantPersonId: childId,
      fromOfferingId: offeringId,
      recommendedProgramId: newId(),
      suitability: 'Ready for more',
    };
    const path = '/progression-recommendations';
    const id = recommendation.recommendedProgramId;
    await unknown(path, manager, recommendation, 'program', id);
    await unknown(path, manager, { ...recommendation, participantPersonId: id }, 'person');
    await unknown(path, manager, { ...recommendation, fromOfferingId: id }, 'offering', id);
  });

  it('SPK-PAY-008, SPK-PAY-012: money taken for an unknown person or at another organization’s facility', async () => {
    const obligationId = await createObligationFixture(t, {
      debtorPersonId: parent.personId,
      amountMinor: 5_000,
    });
    const evidence = { reference: 'Slip 12' };
    const tender = {
      obligationId,
      facilityId: t.facilityId,
      tenderKind: 'cash',
      amountMinor: 5_000,
      currency: 'USD',
      evidence,
    };
    await unknown('/cash-tenders', desk, { ...tender, payerPersonId: newId() }, 'person');

    const { basketId } = await basketFor(t, parent, [await offering(t, { basePriceMinor: 4_000 })]);
    const quote = await quoteFor(t, parent, basketId);
    const payment = {
      method: 'cash',
      tenderKind: 'cash',
      facilityId: otherFacilityId,
      evidence,
    };
    await unknown(
      '/registration-checkouts',
      desk,
      { quoteId: quote.id, authorizeFutureInstallments: false, payment },
      'facility',
      otherFacilityId,
    );
    await unknown(
      '/settlement-reconciliations',
      desk,
      {
        kind: 'cash_drawer',
        facilityId: otherFacilityId,
        periodStart: '2026-11-02T08:00:00Z',
        periodEnd: '2026-11-03T08:00:00Z',
        currency: 'USD',
        counted: { cash: 0, check: 0, external_terminal: 0 },
      },
      'facility',
      otherFacilityId,
    );
    expect(await t.db.selectFrom('cash_tenders').select('id').execute()).toEqual([]);
    expect(await t.db.selectFrom('receipts').select('id').execute()).toEqual([]);
  });

  it('SPK-SUPPORT-004: a logged contact at another organization’s facility', async () => {
    await unknown(
      '/contact-log',
      desk,
      { personId: parent.personId, channel: 'phone', facilityId: otherFacilityId },
      'facility',
      otherFacilityId,
    );
  });

  it('SPK-IAM-001: self-management is about one person', async () => {
    const res = await post(t, '/v1/relationships', manager.header, {
      actorPersonId: parent.personId,
      subjectPersonId: childId,
      kind: 'self_managed',
    });
    expect([res.status, res.body.code]).toEqual([400, 'VALIDATION_FAILED']);
  });
});
