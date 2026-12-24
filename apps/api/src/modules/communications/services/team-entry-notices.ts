import { Inject, Injectable, type OnModuleInit } from '@nestjs/common';
import { systemPrincipal, type DomainEvent, type EventPayload } from '@sportspark/contracts';
import {
  CLOCK,
  EventHandlerRegistry,
  FacilityDirectory,
  type Clock,
  type Trx,
} from '../../../kernel';
import {
  CompetitionEvents,
  TEAM_ENTRY_QUERY_PORT,
  type TeamEntryQueryPort,
  type TeamEntrySummary,
} from '../../competition';
import { noticeTitle, uniqueStrings } from '../communications.shared';
import { NotificationsService } from './notifications.service';

type EntryStatusChangedPayload = EventPayload<typeof CompetitionEvents.teamEntryStatusChanged>;
type EntryPlacedPayload = EventPayload<typeof CompetitionEvents.teamEntryPlaced>;

/** The actor communications composes these notices as (an audit label, no authority). */
const ACTOR = 'communications.team_entry_notices';

/**
 * SPK-COMP-004, SPK-COMMS-002 (registration outcome): what a team's captain and co-captains are
 * told when league staff decide on the team's application, when the team is taken out of the
 * season, and when an accepted team gets its division or moves to another. Composed from competition's facts
 * `competition.team_entry_status_changed` and `competition.team_entry_placed` (IF-22); the
 * handlers register themselves here.
 *
 * - `communications.notify_team_entry_decision`: one `registration_outcome` notice when an applied
 *   entry is approved (the league, the season, the division when it has one, and the next step) and
 *   one when it is not accepted. The staff reason is not put into the message (§4.14: a push or an
 *   email says no more than it must); the notice opens the team's page, which shows it. A team that
 *   is not accepted is no longer listed among the captain's teams, so the text sends them to the
 *   notice, not to that list. An applied or approved entry that is withdrawn is told too: whoever
 *   withdrew it, the team no longer plays, and the money of a withdrawn team is decided by a
 *   person (nothing is promised about it). An entry that joins or leaves the waiting list is told
 *   by `team-waiting-notices.ts`; every other change composes nothing.
 * - `communications.notify_team_placed`: one `registration_outcome` notice when an accepted team is
 *   placed in a division, or moved to another one of its season. The division is the one the team
 *   has when the notice is composed: a team moved twice in a row is told once, and a division the
 *   acceptance already named is not told again. The staff reason for a move stays with staff.
 *
 * The notice is operational, protected (who captains which team is participant-private, so
 * recipients are re-checked before dispatch) and keyed on its source event: a replay composes
 * nothing. A decision taken back before the notice went out (the entry has another state by then)
 * is not announced.
 */
@Injectable()
export class TeamEntryNotices implements OnModuleInit {
  constructor(
    private readonly registry: EventHandlerRegistry,
    private readonly notifications: NotificationsService,
    private readonly facilities: FacilityDirectory,
    @Inject(CLOCK) private readonly clock: Clock,
    @Inject(TEAM_ENTRY_QUERY_PORT) private readonly entries: TeamEntryQueryPort,
  ) {}

  onModuleInit(): void {
    this.registry.on<EntryStatusChangedPayload>(
      CompetitionEvents.teamEntryStatusChanged.type,
      'communications.notify_team_entry_decision',
      (event, ctx) => this.onTeamEntryStatusChanged(ctx.trx, event),
      { failureOwner: 'league_manager' },
    );
    this.registry.on<EntryPlacedPayload>(
      CompetitionEvents.teamEntryPlaced.type,
      'communications.notify_team_placed',
      (event, ctx) => this.onTeamEntryPlaced(ctx.trx, event),
      { failureOwner: 'league_manager' },
    );
  }

