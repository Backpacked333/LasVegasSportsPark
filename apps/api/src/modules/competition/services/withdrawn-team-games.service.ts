import { Inject, Injectable } from '@nestjs/common';
import { systemPrincipal, type DomainEvent, type EventPayload } from '@sportspark/contracts';
import type { FixtureStatus } from '@sportspark/db';
import {
  CLOCK,
  FacilityDirectory,
  OperationalExceptions,
  Outbox,
  type Clock,
  type Trx,
} from '../../../kernel';
import { WITHDRAWN_TEAM_GAMES } from '../competition-matches.policy';
import { CompetitionEvents } from '../competition.events';
import { fixtureFacilityId } from '../competition.queries';
import { TEAM_ENTRY_QUERY_PORT, type TeamEntryQueryPort } from '../ports';
import { localDateTime } from './team-entries.service';

type StatusChanged = EventPayload<typeof CompetitionEvents.teamEntryStatusChanged>;
type FixtureChanged = EventPayload<typeof CompetitionEvents.fixtureChanged>;
type SeasonUpdated = EventPayload<typeof CompetitionEvents.seasonUpdated>;
type GamesOverDue = EventPayload<typeof CompetitionEvents.withdrawnTeamGamesOverDue>;

/** The states of a season entry whose team plays no more. */
const OUT = ['withdrawn', 'rejected'] as const;

/**
 * SPK-UX-006, SPK-COMP-004, SPK-SCHED-009: a team that leaves the season leaves its games on the
 * schedule. What happens to each (canceled, forfeited) is a person's decision, so nothing is changed
 * here: the league manager is asked, once per team, and the item ends by itself when no game of the
 * team is ahead any more, however that came about.
 *
 * A game is ahead while it is scheduled and not over, or waits for a date (postponed or not yet
 * scheduled) in a season that is not over. A bye is no game.
 *
 * Every step locks the team's entry first, so the item cannot be raised beside the cancellation of
 * the last game and stay.
 */
@Injectable()
export class WithdrawnTeamGames {
  constructor(
    @Inject(CLOCK) private readonly clock: Clock,
    private readonly exceptions: OperationalExceptions,
    private readonly facilities: FacilityDirectory,
    private readonly outbox: Outbox,
    @Inject(TEAM_ENTRY_QUERY_PORT) private readonly teams: TeamEntryQueryPort,
  ) {}

  /** competition.team_entry_status_changed → the league manager's queue, when games are ahead. */
  async teamLeft(trx: Trx, event: DomainEvent<StatusChanged>): Promise<void> {
    const { organizationId } = event;
    const { teamEntryId, seasonId } = event.payload;
    const entry = (await this.lockedOut(trx, organizationId, seasonId, teamEntryId))[0];
    if (!entry) return;
    // A team leaves a season once: a repeated delivery asks nothing again, not even after somebody
    // closed the item.
    const asked = await this.exceptions.list(
      organizationId,
      {
        category: WITHDRAWN_TEAM_GAMES.category,
        affectedType: 'team_entry',
        affectedId: teamEntryId,
        limit: 1,
      },
      trx,
    );
    if (asked.items.length > 0) return;
    const games = await this.gamesAhead(trx, organizationId, seasonId, teamEntryId);
    const [first] = games;
    if (!first) return;
    const season = await this.teams.findSeason(organizationId, seasonId, trx);
    const facilityId = await fixtureFacilityId(trx, organizationId, {
      venue_facility_id: first.venue_facility_id,
      division_id: entry.division_id,
    });
    const zone = facilityId
      ? (await this.facilities.describe(organizationId, [facilityId], trx)).get(facilityId)
          ?.timezone
      : undefined;
    const left = entry.status === 'rejected' ? 'was not accepted for' : 'was withdrawn from';
    const league = season ? `${season.competitionName}, ${season.name}` : 'the league';
    const next = first.scheduled_start
      ? `the first on ${localDateTime(new Date(first.scheduled_start).toISOString(), zone ?? null)}`
      : 'none with a date yet';
    const stay = first.scheduled_start ? 'stay on the schedule' : 'wait';
    await this.exceptions.raise(trx, {
      organizationId,
      facilityId,
      category: WITHDRAWN_TEAM_GAMES.category,
      severity: WITHDRAWN_TEAM_GAMES.severity,
      title: `${entry.team_name} ${left} ${league} and still has games ahead (${games.length} when it left, ${next}). They ${stay} until somebody decides about each one`,
      affectedType: 'team_entry',
      affectedId: teamEntryId,
      ownerQueue: WITHDRAWN_TEAM_GAMES.ownerQueue,
      dedupeKey: `withdrawn_team_games:${teamEntryId}`,
      details: {
        teamEntryId,
        seasonId,
        gamesWhenLeft: games.length,
        firstGameAt: first.scheduled_start ? new Date(first.scheduled_start).toISOString() : null,
      },
    });
    await this.lookAgainWhenOver(trx, organizationId, seasonId, teamEntryId, games);
  }

  /** competition.fixture_changed: a game was decided, moved or given to another team. */
  async gameChanged(trx: Trx, event: DomainEvent<FixtureChanged>): Promise<void> {
    const { seasonId, homeEntryId, awayEntryId } = event.payload;
    // Every team that left the season, not only the two of the game: one that was replaced in it
    // is no longer named.
    for (const entry of await this.lockedOut(trx, event.organizationId, seasonId)) {
      await this.settle(trx, event.organizationId, seasonId, entry.id, {
        ownGame: entry.id === homeEntryId || entry.id === awayEntryId,
      });
    }
  }

