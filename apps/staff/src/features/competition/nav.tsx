/**
 * Sub-navigation of the "Leagues and tournaments" (SCR-S-08 to SCR-S-13) and "Teams and
 * placement" (SCR-S-16 to SCR-S-19) areas (SPK-UX-005), plus the season-scoped links shared by
 * both. Links carry only opaque ids, never personal data (§4.14).
 */
import { NavLink } from 'react-router';
import { usePermissions } from '../../api/permissions';
import { useMayOpen, useTabsHeld } from '../../navigation/screen-reads';
import { TabTrack } from '../../ui/glass/GlassCard';

type Screen = { to: string; label: string; end?: boolean };

const LEAGUES: readonly Screen[] = [
  { to: '/leagues', label: 'Competitions', end: true },
  { to: '/leagues/rule-sets', label: 'Rule sets' },
  { to: '/leagues/results-review', label: 'Result review tasks' },
  { to: '/leagues/disputes', label: 'Disputes' },
  { to: '/leagues/discipline', label: 'Discipline' },
];

const TEAMS: readonly Screen[] = [
  { to: '/teams', label: 'Seasons', end: true },
  { to: '/teams/youth-groups', label: 'Youth group placement' },
];

/** The area's tabs the viewer's role may open (SPK-UX-005). */
function AreaScreens({ label, screens }: { label: string; screens: readonly Screen[] }) {
  const mayOpen = useMayOpen();
  const held = useTabsHeld();
  return (
    <nav aria-label={label} className="subnav">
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

export function LeaguesNav() {
  return <AreaScreens label="Leagues and tournaments screens" screens={LEAGUES} />;
}

export function TeamsNav() {
  return <AreaScreens label="Teams and placement screens" screens={TEAMS} />;
}

/** Links from a season to its screens in both areas. */
export function SeasonLinks({ seasonId }: { seasonId: string }) {
  const permissions = usePermissions();
  const mayListEntries = permissions.mayRead('competition.list_team_entries');
  const mayPlace = permissions.mayRead('enrollment.read_placement');
  return (
    <nav aria-label="Season screens" className="compete-tabs">
      <ul>
        <li>
          <NavLink to={`/leagues/seasons/${seasonId}`} end>
            Season and divisions
          </NavLink>
        </li>
        <li>
          <NavLink to={`/leagues/seasons/${seasonId}/fixtures`}>Fixtures and readiness</NavLink>
        </li>
        <li>
          <NavLink to={`/leagues/seasons/${seasonId}/results`}>Result revisions</NavLink>
        </li>
        <li>
          <NavLink to={`/leagues/seasons/${seasonId}/standings`}>Standings and brackets</NavLink>
        </li>
        {mayListEntries ? (
          <li>
            <NavLink to={`/teams/seasons/${seasonId}/entries`}>Team entries</NavLink>
          </li>
        ) : null}
        {mayPlace ? (
          <li>
            <NavLink to={`/teams/seasons/${seasonId}/placement`}>Placement board</NavLink>
          </li>
        ) : null}
      </ul>
    </nav>
  );
}
