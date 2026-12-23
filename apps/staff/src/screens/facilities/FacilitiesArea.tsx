/**
 * Facilities and maintenance area (SPK-UX-005): SCR-S-41 assets and maintenance tasks, SCR-S-42
 * operating restrictions and release to service, and the gates and walk times the parent app
 * shows (SPK-UX-004).
 */
import { Link, Route, Routes } from 'react-router';
import { Icon } from '../../ui/Icon';
import { PageHeader } from '../../ui/Page';
import { DaySummaryLine } from '../../features/schedule-facilities/DaySummary';
import { SectionRedirect } from '../../features/schedule-facilities/SectionRedirect';
import { SubNav } from '../../features/schedule-facilities/SubNav';
import '../../features/schedule-facilities/schedule-facilities.css';
import { NotFoundScreen } from '../not-found/NotFoundScreen';
import { MaintenanceScreen } from './MaintenanceScreen';
import { MaintenanceTaskScreen } from './MaintenanceTaskScreen';
import { RestrictionDetailScreen } from './RestrictionDetailScreen';
import { RestrictionsScreen } from './RestrictionsScreen';
import { WayfindingScreen } from './WayfindingScreen';

// Absolute paths, as the schedule area's: a relative link resolves against the current page
// (from /facilities/restrictions, "maintenance" opened /facilities/restrictions/maintenance,
// which the restriction route read as an id: "Request validation failed"; walkthrough issue 2).
const SECTIONS = [
  { to: '/facilities/maintenance', label: 'Assets and maintenance tasks' },
  { to: '/facilities/restrictions', label: 'Operating restrictions' },
  { to: '/facilities/wayfinding', label: 'Gates and walk times' },
] as const;

export function FacilitiesArea() {
  return (
    <section aria-labelledby="area-facilities" className="area-stack">
      <PageHeader
        eyebrow={
          <>
            Operate · Restrictions, work orders and assets
            <DaySummaryLine include={{ activities: false, tasks: true }} />
          </>
        }
        title="Facilities and maintenance"
        titleId="area-facilities"
        actions={
          <Link className="button button-primary" to="/facilities/maintenance#report">
            <Icon name="add" size={19} />
            Report a problem
          </Link>
        }
      />
      <SubNav label="Facilities sections" items={SECTIONS} />
      <Routes>
        <Route index element={<SectionRedirect to="/facilities/maintenance" />} />
        <Route path="maintenance" element={<MaintenanceScreen />} />
        <Route path="maintenance/tasks/:taskId" element={<MaintenanceTaskScreen />} />
        <Route path="restrictions" element={<RestrictionsScreen />} />
        <Route path="restrictions/:restrictionId" element={<RestrictionDetailScreen />} />
        <Route path="wayfinding" element={<WayfindingScreen />} />
        <Route path="*" element={<NotFoundScreen />} />
      </Routes>
    </section>
  );
}
