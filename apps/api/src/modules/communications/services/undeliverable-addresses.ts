import { Injectable } from '@nestjs/common';
import { newId, systemPrincipal } from '@sportspark/contracts';
import type { UndeliverableReason } from '@sportspark/db';
import { AuditWriter, type Trx } from '../../../kernel';
import type { AttemptRow } from '../communications.shared';

/**
 * Addresses the email service reported as dead, or whose owner reported our mail as spam
 * (SPK-COMMS-004, migration 1015). `RecipientAddresses` leaves them out from then on, so a wrong
 * address is written to once and a person who objected is left alone. The report names the attempt;
 * the address is known by its hash only, taken when the attempt was handed over.
 */
@Injectable()
export class UndeliverableAddresses {
  constructor(private readonly audit: AuditWriter) {}

  async report(
    trx: Trx,
    attempt: AttemptRow,
    reason: UndeliverableReason,
    reportedAt: Date,
  ): Promise<boolean> {
    if (attempt.address_hash === null || attempt.channel === 'push') return false;
    if (attempt.channel === 'in_app') return false;
    const existing = await trx
      .selectFrom('undeliverable_addresses')
      .selectAll()
      .where('organization_id', '=', attempt.organization_id)
      .where('channel', '=', attempt.channel)
      .where('address_hash', '=', attempt.address_hash)
      .forUpdate()
      .executeTakeFirst();
    // A spam report is never softened into a bounce, and an older report never replaces a newer one.
    if (existing?.reason === 'complained' && reason !== 'complained') return false;
    if (
      existing &&
      existing.reason === reason &&
      new Date(existing.reported_at).getTime() >= reportedAt.getTime()
    ) {
      return false;
    }
    const id = existing?.id ?? newId();
    await trx
      .insertInto('undeliverable_addresses')
      .values({
        id,
        organization_id: attempt.organization_id,
        channel: attempt.channel,
        address_hash: attempt.address_hash,
        reason,
        provider: attempt.provider,
        delivery_attempt_id: attempt.id,
        reported_at: reportedAt,
      })
      .onConflict((oc) =>
        oc.columns(['organization_id', 'channel', 'address_hash']).doUpdateSet((eb) => ({
          reason,
          provider: attempt.provider,
          delivery_attempt_id: attempt.id,
          reported_at: reportedAt,
          revision: eb('undeliverable_addresses.revision', '+', 1),
        })),
      )
      .execute();
    await this.audit.record(trx, {
      organizationId: attempt.organization_id,
      actor: systemPrincipal(attempt.organization_id, 'communications.address_report'),
      action: 'communications.address_undeliverable',
      targetType: 'undeliverable_address',
      targetId: id,
      correlationId: null,
      details: {
        channel: attempt.channel,
        reason,
        provider: attempt.provider,
        deliveryAttemptId: attempt.id,
        notificationId: attempt.notification_id,
      },
    });
    return true;
  }
}
