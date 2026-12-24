import { Inject, Injectable, Logger } from '@nestjs/common';
import type { Db, PushReceiptsTable } from '@sportspark/db';
import type { Selectable } from 'kysely';
import {
  APP_CONFIG,
  DATABASE,
  UnitOfWork,
  renewJobLease,
  type AppConfig,
  type PeriodicJob,
  type PeriodicJobContext,
  type PeriodicJobResult,
} from '../../../kernel';
import { COMMUNICATIONS_POLICY, type CommunicationsPolicy } from '../communications.policy';
import { CHANNEL_PROVIDERS, type ChannelProviderPort, type PushReceiptAnswer } from '../ports';
import { DeliveryWorker } from './delivery-worker';
import { PushDevicesService } from './push-devices.service';

export const CHECK_PUSH_RECEIPTS_JOB = 'communications.check_push_receipts';

type ReceiptRow = Selectable<PushReceiptsTable>;

/**
 * `communications.check_push_receipts` (SPK-COMMS-004, SPK-UX-001, K-06 periodic job, failure owner
 * front desk): asks the push service what became of the notices it accepted a while ago.
 * - A device that is gone is retired: its registration ends and its token is erased.
 * - A notice no device took is recorded as failed, so it is not mistaken for one that arrived.
 * - A notice at least one phone maker took stays "accepted": that is still not proof it was shown.
 * - An answer that never comes is given up after a day, when the service has dropped it.
 * The question is asked outside any transaction; each answer is applied in its own.
 */
@Injectable()
export class PushReceiptCheck {
  private readonly logger = new Logger(PushReceiptCheck.name);

  constructor(
    @Inject(DATABASE) private readonly db: Db,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Inject(COMMUNICATIONS_POLICY) private readonly policy: CommunicationsPolicy,
    @Inject(CHANNEL_PROVIDERS) private readonly providers: ChannelProviderPort[],
    private readonly uow: UnitOfWork,
    private readonly worker: DeliveryWorker,
    private readonly pushDevices: PushDevicesService,
  ) {}

  job(): PeriodicJob {
    return {
      name: CHECK_PUSH_RECEIPTS_JOB,
      intervalSeconds: 300,
      failureOwner: 'front_desk',
      batchSize: 300,
      run: (context) => this.run(context),
    };
  }

  async run(context: PeriodicJobContext): Promise<PeriodicJobResult> {
    let processed = 0;
    let remaining = 0;
    const provider = this.providers.find((p) => p.channel === 'push' && p.readReceipts);
    if (!provider?.readReceipts) return { processed, remaining };
    const due = await this.db
      .selectFrom('push_receipts')
      .selectAll()
      .where('status', '=', 'pending')
      .where('provider', '=', provider.name)
      .where('check_after', '<=', context.now)
      .orderBy('check_after')
      .orderBy('id')
      .limit(context.batchSize)
      .execute();
    if (due.length === 0 || !(await renewJobLease(context))) return { processed, remaining };
    const answer = await provider.readReceipts(
      due.map((r) => r.receipt_id),
      AbortSignal.timeout(this.config.MESSAGING_SEND_TIMEOUT_MS),
    );
    if (answer.outcome === 'retry_later') {
      // Nothing is lost: the receipts stay pending and the next run asks again.
      this.logger.warn(`push receipts could not be read: ${answer.error}`);
      return { processed, remaining };
    }
    const byId = new Map(answer.receipts.map((r) => [r.receiptId, r]));
    for (const row of due) {
      await this.settle(row, byId.get(row.receipt_id) ?? null, context.now);
      processed += 1;
    }
    if (due.length >= context.batchSize) remaining = 1;
    return { processed, remaining };
  }

  private async settle(
    row: ReceiptRow,
    answer: PushReceiptAnswer | null,
    now: Date,
  ): Promise<void> {
    await this.uow.run(async ({ trx }) => {
      const { checkAfterMinutes, giveUpAfterHours } = this.policy.pushReceipts;
      const giveUp =
        now.getTime() - new Date(row.sent_at).getTime() >= giveUpAfterHours * 3_600_000;
      const updated = await trx
        .updateTable('push_receipts')
        .set(
          answer
            ? { status: answer.status, problem: problemOf(answer), settled_at: now }
            : giveUp
              ? { status: 'expired', settled_at: now }
              : { check_after: new Date(now.getTime() + checkAfterMinutes * 60_000) },
        )
        .set((eb) => ({ revision: eb('revision', '+', 1) }))
        .where('id', '=', row.id)
        .where('status', '=', 'pending')
        .where('revision', '=', row.revision)
        .executeTakeFirst();
      if (Number(updated.numUpdatedRows) !== 1 || answer?.status !== 'rejected') return;
      if (answer.deadAddress) {
        await this.pushDevices.retireDevices(trx, row.organization_id, [row.push_device_id], null);
      }
      // Two answers about one attempt settle one after the other, so the last one sees them all.
      await trx
        .selectFrom('delivery_attempts')
        .select('id')
        .where('organization_id', '=', row.organization_id)
        .where('id', '=', row.delivery_attempt_id)
        .forUpdate()
        .executeTakeFirst();
      const all = await trx
        .selectFrom('push_receipts')
        .select(['status', 'problem'])
        .where('organization_id', '=', row.organization_id)
        .where('delivery_attempt_id', '=', row.delivery_attempt_id)
        .execute();
      if (all.some((r) => r.status !== 'rejected')) return;
      const problems = [...new Set(all.map((r) => r.problem ?? 'unspecified problem'))];
      await this.worker.rejectPush(trx, row.organization_id, row.delivery_attempt_id, {
        failureCode:
          answer.deadAddress && problems.length === 1 ? 'NO_ADDRESS' : 'PROVIDER_REJECTED',
        error: `no device took the notice (${problems.join(', ')})`,
      });
    });
  }
}

function problemOf(answer: PushReceiptAnswer): string | null {
  return answer.status === 'rejected'
    ? (answer.problem ?? 'unspecified problem').slice(0, 200)
    : null;
}
