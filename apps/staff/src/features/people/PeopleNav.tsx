/**
 * Sub-navigation of the People and families area (SPK-UX-005): person search (SCR-S-20), the
 * organization's invitations (SCR-S-21, SPK-IAM-004), disputed access reviews (SCR-S-22),
 * duplicate review (SCR-S-23) and requests to delete or copy data (§4.14). Household, relationships and grants (SCR-S-21) open from a
 * person's record.
 */
import { NavLink } from 'react-router';
import { useMayOpen, useTabsHeld } from '../../navigation/screen-reads';
import '../../ui/form-fields.css';
import { TabTrack } from '../../ui/glass/GlassCard';

const SCREENS = [
  { to: '/people', label: 'Find a person', end: true },
  { to: '/people/invitations', label: 'Invitations' },
  { to: '/people/access-reviews', label: 'Access reviews' },
  { to: '/people/duplicates', label: 'Duplicate review' },
  { to: '/people/privacy-requests', label: 'Privacy requests' },
] as const;

export function PeopleNav() {
  const mayOpen = useMayOpen();
  const held = useTabsHeld();
  return (
    <nav aria-label="People and families">
      <TabTrack held={held}>
        <ul className="subnav">
          {SCREENS.filter((screen) => mayOpen(screen.to)).map((screen) => (
            <li key={screen.to}>
              <NavLink to={screen.to} end={'end' in screen}>
                {screen.label}
              </NavLink>
            </li>
          ))}
        </ul>
      </TabTrack>
    </nav>
  );
}
