import { Inject, Injectable } from '@nestjs/common';
import { systemPrincipal, type DomainEvent, type EventPayload } from '@sportspark/contracts';
import { FacilityDirectory, type Trx } from '../../../kernel';
import {
  FIXTURE_PORT,
  RosterService,
  TEAM_ENTRY_QUERY_PORT,
  type CompetitionEvents,
  type FieldEvents,
  type FixturePort,
  type MatchEvents,
  type TeamEntryQueryPort,
} from '../../competition';
import { noticeTitle, uniqueStrings } from '../communications.shared';
import { NotificationsService } from './notifications.service';

type InvitationCreatedPayload = EventPayload<typeof CompetitionEvents.teamInvitationCreated>;
type ResultPublishedPayload = EventPayload<typeof MatchEvents.resultPublished>;
type AvailabilityRequestedPayload = EventPayload<typeof CompetitionEvents.availabilityRequested>;
type ResultReminderPayload = EventPayload<typeof FieldEvents.resultReminderRequested>;
type IncidentReportedPayload = EventPayload<typeof MatchEvents.incidentReported>;

/** The actor communications composes competition notices as (an audit label, no authority). */
const ACTOR = 'communications.competition_notices';

/**
 * SPK-COMMS-002 notices about competition facts, composed by this module's own handlers (IF-22:
 * communications imports competition, so competition adds no edge into communications). Each
 * notice is keyed on its source event id: a replay composes nothing (the dispatcher's consumption
 * record, the unique source-event index, and the check below).
 *
 * - `communications.notify_team_invitation` (COM-03, SPK-CAP-001): an invitation to a known person
 *   is one protected `team_invitation` notice with the invitee as its subject (the invitee when an
 *   active adult, and whoever holds `receive_messages` over them); one addressed to an email address
 *   or phone number goes to the adults who proved it, and to nobody when none did (the email to
 *   the address itself is `code-mail-sender.ts`).
 * - `communications.notify_result_published` (COM-03): one `result_published` notice to both
 *   entries' team audiences (roster and captain/co-captain holders at the clock).
 * - `communications.notify_availability_request` (COM-06, SPK-CAP-001, IF-45): one protected
 *   `availability_request` notice per request to the asked players as subjects (adult players and
 *   holders of `receive_messages`, so a guardian hears about their child), with the fixture start
 *   in the facility's zone (SPK-SCHED-008).
 * - `communications.notify_result_reminder` (SPK-RESULT-001): one protected `result_reminder`
 *   notice to the fixture's captains and co-captains named in the reminder (subjects; whoever holds
 *   `receive_messages` over a youth captain hears too), with league staff's note when given.
 */
@Injectable()
export class CompetitionNotices {
  constructor(
    private readonly notifications: NotificationsService,
    private readonly facilities: FacilityDirectory,
    @Inject(TEAM_ENTRY_QUERY_PORT) private readonly entries: TeamEntryQueryPort,
    @Inject(FIXTURE_PORT) private readonly fixtures: FixturePort,
    private readonly rosters: RosterService,
  ) {}

  async onTeamInvitationCreated(
    trx: Trx,
    event: DomainEvent<InvitationCreatedPayload>,
  ): Promise<void> {
    const payload = event.payload;
    if (await this.alreadyComposed(trx, event)) return;
    const recipients = payload.recipientPersonId
      ? [payload.recipientPersonId]
      : await this.rosters.contactRecipients(trx, event.organizationId, payload.invitationId);
    if (recipients.length === 0) return;
    const entry = await this.entries.findTeamEntry(event.organizationId, payload.teamEntryId, trx);
    const team = entry?.teamName ?? 'a team';
    await this.notifications.composeAndQueueIn(trx, systemPrincipal(event.organizationId, ACTOR), {
      kind: 'team_invitation',
      category: 'operational',
      subject: { type: 'team_invitation', id: payload.invitationId },
      audience: { subjectPersonIds: recipients },
      title: noticeTitle('Team invitation: ', team),
      body: `An invitation to join ${team} is waiting for a response. It expires ${formatInstant(payload.expiresAt, 'UTC')} (UTC).`,
      // Who is invited to which team is participant-private: re-checked before dispatch.
      protected: true,
      sourceEventId: event.id,
      correlationId: event.correlationId,
    });
  }

