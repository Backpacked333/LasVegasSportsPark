/**
 * SCR-S-10 Adding one game to a season by hand (SPK-FIX-001, SPK-FIX-002): a make-up, a replay or
 * a friendly beside the generated schedule. The division, the two teams, the round, and, when it is
 * known, the date and field.
 *
 * The game is saved first (`POST /v1/fixtures`) and dated in a second step (`PATCH
 * /v1/fixtures/{id}`), because a refused time leaves the game without one: when the field is taken
 * the form keeps the saved game and only its time is sent again, so trying another time never
 * makes a second game.
 */
import type { Schema } from '@sportspark/api-client';
import { useState } from 'react';
import { Link } from 'react-router';
import { useApiCommand } from '../../api/useApiCommand';
import { useApiQuery } from '../../api/useApiQuery';
import { CommandButton } from '../../features/competition/CommandButton';
import { CommandError } from '../../features/competition/CommandError';
import { useFacilityDirectory } from '../../features/competition/facilities';
import { SuccessNote } from '../../features/competition/feedback';
import {
  CheckboxField,
  NumberField,
  SelectField,
  parseWholeNumber,
} from '../../features/competition/fields';
import { formatInstant } from '../../features/competition/format';
import { Button } from '../../ui/Button';
import { FIXTURE_READS, TimeConflicts } from './FixtureScheduleForm';
import {
  FixtureTimeFields,
  readFixtureTime,
  useFixtureTimeDefaults,
  type FixtureTime,
  type FixtureTimeProblems,
} from './FixtureTimeFields';

type Division = Schema<'Division'>;
type Fixture = Schema<'Fixture'>;
type Problems = Partial<Record<'home' | 'away' | 'round', string>>;

interface Props {
  seasonId: string;
  divisions: readonly Division[];
  /** Starts with this division chosen. */
  divisionId?: string;
  onClose: () => void;
}

export function AddGameForm(props: Props) {
  const only = props.divisions.length === 1 ? props.divisions[0]?.id : undefined;
  const [divisionId, setDivisionId] = useState(props.divisionId || only || '');
  // The length, facility and field a new game starts from are the division's own.
  const { settled, initial } = useFixtureTimeDefaults({
    divisionId: divisionId || null,
    venue: null,
    scheduledStart: null,
    scheduledEnd: null,
  });
  return (
    <GameForm
      {...props}
      divisionId={divisionId}
      onDivision={setDivisionId}
      initialTime={settled ? initial : null}
    />
  );
}

