/**
 * The arrival desk's right column (staff S 2a, S 3d):
 *
 * - "Sessions now": the sessions running now or starting within the hour, with their observed
 *   fill (present of expected; `useSessionFill`, the attendance screen's reads), then "Later
 *   today" with the rest still to come, each time with AM or PM (tour issue 2-4: at 1:09 AM a
 *   9:00 AM class is not "now"). Observed attendance, never verified occupancy.
 * - "Still expected by 9:00": people expected in the sessions starting within the hour who are not
 *   recorded present yet, by name as the viewer's role may read it (`GET /v1/person-names`). Each
 *   row's menu: "Call parent" opens the family's household record; "Mark not coming" notes what
 *   the family told the desk (`POST /v1/expected-absences` with a reason code and who told staff;
 *   **Proposed**, PA-19, SPK-ENTRY-009, behind the `expected_absence` switch): the row leaves the
 *   list, the coach's tile reads "Not coming", and the note can be taken back ("Coming after
 *   all", a new row). It is never an attendance mark. With the switch off the item is shown as
 *   proposed and disabled.
 * - "Waiting to sync": the desk's check-ins queued on this device while offline, in the order they
 *   will be sent, and any the API kept for review after sending, in red with the way to fix it.
 */
import type { Schema } from '@sportspark/api-client';
import { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router';
import { usePermissions } from '../../../api/permissions';
import { asApiError, useIntentSend } from '../../../api/useIntentSend';
import { nameOf, usePersonNames } from '../../../features/operations/context';
import {
  useCheckinsForReview,
  useQueuedCheckins,
} from '../../../features/operations/offline/deskCheckins';
import {
  sessionTitle,
  useTodaySessions,
  type FacilitySession,
} from '../../../features/operations/sessions';
import { useApp, useNow } from '../../../providers/AppProviders';
import { Button } from '../../../ui/Button';
import { Dialog } from '../../../ui/Dialog';
import { SelectField } from '../../../ui/FormFields';
import { Icon } from '../../../ui/Icon';
import { useToast } from '../../../ui/Toast';
import { sessionPlace, useSessionFill } from '../SessionsNow';
import { DeskAvatar } from './DeskAvatar';
import { deskClock, deskClockWithPeriod, nowAndLater, rememberedName } from './deskModel';

type NotComing = Schema<'NotComing'>;
type ReasonCode = Schema<'ExpectedAbsenceReason'>;
type ToldBy = Schema<'ExpectedAbsenceToldBy'>;

/** What a probe reports for one session: who is still waiting and who is noted not coming. */
interface SessionWaiting {
  waiting: string[];
  away: NotComing[];
}

const ATTENDANCE_INVALIDATE = [
  ['api', '/attendance'],
  ['api', '/expected-absences'],
];
const REASONS: ReadonlyArray<{ value: ReasonCode; label: string }> = [
  { value: 'illness', label: 'Unwell' },
  { value: 'family', label: 'Family reason' },
  { value: 'travel', label: 'Away or travelling' },
  { value: 'transport', label: 'No ride' },
  { value: 'other', label: 'Something else' },
];
const TOLD_BY: ReadonlyArray<{ value: ToldBy; label: string }> = [
  { value: 'guardian', label: 'A parent or guardian' },
  { value: 'participant', label: 'The participant' },
  { value: 'coach', label: 'The coach' },
  { value: 'other', label: 'Someone else' },
];

const SHOWN_SESSIONS = 4;
const SHOWN_EXPECTED = 3;

export function DeskSessionsNow({
  facilityId,
  timezone,
  window,
}: {
  facilityId: string;
  timezone: string | null;
  window: { start: string; end: string } | null;
}) {
  const now = useNow(60_000);
  const sessions = useTodaySessions({ facilityId, window });
  const { now: soon, later } = nowAndLater(sessions.data ?? [], now);
  const remaining = [...soon, ...later];
  return (
    <>
      <section className="desk-card desk-side-card" aria-labelledby="desk-sessions-title">
        <h2 id="desk-sessions-title">Sessions now</h2>
        {sessions.data === undefined ? (
          sessions.error ? (
            <p className="caption">
              Today&rsquo;s sessions could not load. Code {sessions.error.code}.
            </p>
          ) : (
            <ul className="desk-sessions" aria-busy="true" aria-label="Loading sessions">
              {[0, 1, 2].map((i) => (
                <li key={i} className="desk-skeleton-row" />
              ))}
            </ul>
          )
        ) : remaining.length === 0 ? (
          <p className="caption">No more sessions at this facility today.</p>
        ) : (
          <>
            {soon.length === 0 ? (
              <p className="caption">Nothing running now or starting in the next hour.</p>
            ) : (
              <ul className="desk-sessions" aria-label="Sessions now and in the next hour">
                {soon.slice(0, SHOWN_SESSIONS).map((s) => (
                  <SessionFill key={s.sessionId} session={s} timezone={timezone} />
                ))}
              </ul>
            )}
            {later.length > 0 ? (
              <>
                <h3 className="desk-later-title">Later today</h3>
                <ul className="desk-sessions" aria-label="Later today">
                  {later.slice(0, SHOWN_SESSIONS).map((s) => (
                    <SessionFill key={s.sessionId} session={s} timezone={timezone} later />
                  ))}
                </ul>
              </>
            ) : null}
          </>
        )}
      </section>
      {soon.length > 0 ? <StillExpected sessions={soon} timezone={timezone} /> : null}
    </>
  );
}

function SessionFill({
  session,
  timezone,
  later = false,
}: {
  session: FacilitySession;
  timezone: string | null;
  later?: boolean;
}) {
  const fill = useSessionFill(session);
  const place = sessionPlace(session);
  const zone = session.timezone ?? timezone;
  return (
    <li className="desk-session">
      <span className="desk-session-head">
        <b>{sessionTitle(session)}</b>
        <span className="desk-session-count">
          {fill.known ? (
            <>
              {fill.present}
              <span>/{fill.expected.size}</span>
              <span className="ops-sr"> present of expected</span>
            </>
          ) : fill.error ? (
            <span className="caption">Not available</span>
          ) : (
            <span className="caption">…</span>
          )}
        </span>
      </span>
      <span className="caption">
        {later
          ? deskClockWithPeriod(session.scheduledStart, zone)
          : deskClock(session.scheduledStart, zone)}
        {place ? ` · ${place}` : ''}
      </span>
      <span className="desk-fill" aria-hidden="true">
        <i style={{ width: `${fill.pct}%` }} />
      </span>
    </li>
  );
}

/** People expected in the next hour's sessions and not recorded present yet. */
function StillExpected({
  sessions,
  timezone,
}: {
  sessions: FacilitySession[];
  timezone: string | null;
}) {
  const first = sessions[0] as FacilitySession;
  return (
    <section className="desk-card desk-side-card" aria-labelledby="desk-expected-title">
      <h2 id="desk-expected-title">
        Still expected by {deskClock(first.scheduledStart, first.timezone ?? timezone)}
      </h2>
      <ExpectedList sessions={sessions} />
    </section>
  );
}

function ExpectedList({ sessions }: { sessions: FacilitySession[] }) {
  // Each session's fill is read by its own probe (a fixed set of hooks per component), which
  // reports who is still waiting and who is noted not coming; the list is put together here.
  const [waiting, setWaiting] = useState<Record<string, SessionWaiting | null>>({});
  const shown = sessions.slice(0, 6);
  const report = useCallback((sessionId: string, next: SessionWaiting | null) => {
    setWaiting((prev) => {
      const before = prev[sessionId];
      if (before !== undefined && JSON.stringify(before) === JSON.stringify(next)) return prev;
      return { ...prev, [sessionId]: next };
    });
  }, []);
  const { online } = useApp();
  const toast = useToast();
  const permissions = usePermissions();
  const { send } = useIntentSend(ATTENDANCE_INVALIDATE);
  // PA-19 (SPK-ENTRY-009): proposed, behind the organization's switch.
  const notesOn = permissions.isCapabilityEnabled('expected_absence') === true;
  const [marking, setMarking] = useState<{ personId: string; session: FacilitySession } | null>(
    null,
  );
  const [busy, setBusy] = useState<string | null>(null);

  const takeBack = async (note: NotComing, name: string, reason: string) => {
    setBusy(note.expectedAbsenceId);
    try {
      await send(`coming:${note.expectedAbsenceId}`, 'post', '/expected-absences/{id}/withdraw', {
        path: { id: note.expectedAbsenceId },
        body: { reason },
      });
      toast.show({ tone: 'success', message: `${name} is expected again.` });
    } catch (cause) {
      toast.show({ tone: 'error', message: `Not changed: ${asApiError(cause).message}` });
    } finally {
      setBusy(null);
    }
  };

  const rows = shown.flatMap((session) =>
    (waiting[session.sessionId]?.waiting ?? []).map((personId) => ({ personId, session })),
  );
  const away = shown.flatMap((session) =>
    (waiting[session.sessionId]?.away ?? []).map((note) => ({ note, session })),
  );
  const names = usePersonNames(rows.slice(0, SHOWN_EXPECTED).map((r) => r.personId));
  const loading = shown.some((s) => waiting[s.sessionId] === undefined);
  const awayName = (note: NotComing) =>
    note.displayName ??
    ([note.givenName, note.familyName].filter(Boolean).join(' ') || 'Participant');
  return (
    <>
      {shown.map((s) => (
        <FillProbe key={s.sessionId} session={s} report={report} />
      ))}
      {loading && rows.length === 0 ? (
        <ul className="desk-expected" aria-busy="true" aria-label="Loading expected people">
          {[0, 1, 2].map((i) => (
            <li key={i} className="desk-skeleton-row" />
          ))}
        </ul>
      ) : rows.length === 0 ? (
        <p className="caption">
          {away.length > 0
            ? 'Everyone else expected in the next hour is here.'
            : 'Everyone expected in the next hour is here.'}
        </p>
      ) : (
        <ul className="desk-expected" aria-label="Still expected">
          {rows.slice(0, SHOWN_EXPECTED).map((r) => (
            <ExpectedRow
              key={`${r.session.sessionId}|${r.personId}`}
              personId={r.personId}
              name={nameOf(names, r.personId)}
              session={r.session}
              canMark={
                notesOn &&
                permissions.isPermitted('entry.record_expected_absence', r.session.facilityId) !==
                  false
              }
              onMark={() => setMarking({ personId: r.personId, session: r.session })}
            />
          ))}
        </ul>
      )}
      {rows.length > SHOWN_EXPECTED ? (
        <Link className="desk-more" to="/arrival/attendance">
          + {rows.length - SHOWN_EXPECTED} more
        </Link>
      ) : null}
      {away.length > 0 ? (
        <ul className="desk-expected desk-away" aria-label="Not coming">
          {away.map(({ note, session }) => (
            <li key={note.expectedAbsenceId} className="desk-expected-row">
              <DeskAvatar personId={note.personId} name={awayName(note)} size={30} />
              <span className="desk-expected-text">
                <b>{awayName(note)}</b> · {session.offeringName}
              </span>
              <span className="desk-expected-state" data-away>
                ⊘ Not coming
              </span>
              {/* Taking a note back is a correction: never gated by the switch (capabilities.ts). */}
              {permissions.isPermitted('entry.record_expected_absence', session.facilityId) !==
              false ? (
                <button
                  type="button"
                  className="desk-link-button"
                  disabled={!online || busy === note.expectedAbsenceId}
                  onClick={() => void takeBack(note, awayName(note), 'Coming after all (desk)')}
                >
                  Coming after all
                </button>
              ) : null}
            </li>
          ))}
        </ul>
      ) : null}
      {marking ? (
        <NotComingDialog
          name={nameOf(names, marking.personId)}
          session={marking.session}
          personId={marking.personId}
          onClose={() => setMarking(null)}
          onMarked={(note, name) => {
            setMarking(null);
            toast.show({
              tone: 'success',
              message: `${name} marked not coming. The coach sees it.`,
              onUndo: () =>
                void takeBack(
                  { ...note, givenName: null, familyName: null, displayName: name },
                  name,
                  'Marked by mistake at the desk',
                ),
            });
          }}
        />
      ) : null}
    </>
  );
}

/** Reads one session's fill and reports who is waiting and who is not coming (null: unreadable). */
function FillProbe({
  session,
  report,
}: {
  session: FacilitySession;
  report: (sessionId: string, next: SessionWaiting | null) => void;
}) {
  const fill = useSessionFill(session);
  const key = fill.known
    ? JSON.stringify({ waiting: fill.waiting, away: fill.notComing })
    : fill.error
      ? '!'
      : null;
  useEffect(() => {
    if (key === null) return;
    report(session.sessionId, key === '!' ? null : (JSON.parse(key) as SessionWaiting));
  }, [key, report, session.sessionId]);
  return null;
}

function ExpectedRow({
  personId,
  name,
  session,
  canMark,
  onMark,
}: {
  personId: string;
  name: string;
  session: FacilitySession;
  /** The switch is on and the role may note it (PA-19). */
  canMark: boolean;
  onMark: () => void;
}) {
  const [open, setOpen] = useState(false);
  const menuId = `expected-menu-${personId}-${session.sessionId}`;
  return (
    <li className="desk-expected-row">
      <DeskAvatar personId={personId} name={name} size={30} />
      <span className="desk-expected-text">
        <b>{name}</b> · {session.offeringName}
      </span>
      <span className="desk-expected-state">Not here yet</span>
      <button
        type="button"
        className="desk-icon-button"
        aria-label={`More for ${name}`}
        aria-expanded={open}
        aria-controls={menuId}
        onClick={() => setOpen((v) => !v)}
      >
        <Icon name="more_horiz" />
      </button>
      {open ? (
        <ul className="desk-menu" id={menuId} aria-label={`Actions for ${name}`}>
          <li>
            {canMark ? (
              <button
                type="button"
                onClick={() => {
                  setOpen(false);
                  onMark();
                }}
              >
                Mark not coming
              </button>
            ) : (
              <button
                type="button"
                disabled
                aria-describedby={`${menuId}-proposed`}
                title="Staff can't record that someone isn't coming yet (proposed)."
              >
                Mark not coming{' '}
                <span className="desk-proposed" id={`${menuId}-proposed`}>
                  ◷ Proposed
                </span>
              </button>
            )}
          </li>
          <li>
            <Link to={`/people/${personId}/household`}>Call parent</Link>
          </li>
        </ul>
      ) : null}
    </li>
  );
}

/** "Mark not coming": a reason code and who told the desk; nothing else is written down. */
function NotComingDialog({
  personId,
  name,
  session,
  onClose,
  onMarked,
}: {
  personId: string;
  name: string;
  session: FacilitySession;
  onClose: () => void;
  onMarked: (
    note: Pick<NotComing, 'personId' | 'expectedAbsenceId' | 'recordedAt'>,
    name: string,
  ) => void;
}) {
  const { online } = useApp();
  const { send } = useIntentSend(ATTENDANCE_INVALIDATE);
  const [reasonCode, setReasonCode] = useState<string>('');
  const [toldBy, setToldBy] = useState<string>('guardian');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const save = async () => {
    setBusy(true);
    setError(null);
    try {
      const saved = await send(
        `not-coming:${session.sessionId}:${personId}`,
        'post',
        '/expected-absences',
        {
          body: {
            personId,
            activity: {
              type: 'session',
              offeringId: session.offeringId,
              sessionId: session.sessionId,
            },
            reasonCode: reasonCode as ReasonCode,
            toldBy: toldBy as ToldBy,
          },
        },
      );
      onMarked({ personId, expectedAbsenceId: saved.id, recordedAt: saved.recordedAt }, name);
    } catch (cause) {
      setError(asApiError(cause).message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dialog
      labelledBy="not-coming-title"
      onClose={onClose}
      locked={busy}
      width={440}
      header={<h3 id="not-coming-title">{name} is not coming</h3>}
      footer={
        <>
          <Button variant="secondary" onClick={onClose}>
            Cancel
          </Button>
          <Button busy={busy} disabled={!online || reasonCode === ''} onClick={() => void save()}>
            Mark not coming
          </Button>
        </>
      }
    >
      <p className="caption">
        {session.offeringName}. The coach sees “Not coming”; it is not an attendance mark, and{' '}
        {name} is checked in as usual if they turn up.
      </p>
      <SelectField
        label="Reason"
        required
        value={reasonCode}
        onChange={setReasonCode}
        options={REASONS}
        placeholder="Choose a reason"
      />
      <SelectField
        label="Who told the desk"
        required
        value={toldBy}
        onChange={setToldBy}
        options={TOLD_BY}
      />
      {error ? (
        <p className="desk-form-error" role="alert">
          Not marked: {error}
        </p>
      ) : null}
    </Dialog>
  );
}

/** The desk check-ins waiting on this device (S 3d), and any kept for review after sending. */
export function WaitingToSync({ timezone }: { timezone: string | null }) {
  const queued = useQueuedCheckins();
  const review = useCheckinsForReview();
  const ids = [...queued, ...review.map((r) => r.queued)].map((q) =>
    q.item.kind === 'attendance' ? q.item.personId : '',
  );
  const unknown = ids.filter((id) => id && rememberedName(id) === null);
  const names = usePersonNames(unknown, unknown.length > 0);
  const label = (personId: string) => rememberedName(personId) ?? nameOf(names, personId);
  if (queued.length === 0 && review.length === 0) return null;
  return (
    <section className="desk-card desk-side-card" aria-labelledby="desk-sync-title">
      <h2 id="desk-sync-title">Waiting to sync</h2>
      <ol
        className="desk-sync-list"
        aria-label="Check-ins waiting to sync, in the order they are sent"
      >
        {queued.map((q) =>
          q.item.kind === 'attendance' ? (
            <li key={q.item.clientObservationId} className="desk-sync-row">
              <DeskAvatar personId={q.item.personId} name={label(q.item.personId)} size={30} />
              <span className="desk-sync-text">
                <b>{label(q.item.personId)}</b> · check-in
              </span>
              <span className="desk-sync-time">
                <Icon name="schedule" size={14} />
                {deskClock(q.queuedAt, timezone, true)}
              </span>
            </li>
          ) : null,
        )}
        {review.map((r) =>
          r.queued.item.kind === 'attendance' ? (
            <li
              key={r.queued.item.clientObservationId}
              className="desk-sync-row"
              data-tone="danger"
            >
              <DeskAvatar
                personId={r.queued.item.personId}
                name={label(r.queued.item.personId)}
                size={30}
              />
              <span className="desk-sync-text">
                <b>{label(r.queued.item.personId)}</b> · ✕ not checked in
                <span className="caption">{r.reason ?? r.code ?? 'Refused by the service.'}</span>
              </span>
              <Link to="/arrival/offline" className="desk-sync-fix">
                Fix
              </Link>
            </li>
          ) : null,
        )}
      </ol>
      <p className="caption">
        Sent in this order when back online. If one is refused (for example a form expired
        meanwhile), it shows here in red with a fix.
      </p>
    </section>
  );
}
