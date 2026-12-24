import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestApp, staffPrincipal, type TestApp } from '../../../testing';
import {
  createDivisionFixture,
  createSeasonFixture,
  createTeamEntryFixture,
} from '../../competition';
import { ReportingModule } from '../../reporting';
import { ScheduleDraftsService, seedPitchWithHalves, type PitchFixture } from '../../scheduling';
import { WorkforceModule } from '../workforce.module';
import {
  adultCustomer,
  CLOCK_START,
  CONFIGURED_POLICY_ENV,
  drainOutbox,
  key,
  post,
  staffMember,
  withPersonDirectoryDouble,
  type Actor,
  type ScheduledFixture,
} from './support';

const SEARCH = { maxCandidates: 4, timeLimitMs: 5000, seed: 1 };

describe('the officials a schedule plan asks for on each game (SPK-STAFF-002, SPK-FIX-001, SPK-READY-001)', () => {
  let t: TestApp;
  let leagueManager: Actor;
  let official: Actor;
  let pitch: PitchFixture;
  let seasonId: string;
  let drafts: ScheduleDraftsService;
  let scheduler: ReturnType<typeof staffPrincipal>;

  beforeAll(async () => {
    t = await createTestApp({
      imports: [WorkforceModule, ReportingModule],
      principalResolver: 'module',
      clockStart: CLOCK_START,
      env: CONFIGURED_POLICY_ENV,
      configure: withPersonDirectoryDouble,
    });
    leagueManager = await staffMember(t, ['league_manager']);
    official = await staffMember(t, ['official']);
    pitch = await seedPitchWithHalves(t.db, {
      organizationId: t.organizationId,
      facilityId: t.facilityId,
      name: 'Field 1',
    });
    const season = await createSeasonFixture(t, {
      name: 'Spring',
      status: 'active',
      startsOn: '2027-01-10',
      endsOn: '2027-04-30',
    });
    seasonId = season.seasonId;
    drafts = t.app.get(ScheduleDraftsService);
    scheduler = staffPrincipal(t.organizationId, ['scheduler'], {
      personId: (await staffMember(t, ['scheduler'])).personId,
    });
  });
  afterAll(async () => {
    await t.close();
  });

  const get = (path: string, query: object = {}) =>
    t.http.get(`/v1${path}`).set(leagueManager.header).query(query);
  const patch = (path: string, body: object) =>
    t.http.patch(`/v1${path}`).set(leagueManager.header).set('Idempotency-Key', key()).send(body);
  const requirements = async (fixtureId: string) => {
    const res = await get('/assignment-requirements', {
      targetType: 'fixture',
      targetId: fixtureId,
    });
    expect(res.status).toBe(200);
    return res.body as Array<{
      id: string;
      kind: string;
      role: string;
      requiredCount: number;
      mustBeAccepted: boolean;
      revision: number;
    }>;
  };

  /** Two teams playing each other twice, generated and published; the games in play order. */
  async function publishedGames(
    name: string,
    startsOn: string,
    officialsPerGame: number | undefined,
  ): Promise<Array<Pick<ScheduledFixture, 'fixtureId' | 'start'> & { revision: number }>> {
    const divisionId = await createDivisionFixture(t, { seasonId, name });
    for (const team of ['A', 'B']) {
      await createTeamEntryFixture(t, {
        seasonId,
        captainPersonId: (await adultCustomer(t)).personId,
        teamName: `${name} ${team}`,
        divisionId,
      });
    }
    const spec = await post(
      t,
      `/v1/divisions/${divisionId}/fixture-specifications`,
      leagueManager,
      {
        name: 'League phase',
        facilityId: t.facilityId,
        gamesPerTeam: 2,
        opponentFrequency: 2,
        startsOn,
        endsOn: '2027-03-27',
        blackouts: [],
        minimumRestMinutes: 0,
        allowedStartTimes: [
          { weekday: 6, time: '10:00' },
          { weekday: 6, time: '13:00' },
        ],
        matchDurationMinutes: 60,
        requiredResourceIds: [pitch.pitchId],
        fairnessPreferences: [],
        ...(officialsPerGame === undefined ? {} : { officialsPerGame }),
      },
    );
    expect(spec.status, JSON.stringify(spec.body)).toBe(201);
    const run = await post(
      t,
      `/v1/fixture-specifications/${spec.body.id}/generate`,
      leagueManager,
      { searchSettings: SEARCH },
    );
    expect(run.status, JSON.stringify(run.body)).toBe(201);
    const draft = await drafts.get(scheduler, run.body.scheduleDraftId);
    await drafts.publish(scheduler, draft.id, { expectedRevision: draft.revision });
    await drainOutbox(t);
    const rows = await t.db
      .selectFrom('fixtures')
      .select(['id', 'status', 'revision', 'scheduled_start'])
      .where('division_id', '=', divisionId)
      .orderBy('scheduled_start')
      .execute();
    expect(rows.map((r) => r.status)).toEqual(['scheduled', 'scheduled']);
    return rows.map((r) => ({
      fixtureId: r.id,
      start: new Date(r.scheduled_start as Date).toISOString(),
      revision: r.revision,
    }));
  }

  const refereeCheck = async (fixtureId: string): Promise<string | undefined> => {
    const res = await get(`/fixtures/${fixtureId}/readiness`);
    expect(res.status).toBe(200);
    return (res.body.checks as Array<{ name: string; status: string }>).find(
      (c) => c.name === 'workforce.required_officials',
    )?.status;
  };
  /** Referees the facility's operating report counts as missing on the day (MET-017 rows). */
  const missing = async (day: string) => {
    const res = await get('/reports/uncovered-assignments', {
      facilityId: t.facilityId,
      from: day,
      to: day,
    });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    return (res.body.rows as Array<{ targetId: string; uncovered: number }>).filter(
      (r) => r.uncovered > 0,
    );
  };

  it('SPK-STAFF-002: every published game of the plan asks for its referees, once, and is not ready until they accept', async () => {
    const [first, second] = await publishedGames('Refereed', '2027-01-23', 1);
    for (const game of [first!, second!]) {
      expect(await requirements(game.fixtureId)).toMatchObject([
        { kind: 'official', role: 'referee', requiredCount: 1, mustBeAccepted: true },
      ]);
      expect(await refereeCheck(game.fixtureId)).toBe('blocked');
      // The open shift stands in the list the staff week reads.
      expect((await missing(game.start.slice(0, 10))).map((r) => r.targetId)).toContain(
        game.fixtureId,
      );
    }

    // Every change delivered again adds nothing.
    await t.db
      .updateTable('outbox_events')
      .set({ status: 'pending', locked_until: null, dispatched_at: null })
      .where('event_type', '=', 'competition.fixture_changed')
      .execute();
    await drainOutbox(t);
    expect(await requirements(first!.fixtureId)).toHaveLength(1);

    const offered = await post(t, '/v1/assignments', leagueManager, {
      targetType: 'fixture',
      targetId: first!.fixtureId,
      kind: 'official',
      role: 'referee',
      personId: official.personId,
      offer: true,
    });
    expect(offered.status, JSON.stringify(offered.body)).toBe(201);
    expect(await refereeCheck(first!.fixtureId)).toBe('blocked');
    const accepted = await post(
      t,
      `/v1/assignments/${offered.body.assignment.id}/accept`,
      official,
      {},
    );
    expect(accepted.status, JSON.stringify(accepted.body)).toBe(200);
    expect(await refereeCheck(first!.fixtureId)).toBe('ready');
    expect((await missing(first!.start.slice(0, 10))).map((r) => r.targetId)).not.toContain(
      first!.fixtureId,
    );
  });

  it('SPK-STAFF-002: what staff changed stays as they left it, through a move and a postponement', async () => {
    const [game] = await publishedGames('Changed by hand', '2027-02-06', 1);
    const [declared] = await requirements(game!.fixtureId);
    const two = await patch(`/assignment-requirements/${declared!.id}`, {
      requiredCount: 2,
      expectedRevision: declared!.revision,
      reason: 'A final needs two',
    });
    expect(two.status, JSON.stringify(two.body)).toBe(200);
    const postponed = await patch(`/fixtures/${game!.fixtureId}`, {
      action: 'postpone',
      expectedRevision: game!.revision,
      reason: 'Rain',
    });
    expect(postponed.status, JSON.stringify(postponed.body)).toBe(200);
    await drainOutbox(t);
    const fixture = await get(`/fixtures/${game!.fixtureId}`);
    const again = await patch(`/fixtures/${game!.fixtureId}`, {
      action: 'schedule',
      expectedRevision: fixture.body.revision,
      schedule: {
        facilityId: t.facilityId,
        resourceIds: [pitch.pitchId],
        scheduledStart: '2027-03-03T03:00:00.000Z',
        scheduledEnd: '2027-03-03T04:00:00.000Z',
      },
    });
    expect(again.status, JSON.stringify(again.body)).toBe(200);
    await drainOutbox(t);
    expect(await requirements(game!.fixtureId)).toMatchObject([
      { id: declared!.id, requiredCount: 2 },
    ]);
  });

  it('SPK-STAFF-002: calling a game off retires the requirement the plan made, and leaves one staff declared', async () => {
    const [planned, other] = await publishedGames('Called off', '2027-02-20', 2);
    expect(await requirements(planned!.fixtureId)).toMatchObject([{ requiredCount: 2 }]);
    const scorer = await post(t, '/v1/assignment-requirements', leagueManager, {
      targetType: 'fixture',
      targetId: planned!.fixtureId,
      kind: 'official',
      role: 'scorer',
      requiredCount: 1,
    });
    expect(scorer.status, JSON.stringify(scorer.body)).toBe(201);
    const canceled = await patch(`/fixtures/${planned!.fixtureId}`, {
      action: 'cancel',
      expectedRevision: planned!.revision,
      reason: 'Team withdrew',
    });
    expect(canceled.status, JSON.stringify(canceled.body)).toBe(200);
    await drainOutbox(t);
    expect((await requirements(planned!.fixtureId)).map((r) => r.role)).toEqual(['scorer']);
    const retired = await t.db
      .selectFrom('assignment_requirements')
      .select(['retired_reason', 'required_count'])
      .where('target_id', '=', planned!.fixtureId)
      .where('role', '=', 'referee')
      .executeTakeFirstOrThrow();
    expect(retired).toEqual({ retired_reason: 'The game was called off.', required_count: 2 });
    expect(await requirements(other!.fixtureId)).toHaveLength(1);
  });

  it('SPK-READY-001: a game that needs no referee reads ready: by the plan, or by staff for one game', async () => {
    const [planned] = await publishedGames('Unrefereed', '2027-01-30', 0);
    expect(await requirements(planned!.fixtureId)).toMatchObject([
      { role: 'referee', requiredCount: 0 },
    ]);
    expect(await refereeCheck(planned!.fixtureId)).toBe('ready');
    expect((await missing(planned!.start.slice(0, 10))).map((r) => r.targetId)).not.toContain(
      planned!.fixtureId,
    );

    const [one] = await publishedGames('One friendly', '2027-02-13', 1);
    const [declared] = await requirements(one!.fixtureId);
    expect(await refereeCheck(one!.fixtureId)).toBe('blocked');
    const none = await patch(`/assignment-requirements/${declared!.id}`, {
      requiredCount: 0,
      expectedRevision: declared!.revision,
      reason: 'A friendly without a referee',
    });
    expect(none.status, JSON.stringify(none.body)).toBe(200);
    expect(await refereeCheck(one!.fixtureId)).toBe('ready');
    const negative = await patch(`/assignment-requirements/${declared!.id}`, {
      requiredCount: -1,
      expectedRevision: none.body.revision,
    });
    expect(negative.status).toBe(400);
  });

  it('SPK-STAFF-002: a game added by hand, or added as a replay, asks for as many referees as the plan of its division', async () => {
    await publishedGames('Other division', '2027-03-13', 3);
    const [game] = await publishedGames('By hand', '2027-02-27', 2);
    // a division without a plan of its own takes the season's latest
    const unplanned = await createDivisionFixture(t, { seasonId, name: 'No plan' });
    const teams: string[] = [];
    for (const team of ['X', 'Y']) {
      const { teamEntryId } = await createTeamEntryFixture(t, {
        seasonId,
        captainPersonId: (await adultCustomer(t)).personId,
        teamName: `No plan ${team}`,
        divisionId: unplanned,
      });
      teams.push(teamEntryId);
    }
    const first = await t.db
      .selectFrom('fixtures')
      .select(['division_id', 'home_entry_id', 'away_entry_id'])
      .where('id', '=', game!.fixtureId)
      .executeTakeFirstOrThrow();
    const add = async (
      divisionId: string,
      home: string,
      away: string,
      start: string,
      replayOfFixtureId?: string,
    ) => {
      const res = await post(t, '/v1/fixtures', leagueManager, {
        seasonId,
        divisionId,
        homeEntryId: home,
        awayEntryId: away,
        ...(replayOfFixtureId ? { replayOfFixtureId } : {}),
        schedule: {
          facilityId: t.facilityId,
          resourceIds: [pitch.pitchId],
          scheduledStart: start,
          scheduledEnd: new Date(Date.parse(start) + 3_600_000).toISOString(),
        },
      });
      expect(res.status, JSON.stringify(res.body)).toBe(201);
      await drainOutbox(t);
      return requirements(res.body.fixture.id as string);
    };
    expect(
      await add(
        first.division_id!,
        first.home_entry_id,
        first.away_entry_id!,
        '2027-04-07T02:00:00.000Z',
      ),
    ).toMatchObject([{ role: 'referee', requiredCount: 2, mustBeAccepted: true }]);
    await t.db
      .updateTable('fixtures')
      .set({ status: 'played' })
      .where('id', '=', game!.fixtureId)
      .execute();
    expect(
      await add(
        first.division_id!,
        first.away_entry_id!,
        first.home_entry_id,
        '2027-04-09T02:00:00.000Z',
        game!.fixtureId,
      ),
    ).toMatchObject([{ role: 'referee', requiredCount: 2 }]);
    expect(await add(unplanned, teams[0]!, teams[1]!, '2027-04-08T02:00:00.000Z')).toMatchObject([
      { requiredCount: 2 },
    ]);
  });

  it('SPK-STAFF-002: a plan without a number asks for nobody', async () => {
    const [game] = await publishedGames('No officials named', '2027-03-06', undefined);
    expect(await requirements(game!.fixtureId)).toEqual([]);
  });
});
