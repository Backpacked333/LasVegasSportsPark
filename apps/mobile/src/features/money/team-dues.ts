/**
 * What the account holder has to pay for a team (SPK-PAY-004, SPK-PAY-005). A team fee is the
 * team's debt, so `GET /v1/obligations?debtorPersonId=` never lists it: without these reads
 * Payments said "Nothing is due right now" to a captain whose team owed its whole fee.
 *
 * - The open fee of a team they captain and are the payer of
 *   (`GET /v1/obligations?teamEntryId=&status=open`), less the shares already asked of players;
 *   of a team that left the season too, for as long as staff have not canceled its fee.
 * - A share asked of them, or of somebody they pay for
 *   (`GET /v1/me/contribution-requests?status=requested`).
 */
import { presentationForError, type Schema } from '@sportspark/api-client';
import type { Href } from 'expo-router';
import { useMemo } from 'react';
import { useApiQuery } from '../../api/useApiQuery';
import { teamRoutes } from '../teams/routes';
import { useApiReads, useSignedIn } from '../today/queries';
import { feeName } from './format';
import { moneyRoutes } from './routes';

export interface TeamDue {
  id: string;
  title: string;
  amountMinor: number;
  currency: string;
  /** Null for a share: its day is the team fee's, which only the captain reads. */
  dueAt: string | null;
  href: Href;
}

/** Pure. */
export function teamDues(
  selfId: string | null,
  fees: readonly Schema<'Obligation'>[],
  shares: readonly Schema<'ContributionRequest'>[],
): TeamDue[] {
  const own = fees
    .filter((o) => o.status === 'open' && selfId !== null && o.responsiblePayerPersonId === selfId)
    .map((o): TeamDue => {
      const asked = (o.contributions ?? [])
        .filter((c) => c.status === 'requested')
        .reduce((sum, c) => sum + c.amountMinor, 0);
      return {
        id: o.id,
        title: feeName(o.description),
        amountMinor: o.totals.remainingMinor - asked,
        currency: o.totals.currency,
        dueAt: o.dueAt,
        href: moneyRoutes.obligation(o.id) as Href,
      };
    })
    .filter((due) => due.amountMinor > 0)
    .sort((a, b) => (a.dueAt ?? '').localeCompare(b.dueAt ?? ''));
  const asked = shares
    .filter((r) => r.status === 'requested' && r.obligation.status === 'open')
    .map((r): TeamDue => ({
      id: r.id,
      title: `Your share: ${feeName(r.obligation.description)}`,
      amountMinor: r.amountMinor,
      currency: r.currency,
      dueAt: null,
      href: teamRoutes.contribution(r.id) as Href,
    }));
  return [...own, ...asked];
}

/** The live entries, which the service lists when no status is asked for, and those that ended. */
const ENTRY_READS = [
  {},
  { query: { status: 'withdrawn' as const } },
  { query: { status: 'rejected' as const } },
];

export function useTeamDues(selfId: string | null) {
  const enabled = useSignedIn() && selfId !== null;
  const teams = useApiReads('/me/team-entries', ENTRY_READS, enabled);
  const shares = useApiQuery({
    path: '/me/contribution-requests',
    request: { query: { status: 'requested', limit: 50 } },
    enabled,
  });
  const captained = teams
    .flatMap((r) => r.data ?? [])
    .filter((t) =>
      t.members.some(
        (m) =>
          m.personId === selfId && (m.roles.includes('captain') || m.roles.includes('co_captain')),
      ),
    )
    .map((t) => t.teamEntry.id)
    .filter((id, index, ids) => ids.indexOf(id) === index)
    .join(',');
  const requests = useMemo(
    () =>
      (captained === '' ? [] : captained.split(',')).map((teamEntryId) => ({
        query: { teamEntryId, status: 'open' as const, limit: 50 },
      })),
    [captained],
  );
  const fees = useApiReads('/obligations', requests, enabled);
  const reads = [...teams, shares, ...fees];
  // A refused read (teams turned off, or not this person's) owes nothing; a failed one says nothing.
  const failed = reads.find(
    (r) => r.data === undefined && r.error && presentationForError(r.error) !== 'unavailable',
  );
  return {
    items: teamDues(
      selfId,
      fees.flatMap((r) => r.data?.items ?? []),
      shares.data?.items ?? [],
    ),
    loading: enabled && reads.some((r) => r.data === undefined && !r.error),
    error: failed?.error ?? null,
    refetch: () => reads.forEach((r) => void r.refetch()),
  };
}
