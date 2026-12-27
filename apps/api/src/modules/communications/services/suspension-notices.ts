import { Inject, Injectable } from '@nestjs/common';
import { systemPrincipal, type DomainEvent, type EventPayload } from '@sportspark/contracts';
import { CLOCK, FacilityDirectory, type Clock, type Trx } from '../../../kernel';
import {
  TEAM_ENTRY_QUERY_PORT,
  type MatchEvents,
  type TeamEntryQueryPort,
  type TeamEntrySummary,
} from '../../competition';
import { PERSON_DIRECTORY_PORT, type PersonDirectoryPort } from '../../identity';
import { noticeTitle, uniqueStrings } from '../communications.shared';
import { formatInstant, soleTimezone } from './competition-notices';
import { NotificationsService } from './notifications.service';
import { digestKey } from './schedule-digest';

type SuspensionChangedPayload = EventPayload<typeof MatchEvents.suspensionChanged>;

/** The actor communications composes these notices as (an audit label, no authority). */
const ACTOR = 'communications.suspension_notices';

type Change = 'active' | 'served' | 'overturned';

/**
 * SPK-COMMS-002, SPK-AT-013 (`communications.notify_suspension` on `competition.suspension_changed`):
 * who is kept from playing, and for how long, reaches the people who act on it.
 *
 * - The player (an active adult) and whoever holds `receive_messages` over them hear when a
 *   suspension takes effect, when it is served and when it is lifted.
 * - The captain and co-captains of each team the player is on, within the competitions it covers,
 *   hear the same facts without a cause, so they plan without the player.
 *
 * A proposal is not announced (nobody decided yet), and neither is one that was turned down
 * before it took effect, nor each game served on the way: the next message is that it is over.
 * What it was for is never written here (SPK-DISC-004): the league office answers that.
 */
@Injectable()
export class SuspensionNotices {
  constructor(
    private readonly notifications: NotificationsService,
    private readonly facilities: FacilityDirectory,
    @Inject(CLOCK) private readonly clock: Clock,
    @Inject(TEAM_ENTRY_QUERY_PORT) private readonly entries: TeamEntryQueryPort,
    @Inject(PERSON_DIRECTORY_PORT) private readonly persons: PersonDirectoryPort,
  ) {}

  async onSuspensionChanged(trx: Trx, event: DomainEvent<SuspensionChangedPayload>): Promise<void> {
    const payload = event.payload;
    const change = announced(payload);
    if (!change) return;
    const { organizationId } = event;
    if (await this.alreadyComposed(trx, organizationId, event.id)) return;
    const entries = await this.entriesCovered(trx, organizationId, payload);
    const name =
      (await this.persons.displayNames(organizationId, [payload.subjectPersonId], trx)).get(
        payload.subjectPersonId,
      )?.displayName ?? 'The player';
    const span =
      change === 'active' ? await this.spanOf(trx, organizationId, payload, entries) : '';
    const teams = uniqueStrings(entries.map((entry) => entry.teamName));
    const withTeams = teams.length > 0 ? ` with ${listOf(teams)}` : '';
    const principal = systemPrincipal(organizationId, ACTOR);
    const common = {
      kind: 'staff_broadcast' as const,
      category: 'operational' as const,
      subject: { type: 'suspension', id: payload.suspensionId },
      // Who may not play is participant-private: recipients are re-checked before dispatch.
      protected: true,
      correlationId: event.correlationId,
    };
    const own = {
      active: {
        title: 'Suspended from playing',
        body: `${name} is suspended and may not play${withTeams} ${span}. The league office can tell you why and what you can do if you disagree.`,
      },
      served: {
        title: 'Suspension over',
        body: `The suspension of ${name} is over. It no longer keeps ${name} from playing.`,
      },
      overturned: {
        title: 'Suspension lifted',
        body: `The league lifted the suspension of ${name}. It no longer keeps ${name} from playing.`,
      },
    }[change];
    await this.notifications.composeAndQueueIn(trx, principal, {
      ...common,
      ...own,
      audience: { subjectPersonIds: [payload.subjectPersonId] },
      sourceEventId: event.id,
    });
    for (const entry of entries) {
      const captains = (await this.captains(trx, entry)).filter(
        (personId) => personId !== payload.subjectPersonId,
      );
      if (captains.length === 0) continue;
      const team = {
        active: {
          title: 'A player may not play: ',
          body: `${name} may not play with ${entry.teamName} ${span}. Please plan without them.`,
        },
        served: {
          title: 'A player may play again: ',
          body: `The suspension of ${name} is over. It no longer keeps them from playing with ${entry.teamName}.`,
        },
        overturned: {
          title: 'A player may play again: ',
          body: `The league lifted the suspension of ${name}. It no longer keeps them from playing with ${entry.teamName}.`,
        },
      }[change];
      await this.notifications.composeAndQueueIn(trx, principal, {
        ...common,
        title: noticeTitle(team.title, entry.teamName),
        body: team.body,
        audience: { subjectPersonIds: captains },
        sourceEventId: digestKey(event.id, [entry.id], 1),
      });
    }
  }

