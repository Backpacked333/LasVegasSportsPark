import { newId, type DomainEvent, type EventPayload } from '@sportspark/contracts';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Outbox, UnitOfWork } from '../../../kernel';
import { createTestApp, type TestApp } from '../../../testing';
import {
  CompetitionModule,
  MatchEvents,
  addRosterMemberFixture,
  assignTeamRoleFixture,
  createSeasonFixture,
  createTeamEntryFixture,
  type SeasonFixture,
} from '../../competition';
import {
  createAccountFixture,
  createPersonFixture,
  createRelationshipFixture,
} from '../../identity';
import { CommunicationsModule } from '../communications.module';
import { SuspensionNotices } from '../services/suspension-notices';
import { dispatchOutbox, recipientsOf } from '../testing/communications-fixtures';
import { withDeclaredPortDoubles } from './support';

type Payload = EventPayload<typeof MatchEvents.suspensionChanged>;

/**
 * SPK-AT-013, SPK-COMMS-002 (`communications.notify_suspension`): the player and the captains of
 * their teams learn that a suspension took effect, was served or was lifted. Nobody is told why.
 */
describe('suspension notices (SPK-AT-013, SPK-COMMS-002, SPK-DISC-004)', () => {
  let t: TestApp;
  let org: string;
  let season: SeasonFixture;
  let captain: string;
  let coCaptain: string;
  let player: string;
  let teamEntryId: string;

  async function adult(name: string): Promise<string> {
    const personId = await createPersonFixture(t, {
      kind: 'adult',
      givenName: name,
      familyName: 'Reed',
    });
    await createAccountFixture(t, { personId });
    return personId;
  }

  beforeAll(async () => {
    t = await createTestApp({
      configure: withDeclaredPortDoubles,
      imports: [CommunicationsModule, CompetitionModule],
      principalResolver: 'module',
      clockStart: '2027-01-15T12:00:00Z',
    });
    org = t.organizationId;
    season = await createSeasonFixture(t, { status: 'active' });
    captain = await adult('Casey');
    coCaptain = await adult('Robin');
    player = await adult('Jordan');
    const entry = await createTeamEntryFixture(t, {
      seasonId: season.seasonId,
      captainPersonId: captain,
      teamName: 'Comets',
    });
    teamEntryId = entry.teamEntryId;
    await addRosterMemberFixture(t, { teamEntryId, personId: player });
    await addRosterMemberFixture(t, { teamEntryId, personId: coCaptain });
    await assignTeamRoleFixture(t, { teamEntryId, personId: coCaptain, role: 'co_captain' });
  });
  afterAll(async () => {
    await t.close();
  });

  const payloadOf = (overrides: Partial<Payload>): Payload => ({
    suspensionId: newId(),
    subjectPersonId: player,
    status: 'active',
    previousStatus: 'proposed',
    matchesServed: 0,
    servedFixtureId: null,
    matchCount: 2,
    effectiveFrom: null,
    effectiveTo: null,
    competitionIds: [season.competitionId],
    ...overrides,
  });

  /** Announces the change and returns every notice it became. */
  async function announce(payload: Payload) {
    await t.app.get(UnitOfWork).run(async ({ trx }) => {
      await t.app.get(Outbox).enqueue(trx, MatchEvents.suspensionChanged, {
        organizationId: org,
        aggregateType: 'suspension',
        aggregateId: payload.suspensionId,
        payload,
      });
    });
    expect((await dispatchOutbox(t.app)).dead).toBe(0);
    return noticesAbout(payload.suspensionId);
  }

  async function noticesAbout(suspensionId: string) {
    const rows = await t.db
      .selectFrom('notifications')
      .selectAll()
      .where('organization_id', '=', org)
      .where('subject_type', '=', 'suspension')
      .where('subject_id', '=', suspensionId)
      .orderBy('created_at')
      .orderBy('id')
      .execute();
    return Promise.all(
      rows.map(async (row) => ({
        ...row,
        to: (await recipientsOf(t.db, org, row.id)).map((r) => r.person_id).sort(),
      })),
    );
  }

  const [toPlayer, toCaptains] = [
    (n: { to: string[] }) => n.to.includes(player),
    (n: { to: string[] }) => !n.to.includes(player),
  ];

  it('SPK-AT-013: a suspension that takes effect tells the player and the captains how long, never why', async () => {
    const notices = await announce(payloadOf({}));
    expect(notices).toHaveLength(2);
    const own = notices.find(toPlayer);
    const team = notices.find(toCaptains);
    expect(own).toMatchObject({
      title: 'Suspended from playing',
      body: 'Jordan Reed is suspended and may not play with Comets in the next 2 games. The league office can tell you why and what you can do if you disagree.',
      category: 'operational',
      protected: true,
      to: [player],
    });
    expect(team).toMatchObject({
      title: 'A player may not play: Comets',
      body: 'Jordan Reed may not play with Comets in the next 2 games. Please plan without them.',
      category: 'operational',
      protected: true,
      to: [captain, coCaptain].sort(),
    });
  });

  it('SPK-SCHED-008: a suspension for a period names its end on the facility’s clock', async () => {
    const notices = await announce(
      payloadOf({
        matchCount: null,
        effectiveTo: '2027-02-01T07:59:00.000Z',
        competitionIds: null,
      }),
    );
    expect(notices.find(toCaptains)?.body).toBe(
      'Jordan Reed may not play with Comets until Sun, Jan 31, 11:59 PM. Please plan without them.',
    );
  });

  it('SPK-COMMS-002: served and lifted suspensions are announced once each; a game served on the way is not', async () => {
    const suspensionId = newId();
    expect(
      await announce(payloadOf({ suspensionId, previousStatus: 'active', matchesServed: 1 })),
    ).toEqual([]);
    const served = await announce(
      payloadOf({ suspensionId, status: 'served', previousStatus: 'active', matchesServed: 2 }),
    );
    expect(served.map((n) => n.title).sort()).toEqual([
      'A player may play again: Comets',
      'Suspension over',
    ]);
    const lifted = await announce(payloadOf({ status: 'overturned', previousStatus: 'active' }));
    expect(lifted.find(toPlayer)?.body).toBe(
      'The league lifted the suspension of Jordan Reed. It no longer keeps Jordan Reed from playing.',
    );
    expect(lifted.find(toCaptains)?.body).toContain('from playing with Comets');
  });

  it('SPK-DISC-003: a proposal, and a proposal turned down, are announced to nobody', async () => {
    expect(await announce(payloadOf({ status: 'proposed', previousStatus: null }))).toEqual([]);
    expect(await announce(payloadOf({ status: 'overturned', previousStatus: 'proposed' }))).toEqual(
      [],
    );
  });

  it('SPK-DISC-002: only the captains of teams in the suspension’s competitions are told', async () => {
    const notices = await announce(payloadOf({ competitionIds: [newId()] }));
    expect(notices).toHaveLength(1);
    expect(notices[0]).toMatchObject({
      to: [player],
      body: expect.stringContaining('may not play in the next 2 games. The league office'),
    });
  });

  it('SPK-COMMS-003: a suspended child’s guardian is told, and a suspended captain is told once', async () => {
    const guardian = await adult('Morgan');
    const child = await createPersonFixture(t, {
      kind: 'child',
      givenName: 'Ava',
      familyName: 'Lane',
      dateOfBirth: '2013-03-21',
    });
    await createRelationshipFixture(t, {
      actorPersonId: guardian,
      subjectPersonId: child,
      permissions: ['view', 'receive_messages'],
    });
    await addRosterMemberFixture(t, { teamEntryId, personId: child });
    const about = await announce(payloadOf({ subjectPersonId: child, matchCount: 1 }));
    expect(about.find((n) => n.to.includes(guardian))).toMatchObject({
      to: [guardian],
      body: expect.stringContaining(
        'Ava Lane is suspended and may not play with Comets in the next game',
      ),
    });
    const own = await announce(payloadOf({ subjectPersonId: coCaptain, matchCount: 1 }));
    expect(own.map((n) => n.to).sort()).toEqual([[coCaptain], [captain]].sort());
  });

  it('§4.11: a redelivered change composes nothing new', async () => {
    const payload = payloadOf({});
    expect(await announce(payload)).toHaveLength(2);
    const event = await t.db
      .selectFrom('outbox_events')
      .select('id')
      .where('aggregate_id', '=', payload.suspensionId)
      .executeTakeFirstOrThrow();
    await t.db
      .updateTable('outbox_events')
      .set({ status: 'pending', dispatched_at: null })
      .where('id', '=', event.id)
      .execute();
    await dispatchOutbox(t.app);
    await t.app.get(UnitOfWork).run(({ trx }) =>
      t.app.get(SuspensionNotices).onSuspensionChanged(trx, {
        id: event.id,
        type: MatchEvents.suspensionChanged.type,
        organizationId: org,
        aggregateType: 'suspension',
        aggregateId: payload.suspensionId,
        payload,
        correlationId: null,
        operationId: null,
        occurredAt: t.clock.now().toISOString(),
      } as unknown as DomainEvent<Payload>),
    );
    expect(await noticesAbout(payload.suspensionId)).toHaveLength(2);
  });
});