  async onTeamEntryStatusChanged(
    trx: Trx,
    event: DomainEvent<EntryStatusChangedPayload>,
  ): Promise<void> {
    const { teamEntryId, seasonId, status, previousStatus } = event.payload;
    const decided =
      previousStatus === 'applied' && (status === 'approved' || status === 'rejected');
    const left =
      status === 'withdrawn' && (previousStatus === 'applied' || previousStatus === 'approved');
    if (!decided && !left) return;
    if (await this.alreadyComposed(trx, event)) return;
    const entry = await this.entries.findTeamEntry(event.organizationId, teamEntryId, trx);
    if (!entry || entry.status !== status) return;
    const subjects = await this.captains(trx, entry);
    if (subjects.length === 0) return;
    const season = await this.entries.findSeason(event.organizationId, seasonId, trx);
    const league = season ? `${season.competitionName}, ${season.name}` : 'the league';
    const division = entry.divisionId
      ? await this.entries.findDivision(event.organizationId, entry.divisionId, trx)
      : null;
    const facility = division?.facilityId
      ? (await this.facilities.describe(event.organizationId, [division.facilityId], trx)).get(
          division.facilityId,
        )
      : undefined;
    const team = entry.teamName;
    const { title, body } = left
      ? {
          title: 'Team withdrawn: ',
          // Its games stay on the schedule until a person decides about each.
          body: `${team} was taken out of ${league} and plays no more games in it.${
            previousStatus === 'approved'
              ? ' If the team still has games on the schedule, the league decides what happens to each one.'
              : ''
          } Ask the front desk about anything that was paid for the team, or if you did not expect this.`,
        }
      : status === 'approved'
        ? {
            title: 'Team accepted: ',
            body: `${team} is accepted for ${league}${division ? `, in ${division.name}` : ''}. Open the team in the app to invite players and see what is still needed.`,
          }
        : {
            title: 'Team not accepted: ',
            body: `${team} was not accepted for ${league}. Open this message in the app to read the reason, or ask the league office.`,
          };
    await this.notifications.composeAndQueueIn(trx, systemPrincipal(event.organizationId, ACTOR), {
      kind: 'registration_outcome',
      category: 'operational',
      ...(facility ? { facilityId: facility.id } : {}),
      subject: { type: 'team_entry', id: teamEntryId },
      audience: { subjectPersonIds: subjects },
      title: noticeTitle(title, team),
      body,
      detailsAfter: { teamEntryId, seasonId, divisionId: entry.divisionId, status },
      protected: true,
      sourceEventId: event.id,
      correlationId: event.correlationId,
    });
  }

  async onTeamEntryPlaced(trx: Trx, event: DomainEvent<EntryPlacedPayload>): Promise<void> {
    const { teamEntryId, seasonId, divisionId, previousDivisionId } = event.payload;
    if (await this.alreadyComposed(trx, event)) return;
    const entry = await this.entries.findTeamEntry(event.organizationId, teamEntryId, trx);
    // Moved on since, or no longer in the season: the newer fact tells what holds now.
    if (!entry || entry.status !== 'approved' || entry.divisionId !== divisionId) return;
    if ((await this.lastToldDivision(trx, event.organizationId, teamEntryId)) === divisionId)
      return;
    const division = await this.entries.findDivision(event.organizationId, divisionId, trx);
    if (!division) return;
    const subjects = await this.captains(trx, entry);
    if (subjects.length === 0) return;
    const season = await this.entries.findSeason(event.organizationId, seasonId, trx);
    const league = season ? ` of ${season.competitionName}, ${season.name}` : '';
    const team = entry.teamName;
    await this.notifications.composeAndQueueIn(trx, systemPrincipal(event.organizationId, ACTOR), {
      kind: 'registration_outcome',
      category: 'operational',
      ...(division.facilityId ? { facilityId: division.facilityId } : {}),
      subject: { type: 'team_entry', id: teamEntryId },
      audience: { subjectPersonIds: subjects },
      title: noticeTitle(previousDivisionId ? 'New division: ' : 'Division set: ', team),
      body: previousDivisionId
        ? `${team} was moved to ${division.name}${league}. Its games will be in ${division.name}. Open the team in the app to see them once they are published.`
        : `${team} will play in ${division.name}${league}. Open the team in the app to see its games once they are published.`,
      detailsAfter: { teamEntryId, seasonId, divisionId, status: entry.status },
      protected: true,
      sourceEventId: event.id,
      correlationId: event.correlationId,
    });
  }

  /** The division the newest acceptance or placement notice about the entry named, if any. */
  private async lastToldDivision(
    trx: Trx,
    organizationId: string,
    teamEntryId: string,
  ): Promise<string | null> {
    const row = await trx
      .selectFrom('notifications')
      .select('details_after')
      .where('organization_id', '=', organizationId)
      .where('subject_type', '=', 'team_entry')
      .where('subject_id', '=', teamEntryId)
      .where('kind', '=', 'registration_outcome')
      .orderBy('created_at', 'desc')
      .orderBy('id', 'desc')
      .limit(1)
      .executeTakeFirst();
    const told = (row?.details_after as { divisionId?: unknown } | null | undefined)?.divisionId;
    return typeof told === 'string' ? told : null;
  }

  /** The people holding captain or co-captain on the entry at the clock. */
  private async captains(trx: Trx, entry: TeamEntrySummary): Promise<string[]> {
    const holders = await this.entries.roleHolders(
      entry.organizationId,
      entry.id,
      ['captain', 'co_captain'],
      this.clock.now(),
      trx,
    );
    return uniqueStrings(holders.map((holder) => holder.personId));
  }

  /** A replayed event whose notice exists composes nothing (the unique source-event index). */
  private async alreadyComposed(trx: Trx, event: DomainEvent<unknown>): Promise<boolean> {
    const row = await trx
      .selectFrom('notifications')
      .select('id')
      .where('organization_id', '=', event.organizationId)
      .where('source_event_id', '=', event.id)
      .executeTakeFirst();
    return row !== undefined;
  }
}
