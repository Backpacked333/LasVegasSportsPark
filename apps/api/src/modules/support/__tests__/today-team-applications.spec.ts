import type { TodayFeed } from '@sportspark/contracts';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { TestApp } from '../../../testing';
import {
  createDivisionFixture,
  createSeasonFixture,
  createTeamEntryFixture,
} from '../../competition';
import {
  adultCustomer,
  get,
  post,
  secondFacility,
  staffMember,
  supportTestApp,
  type Actor,
} from './support';

/**
 * SPK-UX-006, SPK-COMP-004: a team that applied waits on the Today of those who decide about it,
 * with the way to the decision, until it is decided.
 */
describe('team applications on Today (SPK-UX-006, SPK-COMP-004)', () => {
  let t: TestApp;
  let leagueManager: Actor;
  let captain: Actor;
  let seasonId: string;

  beforeAll(async () => {
    t = await supportTestApp({ policy: { todayTeamApplicationLimit: 2 } });
    leagueManager = await staffMember(t, ['league_manager']);
    captain = await adultCustomer(t);
    seasonId = (await createSeasonFixture(t, { status: 'open' })).seasonId;
  });
  afterAll(async () => {
    await t.close();
  });

  const feedOf = async (actor: Actor, query = ''): Promise<TodayFeed> => {
    const res = await get(t, `/v1/today${query}`, actor);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    return res.body as TodayFeed;
  };
  const applied = (feed: TodayFeed) => feed.items.filter((i) => i.source === 'team_application');
  const source = (feed: TodayFeed) =>
    feed.sources.find((s) => s.source === 'competition.team_applications');
  const apply = async (teamName: string, divisionId: string | null = null) =>
    (
      await createTeamEntryFixture(t, {
        seasonId,
        captainPersonId: captain.personId,
        teamName,
        divisionId,
        status: 'applied',
      })
    ).teamEntryId;

  it('the league manager sees it with links to the decision and the team, until it is decided', async () => {
    const id = await apply('Dust Devils');
    t.clock.advance(60 * 60_000);
    const feed = await feedOf(leagueManager);
    expect(source(feed)).toMatchObject({ status: 'ok', count: 1, truncated: false });
    const [item, ...more] = applied(feed);
    expect(more).toEqual([]);
    expect(item).toMatchObject({
      id: `team-application:${id}`,
      group: 'registration',
      category: 'competition.team_application_waiting',
      severity: 'warning',
      facilityId: null,
      affected: { type: 'team_entry', id },
      ownerQueue: 'league_manager',
      status: 'unresolved',
      ageMinutes: 60,
      revision: null,
    });
    expect(item!.title).toMatch(/^Dust Devils applied to /);
    expect(item!.nextActions.map((a) => [a.action, a.verb, a.href])).toEqual([
      [
        'competition.approve_team_entry',
        'view',
        `/v1/team-entries?seasonId=${seasonId}&status=applied`,
      ],
      ['competition.read_team_entry', 'view', `/v1/team-entries/${id}`],
    ]);

    const rejected = await post(t, `/v1/team-entries/${id}/reject`, leagueManager, {
      reason: 'The season is full',
      expectedRevision: 1,
    });
    expect(rejected.status, JSON.stringify(rejected.body)).toBeLessThan(300);
    expect(applied(await feedOf(leagueManager))).toEqual([]);
  });

  it('§4.3: nobody sees applications they may not decide', async () => {
    const annex = await secondFacility(t);
    const id = await apply(
      'Mesa Rovers',
      await createDivisionFixture(t, { seasonId, facilityId: t.facilityId }),
    );
    const finance = await feedOf(await staffMember(t, ['finance_operator']));
    expect(source(finance)?.status).toBe('not_permitted');
    expect(applied(finance)).toEqual([]);
    // a team placed at one facility is the work of that facility's league managers
    const elsewhere = await staffMember(t, ['league_manager'], { facilityIds: [annex] });
    expect(applied(await feedOf(elsewhere))).toEqual([]);
    expect(applied(await feedOf(leagueManager, `?facilityId=${annex}`))).toEqual([]);
    expect(
      applied(await feedOf(leagueManager, `?facilityId=${t.facilityId}`)).map((i) => i.id),
    ).toEqual([`team-application:${id}`]);
  });

  it('R3-PERFORMANCE-01: lists the longest waiting, and one item leads to the rest', async () => {
    t.clock.advance(60_000);
    const second = await apply('Red Rock');
    t.clock.advance(60_000);
    await apply('Sunset United');
    const feed = await feedOf(leagueManager);
    expect(source(feed)).toMatchObject({ count: 2, truncated: true, omitted: null });
    const items = applied(feed);
    expect(items).toHaveLength(3);
    expect(items.map((i) => i.id)).toContain(`team-application:${second}`);
    expect(items.find((i) => i.id === 'team-applications-omitted')).toMatchObject({
      title: 'More teams applied and are not listed here',
      nextActions: [
        expect.objectContaining({ href: `/v1/team-entries?seasonId=${seasonId}&status=applied` }),
      ],
    });
  });
});