function GameForm({
  seasonId,
  divisions,
  divisionId,
  onDivision,
  initialTime,
  onClose,
}: Omit<Props, 'divisionId'> & {
  divisionId: string;
  onDivision: (id: string) => void;
  initialTime: FixtureTime | null;
}) {
  const entries = useApiQuery({
    path: '/team-entries',
    request: { query: { seasonId, status: 'approved' } },
  });
  const [home, setHome] = useState('');
  const [away, setAway] = useState('');
  const [round, setRound] = useState('');
  const [dated, setDated] = useState(false);
  const [typedTime, setTypedTime] = useState<FixtureTime | null>(null);
  const time = typedTime ?? initialTime;
  const zone = useFacilityDirectory().timezone(time?.facilityId);
  const [problems, setProblems] = useState<Problems>({});
  const [timeProblems, setTimeProblems] = useState<FixtureTimeProblems>({});
  const create = useApiCommand('post', '/fixtures', { invalidate: FIXTURE_READS });
  const update = useApiCommand('patch', '/fixtures/{id}', { invalidate: FIXTURE_READS });
  // The saved game; while its time was refused, only the time is sent again.
  const [game, setGame] = useState<Fixture | null>(null);
  const [done, setDone] = useState(false);

  const teams = (entries.data ?? [])
    .filter((entry) => !divisionId || entry.divisionId === divisionId)
    .map((entry) => ({ value: entry.id, label: entry.teamName }))
    .sort((a, b) => a.label.localeCompare(b.label));
  const named = (id: string) => teams.find((team) => team.value === id)?.label ?? 'The team';

  const finish = (saved: Fixture) => {
    setGame(saved);
    setDone(true);
  };
  const settleTime = (sent: ReturnType<typeof update.submit>) =>
    void sent.then((result) => finish(result.fixture)).catch(() => undefined);
  const saveTime = (saved: Fixture, schedule: Omit<Schema<'FixtureSchedule'>, 'publish'>) =>
    settleTime(
      update.submit({
        path: { id: saved.id },
        body: {
          action: 'schedule',
          expectedRevision: saved.revision,
          schedule: { ...schedule, publish: true },
        },
      }),
    );
  const submit = () => {
    const found: Problems = {};
    const number = round.trim() ? parseWholeNumber(round) : null;
    if (!home) found.home = 'Choose the home team.';
    if (!away) found.away = 'Choose the away team.';
    else if (away === home) found.away = 'A team cannot play itself.';
    if (round.trim() && (number === null || number < 1))
      found.round = 'Enter a round number, or leave it empty.';
    const read = dated && time ? readFixtureTime(time, zone) : null;
    setProblems(found);
    setTimeProblems(read && !read.ok ? read.problems : {});
    if (Object.keys(found).length > 0 || (read && !read.ok)) return;
    if (game) {
      if (read?.ok) saveTime(game, read.schedule);
      return;
    }
    void create
      .submit({
        body: {
          seasonId,
          homeEntryId: home,
          awayEntryId: away,
          ...(divisionId ? { divisionId } : {}),
          ...(number !== null ? { round: number } : {}),
        },
      })
      .then(({ fixture }) => {
        if (read?.ok) {
          setGame(fixture);
          saveTime(fixture, read.schedule);
        } else finish(fixture);
      })
      .catch(() => undefined);
  };
  const another = () => {
    create.reset();
    update.reset();
    setGame(null);
    setDone(false);
    setHome('');
    setAway('');
    setTypedTime(null);
  };

  if (done && game) {
    return (
      <div className="form card" role="group" aria-label="Game added">
        <SuccessNote>
          {game.scheduledStart
            ? `Game added for ${formatInstant(game.scheduledStart, zone)}`
            : 'Game added without a date'}
        </SuccessNote>
        <div className="actions">
          <Link className="button button-secondary" to={`/leagues/fixtures/${game.id}`}>
            Open {named(home)} v {named(away)}
          </Link>
          <Button variant="secondary" onClick={another}>
            Add another game
          </Button>
          <Button variant="secondary" onClick={onClose}>
            Close
          </Button>
        </div>
      </div>
    );
  }
  return (
    <form
      className="form card"
      noValidate
      aria-label="Add a game"
      onSubmit={(event) => {
        event.preventDefault();
        submit();
      }}
    >
      {game ? (
        <p role="status">
          {named(home)} v {named(away)} is saved without a date. Choose another time, or{' '}
          <Link to={`/leagues/fixtures/${game.id}`}>open the game</Link> and set it later.
        </p>
      ) : (
        <>
          <SelectField
            label="Division"
            value={divisionId}
            onChange={(value) => {
              onDivision(value);
              setHome('');
              setAway('');
              setTypedTime(null);
            }}
            options={divisions.map((d) => ({ value: d.id, label: d.name }))}
            placeholder="No division"
            hint="A game of a division counts in its table."
          />
          {entries.error ? (
            <p className="error-text" role="alert">
              The teams could not be read ({entries.error.code}).
            </p>
          ) : entries.data && teams.length < 2 ? (
            <p>Two accepted teams are needed{divisionId ? ' in this division' : ''} for a game.</p>
          ) : null}
          <div className="field-grid">
            <SelectField
              label="Home team"
              required
              value={home}
              onChange={setHome}
              options={teams}
              error={problems.home}
            />
            <SelectField
              label="Away team"
              required
              value={away}
              onChange={setAway}
              options={teams.filter((team) => team.value !== home)}
              error={problems.away}
            />
            <NumberField
              label="Round"
              value={round}
              onChange={setRound}
              error={problems.round}
              hint="Leave empty for a game outside the rounds."
            />
          </div>
          <CheckboxField
            label="Set the date and field now"
            checked={dated}
            onChange={setDated}
            hint="Without a date, the game waits under “Needs a date”."
          />
        </>
      )}
      {dated ? (
        time ? (
          <>
            <FixtureTimeFields
              value={time}
              onChange={(next) => {
                setTypedTime(next);
                setTimeProblems({});
              }}
              problems={timeProblems}
              seasonId={seasonId}
            />
            <p className="caption">Saving puts the game on the calendar and tells both teams.</p>
          </>
        ) : (
          <p aria-busy="true">Loading the fields…</p>
        )
      ) : null}
      <div className="actions">
        <CommandButton type="submit" busy={create.isProcessing || update.isProcessing}>
          {game ? 'Save the date' : 'Add the game'}
        </CommandButton>
        <Button variant="secondary" onClick={onClose}>
          Close
        </Button>
      </div>
      <TimeConflicts
        error={update.error}
        teamNames={Object.fromEntries(teams.map((team) => [team.value, team.label]))}
      />
      <CommandError error={create.error} onRetry={submit} />
      <CommandError error={update.error} onRetry={() => settleTime(update.resend())} />
    </form>
  );
}
