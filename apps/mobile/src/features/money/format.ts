/**
 * Display formatting for the participation, money and support screens (SCR-C-32 to SCR-C-35).
 * Display only: amounts arrive in integer minor units with an explicit currency (SPK-PAY-001) and
 * are formatted exactly as sent; the client never computes a price, refund, credit or balance.
 *
 * Instants are shown with the zone named, in the facility's zone when the screen passes one
 * (SPK-SCHED-008) and the device's otherwise. Obligations, installments, credits and makeup
 * entitlements carry no facility of their own (reported as an API gap), so the screens pass the
 * facility zone the app already knows (`useKnownFacilityZone`), else nothing.
 */
import type { Schema } from '@sportspark/api-client';

/**
 * `formatMoney(12550, 'USD')` is "$125.50"; negative amounts keep their sign. An unknown currency
 * code falls back to "12550 minor units XYZ" rather than guessing an exponent.
 */
export function formatMoney(amountMinor: number, currency: string): string {
  let formatter: Intl.NumberFormat;
  try {
    formatter = new Intl.NumberFormat('en-US', { style: 'currency', currency });
  } catch {
    return `${amountMinor} minor units ${currency}`;
  }
  const digits = formatter.resolvedOptions().maximumFractionDigits ?? 2;
  return formatter.format(amountMinor / 10 ** digits);
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** A calendar date (`2026-11-02`) as "Nov 2, 2026", with no time-zone shift. */
export function formatDateOnly(date: string): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
  if (!match) return date;
  const [, year, month, day] = match;
  return `${MONTHS[Number(month) - 1] ?? month} ${Number(day)}, ${year}`;
}

export function formatDateRange(startsOn: string, endsOn: string): string {
  return startsOn === endsOn
    ? formatDateOnly(startsOn)
    : `${formatDateOnly(startsOn)} to ${formatDateOnly(endsOn)}`;
}

/** Formats in `zone` when the platform knows it, else in the device's zone. */
function inZone(date: Date, options: Intl.DateTimeFormatOptions, zone?: string): string {
  if (zone) {
    try {
      return new Intl.DateTimeFormat('en-US', { ...options, timeZone: zone }).format(date);
    } catch {
      // RangeError for a zone the platform does not know: the device's zone, named, below.
    }
  }
  return new Intl.DateTimeFormat('en-US', options).format(date);
}

/**
 * An instant as "Sat, Oct 24, 12:10 PM PDT": in `zone` (the facility's, SPK-SCHED-008) when
 * given, else the device's; the zone is always named.
 */
export function formatInstant(iso: string, zone?: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return inZone(
    date,
    {
      weekday: 'short',
      month: 'short',
      day: 'numeric',
      hour: 'numeric',
      minute: '2-digit',
      timeZoneName: 'short',
    },
    zone,
  );
}

/** The day of an instant as "Nov 1, 2026, PDT", in `zone` when given (zone always named). */
export function formatDay(iso: string, zone?: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return inZone(
    date,
    { month: 'short', day: 'numeric', year: 'numeric', timeZoneName: 'short' },
    zone,
  );
}

export function hasPassed(iso: string, now: Date): boolean {
  return new Date(iso).getTime() <= now.getTime();
}

/**
 * The words of a credits tile (tour issue 4-2; SPK-PAY-009, §4.15): the amount the money summary
 * reads (`creditsAvailable`), "$0" only when it answered with none, and never a zero while the
 * read has not answered: "…" while it loads and "Not available" when it failed. A tile that said
 * "$0" before the read answered disagreed with every other screen showing the family's credit.
 */
export function creditsTileWords(
  summary: {
    data?: { creditsAvailable: ReadonlyArray<{ amountMinor: number; currency: string }> };
    error?: unknown;
  },
  format: (amountMinor: number, currency: string) => string,
  none: string,
): { value: string; spoken: string } {
  if (summary.data) {
    const credits = summary.data.creditsAvailable[0];
    return credits
      ? {
          value: format(credits.amountMinor, credits.currency),
          spoken: format(credits.amountMinor, credits.currency),
        }
      : { value: none, spoken: 'none' };
  }
  if (summary.error) return { value: 'Not available', spoken: 'not available right now' };
  return { value: '…', spoken: 'loading' };
}

/**
 * The API's own name for a checkout's balance ("Registration order", finance checkout and pay-time
 * plans) when nothing more specific is known.
 */
export const GENERIC_ORDER_DESCRIPTION = 'Registration order';

/**
 * What an amount due is called on every screen (family walkthrough: one plain name). A checkout's
 * balance is an "Order", as its own page is titled; any other description is the API's words.
 */
export function feeName(description: string): string {
  return description.trim() === GENERIC_ORDER_DESCRIPTION ? 'Order' : description;
}

/**
 * The "Paid this year" tile: what was paid less what was given back in the same time (the API keeps
 * the two apart, SPK-PAY-011), with a line that says so. More given back than paid, for a payment
 * of the year before, reads as nothing paid.
 */
export function paidThisYearWords(
  summary: Pick<Schema<'PersonMoneySummary'>, 'paidThisYear' | 'refundedThisYear'> | undefined,
): { value: string; note: string | null } {
  const paid = summary?.paidThisYear[0] ?? summary?.refundedThisYear[0];
  if (!summary || !paid) return { value: '$0', note: null };
  const { currency } = paid;
  const of = (amounts: readonly Schema<'CurrencyAmount'>[]) =>
    amounts.find((a) => a.currency === currency)?.amountMinor ?? 0;
  const words = (minor: number) => formatMoney(minor, currency).replace(/\.00$/u, '');
  const returned = of(summary.refundedThisYear);
  return {
    value: words(Math.max(0, of(summary.paidThisYear) - returned)),
    note: returned > 0 ? `${words(returned)} given back is taken off` : null,
  };
}
