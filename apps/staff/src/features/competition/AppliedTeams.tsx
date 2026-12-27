/**
 * The teams of a season that applied and wait for a decision (SPK-COMP-004, SPK-UX-006), for the
 * staff who may decide (`competition.approve_team_entry`): the number and the way to the season's
 * team entries, on the season home, the league's "Needs your call" and the list of seasons. The
 * same applications are counted beside "Teams and placement" in the side menu
 * (`GET /v1/me/attention`). Nothing is shown while nobody waits, or when the read is not allowed.
 */
import { Link } from 'react-router';
import { usePermissions } from '../../api/permissions';
import { useApiQuery } from '../../api/useApiQuery';
import { StatusBadge } from '../../ui/StatusBadge';

/** How many teams wait for a decision in the season; null while unknown or not readable. */
export function useAppliedTeams(seasonId: string | undefined): number | null {
  const decides = usePermissions().isPermitted('competition.approve_team_entry') === true;
  const applied = useApiQuery({
    path: '/team-entries',
    request: { query: { seasonId: seasonId ?? '', status: 'applied' } },
    enabled: decides && !!seasonId,
  });
  return applied.data?.length ?? null;
}

export const appliedTeamsPath = (seasonId: string) =>
  `/teams/seasons/${seasonId}/entries?show=applied`;

const teamsWaiting = (count: number) => (count === 1 ? '1 team applied' : `${count} teams applied`);

/** A row of the "Needs your call" list. */
export function AppliedTeamsCall({ seasonId, count }: { seasonId: string; count: number }) {
  return (
    <li>
      <StatusBadge tone="pending" label="Team applications" />
      <span className="call-title">{teamsWaiting(count)}</span>
      <span className="caption">Accept or decline; the captain is told either way.</span>
      <span className="actions-row">
        <Link className="button button-primary button-sm" to={appliedTeamsPath(seasonId)}>
          Review the teams
        </Link>
      </span>
    </li>
  );
}

/** The number on a season's card in the list of seasons. */
export function AppliedTeamsNote({
  seasonId,
  seasonName,
}: {
  seasonId: string;
  seasonName: string;
}) {
  const count = useAppliedTeams(seasonId);
  if (!count) return null;
  return (
    <Link to={appliedTeamsPath(seasonId)} aria-label={`${teamsWaiting(count)} to ${seasonName}`}>
      <StatusBadge tone="pending" label={`${teamsWaiting(count)}, waiting for a decision`} />
    </Link>
  );
}
