import { newId, type DomainEvent, type EventPayload } from '@sportspark/contracts';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { UnitOfWork } from '../../../kernel';
import { createTestApp, type TestApp } from '../../../testing';
import {
  assignTeamRoleFixture,
  createFixtureFixture,
  createSeasonFixture,
  createTeamEntryFixture,
  type MatchEvents,
} from '../../competition';
import {
  authHeaderForPerson,
  createAccountFixture,
  createPersonFixture,
  createStaffMemberFixture,
} from '../../identity';
import { SupportModule } from '../../support';
import { DisputeNotices } from '../services/dispute-notices';
import { dispatchOutbox, recipientsOf } from '../testing/communications-fixtures';
import { withDeclaredPortDoubles } from './support';

/**
 * SPK-RESULT-005, SPK-COMMS-002, SPK-UX-006: a dispute is work in the league manager's queue until
 * it is settled, an ordered replay leaves the game to add, and the captains hear that the dispute
 * arrived and what was decided. The reason staff wrote goes to nobody.
 */
describe('disputes reach the league manager and the captains (SPK-RESULT-005, SPK-COMMS-002, SPK-UX-006)', () => {
  let t: TestApp;
  let org: string;
  let manager: Record<string, string>;
  let seasonId: string;
  let home: { captain: string; coCaptain: string; teamEntryId: string };
  let away: { captain: string; coCaptain: string; teamEntryId: string };

  async function person(): Promise<string> {
    const personId = await createPersonFixture(t, { kind: 'adult' });
    await createAccountFixture(t, { personId });
    return personId;
  }

  async function team(teamName: string) {
    const captain = await person();
    const coCaptain = await person();
    const { teamEntryId } = await createTeamEntryFixture(t, {
      seasonId,
      captainPersonId: captain,
      teamName,
    });
    await assignTeamRoleFixture(t, { teamEntryId, personId: coCaptain, role: 'co_captain' });
    return { captain, coCaptain, teamEntryId };
  }

  beforeAll(async () => {
    t = await createTestApp({
      configure: withDeclaredPortDoubles,
      imports: [SupportModule],
      principalResolver: 'module',
      clockStart: '2026-11-08T17:00:00Z',
    });
    org = t.organizationId;
    const { personId } = await createStaffMemberFixture(t, { roles: ['league_manager'] });
    manager = await authHeaderForPerson(t, personId);
    seasonId = (await createSeasonFixture(t, { status: 'active' })).seasonId;
    home = await team('Comets');
    away = await team('Meteors');
  });
  afterAll(async () => {
    await t.close();
  });

  const post = (path: string, header: Record<string, string>, body: object) =>
    t.http.post(`/v1${path}`).set(header).set('Idempotency-Key', newId()).send(body);

  /** A game of the two teams, and the away captain's dispute about it. */
  async function dispute() {
    const fixtureId = await createFixtureFixture(t, {
      seasonId,
      homeEntryId: home.teamEntryId,
      awayEntryId: away.teamEntryId,
    });
    const res = await post(
      `/fixtures/${fixtureId}/disputes`,
      await authHeaderForPerson(t, away.captain),
      { teamEntryId: away.teamEntryId, reason: 'The score was written down wrong.' },
    );
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect((await dispatchOutbox(t.app)).dead).toBe(0);
    return { fixtureId, id: res.body.id as string, revision: res.body.revision as number };
  }

  async function decide(
    of: { id: string; revision: number },
    body: { decision: string; publicationConsequence: string },
  ) {
    const res = await post(`/disputes/${of.id}/decide`, manager, {
      action: 'decide',
      expectedRevision: of.revision,
      reason: 'Internal note: the referee mixed up the teams.',
      ...body,
    });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect((await dispatchOutbox(t.app)).dead).toBe(0);
  }

  async function noticesAbout(fixtureId: string) {
    const rows = await t.db
      .selectFrom('notifications')
      .selectAll()
      .where('organization_id', '=', org)
      .where('subject_type', '=', 'fixture')
      .where('subject_id', '=', fixtureId)
      .orderBy('created_at')
      .orderBy('id')
      .execute();
    return Promise.all(
      rows.map(async (row) => ({
        title: row.title,
        body: row.body,
        protected: row.protected,
        to: (await recipientsOf(t.db, org, row.id)).map((r) => r.person_id).sort(),
      })),
    );
  }

  const tasksOf = async (category: string, affectedId: string) =>
    (
      await t.db
        .selectFrom('operational_exceptions')
        .selectAll()
        .where('organization_id', '=', org)
        .where('category', '=', category)
        .where('affected_id', '=', affectedId)
        .execute()
    ).map((row) => ({ title: row.title, status: row.status, queue: row.owner_queue }));

  it('SPK-RESULT-005: a submitted dispute is one task of the league manager and a receipt for the team’s captains', async () => {
    const of = await dispute();
    expect(await tasksOf('competition.dispute_open', of.id)).toEqual([
      {
        title: 'Decide the dispute about Comets vs Meteors',
        status: 'open',
        queue: 'league_manager',
      },
    ]);
    expect(await noticesAbout(of.fixtureId)).toEqual([
      {
        title: 'Dispute received: Comets vs Meteors',
        body: 'We have your dispute about Comets vs Meteors. The league will review it and tell you what it decides.',
        protected: true,
        to: [away.captain, away.coCaptain].sort(),
      },
    ]);
    // SPK-UX-006: the task opens the game's disputes.
    const listed = await t.http.get('/v1/exceptions?status=open').set(manager);
    expect(listed.status, JSON.stringify(listed.body)).toBe(200);
    const task = (
      listed.body.items as Array<{ affected: { id: string }; nextActions: Array<{ href: string }> }>
    ).find((item) => item.affected?.id === of.id);
    expect(task?.nextActions.map((action) => action.href)).toContain(
      `/v1/fixtures/${of.fixtureId}/disputes`,
    );
  });

  it('SPK-RESULT-005: an upheld dispute with a replay closes the task, leaves the game to add, and tells both teams', async () => {
    const of = await dispute();
    await decide(of, { decision: 'upheld', publicationConsequence: 'replay_ordered' });
    expect(await tasksOf('competition.dispute_open', of.id)).toMatchObject([
      { status: 'resolved' },
    ]);
    expect(await tasksOf('competition.replay_to_schedule', of.fixtureId)).toEqual([
      { title: 'Add the replay of Comets vs Meteors', status: 'open', queue: 'league_manager' },
    ]);
    const decided = (await noticesAbout(of.fixtureId))[1];
    expect(decided).toEqual({
      title: 'Dispute decided: Comets vs Meteors',
      body: 'The league agreed with the dispute about Comets vs Meteors. The game will be played again. You will hear when it has a date.',
      protected: true,
      to: [home.captain, home.coCaptain, away.captain, away.coCaptain].sort(),
    });
  });

  it('SPK-RESULT-005: a rejected dispute says that the result stands, never why staff decided so', async () => {
    const of = await dispute();
    await decide(of, { decision: 'rejected', publicationConsequence: 'result_stands' });
    const notices = await noticesAbout(of.fixtureId);
    expect(notices[1]?.body).toBe(
      'The league did not agree with the dispute about Comets vs Meteors. The result stands.',
    );
    expect(JSON.stringify(notices)).not.toContain('Internal note');
    expect(await tasksOf('competition.replay_to_schedule', of.fixtureId)).toEqual([]);
  });

  it('SPK-RESULT-005: a withdrawn dispute closes the task and tells nobody', async () => {
    const of = await dispute();
    const res = await post(
      `/disputes/${of.id}/withdraw`,
      await authHeaderForPerson(t, away.captain),
      { expectedRevision: of.revision, reason: 'Settled between us.' },
    );
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    await dispatchOutbox(t.app);
    expect(await tasksOf('competition.dispute_open', of.id)).toMatchObject([
      { status: 'resolved' },
    ]);
    expect(await noticesAbout(of.fixtureId)).toHaveLength(1);
  });

  it('§4.11: a redelivered decision composes nothing new', async () => {
    const of = await dispute();
    await decide(of, { decision: 'upheld', publicationConsequence: 'correction_required' });
    const event = await t.db
      .selectFrom('outbox_events')
      .selectAll()
      .where('event_type', '=', 'competition.dispute_changed')
      .where('aggregate_id', '=', of.id)
      .executeTakeFirstOrThrow();
    await t.app.get(UnitOfWork).run(({ trx }) =>
      t.app.get(DisputeNotices).onDisputeChanged(trx, {
        id: event.id,
        type: event.event_type,
        organizationId: org,
        payload: event.payload,
        correlationId: null,
      } as unknown as DomainEvent<EventPayload<typeof MatchEvents.disputeChanged>>),
    );
    const notices = await noticesAbout(of.fixtureId);
    expect(notices).toHaveLength(2);
    expect(notices[1]?.body).toContain('The league will correct the result.');
  });
});
