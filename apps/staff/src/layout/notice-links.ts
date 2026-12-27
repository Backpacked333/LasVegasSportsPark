/**
 * Where a notice in the staff inbox leads: the staff screen of the record it is about, offered only
 * to a viewer whose role may read it (SPK-UX-005). A notice to somebody who is staff and a parent
 * can be about their own family; without the staff read it is shown as text, without a link.
 */
import { WORKSPACE_PATH } from '../navigation/areas';

interface NoticeLink {
  to: string;
  label: string;
  /** The read the screen opens with; null for the viewer's own workspace. */
  read: string | null;
}

const id = encodeURIComponent;

/** By the notice's subject kind, the most useful screen first. */
const LINKS: Readonly<Record<string, (subjectId: string) => readonly NoticeLink[]>> = {
  assignment: (s) => [
    { to: `${WORKSPACE_PATH}/assignments/${id(s)}`, label: 'Open the assignment', read: null },
  ],
  // Somebody declined an offer: the page offers the place to the next person.
  declined_assignment: (s) => [
    {
      to: `/staff/assignments/${id(s)}`,
      label: 'Open the place',
      read: 'workforce.view_assignments',
    },
  ],
  publication: () => [
    { to: '/schedule/calendar', label: 'Open the schedule', read: 'scheduling.read_schedule' },
  ],
  event: () => [
    { to: '/schedule/calendar', label: 'Open the schedule', read: 'scheduling.read_schedule' },
    { to: WORKSPACE_PATH, label: 'Open my assignments', read: null },
  ],
  fixture: (s) => [
    { to: `/leagues/fixtures/${id(s)}`, label: 'Open the game', read: 'competition.read_fixture' },
    { to: WORKSPACE_PATH, label: 'Open my assignments', read: null },
  ],
  season: (s) => [
    {
      to: `/leagues/seasons/${id(s)}`,
      label: 'Open the season',
      read: 'competition.read_competitions',
    },
  ],
  incident: (s) => [
    {
      to: `/leagues/discipline/incidents/${id(s)}`,
      label: 'Open the report',
      read: 'competition.read_discipline',
    },
  ],
  team_entry: (s) => [
    {
      to: `/teams/entries/${id(s)}/roster`,
      label: 'Open the team',
      read: 'competition.list_team_entries',
    },
  ],
  message_thread: () => [{ to: `${WORKSPACE_PATH}/messages`, label: 'Open messages', read: null }],
  offering: (s) => [
    { to: `/programs/offerings/${id(s)}`, label: 'Open the program', read: 'catalog.read_catalog' },
  ],
  application: () => [
    {
      to: '/registrations',
      label: 'Open registrations',
      read: 'enrollment.list_applications',
    },
  ],
  enrollment: (s) => [
    {
      to: `/registrations/enrollments/${id(s)}`,
      label: 'Open the enrollment',
      read: 'enrollment.read_enrollment',
    },
  ],
  obligation: (s) => [
    {
      to: `/finance/obligations/${id(s)}`,
      label: 'Open what is owed',
      read: 'finance.read_obligation',
    },
  ],
  order: (s) => [
    { to: `/finance/orders/${id(s)}`, label: 'Open the order', read: 'finance.read_checkout' },
  ],
  payment_attempt: (s) => [
    {
      to: `/finance/payments/${id(s)}`,
      label: 'Open the payment',
      read: 'finance.read_checkout',
    },
  ],
};

/** The screen a notice opens for this viewer, or null when there is none they may read. */
export function noticeLink(
  subject: { type: string; id: string } | null,
  isPermitted: (actionId: string) => boolean | undefined,
): { to: string; label: string } | null {
  if (!subject) return null;
  const link = LINKS[subject.type]?.(subject.id).find(
    (l) => l.read === null || isPermitted(l.read) === true,
  );
  return link ? { to: link.to, label: link.label } : null;
}
