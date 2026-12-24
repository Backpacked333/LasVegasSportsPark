import { Inject, Injectable } from '@nestjs/common';
import {
  DomainError,
  errors,
  type ParticipantCareFlagsQuery,
  type ParticipantContactFlags,
  type ParticipantContacts,
  type ParticipantContactsQuery,
  type Principal,
  type SessionDaySheet,
  type SessionDaySheetQuery,
} from '@sportspark/contracts';
import { AuthorizationService, CLOCK, UnitOfWork, type Clock } from '../../../kernel';
import { SESSION_ROSTER_PORT, type SessionRosterPort } from '../../enrollment';
import { CareNotesService, EmergencyContactsService } from '../../identity';
import { EntryActions } from '../entry.actions';
import { activityDateOf, organizationOf } from '../entry.shared';
import { localDateOf } from '../../scheduling';
import { ActivityResolver, type ResolvedActivity } from './activity-resolver';
import { ReleasesService } from './releases.service';
import { StaffScope } from './staff-scope';

type ActivityQuery = Pick<ParticipantContactsQuery, 'activityType' | 'activityId' | 'offeringId'>;

/**
 * Who to phone about a child at the field (SPK-ENTRY-004 actionable information, SPK-UX-007, §4.14).
 *
 * A child is hurt or nobody comes for them: the assigned coach, or the desk, reads the family's
 * phone numbers for that one participant. The read is as narrow as the need:
 *
 * - only the activity's own facility-local day; the day after, the coach has no such read,
 * - only a participant of the activity (`takesPart`), one person at a time,
 * - only the coach assigned to it, or desk staff of the facility,
 * - one audit record per read, without names or numbers.
 *
 * Every refusal except a wrong role reads "not found", so the answer never says that a child exists
 * elsewhere (§4.10). The adults are those who may receive messages about the child or collect them
 * now, then the emergency contacts the family keeps.
 */
@Injectable()
export class ParticipantContactsService {
  constructor(
    @Inject(CLOCK) private readonly clock: Clock,
    private readonly uow: UnitOfWork,
    private readonly resolver: ActivityResolver,
    private readonly scope: StaffScope,
    private readonly contacts: EmergencyContactsService,
    private readonly releases: ReleasesService,
    private readonly authorization: AuthorizationService,
    private readonly careNotes: CareNotesService,
    @Inject(SESSION_ROSTER_PORT) private readonly roster: SessionRosterPort,
  ) {}

  /** GET /v1/attendance/contacts. */
  async read(
    principal: Principal,
    query: ParticipantContactsQuery,
    correlationId: string | null,
  ): Promise<ParticipantContacts> {
    const organizationId = organizationOf(principal);
    const activity = await this.authorize(principal, query);
    return this.uow.run(async ({ trx }) => {
      if (!(await this.releases.takesPart(trx, organizationId, query.personId, activity))) {
        throw errors.protectedNotFound('person');
      }
      const people = await this.contacts.peopleToCallIn(
        trx,
        principal,
        query.personId,
        {
          via: 'entry.participant_contacts',
          facilityId: activity.facilityId,
          referenceType: activity.detail.type,
          referenceId: activity.detail.id,
        },
        correlationId,
      );
      return { personId: query.personId, ...people, readAt: this.clock.now().toISOString() };
    });
  }

  /** GET /v1/attendance/contact-flags: which children have nobody on their list (yes or no, not audited). */
  async flags(
    principal: Principal,
    query: ParticipantCareFlagsQuery,
  ): Promise<ParticipantContactFlags> {
    const organizationId = organizationOf(principal);
    const activity = await this.authorize(principal, query);
    return this.uow.run(async ({ trx }) => {
      const taking: string[] = [];
      for (const personId of new Set(query.personIds)) {
        if (await this.releases.takesPart(trx, organizationId, personId, activity)) {
          taking.push(personId);
        }
      }
      const children = await this.contacts.childrenWithContactsIn(trx, organizationId, taking);
      return {
        items: [...children].map(([personId, hasEmergencyContact]) => ({
          personId,
          hasEmergencyContact,
        })),
      };
    });
  }

  /**
   * GET /v1/attendance/day-sheet: the desk's list for paper (§4.15), so check-in goes on when the
   * connection drops. Everybody the session expects (confirmed registrations that attend it, and
   * bookings of the one session), read on its own day only, with one audit record.
   */
  async daySheet(
    principal: Principal,
    query: SessionDaySheetQuery,
    correlationId: string | null,
  ): Promise<SessionDaySheet> {
    const organizationId = organizationOf(principal);
    const activity = await this.resolver.resolve(organizationId, {
      type: 'session',
      offeringId: query.offeringId,
      sessionId: query.sessionId,
    });
    await this.authorization.require(principal, EntryActions.readDaySheet, {
      type: 'offering_session',
      id: query.sessionId,
      organizationId,
      facilityId: activity.facilityId,
    });
    this.requireActivityDay(activity, 'offering_session');
    const mayReadCare = await this.careNotes.mayReadAtFacility(principal, activity.facilityId);
    return this.uow.run(async ({ trx }) => {
      const enrolled = await this.roster.expectedAtSession(
        organizationId,
        query.offeringId,
        query.sessionId,
        trx,
      );
      const booked = await this.roster.bookedAtSession(organizationId, query.sessionId, trx);
      const people = await this.contacts.forPaperIn(
        trx,
        principal,
        [...enrolled.map((e) => e.participantPersonId), ...booked],
        {
          via: 'entry.day_sheet',
          facilityId: activity.facilityId,
          referenceType: activity.detail.type,
          referenceId: activity.detail.id,
        },
        correlationId,
      );
      const noted = mayReadCare
        ? await this.careNotes.kindsIn(
            trx,
            organizationId,
            people.map((p) => p.personId),
          )
        : null;
      return {
        sessionId: query.sessionId,
        readAt: this.clock.now().toISOString(),
        people: people.map((p) => ({ ...p, hasCareNote: noted ? noted.has(p.personId) : null })),
      };
    });
  }

  /** The numbers are open on the activity's own facility-local day and on no other. */
  private requireActivityDay(activity: ResolvedActivity, subject: string): void {
    if (localDateOf(activity.timezone, this.clock.now()) !== activityDateOf(activity)) {
      throw errors.protectedNotFound(subject);
    }
  }

  private async authorize(principal: Principal, query: ActivityQuery): Promise<ResolvedActivity> {
    const organizationId = organizationOf(principal);
    const ref =
      query.activityType === 'session'
        ? query.offeringId
          ? { type: 'session' as const, offeringId: query.offeringId, sessionId: query.activityId }
          : null
        : { type: 'event' as const, eventId: query.activityId };
    if (!ref) throw errors.validation('offeringId is required for a session activity.');
    const activity = await this.resolver.resolve(organizationId, ref);
    try {
      await this.scope.requireForActivity(
        principal,
        EntryActions.readParticipantContacts,
        EntryActions.readAssignedParticipantContacts,
        activity,
      );
    } catch (error) {
      // §4.10: another coach learns nothing about the children of an activity that is not theirs.
      if (
        error instanceof DomainError &&
        (error.details as { code?: string } | undefined)?.code === 'not_assigned'
      ) {
        throw errors.protectedNotFound('person');
      }
      throw error;
    }
    this.requireActivityDay(activity, 'person');
    return activity;
  }
}
