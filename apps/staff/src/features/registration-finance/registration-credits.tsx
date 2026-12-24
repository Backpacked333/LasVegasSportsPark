/**
 * Paying a registration with the family's credit (SPK-PAY-009, SPK-PAY-002): the payer's active
 * credits that may be used for a registration, in the basket's currency (`GET /v1/credits`). Their
 * ids go into the quote; the API decides how much of them it applies and what is still due. A
 * credit for other uses, spent, expired or not approved yet is never offered.
 */
import type { Schema } from '@sportspark/api-client';
import { useApiQuery } from '../../api/useApiQuery';
import { useNow } from '../../providers/AppProviders';
import { CheckboxField } from './fields';
import { formatMoney } from './format';

type Credit = Schema<'Credit'>;

export function usableForRegistration(credit: Credit, currency: string | null, now: Date): boolean {
  return (
    credit.status === 'active' &&
    credit.remainingMinor > 0 &&
    credit.permittedUses.includes('registration') &&
    (currency === null || credit.currency === currency) &&
    (credit.expiresAt === null || new Date(credit.expiresAt) > now)
  );
}

export function useRegistrationCredits(
  payerPersonId: string,
  currency: string | null,
  enabled: boolean,
): { credits: readonly Credit[]; ready: boolean } {
  const now = useNow();
  const credits = useApiQuery({
    path: '/credits',
    request: { query: { ownerPersonId: payerPersonId, limit: 50 } },
    enabled,
  });
  return {
    credits: (credits.data?.items ?? []).filter((c) => usableForRegistration(c, currency, now)),
    /** Known, or not readable: a price asked for before that would leave the credit out. */
    ready: !credits.isLoading,
  };
}

export function UseCreditField({
  credits,
  checked,
  onChange,
}: {
  credits: readonly Credit[];
  checked: boolean;
  onChange: (use: boolean) => void;
}) {
  const first = credits[0];
  if (!first) return null;
  const total = credits.reduce((sum, c) => sum + c.remainingMinor, 0);
  return (
    <CheckboxField
      label={`Use the family's credit (${formatMoney(total, first.currency)})`}
      hint="It pays for this registration first; what is left stays theirs."
      checked={checked}
      onChange={onChange}
    />
  );
}
