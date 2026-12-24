/**
 * SCR-S-10 The commands of one game (SPK-FIX-002, SPK-FIX-005, SPK-SCHED-008, SPK-UX-008): give a
 * game without a date its date and field, move it, postpone it, or call it off, over
 * `PATCH /v1/fixtures/{id}` with the game's `expectedRevision`. Only the moves the game's state
 * allows are offered (the API's machine decides again); a played, forfeited or canceled game has
 * none. A clash is answered with what is in the way, and what was typed stays in the form. Moving,
 * postponing and calling off change a published game, so the teams are told by the schedule's own
 * notices, which carry the reason: the form says that both teams read it.
 */
import type { ApiError, Schema } from '@sportspark/api-client';
import { useState } from 'react';
import { Link } from 'react-router';
import { usePermissions } from '../../api/permissions';
import { useApiCommand } from '../../api/useApiCommand';
import { CommandButton } from '../../features/competition/CommandButton';
import { CommandError } from '../../features/competition/CommandError';
import { useFacilityDirectory } from '../../features/competition/facilities';
import { SuccessNote, keys, useRefetch } from '../../features/competition/feedback';
import { TextAreaField } from '../../features/competition/fields';
import { formatInstant } from '../../features/competition/format';
import {
  conflictingEventIds,
  timeConflicts,
  type TimeConflict,
} from '../../features/schedule-facilities/error-details';
import { Button } from '../../ui/Button';
import { FamilyReasonField, type FamilyReason } from '../../ui/FamilyReasonField';
import {
  FixtureTimeFields,
  readFixtureTime,
  useFixtureTimeDefaults,
  type FixtureTime,
  type FixtureTimeProblems,
} from './FixtureTimeFields';

type FixtureDetail = Schema<'FixtureDetail'>;
type FixtureStatus = Schema<'FixtureStatus'>;
type Move = 'schedule' | 'reschedule' | 'postpone' | 'cancel';

/** What a game in this state can still have done to it here (`FixtureMachine`). */
const MOVES: Partial<Record<FixtureStatus, readonly Move[]>> = {
  unscheduled: ['schedule', 'cancel'],
  postponed: ['schedule', 'cancel'],
  abandoned: ['schedule'],
  scheduled: ['reschedule', 'postpone', 'cancel'],
};
const MOVE_LABEL: Record<Move, string> = {
  schedule: 'Set date and field',
  reschedule: 'Move',
  postpone: 'Postpone',
  cancel: 'Call off this game',
};

/** Every read that shows the game or the calendar it is on. */
export const FIXTURE_READS = keys(
  '/fixtures/{id}',
  '/seasons/{id}/fixtures',
  '/seasons/{id}/readiness',
  '/fixtures/{id}/readiness',
  '/exceptions',
  '/events',
  '/resource-availability',
  '/assignments',
  '/assignment-requirements',
  '/assignment-requirements/{id}/candidates',
  '/reports/uncovered-assignments',
);

/** The notice of a published game that moves or leaves the calendar carries the reason. */
const TEAMS_READ_REASON = 'Both teams read this in their notice.';

/** One reason in plain words, with the team it is about by name. */
function conflictWords(conflict: TimeConflict, teamNames: Readonly<Record<string, string>>) {
  if (conflict.code === 'physical_overlap') {
    return 'The field is taken at that time, setup and cleanup included.';
  }
  const team = conflict.teamEntryId ? teamNames[conflict.teamEntryId] : undefined;
  return team ? `${team}: ${conflict.message}` : conflict.message;
}

/** What stands in the way of the chosen time, from the RESOURCE_CONFLICT answer (SPK-SCHED-002). */
export function TimeConflicts({
  error,
  teamNames,
}: {
  error: ApiError | null;
  /** Team entry id to team name, for the teams of the game. */
  teamNames: Readonly<Record<string, string>>;
}) {
  const issues = timeConflicts(error);
  const events = conflictingEventIds(error);
  if (issues.length === 0 && events.length === 0) return null;
  return (
    <div role="group" aria-label="In the way">
      {issues.length > 0 ? (
        <ul className="list">
          {issues.map((issue, index) => (
            <li key={`${issue.code}-${index}`} data-code={issue.code}>
              {conflictWords(issue, teamNames)}
            </li>
          ))}
        </ul>
      ) : null}
      {events.length > 0 ? (
        <p className="caption">
          Already on the calendar:{' '}
          {events.map((id, index) => (
            <span key={id}>
              {index > 0 ? ', ' : ''}
              <Link to={`/schedule/events/${id}`}>
                {events.length === 1 ? 'open the event' : `event ${index + 1}`}
              </Link>
            </span>
          ))}
        </p>
      ) : null}
    </div>
  );
}

