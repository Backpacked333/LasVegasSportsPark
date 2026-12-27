/**
 * Makeup sessions for staff (SPK-YOUTH-004, SPK-AT-020; SCR-S-14, SCR-S-27).
 *
 * - `MakeupsPanel` on a registration: the child's makeups with their state, "Give a makeup" for a
 *   session they missed or the facility canceled, and "Take back" for one that was not used.
 * - `MakeupForEveryone` on a canceled session: one makeup for each registered child who would have
 *   attended it, each sent with its own idempotency key (§4.9), with what happened to each.
 *
 * A makeup can be used in any activity of the same program, or in one other activity staff choose,
 * until the end of the last day at the facility. The API refuses a second makeup for the same
 * child and missed session and tells the family of each one; nothing here involves money.
 */
import type { ApiError, Schema } from '@sportspark/api-client';
import { useState } from 'react';
import { usePermissions } from '../../api/permissions';
import { useApiCommand } from '../../api/useApiCommand';
import { asApiError, useIntentSend } from '../../api/useIntentSend';
import { useApiQuery } from '../../api/useApiQuery';
import { useApi, useNow } from '../../providers/AppProviders';
import { Button } from '../../ui/Button';
import { QueryBoundary } from '../../ui/QueryBoundary';
import { StatusBadge } from '../../ui/StatusBadge';
import { addDaysToLocalDate, localDateOf } from '../schedule-facilities/time';
import { CommandError, fieldErrorsOf } from './CommandError';
import { SelectField, TextArea, TextField } from './fields';
import { formatDate, formatInstant, localDayToInstant } from './format';
import { MAKEUP_STATUS } from './labels';
import { OfferingName, PersonName } from './names';
import { OfferingPicker } from './OfferingPicker';
import { OfflineCaption, useOnline } from './offline';

type Enrollment = Schema<'Enrollment'>;
type Makeup = Schema<'MakeupEntitlement'>;
type Offering = Schema<'Offering'>;
type OfferingSession = Schema<'OfferingSession'>;

const MAKEUPS_KEY = ['api', '/makeup-entitlements'] as const;
const GIVE = 'enrollment.issue_makeup';

/** How long a makeup lasts after the missed session, unless staff choose another day. */
const USUAL_DAYS = 60;

const SAME_PROGRAM = 'program';
const ANOTHER = 'another';

/** Which activities and until when: the same questions for one child and for a whole session. */
function useMakeupTerms(
  offering: Pick<Offering, 'id' | 'programId'>,
  zone: string,
  /** The missed session, once it is known. */
  session: Pick<OfferingSession, 'scheduledStart' | 'cancelReason'> | null = null,
) {
  const now = useNow(60_000);
  const [where, setWhere] = useState(SAME_PROGRAM);
  const [other, setOther] = useState('');
  const [chosenDay, setDay] = useState<string | null>(null);
  // A session canceled weeks ahead counts from its own date, so the makeup outlasts it.
  const missedOn = session ? new Date(session.scheduledStart) : now;
  const from = missedOn > now ? missedOn : now;
  const day = chosenDay ?? addDaysToLocalDate(localDateOf(from, zone), USUAL_DAYS);
  // The reason given when the session was canceled is the usual reason for the makeup.
  const [reason, setReason] = useState(session?.cancelReason ?? '');
  const [missing, setMissing] = useState<Record<string, string>>({});

  /** The part of the request the terms decide, or null after saying what is missing. */
  const read = () => {
    const next: Record<string, string> = {};
    const expiresAt = localDayToInstant(day, zone, true);
    if (!expiresAt) next.day = 'Choose the last day it can be used.';
    else if (new Date(expiresAt) <= now) next.day = 'Choose a day that has not passed.';
    if (where === ANOTHER && !other) next.other = 'Choose the activity.';
    if (!reason.trim()) next.reason = 'Say why. Families do not see this.';
    setMissing(next);
    if (Object.keys(next).length > 0 || !expiresAt) return null;
    return {
      eligibleOfferingIds: where === ANOTHER ? [other] : [offering.id],
      eligibleProgramIds: where === ANOTHER ? [] : [offering.programId],
      expiresAt,
      redemptionLimit: 1,
      reason: reason.trim(),
    };
  };

  const fields = (errors: Record<string, string>) => (
    <>
      <SelectField
        label="Where it can be used"
        value={where}
        onChange={setWhere}
        options={[
          { value: SAME_PROGRAM, label: 'Any activity of the same program' },
          { value: ANOTHER, label: 'One other activity' },
        ]}
      />
      {where === ANOTHER ? (
        <>
          <OfferingPicker label="Activity" value={other} onChange={setOther} />
          {missing.other ? (
            <p role="alert" className="caption">
              {missing.other}
            </p>
          ) : null}
        </>
      ) : null}
      <TextField
        label="Last day it can be used"
        type="date"
        value={day}
        onChange={setDay}
        error={missing.day ?? errors.expiresAt}
      />
      <TextArea
        label="Reason"
        value={reason}
        onChange={setReason}
        hint="Kept with the record. Families do not see it."
        error={missing.reason ?? errors.reason}
      />
    </>
  );
  return { read, fields };
}

