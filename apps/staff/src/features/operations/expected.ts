/**
 * Who a session expects, when `GET /v1/attendance` does not say (SPK-ENTRY-001, SPK-PAY-014,
 * §4.14). The attendance read carries `expected` for staff and the assigned coach while the
 * organization has `price_tiers_addons` on; it is the one read a coach is authorized for. Only
 * when it answers `expected: null` does a screen fall back to the whole-session lists, and only for
 * a role that holds them outright at the facility: confirmed enrollments
 * (`enrollment.read_enrollment`) and session bookings (`enrollment.read_capacity`). A coach holds
 * neither as a role, so for a coach the lists are never asked for and the screen causes no refused
 * read (tour issue 3-2); it says the list is not available instead.
 */
import type { Schema } from '@sportspark/api-client';
import { useMemo } from 'react';
import { usePermissions } from '../../api/permissions';
import { useApiQuery } from '../../api/useApiQuery';
import type { ActivityRef } from './activity';

type ActivityAttendance = Schema<'ActivityAttendance'>;

export interface ExpectedFallback {
  /** Participants of confirmed enrollments and bookings, when the fallback was read. */
  personIds: readonly string[];
  /** The fallback lists are still being read (or the permissions to choose them). */
  loading: boolean;
  /** The attendance read named nobody expected and the lists are not available to this viewer. */
  unavailable: boolean;
}

export function useExpectedFallback(
  activity: ActivityRef | null,
  facilityId: string | null,
  attendance: ActivityAttendance | undefined,
): ExpectedFallback {
  const permissions = usePermissions();
  const session = activity?.type === 'session' ? activity : null;
  // `expected` is absent from an older answer; treat it as not said.
  const needed =
    session !== null && attendance !== undefined && (attendance.expected ?? null) === null;
  const mayList = permissions.isPermitted('enrollment.read_enrollment', facilityId);
  const mayBook = permissions.isPermitted('enrollment.read_capacity', facilityId);
  const enrollments = useApiQuery({
    path: '/enrollments',
    request: {
      query: { offeringId: session?.offeringId, status: 'confirmed', limit: 200 },
    },
    enabled: needed && mayList === true,
  });
  const bookings = useApiQuery({
    path: '/session-bookings',
    request: { query: { sessionId: session?.sessionId, status: 'confirmed' } },
    enabled: needed && mayBook === true,
  });
  const personIds = useMemo(() => {
    const ids = new Set<string>();
    for (const e of enrollments.data?.items ?? []) ids.add(e.participantPersonId);
    for (const b of bookings.data ?? []) if (b) ids.add(b.participantPersonId);
    return [...ids];
  }, [enrollments.data, bookings.data]);
  const known = mayList !== undefined && mayBook !== undefined;
  return {
    personIds,
    loading:
      needed &&
      (!known ||
        (mayList === true && enrollments.isLoading) ||
        (mayBook === true && bookings.isLoading)),
    unavailable:
      needed &&
      known &&
      (mayList !== true || mayBook !== true || !!enrollments.error || !!bookings.error),
  };
}
