/**
 * Who is offered the season-running controls (SPK-UX-005, §4.14). A coach, an official or field crew
 * may open a competition and its seasons; the buttons that change them are left out for a role the
 * API would refuse. While the permissions are not known yet the API's own answer decides.
 */
import { usePermissions } from '../../api/permissions';

/** Whether to offer creating and correcting competitions, seasons and divisions. */
export function useMayManageCompetitions(): boolean {
  return usePermissions().isPermitted('competition.manage_competitions') !== false;
}
