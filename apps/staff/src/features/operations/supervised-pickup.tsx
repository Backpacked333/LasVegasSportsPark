/**
 * Whether staff check who collects a child (`supervised_pickup`, DEC-016, DEC-075; SPK-ENTRY-007).
 * The switch is the organization's and starts off: a child then leaves by a plain departure, the
 * API records no release, and no screen, link or wording of the dashboard speaks of the check.
 * Unknown (still loading) counts as off, so nothing appears and then disappears.
 */
import type { ReactNode } from 'react';
import { usePermissions } from '../../api/permissions';
import { StateView } from '../../ui/StateView';

export function useSupervisedPickup(): boolean {
  return usePermissions().isCapabilityEnabled('supervised_pickup') === true;
}

/** A release screen opened by its address: its content while the check is used, else "not available". */
export function SupervisedPickupOnly({ children }: { children: ReactNode }) {
  const permissions = usePermissions();
  if (permissions.isCapabilityEnabled('supervised_pickup') === true) return <>{children}</>;
  if (permissions.data === undefined && !permissions.query.error) {
    return <StateView variant="loading" label="this page" />;
  }
  return <StateView variant="unavailable" />;
}
