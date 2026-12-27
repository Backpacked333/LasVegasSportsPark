import { newId, type DomainEvent, type EventPayload } from '@sportspark/contracts';
import { seedOrganization } from '@sportspark/db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { OutboxDispatcher, UnitOfWork } from '../../../kernel';
import type { TestApp } from '../../../testing';
import { at, seedPitchWithHalves, type PitchFixture } from '../../scheduling';
import { CompetitionEvents } from '../competition.events';
import { WithdrawnTeamGames } from '../services/withdrawn-team-games.service';
import {
  createDivisionFixture,
  createFixtureFixture,
  createSeasonFixture,
  createTeamEntryFixture,
  type SeasonFixture,
} from '../testing/competition-fixtures';
import { adultCustomer, competitionTestApp, key, staffMember, type Actor } from './support';

type StatusChanged = EventPayload<typeof CompetitionEvents.teamEntryStatusChanged>;
type FixtureChanged = EventPayload<typeof CompetitionEvents.fixtureChanged>;

/**
 * SPK-UX-006, SPK-COMP-004, SPK-SCHED-009: a team that leaves the season leaves its games on the
 * schedule. The league manager is asked once what happens to them, and the item ends when none of
 * them is ahead any more.
 */
describe('SPK-UX-006, SPK-COMP-004: the games of a team that left the season', () => {
  let t: TestApp;
  let league: Actor;
  let pitch: PitchFixture;
  let dispatcher: OutboxDispatcher;
  let season: SeasonFixture;
  let divisionId: string;
  let leagueName: string;

  beforeAll(async () => {
    t = await competitionTestApp();
    league = await staffMember(t, ['league_manager']);
    dispatcher = t.app.get(OutboxDispatcher);
    pitch = await seedPitchWithHalves(t.db, {
      organizationId: t.organizationId,
      facilityId: t.facilityId,
      name: 'Pitch 1',
    });
    ({ season, divisionId } = await newSeason('Winter 2027'));
    const { name } = await t.db
      .selectFrom('competitions')
      .select('name')
      .where('id', '=', season.competitionId)
      .executeTakeFirstOrThrow();
    leagueName = `${name}, Winter 2027`;
  });
  afterAll(async () => {
    await t?.close();
  });

  async function newSeason(name: string) {
    const created = await createSeasonFixture(t, { status: 'active', name });
    return {
      season: created,
      divisionId: await createDivisionFixture(t, { seasonId: created.seasonId }),
    };
  }

  const team = async (
    teamName: string,
    options: { seasonId?: string; divisionId?: string; status?: 'applied' | 'approved' } = {},
  ) =>
    (
      await createTeamEntryFixture(t, {
        seasonId: options.seasonId ?? season.seasonId,
        divisionId: options.divisionId ?? divisionId,
        captainPersonId: (await adultCustomer(t)).personId,
        teamName,
        status: options.status,
      })
    ).teamEntryId;

  const send = async (method: 'post' | 'patch', path: string, body: object, status: number) => {
    const res = await t.http[method](`/v1${path}`)
      .set(league.header)
      .set('Idempotency-Key', key())
      .send(body);
    expect(res.status, JSON.stringify(res.body)).toBe(status);
    return res.body;
  };

  let slot = 0;
  /** A game at its own hour, so that no two of this file ever meet on the pitch. */
  const time = (day: string) => {
    const hour = 8 + ((slot += 1) % 13);
    return {
      facilityId: t.facilityId,
      resourceIds: [pitch.pitchId],
      scheduledStart: at(day, `${String(hour).padStart(2, '0')}:00`),
      scheduledEnd: at(day, `${String(hour).padStart(2, '0')}:50`),
    };
  };
  const game = async (homeEntryId: string, awayEntryId: string, day: string | null) =>
    (
      await send(
        'post',
        '/fixtures',
        {
          seasonId: season.seasonId,
          divisionId,
          homeEntryId,
          awayEntryId,
          ...(day ? { schedule: time(day) } : {}),
        },
        201,
      )
    ).fixture.id as string;

  const revisionOf = async (table: 'team_entries' | 'fixtures' | 'seasons', id: string) =>
    (await t.db.selectFrom(table).select('revision').where('id', '=', id).executeTakeFirstOrThrow())
      .revision;

  const leave = async (id: string, how: 'withdraw' | 'reject' = 'withdraw') =>
    send(
      'post',
      `/team-entries/${id}/${how}`,
      { expectedRevision: await revisionOf('team_entries', id), reason: 'Two players moved away' },
      200,
    );
  const change = async (id: string, body: object) =>
    send(
      'patch',
      `/fixtures/${id}`,
      { expectedRevision: await revisionOf('fixtures', id), reason: 'The team left', ...body },
      200,
    );
  const forfeit = async (id: string, forfeitingEntryId: string) => {
    const result = await send(
      'post',
      `/fixtures/${id}/results`,
      { classification: 'forfeit', homeScore: 0, awayScore: 3, forfeitingEntryId },
      201,
    );
    await send('post', `/results/${result.id}/publish`, { expectedRevision: result.revision }, 200);
  };

  const drain = async () => {
    for (let i = 0; i < 3; i += 1) {
      const pass = await dispatcher.runOnce(500);
      expect(pass.dead).toBe(0);
      expect(pass.retried).toBe(0);
    }
  };
  const asked = async (teamEntryId: string) => {
    await drain();
    return t.db
      .selectFrom('operational_exceptions')
      .select(['title', 'status', 'owner_queue', 'affected_type', 'facility_id', 'details'])
      .where('category', '=', 'competition.withdrawn_team_games')
      .where('affected_id', '=', teamEntryId)
      .execute();
  };
  const statusOf = async (teamEntryId: string) => (await asked(teamEntryId)).map((e) => e.status);

  const eventOf = <T>(type: string, payload: T): DomainEvent<T> => ({
    id: newId(),
    type,
    organizationId: t.organizationId,
    aggregateType: 'team_entry',
    aggregateId: newId(),
    occurredAt: t.clock.now().toISOString(),
    payload,
    correlationId: null,
    causationId: null,
    operationId: null,
  });
  const left = (teamEntryId: string, seasonId = season.seasonId) =>
    eventOf<StatusChanged>(CompetitionEvents.teamEntryStatusChanged.type, {
      teamEntryId,
      seasonId,
      teamId: newId(),
      status: 'withdrawn',
      previousStatus: 'approved',
      divisionId: null,
      reason: null,
    });

  it('one item names the team, the league, how many games are ahead and the next one; a repeated delivery adds nothing, even after somebody closed it', async () => {
    const [lions, tigers] = [await team('Lions'), await team('Tigers')];
    await game(lions, tigers, '2027-01-23');
    await game(tigers, lions, '2027-01-16');
    const undated = await game(lions, tigers, null);
    expect(await asked(lions)).toEqual([]);

    await leave(lions);
    const items = await asked(lions);
    expect(items).toEqual([
      {
        title: expect.stringMatching(
          new RegExp(
            `^Lions was withdrawn from ${leagueName} and still has games ahead \\(3 when it left, the first on Jan 16, 2027, \\d+:00 [AP]M P[SD]T\\)\\. They stay on the schedule until somebody decides about each one$`,
          ),
        ) as string,
        status: 'open',
        owner_queue: 'league_manager',
        affected_type: 'team_entry',
        facility_id: t.facilityId,
        details: expect.objectContaining({
          teamEntryId: lions,
          seasonId: season.seasonId,
          gamesWhenLeft: 3,
        }) as object,
      },
    ]);
    // The other team did not leave, and nothing was decided for anybody.
    expect(await asked(tigers)).toEqual([]);
    expect(
      (await t.db.selectFrom('fixtures').select('status').where('id', '=', undated).execute()).map(
        (f) => f.status,
      ),
    ).toEqual(['unscheduled']);

    const again = () =>
      t.app
        .get(UnitOfWork)
        .run(({ trx }) => t.app.get(WithdrawnTeamGames).teamLeft(trx, left(lions)));
    await again();
    expect(await statusOf(lions)).toEqual(['open']);
    await t.db
      .updateTable('operational_exceptions')
      .set({ status: 'closed', closed_at: t.clock.now() })
      .where('category', '=', 'competition.withdrawn_team_games')
      .where('affected_id', '=', lions)
      .execute();
    await again();
    expect(await statusOf(lions)).toEqual(['closed']);
  });

  it('nothing is asked for a team without a game ahead: none at all, only a bye, only canceled ones', async () => {
    const [idle, bye, off, other] = [
      await team('Idle'),
      await team('Bye'),
      await team('Called off'),
      await team('Other'),
    ];
    await createFixtureFixture(t, { seasonId: season.seasonId, divisionId, homeEntryId: bye });
    await change(await game(off, other, '2027-01-30'), { action: 'cancel' });
    for (const id of [idle, bye, off]) await leave(id);
    for (const id of [idle, bye, off]) expect(await asked(id)).toEqual([]);
  });

  it('an application that is not accepted is asked about too when it already had a game', async () => {
    const [early, other] = [await team('Early', { status: 'applied' }), await team('Host')];
    const only = await game(early, other, null);
    await leave(early, 'reject');
    const [item] = await asked(early);
    expect(item).toMatchObject({
      status: 'open',
      title: `Early was not accepted for ${leagueName} and still has games ahead (1 when it left, none with a date yet). They wait until somebody decides about each one`,
    });
    await change(only, { action: 'cancel' });
    expect(await statusOf(early)).toEqual(['resolved']);
  });

  it('the item ends with the last game: one canceled, one forfeited, a postponed one counts until it is decided', async () => {
    const [bears, wolves] = [await team('Bears'), await team('Wolves')];
    const first = await game(bears, wolves, '2027-02-06');
    const second = await game(wolves, bears, '2027-02-13');
    const third = await game(bears, wolves, '2027-02-20');
    await leave(bears);
    expect(await statusOf(bears)).toEqual(['open']);
    await change(first, { action: 'cancel' });
    expect(await statusOf(bears)).toEqual(['open']);
    await change(second, { action: 'postpone' });
    expect(await statusOf(bears)).toEqual(['open']);
    await forfeit(third, bears);
    expect(await statusOf(bears)).toEqual(['open']);
    await change(second, { action: 'cancel' });
    expect(await statusOf(bears)).toEqual(['resolved']);
  });

  it('the item ends when the last game is given to another team', async () => {
    const [hawks, owls, foxes] = [await team('Hawks'), await team('Owls'), await team('Foxes')];
    const only = await game(hawks, owls, '2027-02-27');
    await leave(hawks);
    expect(await statusOf(hawks)).toEqual(['open']);
    // No command changes the teams of a game today; whatever does it announces a changed game.
    await t.db
      .updateTable('fixtures')
      .set({ home_entry_id: foxes })
      .where('id', '=', only)
      .execute();
    await change(only, { action: 'edit', notes: 'Foxes play instead' });
    expect(await statusOf(hawks)).toEqual(['resolved']);
  });

  it('the item ends when the last game is over, although nobody recorded a result; a moved game is waited for', async () => {
    const { season: later, divisionId: laterDivision } = await newSeason('Spring 2027');
    const [rams, bulls] = [
      await team('Rams', { seasonId: later.seasonId, divisionId: laterDivision }),
      await team('Bulls', { seasonId: later.seasonId, divisionId: laterDivision }),
    ];
    const { fixture } = await send(
      'post',
      '/fixtures',
      {
        seasonId: later.seasonId,
        divisionId: laterDivision,
        homeEntryId: rams,
        awayEntryId: bulls,
        schedule: time('2027-03-06'),
      },
      201,
    );
    await leave(rams);
    expect(await statusOf(rams)).toEqual(['open']);
    await change(fixture.id, { action: 'reschedule', schedule: time('2027-03-13') });
    const before = t.clock.now();
    try {
      t.clock.set(new Date('2027-03-08T12:00:00Z'));
      expect(await statusOf(rams)).toEqual(['open']);
      t.clock.set(new Date('2027-03-15T12:00:00Z'));
      expect(await statusOf(rams)).toEqual(['resolved']);
    } finally {
      t.clock.set(before);
    }
  });

  it('a game without a date is no longer ahead once its season is over', async () => {
    const { season: old, divisionId: oldDivision } = await newSeason('Old season');
    const [crows, doves] = [
      await team('Crows', { seasonId: old.seasonId, divisionId: oldDivision }),
      await team('Doves', { seasonId: old.seasonId, divisionId: oldDivision }),
    ];
    await createFixtureFixture(t, {
      seasonId: old.seasonId,
      divisionId: oldDivision,
      homeEntryId: crows,
      awayEntryId: doves,
    });
    await leave(crows);
    expect(await statusOf(crows)).toEqual(['open']);
    await send(
      'patch',
      `/seasons/${old.seasonId}`,
      { expectedRevision: await revisionOf('seasons', old.seasonId), status: 'completed' },
      200,
    );
    expect(await statusOf(crows)).toEqual(['resolved']);
  });

  it('a season that ends with one game on the schedule and one without a date: the item ends when the dated one is over', async () => {
    const { season: last, divisionId: lastDivision } = await newSeason('Last season');
    const [finches, robins] = [
      await team('Finches', { seasonId: last.seasonId, divisionId: lastDivision }),
      await team('Robins', { seasonId: last.seasonId, divisionId: lastDivision }),
    ];
    for (const schedule of [time('2027-01-25'), undefined]) {
      await send(
        'post',
        '/fixtures',
        {
          seasonId: last.seasonId,
          divisionId: lastDivision,
          homeEntryId: finches,
          awayEntryId: robins,
          ...(schedule ? { schedule } : {}),
        },
        201,
      );
    }
    await leave(finches);
    expect(await statusOf(finches)).toEqual(['open']);
    await send(
      'patch',
      `/seasons/${last.seasonId}`,
      { expectedRevision: await revisionOf('seasons', last.seasonId), status: 'completed' },
      200,
    );
    // The game on the schedule still brings an opponent and a referee.
    expect(await statusOf(finches)).toEqual(['open']);
    const before = t.clock.now();
    try {
      t.clock.set(new Date('2027-01-27T12:00:00Z'));
      expect(await statusOf(finches)).toEqual(['resolved']);
    } finally {
      t.clock.set(before);
    }
  });

  it('§4.10: the games of another organization never count, and its teams are never asked about here', async () => {
    const other = await seedOrganization(t.db);
    const { organizationId } = other;
    const theirs = await createSeasonFixture(t, { organizationId, status: 'active' });
    const personId = (await adultCustomer(t, { organizationId })).personId;
    const [theirTeam, theirOther] = [
      await createTeamEntryFixture(t, {
        organizationId,
        seasonId: theirs.seasonId,
        captainPersonId: personId,
        status: 'withdrawn',
      }),
      await createTeamEntryFixture(t, {
        organizationId,
        seasonId: theirs.seasonId,
        captainPersonId: personId,
      }),
    ];
    await createFixtureFixture(t, {
      organizationId,
      seasonId: theirs.seasonId,
      homeEntryId: theirTeam.teamEntryId,
      awayEntryId: theirOther.teamEntryId,
    });
    const mine = await team('Neighbors');
    await leave(mine);
    expect(await asked(mine)).toEqual([]);
    await t.app
      .get(UnitOfWork)
      .run(({ trx }) =>
        t.app.get(WithdrawnTeamGames).teamLeft(trx, left(theirTeam.teamEntryId, theirs.seasonId)),
      );
    expect(await asked(theirTeam.teamEntryId)).toEqual([]);
  });

  it('§4.12: when the team leaves while its last game is called off, no item is left open behind it', async () => {
    const service = t.app.get(WithdrawnTeamGames);
    const uow = t.app.get(UnitOfWork);
    const host = await team('Host team');
    const ids = await Promise.all(Array.from({ length: 6 }, (_, i) => team(`Leaving ${i + 1}`)));
    await Promise.all(
      ids.map(async (id) => {
        const fixtureId = await createFixtureFixture(t, {
          seasonId: season.seasonId,
          divisionId,
          homeEntryId: id,
          awayEntryId: host,
        });
        await t.db
          .updateTable('team_entries')
          .set({
            status: 'withdrawn',
            withdrawn_at: t.clock.now(),
            withdrawn_by: JSON.stringify({ kind: 'staff', actorLabel: 'test' }) as never,
            withdrawal_reason: 'test',
          })
          .where('id', '=', id)
          .execute();
        const called = eventOf<FixtureChanged>(CompetitionEvents.fixtureChanged.type, {
          fixtureId,
          seasonId: season.seasonId,
          homeEntryId: id,
          awayEntryId: host,
          status: 'canceled',
          previousStatus: 'unscheduled',
          schedulingEventId: null,
          scheduledStart: null,
          scheduledEnd: null,
          change: 'canceled',
          reason: null,
        });
        // The two deliveries meet: the item is raised while the cancellation lands.
        await Promise.all([
          uow.run(({ trx }) => service.teamLeft(trx, left(id))),
          (async () => {
            await uow.run(({ trx }) =>
              trx
                .updateTable('fixtures')
                .set({ status: 'canceled' })
                .where('id', '=', fixtureId)
                .execute(),
            );
            await uow.run(({ trx }) => service.gameChanged(trx, called));
          })(),
        ]);
      }),
    );
    for (const id of ids) {
      expect((await statusOf(id)).filter((status) => status === 'open')).toEqual([]);
    }
  });
});
