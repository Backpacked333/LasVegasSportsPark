/**
 * Several amounts in one line; shared by payments and credits.
 */
import type { Schema } from '@sportspark/api-client';
import { formatMoney } from '../../features/money/format';

type Amount = Schema<'CurrencyAmount'>;

/** "$45.00", "$45.00 and CA$10.00"; `none` when the list is empty. */
export function amountsText(amounts: readonly Amount[], none: string): string {
  const shown = amounts.filter((a) => a.amountMinor !== 0);
  if (shown.length === 0) return none;
  return shown.map((a) => formatMoney(a.amountMinor, a.currency)).join(' and ');
}