  /** competition.season_updated: a game without a date is not played after its season is over. */
  async seasonChanged(trx: Trx, event: DomainEvent<SeasonUpdated>): Promise<void> {
    const { seasonId, status } = event.payload;
    if (status !== 'completed' && status !== 'archived') return;
    for (const entry of await this.lockedOut(trx, event.organizationId, seasonId)) {
      await this.settle(trx, event.organizationId, seasonId, entry.id, { ownGame: false });
    }
  }

  /** Timer: the last game that had a date when it was set is over. */
  async gamesOver(trx: Trx, event: DomainEvent<GamesOverDue>): Promise<void> {
    const { teamEntryId, seasonId } = event.payload;
    for (const entry of await this.lockedOut(trx, event.organizationId, seasonId, teamEntryId)) {
      await this.settle(trx, event.organizationId, seasonId, entry.id, { ownGame: true });
    }
  }

  /** Ends the open item of the team when none of its games is ahead. */
  private async settle(
    trx: Trx,
    organizationId: string,
    seasonId: string,
    teamEntryId: string,
    { ownGame }: { ownGame: boolean },
  ): Promise<void> {
    const open = (
      await this.exceptions.list(
        organizationId,
        {
          statuses: ['open', 'acknowledged'],
          category: WITHDRAWN_TEAM_GAMES.category,
          affectedType: 'team_entry',
          affectedId: teamEntryId,
          limit: 1,
        },
        trx,
      )
    ).items[0];
    if (!open) return;
    const games = await this.gamesAhead(trx, organizationId, seasonId, teamEntryId);
    if (games.length > 0) {
      if (ownGame) await this.lookAgainWhenOver(trx, organizationId, seasonId, teamEntryId, games);
      return;
    }
    await this.exceptions.transition(
      trx,
      systemPrincipal(organizationId, 'competition.withdrawn_team_games'),
      open.id,
      'resolved',
      { reason: 'No game of the team is ahead any more.', resolution: { teamEntryId } },
    );
  }

  /**
   * Nobody tells that a scheduled game is over when no result is recorded, so the item is looked at
   * again when the last one with a date ends, also while another waits for a date: that one can stop
   * being ahead first (it is called off, its season ends).
   */
  private async lookAgainWhenOver(
    trx: Trx,
    organizationId: string,
    seasonId: string,
    teamEntryId: string,
    games: readonly { status: FixtureStatus; scheduled_end: Date | string | null }[],
  ): Promise<void> {
    const ends = games
      .filter((game) => game.status === 'scheduled')
      .map((game) => new Date(game.scheduled_end!).getTime());
    if (ends.length === 0) return;
    await this.outbox.enqueue(trx, CompetitionEvents.withdrawnTeamGamesOverDue, {
      organizationId,
      aggregateType: 'team_entry',
      aggregateId: teamEntryId,
      payload: { teamEntryId, seasonId },
      availableAt: new Date(Math.max(...ends)),
    });
  }

  /** The entries of the season whose team is out (or the one asked for), locked in one order. */
  private lockedOut(trx: Trx, organizationId: string, seasonId: string, teamEntryId?: string) {
    let query = trx
      .selectFrom('team_entries')
      .innerJoin('teams', (join) =>
        join
          .onRef('teams.organization_id', '=', 'team_entries.organization_id')
          .onRef('teams.id', '=', 'team_entries.team_id'),
      )
      .select([
        'team_entries.id',
        'team_entries.status',
        'team_entries.division_id',
        'teams.name as team_name',
      ])
      .where('team_entries.organization_id', '=', organizationId)
      .where('team_entries.season_id', '=', seasonId)
      .where('team_entries.status', 'in', [...OUT])
      .orderBy('team_entries.id')
      .forNoKeyUpdate('team_entries');
    if (teamEntryId) query = query.where('team_entries.id', '=', teamEntryId);
    return query.execute();
  }

  /** The team's games that are still ahead, the next one first and those without a date last. */
  private gamesAhead(trx: Trx, organizationId: string, seasonId: string, teamEntryId: string) {
    return trx
      .selectFrom('fixtures')
      .innerJoin('seasons', (join) =>
        join
          .onRef('seasons.organization_id', '=', 'fixtures.organization_id')
          .onRef('seasons.id', '=', 'fixtures.season_id'),
      )
      .select([
        'fixtures.id',
        'fixtures.status',
        'fixtures.scheduled_start',
        'fixtures.scheduled_end',
        'fixtures.venue_facility_id',
      ])
      .where('fixtures.organization_id', '=', organizationId)
      .where('fixtures.season_id', '=', seasonId)
      .where('fixtures.away_entry_id', 'is not', null)
      .where((eb) =>
        eb.or([
          eb('fixtures.home_entry_id', '=', teamEntryId),
          eb('fixtures.away_entry_id', '=', teamEntryId),
        ]),
      )
      .where((eb) =>
        eb.or([
          eb.and([
            eb('fixtures.status', '=', 'scheduled'),
            eb('fixtures.scheduled_end', '>', this.clock.now()),
          ]),
          eb.and([
            eb('fixtures.status', 'in', ['unscheduled', 'postponed']),
            eb('seasons.status', 'not in', ['completed', 'archived']),
          ]),
        ]),
      )
      .orderBy('fixtures.scheduled_start', (order) => order.asc().nullsLast())
      .orderBy('fixtures.id')
      .execute();
  }
}
