/**
 * The principal's permissions and the organization's capability switches from
 * `GET /v1/me/permissions` (K-05, SPK-UX-005 "visibility depends on permissions"; K-12, DEC-016).
 *
 * One cached read per session: never stale on its own (the cache is cleared on sign-in and
 * sign-out), re-read whenever the dashboard window regains focus, and re-read after any command
 * answers ACCESS_DENIED `CAPABILITY_DISABLED` (`onCapabilityDisabled` in AppProviders). It is a view
 * of roles, not of records: use it to choose what to offer (navigation, buttons), and still render
 * the API's ACCESS_DENIED or protected NOT_FOUND on a record as "not available". The client never
 * decides authorization from it.
 *
 * While nothing has loaded, every question answers `undefined` (unknown), never a guess.
 */
import {
  permissionsView,
  type ActionPermission,
  type CapabilityId,
  type MePermissions,
  type NavigationAreaId,
} from '@sportspark/api-client';
import { useMemo } from 'react';
import { useApp } from '../providers/AppProviders';
import { useApiQuery, type ApiQueryResult } from './useApiQuery';

export type { ActionPermission, MePermissions, NavigationAreaId };

type StaffRole = MePermissions['staffRoles'][number];
/** The queues a screen reads by name: finance and league exceptions. */
export type ExceptionQueueRole = Extract<StaffRole, 'league_manager' | 'finance_operator'>;

/** The roles the API lets see every exception queue. */
export const OVERSIGHT_ROLES: readonly StaffRole[] = [
  'general_manager',
  'system_administrator',
  'support_operator',
];

export interface PermissionsState {
  /** The read itself, for `QueryBoundary` or the SPK-UX-008 states. */
  query: ApiQueryResult<'/me/permissions'>;
  data: MePermissions | undefined;
  /** Outright (staff role, with facility scope) or conditional (per record), null: neither. */
  actionPermission(
    actionId: string,
    options?: { facilityId?: string | null },
  ): ActionPermission | null | undefined;
  /** Allowed outright by a held staff role (in `facilityId`, when given). */
  isPermitted(actionId: string, facilityId?: string | null): boolean | undefined;
  /**
   * For a part of a page that needs a read of its own: false while the answer is not known, so the
   * request is not sent before it is known to be allowed; true when the role view itself could not
   * be read, so that the part still shows what the API answers.
   */
  mayRead(actionId: string, facilityId?: string | null): boolean;
  /**
   * Whether the viewer sees the exceptions of a queue (SPK-UX-006 "within the viewer's scope"): the
   * queue is a staff role's, and is read by that role and by the roles that oversee every queue.
   */
  readsQueue(queue: ExceptionQueueRole): boolean | undefined;
  /** `mayRead` for a queue: whether to send the request now. */
  mayReadQueue(queue: ExceptionQueueRole): boolean;
  isAreaVisible(area: NavigationAreaId): boolean | undefined;
  visibleAreas: readonly NavigationAreaId[] | undefined;
  /** Whether the organization's switch is on (DEC-016); undefined until the read answers. */
  isCapabilityEnabled(capability: CapabilityId): boolean | undefined;
}

/**
 * Whether to send a list that only staff roles holding `actionId` may read: `undefined` until the
 * permissions have loaded (send nothing yet), and true when they could not be loaded, so the API's
 * own answer decides. A list sent without the right would answer with a validation error meant for
 * a customer, not with "not available" (SPK-UX-005, SPK-UX-008).
 */
export function useMayList(actionId: string): boolean | undefined {
  const permissions = usePermissions();
  return permissions.isPermitted(actionId) ?? (permissions.query.error ? true : undefined);
}

export function usePermissions(): PermissionsState {
  const { session } = useApp();
  const query = useApiQuery({
    path: '/me/permissions',
    enabled: session.status === 'signed_in',
    staleTime: Infinity,
    refetchOnWindowFocus: 'always',
  });
  const data = query.data;
  const view = useMemo(() => (data ? permissionsView(data) : null), [data]);
  const readsQueue = (queue: ExceptionQueueRole) =>
    data?.staffRoles.some((role) => role === queue || OVERSIGHT_ROLES.includes(role));
  return {
    query,
    data,
    actionPermission: (actionId, options) => view?.actionPermission(actionId, options),
    isPermitted: (actionId, facilityId) => view?.isPermitted(actionId, facilityId),
    mayRead: (actionId, facilityId) =>
      view?.isPermitted(actionId, facilityId) ?? query.error !== null,
    readsQueue,
    mayReadQueue: (queue) => readsQueue(queue) ?? query.error !== null,
    isAreaVisible: (area) => view?.isAreaVisible(area),
    visibleAreas: view?.visibleAreas,
    isCapabilityEnabled: (capability) => view?.isCapabilityEnabled(capability),
  };
}
