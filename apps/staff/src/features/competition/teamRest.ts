/**
 * SPK-SCHED-004: the least rest between a team's games the schedule accepts at a facility
 * (`GET /v1/facilities/{id}/schedule-limits`). A plan that asks for less is generated with it, so
 * the screens say so where the number is entered and read.
 */
import { useApiQuery } from '../../api/useApiQuery';

/** The facility's least minutes between two games of one team; null until it is known. */
export function useRequiredTeamRest(facilityId: string | null | undefined): number | null {
  const limits = useApiQuery({
    path: '/facilities/{id}/schedule-limits',
    request: { path: { id: facilityId ?? '' } },
    enabled: !!facilityId,
    staleTime: 5 * 60_000,
  });
  return limits.data?.teamRestMinutes ?? null;
}