function TakeBack({ makeup, onClose }: { makeup: Makeup; onClose: () => void }) {
  const online = useOnline();
  const [reason, setReason] = useState('');
  const [missing, setMissing] = useState<string | undefined>();
  const revoke = useApiCommand('post', '/makeup-entitlements/{id}/revoke', {
    invalidate: [MAKEUPS_KEY],
  });
  return (
    <form
      noValidate
      aria-label="Take back this makeup"
      onSubmit={(event) => {
        event.preventDefault();
        if (!reason.trim()) {
          setMissing('Say why it is taken back.');
          return;
        }
        setMissing(undefined);
        revoke
          .submit({
            path: { id: makeup.id },
            body: { reason: reason.trim(), expectedRevision: makeup.revision },
          })
          .then(onClose)
          .catch(() => undefined);
      }}
    >
      <TextArea
        label="Reason"
        value={reason}
        onChange={setReason}
        hint="No message is sent. Tell the family yourself: they know about this makeup."
        error={missing}
      />
      <div className="rf-actions">
        <Button type="submit" busy={revoke.isProcessing} disabled={!online}>
          Take it back
        </Button>
        <Button variant="secondary" onClick={onClose}>
          Keep it
        </Button>
      </div>
      <CommandError
        error={revoke.error}
        onRetry={() => void revoke.resend().catch(() => undefined)}
        onReload={() => {
          revoke.reset();
          void revoke.reread().catch(() => undefined);
        }}
      />
    </form>
  );
}

/** Staff choose a last day, which ends at the facility's midnight: read back as that day. */
function endOfUse(iso: string, zone: string): string {
  const end = Date.parse(iso);
  const day = localDateOf(end - 1, zone);
  return day !== localDateOf(end + 1, zone)
    ? `the end of ${formatDate(day)}`
    : formatInstant(iso, zone);
}

function MakeupRow({ makeup, zone, canGive }: { makeup: Makeup; zone: string; canGive: boolean }) {
  const [taking, setTaking] = useState(false);
  return (
    <li>
      <StatusBadge {...MAKEUP_STATUS[makeup.status]} />
      <span>
        {' '}
        Can be used until {endOfUse(makeup.expiresAt, zone)}
        {makeup.eligibleProgramIds.length > 0 ? ' in any activity of the same program' : ''}
        {makeup.eligibleProgramIds.length === 0 && makeup.eligibleOfferingIds.length > 0 ? (
          <>
            {' '}
            in <OfferingName id={makeup.eligibleOfferingIds[0] ?? null} />
          </>
        ) : null}
        .{makeup.reason ? ` Reason: ${makeup.reason}` : ''}
      </span>
      {canGive && makeup.status === 'active' ? (
        taking ? (
          <TakeBack makeup={makeup} onClose={() => setTaking(false)} />
        ) : (
          <Button variant="secondary" onClick={() => setTaking(true)}>
            Take back
          </Button>
        )
      ) : null}
    </li>
  );
}

const NO_SESSION = 'none';

