/**
 * The read each menu screen opens with (SPK-UX-005 "visibility depends on permissions"): the
 * sidebar, an area's tabs, quick navigation and the phone tab bar offer a screen only to a viewer
 * whose staff role holds it, so no menu entry leads to a screen that answers "not available".
 *
 * One list for all of them, by area and in the order the area offers its screens: an area opens on
 * the first screen its viewer may read, and an area without one is not in the menu. The ids are
 * the API's own action ids (`GET /v1/me/permissions`); `screen-reads.test.ts` checks every role of
 * the generated permission matrix against them. This never grants anything: the API still decides
 * each request, and a screen opened by its address renders what it answers.
 */
import type { CapabilityId, NavigationAreaId } from '@sportspark/api-client';
import { usePermissions, type ExceptionQueueRole, type PermissionsState } from '../api/permissions';
import { STAFF_AREAS, type StaffArea } from './areas';

/** The actions that open a screen: any one of them is enough. */
type Reads = readonly string[];

/** The reports a role may see; one of them opens the reports list. */
const ANY_REPORT: Reads = [
  'reporting.view_operations_reports',
  'reporting.view_demand_reports',
  'reporting.view_financial_reports',
  'reporting.view_utilization',
  'reporting.view_retention',
];

/** The Administration screens; its own page is a directory of the ones the viewer may open. */
const ADMIN_READS: readonly (readonly [path: string, reads: Reads])[] = [
  ['/admin/accounts', ['identity.read_staff_membership']],
  ['/admin/audit', ['core.view_audit']],
  ['/admin/integrations', ['core.view_integrations']],
  ['/admin/capabilities', ['core.view_capabilities']],
  ['/admin/provider-events', ['core.view_provider_events']],
  ['/admin/decisions', ['core.view_capabilities']],
  ['/admin/migration', ['migration.read_batch']],
  ['/admin/migration/review', ['migration.read_exceptions']],
  ['/admin/migration/authority', ['migration.read_batch']],
  ['/admin/migration/mappings', ['migration.read_mappings']],
  ['/admin/cases', ['support.read_case']],
  ['/admin/access-hardware', ['entry.read_access_devices']],
];

export const AREA_READS: Readonly<
  Record<NavigationAreaId, readonly (readonly [path: string, reads: Reads])[]>
> = {
  today: [['/today', ['support.read_today']]],
  schedule: [
    ['/schedule', ['scheduling.read_schedule']],
    ['/schedule/calendar', ['scheduling.read_schedule']],
    ['/schedule/drafts', ['scheduling.manage_drafts']],
    ['/schedule/closures', ['scheduling.read_inventory']],
    ['/schedule/resources', ['scheduling.read_inventory']],
    ['/schedule/rentals', ['enrollment.read_booking']],
    ['/schedule/parties', ['enrollment.read_booking']],
    ['/schedule/public', ['scheduling.read_inventory']],
  ],
  leagues: [
    ['/leagues', ['competition.read_competitions']],
    ['/leagues/rule-sets', ['competition.read_competitions']],
    ['/leagues/results-review', ['exceptions.read']], // and the queue below
    ['/leagues/disputes', ['competition.read_dispute']],
    ['/leagues/discipline', ['competition.read_discipline']],
  ],
  programs: [
    ['/programs', ['catalog.read_catalog']],
    ['/programs/policies', ['catalog.read_catalog']],
    ['/programs/entitlements', ['catalog.read_catalog']],
  ],
  teams: [
    ['/teams', ['competition.list_team_entries']],
    ['/teams/youth-groups', ['enrollment.read_capacity']],
  ],
  people: [
    ['/people', ['identity.lookup_person']],
    ['/people/invitations', ['identity.read_invitations']],
    ['/people/access-reviews', ['identity.read_access_review']],
    ['/people/duplicates', ['identity.read_duplicates']],
    ['/people/privacy-requests', ['identity.handle_privacy_request']],
  ],
  registrations: [
    ['/registrations', ['enrollment.list_applications']],
    ['/registrations/queue', ['enrollment.list_applications']],
    ['/registrations/waiting-to-pay', ['enrollment.read_desk_reservations']],
    ['/registrations/assisted', ['enrollment.manage_basket']],
    ['/registrations/waitlists', ['enrollment.read_waitlist']],
    ['/registrations/enrollments', ['enrollment.read_enrollment']],
  ],
  arrival: [
    ['/arrival', ['entry.read_attendance']],
    ['/arrival/select', ['entry.check_in']],
    ['/arrival/attendance', ['entry.read_attendance']],
    ['/arrival/release', ['entry.record_release']],
    ['/arrival/injuries', ['competition.read_injury_notices']],
    ['/arrival/print', ['entry.read_day_sheet']],
    ['/arrival/offline', ['entry.read_offline_batch']],
  ],
  staff: [
    ['/staff/week', ['workforce.view_assignments']],
    ['/staff', ['workforce.view_assignments']],
    ['/staff/availability', ['workforce.read_availability']],
    ['/staff/fees', ['workforce.read_fees']],
  ],
  finance: [
    ['/finance', ['finance.reconcile']],
    ['/finance/obligations', ['finance.read_obligation']],
    ['/finance/payments', ['finance.read_checkout']],
    ['/finance/credits', ['finance.read_credit']],
    ['/finance/reconciliation', ['finance.reconcile']],
    ['/finance/memberships', ['enrollment.read_enrollment']],
    ['/finance/session-packages', ['enrollment.read_package_entitlement']],
    ['/finance/point-of-sale', ['finance.read_pos', 'finance.operate_register']],
    ['/finance/accounting-exports', ['finance.read_accounting']],
  ],
  communications: [
    ['/communications', ['communications.read_notification']],
    ['/communications/compose', ['communications.compose']],
    ['/communications/templates', ['communications.read_message_schedule']],
    ['/communications/sequences', ['communications.read_message_schedule']],
  ],
  facilities: [
    ['/facilities', ['facilities.view_maintenance']],
    ['/facilities/maintenance', ['facilities.view_maintenance']],
    ['/facilities/restrictions', ['facilities.view_maintenance']],
    ['/facilities/wayfinding', ['facilities.view_maintenance', 'facilities.manage_wayfinding']],
  ],
  reports: [
    ['/reports/week', ['reporting.view_financial_reports']],
    ['/reports', ANY_REPORT],
    [
      '/reports/insight',
      [
        'reporting.view_utilization',
        'reporting.view_financial_reports',
        'reporting.view_demand_reports',
        'reporting.view_retention',
      ],
    ],
    ['/reports/exports', ['reporting.read_exports']],
  ],
  admin: [['/admin', [...new Set(ADMIN_READS.flatMap(([, reads]) => reads))]], ...ADMIN_READS],
};