const teamNamesOf = (fixture: FixtureDetail): Record<string, string> =>
  Object.fromEntries(
    [fixture.home, fixture.away].flatMap((side) => (side ? [[side.entryId, side.teamName]] : [])),
  );

function DateForm({
  fixture,
  move,
  initial,
  onDone,
  onCancel,
}: {
  fixture: FixtureDetail;
  move: 'schedule' | 'reschedule';
  initial: FixtureTime;
  onDone: (note: string) => void;
  onCancel: () => void;
}) {
  const [value, setValue] = useState(initial);
  const [reason, setReason] = useState('');
  const [problems, setProblems] = useState<FixtureTimeProblems>({});
  const zone = useFacilityDirectory().timezone(value.facilityId);
  const update = useApiCommand('patch', '/fixtures/{id}', { invalidate: FIXTURE_READS });
  const refetch = useRefetch(['/fixtures/{id}']);
  const settle = (sent: ReturnType<typeof update.submit>) =>
    void sent
      .then((result) =>
        onDone(
          `${move === 'schedule' ? 'Game set for' : 'Game moved to'} ${formatInstant(
            result.fixture.scheduledStart,
            zone,
          )}`,
        ),
      )
      .catch(() => undefined);
  const submit = () => {
    const read = readFixtureTime(value, zone);
    setProblems(read.ok ? {} : read.problems);
    if (!read.ok) return;
    settle(
      update.submit({
        path: { id: fixture.id },
        body: {
          action: move,
          expectedRevision: fixture.revision,
          schedule: { ...read.schedule, publish: true },
          ...(reason.trim() ? { reason: reason.trim() } : {}),
        },
      }),
    );
  };
  return (
    <form
      className="form"
      noValidate
      aria-label={MOVE_LABEL[move]}
      onSubmit={(event) => {
        event.preventDefault();
        submit();
      }}
    >
      <FixtureTimeFields
        value={value}
        onChange={(next) => {
          setValue(next);
          setProblems({});
        }}
        problems={problems}
        seasonId={fixture.seasonId}
        facilityLocked={move === 'reschedule'}
      />
      <TextAreaField
        label={move === 'schedule' ? 'Reason (kept in the audit record)' : 'Reason'}
        hint={move === 'schedule' ? undefined : TEAMS_READ_REASON}
        value={reason}
        onChange={setReason}
      />
      <p className="caption">
        {move === 'schedule'
          ? 'Saving puts the game on the calendar and tells both teams.'
          : 'Saving moves the game on the calendar and tells both teams.'}
      </p>
      <div className="actions">
        <CommandButton type="submit" busy={update.isProcessing}>
          {move === 'schedule' ? 'Save the date' : 'Move the game'}
        </CommandButton>
        <Button variant="secondary" onClick={onCancel}>
          Not now
        </Button>
      </div>
      <TimeConflicts error={update.error} teamNames={teamNamesOf(fixture)} />
      <CommandError
        error={update.error}
        onRetry={() => settle(update.resend())}
        onReload={() => {
          update.reset();
          refetch();
        }}
      />
    </form>
  );
}

