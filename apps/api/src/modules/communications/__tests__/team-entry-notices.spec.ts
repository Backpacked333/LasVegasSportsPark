import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestApp, type TestApp } from '../../../testing';
import {
  addRosterMemberFixture,
  assignTeamRoleFixture,
  CompetitionEvents,
  CompetitionModule,
  createDivisionFixture,
  createSeasonFixture,
  createTeamEntryFixture,
} from '../../competition';
import {
  authHeaderForPerson,
  createAccountFixture,
  createPersonFixture,
  createStaffMemberFixture,
} from '../../identity';
import { CommunicationsModule } from '../communications.module';
import { dispatchOutbox, recipientsOf } from '../testing/communications-fixtures';
import { withDeclaredPortDoubles } from './support';

/**
 * SPK-COMP-004, SPK-COMMS-002: the captain and co-captain of a team hear what league staff decided
 * on its application. The decision is made over the API; the fact reaches this module through the
 * outbox.
 */
describe('team application notices (SPK-COMP-004, SPK-COMMS-002)', () => {
  let t: TestApp;
  let staffHeader: { Authorization: string };
  let seasonId: string;
  let league: string;
  /** A season with free divisions: the waiting list test needs the other one full. */
  let roomy: { seasonId: string; league: string };
  let keys = 0;

  beforeAll(async () => {
    t = await createTestApp({
      configure: withDeclaredPortDoubles,
      imports: [CommunicationsModule, CompetitionModule],
      principalResolver: 'module',
      clockStart: '2026-10-23T12:00:00Z',
      capabilities: ['team_waitlist'],
    });
    const staff = await createStaffMemberFixture(t, { roles: ['league_manager'] });
    staffHeader = await authHeaderForPerson(t, staff.personId);
    const season = await createSeasonFixture(t, { status: 'open', name: 'Winter 2027' });
    seasonId = season.seasonId;
    const competition = await t.db
      .selectFrom('competitions')
      .select('name')
      .where('id', '=', season.competitionId)
      .executeTakeFirstOrThrow();
    league = `${competition.name}, Winter 2027`;
    const other = await createSeasonFixture(t, {
      competitionId: season.competitionId,
      status: 'open',
      name: 'Spring 2027',
    });
    roomy = { seasonId: other.seasonId, league: `${competition.name}, Spring 2027` };
  });
  afterAll(async () => {
    await t.close();
  });

  const post = (path: string, body: object = {}) =>
    t.http
      .post(`/v1${path}`)
      .set(staffHeader)
      .set('Idempotency-Key', `team-entry-notices-${(keys += 1)}`)
      .send(body);

  async function adult(): Promise<string> {
    const personId = await createPersonFixture(t, { kind: 'adult' });
    await createAccountFixture(t, { personId });
    return personId;
  }

  async function team(name: string, inSeason = seasonId) {
    const captain = await adult();
    const coCaptain = await adult();
    const player = await adult();
    const { teamEntryId } = await createTeamEntryFixture(t, {
      seasonId: inSeason,
      captainPersonId: captain,
      teamName: name,
      status: 'applied',
    });
    await assignTeamRoleFixture(t, { teamEntryId, personId: coCaptain, role: 'co_captain' });
    await addRosterMemberFixture(t, { teamEntryId, personId: player });
    return { teamEntryId, captains: [captain, coCaptain].sort() };
  }

  const revision = async (id: string): Promise<number> =>
    (
      await t.db
        .selectFrom('team_entries')
        .select('revision')
        .where('id', '=', id)
        .executeTakeFirstOrThrow()
    ).revision;

  const dispatch = async () => expect((await dispatchOutbox(t.app)).dead).toBe(0);

  const noticesAbout = (teamEntryId: string) =>
    t.db
      .selectFrom('notifications')
      .select(['id', 'kind', 'category', 'protected', 'title', 'body'])
      .where('subject_type', '=', 'team_entry')
      .where('subject_id', '=', teamEntryId)
      .orderBy('created_at')
      .orderBy('id')
      .execute();

  it('SPK-COMP-004: an accepted team’s captains are told once, with the league, the division and the next step; a replay adds nothing', async () => {
    const divisionId = await createDivisionFixture(t, {
      seasonId,
      name: 'Division 1',
      // One place, taken by the accepted team: the season is full for the waiting list test.
      capacityTeamEntries: 1,
      facilityId: t.facilityId,
    });
    const bravo = await team('Bravo FC');
    const approved = await post(`/team-entries/${bravo.teamEntryId}/approve`, {
      divisionId,
      expectedRevision: await revision(bravo.teamEntryId),
    });
    expect(approved.status, JSON.stringify(approved.body)).toBe(200);
    await dispatch();
    const [notice, ...more] = await noticesAbout(bravo.teamEntryId);
    expect(more).toEqual([]);
    expect(notice).toMatchObject({
      kind: 'registration_outcome',
      category: 'operational',
      protected: true,
      title: 'Team accepted: Bravo FC',
      body: `Bravo FC is accepted for ${league}, in Division 1. Open the team in the app to invite players and see what is still needed.`,
    });
    const recipients = await recipientsOf(t.db, t.organizationId, notice!.id);
    expect(recipients.map((r) => r.person_id).sort()).toEqual(bravo.captains);

    await t.db
      .updateTable('outbox_events')
      .set({ status: 'pending', locked_until: null, dispatched_at: null })
      .where('event_type', '=', CompetitionEvents.teamEntryStatusChanged.type)
      .execute();
    await dispatch();
    expect(await noticesAbout(bravo.teamEntryId)).toHaveLength(1);
  });

  it('SPK-COMP-004 / §4.14: a team that is not accepted is told so without the staff reason', async () => {
    const delta = await team('Delta FC');
    const rejected = await post(`/team-entries/${delta.teamEntryId}/reject`, {
      expectedRevision: await revision(delta.teamEntryId),
      reason: 'Unpaid balance from last season',
    });
    expect(rejected.status, JSON.stringify(rejected.body)).toBe(200);
    await dispatch();
    const notices = await noticesAbout(delta.teamEntryId);
    expect(notices).toMatchObject([
      {
        title: 'Team not accepted: Delta FC',
        body: `Delta FC was not accepted for ${league}. Open this message in the app to read the reason, or ask the league office.`,
      },
    ]);
    expect(JSON.stringify(notices)).not.toContain('Unpaid balance');
  });

  it('SPK-COMP-004, SPK-COMMS-002: the captains of an accepted team taken out of the season are told once, without the staff reason', async () => {
    const lima = await team('Lima FC');
    const approved = await post(`/team-entries/${lima.teamEntryId}/approve`, {
      expectedRevision: await revision(lima.teamEntryId),
    });
    expect(approved.status, JSON.stringify(approved.body)).toBe(200);
    await dispatch();
    const withdrawn = await post(`/team-entries/${lima.teamEntryId}/withdraw`, {
      expectedRevision: await revision(lima.teamEntryId),
      reason: 'Two players moved away',
    });
    expect(withdrawn.status, JSON.stringify(withdrawn.body)).toBe(200);
    await dispatch();
    await dispatch();
    const notices = await noticesAbout(lima.teamEntryId);
    expect(notices.map((n) => n.title)).toEqual([
      'Team accepted: Lima FC',
      'Team withdrawn: Lima FC',
    ]);
    expect(notices[1]).toMatchObject({
      kind: 'registration_outcome',
      body: `Lima FC was taken out of ${league} and plays no more games in it. If the team still has games on the schedule, the league decides what happens to each one. Ask the front desk about anything that was paid for the team, or if you did not expect this.`,
    });
    expect(JSON.stringify(notices)).not.toContain('moved away');
  });

  it('SPK-COMP-004: an accepted team’s captains are told once when it gets its division, and once when it moves; the staff reason stays out', async () => {
    const first = await createDivisionFixture(t, {
      seasonId: roomy.seasonId,
      name: 'Division 2',
      facilityId: t.facilityId,
    });
    const second = await createDivisionFixture(t, { seasonId: roomy.seasonId, name: 'Division 3' });
    const golf = await team('Golf FC', roomy.seasonId);
    const place = async (divisionId: string, reason?: string) => {
      const res = await post(`/team-entries/${golf.teamEntryId}/division`, {
        divisionId,
        expectedRevision: await revision(golf.teamEntryId),
        ...(reason ? { reason } : {}),
      });
      expect(res.status, JSON.stringify(res.body)).toBe(200);
    };
    const approved = await post(`/team-entries/${golf.teamEntryId}/approve`, {
      expectedRevision: await revision(golf.teamEntryId),
    });
    expect(approved.status, JSON.stringify(approved.body)).toBe(200);
    await dispatch();
    await place(first);
    await dispatch();
    await place(second, 'Too strong for Division 2');
    await dispatch();

    const notices = await noticesAbout(golf.teamEntryId);
    expect(notices.map((n) => [n.title, n.body])).toEqual([
      [
        'Team accepted: Golf FC',
        `Golf FC is accepted for ${roomy.league}. Open the team in the app to invite players and see what is still needed.`,
      ],
      [
        'Division set: Golf FC',
        `Golf FC will play in Division 2 of ${roomy.league}. Open the team in the app to see its games once they are published.`,
      ],
      [
        'New division: Golf FC',
        `Golf FC was moved to Division 3 of ${roomy.league}. Its games will be in Division 3. Open the team in the app to see them once they are published.`,
      ],
    ]);
    for (const notice of notices.slice(1)) {
      expect(notice).toMatchObject({
        kind: 'registration_outcome',
        category: 'operational',
        protected: true,
      });
      const recipients = await recipientsOf(t.db, t.organizationId, notice.id);
      expect(recipients.map((r) => r.person_id).sort()).toEqual(golf.captains);
    }

    await t.db
      .updateTable('outbox_events')
      .set({ status: 'pending', locked_until: null, dispatched_at: null })
      .where('event_type', '=', CompetitionEvents.teamEntryPlaced.type)
      .execute();
    await dispatch();
    expect(await noticesAbout(golf.teamEntryId)).toHaveLength(3);
  });

  it('SPK-COMP-004: a team moved twice before anyone was told hears its last division once, and a division named by the acceptance is not told again', async () => {
    const first = await createDivisionFixture(t, { seasonId: roomy.seasonId, name: 'Division 4' });
    const second = await createDivisionFixture(t, { seasonId: roomy.seasonId, name: 'Division 5' });
    const hotel = await team('Hotel FC', roomy.seasonId);
    for (const step of [
      { path: 'approve', body: {} },
      { path: 'division', body: { divisionId: first } },
      { path: 'division', body: { divisionId: second, reason: 'Balance' } },
    ]) {
      const res = await post(`/team-entries/${hotel.teamEntryId}/${step.path}`, {
        ...step.body,
        expectedRevision: await revision(hotel.teamEntryId),
      });
      expect(res.status, JSON.stringify(res.body)).toBe(200);
    }
    await dispatch();
    const bodies = (await noticesAbout(hotel.teamEntryId)).map((n) => n.body);
    expect(bodies.filter((body) => body.includes('Division 5'))).toHaveLength(1);
    expect(bodies.some((body) => body.includes('Division 4'))).toBe(false);
  });

  it('SPK-COMP-006: a team declined from the waiting list is told once, by the waiting list notice', async () => {
    const echo = await team('Echo FC');
    const waiting = await post(`/team-entries/${echo.teamEntryId}/wait`, {
      expectedRevision: await revision(echo.teamEntryId),
    });
    expect(waiting.status, JSON.stringify(waiting.body)).toBe(200);
    await dispatch();
    const rejected = await post(`/team-entries/${echo.teamEntryId}/reject`, {
      expectedRevision: await revision(echo.teamEntryId),
      reason: 'The season started',
    });
    expect(rejected.status, JSON.stringify(rejected.body)).toBe(200);
    await dispatch();
    expect((await noticesAbout(echo.teamEntryId)).map((n) => n.title)).toEqual([
      'On the waiting list: Echo FC',
      'No longer waiting: Echo FC',
    ]);
  });
});
