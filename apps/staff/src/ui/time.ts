/**
 * Times on staff screens (SPK-SCHED-008): facility-local when the facility's timezone is known
 * (from the facility directory, `GET /v1/facilities`), otherwise the device's zone, always with the zone named so a time is never
 * mistaken for facility-local time.
 */

/**
 * "Dec 12, 3:31 AM PST": month first, the 12-hour clock without a leading zero, and the zone in US
 * English, as every staff time is written (tour issues 2-7 and 3-5, SPK-UX-010).
 */
export function formatDateTime(iso: string, timeZone?: string | null): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  const text = new Intl.DateTimeFormat('en-US', {
    day: 'numeric',
    month: 'short',
    hour: 'numeric',
    minute: '2-digit',
    ...(timeZone ? { timeZone } : {}),
  }).format(date);
  const zone = zoneAbbreviation(date, timeZone);
  return zone ? `${text} ${zone}` : text;
}

/** "3:31 AM" (tour issue 3-5: never "03:31", never without AM or PM). */
export function formatTime(iso: string, timeZone?: string | null): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return new Intl.DateTimeFormat('en-US', {
    hour: 'numeric',
    minute: '2-digit',
    ...(timeZone ? { timeZone } : {}),
  }).format(date);
}

/** "10:00 AM to 11:30 AM PDT" in the facility's zone. */
export function formatTimeRange(start: string, end: string, timeZone?: string | null): string {
  const zone = zoneAbbreviation(new Date(start), timeZone);
  return `${formatTime(start, timeZone)} to ${formatTime(end, timeZone)}${zone ? ` ${zone}` : ''}`;
}

/** "45 min", "2 h 5 min", "3 d". */
export function formatMinutes(minutes: number): string {
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  return hours < 24 ? `${hours} h ${minutes % 60} min` : `${Math.floor(hours / 24)} d`;
}

/** The device's IANA time zone (for example America/New_York), or null when the platform does not say. */
export function deviceTimeZone(): string | null {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || null;
  } catch {
    return null;
  }
}

/** `timeZone` when the platform knows it as an IANA zone, otherwise null (the device zone, named). */
export function knownTimeZone(timeZone: string | null | undefined): string | null {
  if (!timeZone) return null;
  try {
    new Intl.DateTimeFormat(undefined, { timeZone });
    return timeZone;
  } catch {
    return null;
  }
}

/**
 * "your device's time zone (America/New_York)", or "your device's time zone" when the platform does
 * not say: the one wording for the device's clock on every staff screen (SPK-UX-010).
 */
export function deviceZonePhrase(): string {
  const zone = deviceTimeZone();
  return zone ? `your device's time zone (${zone})` : "your device's time zone";
}

/**
 * The hint naming the clock a `datetime-local` field is read in (SPK-SCHED-008), in one wording on
 * every staff screen (SPK-UX-010): "Facility time (America/Los_Angeles)." when the facility's zone
 * is known, otherwise "Your device's time zone (America/New_York).", so a time typed on a device in
 * another zone is never mistaken for facility time.
 */
export function inputZoneHint(timeZone: string | null | undefined): string {
  const zone = knownTimeZone(timeZone);
  if (zone) return `Facility time (${zone}).`;
  const phrase = deviceZonePhrase();
  return `${phrase[0]!.toUpperCase()}${phrase.slice(1)}.`;
}

/** A `datetime-local` input value (device zone) as an ISO instant, or null when empty or invalid. */
export function localInputToIso(value: string): string | null {
  if (!value) return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

/**
 * The short name of a zone at an instant as staff read it ("PST", "PDT", "EST"), from US English
 * names, the dashboard's language: British English data names US zones by offset ("GMT-8"), which
 * read as a raw value on the referee and workspace screens (tour issue 4). The device's zone when
 * `timeZone` is not given; empty when the platform names none.
 */
export function zoneAbbreviation(at: Date, timeZone?: string | null): string {
  try {
    return (
      new Intl.DateTimeFormat('en-US', {
        timeZoneName: 'short',
        ...(timeZone ? { timeZone } : {}),
      })
        .formatToParts(at)
        .find((p) => p.type === 'timeZoneName')?.value ?? ''
    );
  } catch {
    return '';
  }
}
