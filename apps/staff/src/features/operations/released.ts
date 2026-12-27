/**
 * A release refused because the child has already left (SPK-ENTRY-007): the API names the time and
 * the adult of the release that stands, so the second member of staff can see who has the child.
 */
import { ApiError } from '@sportspark/api-client';

export interface EarlierRelease {
  releasedAt: string;
  collector: string | null;
}

export function alreadyReleased(cause: unknown): EarlierRelease | null {
  if (!(cause instanceof ApiError)) return null;
  const details = cause.details as Record<string, unknown> | null | undefined;
  if (details?.['code'] !== 'already_released' || typeof details['releasedAt'] !== 'string') {
    return null;
  }
  const collector = details['collectorDisplayName'];
  return {
    releasedAt: details['releasedAt'],
    collector: typeof collector === 'string' ? collector : null,
  };
}
