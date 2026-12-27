/**
 * The order results are listed in; shared by the results and a dispute.
 */
import type { Schema } from '@sportspark/api-client';

type ResultRevision = Schema<'ResultRevision'>;

/** The official revision, if any, then the rest newest first (SPK-RESULT-004 history). */
export function orderRevisions(revisions: ResultRevision[]) {
  const sorted = [...revisions].sort((a, b) => b.revisionNo - a.revisionNo);
  const official = sorted.find((r) => r.status === 'official') ?? null;
  return { official, history: sorted.filter((r) => r !== official) };
}
