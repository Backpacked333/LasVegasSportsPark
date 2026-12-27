import { Inject, Injectable } from '@nestjs/common';
import { systemPrincipal } from '@sportspark/contracts';
import { sql } from 'kysely';
import { CLOCK, OperationalExceptions, Outbox, type Clock, type Trx } from '../../../kernel';
import { PeopleService } from '../../identity';
import { DeliveryDelivered } from '../communications.events';
import { DeliveryAttemptMachine } from '../communications.machines';
import { audienceOf, type NotificationRow } from '../communications.shared';
import { AudienceResolver } from './audience-resolver';
import { MergedPersons } from './merged-persons';

/** A call-worthy notice went to people who have no way to receive it; affects the notification. */
export const NOT_REACHABLE_EXCEPTION = 'communications.recipients_not_reachable';

const lockKey = (organizationId: string): string =>
  `communications:waiting_notices:${organizationId}`;

/**
 * Notices for people who cannot sign in yet (SPK-COMMS-004, SPK-UX-006). The copy in the app of a
 * person without an active account is stored `queued`, never `delivered`: nobody can open it. It is
 * delivered when an account is linked to them, so what was sent before they signed up is in their
 * inbox and the record says when it got there. Until then a notice that should not wait is an item
 * for the front desk, one per notice.
 */
@Injectable()
export class WaitingNotices {
  constructor(
    @Inject(CLOCK) private readonly clock: Clock,
    private readonly outbox: Outbox,
    private readonly exceptions: OperationalExceptions,
    private readonly merges: MergedPersons,
    private readonly people: PeopleService,
    private readonly resolver: AudienceResolver,
  ) {}

  /**
   * A notice going out and an account being linked at the same moment must not miss each other: the
   * notice would find no account and the link no waiting copy. Sending holds this lock shared from
   * before it looks who has an account; `deliverTo` holds it alone, so it runs entirely before or
   * after (one lock per organization, until the transaction ends).
   */
  async lockForDispatch(trx: Trx, organizationId: string): Promise<void> {
    await sql`select pg_advisory_xact_lock_shared(hashtextextended(${lockKey(organizationId)}, 0))`.execute(
      trx,
    );
  }

  /** SPK-UX-006: the front desk is told whom nothing can reach. Replays keep one open item. */
  async raise(trx: Trx, notification: NotificationRow, recipientIds: string[]): Promise<void> {
    if (recipientIds.length === 0) return;
    const people = recipientIds.length === 1 ? '1 person' : `${recipientIds.length} people`;
    await this.exceptions.raise(trx, {
      organizationId: notification.organization_id,
      facilityId: notification.facility_id,
      category: NOT_REACHABLE_EXCEPTION,
      severity: 'warning',
      title: `Call ${people}: "${notification.title}" cannot reach them, they have no account`,
      affectedType: 'notification',
      affectedId: notification.id,
      ownerQueue: 'front_desk',
      dedupeKey: `communications:recipients_not_reachable:${notification.id}`,
      details: { notificationId: notification.id, recipientIds },
    });
  }

