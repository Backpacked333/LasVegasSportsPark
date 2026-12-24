/**
 * Screen links inside one navigation area (SPK-UX-005), as a labelled nav with `aria-current` on
 * the current screen (SPK-UX-009 keyboard navigation; the current screen is marked by weight and a
 * border, not colour alone).
 */
import { NavLink } from 'react-router';
import { useMayOpen, useTabsHeld } from '../../navigation/screen-reads';
import { TabTrack } from '../../ui/glass/GlassCard';

export interface AreaTab {
  path: string;
  title: string;
  /** Match the path exactly (an area's index screen). */
  end?: boolean;
}

export function AreaTabs({ label, tabs }: { label: string; tabs: readonly AreaTab[] }) {
  const mayOpen = useMayOpen();
  const held = useTabsHeld();
  return (
    <nav className="ops-tabs" aria-label={label}>
      <TabTrack held={held}>
        <ul>
          {tabs
            .filter((tab) => mayOpen(tab.path))
            .map((tab) => (
              <li key={tab.path}>
                <NavLink to={tab.path} end={tab.end}>
                  {tab.title}
                </NavLink>
              </li>
            ))}
        </ul>
      </TabTrack>
    </nav>
  );
}

export const ARRIVAL_TABS: readonly AreaTab[] = [
  { path: '/arrival', title: 'Arrival desk', end: true },
  { path: '/arrival/select', title: 'One by one' },
  { path: '/arrival/attendance', title: 'Session attendance' },
  { path: '/arrival/release', title: 'Supervised release' },
  { path: '/arrival/injuries', title: 'Injuries' },
  { path: '/arrival/offline', title: 'Offline queue' },
];

export const STAFF_TABS: readonly AreaTab[] = [
  { path: '/staff/week', title: 'Team week' },
  { path: '/staff', title: 'Assignments and replacement', end: true },
  { path: '/staff/availability', title: 'Availability and qualifications' },
  { path: '/staff/fees', title: 'Fee and hours approvals' },
];

export const COMMUNICATIONS_TABS: readonly AreaTab[] = [
  { path: '/communications', title: 'Delivery status', end: true },
  { path: '/communications/compose', title: 'Compose a message' },
  { path: '/communications/templates', title: 'Message templates' },
  { path: '/communications/sequences', title: 'Message sequences' },
];

export const WORKSPACE_TABS: readonly AreaTab[] = [
  { path: '/workspace', title: 'My assignments', end: true },
  { path: '/workspace/fees', title: 'Hours and fees' },
  { path: '/workspace/assessments', title: 'Assessments' },
  { path: '/workspace/report-problem', title: 'Report a problem' },
];