  async onResultPublished(trx: Trx, event: DomainEvent<ResultPublishedPayload>): Promise<void> {
    const payload = event.payload;
    if (await this.alreadyComposed(trx, event)) return;
    const fixture = await this.fixtures.findFixture(event.organizationId, payload.fixtureId, trx);
    if (!fixture) return;
    const entryIds = uniqueStrings(
      [fixture.homeEntryId, fixture.awayEntryId].filter((id): id is string => id !== null),
    );
    const names: string[] = [];
    for (const id of entryIds) {
      const entry = await this.entries.findTeamEntry(event.organizationId, id, trx);
      names.push(entry?.teamName ?? 'a team');
    }
    const facilityId = fixture.schedulingEventId
      ? await this.facilityOfEvent(trx, event.organizationId, fixture.schedulingEventId)
      : null;
    const matchup = names.join(' vs ');
    const corrected = payload.supersededRevisionId !== null;
    await this.notifications.composeAndQueueIn(trx, systemPrincipal(event.organizationId, ACTOR), {
      kind: 'result_published',
      category: 'operational',
      ...(facilityId ? { facilityId } : {}),
      subject: { type: 'fixture', id: payload.fixtureId },
      audience: { teamEntryIds: entryIds, facilityId },
      title: noticeTitle(`${corrected ? 'Corrected result' : 'Result'} published: `, matchup),
      body: corrected
        ? `The official result of ${matchup} was corrected. Standings reflect the corrected result.`
        : `The official result of ${matchup} is published.`,
      protected: false,
      sourceEventId: event.id,
      correlationId: event.correlationId,
    });
  }

  async onAvailabilityRequested(
    trx: Trx,
    event: DomainEvent<AvailabilityRequestedPayload>,
  ): Promise<void> {
    const payload = event.payload;
    const subjects = uniqueStrings(payload.recipientPersonIds);
    if (subjects.length === 0) return;
    if (await this.alreadyComposed(trx, event)) return;
    const entry = await this.entries.findTeamEntry(event.organizationId, payload.teamEntryId, trx);
    const team = entry?.teamName ?? 'Your team';
    const facility = payload.facilityId
      ? (await this.facilities.describe(event.organizationId, [payload.facilityId], trx)).get(
          payload.facilityId,
        )
      : undefined;
    const zone = facility?.timezone ?? 'UTC';
    const when = formatInstant(payload.scheduledStart, zone);
    await this.notifications.composeAndQueueIn(trx, systemPrincipal(event.organizationId, ACTOR), {
      kind: 'availability_request',
      category: 'operational',
      ...(facility ? { facilityId: facility.id } : {}),
      subject: { type: 'fixture', id: payload.fixtureId },
      audience: { subjectPersonIds: subjects },
      title: noticeTitle('', team, ': are you available?'),
      body: `${team} plays ${when}${facility ? ` at ${facility.name}` : ' (UTC)'}. Please answer the availability request in the app.`,
      detailsAfter: {
        requestId: payload.requestId,
        fixtureId: payload.fixtureId,
        teamEntryId: payload.teamEntryId,
        scheduledStart: payload.scheduledStart,
        timezone: zone,
      },
      // Who plays on which team is participant-private: re-checked before dispatch.
      protected: true,
      sourceEventId: event.id,
      correlationId: event.correlationId,
    });
  }