  /** Delivers the waiting copies of a person who can sign in now; idempotent under replay. */
  async deliverTo(
    trx: Trx,
    organizationId: string,
    personId: string,
    correlationId: string | null,
  ): Promise<number> {
    await sql`select pg_advisory_xact_lock(hashtextextended(${lockKey(organizationId)}, 0))`.execute(
      trx,
    );
    const personIds = await this.merges.resolving(trx, organizationId, personId);
    const waiting = await trx
      .selectFrom('delivery_attempts as a')
      .innerJoin('notification_recipients as r', (join) =>
        join
          .onRef('r.organization_id', '=', 'a.organization_id')
          .onRef('r.id', '=', 'a.recipient_id'),
      )
      .innerJoin('notifications as n', (join) =>
        join
          .onRef('n.organization_id', '=', 'a.organization_id')
          .onRef('n.id', '=', 'a.notification_id'),
      )
      .select([
        'a.id',
        'a.notification_id',
        'a.recipient_id',
        'a.revision',
        'a.status',
        'r.person_id',
        'r.resolved_basis',
        'r.basis_detail',
        'r.subject_person_ids',
        'n.protected',
        'n.audience',
      ])
      .where('a.organization_id', '=', organizationId)
      .where('a.channel', '=', 'in_app')
      .where('a.status', '=', 'queued')
      .where('r.person_id', 'in', personIds)
      .where('r.status', '=', 'authorized')
      .orderBy('a.id')
      .forUpdate(['r', 'a'])
      .execute();
    const now = this.clock.now();
    let delivered = 0;
    for (const attempt of waiting) {
      // SPK-COMMS-003: checked again at the hand-off. The inbox withholds one that may no longer be
      // read, so it is not recorded as delivered either.
      if (attempt.protected) {
        const audience = audienceOf(attempt);
        const allowed = await this.resolver.isStillAuthorized(
          organizationId,
          {
            personId: attempt.person_id,
            basis: attempt.resolved_basis,
            basisDetail: attempt.basis_detail,
            subjectPersonIds: attempt.subject_person_ids,
            audience,
          },
          audience.facilityId,
          trx,
        );
        if (!allowed) continue;
      }
      delivered += 1;
      await trx
        .updateTable('delivery_attempts')
        .set({
          status: DeliveryAttemptMachine.next(attempt.status, 'deliver'),
          attempted_at: now,
          delivered_at: now,
          revision: attempt.revision + 1,
        })
        .where('organization_id', '=', organizationId)
        .where('id', '=', attempt.id)
        .where('revision', '=', attempt.revision)
        .execute();
      await this.outbox.enqueue(trx, DeliveryDelivered, {
        organizationId,
        aggregateType: 'delivery_attempt',
        aggregateId: attempt.id,
        payload: {
          attemptId: attempt.id,
          notificationId: attempt.notification_id,
          recipientId: attempt.recipient_id,
          channel: 'in_app',
          provider: 'in_app',
        },
        correlationId,
      });
    }
    await this.closeSettled(
      trx,
      organizationId,
      waiting.map((a) => a.notification_id),
      'Everyone this notice was for can open it in the app now.',
    );
    return delivered;
  }

  /** Closes the item of each of these notices of which no copy is waiting any more. */
  async closeSettled(
    trx: Trx,
    organizationId: string,
    notificationIds: readonly string[],
    reason: string,
  ): Promise<void> {
    for (const notificationId of new Set(notificationIds)) {
      const still = await trx
        .selectFrom('delivery_attempts')
        .select('id')
        .where('organization_id', '=', organizationId)
        .where('notification_id', '=', notificationId)
        .where('channel', '=', 'in_app')
        .where('status', '=', 'queued')
        .limit(1)
        .executeTakeFirst();
      if (!still) await this.close(trx, organizationId, [notificationId], reason);
    }
  }

  /** SPK-IAM-007: the survivor of a merge may be the one who has the account. */
  async onPersonsMerged(
    trx: Trx,
    event: {
      organizationId: string;
      correlationId: string | null;
      payload: { survivorPersonId: string };
    },
  ): Promise<void> {
    const { organizationId, payload } = event;
    const accounts = await this.people.personsWithActiveAccount(
      organizationId,
      [payload.survivorPersonId],
      trx,
    );
    if (accounts.size === 0) return;
    await this.deliverTo(trx, organizationId, payload.survivorPersonId, event.correlationId);
  }

  /** Closes the front desk's items about these notices: there is nobody left to call. */
  async close(
    trx: Trx,
    organizationId: string,
    notificationIds: readonly string[],
    reason: string,
  ): Promise<void> {
    const system = systemPrincipal(organizationId, 'communications.waiting_notices');
    for (const notificationId of notificationIds) {
      const open = await this.exceptions.list(
        organizationId,
        {
          category: NOT_REACHABLE_EXCEPTION,
          affectedType: 'notification',
          affectedId: notificationId,
          statuses: ['open', 'acknowledged'],
        },
        trx,
      );
      for (const exception of open.items) {
        await this.exceptions.transition(trx, system, exception.id, 'resolved', {
          reason,
          resolution: { notificationId },
        });
      }
    }
  }
}
