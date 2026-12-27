import { systemPrincipal } from '@sportspark/contracts';
import type { OperationalExceptions, Trx } from '../../kernel';

/**
 * Closes this module's open Today items once the record they are about is settled (SPK-UX-006), so
 * a finished request or review never stays on somebody's list.
 */
export async function resolveTodayItems(
  trx: Trx,
  exceptions: OperationalExceptions,
  input: {
    organizationId: string;
    /** The system actor recorded for it, e.g. `identity.privacy_requests`. */
    actor: string;
    dedupeKeys: readonly string[];
    reason: string;
    resolution: Record<string, unknown>;
    correlationId: string | null;
  },
): Promise<void> {
  const items = await trx
    .selectFrom('operational_exceptions')
    .select('id')
    .where('organization_id', '=', input.organizationId)
    .where('dedupe_key', 'in', [...input.dedupeKeys])
    .where('status', 'in', ['open', 'acknowledged'])
    .orderBy('id')
    .forUpdate()
    .execute();
  for (const item of items) {
    await exceptions.transition(
      trx,
      systemPrincipal(input.organizationId, input.actor),
      item.id,
      'resolved',
      {
        reason: input.reason,
        resolution: input.resolution,
        correlationId: input.correlationId ?? undefined,
      },
    );
  }
}
