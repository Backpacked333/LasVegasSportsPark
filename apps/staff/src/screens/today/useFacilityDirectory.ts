/**
 * Facility names and time zones of the organization from `GET /v1/facilities` (K-04,
 * SPK-SCHED-008), one cached read shared by the Today, People and support screens, so every
 * facility-local time is shown in its facility's zone. Until the read answers, or when it fails,
 * a facility is named by its reference and times fall back to the device zone with the zone named
 * (`formatDateTime` without a zone).
 */
import { useMemo } from 'react';
import { homeTimeZone } from '../../api/facility-directory';
import { useApiQuery } from '../../api/useApiQuery';
import { facilityLabel } from '../../layout/FacilitySwitcher';
import { useApp } from '../../providers/AppProviders';

export interface FacilityDirectory {
  name(id: string | null | undefined): string | null;
  timezone(id: string | null | undefined): string | null;
}

export const FACILITIES_STALE_MS = 5 * 60_000;

export function useFacilityDirectory(): FacilityDirectory {
  const { facilityId } = useApp();
  const facilities = useApiQuery({ path: '/facilities', staleTime: FACILITIES_STALE_MS });
  return useMemo(() => {
    const items = facilities.data?.items ?? [];
    const names = new Map(items.map((f) => [f.id, f.name]));
    const zones = new Map(items.map((f) => [f.id, f.timezone]));
    // A record of the whole organization (no facility) is shown in the viewer's facility zone, or
    // the one zone their facilities share, never in the device's zone by default (tour issue 4).
    const home = homeTimeZone(facilities.data?.items, facilityId);
    return {
      name: (id) => (id ? facilityLabel(id, names) : null),
      timezone: (id) => (id ? (zones.get(id) ?? home) : home),
    };
  }, [facilities.data, facilityId]);
}
