/**
 * SCR-S-14 the sessions of an offering (SPK-CAT-002, SPK-SCHED-001, SPK-SCHED-008, SPK-AT-009):
 * add one session or a weekly run in one command, each holding a space so nothing else can be
 * booked over it; change a session's name, time or space; book the space of sessions that have
 * none; cancel one with a reason, and give everyone who would have come a makeup for it
 * (SPK-YOUTH-004).
 *
 * The dates are worked out here in the facility's time zone and shown before anything is sent, so
 * a holiday can be left out. The API books every space or none: a refusal names the dates and what
 * holds the space (`spaceConflicts`), and the form keeps what was entered.
 */
import { ApiError, type Schema } from '@sportspark/api-client';
import { useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { usePermissions } from '../../api/permissions';
import { useApiCommand } from '../../api/useApiCommand';
import { useApiQuery } from '../../api/useApiQuery';
import { CommandError, fieldErrorsOf } from '../../features/registration-finance/CommandError';
import {
  CheckboxField,
  CheckboxGroup,
  SelectField,
  TextArea,
  TextField,
} from '../../features/registration-finance/fields';
import { useFacilities } from '../../features/registration-finance/facilities';
import { formatInstant, instantToLocal } from '../../features/registration-finance/format';
import {
  EDITABLE_PUBLICATION_STATES,
  PUBLICATION_STATE,
  SESSION_STATUS,
} from '../../features/registration-finance/labels';
import { OfflineCaption, useOnline } from '../../features/registration-finance/offline';
import { MakeupForEveryone } from '../../features/registration-finance/Makeups';
import {
  MAX_SESSIONS_AT_ONCE,
  WEEKDAYS,
  planSessions,
} from '../../features/registration-finance/session-dates';
import {
  spaceConflicts,
  type SpaceConflict,
} from '../../features/schedule-facilities/error-details';
import { orderedInventory } from '../../features/schedule-facilities/inventory';
import { formatRange, weekdayOfLocalDate } from '../../features/schedule-facilities/time';
import { useNow } from '../../providers/AppProviders';
import { Button } from '../../ui/Button';
import { FamilyReasonField, type FamilyReason } from '../../ui/FamilyReasonField';
import { QueryBoundary } from '../../ui/QueryBoundary';
import { StateView } from '../../ui/StateView';
import { StatusBadge } from '../../ui/StatusBadge';
import { SessionCancelNotice } from './SessionCancelNotice';

type Offering = Schema<'Offering'>;
type OfferingSession = Schema<'OfferingSession'>;

const SESSIONS_KEY = ['api', '/offerings/{id}/sessions'] as const;
/** The publication check warns about sessions without a space, so it follows every change. */
const SESSION_KEYS = [SESSIONS_KEY, ['api', '/offerings/{id}/publication-check']] as const;

/** An explicit answer, so a session never goes without a space because nobody chose one. */
const NO_SPACE = 'none';

const titleOf = (session: OfferingSession) => session.title ?? `Session ${session.sequence}`;

/** The offering's facility spaces that can be booked, each whole space before its parts. */
function useSpaceOptions(facilityId: string) {
  const resources = useApiQuery({ path: '/resources', request: { query: { facilityId } } });
  const active = (resources.data ?? []).filter((r) => r.status === 'active');
  return {
    options: orderedInventory(active).map(({ resource, depth }) => ({
      value: resource.id,
      label: `${depth > 0 ? '– ' : ''}${resource.name}`,
    })),
    error: resources.error,
    loaded: resources.data !== undefined,
  };
}

/** What holds the space, one line for each refused time (SPK-UX-008: say what to do next). */
function SpaceConflicts({
  conflicts,
  zone,
  onLeaveOut,
}: {
  conflicts: SpaceConflict[];
  zone: string;
  /** Takes the refused dates out of the plan; offered when some dates would remain. */
  onLeaveOut?: () => void;
}) {
  if (conflicts.length === 0) return null;
  return (
    <section role="alert" className="rf-panel">
      <p>
        <strong>The space is taken.</strong> Nothing was booked or changed. Choose another time or
        space{onLeaveOut ? ', or leave these dates out' : ''}.
      </p>
      <ul aria-label="Times that are taken">
        {conflicts.map((conflict, i) => (
          <li key={`${conflict.start ?? 'one'}-${i}`}>
            {conflict.start ? `${formatInstant(conflict.start, zone)}: ` : ''}
            {conflict.holders.length > 0
              ? conflict.holders
                  .map((h) => `${h.title} (${formatRange(h.scheduledStart, h.scheduledEnd, zone)})`)
                  .join('; ')
              : conflict.messages.join(' ')}
          </li>
        ))}
      </ul>
      {onLeaveOut ? (
        <Button variant="secondary" onClick={onLeaveOut}>
          Leave these dates out
        </Button>
      ) : null}
    </section>
  );
}

/** A refused booking by name when the API says what holds the space, else the shared error view. */
function SessionCommandError({
  error,
  zone,
  onLeaveOut,
  onReload,
  onRetry,
}: {
  error: ApiError | null;
  zone: string;
  onLeaveOut?: () => void;
  onReload?: () => void;
  onRetry?: () => void;
}) {
  const conflicts = spaceConflicts(error);
  return conflicts.length > 0 ? (
    <SpaceConflicts conflicts={conflicts} zone={zone} onLeaveOut={onLeaveOut} />
  ) : (
    <CommandError error={error} onReload={onReload} onRetry={onRetry} />
  );
}

function CancelSession({ session, onClose }: { session: OfferingSession; onClose: () => void }) {
  const online = useOnline();
  const queryClient = useQueryClient();
  const [reason, setReason] = useState('');
  const [familyReason, setFamilyReason] = useState<FamilyReason | ''>('');
  const cancel = useApiCommand('post', '/sessions/{id}/cancel', { invalidate: SESSION_KEYS });
  const title = titleOf(session);
  return (
    <form
      noValidate
      aria-label={`Cancel ${title}`}
      onSubmit={(event) => {
        event.preventDefault();
        if (reason.trim() === '') return;
        cancel
          .submit({
            path: { id: session.id },
            body: {
              reason: reason.trim(),
              expectedRevision: session.revision,
              ...(familyReason ? { familyReason } : {}),
            },
          })
          .then(onClose)
          .catch(() => undefined);
      }}
    >
      <SessionCancelNotice session={session} />
      {session.schedulingEventId ? <p className="caption">Its space becomes free.</p> : null}
      <FamilyReasonField
        label="What families read about why (optional)"
        hint="Families read this choice, never the reason you write below."
        value={familyReason}
        onChange={setFamilyReason}
      />
      <TextArea
        label={`Reason for canceling ${title}`}
        required
        value={reason}
        onChange={setReason}
        error={fieldErrorsOf(cancel.error).reason}
      />
      <div className="rf-actions">
        <Button type="submit" busy={cancel.isProcessing} disabled={!online || reason.trim() === ''}>
          Cancel the session
        </Button>
        <Button variant="secondary" onClick={onClose}>
          Keep the session
        </Button>
      </div>
      <CommandError
        error={cancel.error}
        onRetry={() => {
          void cancel
            .resend()
            .then(onClose)
            .catch(() => undefined);
        }}
        onReload={() => {
          cancel.reset();
          void queryClient.invalidateQueries({ queryKey: SESSIONS_KEY });
        }}
      />
    </form>
  );
}

function ChangeSession({
  session,
  facilityId,
  zone,
  onClose,
}: {
  session: OfferingSession;
  facilityId: string;
  zone: string;
  onClose: () => void;
}) {
  const online = useOnline();
  const queryClient = useQueryClient();
  const spaces = useSpaceOptions(facilityId);
  const startLocal = instantToLocal(session.scheduledStart, zone);
  const endLocal = instantToLocal(session.scheduledEnd, zone);
  const [title, setTitle] = useState(session.title ?? '');
  const [date, setDate] = useState(startLocal.slice(0, 10));
  const [startTime, setStartTime] = useState(startLocal.slice(11));
  const [endTime, setEndTime] = useState(endLocal.slice(11));
  const [space, setSpace] = useState('');
  const [local, setLocal] = useState<Record<string, string>>({});
  const update = useApiCommand('patch', '/sessions/{id}', { invalidate: SESSION_KEYS });
  const name = titleOf(session);
  const server = fieldErrorsOf(update.error);
  const booked = session.schedulingEventId !== null;
  const submit = () => {
    const plan = planSessions({
      firstDate: date,
      startTime,
      endTime,
      timeZone: zone,
      weekly: null,
    });
    const [planned] = plan.sessions;
    const errors: Record<string, string> = { ...plan.errors };
    if (plan.skipped.length > 0) {
      errors.startTime =
        'The clocks change that night and this time does not exist. Choose another.';
    }
    const retimed =
      planned !== undefined &&
      (planned.scheduledStart !== session.scheduledStart ||
        planned.scheduledEnd !== session.scheduledEnd);
    const renamed = title.trim() !== (session.title ?? '');
    if (Object.keys(errors).length === 0 && !retimed && !renamed && !space) {
      errors.form = 'Nothing has changed yet.';
    }
    setLocal(errors);
    if (!planned || Object.keys(errors).length > 0) return;
    update
      .submit({
        path: { id: session.id },
        body: {
          expectedRevision: session.revision,
          ...(renamed ? { title: title.trim() || null } : {}),
          ...(retimed
            ? { scheduledStart: planned.scheduledStart, scheduledEnd: planned.scheduledEnd }
            : {}),
          ...(space ? { resourceIds: [space] } : {}),
        },
      })
      .then(onClose)
      .catch(() => undefined);
  };
  return (
    <form
      noValidate
      aria-label={`Change ${name}`}
      onSubmit={(event) => {
        event.preventDefault();
        submit();
      }}
    >
      <p className="caption">Times are facility time ({zone}). Families are told of a new time.</p>
      <div className="rf-grid">
        <TextField label="Session name" value={title} onChange={setTitle} error={server.title} />
        <TextField
          label="Date"
          type="date"
          required
          value={date}
          onChange={setDate}
          error={local.firstDate}
        />
        <TextField
          label="Starts"
          type="time"
          required
          value={startTime}
          onChange={setStartTime}
          error={local.startTime ?? server.scheduledStart}
        />
        <TextField
          label="Ends"
          type="time"
          required
          value={endTime}
          onChange={setEndTime}
          error={local.endTime ?? server.scheduledEnd}
        />
        <SelectField
          label="Space"
          value={space}
          onChange={setSpace}
          options={spaces.options}
          placeholder={booked ? 'Keep the space it has' : 'No space booked'}
          error={server.resourceIds}
        />
      </div>
      {local.form ? <p className="rf-error">{local.form}</p> : null}
      <div className="rf-actions">
        <Button type="submit" busy={update.isProcessing} disabled={!online}>
          Save the change
        </Button>
        <Button variant="secondary" onClick={onClose}>
          Close without saving
        </Button>
      </div>
      <OfflineCaption action="changing a session" />
      <SessionCommandError
        error={update.error}
        zone={zone}
        onRetry={() => {
          void update
            .resend()
            .then(onClose)
            .catch(() => undefined);
        }}
        onReload={() => {
          update.reset();
          void queryClient.invalidateQueries({ queryKey: SESSIONS_KEY });
        }}
      />
    </form>
  );
}

function SessionRow({
  session,
  offering,
  zone,
  now,
  manages,
}: {
  session: OfferingSession;
  offering: Offering;
  zone: string;
  now: Date;
  /** May change and cancel sessions here; without it the row only reads. */
  manages: boolean;
}) {
  const [open, setOpen] = useState<'change' | 'cancel' | null>(null);
  const title = titleOf(session);
  const scheduled = session.status === 'scheduled';
  const upcoming = scheduled && new Date(session.scheduledStart) > now;
  const close = () => setOpen(null);
  return (
    <li>
      <div className="row-text">
        <span className="row-title">{title}</span>
        <span className="caption">
          {formatInstant(session.scheduledStart, zone)} to{' '}
          {formatInstant(session.scheduledEnd, zone)}
        </span>
        {session.cancelReason ? (
          <span className="caption">Canceled: {session.cancelReason}</span>
        ) : null}
        <StatusBadge {...SESSION_STATUS[session.status]} />
        {scheduled ? (
          session.schedulingEventId ? (
            <StatusBadge tone="success" label="Space booked" />
          ) : (
            <StatusBadge tone="warning" label="No space booked" />
          )
        ) : null}
      </div>
      {open === 'change' ? (
        <ChangeSession
          session={session}
          facilityId={offering.facilityId}
          zone={zone}
          onClose={close}
        />
      ) : open === 'cancel' ? (
        <CancelSession session={session} onClose={close} />
      ) : scheduled && manages ? (
        <div className="rf-actions">
          {upcoming ? (
            <Button
              variant="secondary"
              aria-label={`Change ${title}`}
              onClick={() => setOpen('change')}
            >
              Change…
            </Button>
          ) : null}
          <Button
            variant="secondary"
            aria-label={`Cancel ${title}`}
            onClick={() => setOpen('cancel')}
          >
            Cancel…
          </Button>
        </div>
      ) : session.status === 'canceled' ? (
        <MakeupForEveryone session={session} offering={offering} zone={zone} />
      ) : null}
    </li>
  );
}

/** Books one space for every upcoming session that has none, one command for each session. */
function BookSpaces({
  sessions,
  facilityId,
  zone,
}: {
  sessions: OfferingSession[];
  facilityId: string;
  zone: string;
}) {
  const online = useOnline();
  const spaces = useSpaceOptions(facilityId);
  const update = useApiCommand('patch', '/sessions/{id}', { invalidate: SESSION_KEYS });
  const [space, setSpace] = useState('');
  const [busy, setBusy] = useState(false);
  const [outcome, setOutcome] = useState<{
    booked: number;
    refused: { session: OfferingSession; error: ApiError }[];
  } | null>(null);
  if (sessions.length === 0 && !outcome) return null;
  const run = async () => {
    setBusy(true);
    setOutcome(null);
    let booked = 0;
    const refused: { session: OfferingSession; error: ApiError }[] = [];
    for (const session of sessions) {
      try {
        await update.submit({
          path: { id: session.id },
          body: { expectedRevision: session.revision, resourceIds: [space] },
        });
        booked += 1;
      } catch (error) {
        if (!(error instanceof ApiError)) throw error;
        refused.push({ session, error });
        // Without a connection the rest would fail the same way.
        if (error.isOffline) break;
      }
    }
    setOutcome({ booked, refused });
    setBusy(false);
  };
  return (
    <section className="rf-panel" aria-labelledby="book-spaces-title">
      <h4 id="book-spaces-title">Sessions without a space</h4>
      {sessions.length > 0 ? (
        <>
          <p>
            {sessions.length === 1
              ? '1 upcoming session holds no space, so something else can be booked over it.'
              : `${sessions.length} upcoming sessions hold no space, so something else can be booked over them.`}
          </p>
          <SelectField
            label="Space for these sessions"
            value={space}
            onChange={setSpace}
            options={spaces.options}
            placeholder="Choose a space"
          />
          <div className="rf-actions">
            <Button
              busy={busy}
              disabled={!online || space === ''}
              onClick={() => {
                void run();
              }}
            >
              {sessions.length === 1
                ? 'Book the space'
                : `Book the space for all ${sessions.length}`}
            </Button>
          </div>
          <CommandError error={spaces.error} />
        </>
      ) : null}
      {outcome ? (
        <div role="status">
          <p>
            {outcome.booked === 1
              ? 'The space is booked for 1 session.'
              : `The space is booked for ${outcome.booked} sessions.`}
          </p>
          {outcome.refused.map(({ session, error }) => (
            <div key={session.id}>
              <p>
                Not booked: {titleOf(session)}, {formatInstant(session.scheduledStart, zone)}
              </p>
              <SessionCommandError error={error} zone={zone} />
            </div>
          ))}
        </div>
      ) : null}
    </section>
  );
}

function AddSessions({ offering, zone }: { offering: Offering; zone: string }) {
  const online = useOnline();
  const spaces = useSpaceOptions(offering.facilityId);
  const add = useApiCommand('post', '/offerings/{id}/sessions/batch', {
    invalidate: SESSION_KEYS,
  });
  const usual = offering.staff?.location?.resourceIds?.[0] ?? '';
  const [title, setTitle] = useState('');
  const [firstDate, setFirstDate] = useState('');
  const [startTime, setStartTime] = useState('');
  const [endTime, setEndTime] = useState('');
  const [repeat, setRepeat] = useState<'once' | 'weekly'>('once');
  const [weekdays, setWeekdays] = useState<string[] | null>(null);
  const [until, setUntil] = useState('');
  const [chosenSpace, setSpace] = useState<string | null>(null);
  const [leftOut, setLeftOut] = useState<string[]>([]);
  const [attempted, setAttempted] = useState(false);
  const [added, setAdded] = useState<number | null>(null);
  // The offering's usual space is offered first, once the inventory says it can be booked.
  const space = chosenSpace ?? (spaces.options.some((o) => o.value === usual) ? usual : '');
  // Until days are chosen, the weekly run repeats on the weekday of the first date.
  const days =
    weekdays ??
    (/^\d{4}-\d{2}-\d{2}$/.test(firstDate) ? [String(weekdayOfLocalDate(firstDate))] : []);
  const plan = planSessions({
    firstDate,
    startTime,
    endTime,
    timeZone: zone,
    weekly: repeat === 'weekly' ? { weekdays: days, until } : null,
  });
  const chosen = plan.sessions.filter((s) => !leftOut.includes(s.date));
  const tooMany = plan.sessions.length > MAX_SESSIONS_AT_ONCE;
  const errors = attempted ? plan.errors : {};
  const conflicts = spaceConflicts(add.error);
  const refusedStarts = new Set(
    conflicts.map((c) => (c.start ? new Date(c.start).getTime() : null)),
  );
  const remaining = chosen.filter((s) => !refusedStarts.has(new Date(s.scheduledStart).getTime()));
  const done = (created: readonly OfferingSession[]) => {
    setAdded(created.length);
    setAttempted(false);
    setTitle('');
    setFirstDate('');
    setUntil('');
    setWeekdays(null);
    setLeftOut([]);
  };
  const submit = () => {
    setAttempted(true);
    setAdded(null);
    if (chosen.length === 0 || tooMany || !space) return;
    add
      .submit({
        path: { id: offering.id },
        body: {
          sessions: chosen.map((s) => ({
            scheduledStart: s.scheduledStart,
            scheduledEnd: s.scheduledEnd,
            ...(title.trim() ? { title: title.trim() } : {}),
          })),
          ...(space === NO_SPACE ? {} : { resourceIds: [space] }),
        },
      })
      .then(done)
      .catch(() => undefined);
  };
  return (
    <form
      noValidate
      aria-label="Add sessions"
      onSubmit={(event) => {
        event.preventDefault();
        submit();
      }}
    >
      <h4>Add sessions</h4>
      <p className="caption">Dates and times are facility time ({zone}).</p>
      <div className="rf-grid">
        <TextField
          label={repeat === 'weekly' ? 'First date' : 'Date'}
          type="date"
          required
          value={firstDate}
          onChange={setFirstDate}
          error={errors.firstDate}
        />
        <TextField
          label="Starts"
          type="time"
          required
          value={startTime}
          onChange={setStartTime}
          error={errors.startTime}
        />
        <TextField
          label="Ends"
          type="time"
          required
          value={endTime}
          onChange={setEndTime}
          error={errors.endTime}
        />
        <SelectField
          label="Space"
          required
          hint="The space is held for every date, so nothing else can be booked over it."
          value={space}
          onChange={setSpace}
          options={[
            ...spaces.options,
            { value: NO_SPACE, label: 'No space: held somewhere else or decided later' },
          ]}
          placeholder="Choose a space"
          error={attempted && !space ? 'Choose a space, or say that it needs none.' : null}
        />
        <SelectField
          label="Repeats"
          value={repeat}
          onChange={(value) => setRepeat(value === 'weekly' ? 'weekly' : 'once')}
          options={[
            { value: 'once', label: 'One session' },
            { value: 'weekly', label: 'Every week' },
          ]}
        />
        {repeat === 'weekly' ? (
          <TextField
            label="Last date"
            type="date"
            required
            value={until}
            onChange={setUntil}
            error={errors.until}
          />
        ) : null}
        <TextField
          label="Session name"
          hint="Optional. Without one, sessions are numbered."
          value={title}
          onChange={setTitle}
        />
      </div>
      {repeat === 'weekly' ? (
        <>
          <CheckboxGroup
            legend="Days"
            options={WEEKDAYS}
            values={days}
            onChange={(values) => setWeekdays(values)}
          />
          {errors.weekdays ? <p className="rf-error">{errors.weekdays}</p> : null}
        </>
      ) : null}
      {plan.skipped.length > 0 ? (
        <p>
          The clocks change on {plan.skipped.join(', ')} and this time does not exist then, so that
          date has no session.
        </p>
      ) : null}
      {tooMany ? (
        <p className="rf-error" role="alert">
          Add up to {MAX_SESSIONS_AT_ONCE} sessions at a time. Choose an earlier last date, then add
          the rest.
        </p>
      ) : repeat === 'weekly' && plan.sessions.length > 0 ? (
        <fieldset className="rf-fieldset">
          <legend>{chosen.length === 1 ? '1 session' : `${chosen.length} sessions`} to add</legend>
          <p className="caption">Clear a date to leave it out, for example a holiday.</p>
          {plan.sessions.map((session) => (
            <CheckboxField
              key={session.date}
              label={formatRange(session.scheduledStart, session.scheduledEnd, zone)}
              checked={!leftOut.includes(session.date)}
              onChange={(checked) =>
                setLeftOut((dates) =>
                  checked ? dates.filter((d) => d !== session.date) : [...dates, session.date],
                )
              }
            />
          ))}
        </fieldset>
      ) : plan.sessions[0] ? (
        <p className="caption">
          Adds {formatRange(plan.sessions[0].scheduledStart, plan.sessions[0].scheduledEnd, zone)}.
        </p>
      ) : null}
      <div className="rf-actions">
        <Button type="submit" busy={add.isProcessing} disabled={!online}>
          {chosen.length > 1 && !tooMany ? `Add ${chosen.length} sessions` : 'Add session'}
        </Button>
      </div>
      <OfflineCaption action="adding sessions" />
      {added !== null ? (
        <p role="status">{added === 1 ? '1 session added.' : `${added} sessions added.`}</p>
      ) : null}
      <SessionCommandError
        error={add.error ?? spaces.error}
        zone={zone}
        onRetry={
          add.error
            ? () => {
                add
                  .resend()
                  .then(done)
                  .catch(() => undefined);
              }
            : undefined
        }
        onLeaveOut={
          repeat === 'weekly' && remaining.length > 0 && remaining.length < chosen.length
            ? () => {
                const keep = new Set(remaining.map((s) => s.date));
                setLeftOut((dates) => [
                  ...dates,
                  ...chosen.filter((s) => !keep.has(s.date)).map((s) => s.date),
                ]);
                add.reset();
              }
            : undefined
        }
      />
    </form>
  );
}

export function OfferingSessions({ offering, zone }: { offering: Offering; zone: string | null }) {
  const now = useNow();
  const { ready } = useFacilities();
  const permissions = usePermissions();
  const sessions = useApiQuery({
    path: '/offerings/{id}/sessions',
    request: { path: { id: offering.id } },
  });
  // Until the facility directory has said which zone, times are UTC and say so. A time typed then
  // would be saved hours off, so nothing can be changed before the zone is known.
  const timeZone = zone ?? 'UTC';
  const may = permissions.isPermitted('catalog.manage_sessions', offering.facilityId) === true;
  const manages = may && zone !== null;
  const takesSessions = EDITABLE_PUBLICATION_STATES.includes(offering.publicationState);
  const unbooked = (sessions.data ?? []).filter(
    (s) =>
      s.status === 'scheduled' && s.schedulingEventId === null && new Date(s.scheduledStart) > now,
  );
  return (
    <section className="rf-panel" aria-labelledby="sessions-title">
      <h3 id="sessions-title">Sessions</h3>
      <QueryBoundary
        query={sessions}
        label="sessions"
        isEmpty={(list) => list.length === 0}
        empty={{
          title: 'No sessions',
          description:
            manages && takesSessions
              ? 'Add the sessions of this offering below.'
              : 'This offering has no dates yet.',
        }}
      >
        {(list) => (
          <ul className="list" aria-label="Sessions">
            {list.map((session) => (
              <SessionRow
                key={session.id}
                session={session}
                offering={offering}
                zone={timeZone}
                now={now}
                manages={manages}
              />
            ))}
          </ul>
        )}
      </QueryBoundary>
      {may && zone === null ? (
        ready ? (
          <p role="alert">
            The time zone of the facility could not be read, so sessions cannot be added or changed
            now. Reload the page to try again.
          </p>
        ) : (
          <StateView variant="loading" label="the facility time zone" />
        )
      ) : null}
      {manages ? (
        <BookSpaces sessions={unbooked} facilityId={offering.facilityId} zone={timeZone} />
      ) : null}
      {manages && takesSessions ? <AddSessions offering={offering} zone={timeZone} /> : null}
      {manages && !takesSessions ? (
        <p className="caption">
          This offering is {PUBLICATION_STATE[offering.publicationState].label}, so it takes no more
          sessions.
        </p>
      ) : null}
    </section>
  );
}
