/**
 * Sub-navigation of the Reports area (SCR-S-43 to SCR-S-45) and of the Administration screens built
 * here (SCR-S-46 to SCR-S-48, with the capability switches, audit records and provider events of
 * SCR-S-46 and SCR-S-47), SPK-UX-005. A screen is listed when the viewer's role holds the read it
 * opens with (`navigation/screen-reads.ts`). Links carry no personal data.
 */
import { NavLink } from 'react-router';
import { useMayOpen, useTabsHeld } from '../../navigation/screen-reads';
import { TabTrack } from '../../ui/glass/GlassCard';

type Screen = { to: string; label: string; end?: boolean };

const REPORTS: readonly Screen[] = [
  { to: '/reports/week', label: 'This week' },
  { to: '/reports', label: 'Operating reports', end: true },
  { to: '/reports/insight', label: 'Utilization, economics, demand and retention' },
  { to: '/reports/exports', label: 'Stored runs and exports' },
];

const MIGRATION: readonly Screen[] = [
  { to: '/admin/migration', label: 'Import batches', end: true },
  { to: '/admin/migration/review', label: 'Review queue' },
  { to: '/admin/migration/authority', label: 'Authority matrix' },
  { to: '/admin/migration/mappings', label: 'External mappings' },
];

const ADMIN: readonly Screen[] = [
  { to: '/admin/accounts', label: 'Accounts and roles' },
  { to: '/admin/audit', label: 'Audit records' },
  { to: '/admin/integrations', label: 'Integrations and settings' },
  { to: '/admin/capabilities', label: 'Capability switches' },
  { to: '/admin/provider-events', label: 'Provider events' },
  { to: '/admin/decisions', label: 'Open decisions' },
  { to: '/admin/migration', label: 'Migration' },
];

function AreaScreens({ label, screens }: { label: string; screens: readonly Screen[] }) {
  const mayOpen = useMayOpen();
  const held = useTabsHeld();
  return (
    <nav aria-label={label} className="ia-subnav">
      <TabTrack held={held}>
        <ul>
          {screens
            .filter((screen) => mayOpen(screen.to))
            .map((screen) => (
              <li key={screen.to}>
                <NavLink to={screen.to} end={screen.end}>
                  {screen.label}
                </NavLink>
              </li>
            ))}
        </ul>
      </TabTrack>
    </nav>
  );
}

export function ReportsNav() {
  return <AreaScreens label="Reports screens" screens={REPORTS} />;
}

export function MigrationNav() {
  return <AreaScreens label="Migration screens" screens={MIGRATION} />;
}

export function AdminNav() {
  return <AreaScreens label="Administration pages" screens={ADMIN} />;
}