  /** The teams the player is on now that the suspension covers. */
  private async entriesCovered(
    trx: Trx,
    organizationId: string,
    payload: SuspensionChangedPayload,
  ): Promise<TeamEntrySummary[]> {
    const memberships = await this.entries.entriesOfPerson(
      organizationId,
      payload.subjectPersonId,
      this.clock.now(),
      trx,
    );
    const out: TeamEntrySummary[] = [];
    for (const membership of memberships) {
      // A coach or manager who is not on the roster has no place to lose.
      if (membership.membershipStatus === null) continue;
      const entry = await this.entries.findTeamEntry(organizationId, membership.teamEntryId, trx);
      if (!entry || entry.status === 'withdrawn' || entry.status === 'rejected') continue;
      if (payload.competitionIds && !payload.competitionIds.includes(entry.competitionId)) continue;
      out.push(entry);
    }
    return out;
  }

  /** "in the next 2 games", "until Mon, Feb 1, 11:59 PM", or "until the league says otherwise". */
  private async spanOf(
    trx: Trx,
    organizationId: string,
    payload: SuspensionChangedPayload,
    entries: readonly TeamEntrySummary[],
  ): Promise<string> {
    const zone = await this.zoneOf(trx, organizationId, entries);
    const at = (instant: string) =>
      `${formatInstant(instant, zone ?? 'UTC')}${zone ? '' : ' (UTC)'}`;
    const parts: string[] = [];
    if (payload.matchCount) {
      const left = Math.max(1, payload.matchCount - payload.matchesServed);
      parts.push(left === 1 ? 'in the next game' : `in the next ${left} games`);
    }
    if (payload.effectiveFrom && Date.parse(payload.effectiveFrom) > this.clock.now().getTime()) {
      parts.push(`from ${at(payload.effectiveFrom)}`);
    }
    if (payload.effectiveTo) parts.push(`until ${at(payload.effectiveTo)}`);
    else if (!payload.matchCount) parts.push('until the league says otherwise');
    return parts.join(' ');
  }

  /** The clock a team's division plays on; else the facility's, when there is only one. */
  private async zoneOf(
    trx: Trx,
    organizationId: string,
    entries: readonly TeamEntrySummary[],
  ): Promise<string | null> {
    for (const entry of entries) {
      if (!entry.divisionId) continue;
      const division = await this.entries.findDivision(organizationId, entry.divisionId, trx);
      if (!division?.facilityId) continue;
      const facility = (
        await this.facilities.describe(organizationId, [division.facilityId], trx)
      ).get(division.facilityId);
      if (facility) return facility.timezone;
    }
    return soleTimezone(this.facilities, organizationId, trx);
  }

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

  private async alreadyComposed(
    trx: Trx,
    organizationId: string,
    sourceEventId: string,
  ): Promise<boolean> {
    const row = await trx
      .selectFrom('notifications')
      .select('id')
      .where('organization_id', '=', organizationId)
      .where('source_event_id', '=', sourceEventId)
      .executeTakeFirst();
    return row !== undefined;
  }
}

/** Which change people are told of; null for a proposal, a game served on the way and the rest. */
function announced(
  payload: Pick<SuspensionChangedPayload, 'status' | 'previousStatus'>,
): Change | null {
  if (payload.status === payload.previousStatus) return null;
  if (payload.status === 'active') return 'active';
  // Only what was in effect can end: a proposal turned down was announced to nobody.
  if (payload.previousStatus !== 'active') return null;
  if (payload.status === 'served') return 'served';
  return payload.status === 'overturned' ? 'overturned' : null;
}

function listOf(names: readonly string[]): string {
  if (names.length < 2) return names.join('');
  return `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
}
