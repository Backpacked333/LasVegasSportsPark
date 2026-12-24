/**
 * What a family at the front desk may pay for (SPK-PAY-004, SPK-PAY-012): each child's own fees
 * (`GET /v1/obligations?debtorPersonId=`) and, for each adult, everything they may pay
 * (`?payablePersonId=`): their own fees, the fees they are the payer of, the fee of a team they
 * captain, and a team fee with a share asked of them. A share is offered as its own fee, at the
 * share's amount; the API decides what is still owed.
 */
import { apiQueryKey, type Schema } from '@sportspark/api-client';
import { useQueries } from '@tanstack/react-query';
import { useApi } from '../../../providers/AppProviders';

type Obligation = Schema<'Obligation'>;
type Person = Schema<'Person'>;

export interface OwedFee {
  /** The obligation, and the share when it is one. */
  key: string;
  obligation: Obligation;
  /** The share asked of `payer`; the payment names it, so exactly that request is settled. */
  share: Schema<'ContributionSummary'> | null;
  /** What is asked for: the share, never more than is still owed. The desk may take less. */
  amountMinor: number;
  /** The team whose fee it is, once read. */
  team: string | null;
  payer: Person | null;
  /** A card payment for it is on its way: nothing else may be taken until it is known. */
  onItsWay: boolean;
}

/** "Sparks: League fee"; the team is named once. */
export function feeLabel(fee: OwedFee): string {
  const { description } = fee.obligation;
  return fee.team && !description.includes(fee.team) ? `${fee.team}: ${description}` : description;
}

export function useOwedFees(members: readonly Person[] | null) {
  const api = useApi();
  const people = members ?? [];
  const reads = useQueries({
    queries: people.map((person) => {
      const query = {
        ...(person.kind === 'adult'
          ? { payablePersonId: person.id }
          : { debtorPersonId: person.id }),
        status: 'open' as const,
        limit: 50,
      };
      return {
        queryKey: apiQueryKey('/obligations', { query }),
        queryFn: async ({ signal }: { signal: AbortSignal }) =>
          (await api.request('get', '/obligations', { query, signal })).data,
      };
    }),
  });
  const adults = people.filter((p) => p.kind === 'adult');
  const found = new Map<string, { obligation: Obligation; adult: Person | null }>();
  people.forEach((person, i) => {
    for (const obligation of reads[i]?.data?.items ?? []) {
      if (obligation.status !== 'open' || obligation.totals.remainingMinor <= 0) continue;
      if (found.has(obligation.id)) continue;
      found.set(obligation.id, { obligation, adult: person.kind === 'adult' ? person : null });
    }
  });
  const teamIds = [
    ...new Set(
      [...found.values()].flatMap(({ obligation }) =>
        obligation.debtor.teamEntryId ? [obligation.debtor.teamEntryId] : [],
      ),
    ),
  ];
  const teams = useQueries({
    queries: teamIds.map((id) => ({
      queryKey: apiQueryKey('/team-entries/{id}', { path: { id } }),
      queryFn: async ({ signal }: { signal: AbortSignal }) =>
        (await api.request('get', '/team-entries/{id}', { path: { id }, signal })).data,
      staleTime: 5 * 60_000,
    })),
  });

  const fees: OwedFee[] = [...found.values()]
    .sort((a, b) => a.obligation.dueAt.localeCompare(b.obligation.dueAt))
    .flatMap(({ obligation, adult }): OwedFee[] => {
      const teamAt = teamIds.indexOf(obligation.debtor.teamEntryId ?? '');
      const base = {
        obligation,
        team: teamAt >= 0 ? (teams[teamAt]?.data?.team.name ?? null) : null,
        onItsWay: Boolean(obligation.liveAttempt),
      };
      const shares = (obligation.contributions ?? []).flatMap((share) => {
        const payer = adults.find((a) => a.id === share.requestedPersonId);
        return share.status === 'requested' && payer ? [{ share, payer }] : [];
      });
      if (shares.length === 0) {
        return [
          {
            ...base,
            key: obligation.id,
            share: null,
            amountMinor: obligation.totals.remainingMinor,
            payer: adult ?? adults[0] ?? null,
          },
        ];
      }
      return shares.map(({ share, payer }) => ({
        ...base,
        key: `${obligation.id}|${share.id}`,
        share,
        amountMinor: Math.min(share.amountMinor, obligation.totals.remainingMinor),
        payer,
      }));
    });
  return {
    fees,
    ready: people.length > 0 && reads.every((r) => r.data !== undefined || r.isError),
    failed: reads.some((r) => r.isError),
    /** Reads every balance again; rejects when one cannot be read. */
    reread: () => Promise.all(reads.map((r) => r.refetch({ throwOnError: true }))),
  };
}
