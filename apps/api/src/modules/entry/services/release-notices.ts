import { Inject, Injectable } from '@nestjs/common';
import { systemPrincipal, type DomainEvent, type EventPayload } from '@sportspark/contracts';
import { isUniqueViolation } from '@sportspark/db';
import { sql } from 'kysely';
import { FacilityDirectory, type Trx } from '../../../kernel';
import { NotificationsService } from '../../communications';
import {
  AccessReviewsService,
  AUTHORITY_LOOKUP_PORT,
  PERSON_DIRECTORY_PORT,
  type AuthorityLookupPort,
  type PersonDirectoryPort,
} from '../../identity';
import type { EntryEvents } from '../entry.events';

export const NOTIFY_CHILD_COLLECTED = 'entry.notify_child_collected';

type ReleaseRecorded = EventPayload<typeof EntryEvents.releaseRecorded>;

/**
 * SPK-ENTRY-007, SPK-COMMS-002: when a child is handed over, the adults who receive this child's
 * messages are told who was collected and when, so a pickup nobody expected is noticed at once.
 *
 * Entry composes its own notice (communications does not import entry), in the event's transaction
 * and once per release whatever the replays. Recipients are re-checked before dispatch
 * (`protected`). Who collected the child is named only when every adult told may register and collect
 * the child (their guardians) and nobody disputes who may (SPK-IAM-005, no open review); otherwise
 * the notice says that an adult from the pickup list did.
 */
@Injectable()
export class ReleaseNotices {
  constructor(
    private readonly notifications: NotificationsService,
    private readonly facilities: FacilityDirectory,
    @Inject(PERSON_DIRECTORY_PORT) private readonly people: PersonDirectoryPort,
    @Inject(AUTHORITY_LOOKUP_PORT) private readonly authority: AuthorityLookupPort,
    private readonly reviews: AccessReviewsService,
  ) {}

  async onReleaseRecorded(trx: Trx, event: DomainEvent<ReleaseRecorded>): Promise<void> {
    if (event.payload.outcome !== 'released') return;
    const { organizationId } = event;
    const release = await trx
      .selectFrom('release_records')
      .select([
        'id',
        'child_person_id',
        'collector_person_id',
        'facility_id',
        'released_at',
        'decided_at',
      ])
      .where('organization_id', '=', organizationId)
      .where('id', '=', event.payload.releaseId)
      .executeTakeFirst();
    if (!release) return;
    // SPK-IAM-007: a release may name a record merged since; the family is the surviving record's.
    const child = await this.people.resolveCanonicalPersonId(
      organizationId,
      release.child_person_id,
      trx,
    );
    const facility = (
      await this.facilities.describe(organizationId, [release.facility_id], trx)
    ).get(release.facility_id);
    if (!facility) return;
    const names = await this.people.displayNames(
      organizationId,
      [child, ...(release.collector_person_id ? [release.collector_person_id] : [])],
      trx,
    );
    const childName = names.get(child)?.givenName ?? 'Your child';
    const collector = release.collector_person_id
      ? names.get(release.collector_person_id)?.displayName
      : undefined;
    const by =
      collector &&
      !(await this.reviews.openReviewOn(organizationId, child, trx)) &&
      (await this.onlyGuardiansAreTold(trx, organizationId, child))
        ? collector
        : 'an adult from the pickup list';
    const at = new Intl.DateTimeFormat('en-US', {
      timeZone: facility.timezone,
      weekday: 'short',
      month: 'short',
      day: 'numeric',
      hour: 'numeric',
      minute: '2-digit',
    }).format(new Date(release.released_at ?? release.decided_at));
    await sql`savepoint release_notice`.execute(trx);
    try {
      await this.notifications.composeAndQueueIn(
        trx,
        systemPrincipal(organizationId, NOTIFY_CHILD_COLLECTED),
        {
          kind: 'staff_broadcast',
          category: 'operational',
          facilityId: release.facility_id,
          subject: { type: 'release', id: release.id },
          audience: { subjectPersonIds: [child] },
          title: `${childName} was collected`,
          body: `${childName} was collected from ${facility.name} on ${at} by ${by}. If you did not expect this, call the front desk now.`,
          protected: true,
          sourceEventId: event.id,
          correlationId: event.correlationId,
        },
      );
      await sql`release savepoint release_notice`.execute(trx);
    } catch (error) {
      await sql`rollback to savepoint release_notice`.execute(trx);
      // A replayed event: its notice exists already (the unique source-event key).
      if (isUniqueViolation(error)) return;
      throw error;
    }
  }

  /** Whether every adult who receives this child's messages may also register and collect them. */
  private async onlyGuardiansAreTold(
    trx: Trx,
    organizationId: string,
    child: string,
  ): Promise<boolean> {
    const holders = (permission: 'receive_messages' | 'register' | 'collect') =>
      this.authority.actorsWithPermission(organizationId, child, permission, trx);
    const told = await holders('receive_messages');
    const register = new Set(await holders('register'));
    const collect = new Set(await holders('collect'));
    return told.every((personId) => register.has(personId) && collect.has(personId));
  }
}
