import { Inject, Injectable } from '@nestjs/common';
import { newId } from '@sportspark/contracts';
import type { Trx } from '../../../kernel';
import { COMMUNICATIONS_POLICY, type CommunicationsPolicy } from '../communications.policy';
import type { AttemptRow } from '../communications.shared';
import { hashToken } from './calendar-feeds.service';

/**
 * Remembers, per device of a push hand-off, the receipt the push service will answer later
 * (SPK-COMMS-004, migration 1015). `PushReceiptCheck` asks for the answers.
 */
@Injectable()
export class PushReceipts {
  constructor(@Inject(COMMUNICATIONS_POLICY) private readonly policy: CommunicationsPolicy) {}

  async track(
    trx: Trx,
    attempt: AttemptRow,
    receipts: ReadonlyArray<{ address: string; receiptId: string }>,
    sentAt: Date,
  ): Promise<number> {
    const devices = await trx
      .selectFrom('push_devices')
      .select(['id', 'token_hash'])
      .where('organization_id', '=', attempt.organization_id)
      .where('token_hash', 'in', [...new Set(receipts.map((r) => hashToken(r.address)))])
      .orderBy('registered_at', 'desc')
      .execute();
    const checkAfter = new Date(
      sentAt.getTime() + this.policy.pushReceipts.checkAfterMinutes * 60_000,
    );
    const rows = receipts.flatMap(({ address, receiptId }) => {
      const hash = hashToken(address);
      const device = devices.find((d) => d.token_hash === hash);
      return device
        ? [
            {
              id: newId(),
              organization_id: attempt.organization_id,
              delivery_attempt_id: attempt.id,
              push_device_id: device.id,
              provider: attempt.provider,
              receipt_id: receiptId,
              problem: null,
              sent_at: sentAt,
              check_after: checkAfter,
              settled_at: null,
            },
          ]
        : [];
    });
    if (rows.length === 0) return 0;
    await trx
      .insertInto('push_receipts')
      .values(rows)
      .onConflict((oc) => oc.doNothing())
      .execute();
    return rows.length;
  }
}
