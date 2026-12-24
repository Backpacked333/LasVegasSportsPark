// "Updated 4 minutes ago" for every list and record (SPK-UX-008 stale version, §4.15).
import { formatAge } from '@sportspark/api-client';

export function LastUpdated({
  at,
  now,
  prefix = 'Updated',
  notCurrent = false,
}: {
  at: Date | null;
  now: Date;
  prefix?: string;
  /** The last try to read it again failed: an age of "just now" would say that all is well. */
  notCurrent?: boolean;
}) {
  if (!at) return null;
  const age = formatAge(at, now);
  return (
    <p className="caption" data-testid="last-updated">
      {notCurrent
        ? `Not current. ${prefix} ${age === 'just now' ? 'less than a minute ago' : age}`
        : `${prefix} ${age}`}
    </p>
  );
}
