import type { Db } from '@sportspark/db';
import type { Trx } from '../../../kernel';
import { attendsSessionSql } from './attended-sessions';

/**
 * The people a session of an offering expects through their registration (SPK-AT-009,
 * SPK-PAY-014): participants of live registrations (pending or confirmed, the ones that see the
 * session on their calendar) that attend it, each once. Bookings of the single session (pickup,
 * trial, makeup) are not here: each is told of its own cancellation.
 */
export async function attendeesOfSession(
  db: Db | Trx,
  organizationId: string,
  offeringId: string,
  sessionId: string,
): Promise<string[]> {
  const rows = await db
    .selectFrom('enrollments')
    .select('participant_person_id')
    .distinct()
    .where('organization_id', '=', organizationId)
    .where('offering_id', '=', offeringId)
    .where('status', 'in', ['pending', 'confirmed'])
    .where(attendsSessionSql(sessionId))
    .orderBy('participant_person_id')
    .execute();
  return rows.map((row) => row.participant_person_id);
}
