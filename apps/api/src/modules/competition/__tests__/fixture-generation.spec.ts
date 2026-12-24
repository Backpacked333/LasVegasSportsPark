import { errors, newId } from '@sportspark/contracts';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { OperationsService, OutboxDispatcher } from '../../../kernel';
import { staffPrincipal, type TestApp } from '../../../testing';
import {
  ScheduleDraftsService,
  at,
  seedPitchWithHalves,
  type PitchFixture,
} from '../../scheduling';
import {
  createDivisionFixture,
  createFixtureFixture,
  createSeasonFixture,
  createTeamEntryFixture,
  type SeasonFixture,
} from '../testing/competition-fixtures';
import { adultCustomer, competitionTestApp, key, staffMember, type Actor } from './support';

describe('fixture generation (SPK-FIX-001..005, SPK-AT-010, SPK-AT-011)', () => {
  let t: TestApp;
  let leagueManager: Actor;
  let scheduler: Actor;
  let pitch: PitchFixture;
  let season: SeasonFixture;
  let divisionId: string;
  let entries: string[];

  beforeAll(async () => {
    t = await competitionTestApp();
    leagueManager = await staffMember(t, ['league_manager']);
    scheduler = await staffMember(t, ['scheduler']);
    pitch = await seedPitchWithHalves(t.db, {
      organizationId: t.organizationId,
      facilityId: t.facilityId,
      name: 'Pitch 1',
    });
    season = await createSeasonFixture(t, {
      status: 'active',
      startsOn: '2027-01-10',
      endsOn: '2027-04-30',
    });
    divisionId = await createDivisionFixture(t, { seasonId: season.seasonId, name: 'Division 1' });
    entries = [];
    for (const name of ['Aces', 'Bolts', 'Comets', 'Dynamos', 'Eagles']) {
      const captain = await adultCustomer(t);
      const entry = await createTeamEntryFixture(t, {
        seasonId: season.seasonId,
        captainPersonId: captain.personId,
        teamName: name,
        divisionId,
      });
      entries.push(entry.teamEntryId);
    }
  });
  afterAll(async () => {
    await t.close();
  });

  const post = (path: string, actor: Actor, body: object) =>
    t.http.post(`/v1${path}`).set(actor.header).set('Idempotency-Key', key()).send(body);

  const specification = (overrides: object = {}) => ({
    name: 'Division 1 league phase',
    facilityId: t.facilityId,
    gamesPerTeam: 8,
    opponentFrequency: 2,
    startsOn: '2027-01-16',
    endsOn: '2027-04-10',
    blackouts: [{ start: '2027-02-13', end: '2027-02-14' }],
    minimumRestMinutes: 120,
    allowedStartTimes: [
      { weekday: 6, time: '09:00' },
      { weekday: 6, time: '11:00' },
      { weekday: 6, time: '13:00' },
    ],
    matchDurationMinutes: 60,
    requiredResourceIds: [pitch.pitchId],
    fairnessPreferences: [{ kind: 'home_away_balance', hard: false, weight: 2 }],
    ...overrides,
  });

  let specificationId: string;
  let runId: string;
  let draftId: string;

  it('SPK-FIX-001: the league manager defines a specification; resources must belong to the facility; captains cannot', async () => {
    const byCaptain = await post(
      `/divisions/${divisionId}/fixture-specifications`,
      await adultCustomer(t),
      specification(),
    );
    expect(byCaptain.status).toBe(403);
    const unknownResource = await post(
      `/divisions/${divisionId}/fixture-specifications`,
      leagueManager,
      specification({ requiredResourceIds: [newId()] }),
    );
    expect(unknownResource.status).toBe(400);
    const res = await post(
      `/divisions/${divisionId}/fixture-specifications`,
      leagueManager,
      specification(),
    );
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({
      divisionId,
      seasonId: season.seasonId,
      gamesPerTeam: 8,
      opponentFrequency: 2,
      byesAllowed: true,
      minimumRestMinutes: 120,
      matchDurationMinutes: 60,
      requiredResourceIds: [pitch.pitchId],
      fairnessPreferences: [{ kind: 'home_away_balance', hard: false, weight: 2 }],
    });
    expect(res.body.teamEntryIds).toHaveLength(5);
    specificationId = res.body.id;
    const read = await t.http
      .get(`/v1/fixture-specifications/${specificationId}`)
      .set(leagueManager.header);
    expect(read.status).toBe(200);
  });

  it('SPK-AT-010: five teams in a double round robin → 20 games and 10 byes (two per team), every game placed, obligations complete; the proposal is a scheduling draft, not a publication (SPK-FIX-005)', async () => {
    const res = await post(`/fixture-specifications/${specificationId}/generate`, leagueManager, {
      searchSettings: { maxCandidates: 20, timeLimitMs: 5000, seed: 3 },
    });
    expect(res.status).toBe(201);
    expect(['feasible', 'proven_optimal']).toContain(res.body.outcome);
    expect(res.body.completenessReport).toMatchObject({
      complete: true,
      expectedGames: 20,
      proposedGames: 20,
      scheduledGames: 20,
      issues: [],
      remainingObligations: [],
    });
    expect(res.body.completenessReport.byes).toHaveLength(5);
    expect(res.body.completenessReport.byes.every((b: { count: number }) => b.count === 2)).toBe(
      true,
    );
    expect(res.body.fixtureIds).toHaveLength(30);
    expect(res.body.scheduleDraftId).toEqual(expect.any(String));
    expect(res.body.ruleSetId).toBe(season.ruleSetId);
    expect(res.body.searchSettings).toEqual({ maxCandidates: 20, timeLimitMs: 5000, seed: 3 });
    expect(res.body.explanation.candidatesTried).toBeGreaterThan(0);
    runId = res.body.id;
    draftId = res.body.scheduleDraftId;

    const fixtures = await t.db
      .selectFrom('fixtures')
      .select(['id', 'status', 'away_entry_id', 'round', 'scheduling_event_id'])
      .where('division_id', '=', divisionId)
      .execute();
    expect(fixtures).toHaveLength(30);
    expect(
      fixtures.every((f) => f.status === 'unscheduled' && f.scheduling_event_id === null),
    ).toBe(true);
    expect(fixtures.filter((f) => f.away_entry_id === null)).toHaveLength(10);
    expect(new Set(fixtures.map((f) => f.round)).size).toBe(10);
    for (const game of res.body.proposal.games as Array<{ fixtureId: string | null }>) {
      expect(game.fixtureId).toEqual(expect.any(String));
    }

    const drafts = t.app.get(ScheduleDraftsService);
    const draft = await drafts.get(staffPrincipal(t.organizationId, ['scheduler']), draftId);
    expect(draft.status).toBe('editing');
    expect(draft.changes).toHaveLength(20);
    expect(
      draft.changes.every((c) => c.kind === 'create' && c.proposed.sourceType === 'fixture'),
    ).toBe(true);
    // no event holds space yet: suggestions remain drafts (SPK-FIX-005)
    const reservations = await t.db
      .selectFrom('reservations')
      .select('id')
      .where('organization_id', '=', t.organizationId)
      .execute();
    expect(reservations).toHaveLength(0);
    const operation = await t.db
      .selectFrom('operations')
      .select(['kind', 'status'])
      .where('id', '=', res.body.operationId)
      .executeTakeFirstOrThrow();
    expect(operation).toEqual({ kind: 'competition.generate_fixtures', status: 'succeeded' });
    const run = await t.http.get(`/v1/solver-runs/${runId}`).set(leagueManager.header);
    expect(run.status).toBe(200);
    expect(run.body.scheduleDraftId).toBe(draftId);
    // a second run would duplicate the obligations unless it is a dry run
    const again = await post(
      `/fixture-specifications/${specificationId}/generate`,
      leagueManager,
      {},
    );
    expect(again.status).toBe(409);
    const dry = await post(`/fixture-specifications/${specificationId}/generate`, leagueManager, {
      dryRun: true,
    });
    expect(dry.status).toBe(201);
    expect(dry.body.fixtureIds).toEqual([]);
    expect(dry.body.scheduleDraftId).toBeNull();
    expect(dry.body.dryRun).toBe(true);
  });

  it('SPK-FIX-005 / SPK-FIX-002: the scheduler publishes the draft with the normal command; the fixture obligation check reports the remaining unscheduled obligation with owner and deadline; fixtures sync to scheduled', async () => {
    // an extra obligation of the same season that the draft does not cover
    const extra = await createFixtureFixture(t, {
      seasonId: season.seasonId,
      divisionId,
      homeEntryId: entries[0] as string,
      awayEntryId: entries[1] as string,
      round: 99,
    });
    const drafts = t.app.get(ScheduleDraftsService);
    const schedulerPrincipal = staffPrincipal(t.organizationId, ['scheduler'], {
      personId: scheduler.personId,
    });
    const draft = await drafts.get(schedulerPrincipal, draftId);
    const publication = await drafts.publish(schedulerPrincipal, draftId, {
      expectedRevision: draft.revision,
    });
    expect(publication.eventIds).toHaveLength(20);
    // deadline: 7 days after the publication (proposed default), within the season
    expect(publication.summary.remainingObligations).toEqual([
      {
        code: 'unscheduled_fixtures',
        message: expect.stringContaining('1 fixture(s)'),
        owner: 'league_manager',
        deadline: '2026-10-30T12:00:00.000Z',
      },
    ]);
    // SPK-AT-010 step 5: the incomplete season is a follow-up owned by the league manager
    const incomplete = await t.db
      .selectFrom('operational_exceptions')
      .selectAll()
      .where('organization_id', '=', t.organizationId)
      .where('dedupe_key', '=', `incomplete_season:${season.seasonId}`)
      .executeTakeFirstOrThrow();
    expect(incomplete).toMatchObject({
      category: 'competition.incomplete_season',
      owner_queue: 'league_manager',
      status: 'open',
      affected_type: 'season',
      affected_id: season.seasonId,
    });
    expect(new Date(incomplete.deadline_at ?? 0).toISOString()).toBe('2026-10-30T12:00:00.000Z');
    const dispatcher = t.app.get(OutboxDispatcher);
    await dispatcher.runOnce(200);
    await dispatcher.runOnce(200);
    const fixtures = await t.db
      .selectFrom('fixtures')
      .select(['id', 'status', 'away_entry_id', 'scheduling_event_id', 'scheduled_start'])
      .where('division_id', '=', divisionId)
      .execute();
    const real = fixtures.filter((f) => f.away_entry_id !== null && f.id !== extra);
    expect(real).toHaveLength(20);
    expect(real.every((f) => f.status === 'scheduled' && f.scheduling_event_id !== null)).toBe(
      true,
    );
    expect(
      fixtures.filter((f) => f.away_entry_id === null).every((f) => f.status === 'unscheduled'),
    ).toBe(true);
    const events = await t.db
      .selectFrom('events')
      .select(['id', 'kind', 'source_type', 'source_id', 'status'])
      .where('facility_id', '=', t.facilityId)
      .where('source_type', '=', 'fixture')
      .execute();
    expect(events).toHaveLength(20);
    expect(events.every((e) => e.kind === 'game' && e.status === 'published')).toBe(true);
    expect(new Set(events.map((e) => e.source_id)).size).toBe(20);

    // publishing the last obligation leaves nothing unscheduled and resolves the follow-up
    const rest = await drafts.create(schedulerPrincipal, {
      facilityId: t.facilityId,
      name: 'Rescheduled obligation',
      changes: [
        {
          kind: 'create',
          proposed: {
            kind: 'game',
            title: 'Aces v Bolts (round 99)',
            scheduledStart: at('2027-04-17', '15:00'),
            scheduledEnd: at('2027-04-17', '16:00'),
            sourceType: 'fixture',
            sourceId: extra,
            commitments: [
              { partyType: 'team', partyId: entries[0] as string, role: 'home_team' },
              { partyType: 'team', partyId: entries[1] as string, role: 'away_team' },
            ],
          },
          resourceIds: [pitch.pitchId],
        },
      ],
    });
    const complete = await drafts.publish(schedulerPrincipal, rest.id, {
      expectedRevision: rest.revision,
    });
    expect(complete.summary.remainingObligations).toEqual([]);
    const resolved = await t.db
      .selectFrom('operational_exceptions')
      .select(['status', 'resolution'])
      .where('id', '=', incomplete.id)
      .executeTakeFirstOrThrow();
    expect(resolved.status).toBe('resolved');
  });

  it('SPK-FIX-001 / SPK-FIX-004: a specification error is a 422 naming the inconsistency, never an infeasible solver run', async () => {
    const runsBefore = await t.db
      .selectFrom('solver_runs')
      .select((eb) => eb.fn.countAll<number>().as('n'))
      .executeTakeFirstOrThrow();
    // five teams at frequency 1 play four games each, not five (SPK-AT-010 step 7)
    const inconsistent = await post(
      `/divisions/${divisionId}/fixture-specifications`,
      leagueManager,
      specification({ gamesPerTeam: 5, opponentFrequency: 1 }),
    );
    expect(inconsistent.status).toBe(400);
    expect(inconsistent.body).toMatchObject({
      code: 'VALIDATION_FAILED',
      details: { code: 'games_per_team_inconsistent', teams: 5, expectedGamesPerTeam: 4 },
    });
    const outside = await post(
      `/divisions/${divisionId}/fixture-specifications`,
      leagueManager,
      specification({ startsOn: '2027-01-02' }),
    );
    expect(outside.status).toBe(400);
    expect(outside.body.details.code).toBe('dates_outside_season');
    // coach or family convenience is a preference only when approved (SPK-FIX-003, DEC-049)
    const convenience = {
      kind: 'approved_convenience',
      hard: false,
      weight: 3,
      teamEntryId: entries[2],
      startTimes: [{ weekday: 6, time: '11:00' }],
    };
    const unapproved = await post(
      `/divisions/${divisionId}/fixture-specifications`,
      leagueManager,
      specification({ fairnessPreferences: [convenience] }),
    );
    expect(unapproved.status).toBe(400);
    expect(unapproved.body.details.code).toBe('convenience_not_approved');
    const approved = await post(
      `/divisions/${divisionId}/fixture-specifications`,
      leagueManager,
      specification({
        name: 'With approved convenience',
        fairnessPreferences: [
          { ...convenience, approvalReference: 'Program manager, coach availability form 12' },
        ],
      }),
    );
    expect(approved.status).toBe(201);
    const preview = await post(
      `/fixture-specifications/${approved.body.id}/generate`,
      leagueManager,
      { dryRun: true, searchSettings: { maxCandidates: 4, timeLimitMs: 5000, seed: 2 } },
    );
    expect(preview.status).toBe(201);
    expect(preview.body.explanation.preferenceScores).toEqual([
      expect.objectContaining({ kind: 'approved_convenience', hard: false, weight: 3 }),
    ]);
    // a division without approved entries: the specification is accepted, generation refuses
    const empty = await createDivisionFixture(t, { seasonId: season.seasonId, name: 'Empty' });
    const emptySpec = await post(
      `/divisions/${empty}/fixture-specifications`,
      leagueManager,
      specification({ name: 'Nobody yet' }),
    );
    expect(emptySpec.status).toBe(201);
    const refused = await post(
      `/fixture-specifications/${emptySpec.body.id}/generate`,
      leagueManager,
      { dryRun: true },
    );
    expect(refused.status).toBe(400);
    expect(refused.body.details.code).toBe('not_enough_teams');
    const runsAfter = await t.db
      .selectFrom('solver_runs')
      .select((eb) => eb.fn.countAll<number>().as('n'))
      .executeTakeFirstOrThrow();
    // only the approved-convenience preview was recorded
    expect(Number(runsAfter.n)).toBe(Number(runsBefore.n) + 1);
  });

  it('SPK-FIX-002: a published game that names no live fixture fails the publication as a blocking obligation', async () => {
    const drafts = t.app.get(ScheduleDraftsService);
    const schedulerPrincipal = staffPrincipal(t.organizationId, ['scheduler']);
    const ghost = await drafts.create(schedulerPrincipal, {
      facilityId: t.facilityId,
      name: 'Ghost game',
      changes: [
        {
          kind: 'create',
          proposed: {
            kind: 'game',
            title: 'Ghost v Nobody',
            scheduledStart: at('2027-04-24', '09:00'),
            scheduledEnd: at('2027-04-24', '10:00'),
            sourceType: 'fixture',
            sourceId: newId(),
          },
          resourceIds: [pitch.pitchId],
        },
      ],
    });
    await expect(
      drafts.publish(schedulerPrincipal, ghost.id, { expectedRevision: ghost.revision }),
    ).rejects.toMatchObject({
      code: 'VALIDATION_FAILED',
      details: {
        obligations: [expect.objectContaining({ code: 'unknown_fixture', blocking: true })],
      },
    });
  });

  it('SPK-AT-011: conflicting hard fairness preferences give no_proposal_within_limit with the conflict explained; infeasibility and optimality are never claimed falsely; a dry run materializes nothing', async () => {
    const division2 = await createDivisionFixture(t, {
      seasonId: season.seasonId,
      name: 'Division 2',
    });
    const teams: string[] = [];
    for (const name of ['Foxes', 'Giants', 'Hawks', 'Ibex']) {
      const captain = await adultCustomer(t);
      const entry = await createTeamEntryFixture(t, {
        seasonId: season.seasonId,
        captainPersonId: captain.personId,
        teamName: name,
        divisionId: division2,
      });
      teams.push(entry.teamEntryId);
    }
    teams.sort();
    // a field of its own: the published games of Division 1 already hold Pitch 1
    const pitch2 = await seedPitchWithHalves(t.db, {
      organizationId: t.organizationId,
      facilityId: t.facilityId,
      name: 'Pitch 2',
    });
    const spec = await post(
      `/divisions/${division2}/fixture-specifications`,
      leagueManager,
      specification({
        name: 'Division 2 with conflicting hard preferences',
        requiredResourceIds: [pitch2.pitchId],
        gamesPerTeam: 3,
        opponentFrequency: 1,
        startsOn: '2027-01-16',
        endsOn: '2027-02-13',
        blackouts: [],
        minimumRestMinutes: 0,
        allowedStartTimes: [
          { weekday: 6, time: '09:00' },
          { weekday: 6, time: '10:00' },
          { weekday: 6, time: '11:00' },
        ],
        fairnessPreferences: [
          { kind: 'no_consecutive_games', hard: true, weight: 1 },
          ...teams.slice(0, 3).map((teamEntryId) => ({
            kind: 'preferred_availability',
            hard: true,
            weight: 1,
            teamEntryId,
            startTimes: [{ weekday: 6, time: '09:00' }],
          })),
        ],
      }),
    );
    expect(spec.status).toBe(201);
    const run = await post(`/fixture-specifications/${spec.body.id}/generate`, leagueManager, {
      searchSettings: { maxCandidates: 8, timeLimitMs: 5000, seed: 1 },
      dryRun: true,
    });
    expect(run.status).toBe(201);
    expect(run.body.outcome).toBe('no_proposal_within_limit');
    expect(run.body.explanation.candidatesTried).toBe(8);
    expect(run.body.explanation.summary).toMatch(/Infeasibility is not proven/);
    expect(run.body.explanation.summary).toMatch(/preferred availability|could not be placed/);
    expect(run.body.completenessReport.complete).toBe(false);
    expect(run.body.completenessReport.remainingObligations[0]).toMatchObject({
      code: 'unscheduled_games',
      owner: 'league_manager',
      deadline: '2026-10-30T12:00:00.000Z',
    });
    expect(
      run.body.explanation.preferenceScores.map((s: { kind: string; hard: boolean }) => s.hard),
    ).toEqual([true, true, true, true]);
    const fixtures = await t.db
      .selectFrom('fixtures')
      .select('id')
      .where('division_id', '=', division2)
      .execute();
    expect(fixtures).toHaveLength(0);
    // a provable shortage is reported as such, with no proposal
    const short = await post(
      `/divisions/${division2}/fixture-specifications`,
      leagueManager,
      specification({
        name: 'No slots',
        gamesPerTeam: 3,
        opponentFrequency: 1,
        startsOn: '2027-01-18',
        endsOn: '2027-01-22',
        blackouts: [],
      }),
    );
    const infeasible = await post(
      `/fixture-specifications/${short.body.id}/generate`,
      leagueManager,
      {
        dryRun: true,
      },
    );
    expect(infeasible.status).toBe(201);
    expect(infeasible.body.outcome).toBe('proven_infeasible');
    expect(infeasible.body.proposal).toBeNull();
    expect(infeasible.body.explanation.stoppedBy).toBe('proof');
  });

  async function divisionWithTeams(name: string, count: number): Promise<string> {
    const id = await createDivisionFixture(t, { seasonId: season.seasonId, name });
    for (let i = 0; i < count; i += 1) {
      const captain = await adultCustomer(t);
      await createTeamEntryFixture(t, {
        seasonId: season.seasonId,
        captainPersonId: captain.personId,
        teamName: `${name} team ${i + 1}`,
        divisionId: id,
      });
    }
    return id;
  }

  it('SPK-FIX-003 / SPK-FIX-004 / SPK-AT-011: a real run whose best proposal breaks a hard constraint creates no fixtures and opens no scheduling draft', async () => {
    const division = await divisionWithTeams('Division hard rest', 6);
    // a field of its own: the published games of Division 1 already hold Pitch 1
    const pitchRest = await seedPitchWithHalves(t.db, {
      organizationId: t.organizationId,
      facilityId: t.facilityId,
      name: 'Pitch hard rest',
    });
    const spec = await post(
      `/divisions/${division}/fixture-specifications`,
      leagueManager,
      specification({
        name: 'Hard rest distribution',
        requiredResourceIds: [pitchRest.pitchId],
        gamesPerTeam: 10,
        opponentFrequency: 2,
        startsOn: '2027-01-16',
        endsOn: '2027-04-30',
        blackouts: [],
        minimumRestMinutes: 0,
        fairnessPreferences: [{ kind: 'rest_distribution', hard: true, weight: 1 }],
      }),
    );
    expect(spec.status).toBe(201);
    const draftsBefore = await t.db
      .selectFrom('schedule_drafts')
      .select((eb) => eb.fn.countAll<number>().as('n'))
      .executeTakeFirstOrThrow();
    const run = await post(`/fixture-specifications/${spec.body.id}/generate`, leagueManager, {
      searchSettings: { maxCandidates: 10, timeLimitMs: 5000, seed: 1 },
    });
    expect(run.status).toBe(201);
    expect(run.body.dryRun).toBe(false);
    expect(run.body.outcome).toBe('no_proposal_within_limit');
    expect(
      run.body.explanation.hardViolations.map((v: { constraint: string }) => v.constraint),
    ).toContain('rest_distribution');
    // the proposal is kept for explanation only
    expect(run.body.proposal.games.length).toBeGreaterThan(0);
    expect(run.body.fixtureIds).toEqual([]);
    expect(run.body.scheduleDraftId).toBeNull();
    const fixtures = await t.db
      .selectFrom('fixtures')
      .select('id')
      .where('division_id', '=', division)
      .execute();
    expect(fixtures).toHaveLength(0);
    const draftsAfter = await t.db
      .selectFrom('schedule_drafts')
      .select((eb) => eb.fn.countAll<number>().as('n'))
      .executeTakeFirstOrThrow();
    expect(Number(draftsAfter.n)).toBe(Number(draftsBefore.n));
    // relaxing the constraint and generating again is not blocked by leftover obligations
    const relaxed = await post(
      `/divisions/${division}/fixture-specifications`,
      leagueManager,
      specification({
        name: 'Relaxed rest distribution',
        requiredResourceIds: [pitchRest.pitchId],
        gamesPerTeam: 10,
        opponentFrequency: 2,
        startsOn: '2027-01-16',
        endsOn: '2027-04-30',
        blackouts: [],
        minimumRestMinutes: 0,
        fairnessPreferences: [{ kind: 'rest_distribution', hard: false, weight: 1 }],
      }),
    );
    const again = await post(`/fixture-specifications/${relaxed.body.id}/generate`, leagueManager, {
      dryRun: true,
    });
    expect(again.status).toBe(201);
  });

  it('SPK-FIX-004 / SPK-AT-011: hourly start times with the pitch’s cleanup turnover never double-book it: the run that claims optimality publishes without an overlap', async () => {
    const pitch3 = await seedPitchWithHalves(t.db, {
      organizationId: t.organizationId,
      facilityId: t.facilityId,
      name: 'Pitch 3',
    });
    const division = await divisionWithTeams('Division hourly', 4);
    const spec = await post(
      `/divisions/${division}/fixture-specifications`,
      leagueManager,
      specification({
        name: 'Hourly Sundays',
        gamesPerTeam: 3,
        opponentFrequency: 1,
        startsOn: '2027-01-17',
        endsOn: '2027-02-28',
        blackouts: [],
        minimumRestMinutes: 0,
        allowedStartTimes: [
          { weekday: 0, time: '09:00' },
          { weekday: 0, time: '10:00' },
          { weekday: 0, time: '11:00' },
        ],
        matchDurationMinutes: 60,
        requiredResourceIds: [pitch3.pitchId],
        fairnessPreferences: [],
      }),
    );
    expect(spec.status).toBe(201);
    const run = await post(`/fixture-specifications/${spec.body.id}/generate`, leagueManager, {
      searchSettings: { maxCandidates: 4, timeLimitMs: 5000, seed: 5 },
    });
    expect(run.status).toBe(201);
    expect(run.body.outcome).toBe('proven_optimal');
    expect(run.body.completenessReport.complete).toBe(true);
    const drafts = t.app.get(ScheduleDraftsService);
    const schedulerPrincipal = staffPrincipal(t.organizationId, ['scheduler'], {
      personId: scheduler.personId,
    });
    const draft = await drafts.get(schedulerPrincipal, run.body.scheduleDraftId);
    expect(draft.changes).toHaveLength(6);
    const publication = await drafts.publish(schedulerPrincipal, draft.id, {
      expectedRevision: draft.revision,
    });
    expect(publication.eventIds).toHaveLength(6);
  });

  it('SPK-FIX-002 / §4.7: two specifications of one division generated at once create one fixture set; the other run is refused', async () => {
    // Several attempts: on PostgreSQL (TEST_DATABASE_URL) the two runs truly overlap.
    for (let attempt = 0; attempt < 4; attempt += 1) {
      const division = await divisionWithTeams(`Division race ${attempt}`, 4);
      const racePitch = await seedPitchWithHalves(t.db, {
        organizationId: t.organizationId,
        facilityId: t.facilityId,
        name: `Pitch race ${attempt}`,
      });
      const specs: string[] = [];
      for (const name of ['Race A', 'Race B']) {
        const created = await post(
          `/divisions/${division}/fixture-specifications`,
          leagueManager,
          specification({
            name,
            gamesPerTeam: 3,
            opponentFrequency: 1,
            blackouts: [],
            fairnessPreferences: [],
            requiredResourceIds: [racePitch.pitchId],
          }),
        );
        expect(created.status).toBe(201);
        specs.push(created.body.id);
      }
      const runs = await Promise.all(
        specs.map((id) =>
          post(`/fixture-specifications/${id}/generate`, leagueManager, {
            searchSettings: { maxCandidates: 2, timeLimitMs: 5000, seed: 1 },
          }),
        ),
      );
      expect(runs.map((r) => r.status).sort()).toEqual([201, 409]);
      expect(runs.find((r) => r.status === 409)?.body.code).toBe('RESOURCE_CONFLICT');
      const fixtures = await t.db
        .selectFrom('fixtures')
        .select(['home_entry_id', 'away_entry_id'])
        .where('division_id', '=', division)
        .execute();
      expect(fixtures).toHaveLength(6);
      const pairings = fixtures.map((f) => [f.home_entry_id, f.away_entry_id].sort().join('|'));
      expect(new Set(pairings).size).toBe(6);
    }
  });

  it('R2-TENANCY-INPUT-02 / SPK-COMMS-005: proposed games between teams with 200-character names carry titles within the scheduling title limit', async () => {
    const longPitch = await seedPitchWithHalves(t.db, {
      organizationId: t.organizationId,
      facilityId: t.facilityId,
      name: 'Pitch long names',
    });
    const division = await createDivisionFixture(t, {
      seasonId: season.seasonId,
      name: 'Division long names',
    });
    for (const letter of ['H', 'A']) {
      const captain = await adultCustomer(t);
      await createTeamEntryFixture(t, {
        seasonId: season.seasonId,
        captainPersonId: captain.personId,
        teamName: letter.repeat(200),
        divisionId: division,
      });
    }
    const spec = await post(
      `/divisions/${division}/fixture-specifications`,
      leagueManager,
      specification({
        name: 'Long names',
        gamesPerTeam: 1,
        opponentFrequency: 1,
        blackouts: [],
        fairnessPreferences: [],
        requiredResourceIds: [longPitch.pitchId],
      }),
    );
    expect(spec.status).toBe(201);
    const run = await post(`/fixture-specifications/${spec.body.id}/generate`, leagueManager, {
      searchSettings: { maxCandidates: 2, timeLimitMs: 5000, seed: 1 },
    });
    expect(run.status).toBe(201);
    expect(run.body.scheduleDraftId).toEqual(expect.any(String));
    const draft = await t.app
      .get(ScheduleDraftsService)
      .get(staffPrincipal(t.organizationId, ['scheduler']), run.body.scheduleDraftId);
    expect(draft.changes).toHaveLength(1);
    const title = draft.changes[0]?.proposed?.title ?? '';
    expect(title.length).toBeLessThanOrEqual(200);
    expect(title).toMatch(/^[HA]+… v [HA]+…$/);
  });
  describe('R4-REPLAY-IDEMPOTENCY-01 (§4.12, §4.7 invariant 12, SPK-FIX-005): an interrupted generation leaves nothing half done', () => {
    const generationOperations = async (specificationId: string) =>
      (
        await t.db
          .selectFrom('operations')
          .select(['id', 'status', 'input', 'error'])
          .where('organization_id', '=', t.organizationId)
          .where('kind', '=', 'competition.generate_fixtures')
          .execute()
      ).filter(
        (op) =>
          (op.input as { specificationId?: string } | null)?.specificationId === specificationId,
      );

    const interruptedSpecification = async (name: string) => {
      const division = await divisionWithTeams(name, 4);
      // A field of its own: the open drafts of the other divisions here are planned around.
      const own = await seedPitchWithHalves(t.db, {
        organizationId: t.organizationId,
        facilityId: t.facilityId,
        name: `Pitch ${name}`,
      });
      const spec = await post(
        `/divisions/${division}/fixture-specifications`,
        leagueManager,
        specification({
          name,
          gamesPerTeam: 3,
          opponentFrequency: 1,
          blackouts: [],
          fairnessPreferences: [],
          requiredResourceIds: [own.pitchId],
        }),
      );
      expect(spec.status).toBe(201);
      return { division, specificationId: spec.body.id as string };
    };

    const leftovers = async (division: string, specificationId: string, draftName: string) => ({
      fixtures: await t.db
        .selectFrom('fixtures')
        .select('id')
        .where('division_id', '=', division)
        .execute(),
      runs: await t.db
        .selectFrom('solver_runs')
        .select('id')
        .where('specification_id', '=', specificationId)
        .execute(),
      drafts: await t.db
        .selectFrom('schedule_drafts')
        .select('id')
        .where('organization_id', '=', t.organizationId)
        .where('name', '=', draftName)
        .execute(),
    });

    it('a process stop before the scheduling draft commits leaves no fixture without a draft; the operation ends failed and a rerun opens the draft', async () => {
      const { division, specificationId } = await interruptedSpecification('Division interrupted');
      const drafts = t.app.get(ScheduleDraftsService);
      const stop = vi
        .spyOn(drafts, 'create')
        .mockRejectedValueOnce(new Error('process stopped before the draft committed'));
      const interrupted = await post(
        `/fixture-specifications/${specificationId}/generate`,
        leagueManager,
        {
          searchSettings: { maxCandidates: 2, timeLimitMs: 5000, seed: 1 },
          draftName: 'Interrupted before draft',
        },
      );
      stop.mockRestore();
      expect(interrupted.status).toBe(500);
      expect(await leftovers(division, specificationId, 'Interrupted before draft')).toEqual({
        fixtures: [],
        runs: [],
        drafts: [],
      });
      const [failed, ...others] = await generationOperations(specificationId);
      expect(others).toEqual([]);
      expect(failed).toMatchObject({ status: 'failed', error: { code: 'INTERNAL_ERROR' } });
      // The stored error names the operation that records the real outcome (§4.9).
      expect(interrupted.body.details).toMatchObject({ operationId: failed?.id });

      // Nothing of the interrupted run blocks the next one ("the division already has fixtures").
      const rerun = await post(
        `/fixture-specifications/${specificationId}/generate`,
        leagueManager,
        {
          searchSettings: { maxCandidates: 2, timeLimitMs: 5000, seed: 1 },
          draftName: 'Rerun after interruption',
        },
      );
      expect(rerun.status).toBe(201);
      expect(rerun.body.scheduleDraftId).toEqual(expect.any(String));
      expect(rerun.body.fixtureIds).toHaveLength(6);
      const after = await leftovers(division, specificationId, 'Rerun after interruption');
      expect(after.fixtures).toHaveLength(6);
      expect(after.runs.map((r) => r.id)).toEqual([rerun.body.id]);
      expect(after.drafts.map((d) => d.id)).toEqual([rerun.body.scheduleDraftId]);
      const statuses = (await generationOperations(specificationId)).map((op) => op.status).sort();
      expect(statuses).toEqual(['failed', 'succeeded']);
    });

    it('a failure after the draft opened rolls the draft back with the fixtures, so no draft exists that its run does not name, and no operation stays running', async () => {
      const { division, specificationId } =
        await interruptedSpecification('Division settle failure');
      const operations = t.app.get(OperationsService);
      const fail = vi
        .spyOn(operations, 'transition')
        .mockRejectedValueOnce(new Error('connection lost while settling the operation'));
      const interrupted = await post(
        `/fixture-specifications/${specificationId}/generate`,
        leagueManager,
        {
          searchSettings: { maxCandidates: 2, timeLimitMs: 5000, seed: 1 },
          draftName: 'Interrupted after draft',
        },
      );
      fail.mockRestore();
      expect(interrupted.status).toBe(500);
      expect(await leftovers(division, specificationId, 'Interrupted after draft')).toEqual({
        fixtures: [],
        runs: [],
        drafts: [],
      });
      expect((await generationOperations(specificationId)).map((op) => op.status)).toEqual([
        'failed',
      ]);
      // The specification is not held by an orphaned open draft (SPECIFICATION_IN_USE).
      const edit = await t.http
        .patch(`/v1/fixture-specifications/${specificationId}`)
        .set(leagueManager.header)
        .set('Idempotency-Key', key())
        .send({ expectedRevision: 1, name: 'Division settle failure, renamed' });
      expect(edit.status).toBe(200);
      const rerun = await post(
        `/fixture-specifications/${specificationId}/generate`,
        leagueManager,
        {
          searchSettings: { maxCandidates: 2, timeLimitMs: 5000, seed: 1 },
        },
      );
      expect(rerun.status).toBe(201);
      expect(rerun.body.scheduleDraftId).toEqual(expect.any(String));
    });

    it('a refused draft step (no draft authority) rolls the run back and records the refusal on a failed operation', async () => {
      const { division, specificationId } =
        await interruptedSpecification('Division draft refused');
      const drafts = t.app.get(ScheduleDraftsService);
      const refuse = vi.spyOn(drafts, 'create').mockImplementationOnce(async () => {
        throw errors.accessDenied();
      });
      const refused = await post(
        `/fixture-specifications/${specificationId}/generate`,
        leagueManager,
        {
          searchSettings: { maxCandidates: 2, timeLimitMs: 5000, seed: 1 },
          draftName: 'Refused draft',
        },
      );
      refuse.mockRestore();
      expect(refused.status).toBe(403);
      expect(await leftovers(division, specificationId, 'Refused draft')).toEqual({
        fixtures: [],
        runs: [],
        drafts: [],
      });
      const [failed, ...others] = await generationOperations(specificationId);
      expect(others).toEqual([]);
      expect(failed).toMatchObject({ status: 'failed', error: { code: 'ACCESS_DENIED' } });
    });
  });
});
