/**
 * Requests to delete an account or copy a person's data (§4.13, §4.14), in staff words. How staff
 * work with them: docs/runbooks/privacy-requests.md.
 */
import type { Schema } from '@sportspark/api-client';

export type PrivacyRequestSummary = Schema<'PrivacyRequestSummary'>;
export type PrivacyRequestDetail = Schema<'PrivacyRequestDetail'>;

export const HANDLE_PRIVACY_ACTION = 'identity.handle_privacy_request';
export const RECORD_PRIVACY_ACTION = 'identity.record_privacy_request';
export const ERASE_PERSON_ACTION = 'identity.erase_person';

export const PRIVACY_REQUEST_KEY = ['api', '/privacy-requests/{id}'] as const;
export const PRIVACY_REQUESTS_KEY = ['api', '/privacy-requests'] as const;

export const PRIVACY_STATUS = {
  received: { tone: 'warning', label: 'New' },
  in_progress: { tone: 'info', label: 'Being handled' },
  completed: { tone: 'success', label: 'Done' },
  declined: { tone: 'neutral', label: 'Declined' },
  withdrawn: { tone: 'neutral', label: 'Taken back' },
} as const satisfies Record<PrivacyRequestSummary['status'], { tone: string; label: string }>;

export function isOpenRequest(request: Pick<PrivacyRequestSummary, 'status'>): boolean {
  return request.status === 'received' || request.status === 'in_progress';
}

/** "Delete an account", "Delete a child's record", "Copy of a person's data". */
export function privacyRequestTitle(
  request: Pick<PrivacyRequestSummary, 'kind' | 'scope'>,
): string {
  if (request.kind === 'export') {
    return request.scope === 'child' ? "Copy of a child's data" : "Copy of a family's data";
  }
  return request.scope === 'child' ? "Delete a child's record" : 'Delete an account';
}

/** Who asked, for a list row. */
export function askedBy(request: Pick<PrivacyRequestSummary, 'requestedBy' | 'people'>): string {
  return request.requestedBy?.name ?? 'Someone who only has a sign-in here';
}

/** "March 3, 2027" from a date without a time. */
export function dayInWords(date: string): string {
  return new Intl.DateTimeFormat(undefined, { dateStyle: 'long', timeZone: 'UTC' }).format(
    new Date(`${date}T00:00:00Z`),
  );
}
