import { formatRange } from './format';

/**
 * A notice's old or new details in words (SPK-COMMS-005, SPK-UX-010; tour issue 3-1): the
 * facility-local `summary` an assignment notice carries, else a schedule notice's event details
 * (`EventDetails`: start and end in the event's own zone, the spaces by name, "canceled"). Never
 * the raw fields: ids and UTC instants are not for the screen. Null for anything else, such as
 * details that only say what the notice opens.
 */
export function noticeDetails(
  details: Record<string, unknown> | null | undefined,
  zone?: string | null,
): string | null {
  if (!details) return null;
  if (typeof details.summary === 'string') return details.summary;
  const start = details.scheduledStart;
  const end = details.scheduledEnd;
  if (typeof start !== 'string' || typeof end !== 'string') return null;
  const timezone = typeof details.timezone === 'string' ? details.timezone : (zone ?? null);
  const resources = Array.isArray(details.resources) ? details.resources : [];
  const where = resources
    .map((r) => (r && typeof r === 'object' ? (r as { name?: unknown }).name : null))
    .filter((name): name is string => typeof name === 'string' && name.length > 0)
    .join(', ');
  const when = formatRange(start, end, timezone);
  const text = where ? `${when} at ${where}` : when;
  return details.status === 'canceled' ? `${text} (canceled)` : text;
}
