import { systemPrincipal } from '@sportspark/contracts';
import type { ExceptionStatus } from '@sportspark/db';
import type { OperationalExceptions, Trx } from '../../../kernel';

export const CHILDREN_STILL_ON_SITE_JOB = 'entry.children_still_on_site';
/** A child whose last activity is over is still on site: the front desk phones the family. */
export const CHILD_STILL_ON_SITE = 'entry.child_still_on_site';

const OPEN: readonly ExceptionStatus[] = ['open', 'acknowledged'];

/** Closes the item when the child left, was never here, or stays for something later. */
export async function settleLateCollection(
  exceptions: OperationalExceptions,
  trx: Trx,
  organizationId: string,
  visitId: string,
  how: 'departed' | 'arrival_voided' | 'later_activity',
): Promise<void> {
  const open = await exceptions.list(
    organizationId,
    {
      category: CHILD_STILL_ON_SITE,
      affectedType: 'visit',
      affectedId: visitId,
      statuses: OPEN,
    },
    trx,
  );
  for (const exception of open.items) {
    await exceptions.transition(
      trx,
      systemPrincipal(organizationId, CHILDREN_STILL_ON_SITE_JOB),
      exception.id,
      'resolved',
      { resolution: { settledBy: how } },
    );
  }
}