  async onResultReminderRequested(
    trx: Trx,
    event: DomainEvent<ResultReminderPayload>,
  ): Promise<void> {
    const payload = event.payload;
    const subjects = uniqueStrings(payload.recipientPersonIds);
    if (subjects.length === 0) return;
    if (await this.alreadyComposed(trx, event)) return;
    const fixture = await this.fixtures.findFixture(event.organizationId, payload.fixtureId, trx);
    const entryIds = uniqueStrings(
      fixture
        ? [fixture.homeEntryId, fixture.awayEntryId].filter((id): id is string => id !== null)
        : payload.teamEntryIds,
    );
    const names: string[] = [];
    for (const id of entryIds) {
      const entry = await this.entries.findTeamEntry(event.organizationId, id, trx);
      names.push(entry?.teamName ?? 'a team');
    }
    const matchup = names.length > 0 ? names.join(' vs ') : 'your game';
    const note = payload.message ? ` Note from league staff: ${payload.message}` : '';
    await this.notifications.composeAndQueueIn(trx, systemPrincipal(event.organizationId, ACTOR), {
      kind: 'result_reminder',
      category: 'operational',
      ...(payload.facilityId ? { facilityId: payload.facilityId } : {}),
      subject: { type: 'fixture', id: payload.fixtureId },
      audience: { subjectPersonIds: subjects },
      title: noticeTitle('Result needed: ', matchup),
      body: `The result of ${matchup} has not been submitted yet. Please submit it in the app.${note}`,
      detailsAfter: { reminderId: payload.reminderId, fixtureId: payload.fixtureId },
      // Who captains which team is participant-private: re-checked before dispatch.
      protected: true,
      sourceEventId: event.id,
      correlationId: event.correlationId,
    });
  }

  /** A replayed event whose notice exists composes nothing (the unique source-event index). */
  /**
   * `communications.notify_injury_report` (S 4d, SPK-DISC-001, SPK-DISC-005, SPK-COMMS-002): an
   * injury reported about a person is one protected operational `injury_report` notice with that
   * person as its subject, so the guardians holding `receive_messages` over a child hear about it
   * (re-checked before dispatch). The notice says that a report was made and where to ask; the
   * restricted narrative and anything resembling a diagnosis are never copied into it
   * (SPK-DISC-004, SPK-DISC-005). Other incident kinds, and incidents about nobody, are not
   * messaged.
   */
  async onIncidentReported(trx: Trx, event: DomainEvent<IncidentReportedPayload>): Promise<void> {
    const payload = event.payload;
    if (payload.kind !== 'injury' || !payload.subjectPersonId) return;
    if (await this.alreadyComposed(trx, event)) return;
    const facility = payload.facilityId
      ? (await this.facilities.describe(event.organizationId, [payload.facilityId], trx)).get(
          payload.facilityId,
        )
      : undefined;
    await this.notifications.composeAndQueueIn(trx, systemPrincipal(event.organizationId, ACTOR), {
      kind: 'injury_report',
      category: 'operational',
      ...(facility ? { facilityId: facility.id } : {}),
      subject: { type: 'incident', id: payload.incidentId },
      audience: { subjectPersonIds: [payload.subjectPersonId] },
      title: 'Injury report from today',
      body: `A coach recorded an injury to your child and what was done about it${facility ? ` at ${facility.name}` : ''}. Call the front desk if you have questions or the coach asked you to.`,
      protected: true,
      sourceEventId: event.id,
      correlationId: event.correlationId,
    });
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

  /** The facility of a scheduled event, from this module's own calendar projection. */
  private async facilityOfEvent(
    trx: Trx,
    organizationId: string,
    eventId: string,
  ): Promise<string | null> {
    const entry = await trx
      .selectFrom('calendar_entries')
      .select('facility_id')
      .where('organization_id', '=', organizationId)
      .where('event_id', '=', eventId)
      .executeTakeFirst();
    return entry?.facility_id ?? null;
  }
}

/** Wall-clock rendering of an instant in a zone (SPK-SCHED-008); deterministic for a given zone. */
export function formatInstant(instant: string | Date, timeZone: string): string {
  return new Intl.DateTimeFormat('en-US', {
    timeZone,
    weekday: 'short',
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  }).format(new Date(instant));
}
