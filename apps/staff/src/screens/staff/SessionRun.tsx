/**
 * SCR-S-33 assigning one person to every upcoming session of an offering (SPK-STAFF-002,
 * SPK-STAFF-003, SPK-CAT-002), and what the form says about a coach's background check before
 * anything is sent (SPK-STAFF-001, SPK-YOUTH-002).
 *
 * Each session is its own assignment (`POST /v1/assignments`), with its own idempotency key, so a
 * date the person cannot take is refused alone and named with the reason; the others stay. Sending
 * again covers only the sessions that were not assigned (§4.9).
 */
import type { ApiError, Schema } from '@sportspark/api-client';
import { useRef, useState } from 'react';
import type { CommandRequest } from '../../api/useApiCommand';
import { useIntentSend } from '../../api/useIntentSend';
import { useApiQuery } from '../../api/useApiQuery';
import { formatRange } from '../../features/operations/format';
import { useNow } from '../../providers/AppProviders';
import { ErrorReference } from '../../ui/ErrorReference';
import { StatusBadge } from '../../ui/StatusBadge';

type OfferingSession = Schema<'OfferingSession'>;
type SafeguardingStatus = Schema<'SafeguardingStatus'>;

/** Short words for a coach's background check; nothing is said when it is in order. */
export const SAFEGUARDING_WORDS: Record<SafeguardingStatus, string | null> = {
  held: null,
  missing: 'No background check on file',
  unverified: 'Background check not verified yet',
  expired: 'Background check expired by then',
};

/** The offering's scheduled sessions that have not started, soonest first. */
export function useUpcomingSessions(offeringId: string | null) {
  const now = useNow(60_000);
  const sessions = useApiQuery({
    path: '/offerings/{id}/sessions',
    request: { path: { id: offeringId ?? '' } },
    enabled: offeringId !== null,
  });
  const items = sessions.data
    ?.filter((s) => s.status === 'scheduled' && new Date(s.scheduledStart) > now)
    .sort((a, b) => a.scheduledStart.localeCompare(b.scheduledStart));
  return { items, error: sessions.error };
}

/**
 * The background check of the chosen person for a children's session, whatever they will do there,
 * read before the proposal is sent. Silent for other work and when the check is in order.
 */
export function SafeguardingNote({
  personId,
  kind,
  targetType,
  targetId,
  offeringId,
}: {
  personId: string;
  kind: Schema<'Assignment'>['kind'];
  targetType: Schema<'Assignment'>['targetType'];
  targetId: string;
  offeringId: string | null;
}) {
  const check = useApiQuery({
    path: '/assignment-safeguarding',
    request: {
      query: {
        personId,
        kind,
        targetType,
        targetId,
        ...(offeringId ? { offeringId } : {}),
      },
    },
    // A league game asks nobody for the check.
    enabled:
      personId !== '' &&
      targetId !== '' &&
      targetType !== 'fixture' &&
      (targetType !== 'session' || !!offeringId),
  });
  const status = check.data?.status;
  const words = status ? SAFEGUARDING_WORDS[status] : null;
  if (!check.data || !words) return null;
  return (
    <div className="ops-section" role="status" aria-label="Background check">
      <StatusBadge tone="warning" label={words} />
      <p className="caption">
        {check.data.message}{' '}
        {check.data.enforcement === 'block'
          ? 'Your organization does not allow anyone to work with children without this check, so this will be refused.'
          : 'This session is for children. Record and verify the check under Availability and qualifications.'}
      </p>
    </div>
  );
}

interface Refusal {
  session: OfferingSession;
  error: ApiError;
}

interface Run {
  assigned: number;
  /** Sessions this person already held an assignment for: nothing was left to do. */
  already: number;
  refused: Refusal[];
  /** Sessions not tried because the connection was lost. */
  untried: number;
  warnings: string[];
}

