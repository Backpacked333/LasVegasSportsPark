/**
 * Facility switcher limited to the principal's facility scope as the API answers it (§4.3). Names
 * and scope come from the facility directory, `GET /v1/facilities` (K-04; `inStaffScope` is the
 * API's answer for this staff principal), within `GET /v1/me` `principal.facilityIds` when that is
 * not empty: one cached read of configuration shared with every screen. The shell never reads the
 * Today feed: that read computes every operational source and belongs to the Today screen alone
 * (§4.5 bounded reads). While the directory has not answered, or when it fails, the scope from
 * `GET /v1/me` (`principal.facilityIds`, empty = the whole organization) is offered, and an
 * unnamed facility shows a short reference. With a single facility in scope it is hidden (redesign
 * handoff, staff shell row 3); changing it re-reads the current area for that site.
 */
import { useEffect, useId, useMemo } from 'react';
import { hasAnswered, useFacilityDirectory } from '../api/facility-directory';
import { useApiQuery } from '../api/useApiQuery';
import { useApp } from '../providers/AppProviders';
import { Icon } from '../ui/Icon';

/**
 * A facility's name. One the directory does not name reads "A facility", or, in a list of
 * choices, "Facility 2" by its place in that list (walkthrough wording: never a short id).
 */
export function facilityLabel(
  id: string,
  names: ReadonlyMap<string, string>,
  position?: number,
): string {
  return names.get(id) ?? (position !== undefined ? `Facility ${position}` : 'A facility');
}

export interface FacilityChoices {
  /** The viewer is a staff principal (the switcher is theirs only). */
  isStaff: boolean;
  /** Facility ids the viewer may work in, in directory order. */
  options: readonly string[];
  /** The scope from `GET /v1/me`; empty means the whole organization. */
  scoped: readonly string[];
  names: ReadonlyMap<string, string>;
  /** `GET /v1/me` and the directory have both answered. */
  scopeKnown: boolean;
}

/** The facilities the viewer may choose, shared by the switcher and quick navigation. */
export function useFacilityChoices(): FacilityChoices {
  const { session } = useApp();
  const signedIn = session.status === 'signed_in';
  const me = useApiQuery({ path: '/me', enabled: signedIn });
  const isStaff = me.data?.principal.kind === 'staff';
  const directory = useFacilityDirectory(signedIn && isStaff);

  const names = useMemo(
    () => new Map((directory.data?.items ?? []).map((f) => [f.id, f.name])),
    [directory.data],
  );
  const scoped = useMemo(() => me.data?.principal.facilityIds ?? [], [me.data]);
  const options = useMemo(
    () =>
      directory.data
        ? directory.data.items
            .filter(
              (f) => f.inStaffScope === true && (scoped.length === 0 || scoped.includes(f.id)),
            )
            .map((f) => f.id)
        : scoped,
    [directory.data, scoped],
  );
  // Only once the scope is known: a choice is never dropped while the directory is still loading.
  const scopeKnown = me.data !== undefined && hasAnswered(directory);
  return { isStaff, options, scoped, names, scopeKnown };
}

export function FacilitySwitcher() {
  const { facilityId, setFacilityId } = useApp();
  const selectId = useId();
  const { isStaff, options, scoped, names, scopeKnown } = useFacilityChoices();

  useEffect(() => {
    if (facilityId !== null && scopeKnown && !options.includes(facilityId)) setFacilityId(null);
  }, [facilityId, scopeKnown, options, setFacilityId]);

  if (!isStaff) return null;
  // Redesign handoff (shell row 3): a single facility needs no switcher; the page names it.
  if (options.length <= 1 && scopeKnown) return null;
  return (
    <div className="facility-switcher">
      <Icon name="location_on" size={18} />
      <label htmlFor={selectId}>Facility</label>
      <select
        id={selectId}
        value={facilityId ?? ''}
        onChange={(event) => setFacilityId(event.target.value === '' ? null : event.target.value)}
      >
        <option value="">{scoped.length > 0 ? 'All my facilities' : 'All facilities'}</option>
        {options.map((id, index) => (
          <option key={id} value={id}>
            {facilityLabel(id, names, index + 1)}
          </option>
        ))}
      </select>
    </div>
  );
}
