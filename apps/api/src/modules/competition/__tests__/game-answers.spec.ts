import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { OutboxDispatcher } from '../../../kernel';
import type { TestApp } from '../../../testing';
import { createPersonFixture } from '../../identity';
import { at, seedPitchWithHalves, type PitchFixture } from '../../scheduling';
import {
  addRosterMemberFixture,
  createSeasonFixture,
  createTeamEntryFixture,
  type SeasonFixture,
} from '../testing/competition-fixtures';
import { adultCustomer, competitionTestApp, key, staffMember, type Actor } from './support';

interface Team {
  teamEntryId: string;
  captain: Actor;
  players: string[];
}

/**
 * The second redesign's game-answer rules (ADR-009 lane B), each behind its own capability:
 * PA-14 the tentative answer (SPK-CAP-003 "Tentative, if enabled", DEC-064) and PA-15 "Enough to
 * play" (SPK-CAP-006, DEC-112): the players the season's rule set needs to start a game, beside the
 * availability summary.
 */
describe('game answers: the tentative answer and players needed (PA-14, PA-15; SPK-CAP-003, SPK-CAP-006)', () => {
  let t: TestApp;
  let leagueManager: Actor;
  let pitch: PitchFixture;
  let season: SeasonFixture;
  let hawks: Team;
  let comets: Team;
  let fixtureId: string;

  const post = (path: string, actor: Actor, body: object) =>
    t.http.post(`/v1${path}`).set(actor.header).set('Idempotency-Key', key()).send(body);
  const get = (path: string, actor: Actor) => t.http.get(`/v1${path}`).set(actor.header);
  const answer = (personId: string, state: string, expectedRevision?: number) =>
    post(`/fixtures/${fixtureId}/availability`, leagueManager, {
      personId,
      state,
      ...(expectedRevision === undefined ? {} : { expectedRevision }),
    });

  async function teamOf(seasonId: string, name: string): Promise<Team> {
    const captain = await adultCustomer(t);
    const entry = await createTeamEntryFixture(t, {
      seasonId,
      captainPersonId: captain.personId,
      teamName: name,
    });
    await addRosterMemberFixture(t, { teamEntryId: entry.teamEntryId, personId: captain.personId });
    const players: string[] = [];
    for (let i = 0; i < 4; i++) {
      const personId = await createPersonFixture(t, { kind: 'adult', dateOfBirth: '1992-03-01' });
      await addRosterMemberFixture(t, { teamEntryId: entry.teamEntryId, personId });
      players.push(personId);
    }
    return { teamEntryId: entry.teamEntryId, captain, players };
  }

  async function game(seasonId: string, home: Team, away: Team, day: string): Promise<string> {
    const res = await post('/fixtures', leagueManager, {
      seasonId,
      homeEntryId: home.teamEntryId,
      awayEntryId: away.teamEntryId,
      schedule: {
        facilityId: t.facilityId,
        resourceIds: [pitch.pitchId],
        scheduledStart: at(day, '18:00'),
        scheduledEnd: at(day, '19:00'),
      },
    });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    await t.app.get(OutboxDispatcher).runOnce(500);
    return res.body.fixture.id as string;
  }

  beforeAll(async () => {
    // Every capability off, as for an operator who has accepted neither amendment.
    t = await competitionTestApp({ capabilities: [] });
    leagueManager = await staffMember(t, ['league_manager']);
    pitch = await seedPitchWithHalves(t.db, {
      organizationId: t.organizationId,
      facilityId: t.facilityId,
      name: 'Pitch 1',
    });
    season = await createSeasonFixture(t, {
      status: 'active',
      startsOn: '2027-01-10',
      endsOn: '2027-04-10',
    });
    hawks = await teamOf(season.seasonId, 'Hawks');
    comets = await teamOf(season.seasonId, 'Comets');
    fixtureId = await game(season.seasonId, hawks, comets, '2027-01-16');
  });
  afterAll(async () => {
    await t.close();
  });

  it('PA-14 / SPK-CAP-003: with tentative_rsvp off a new tentative answer is refused as turned off; the other answers are recorded', async () => {
    const refused = await answer(hawks.players[0]!, 'tentative');
    expect(refused.status).toBe(403);
    expect(refused.body).toMatchObject({
      code: 'ACCESS_DENIED',
      details: {
        code: 'CAPABILITY_DISABLED',
        capability: 'tentative_rsvp',
        applicabilityReferences: ['DEC-016', 'DEC-064'],
      },
    });
    // The player themselves and the captain's own answer are refused the same way.
    const own = await post(`/fixtures/${fixtureId}/availability`, hawks.captain, {
      state: 'tentative',
    });
    expect(own.body.details?.code).toBe('CAPABILITY_DISABLED');
    expect((await answer(hawks.players[0]!, 'available')).status).toBe(200);
    expect((await answer(hawks.players[1]!, 'unavailable')).status).toBe(200);
    // Changing a recorded answer to tentative is a new tentative answer too.
    const changed = await answer(hawks.players[1]!, 'tentative', 1);
    expect(changed.body.details?.code).toBe('CAPABILITY_DISABLED');
    const detail = await get(`/fixtures/${fixtureId}`, leagueManager);
    expect(detail.body.home.availability).toEqual({
      available: 1,
      unavailable: 1,
      tentative: 0,
      noResponse: 3,
    });
    // Nothing was written or announced for the refused answers (§4.9).
    const audited = await t.db
      .selectFrom('audit_records')
      .select('id')
      .where('action', '=', 'competition.respond_availability')
      .execute();
    expect(audited).toHaveLength(2);
  });

  it('PA-14 / DEC-064: turned on, the tentative answer is recorded; turned off again it still reads, can be saved again and changed, but not given anew', async () => {
    await t.enableCapability('tentative_rsvp');
    const maybe = await answer(hawks.players[2]!, 'tentative');
    expect(maybe.status, JSON.stringify(maybe.body)).toBe(200);
    expect(maybe.body).toMatchObject({ state: 'tentative', revision: 1 });

    await t.disableCapability('tentative_rsvp');
    const detail = await get(`/fixtures/${fixtureId}`, leagueManager);
    expect(detail.body.home.availability).toEqual({
      available: 1,
      unavailable: 1,
      tentative: 1,
      noResponse: 2,
    });
    const sheet = await get(
      `/fixtures/${fixtureId}/lineup?teamEntryId=${hawks.teamEntryId}`,
      hawks.captain,
    );
    expect(
      sheet.body.players.find((p: { personId: string }) => p.personId === hawks.players[2])
        .availability,
    ).toBe('tentative');
    // The same answer saved again (a note added) is not a new tentative answer.
    const again = await post(`/fixtures/${fixtureId}/availability`, leagueManager, {
      personId: hawks.players[2],
      state: 'tentative',
      note: 'depends on work',
      expectedRevision: 1,
    });
    expect(again.status, JSON.stringify(again.body)).toBe(200);
    expect(again.body).toMatchObject({ state: 'tentative', revision: 2 });
    // It can become another answer; coming back to tentative is then refused.
    expect((await answer(hawks.players[2]!, 'available', 2)).status).toBe(200);
    const back = await answer(hawks.players[2]!, 'tentative', 3);
    expect(back.status).toBe(403);
    expect(back.body.details.code).toBe('CAPABILITY_DISABLED');
  });

  it('PA-15 / SPK-CAP-006: playersNeeded is null while enough_to_play is off, on the fixture and on the team sheet', async () => {
    const detail = await get(`/fixtures/${fixtureId}`, hawks.captain);
    expect(detail.status).toBe(200);
    expect(detail.body.playersNeeded).toBeNull();
    const sheet = await get(
      `/fixtures/${fixtureId}/lineup?teamEntryId=${hawks.teamEntryId}`,
      hawks.captain,
    );
    expect(sheet.status).toBe(200);
    expect(sheet.body.playersNeeded).toBeNull();
  });

  it('PA-15 / SPK-CAP-006, SPK-COMP-002: turned on, both reads carry the players the season’s rule-set version needs to start; another season reads its own', async () => {
    await t.enableCapability('enough_to_play');
    const needed = season.ruleSet.forfeit.minimumPlayersToStart;
    const detail = await get(`/fixtures/${fixtureId}`, hawks.captain);
    expect(detail.body.playersNeeded).toBe(needed);
    const sheet = await get(
      `/fixtures/${fixtureId}/lineup?teamEntryId=${hawks.teamEntryId}`,
      hawks.captain,
    );
    expect(sheet.body.playersNeeded).toBe(needed);

    // A season under a rule-set version that needs fewer players to start.
    const other = await createSeasonFixture(t, {
      status: 'active',
      startsOn: '2027-01-10',
      endsOn: '2027-04-10',
      ruleSet: { forfeit: { ...season.ruleSet.forfeit, minimumPlayersToStart: needed - 1 } },
    });
    const owls = await teamOf(other.seasonId, 'Owls');
    const larks = await teamOf(other.seasonId, 'Larks');
    const otherGame = await game(other.seasonId, owls, larks, '2027-01-17');
    const otherDetail = await get(`/fixtures/${otherGame}`, owls.captain);
    expect(otherDetail.body.playersNeeded).toBe(needed - 1);
    // The answers are unchanged by the switch: the number is read beside them, never stored on them.
    expect(detail.body.home.availability.available).toBe(2);
  });
});