function ReasonForm({
  fixture,
  move,
  onDone,
  onCancel,
}: {
  fixture: FixtureDetail;
  move: 'postpone' | 'cancel';
  onDone: (note: string) => void;
  onCancel: () => void;
}) {
  const [reason, setReason] = useState('');
  const [familyReason, setFamilyReason] = useState<FamilyReason | ''>('');
  const [missing, setMissing] = useState(false);
  const update = useApiCommand('patch', '/fixtures/{id}', { invalidate: FIXTURE_READS });
  const refetch = useRefetch(['/fixtures/{id}']);
  const settle = (sent: ReturnType<typeof update.submit>) =>
    void sent
      .then(() => onDone(move === 'postpone' ? 'Game postponed' : 'Game called off'))
      .catch(() => undefined);
  const submit = () => {
    setMissing(!reason.trim());
    if (!reason.trim()) return;
    settle(
      update.submit({
        path: { id: fixture.id },
        body: {
          action: move,
          expectedRevision: fixture.revision,
          reason: reason.trim(),
          ...(familyReason ? { familyReason } : {}),
        },
      }),
    );
  };
  const told = fixture.status === 'scheduled' ? ' Both teams are told.' : '';
  return (
    <form
      className="form"
      noValidate
      aria-label={MOVE_LABEL[move]}
      onSubmit={(event) => {
        event.preventDefault();
        submit();
      }}
    >
      <p>
        {move === 'postpone'
          ? `The game leaves the calendar and waits for a new date.${told}`
          : `The game will not be played and cannot be brought back. It counts for neither team.${told}`}
      </p>
      {told ? (
        <FamilyReasonField
          label="What teams and families read about why (optional)"
          hint="Once you choose, they read this choice and never the reason you write below."
          value={familyReason}
          onChange={setFamilyReason}
        />
      ) : null}
      <TextAreaField
        label="Reason"
        hint={told ? (familyReason ? 'This stays with staff.' : TEAMS_READ_REASON) : undefined}
        value={reason}
        onChange={(next) => {
          setReason(next);
          setMissing(false);
        }}
        required
        error={missing ? 'Say why.' : undefined}
      />
      <div className="actions">
        <CommandButton type="submit" busy={update.isProcessing}>
          {move === 'postpone' ? 'Postpone the game' : 'Call off the game'}
        </CommandButton>
        <Button variant="secondary" onClick={onCancel}>
          Keep it as it is
        </Button>
      </div>
      <CommandError
        error={update.error}
        onRetry={() => settle(update.resend())}
        onReload={() => {
          update.reset();
          refetch();
        }}
      />
    </form>
  );
}

/** The date form once what it starts from is known. */
function DateFormWithDefaults(props: Omit<Parameters<typeof DateForm>[0], 'initial'>) {
  const { settled, initial } = useFixtureTimeDefaults(props.fixture);
  if (!settled) return <p aria-busy="true">Loading the fields…</p>;
  return <DateForm {...props} initial={initial} />;
}

/** The commands of one game on its page; nothing for a bye or a game that is over. */
export function FixtureCommands({ fixture }: { fixture: FixtureDetail }) {
  const permissions = usePermissions();
  const [open, setOpen] = useState<Move | null>(null);
  const [done, setDone] = useState<string | null>(null);
  const moves = fixture.away ? (MOVES[fixture.status] ?? []) : [];
  if (permissions.isPermitted('competition.manage_fixtures') === false) return null;
  if (moves.length === 0 && !done) return null;
  const finish = (note: string) => {
    setDone(note);
    setOpen(null);
  };
  const active = open && moves.includes(open) ? open : null;
  return (
    <section className="panel" aria-labelledby="fixture-commands-title">
      <h3 id="fixture-commands-title">
        {fixture.status === 'scheduled' ? 'Date and field' : 'This game'}
      </h3>
      {done && !active ? <SuccessNote>{done}</SuccessNote> : null}
      {!active && (fixture.status === 'unscheduled' || fixture.status === 'postponed') ? (
        <p>This game has no date yet.</p>
      ) : null}
      {active === null ? (
        <div className="actions">
          {moves.map((move, index) => (
            <Button
              key={move}
              variant={index === 0 ? 'primary' : 'secondary'}
              onClick={() => {
                setDone(null);
                setOpen(move);
              }}
            >
              {MOVE_LABEL[move]}
            </Button>
          ))}
        </div>
      ) : active === 'schedule' || active === 'reschedule' ? (
        <DateFormWithDefaults
          key={active}
          fixture={fixture}
          move={active}
          onDone={finish}
          onCancel={() => setOpen(null)}
        />
      ) : (
        <ReasonForm
          key={active}
          fixture={fixture}
          move={active}
          onDone={finish}
          onCancel={() => setOpen(null)}
        />
      )}
    </section>
  );
}
