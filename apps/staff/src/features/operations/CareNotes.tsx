/**
 * Care flags and care notes of the people taking part in one activity (S 2d; SPK-ENTRY-004,
 * SPK-DISC-005, §4.14), for the coach's tiles and the attendance list.
 *
 * - `useCareFlags`: who has a note, by kind only (`GET /v1/attendance/care-flags`), so nothing is
 *   audited. The API answers the assigned coach or official, and desk roles that may read care notes.
 * - `CareNotesDetail`: the text of one person's notes (`GET /v1/attendance/care-notes`, audited), read
 *   when somebody opens it.
 */
import { presentationForError, type ApiError, type Schema } from '@sportspark/api-client';
import { useQueries } from '@tanstack/react-query';
import { useMemo, useState } from 'react';
import { usePermissions } from '../../api/permissions';
import { useApiQuery } from '../../api/useApiQuery';
import { useApi, useApp } from '../../providers/AppProviders';
import { Button } from '../../ui/Button';
import { ErrorReference } from '../../ui/ErrorReference';
import { Icon } from '../../ui/Icon';
import { Skeleton } from '../../ui/Skeleton';
import { attendanceQuery, type ActivityRef } from './activity';
import './care-notes.css';

export type CareKind = Schema<'CareNoteKind'>;

/** Participants one flags read may name (`ParticipantCareFlagsQuery`). */
const FLAGS_PER_READ = 60;

/** Whether nobody can tell who has a note: the read failed, or waits for a connection. */
export function careFlagsUnread(
  read: { data: unknown; error: ApiError | null },
  online: boolean,
): boolean {
  if (read.data) return false;
  return read.error ? presentationForError(read.error) !== 'unavailable' : !online;
}

/** Said over the list then: without it, no mark would read as no allergy (SPK-ENTRY-004). */
export function CareFlagsUnread({ onRetry }: { onRetry: () => void }) {
  const { online } = useApp();
  return (
    <div role="alert">
      <p>
        <strong>Care notes could not be read.</strong> An allergy may be missing from this list. Ask
        the front desk.
      </p>
      {online ? (
        <Button variant="secondary" onClick={onRetry}>
          Try again
        </Button>
      ) : null}
    </div>
  );
}

/** The kinds of notes each of these participants has. Empty for a role without the read. */
export function useCareFlags(
  activity: ActivityRef | null,
  personIds: readonly string[],
): { kinds: ReadonlyMap<string, readonly CareKind[]>; unread: boolean; retry: () => void } {
  const api = useApi();
  const permissions = usePermissions();
  const { online } = useApp();
  const allowed =
    permissions.isPermitted('entry.read_assigned_attendance') === true ||
    permissions.isPermitted('identity.read_care_notes') === true;
  const ids = useMemo(() => [...new Set(personIds)].sort(), [personIds]);
  const chunks: (ReturnType<typeof attendanceQuery> & { personIds: string[] })[] = [];
  if (allowed && activity) {
    for (let i = 0; i < ids.length; i += FLAGS_PER_READ) {
      chunks.push({ ...attendanceQuery(activity), personIds: ids.slice(i, i + FLAGS_PER_READ) });
    }
  }
  const reads = useQueries({
    queries: chunks.map((query) => ({
      queryKey: ['api', '/attendance/care-flags', { query }],
      queryFn: ({ signal }: { signal: AbortSignal }) =>
        api.get('/attendance/care-flags', { query, signal }),
      enabled: online,
      retry: false,
      staleTime: 60_000,
    })),
  });
  const stamp = reads.map((r) => r.dataUpdatedAt).join(',');
  const kinds = useMemo(
    () =>
      new Map(
        reads.flatMap((r) => (r.data?.items ?? []).map((i) => [i.personId, i.kinds] as const)),
      ),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- reads is a fresh array each render
    [stamp],
  );
  return {
    kinds,
    unread: reads.some((r) =>
      careFlagsUnread({ data: r.data, error: r.error as ApiError | null }, online),
    ),
    retry: () => {
      for (const r of reads) if (!r.data) void r.refetch();
    },
  };
}

/** "Care notes" on a participant's row: the text is read when it is opened. */
export function CareNotesButton({
  activity,
  personId,
  name,
}: {
  activity: ActivityRef;
  personId: string;
  name: string;
}) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button
        variant="secondary"
        aria-expanded={open}
        aria-label={`Care notes: ${name}`}
        onClick={() => setOpen((v) => !v)}
      >
        Care notes
      </Button>
      {open ? <CareNotesDetail activity={activity} personId={personId} name={name} /> : null}
    </>
  );
}

/** One participant's notes, read when this is opened (audited), never before. */
export function CareNotesDetail({
  activity,
  personId,
  name,
}: {
  activity: ActivityRef;
  personId: string;
  name: string;
}) {
  const { online } = useApp();
  const notes = useApiQuery({
    path: '/attendance/care-notes',
    request: {
      query: {
        ...attendanceQuery(activity),
        personId,
      },
    },
    staleTime: 0,
  });
  if (notes.error) {
    return (
      <div className="activity-care-detail">
        <p>
          {presentationForError(notes.error) === 'unavailable'
            ? 'Care notes are not shown to your role.'
            : 'The care note could not load. Try again, or ask the front desk.'}
        </p>
        <ErrorReference error={notes.error} />
      </div>
    );
  }
  if (!notes.data && !online) {
    // The read waits for a connection: say so instead of loading without an end.
    return (
      <div className="activity-care-detail" role="alert">
        <p>The care note needs a connection. Ask the front desk what it says.</p>
      </div>
    );
  }
  if (!notes.data) {
    return (
      <div className="activity-care-detail">
        <Skeleton height={48} />
      </div>
    );
  }
  return (
    <div className="activity-care-detail">
      <ul className="activity-care" aria-label={`Care notes for ${name}`}>
        {notes.data.notes.map((n) => (
          <li key={n.id} data-kind={n.kind}>
            <b>{n.kind === 'allergy' ? '✕ Allergy' : 'ℹ Care'}</b>
            <span>
              {n.body}
              {n.flagAtCheckIn === false ? ' (not flagged for check-in)' : ''}
            </span>
          </li>
        ))}
      </ul>
      <p className="caption">
        <Icon name="lock" size={14} /> Protected: this view is recorded in the audit log.
      </p>
    </div>
  );
}