/** Every read by path, the areas' screens and the one queue that is also offered on its own. */
export const SCREEN_READS: ReadonlyMap<string, Reads> = new Map([
  ...Object.values(AREA_READS).flatMap((screens) => screens.map(([p, r]) => [p, r] as const)),
  ['/support/cases', ['support.read_case']],
]);

/** Screens that are the list of one exception queue: they also need that queue. */
export const SCREEN_QUEUES: ReadonlyMap<string, ExceptionQueueRole> = new Map([
  ['/leagues/results-review', 'league_manager'],
]);

/**
 * Screens that exist only while the organization uses the capability (DEC-016). The API still lists
 * the action, so the menu asks the switch; unknown counts as off, so an entry never appears and
 * then disappears.
 */
export const SCREEN_CAPABILITIES: ReadonlyMap<string, CapabilityId> = new Map([
  ['/arrival/release', 'supervised_pickup'],
]);

type Viewer = Pick<
  PermissionsState,
  'isPermitted' | 'isAreaVisible' | 'readsQueue' | 'isCapabilityEnabled'
>;

/**
 * Whether the viewer may open the screen: undefined while their permissions have not loaded, true
 * for a path without a read of its own (the coach and referee workspace, a record's page).
 */
export function mayOpen(viewer: Viewer, path: string): boolean | undefined {
  const reads = SCREEN_READS.get(path);
  if (!reads) return true;
  const capability = SCREEN_CAPABILITIES.get(path);
  if (capability && viewer.isCapabilityEnabled(capability) !== true) return false;
  const queue = SCREEN_QUEUES.get(path);
  if (queue && viewer.readsQueue(queue) !== true) return viewer.readsQueue(queue);
  const answers = reads.map((id) => viewer.isPermitted(id));
  if (answers.includes(true)) return true;
  return answers.includes(undefined) ? undefined : false;
}

/** Where the menu opens the area for this viewer; null when none of its screens is theirs. */
export function landingOf(viewer: Viewer, id: NavigationAreaId): string | null {
  if (viewer.isAreaVisible(id) !== true) return null;
  return AREA_READS[id].find(([path]) => mayOpen(viewer, path) === true)?.[0] ?? null;
}

/** The areas in the viewer's menu, each with the screen it opens on. */
export function menuAreas(viewer: Viewer): { area: StaffArea; landing: string }[] {
  return STAFF_AREAS.flatMap((area) => {
    const landing = landingOf(viewer, area.id);
    return landing === null ? [] : [{ area, landing }];
  });
}

/** Whether the organization uses the screen: false only behind a switch that is off or unknown. */
export function useScreenInUse(): (path: string) => boolean {
  const permissions = usePermissions();
  return (path) => {
    const capability = SCREEN_CAPABILITIES.get(path);
    return !capability || permissions.isCapabilityEnabled(capability) === true;
  };
}

/**
 * For an area's tabs: true until the first permission read settles, so that the row waits for it
 * instead of showing every tab and then taking some away. A read that failed, or that waits for a
 * connection, holds nothing back: every tab is shown and the API decides.
 */
export function useTabsHeld(): boolean {
  const { data, query } = usePermissions();
  return data === undefined && query.fetchStatus === 'fetching';
}

/** For an area's tabs: hides the screens the viewer's role may not read, once that is known. */
export function useMayOpen(): (path: string) => boolean {
  const permissions = usePermissions();
  return (path) => mayOpen(permissions, path) !== false;
}
