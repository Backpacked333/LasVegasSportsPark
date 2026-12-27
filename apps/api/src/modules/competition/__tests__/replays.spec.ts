import { isCheckViolation, isForeignKeyViolation, isUniqueViolation } from '@sportspark/db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { TestApp } from '../../../testing';
import { at, seedPitchWithHalves, type PitchFixture } from '../../scheduling';
import {
  createDivisionFixture,
  createSeasonFixture,
  createTeamEntryFixture,
  type SeasonFixture,
} from '../testing/competition-fixtures';
import {
  adultCustomer,
  atKickoff,
  competitionTestApp,
  isRestrictViolation,
  key,
  staffMember,
  type Actor,
} from './support';

/**
 * A game ordered to be played again (SPK-RESULT-001, SPK-RESULT-005): the replay names the game it
 * replays, the table counts exactly one of the two, and staff read each from the other.
 */
describe('replays (SPK-RESULT-001, SPK-RESULT-005)', () => {
  let t: TestApp;
  let leagueManager: Actor;
  let pitch: PitchFixture;
  let season: SeasonFixture;
  let divisionId: string;
  let red: string;
  let blue: string;
  let green: string;
  let day = 0;

  const post = (path: string, body: object, actor: Actor = leagueManager) =>
    t.http.post(`/v1${path}`).set(actor.header).set('Idempotency-Key', key()).send(body);
  const get = (path: string) => t.http.get(`/v1${path}`).set(leagueManager.header);

  async function team(name: string, division: string): Promise<string> {
    const captain = await adultCustomer(t);
    const entry = await createTeamEntryFixture(t, {
      seasonId: season.seasonId,
      captainPersonId: captain.personId,
      teamName: name,
      divisionId: division,
    });
    return entry.teamEntryId;
  }

  const schedule = () => {
    day += 1;
    const date = new Date(Date.UTC(2027, 0, 11 + day)).toISOString().slice(0, 10);
    return {
      facilityId: t.facilityId,
      resourceIds: [pitch.pitchId],
      scheduledStart: at(date, '18:00'),
      scheduledEnd: at(date, '19:00'),
    };
  };
  const game = (home: string, away: string, extra: object = {}) =>
    post('/fixtures', {
      seasonId: season.seasonId,
      divisionId,
      homeEntryId: home,
      awayEntryId: away,
      schedule: schedule(),
      ...extra,
    });
  async function added(sent: ReturnType<typeof game>): Promise<string> {
    const res = await sent;
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    return res.body.fixture.id as string;
  }

  async function result(fixtureId: string, body: object) {
    await atKickoff(t, fixtureId);
    const submitted = await post(`/fixtures/${fixtureId}/results`, body);
    expect(submitted.status, JSON.stringify(submitted.body)).toBe(201);
    const published = await post(`/results/${submitted.body.id}/publish`, {
      expectedRevision: submitted.body.revision,
    });
    expect(published.status, JSON.stringify(published.body)).toBe(200);
    return published.body as { revision: { id: string } };
  }
  const played = (fixtureId: string, homeScore: number, awayScore: number) =>
    result(fixtureId, { classification: 'completed', homeScore, awayScore });

  async function table(division = divisionId) {
    const res = await get(`/seasons/${season.seasonId}/standings?divisionId=${division}`);
    expect(res.status).toBe(200);
    const rows = res.body.rows as Array<{ teamEntryId: string; played: number; points: number }>;
    return {
      sources: res.body.sourceResultIds as string[],
      of: (entryId: string) => {
        const row = rows.find((r) => r.teamEntryId === entryId);
        return row ? [row.played, row.points] : null;
      },
    };
  }

  const replayTasks = async (fixtureId: string) =>
    (
      await t.db
        .selectFrom('operational_exceptions')
        .select('status')
        .where('category', '=', 'competition.replay_to_schedule')
        .where('affected_id', '=', fixtureId)
        .execute()
    ).map((row) => row.status);

  async function orderReplay(fixtureId: string): Promise<void> {
    const dispute = await post(`/fixtures/${fixtureId}/disputes`, {
      reason: 'The wrong goal size was used.',
      evidence: [],
    });
    expect(dispute.status, JSON.stringify(dispute.body)).toBe(201);
    const decided = await post(`/disputes/${dispute.body.id}/decide`, {
      action: 'decide',
      decision: 'upheld',
      publicationConsequence: 'replay_ordered',
      reason: 'Played on the wrong field.',
      expectedRevision: dispute.body.revision,
    });
    expect(decided.status, JSON.stringify(decided.body)).toBe(200);
  }

  beforeAll(async () => {
    t = await competitionTestApp();
    leagueManager = await staffMember(t, ['league_manager']);
    pitch = await seedPitchWithHalves(t.db, {
      organizationId: t.organizationId,
      facilityId: t.facilityId,
      name: 'Pitch 1',
    });
    season = await createSeasonFixture(t, {
      status: 'active',
      startsOn: '2027-01-10',
      endsOn: '2027-06-30',
    });
    divisionId = await createDivisionFixture(t, { seasonId: season.seasonId, name: 'Monday' });
    red = await team('Red', divisionId);
    blue = await team('Blue', divisionId);
    green = await team('Green', divisionId);
  });
  afterAll(async () => {
    await t.close();
  });

  it('SPK-RESULT-005: a replay is linked to the first game, closes the task to add it, and the table counts exactly one of the two', async () => {
    const first = await added(game(red, blue));
    const firstResult = await played(first, 3, 0);
    await orderReplay(first);
    expect(await replayTasks(first)).toEqual(['open']);

    const replay = await added(game(blue, red, { replayOfFixtureId: first }));
    expect(await replayTasks(first)).toEqual(['resolved']);

    // Staff read each game from the other.
    expect((await get(`/fixtures/${first}`)).body.replayedBy).toMatchObject({
      id: replay,
      status: 'scheduled',
    });
    expect((await get(`/fixtures/${replay}`)).body).toMatchObject({
      replayOfFixtureId: first,
      replayOf: { id: first, status: 'played' },
    });
    const listed = (await get(`/seasons/${season.seasonId}/fixtures`)).body.items as Array<{
      id: string;
      replayedByFixtureId?: string;
      replayOfFixtureId?: string;
    }>;
    expect(listed.find((f) => f.id === first)?.replayedByFixtureId).toBe(replay);
    expect(listed.find((f) => f.id === replay)?.replayOfFixtureId).toBe(first);

    // Until the replay has a result, the first game counts.
    const before = await table();
    expect(before.sources).toEqual([firstResult.revision.id]);
    expect(before.of(red)).toEqual([1, 3]);

    // From then on only the replay does.
    const replayResult = await played(replay, 2, 2);
    const after = await table();
    expect(after.sources).toEqual([replayResult.revision.id]);
    expect(after.of(red)).toEqual([1, 1]);
    expect(after.of(blue)).toEqual([1, 1]);
    // The first game keeps its result and its history (§4.7 invariant 9).
    const kept = await get(`/fixtures/${first}/results`);
    expect(kept.body[0]).toMatchObject({ status: 'official', homeScore: 3, awayScore: 0 });

    // A replay can be replayed too: still one game counts.
    const third = await added(game(red, blue, { replayOfFixtureId: replay }));
    expect((await table()).sources).toEqual([replayResult.revision.id]);
    const thirdResult = await played(third, 0, 1);
    expect((await table()).sources).toEqual([thirdResult.revision.id]);
    expect((await table()).of(blue)).toEqual([1, 3]);
  });

  it('SPK-RESULT-001: a replay that was called off leaves the first result, and another replay can be added', async () => {
    const first = await added(game(red, green));
    const firstResult = await played(first, 1, 0);
    const replay = await post('/fixtures', {
      seasonId: season.seasonId,
      divisionId,
      homeEntryId: red,
      awayEntryId: green,
      replayOfFixtureId: first,
    });
    expect(replay.status).toBe(201);
    const second = await game(red, green, { replayOfFixtureId: first });
    expect(second.status).toBe(409);
    expect(second.body.message).toBe('This game already has a replay.');

    const canceled = await t.http
      .patch(`/v1/fixtures/${replay.body.fixture.id}`)
      .set(leagueManager.header)
      .set('Idempotency-Key', key())
      .send({
        action: 'cancel',
        reason: 'Both teams settled it.',
        expectedRevision: replay.body.fixture.revision,
      });
    expect(canceled.status, JSON.stringify(canceled.body)).toBe(200);
    expect((await get(`/fixtures/${first}`)).body.replayedBy).toBeUndefined();
    expect((await table()).sources).toContain(firstResult.revision.id);
    await added(game(red, green, { replayOfFixtureId: first }));
  });

  it('SPK-RESULT-005: only a played or forfeited game of the same season, division and teams is replayed', async () => {
    const upcoming = await added(game(blue, green));
    const notPlayed = await game(blue, green, { replayOfFixtureId: upcoming });
    expect(notPlayed.status).toBe(400);
    expect(notPlayed.body.message).toBe(
      'Only a game that was played or forfeited can be replayed.',
    );
    await played(upcoming, 1, 1);
    const otherTeams = await game(blue, red, { replayOfFixtureId: upcoming });
    expect(otherTeams.status).toBe(400);
    expect(otherTeams.body.message).toBe(
      'A replay is between the same two teams, in the same division.',
    );

    // An abandoned game is not finished: a new date is its replay, and that closes the task.
    const abandoned = await added(game(blue, green));
    await result(abandoned, {
      classification: 'abandoned',
      homeScore: 1,
      awayScore: 0,
      abandonment: { minutePlayed: 20, reason: 'Power cut' },
    });
    const refused = await game(blue, green, { replayOfFixtureId: abandoned });
    expect(refused.status).toBe(400);
    expect(refused.body.message).toBe('An abandoned game is replayed by giving it a new date.');
    await orderReplay(abandoned);
    const revision = (await get(`/fixtures/${abandoned}`)).body.revision as number;
    const dated = await t.http
      .patch(`/v1/fixtures/${abandoned}`)
      .set(leagueManager.header)
      .set('Idempotency-Key', key())
      .send({ action: 'schedule', expectedRevision: revision, schedule: schedule() });
    expect(dated.status, JSON.stringify(dated.body)).toBe(200);
    expect(await replayTasks(abandoned)).toEqual(['resolved']);
  });

  it('SPK-COMP-001: a replayed playoff game decides the bracket with its replay and never enters the league table', async () => {
    const division = await createDivisionFixture(t, { seasonId: season.seasonId, name: 'Cup' });
    const lions = await team('Lions', division);
    const bears = await team('Bears', division);
    const league = await added(game(lions, bears, { divisionId: division }));
    const leagueResult = await played(league, 1, 0);
    const semi = await added(game(lions, bears, { divisionId: division }));
    const node = await post(`/seasons/${season.seasonId}/bracket-nodes`, {
      divisionId: division,
      name: 'Semi',
      round: 1,
      slot: 1,
      home: { kind: 'seed', seed: 1 },
      away: { kind: 'seed', seed: 2 },
      homeEntryId: lions,
      awayEntryId: bears,
      fixtureId: semi,
    });
    expect(node.status, JSON.stringify(node.body)).toBe(201);
    const final = await post(`/seasons/${season.seasonId}/bracket-nodes`, {
      divisionId: division,
      name: 'Final',
      round: 2,
      slot: 1,
      home: { kind: 'winner_of', nodeId: node.body.id },
      away: { kind: 'bye' },
    });
    expect(final.status, JSON.stringify(final.body)).toBe(201);
    await played(semi, 2, 0);
    const nodeOf = async (id: string) =>
      t.db
        .selectFrom('bracket_nodes')
        .select(['fixture_id', 'winner_entry_id', 'home_entry_id'])
        .where('id', '=', id)
        .executeTakeFirstOrThrow();
    expect(await nodeOf(final.body.id)).toMatchObject({ home_entry_id: lions });

    const calledOff = await added(
      game(lions, bears, { divisionId: division, replayOfFixtureId: semi }),
    );
    expect(await nodeOf(node.body.id)).toMatchObject({
      fixture_id: calledOff,
      winner_entry_id: null,
    });
    expect(await nodeOf(final.body.id)).toMatchObject({ home_entry_id: null });

    // A replay that is called off hands the node back to the first game and its result.
    const revision = (await get(`/fixtures/${calledOff}`)).body.revision as number;
    const canceled = await t.http
      .patch(`/v1/fixtures/${calledOff}`)
      .set(leagueManager.header)
      .set('Idempotency-Key', key())
      .send({ action: 'cancel', reason: 'The teams settled it.', expectedRevision: revision });
    expect(canceled.status, JSON.stringify(canceled.body)).toBe(200);
    expect(await nodeOf(node.body.id)).toMatchObject({ fixture_id: semi, winner_entry_id: lions });
    expect(await nodeOf(final.body.id)).toMatchObject({ home_entry_id: lions });

    const replay = await added(
      game(lions, bears, { divisionId: division, replayOfFixtureId: semi }),
    );
    await played(replay, 0, 4);
    expect(await nodeOf(node.body.id)).toMatchObject({ winner_entry_id: bears });
    expect(await nodeOf(final.body.id)).toMatchObject({ home_entry_id: bears });
    const league2 = await table(division);
    expect(league2.sources).toEqual([leagueResult.revision.id]);
    expect(league2.of(lions)).toEqual([1, 3]);

    // Once the final has a game, the semifinal is history: a correction, not a replay.
    await t.db
      .updateTable('bracket_nodes')
      .set({ published: true, published_at: t.clock.now() })
      .where('id', '=', final.body.id)
      .execute();
    const late = await game(lions, bears, { divisionId: division, replayOfFixtureId: replay });
    expect(late.status).toBe(409);
    expect(late.body.message).toContain('The next playoff round already builds on this result');
    expect(await nodeOf(node.body.id)).toMatchObject({ winner_entry_id: bears });
  });

  it('SPK-RESULT-005 / §4.12: two league managers add the replay at the same moment: one replay, and the second is told', async () => {
    const first = await added(game(blue, green));
    await played(first, 2, 1);
    const answers = await Promise.all(
      [1, 2].map(() =>
        post('/fixtures', {
          seasonId: season.seasonId,
          divisionId,
          homeEntryId: blue,
          awayEntryId: green,
          replayOfFixtureId: first,
        }),
      ),
    );
    expect(answers.map((a) => a.status).sort()).toEqual([201, 409]);
    expect(answers.find((a) => a.status === 409)?.body.message).toBe(
      'This game already has a replay.',
    );
  });

  it('SPK-RESULT-005: the database keeps one live replay per game, of the same season and teams, and never re-links it', async () => {
    const first = await added(game(red, blue));
    await played(first, 1, 0);
    const replay = await added(game(red, blue, { replayOfFixtureId: first }));
    const insert = (values: { home: string; away: string; of: string; season?: string }) =>
      t.db
        .insertInto('fixtures')
        .values({
          id: crypto.randomUUID(),
          organization_id: t.organizationId,
          season_id: values.season ?? season.seasonId,
          division_id: null,
          round: null,
          home_entry_id: values.home,
          away_entry_id: values.away,
          scheduling_event_id: null,
          scheduled_start: null,
          scheduled_end: null,
          notes: null,
          replay_of_fixture_id: values.of,
          created_by: JSON.stringify({ kind: 'system' }),
        })
        .execute();
    await expect(insert({ home: blue, away: red, of: first })).rejects.toSatisfy(isUniqueViolation);
    await expect(insert({ home: blue, away: green, of: replay })).rejects.toSatisfy(
      isCheckViolation,
    );
    const other = await createSeasonFixture(t, { status: 'active' });
    const elsewhere = async (name: string) =>
      (
        await createTeamEntryFixture(t, {
          seasonId: other.seasonId,
          captainPersonId: (await adultCustomer(t)).personId,
          teamName: name,
        })
      ).teamEntryId;
    const [x, y] = [await elsewhere('X'), await elsewhere('Y')];
    await expect(
      insert({ home: x, away: y, of: replay, season: other.seasonId }),
    ).rejects.toSatisfy((e: unknown) => isCheckViolation(e) || isForeignKeyViolation(e));
    await expect(
      t.db
        .updateTable('fixtures')
        .set({ replay_of_fixture_id: null as never })
        .where('id', '=', replay)
        .execute(),
    ).rejects.toSatisfy(isRestrictViolation);
  });
});
