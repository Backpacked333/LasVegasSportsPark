import { Inject, Injectable } from '@nestjs/common';
import { errors, type Principal, type SessionCancelPreview } from '@sportspark/contracts';
import type { Db } from '@sportspark/db';
import { AuthorizationService, DATABASE } from '../../../kernel';
import { CatalogActions, OFFERING_LOOKUP_PORT, type OfferingLookupPort } from '../../catalog';
import { AudienceResolver } from '../../communications';
import { PeopleService } from '../../identity';
import { organizationOf } from '../enrollment.shared';
import { CatalogSessions } from './catalog-sessions';
import { attendeesOfSession } from './session-attendees';

/** Recipients are resolved for this many participants at a time (`AudienceSchema`'s bound). */
const CHUNK = 500;

/**
 * SPK-AT-009, SPK-COMMS-004: what canceling a session means for people, for the staff member about
 * to do it: how many participants attend it, how many people are told (adult participants and the
 * holders of `receive_messages` over the children) and how many of those have no account yet, so
 * the message in the app cannot reach them. Counts only. For whoever may cancel the session.
 */
@Injectable()
export class SessionCancelPreviewService {
  constructor(
    @Inject(DATABASE) private readonly db: Db,
    private readonly authorization: AuthorizationService,
    private readonly sessions: CatalogSessions,
    @Inject(OFFERING_LOOKUP_PORT) private readonly offerings: OfferingLookupPort,
    private readonly audience: AudienceResolver,
    private readonly people: PeopleService,
  ) {}

  async preview(
    principal: Principal,
    offeringId: string,
    sessionId: string,
  ): Promise<SessionCancelPreview> {
    const organizationId = organizationOf(principal);
    const facilityId = (
      await this.offerings.facilitiesOfOfferings(organizationId, [offeringId])
    ).get(offeringId);
    if (!facilityId) throw errors.notFound('offering', offeringId);
    await this.authorization.require(principal, CatalogActions.manageSessions, {
      type: 'offering_session',
      id: sessionId,
      organizationId,
      facilityId,
    });
    await this.sessions.get(organizationId, offeringId, sessionId);
    const booked = await this.db
      .selectFrom('session_bookings')
      .select('participant_person_id')
      .where('organization_id', '=', organizationId)
      .where('session_id', '=', sessionId)
      .where('status', 'in', ['pending', 'confirmed'])
      .execute();
    const participants = [
      ...new Set([
        ...(await attendeesOfSession(this.db, organizationId, offeringId, sessionId)),
        ...booked.map((row) => row.participant_person_id),
      ]),
    ];
    const told = new Set<string>();
    for (let from = 0; from < participants.length; from += CHUNK) {
      const recipients = await this.audience.resolve(organizationId, {
        subjectPersonIds: participants.slice(from, from + CHUNK),
        teamEntryIds: [],
        staffRoles: [],
        personIds: [],
        facilityId: null,
      });
      for (const recipient of recipients) told.add(recipient.personId);
    }
    const withAccount = await this.people.personsWithActiveAccount(organizationId, [...told]);
    return {
      participants: participants.length,
      people: told.size,
      withoutAccount: told.size - withAccount.size,
    };
  }
}
