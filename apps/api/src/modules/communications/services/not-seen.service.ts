import { Inject, Injectable } from '@nestjs/common';
import {
  DomainError,
  errors,
  NOT_SEEN_MAX,
  type NotSeenList,
  type NotSeenPerson,
  type NotSeenReason,
  type Principal,
} from '@sportspark/contracts';
import { AuthorizationService, UnitOfWork } from '../../../kernel';
import { PERSON_DIRECTORY_PORT, PeopleService, type PersonDirectoryPort } from '../../identity';
import { CommunicationsActions } from '../communications.actions';
import { COMMUNICATIONS_POLICY, type CommunicationsPolicy } from '../communications.policy';
import { audienceOf, organizationOf } from '../communications.shared';
import { AudienceResolver } from './audience-resolver';
import { NotificationsService } from './notifications.service';
import { reachedBy } from './reach-evidence';

const ORDER: readonly NotSeenReason[] = ['no_account', 'not_opened', 'on_its_way'];

/**
 * "Not seen yet: call these people" (SPK-COMMS-004, SPK-UX-006, §4.5): the recipients of a sent
 * notice that no message has reached and who have not opened it in the app, by the same evidence
 * rule as fixture readiness. Only for operational notices of the kinds that should not wait
 * (`callWorthyKinds`), and not for one a newer notice replaced. Somebody who may no longer hear
 * about the child (§4.7 invariant 10, SPK-IAM-006) is not on it, although the record keeps saying
 * that the notice went to them before: a call would tell them more. A phone number is shown only
 * to a reader who may open that person's record (SPK-IAM-003); names are what the deliveries
 * already show.
 */
@Injectable()
export class NotSeenService {
  constructor(
    @Inject(COMMUNICATIONS_POLICY) private readonly policy: CommunicationsPolicy,
    @Inject(PERSON_DIRECTORY_PORT) private readonly persons: PersonDirectoryPort,
    private readonly uow: UnitOfWork,
    private readonly authorization: AuthorizationService,
    private readonly notifications: NotificationsService,
    private readonly people: PeopleService,
    private readonly resolver: AudienceResolver,
  ) {}

  async list(principal: Principal, notificationId: string): Promise<NotSeenList> {
    const organizationId = organizationOf(principal);
    const reader = this.uow.reader();
    const row = await this.notifications.load(reader, organizationId, notificationId);
    if (!row) throw errors.notFound('notification', notificationId);
    await this.authorization.require(principal, CommunicationsActions.readNotification, {
      type: 'notification',
      id: notificationId,
      organizationId,
      facilityId: row.facility_id,
    });
    const worthACall =
      row.status === 'dispatched' &&
      row.category === 'operational' &&
      row.superseded_by_notification_id === null &&
      this.policy.callWorthyKinds.includes(row.kind);
    if (!worthACall) return { notificationId, worthACall, total: 0, people: [] };
    const recipients = await reader
      .selectFrom('notification_recipients')
      .select(['id', 'person_id', 'resolved_basis', 'basis_detail', 'subject_person_ids'])
      .where('organization_id', '=', organizationId)
      .where('notification_id', '=', notificationId)
      .where('status', '=', 'authorized')
      .where('superseded_by_notification_id', 'is', null)
      .execute();
    const attempts = await reader
      .selectFrom('delivery_attempts')
      .select(['recipient_id', 'channel', 'status', 'failure_code'])
      .where('organization_id', '=', organizationId)
      .where('notification_id', '=', notificationId)
      .execute();
    const unreached = recipients.filter(
      (r) => !attempts.some((a) => a.recipient_id === r.id && reachedBy(a)),
    );
    const audience = audienceOf(row);
    const open: typeof unreached = [];
    for (const r of unreached) {
      const mayHear =
        !row.protected ||
        (await this.resolver.isStillAuthorized(
          organizationId,
          {
            personId: r.person_id,
            basis: r.resolved_basis,
            basisDetail: r.basis_detail,
            subjectPersonIds: r.subject_person_ids,
            audience,
          },
          audience.facilityId,
        ));
      if (mayHear) open.push(r);
    }
    const ids = open.map((r) => r.person_id);
    const accounts = await this.people.personsWithActiveAccount(organizationId, ids);
    const names = await this.persons.displayNames(organizationId, ids);
    const reasonOf = (recipient: { id: string; person_id: string }): NotSeenReason => {
      const sending = attempts.some(
        (a) => a.recipient_id === recipient.id && a.channel !== 'in_app' && a.status === 'queued',
      );
      if (sending) return 'on_its_way';
      return accounts.has(recipient.person_id) ? 'not_opened' : 'no_account';
    };
    const listed = open
      .map((r) => ({
        recipientId: r.id,
        personId: r.person_id,
        displayName: names.get(r.person_id)?.displayName ?? null,
        reason: reasonOf(r),
      }))
      .sort(
        (a, b) =>
          ORDER.indexOf(a.reason) - ORDER.indexOf(b.reason) ||
          (a.displayName ?? '').localeCompare(b.displayName ?? '') ||
          a.personId.localeCompare(b.personId),
      );
    const people: NotSeenPerson[] = [];
    for (const person of listed.slice(0, NOT_SEEN_MAX)) {
      people.push({ ...person, phones: await this.phonesOf(principal, person.personId) });
    }
    return { notificationId, worthACall, total: listed.length, people };
  }

  /** Null when this reader may not open the person's record; the record is never named otherwise. */
  private async phonesOf(principal: Principal, personId: string): Promise<string[] | null> {
    try {
      const { contactPoints } = await this.people.getPerson(principal, personId);
      return contactPoints
        .filter((c) => c.kind === 'phone')
        .sort((a, b) => Number(b.isPrimary) - Number(a.isPrimary))
        .map((c) => c.value);
    } catch (error) {
      if (DomainError.is(error) && (error.code === 'NOT_FOUND' || error.code === 'ACCESS_DENIED')) {
        return null;
      }
      throw error;
    }
  }
}
