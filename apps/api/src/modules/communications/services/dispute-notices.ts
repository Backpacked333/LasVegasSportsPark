import { Inject, Injectable } from '@nestjs/common';
import { systemPrincipal, type DomainEvent, type EventPayload } from '@sportspark/contracts';
import { CLOCK, type Clock, type Trx } from '../../../kernel';
import {
  FIXTURE_PORT,
  TEAM_ENTRY_QUERY_PORT,
  type FixturePort,
  type MatchEvents,
  type TeamEntryQueryPort,
} from '../../competition';
import { noticeTitle, uniqueStrings } from '../communications.shared';
import { NotificationsService } from './notifications.service';

type SubmittedPayload = EventPayload<typeof MatchEvents.disputeSubmitted>;
type ChangedPayload = EventPayload<typeof MatchEvents.disputeChanged>;

/** The actor communications composes these notices as (an audit label, no authority). */
const ACTOR = 'communications.dispute_notices';

/** What follows from a decision, for the captains (SPK-RESULT-005); nothing to add for `none`. */
const CONSEQUENCE: Readonly<Record<string, string>> = {
  result_stands: ' The result stands.',
  correction_required: ' The league will correct the result.',
  replay_ordered: ' The game will be played again. You will hear when it has a date.',
};

/**
 * SPK-COMMS-002, SPK-RESULT-005: the captains hear what becomes of a dispute.
 *
 * - `communications.notify_dispute_submitted` (`competition.dispute_submitted`): the captain and
 *   co-captains of the team that submitted it read that it arrived. One submitted by staff for no
 *   team is announced to nobody.
 * - `communications.notify_dispute_decided` (`competition.dispute_changed`): the captains and
 *   co-captains of both teams read the decision and what follows from it. The reason staff wrote
 *   is not in the event and not in the notice. A dispute under review or withdrawn composes
 *   nothing: there is nothing to act on, and whoever withdrew it knows.
 */
@Injectable()
export class DisputeNotices {
  constructor(
    private readonly notifications: NotificationsService,
    @Inject(CLOCK) private readonly clock: Clock,
    @Inject(TEAM_ENTRY_QUERY_PORT) private readonly entries: TeamEntryQueryPort,
    @Inject(FIXTURE_PORT) private readonly fixtures: FixturePort,
  ) {}

  async onDisputeSubmitted(trx: Trx, event: DomainEvent<SubmittedPayload>): Promise<void> {
    const { submittingTeamEntryId, fixtureId } = event.payload;
    if (!submittingTeamEntryId) return;
    const matchup = await this.matchup(trx, event.organizationId, fixtureId);
    if (!matchup) return;
    await this.tell(trx, event, fixtureId, [submittingTeamEntryId], {
      title: noticeTitle('Dispute received: ', matchup.name),
      body: `We have your dispute about ${matchup.name}. The league will review it and tell you what it decides.`,
    });
  }

  async onDisputeChanged(trx: Trx, event: DomainEvent<ChangedPayload>): Promise<void> {
    const { fixtureId, status, decision, publicationConsequence } = event.payload;
    if (status !== 'decided' || !decision) return;
    const matchup = await this.matchup(trx, event.organizationId, fixtureId);
    if (!matchup) return;
    const outcome =
      decision === 'upheld'
        ? `The league agreed with the dispute about ${matchup.name}.`
        : `The league did not agree with the dispute about ${matchup.name}.`;
    await this.tell(trx, event, fixtureId, matchup.entryIds, {
      title: noticeTitle('Dispute decided: ', matchup.name),
      body: `${outcome}${CONSEQUENCE[publicationConsequence ?? ''] ?? ''}`,
    });
  }

  private async tell(
    trx: Trx,
    event: DomainEvent<unknown>,
    fixtureId: string,
    teamEntryIds: readonly string[],
    words: { title: string; body: string },
  ): Promise<void> {
    if (await this.alreadyComposed(trx, event)) return;
    const captains: string[] = [];
    for (const teamEntryId of teamEntryIds) {
      const holders = await this.entries.roleHolders(
        event.organizationId,
        teamEntryId,
        ['captain', 'co_captain'],
        this.clock.now(),
        trx,
      );
      captains.push(...holders.map((holder) => holder.personId));
    }
    const subjectPersonIds = uniqueStrings(captains);
    if (subjectPersonIds.length === 0) return;
    await this.notifications.composeAndQueueIn(trx, systemPrincipal(event.organizationId, ACTOR), {
      kind: 'staff_broadcast',
      category: 'operational',
      // The game: its screen has the result and the dispute.
      subject: { type: 'fixture', id: fixtureId },
      audience: { subjectPersonIds },
      ...words,
      // Who disputes what is between the captains and the league: re-checked before dispatch.
      protected: true,
      sourceEventId: event.id,
      correlationId: event.correlationId,
    });
  }

  private async matchup(
    trx: Trx,
    organizationId: string,
    fixtureId: string,
  ): Promise<{ name: string; entryIds: string[] } | null> {
    const fixture = await this.fixtures.findFixture(organizationId, fixtureId, trx);
    if (!fixture) return null;
    const entryIds = uniqueStrings(
      [fixture.homeEntryId, fixture.awayEntryId].filter((id): id is string => id !== null),
    );
    const names: string[] = [];
    for (const id of entryIds) {
      names.push((await this.entries.findTeamEntry(organizationId, id, trx))?.teamName ?? 'a team');
    }
    return { name: names.join(' vs '), entryIds };
  }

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
