/**
 * In-area navigation for "Programs and camps", "Registrations and waitlists" and "Finance"
 * (SPK-UX-005): a labelled list of links, the current one marked with `aria-current`, operable by
 * keyboard (SPK-UX-009).
 */
import type { CapabilityId } from '@sportspark/api-client';
import { NavLink } from 'react-router';
import { usePermissions } from '../../api/permissions';
import { useMayOpen, useTabsHeld } from '../../navigation/screen-reads';
import { TabTrack } from '../../ui/glass/GlassCard';

export interface SectionLink {
  to: string;
  label: string;
  /** Match only this exact path (the area's home). */
  end?: boolean;
  /**
   * A conditional screen's capability switch. While the organization has it off the rail lists no
   * shortcut, and the tab says so ("Point of sale · turned off", walkthrough issue 10): it stays,
   * because what a switch never gates (voids, returns, closing a register session, reads) is done
   * on that screen (DEC-016).
   */
  capability?: CapabilityId;
}

export function SectionNav({ label, links }: { label: string; links: readonly SectionLink[] }) {
  const permissions = usePermissions();
  const mayOpen = useMayOpen();
  const held = useTabsHeld();
  const off = (link: SectionLink) =>
    !!link.capability && permissions.isCapabilityEnabled(link.capability) === false;
  return (
    <nav aria-label={label} className="rf-section-nav">
      <TabTrack held={held}>
        <ul>
          {links
            .filter((link) => mayOpen(link.to))
            .map((link) => (
              <li key={link.to}>
                <NavLink to={link.to} end={link.end} data-off={off(link) || undefined}>
                  {link.label}
                  {off(link) ? ' · turned off' : ''}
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
  { to: '/registrations/waiting-to-pay', label: 'Waiting to pay' },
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
  { to: '/finance/memberships', label: 'Memberships', capability: 'memberships' },
  { to: '/finance/session-packages', label: 'Session packages', capability: 'session_packages' },
  { to: '/finance/point-of-sale', label: 'Point of sale', capability: 'point_of_sale' },
  {
    to: '/finance/accounting-exports',
    label: 'Accounting export batches',
    capability: 'accounting',
  },
];

export const PROGRAM_LINKS: readonly SectionLink[] = [
  { to: '/programs', label: 'Programs', end: true },
  { to: '/programs/policies', label: 'Policies and waivers' },
  { to: '/programs/entitlements', label: 'What a registration gives' },
];
