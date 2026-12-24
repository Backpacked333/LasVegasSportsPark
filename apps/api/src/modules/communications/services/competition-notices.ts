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
import {
  AUTHORITY_LOOKUP_PORT,
  PERSON_DIRECTORY_PORT,
  type AuthorityLookupPort,
  type PersonDirectoryPort,
} from '../../identity';
import { noticeTitle, uniqueStrings } from '../communications.shared';
import { NotificationsService } from './notifications.service';
import { digestKey } from './schedule-digest';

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
 *   notice asking the accepted officials named in the reminder to submit the result, and one asking
 *   the captains and co-captains, who cannot, to send the score to the league office (subjects;
 *   whoever holds `receive_messages` over a youth captain hears too), with league staff's note.
 */
@Injectable()
export class CompetitionNotices {
  constructor(
    private readonly notifications: NotificationsService,
    private readonly facilities: FacilityDirectory,
    @Inject(TEAM_ENTRY_QUERY_PORT) private readonly entries: TeamEntryQueryPort,
    @Inject(FIXTURE_PORT) private readonly fixtures: FixturePort,
    private readonly rosters: RosterService,
    @Inject(PERSON_DIRECTORY_PORT) private readonly persons: PersonDirectoryPort,
    @Inject(AUTHORITY_LOOKUP_PORT) private readonly authority: AuthorityLookupPort,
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
    // The day tells two games of the same teams (a second round, a replay) apart.
    const zone = facilityId
      ? (await this.facilities.describe(event.organizationId, [facilityId], trx)).get(facilityId)
          ?.timezone
      : await soleTimezone(this.facilities, event.organizationId, trx);
    const on =
      fixture.scheduledStart && zone ? ` on ${localDay(fixture.scheduledStart, zone)}` : '';
    const corrected = payload.supersededRevisionId !== null;
    await this.notifications.composeAndQueueIn(trx, systemPrincipal(event.organizationId, ACTOR), {
      kind: 'result_published',
      category: 'operational',
      ...(facilityId ? { facilityId } : {}),
      subject: { type: 'fixture', id: payload.fixtureId },
      audience: { teamEntryIds: entryIds, facilityId },
      title: noticeTitle(`${corrected ? 'Corrected result' : 'Result'} published: `, matchup),
      body: corrected
        ? `The official result of ${matchup}${on} was corrected. Standings reflect the corrected result.`
        : `The official result of ${matchup}${on} is published.`,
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
    const officials = uniqueStrings(payload.officialPersonIds ?? []);
    const captains = uniqueStrings(payload.recipientPersonIds).filter(
      (personId) => !officials.includes(personId),
    );
    if (officials.length === 0 && captains.length === 0) return;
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
    const groups = [
      {
        subjects: officials,
        body: `Please submit the result of ${matchup} in your workspace.`,
        sourceEventId: digestKey(event.id, ['officials'], 1),
      },
      {
        // Submitting is the official's and the league's (`competition.submit_result`): a captain
        // is never told to do what the app refuses them.
        subjects: captains,
        body: `We have no result for ${matchup} yet. Please send the score to the league office.`,
        sourceEventId: event.id,
      },
    ];
    for (const group of groups) {
      if (group.subjects.length === 0) continue;
      if (await this.composedFrom(trx, event.organizationId, group.sourceEventId)) continue;
      await this.notifications.composeAndQueueIn(
        trx,
        systemPrincipal(event.organizationId, ACTOR),
        {
          kind: 'result_reminder',
          category: 'operational',
          ...(payload.facilityId ? { facilityId: payload.facilityId } : {}),
          subject: { type: 'fixture', id: payload.fixtureId },
          audience: { subjectPersonIds: group.subjects },
          title: noticeTitle('Result needed: ', matchup),
          body: `${group.body}${note}`,
          detailsAfter: { reminderId: payload.reminderId, fixtureId: payload.fixtureId },
          // Who captains or officiates what is participant-private: re-checked before dispatch.
          protected: true,
          sourceEventId: group.sourceEventId,
          correlationId: event.correlationId,
        },
      );
    }
  }

  /**
   * `communications.notify_injury_report` (S 4d, SPK-DISC-001, SPK-DISC-005, SPK-COMMS-002): an
   * injury reported about a person is one protected operational `injury_report` notice with that
   * person as its subject, so the guardians holding `receive_messages` over a child hear about it
   * (re-checked before dispatch). The notice says that a report was made, when and where it
   * happened (facility-local, SPK-SCHED-008) and where to ask; the restricted narrative and
   * anything resembling a diagnosis are never copied into it (SPK-DISC-004, SPK-DISC-005). It is
   * worded for its reader: "you" for an adult who is the only one told, "your child" for a child's
   * guardians, and the person's name when someone else hears for an adult. Other incident kinds,
   * and incidents about nobody, are not messaged.
   */
  async onIncidentReported(trx: Trx, event: DomainEvent<IncidentReportedPayload>): Promise<void> {
    const payload = event.payload;
    if (payload.kind !== 'injury' || !payload.subjectPersonId) return;
    if (await this.alreadyComposed(trx, event)) return;
    const { organizationId } = event;
    const facility = payload.facilityId
      ? (await this.facilities.describe(organizationId, [payload.facilityId], trx)).get(
          payload.facilityId,
        )
      : undefined;
    const zone = facility?.timezone ?? (await soleTimezone(this.facilities, organizationId, trx));
    const happened = payload.occurredAt ?? event.occurredAt;
    const on = zone ? ` on ${localDay(happened, zone)}` : '';
    const audience = { subjectPersonIds: [payload.subjectPersonId] };
    const person = await this.persons.findPerson(organizationId, payload.subjectPersonId, trx);
    let whom = 'your child';
    if (person?.kind === 'adult') {
      const holders = await this.authority.actorsWithPermission(
        organizationId,
        payload.subjectPersonId,
        'receive_messages',
        trx,
      );
      whom = holders.every((holder) => holder === payload.subjectPersonId)
        ? 'you'
        : ((await this.persons.displayNames(organizationId, [payload.subjectPersonId], trx)).get(
            payload.subjectPersonId,
          )?.displayName ?? 'you');
    }
    await this.notifications.composeAndQueueIn(trx, systemPrincipal(organizationId, ACTOR), {
      kind: 'injury_report',
      category: 'operational',
      ...(facility ? { facilityId: facility.id } : {}),
      subject: { type: 'incident', id: payload.incidentId },
      audience,
      title: zone ? `Injury report from ${localDay(happened, zone)}` : 'Injury report',
      body: `An injury to ${whom} was recorded${facility ? ` at ${facility.name}` : ''}${on}, with what was done about it. Call the front desk if you have questions or were asked to call.`,
      protected: true,
      sourceEventId: event.id,
      correlationId: event.correlationId,
    });
  }

  /** A replayed event whose notice exists composes nothing (the unique source-event index). */
  private alreadyComposed(trx: Trx, event: DomainEvent<unknown>): Promise<boolean> {
    return this.composedFrom(trx, event.organizationId, event.id);
  }

  private async composedFrom(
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

/** "Sat, Nov 7": the calendar day of an instant in a zone (SPK-SCHED-008). */
function localDay(instant: string | Date, timeZone: string): string {
  return new Intl.DateTimeFormat('en-US', {
    timeZone,
    weekday: 'short',
    month: 'short',
    day: 'numeric',
  }).format(new Date(instant));
}

/** The zone of an organization whose facilities all share one; null when they do not. */
export async function soleTimezone(
  facilities: FacilityDirectory,
  organizationId: string,
  trx: Trx,
): Promise<string | null> {
  const zones = uniqueStrings(
    (await facilities.list(organizationId, {}, trx)).map((facility) => facility.timezone),
  );
  return zones.length === 1 ? (zones[0] as string) : null;
}