/** Sends one proposal for each session, one after the other. */
export function useSessionRun() {
  const { send, refresh } = useIntentSend([['api', '/assignments']]);
  const done = useRef(new Set<string>());
  const [progress, setProgress] = useState<{ at: number; of: number } | null>(null);
  const [run, setRun] = useState<Run | null>(null);

  const start = async (
    sessions: readonly OfferingSession[],
    body: Omit<
      NonNullable<CommandRequest<'post', '/assignments'>['body']>,
      'targetType' | 'targetId'
    >,
  ) => {
    // One person's run in one role: another person or role starts over.
    const keyOf = (s: OfferingSession) => `${body.personId}:${body.role}:${s.id}`;
    const left = sessions.filter((s) => !done.current.has(keyOf(s)));
    const result: Run = { assigned: 0, already: 0, refused: [], untried: 0, warnings: [] };
    setRun(null);
    for (const [i, session] of left.entries()) {
      setProgress({ at: i + 1, of: left.length });
      try {
        const outcome = await send(
          keyOf(session),
          'post',
          '/assignments',
          { body: { ...body, targetType: 'session', targetId: session.id } },
          { refresh: false },
        );
        done.current.add(keyOf(session));
        result.assigned += 1;
        for (const warning of outcome.warnings ?? []) {
          if (!result.warnings.includes(warning.message)) result.warnings.push(warning.message);
        }
      } catch (cause) {
        const error = cause as ApiError;
        if (conflictsOf(error).some((c) => c.code === 'already_assigned_to_slot')) {
          done.current.add(keyOf(session));
          result.already += 1;
          continue;
        }
        result.refused.push({ session, error });
        if (error.isOffline) {
          result.untried = left.length - i - 1;
          break;
        }
      }
    }
    setProgress(null);
    setRun(result);
    void refresh();
  };
  return { start, progress, run };
}

/** `details.conflicts[]` of a refusal: what stood in the way. */
function conflictsOf(error: ApiError): { code?: unknown; message?: unknown }[] {
  const conflicts = (error.details as { conflicts?: unknown } | null | undefined)?.conflicts;
  return Array.isArray(conflicts) ? (conflicts as { code?: unknown; message?: unknown }[]) : [];
}

/** The message of each conflict, else the refusal's own. */
function reasonOf(error: ApiError): string {
  const messages = conflictsOf(error).flatMap((c) =>
    typeof c.message === 'string' ? [c.message] : [],
  );
  return messages.length > 0 ? [...new Set(messages)].join(' ') : error.message;
}

export function SessionRunResult({ run, timezone }: { run: Run; timezone: string | null }) {
  return (
    <div role="status" aria-label="What was assigned" className="ops-section">
      <p>
        <strong>
          {run.assigned === 1 ? '1 session assigned.' : `${run.assigned} sessions assigned.`}
        </strong>
        {run.already > 0
          ? ` ${run.already === 1 ? '1 already had' : `${run.already} already had`} this person.`
          : ''}
        {run.refused.length > 0
          ? ` ${run.refused.length === 1 ? '1 was' : `${run.refused.length} were`} not:`
          : ''}
      </p>
      {run.refused.length > 0 ? (
        <ul aria-label="Sessions that were not assigned">
          {run.refused.map(({ session, error }) => (
            <li key={session.id}>
              {session.title ?? `Session ${session.sequence}`},{' '}
              {formatRange(session.scheduledStart, session.scheduledEnd, timezone)}:{' '}
              {reasonOf(error)} <ErrorReference error={error} />
            </li>
          ))}
        </ul>
      ) : null}
      {run.untried > 0 ? (
        <p>
          The connection was lost before {run.untried === 1 ? 'the last session' : 'the rest'}. Send
          it again when you are back online: sessions already assigned are left as they are.
        </p>
      ) : null}
      {run.warnings.map((message) => (
        <p key={message}>
          <StatusBadge tone="warning" label={message} />
        </p>
      ))}
    </div>
  );
}
