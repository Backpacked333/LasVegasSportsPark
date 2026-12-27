/**
 * What the family has to pay, counted once for every screen that says it (family walkthrough
 * issue 9: the next payment, everyone's total and one person's amount due read as disagreeing
 * totals; SPK-PAY-004, SPK-PAY-005).
 *
 * The reads are `GET /v1/obligations?debtorPersonId=&status=open` for the account holder and each
 * person the account holds `pay` over: the same cached queries Home's To do, Payments' "Next
 * payment" and the "Everyone" total of All payments make, so the three never differ. A balance
 * with nothing left to pay is not due. Amounts are summed per currency, never converted.
 */
import type { Schema } from '@sportspark/api-client';
import { useMemo } from 'react';
import { holds, useHousehold, type HouseholdPerson } from '../home/household';
import { useApiReads, useSignedIn } from '../today/queries';
import { formatMoney } from './format';

type Obligation = Schema<'Obligation'>;

/** The reads of open balances for the account holder and each person the account pays for. */
export function useOpenObligationReads(people: readonly HouseholdPerson[], enabled: boolean) {
  const payers = useMemo(() => people.filter((p) => holds(p, 'pay')), [people]);
  const requests = useMemo(
    () =>
      payers.map((p) => ({
        query: { debtorPersonId: p.id, status: 'open' as const, limit: 50 },
      })),
    [payers],
  );
  return useApiReads('/obligations', requests, enabled);
}

/** The household's open balances with something left to pay, earliest due first. */
export function openFees(obligations: readonly Obligation[]): Obligation[] {
  return obligations
    .filter((o) => o.status === 'open' && o.totals.remainingMinor > 0)
    .sort((a, b) => a.dueAt.localeCompare(b.dueAt));
}

/** "$222 due in all · 4 to pay", per currency ("$20 and CA$5 due in all"); null with nothing due. */
export function totalDue(open: readonly Obligation[]): string | null {
  if (open.length === 0) return null;
  const byCurrency = new Map<string, number>();
  for (const o of open) {
    byCurrency.set(
      o.totals.currency,
      (byCurrency.get(o.totals.currency) ?? 0) + o.totals.remainingMinor,
    );
  }
  const sums = [...byCurrency].map(([currency, minor]) => formatMoney(minor, currency));
  return `${sums.join(' and ')} due in all · ${open.length} to pay`;
}

/** Under the next payment: the total only when there is more than that one fee. */
export function dueInAll(open: readonly Obligation[]): string | null {
  return open.length < 2 ? null : totalDue(open);
}

/** The family's open balances, as Payments and Home count them. */
export function useFamilyOpenFees() {
  const { people, selfId } = useHousehold();
  const reads = useOpenObligationReads(people, useSignedIn() && !!selfId);
  return {
    open: openFees(reads.flatMap((r) => r.data?.items ?? [])),
    loading: reads.some((r) => r.isPending),
    error: reads.find((r) => r.error)?.error ?? null,
  };
}
