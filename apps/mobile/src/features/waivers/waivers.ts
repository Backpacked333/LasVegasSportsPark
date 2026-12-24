/**
 * Wording for liability waivers in the customer app (SPK-REG-011, proposed amendment PA-01;
 * SPK-UX-010 plain words). A paper acceptance is always described as recorded from paper at the
 * front desk, never as a signature by the customer (SPK-REG-009).
 */
import type { Schema } from '@sportspark/api-client';
import type { StatusTone } from '../../ui/StatusBadge';

export type PersonWaiver = Schema<'PersonWaiver'>;
export type WaiverAcceptance = Schema<'WaiverAcceptance'>;
export type RosterWaiverStatus = PersonWaiver['status'] | 'not_evaluated';

/**
 * Whether the app asks for this waiver now: it is not accepted, or not any more, and a current
 * registration, reservation or team place needs it (`needed`; SPK-REG-011). A child who is
 * registered for nothing is asked for nothing; one the API cannot tell about is still asked for.
 */
export function waiverIsDue(waiver: Pick<PersonWaiver, 'status' | 'needed'>): boolean {
  return waiver.status !== 'current' && waiver.needed !== false;
}

/**
 * Read again after a waiver is accepted, and after any command that puts a person into an activity,
 * a rental or a team or takes them out: `needed` follows what they are in (SPK-REG-011).
 */
export const PERSON_WAIVERS_KEY = ['api', '/people/{id}/waivers'] as const;

export const WAIVER_STATUS: Record<RosterWaiverStatus, { tone: StatusTone; label: string }> = {
  current: { tone: 'success', label: 'Waiver accepted' },
  lapsed: { tone: 'warning', label: 'Waiver needs accepting again' },
  missing: { tone: 'pending', label: 'Waiver not accepted yet' },
  not_evaluated: { tone: 'neutral', label: 'Waiver not checked' },
};

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/**
 * A calendar date as written, e.g. "Nov 10, 2026" (a date, not an instant: no zone), in the one
 * style the app writes a date with its year (family walkthrough issues 14 and 27: "12 Dec 2026"
 * beside "Dec 12" read as two styles).
 */
export function formatCalendarDate(dateOnly: string): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(dateOnly);
  const month = match ? MONTHS[Number(match[2]) - 1] : undefined;
  if (!match || !month) return dateOnly;
  return `${month} ${Number(match[3])}, ${match[1]}`;
}

/** Why a waiver is not current, in plain words; null when it is. */
export function waiverReason(waiver: {
  reason: PersonWaiver['reason'];
  lapsedAt: string | null;
}): string | null {
  switch (waiver.reason) {
    case 'never_accepted':
      return 'It has not been accepted yet.';
    case 'no_version_in_force':
      return 'There is no approved version to accept right now. Ask the front desk.';
    case 'new_version':
      return 'The wording changed and has to be accepted again.';
    case 'renewal_due':
      return waiver.lapsedAt
        ? `It was due for renewal on ${formatCalendarDate(waiver.lapsedAt)}.`
        : 'It is due for renewal.';
    default:
      return null;
  }
}

/**
 * How and by whom an acceptance was given. `signer` is the display name of the person who
 * accepted ("you" when it is the account holder).
 */
export function acceptanceDetail(acceptance: WaiverAcceptance, signer: string): string {
  if (acceptance.method === 'paper') {
    const dated = acceptance.paperDatedOn
      ? `paper dated ${formatCalendarDate(acceptance.paperDatedOn)}`
      : 'paper';
    return `Recorded from paper by the front desk (${dated}); the paper names ${signer} as the signer`;
  }
  const desk = acceptance.recordedByKind === 'staff' ? ' at the front desk' : '';
  return `Accepted on ${formatCalendarDate(acceptance.signedAt)} by ${signer}${desk}`;
}