function GiveMakeup({
  enrollment,
  offering,
  zone,
  onGiven,
}: {
  enrollment: Enrollment;
  offering: Offering;
  zone: string;
  onGiven: () => void;
}) {
  const online = useOnline();
  const now = useNow(60_000);
  const [missed, setMissed] = useState('');
  const [missing, setMissing] = useState<string | undefined>();
  const sessions = useApiQuery({
    path: '/offerings/{id}/sessions',
    request: { path: { id: offering.id } },
  });
  const give = useApiCommand('post', '/makeup-entitlements', { invalidate: [MAKEUPS_KEY] });
  // What can have been missed: a canceled session, or one that has started.
  const past = (sessions.data ?? []).filter(
    (s) =>
      (s.status === 'canceled' || new Date(s.scheduledStart) <= now) &&
      (!enrollment.selectedSessionIds || enrollment.selectedSessionIds.includes(s.id)),
  );
  const chosen = past.find((s) => s.id === missed) ?? null;
  const terms = useMakeupTerms(offering, zone, chosen);
  return (
    <form
      noValidate
      className="rf-panel"
      aria-label="Give a makeup"
      onSubmit={(event) => {
        event.preventDefault();
        setMissing(missed ? undefined : 'Choose the session, or say that there is none.');
        const body = terms.read();
        if (!body || !missed) return;
        give
          .submit({
            body: {
              ...body,
              participantPersonId: enrollment.participantPersonId,
              originatingEnrollmentId: enrollment.id,
              ...(chosen
                ? {
                    originKind: chosen.status === 'canceled' ? 'session_canceled' : 'absence',
                    originatingSessionId: chosen.id,
                  }
                : { originKind: 'manual' }),
            },
          })
          .then(onGiven)
          .catch(() => undefined);
      }}
    >
      <SelectField
        label="Session it makes up for"
        value={missed}
        onChange={setMissed}
        placeholder="Choose a session"
        error={missing}
        options={[
          ...past.map((s) => ({
            value: s.id,
            label: `${s.title ?? `Session ${s.sequence}`}, ${formatInstant(s.scheduledStart, zone)}${s.status === 'canceled' ? ' (canceled)' : ''}`,
          })),
          { value: NO_SESSION, label: 'No particular session' },
        ]}
      />
      {/* Without the list only "No particular session" is left to choose, so say what failed. */}
      <CommandError error={sessions.error} onRetry={() => void sessions.refetch()} />
      {terms.fields(fieldErrorsOf(give.error))}
      <div className="rf-actions">
        <Button type="submit" busy={give.isProcessing} disabled={!online}>
          Give the makeup
        </Button>
      </div>
      <OfflineCaption action="giving a makeup" />
      <CommandError error={give.error} onRetry={() => void give.resend().catch(() => undefined)} />
    </form>
  );
}

/** SCR-S-27: the makeups of the registered child, and giving one. */
export function MakeupsPanel({ enrollment, zone }: { enrollment: Enrollment; zone: string }) {
  const { isPermitted } = usePermissions();
  const [giving, setGiving] = useState(false);
  const makeups = useApiQuery({
    path: '/makeup-entitlements',
    request: { query: { participantPersonId: enrollment.participantPersonId } },
  });
  const canGive = isPermitted(GIVE) === true;
  const offering = useApiQuery({
    path: '/offerings/{id}',
    request: { path: { id: enrollment.offeringId } },
    enabled: canGive && giving,
  });
  return (
    <section className="rf-panel" aria-labelledby="makeups-title">
      <h3 id="makeups-title">Makeups</h3>
      <QueryBoundary
        query={makeups}
        label="makeups"
        isEmpty={(items) => items.length === 0}
        empty={{
          title: 'No makeups',
          description: 'A makeup lets the family choose another session for one that was missed.',
        }}
      >
        {(items) => (
          <ul aria-label="Makeups">
            {items.map((m) => (
              <MakeupRow key={m.id} makeup={m} zone={zone} canGive={canGive} />
            ))}
          </ul>
        )}
      </QueryBoundary>
      {canGive ? (
        <div className="rf-actions">
          <Button variant="secondary" onClick={() => setGiving(!giving)} aria-expanded={giving}>
            {giving ? 'Close' : 'Give a makeup'}
          </Button>
        </div>
      ) : null}
      {giving ? (
        <QueryBoundary
          query={offering}
          label="this activity"
          empty={{ title: 'No activity', description: 'The activity is not available.' }}
          hideAge
        >
          {(activity) => (
            <GiveMakeup
              enrollment={enrollment}
              offering={activity}
              zone={zone}
              onGiven={() => setGiving(false)}
            />
          )}
        </QueryBoundary>
      ) : null}
    </section>
  );
}

