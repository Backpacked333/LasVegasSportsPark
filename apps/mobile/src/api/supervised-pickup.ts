/**
 * Whether staff check who collects a child (`supervised_pickup`, DEC-075; SPK-ENTRY-007), from
 * `GET /v1/me/permissions`: the organization's switch, never a setting of the app. While it is off,
 * and until that read answers, no screen speaks of pickup.
 */
import { usePermissions } from './permissions';

export function useSupervisedPickup(): boolean {
  return usePermissions().isCapabilityEnabled('supervised_pickup') === true;
}
