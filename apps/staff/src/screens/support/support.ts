/**
 * Support case vocabulary (SPK-SUPPORT-002, SPK-UX-010): the words the front desk reads for what the
 * API names by code. The codes themselves only travel in the requests. Never colour alone.
 */
import type { Schema } from '@sportspark/api-client';
import { codeLabel, queueLabel } from '../../ui/codes';
import { STAFF_ROLES } from '../../features/insight-admin/labels';
import type { StatusTone } from '../../ui/StatusBadge';

export type CaseStatus = Schema<'CaseStatus'>;
export type CaseCategory = Schema<'CaseCategory'>;
export type CasePriority = Schema<'CasePriority'>;
export type CaseEvent = Schema<'CaseTransitionEvent'>;
export type CaseResolutionKind = Schema<'CaseResolutionKind'>;

export const CASE_STATUS_TONE: Record<CaseStatus, StatusTone> = {
  open: 'warning',
  waiting_customer: 'pending',
  waiting_internal: 'pending',
  resolved: 'success',
  closed: 'neutral',
};

export const CASE_PRIORITY_TONE: Record<CasePriority, StatusTone> = {
  low: 'neutral',
  normal: 'info',
  high: 'warning',
  urgent: 'danger',
};

export const CASE_STATUSES: readonly CaseStatus[] = [
  'open',
  'waiting_customer',
  'waiting_internal',
  'resolved',
  'closed',
];

/** A status inside a sentence: "Status: waiting for the customer". */
export const CASE_STATUS_WORDS: Record<CaseStatus, string> = {
  open: 'open',
  waiting_customer: 'waiting for the customer',
  waiting_internal: 'waiting for another team',
  resolved: 'resolved',
  closed: 'closed',
};

export const CASE_CATEGORIES: readonly CaseCategory[] = [
  'access',
  'registration',
  'payment',
  'schedule',
  'team',
  'facility',
  'other',
];

export const CASE_PRIORITIES: readonly CasePriority[] = ['low', 'normal', 'high', 'urgent'];

export const CASE_EVENT_LABELS: Record<CaseEvent, string> = {
  wait_customer: 'Wait for the customer',
  wait_internal: 'Wait for another team',
  resume: 'Resume',
  resolve: 'Resolve',
  reopen: 'Reopen',
  close: 'Close',
};

/**
 * How a case can end, the everyday one first: most requests are questions, and answering one is all
 * there is to do. `action_taken` needs something that was done and is on the case (SPK-SUPPORT-003).
 */
export const RESOLUTION_KINDS: readonly { value: CaseResolutionKind; label: string }[] = [
  { value: 'information_provided', label: 'The question was answered' },
  { value: 'action_taken', label: 'Something was done for the customer' },
  { value: 'no_action_needed', label: 'Nothing had to be done' },
  { value: 'duplicate', label: 'It is already handled in another case' },
  { value: 'customer_unreachable', label: 'The customer could not be reached' },
];
export const EVERYDAY_RESOLUTION: CaseResolutionKind = 'information_provided';

export function resolutionLabel(kind: string): string {
  return RESOLUTION_KINDS.find((k) => k.value === kind)?.label ?? 'Resolved';
}

/**
 * What staff do for a customer on another page that a case can take as something done
 * (SPK-SUPPORT-003): the API checks it by the operation the staff member started, so only commands
 * that start one are offered. Not a retried checkout: the customer started that one, and the API
 * refuses somebody else's.
 */
export const CASE_DEEDS = [
  'finance.refund',
  'enrollment.transfer_enrollment',
  'enrollment.manage_placement',
  'competition.manage_fixtures',
] as const;

/** GET /cases?origin (SUP-01): how the case was opened, or which origin record it coordinates. */
export type CaseOrigin = Schema<'CaseOriginFilter'>;
export const CASE_ORIGINS: readonly { value: CaseOrigin; label: string }[] = [
  { value: 'customer', label: 'A customer’s own request' },
  { value: 'staff', label: 'Opened by staff' },
  { value: 'access_review', label: 'An access dispute' },
  { value: 'exception', label: 'A task on Today' },
];

export const CASES_KEY = ['api', '/cases'] as const;
export const CASE_KEY = ['api', '/cases/{id}'] as const;

/**
 * The teams a case can be given to: the staff roles by name, and the one it has now when the
 * organization set up a queue of its own.
 */
export function teamOptions(current?: string | null): { value: string; label: string }[] {
  const teams: string[] = [...STAFF_ROLES];
  if (current && !teams.includes(current)) teams.push(current);
  return teams.map((team) => ({ value: team, label: queueLabel(team) }));
}

/** What a new case can be about: records with a page, and what stands before their reference in its address. */
const CASE_RECORDS = [
  { value: 'enrollment', label: 'A registration', page: 'enrollments' },
  { value: 'payment_attempt', label: 'A payment', page: 'payments' },
  { value: 'obligation', label: 'A fee to pay', page: 'obligations' },
  { value: 'booking', label: 'A rental or party', page: 'rentals|parties' },
  { value: 'fixture', label: 'A game', page: 'fixtures' },
  { value: 'maintenance_task', label: 'A repair or maintenance task', page: 'tasks' },
] as const;
export const CASE_RECORD_TYPES: readonly { value: string; label: string }[] = CASE_RECORDS.map(
  ({ value, label }) => ({ value, label }),
);

/** Kinds of record whose own name is no word of the desk ("Enrollment", "Payment attempt"). */
const RECORD_WORDS: Readonly<Record<string, string>> = {
  enrollment: 'Registration',
  payment_attempt: 'Payment',
  refund_attempt: 'Refund',
  obligation: 'Fee to pay',
  session_booking: 'Booked class',
  scheduling_event: 'Activity on the schedule',
  event: 'Activity on the schedule',
  fixture: 'Game',
  booking: 'Rental',
  team_entry: 'Team',
  delivery_attempt: 'Message',
  operational_exception: 'Task on Today',
};

/** What a record a case is about is called on the case. */
export function caseRecordLabel(type: string): string {
  return RECORD_WORDS[type] ?? codeLabel(type);
}

const REFERENCE = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';

/**
 * The record a pasted web address names, or null when it is not the page of such a record: the
 * address of the customer's own page must not become "a payment". A bare reference is taken too.
 */
export function referenceInAddress(type: string, address: string): string | null {
  const text = address.trim();
  if (new RegExp(`^${REFERENCE}$`, 'i').test(text)) return text.toLowerCase();
  const page = CASE_RECORDS.find((r) => r.value === type)?.page;
  const found = page && new RegExp(`/(?:${page})/(${REFERENCE})`, 'i').exec(text)?.[1];
  return found ? found.toLowerCase() : null;
}