const PAGE = 100;

interface Given {
  given: number;
  had: number;
  refused: { enrollment: Enrollment; error: ApiError }[];
}

/** SCR-S-14: a makeup for each registered child who would have attended a canceled session. */
export function MakeupForEveryone({
  session,
  offering,
  zone,
}: {
  session: OfferingSession;
  offering: Offering;
  zone: string;
}) {
  const api = useApi();
  const online = useOnline();
  const { isPermitted } = usePermissions();
  const { send, refresh } = useIntentSend([MAKEUPS_KEY]);
  const terms = useMakeupTerms(offering, zone, session);
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<ApiError | null>(null);
  const [result, setResult] = useState<Given | null>(null);
  if (isPermitted(GIVE) !== true) return null;

  const run = async () => {
    const body = terms.read();
    if (!body) return;
    setBusy(true);
    setError(null);
    setResult(null);
    const outcome: Given = { given: 0, had: 0, refused: [] };
    try {
      const attending: Enrollment[] = [];
      let cursor: string | undefined;
      do {
        const page = await api.get('/enrollments', {
          query: { offeringId: offering.id, status: 'confirmed', limit: PAGE, cursor },
        });
        attending.push(
          ...page.items.filter(
            (e) => !e.selectedSessionIds || e.selectedSessionIds.includes(session.id),
          ),
        );
        cursor = page.nextCursor ?? undefined;
      } while (cursor);
      for (const enrollment of attending) {
        try {
          await send(
            enrollment.id,
            'post',
            '/makeup-entitlements',
            {
              body: {
                ...body,
                participantPersonId: enrollment.participantPersonId,
                originKind: 'session_canceled',
                originatingEnrollmentId: enrollment.id,
                originatingSessionId: session.id,
              },
            },
            { refresh: false },
          );
          outcome.given += 1;
        } catch (cause) {
          const refusal = asApiError(cause);
          if (refusal.code === 'DUPLICATE_ENTITLEMENT') outcome.had += 1;
          else outcome.refused.push({ enrollment, error: refusal });
          if (refusal.isOffline) break;
        }
      }
      setResult(outcome);
    } catch (cause) {
      setError(asApiError(cause));
    } finally {
      setBusy(false);
      void refresh();
    }
  };

  if (!open) {
    return (
      <Button variant="secondary" onClick={() => setOpen(true)}>
        Give everyone a makeup
      </Button>
    );
  }
  return (
    <form
      noValidate
      className="rf-panel"
      aria-label={`A makeup for everyone registered for ${session.title ?? `session ${session.sequence}`}`}
      onSubmit={(event) => {
        event.preventDefault();
        void run();
      }}
    >
      <p>
        Every registered child who would have attended on{' '}
        {formatDate(localDateOf(session.scheduledStart, zone))} gets one makeup, and their family is
        told. A child who already has one for this session keeps it.
      </p>
      {terms.fields({})}
      <div className="rf-actions">
        <Button type="submit" busy={busy} disabled={!online}>
          Give the makeups
        </Button>
        <Button variant="secondary" onClick={() => setOpen(false)} disabled={busy}>
          Close
        </Button>
      </div>
      <OfflineCaption action="giving makeups" />
      <CommandError error={error} onRetry={() => void run()} />
      {result ? (
        <div role="status">
          <p>
            {result.given === 1 ? '1 makeup given.' : `${result.given} makeups given.`}
            {result.had > 0
              ? ` ${result.had === 1 ? '1 child' : `${result.had} children`} already had one.`
              : ''}
            {result.given + result.had + result.refused.length === 0
              ? ' Nobody is registered for this session.'
              : ''}
          </p>
          {result.refused.length > 0 ? (
            <ul aria-label="Children without a makeup">
              {result.refused.map(({ enrollment, error: refusal }) => (
                <li key={enrollment.id}>
                  <PersonName id={enrollment.participantPersonId} fallback="A child" />:{' '}
                  {refusal.message}
                </li>
              ))}
            </ul>
          ) : null}
        </div>
      ) : null}
    </form>
  );
}
