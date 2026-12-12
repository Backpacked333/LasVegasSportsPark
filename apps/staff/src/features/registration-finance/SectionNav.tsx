/**
 * In-area navigation for "Programs and camps", "Registrations and waitlists" and "Finance"
 * (SPK-UX-005): a labelled list of links, the current one marked with `aria-current`, operable by
 * keyboard (SPK-UX-009).
 */
import { NavLink } from 'react-router';
import { TabTrack } from '../../ui/glass/GlassCard';

export interface SectionLink {
  to: string;
  label: string;
  /** Match only this exact path (the area's home). */
  end?: boolean;
}

export function SectionNav({ label, links }: { label: string; links: readonly SectionLink[] }) {
  return (
    <nav aria-label={label} className="rf-section-nav">
      <TabTrack>
        <ul>
          {links.map((link) => (
            <li key={link.to}>
              <NavLink to={link.to} end={link.end}>
                {link.label}
              </NavLink>
            </li>
          ))}
        </ul>
      </TabTrack>
    </nav>
  );
}

export const REGISTRATION_LINKS: readonly SectionLink[] = [
  { to: '/registrations', label: 'Overview', end: true },
  { to: '/registrations/queue', label: 'Approvals' },
  { to: '/registrations/assisted', label: 'Assisted registration' },
  { to: '/registrations/waitlists', label: 'Waitlists' },
  { to: '/registrations/enrollments', label: 'Cancellations and transfers' },
];

export const FINANCE_LINKS: readonly SectionLink[] = [
  { to: '/finance', label: 'Overview', end: true },
  { to: '/finance/obligations', label: 'Obligations and orders' },
  { to: '/finance/payments', label: 'Payment attempts' },
  { to: '/finance/credits', label: 'Refunds and credits' },
  { to: '/finance/reconciliation', label: 'Reconciliation' },
  // Conditional Package G screens (src/screens/package-g/), behind their capability switches.
  { to: '/finance/memberships', label: 'Memberships' },
  { to: '/finance/session-packages', label: 'Session packages' },
  { to: '/finance/point-of-sale', label: 'Point of sale' },
  { to: '/finance/accounting-exports', label: 'Accounting export batches' },
];
