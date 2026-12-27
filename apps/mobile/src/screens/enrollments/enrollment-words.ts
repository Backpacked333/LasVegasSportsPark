/**
 * What an enrollment is called; shared by the list and one enrollment.
 */
import type { Schema } from '@sportspark/api-client';
import { type Enrollment } from '../../features/money/status';
import type { pendingEnrollmentRecovery } from './recovery';

type Offering = Schema<'Offering'>;

/** SPK-YOUTH-003: a trial stays distinct from a paid enrollment. */
export const INTENT_LABELS: Record<Enrollment['intent'], string> = {
  individual_league: 'League registration',
  join_team: 'Team member',
  create_team_entry: 'Team entry',
  youth: 'Youth program',
  trial: 'Trial (not a paid registration)',
  makeup: 'Makeup session',
  pickup: 'Pickup session',
  rental_request: 'Rental request',
  membership: 'Membership',
  package_purchase: 'Class pack',
  party_request: 'Party booking',
};

export function offeringLabel(
  record: { data: Offering | undefined; loading: boolean } | undefined,
): string {
  if (record?.data) return record.data.name;
  return record?.loading ? 'Loading activity…' : 'Activity no longer listed';
}

/** The recovery answer as `enrollmentStatus` takes it (list row and record alike). */
export function recoveryContext(recovery: ReturnType<typeof pendingEnrollmentRecovery>): {
  recoveryRequired: boolean;
  recoveryUnknown: boolean;
} {
  return {
    recoveryRequired: recovery === 'recovery_required',
    recoveryUnknown: recovery === 'unknown',
  };
}
