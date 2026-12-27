/**
 * What a maps app is asked for; shared by Home and game day.
 */

/** The maps address for a facility: its address lines, else its name. */
export function mapsQuery(
  facility: { name: string; address: Record<string, unknown> | null } | undefined,
  fallback: string | null,
): string | null {
  const address = facility?.address ?? null;
  const lines = address
    ? Object.values(address).filter((v): v is string => typeof v === 'string' && v.trim() !== '')
    : [];
  const text = lines.length > 0 ? lines.join(', ') : (facility?.name ?? fallback);
  return text ? text : null;
}
