/**
 * Formatting for the operations screens (arrival, attendance, release, staff and officials,
 * communications, workspace). Times name their zone: facility-local where the payload or the Today
 * feed gives the facility timezone (SPK-SCHED-008), otherwise the device zone, always labelled so a
 * device time is never presented as facility time. Money is minor units plus currency (SPK-PAY-001).
 */
import { zoneAbbreviation } from '../../ui/time';

/**
 * "Sat 24 Oct, 10:00 PDT" in the given IANA zone (or the device zone when unknown). The zone is
 * named in US English ("PST", never "GMT-8", tour issue 4), the 24-hour clock is kept.
 */
export function formatInstant(iso: string, timeZone?: string | null): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  const text = new Intl.DateTimeFormat('en-GB', {
    weekday: 'short',
    day: 'numeric',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
    ...(timeZone ? { timeZone } : {}),
  }).format(date);
  const zone = zoneAbbreviation(date, timeZone);
  return zone ? `${text} ${zone}` : text;
}

/** "Sat 24 Oct, 10:00 PDT to 11:00" */
export function formatRange(startIso: string, endIso: string, timeZone?: string | null): string {
  const end = new Date(endIso);
  const endText = Number.isNaN(end.getTime())
    ? endIso
    : new Intl.DateTimeFormat('en-GB', {
        hour: '2-digit',
        minute: '2-digit',
        ...(timeZone ? { timeZone } : {}),
      }).format(end);
  return `${formatInstant(startIso, timeZone)} to ${endText}`;
}

/** "16:30" in the given IANA zone (the device zone when unknown): a scoreboard-style clock. */
export function formatClock(iso: string, timeZone?: string | null): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return new Intl.DateTimeFormat('en-GB', {
    hour: '2-digit',
    minute: '2-digit',
    ...(timeZone ? { timeZone } : {}),
  }).format(date);
}

/** "AR" for "Alex Rivera": decorative initials shown beside the written name. */
export function initialsOf(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  const first = parts[0]?.[0] ?? '';
  const last = parts.length > 1 ? (parts[parts.length - 1]?.[0] ?? '') : '';
  return `${first}${last}`.toUpperCase() || '?';
}

/** The calendar date (YYYY-MM-DD) of an instant in a zone, for report and list queries. */
export function localDate(at: Date, timeZone?: string | null): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    ...(timeZone ? { timeZone } : {}),
  }).formatToParts(at);
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? '';
  return `${get('year')}-${get('month')}-${get('day')}`;
}

/** Decimal places of a currency's minor unit (USD 2, JPY 0), from the platform's Intl data. */
export function minorDigits(currency: string): number {
  try {
    return (
      new Intl.NumberFormat('en-US', { style: 'currency', currency }).resolvedOptions()
        .maximumFractionDigits ?? 2
    );
  } catch {
    return 2;
  }
}

/** "$12.50" from 1250 USD. Never floating-point arithmetic on stored values: display only. */
export function formatMoney(minor: number, currency: string): string {
  const digits = minorDigits(currency);
  try {
    return new Intl.NumberFormat('en-US', {
      style: 'currency',
      currency,
      minimumFractionDigits: digits,
      maximumFractionDigits: digits,
    }).format(minor / 10 ** digits);
  } catch {
    return `${minor} ${currency} (minor units)`;
  }
}

/**
 * Parses a typed amount ("12.50") into minor units for the currency, or null when it is not a
 * non-negative amount with at most the currency's decimal places. String arithmetic, no floats.
 */
export function parseMinor(text: string, currency: string): number | null {
  const digits = minorDigits(currency);
  const trimmed = text.trim();
  const pattern = digits > 0 ? new RegExp(`^(\\d+)(?:\\.(\\d{1,${digits}}))?$`) : /^(\d+)$/;
  const m = pattern.exec(trimmed);
  if (!m) return null;
  const whole = m[1] ?? '0';
  const fraction = (m[2] ?? '').padEnd(digits, '0');
  const value = Number(`${whole}${fraction}`);
  return Number.isSafeInteger(value) ? value : null;
}

/** "front_desk" -> "Front desk"; machine slugs shown to staff in sentence case. */
export function humanize(slug: string): string {
  const text = slug.replace(/_/g, ' ').trim();
  return text.length === 0 ? text : text[0]!.toUpperCase() + text.slice(1);
}

/** A short, non-identifying reference for an opaque id ("ref 0192f1a0"). */
export function shortRef(id: string): string {
  return `ref ${id.slice(0, 8)}`;
}

/** "2026-10-24" plus n calendar days (UTC date arithmetic on the date only). */
export function addDays(date: string, days: number): string {
  const d = new Date(`${date}T00:00:00.000Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

/**
 * `datetime-local` fields on the operations screens are read with `readZonedInput` (facility zone
 * when known, otherwise the device's, by name; a time that happens twice or never on a
 * daylight-saving change is refused, never guessed, SPK-SCHED-008) and name their clock with
 * `inputZoneHint`, the dashboard's one wording (SPK-UX-010).
 */
export { readZonedInput } from '../schedule-facilities/time';
export { inputZoneHint } from '../../ui/time';

/** One id per line or comma; blank entries dropped. */
export function idList(text: string): string[] {
  return text
    .split(/[\s,]+/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}
