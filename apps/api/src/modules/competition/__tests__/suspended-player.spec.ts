import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { OutboxDispatcher } from '../../../kernel';
import type { TestApp } from '../../../testing';
import { createRelationshipFixture, createPersonFixture } from '../../identity';
import { at, seedPitchWithHalves, type PitchFixture } from '../../scheduling';
import { ASSIGNMENT_CHECK_IMPL, type AssignmentCheckPort } from '../competition-matches.ports';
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
}

/**
 * SPK-AT-013: what a suspension changes for the people around the game. The referee's match sheet
 * says who may not play, never why (§4.14, SPK-DISC-004); the player's answer is taken, says that
 * it does not count, and is counted as not available; a suspension of one game leaves the next
 * one alone.
 */
describe('a suspended player on game day (SPK-AT-013, SPK-CAP-003, SPK-STAFF-002, SPK-DISC-004)', () => {
  let t: TestApp;
  let leagueManager: Actor;
  let official: Actor;
  let pitch: PitchFixture;
  let season: SeasonFixture;
  let reds: Team;
  let blues: Team;
  let player: Actor;
  let teammate: Actor;
  let guardian: Actor;
  let child: string;
  let firstGame: string;
  let secondGame: string;
  const assignments: AssignmentCheckPort = {
    isAcceptedOfficial: async (_organizationId, _fixtureId, personId) =>
      personId === official.personId,
    sessionCoverage: async () => null,
  };

  const post = (path: string, actor: Actor, body: object) =>
    t.http.post(`/v1${path}`).set(actor.header).set('Idempotency-Key', key()).send(body);
  const patch = (path: string, actor: Actor, body: object) =>
    t.http.patch(`/v1${path}`).set(actor.header).set('Idempotency-Key', key()).send(body);
  const get = (path: string, actor: Actor) => t.http.get(`/v1${path}`).set(actor.header);

  async function teamOf(name: string): Promise<Team> {
    const captain = await adultCustomer(t);
    const entry = await createTeamEntryFixture(t, {
      seasonId: season.seasonId,
      captainPersonId: captain.personId,
      teamName: name,
    });
    return { teamEntryId: entry.teamEntryId, captain };
  }

  async function game(day: string): Promise<string> {
    const res = await post('/fixtures', leagueManager, {
      seasonId: season.seasonId,
      homeEntryId: reds.teamEntryId,
      awayEntryId: blues.teamEntryId,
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

  /** Suspends the person for a number of the season's games; the words must reach nobody. */
  async function suspend(personId: string, matchCount: number): Promise<string> {
    const proposed = await post('/suspensions', leagueManager, {
      subjectPersonId: personId,
      basis: 'violent conduct (confidential basis)',
      terms: {
        scope: 'competitions',
        competitionIds: [season.competitionId],
        matchCount,
        completionCriteria: 'the next matches of the team',
      },
    });
    expect(proposed.status, JSON.stringify(proposed.body)).toBe(201);
    const approved = await patch(`/suspensions/${proposed.body.id}`, leagueManager, {
      action: 'approve',
      expectedRevision: proposed.body.revision,
    });
    expect(approved.status).toBe(200);
    return proposed.body.id as string;
  }

  beforeAll(async () => {
    t = await competitionTestApp({
      providers: [{ provide: ASSIGNMENT_CHECK_IMPL, useValue: assignments }],
    });
    leagueManager = await staffMember(t, ['league_manager']);
    official = await staffMember(t, ['official']);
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
    reds = await teamOf('Reds');
    blues = await teamOf('Blues');
    player = await adultCustomer(t);
    teammate = await adultCustomer(t);
    guardian = await adultCustomer(t);
    child = await createPersonFixture(t, { kind: 'child', dateOfBirth: '2013-03-21' });
    await createRelationshipFixture(t, {
      actorPersonId: guardian.personId,
      subjectPersonId: child,
      permissions: ['view', 'register'],
    });
    for (const [index, personId] of [player.personId, teammate.personId, child].entries()) {
      await addRosterMemberFixture(t, {
        teamEntryId: reds.teamEntryId,
        personId,
        jerseyNumber: index + 7,
      });
    }
    firstGame = await game('2027-01-16');
    secondGame = await game('2027-01-23');
    for (const actor of [player, teammate]) {
      for (const fixtureId of [firstGame, secondGame]) {
        const answered = await post(`/fixtures/${fixtureId}/availability`, actor, {
          state: 'available',
        });
        expect(answered.status).toBe(200);
        // Nobody is suspended yet: an ordinary answer carries no warning.
        expect(answered.body).not.toHaveProperty('warning');
      }
    }
    await suspend(player.personId, 1);
    await suspend(child, 1);
  });
  afterAll(async () => {
    await t.close();
  });

  const sheetOf = async (actor: Actor) => {
    const res = await get(`/fixtures/${firstGame}/match-sheet`, actor);
    expect(res.status).toBe(200);
    const reds = res.body.sides[0].players as Array<{
      jerseyNumber: number;
      mayPlay: boolean | null;
    }>;
    return {
      text: JSON.stringify(res.body).toLowerCase(),
      mayPlay: Object.fromEntries(reds.map((p) => [p.jerseyNumber, p.mayPlay])),
    };
  };

  it('SPK-AT-013, SPK-DISC-004: the match sheet tells the referee who may not play, never why', async () => {
    for (const reader of [official, leagueManager]) {
      const sheet = await sheetOf(reader);
      expect(sheet.mayPlay).toEqual({ 7: false, 8: true, 9: false });
      for (const word of ['suspen', 'violent', 'confidential', 'reason', 'eligib']) {
        expect(sheet.text).not.toContain(word);
      }
    }
  });

  it("SPK-CAP-002: a captain's match sheet says nothing about who may play", async () => {
    const sheet = await sheetOf(blues.captain);
    expect(sheet.mayPlay).toEqual({ 7: null, 8: null, 9: null });
    expect(sheet.text).not.toContain('suspen');
  });

  it("SPK-CAP-003: a suspended player's answer counts as not available, for the game it keeps them from only", async () => {
    const detail = async (fixtureId: string, actor: Actor) =>
      (await get(`/fixtures/${fixtureId}`, actor)).body;
    const first = await detail(firstGame, player);
    expect(first.home.availability).toMatchObject({ available: 1, unavailable: 1 });
    // The answer itself is kept as given, and says that it does not count.
    expect(first.myResponse).toBe('available');
    expect(first.responses).toEqual([
      expect.objectContaining({ personId: player.personId, state: 'available', suspended: true }),
    ]);
    // One game was suspended: the game after it is played.
    const second = await detail(secondGame, player);
    expect(second.home.availability).toMatchObject({ available: 2, unavailable: 0 });
    expect(second.responses[0]).not.toHaveProperty('suspended');
    // A teammate reads the counts, never whose answer it was.
    const mates = await detail(firstGame, teammate);
    expect(mates.responses).toHaveLength(1);
    expect(mates.responses[0]).not.toHaveProperty('suspended');
    // The captain's workspace and team sheet count the same way.
    const workspace = await get(`/team-entries/${reds.teamEntryId}`, reds.captain);
    const upcoming = (
      workspace.body.upcomingFixtures as Array<{ fixture: { id: string }; availability: object }>
    ).find((f) => f.fixture.id === firstGame);
    expect(upcoming?.availability).toMatchObject({ available: 1, unavailable: 1 });
    const lineup = await get(
      `/fixtures/${firstGame}/lineup?teamEntryId=${reds.teamEntryId}`,
      reds.captain,
    );
    expect(lineup.status).toBe(200);
    expect(
      Object.fromEntries(
        lineup.body.players.map((p: { personId: string; availability: string }) => [
          p.personId,
          p.availability,
        ]),
      ),
    ).toMatchObject({
      [player.personId]: 'unavailable',
      [teammate.personId]: 'available',
      [child]: 'unavailable',
    });
  });

  it('SPK-AT-013: answering for a suspended player warns that the answer does not count', async () => {
    const answer = (fixtureId: string) =>
      post(`/fixtures/${fixtureId}/availability`, guardian, {
        personId: child,
        state: 'available',
      });
    const first = await answer(firstGame);
    expect(first.status).toBe(200);
    expect(first.body).toMatchObject({ state: 'available', warning: 'suspended' });
    const second = await answer(secondGame);
    expect(second.status).toBe(200);
    expect(second.body).not.toHaveProperty('warning');
  });

  it('SPK-AT-013, SPK-DISC-002: a game played before the suspension was approved serves none of it, although its result is still missing', async () => {
    // The day after the first game: nobody has sent its result yet, so it still stands as scheduled.
    t.clock.set(new Date(at('2027-01-17', '09:00')));
    await suspend(teammate.personId, 1);
    const detail = (await get(`/fixtures/${secondGame}`, teammate)).body;
    expect(detail.responses).toEqual([
      expect.objectContaining({ personId: teammate.personId, suspended: true }),
    ]);
    const answer = await post(`/fixtures/${secondGame}/availability`, teammate, {
      state: 'available',
    });
    expect(answer.body).toMatchObject({ warning: 'suspended' });
    // Said before the first game was played, it may still be served by it (SPK-DISC-002).
    expect((await get(`/fixtures/${secondGame}`, player)).body.responses[0]).not.toHaveProperty(
      'suspended',
    );
  });
});
