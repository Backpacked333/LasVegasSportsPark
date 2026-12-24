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

/** The actor communications composes these notices as (an audit label, no authority). */
const ACTOR = 'communications.team_entry_notices';

/**
 * SPK-COMP-004, SPK-COMMS-002 (registration outcome): what a team's captain and co-captains are
 * told when league staff decide on the team's application. Composed from competition's fact
 * `competition.team_entry_status_changed` (IF-22); the handler registers itself here.
 *
 * - `communications.notify_team_entry_decision`: one `registration_outcome` notice when an applied
 *   entry is approved (the league, the season, the division when it has one, and the next step) and
 *   one when it is not accepted. The staff reason is not put into the message (§4.14: a push or an
 *   email says no more than it must); the notice opens the team's page, which shows it. A team that
 *   is not accepted is no longer listed among the captain's teams, so the text sends them to the
 *   notice, not to that list. An entry that joins or leaves the waiting list is told by
 *   `team-waiting-notices.ts`; every other change composes nothing.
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
  }

  async onTeamEntryStatusChanged(
    trx: Trx,
    event: DomainEvent<EntryStatusChangedPayload>,
  ): Promise<void> {
    const { teamEntryId, seasonId, status, previousStatus } = event.payload;
    if (previousStatus !== 'applied' || (status !== 'approved' && status !== 'rejected')) return;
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
    const body =
      status === 'approved'
        ? `${team} is accepted for ${league}${division ? `, in ${division.name}` : ''}. Open the team in the app to invite players and see what is still needed.`
        : `${team} was not accepted for ${league}. Open this message in the app to read the reason, or ask the league office.`;
    await this.notifications.composeAndQueueIn(trx, systemPrincipal(event.organizationId, ACTOR), {
      kind: 'registration_outcome',
      category: 'operational',
      ...(facility ? { facilityId: facility.id } : {}),
      subject: { type: 'team_entry', id: teamEntryId },
      audience: { subjectPersonIds: subjects },
      title: noticeTitle(status === 'approved' ? 'Team accepted: ' : 'Team not accepted: ', team),
      body,
      detailsAfter: { teamEntryId, seasonId, divisionId: entry.divisionId, status },
      protected: true,
      sourceEventId: event.id,
      correlationId: event.correlationId,
    });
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
