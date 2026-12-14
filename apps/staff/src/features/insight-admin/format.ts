/**
 * Formatting for the Reports (SCR-S-43 to SCR-S-45) and Administration (SCR-S-46 to SCR-S-48)
 * screens. Money is integer minor units with its currency and is never summed across currencies
 * (SPK-PAY-001, metric dictionary rule G5). Instants are shown in the facility's time zone when the
 * API names one (SPK-SCHED-008); otherwise the zone is printed so it is never mistaken for
 * facility-local time. A null figure is "not available", never zero (rule G13).
 */
import type { Schema } from '@sportspark/api-client';

const LOCALE = 'en-US';

/** Fraction digits of a currency's minor unit (2 for USD, 0 for JPY), or null when unknown. */
export function minorDigits(currency: string): number | null {
  try {
    return (
      new Intl.NumberFormat(LOCALE, { style: 'currency', currency }).resolvedOptions()
        .maximumFractionDigits ?? null
    );
  } catch {
    return null;
  }
}

export function formatMinor(amountMinor: number, currency: string | null | undefined): string {
  // Walkthrough issue 7: never "0 minor units (currency not stated)".
  if (!currency) return amountMinor === 0 ? 'None' : 'An amount without its currency (not shown)';
  const digits = minorDigits(currency);
  if (digits === null) return `${amountMinor.toLocaleString(LOCALE)} minor units ${currency}`;
  return new Intl.NumberFormat(LOCALE, { style: 'currency', currency }).format(
    amountMinor / 10 ** digits,
  );
}

/** Major-unit text typed by a person ("12.50") to integer minor units, or null when invalid. */
export function parseMajorToMinor(text: string, currency: string): number | null {
  const digits = minorDigits(currency);
  if (digits === null) return null;
  const trimmed = text.trim();
  const pattern = digits === 0 ? /^\d+$/ : new RegExp(`^\\d+(\\.\\d{1,${digits}})?$`);
  if (!pattern.test(trimmed)) return null;
  const [whole = '0', fraction = ''] = trimmed.split('.');
  return Number(whole) * 10 ** digits + Number(fraction.padEnd(digits, '0') || '0');
}

export function formatCount(value: number): string {
  return value.toLocaleString(LOCALE);
}

export function formatHours(value: number): string {
  return `${value.toLocaleString(LOCALE, { maximumFractionDigits: 2 })} hours`;
}

export function formatRatio(value: number): string {
  return `${(value * 100).toLocaleString(LOCALE, { maximumFractionDigits: 1 })}%`;
}

type MetricUnit = Schema<'ReportingMetricUnit'>;

export function formatQuantity(
  value: number,
  unit: MetricUnit | Schema<'ReportColumn'>['type'],
  currency: string | null,
): string {
  switch (unit) {
    case 'count':
      return formatCount(value);
    case 'hours':
      return formatHours(value);
    case 'ratio':
      return formatRatio(value);
    case 'minutes':
      return `${value.toLocaleString(LOCALE, { maximumFractionDigits: 1 })} minutes`;
    case 'minor_units':
      return formatMinor(value, currency);
    default:
      return String(value);
  }
}

/** "Mar 3, 2026, 09:30 PST" in the given IANA zone, or in the device zone with its name. */
export function formatInstant(iso: string | null | undefined, timeZone?: string | null): string {
  if (!iso) return 'not recorded';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  try {
    return new Intl.DateTimeFormat(LOCALE, {
      year: 'numeric',
      month: 'short',
      day: 'numeric',
      // Tour issue 3-5: "3:31 AM", never "03:31" (SPK-UX-010).
      hour: 'numeric',
      minute: '2-digit',
      timeZone: timeZone ?? undefined,
      timeZoneName: 'short',
    }).format(date);
  } catch {
    return date.toISOString();
  }
}

/** Whether the API's time zone is a valid IANA name this browser understands (SPK-SCHED-008). */
export function isValidTimeZone(timeZone: string): boolean {
  if (!timeZone || !/^[A-Za-z_]+(\/[A-Za-z0-9_+-]+)*$/.test(timeZone)) return false;
  try {
    new Intl.DateTimeFormat(LOCALE, { timeZone }).format(0);
    return true;
  } catch {
    return false;
  }
}

/** YYYY-MM-DD of an instant in a time zone (the device zone when none is given). */
export function localDateOf(at: Date, timeZone?: string | null): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    timeZone: timeZone ?? undefined,
  }).formatToParts(at);
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? '';
  return `${get('year')}-${get('month')}-${get('day')}`;
}

/** Device-local midnight of a YYYY-MM-DD date as an ISO instant (organization-wide periods). */
export function deviceMidnight(date: string, addDays = 0): string | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return null;
  const [y, m, d] = date.split('-').map(Number) as [number, number, number];
  const at = new Date(y, m - 1, d + addDays, 0, 0, 0, 0);
  return Number.isNaN(at.getTime()) ? null : at.toISOString();
}

/** A `datetime-local` value (device zone) as an ISO instant, or null when empty or invalid. */
export function localDateTimeToInstant(value: string): string | null {
  if (!value) return null;
  const at = new Date(value);
  return Number.isNaN(at.getTime()) ? null : at.toISOString();
}

/** First eight characters of an opaque id, for dense tables (the full id stays in `title`). */
export function shortId(id: string): string {
  return id.slice(0, 8);
}

export const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** "Mar 3, 2026" for a YYYY-MM-DD calendar day (a facility-local day, no zone involved). */
export function formatDay(date: string | null | undefined): string {
  if (!date) return 'not recorded';
  const match = /^(\d{4})-(\d{2})-(\d{2})$/u.exec(date);
  if (!match) return date;
  const [, y, m, d] = match.map(Number) as [number, number, number, number];
  return new Intl.DateTimeFormat(LOCALE, {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    timeZone: 'UTC',
  }).format(new Date(Date.UTC(y, m - 1, d)));
}

/** "Mar 3 to Mar 9, 2026"-style period of two calendar days, or one day when they are equal. */
export function formatPeriod(from: string, to: string): string {
  return from === to ? formatDay(from) : `${formatDay(from)} to ${formatDay(to)}`;
}

/** An ISO instant the API sent as a value ("2026-03-03T17:30:00.000Z"). */
const ISO_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})$/u;
const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/u;

/**
 * A scalar the API sent in a report row or reconciliation evidence, as plain text. An instant is
 * shown in the facility's time zone and a calendar day as a date (walkthrough wording, SPK-SCHED-008):
 * never the raw ISO text.
 */
export function formatScalar(value: unknown, timeZone?: string | null): string {
  if (value === null || value === undefined) return 'none';
  if (typeof value === 'boolean') return value ? 'Yes' : 'No';
  if (typeof value === 'number') return formatCount(value);
  if (typeof value === 'string') {
    if (ISO_INSTANT.test(value)) return formatInstant(value, timeZone);
    if (ISO_DAY.test(value)) return formatDay(value);
    return value;
  }
  return JSON.stringify(value);
}
