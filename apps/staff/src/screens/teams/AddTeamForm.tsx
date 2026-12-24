/**
 * SCR-S-16 Entering a team for its captain (SPK-CAP-001, SPK-COMP-004; `POST /v1/team-entries`),
 * for a captain who did not apply in the app: the team's name, the captain (an adult with a person
 * record, found by name or contact), and, for staff who may place teams, the division. Those staff
 * can accept the team in the same step (`POST /v1/team-entries/{id}/approve`); without it the
 * team waits with the other applications. The captain can open the team in the app right away.
 *
 * A team name already entered in the season is refused here, because schedules and tables tell
 * teams apart by name. A full division answers as the API says: refused, or, with the team waiting
 * list on, entered as waiting (SPK-COMP-006).
 */
import type { Schema } from '@sportspark/api-client';
import { useState } from 'react';
import { Link } from 'react-router';
import { usePermissions } from '../../api/permissions';
import { useApiCommand } from '../../api/useApiCommand';
import { useApiQuery } from '../../api/useApiQuery';
import { CommandButton } from '../../features/competition/CommandButton';
import { CommandError, fieldErrorsOf } from '../../features/competition/CommandError';
import { SuccessNote, keys } from '../../features/competition/feedback';
import { CheckboxField, SelectField, TextField } from '../../features/competition/fields';
import { PersonSearchField } from '../../features/competition/PersonSearchField';
import { Button } from '../../ui/Button';
import { isUuid } from '../../ui/RecordRef';

type Division = Schema<'Division'>;
type TeamEntry = Schema<'TeamEntry'>;

export const CREATE_ENTRY_ACTION = 'competition.create_team_entry';

/** Every read that lists or counts the season's teams. */
export const ENTRY_KEYS = keys(
  '/team-entries',
  '/team-entries/{id}',
  '/divisions',
  '/seasons/{id}/waiting-list',
  '/me/attention',
);

const placesWords = (d: Division) =>
  d.capacityTeamEntries !== null
    ? `${d.name} (${d.entryCount} of ${d.capacityTeamEntries} places used)`
    : d.name;

/** What became of the team, in words. */
function outcome(entry: TeamEntry): string {
  if (entry.status === 'waiting')
    return `The division is full: ${entry.teamName} is on the waiting list`;
  if (entry.status === 'approved') return `${entry.teamName} is entered and accepted`;
  return `${entry.teamName} is entered and waits to be accepted`;
}

export function AddTeamForm({
  seasonId,
  divisions,
  onClose,
}: {
  seasonId: string;
  divisions: readonly Division[];
  onClose: () => void;
}) {
  const places = usePermissions().isPermitted('competition.approve_team_entry') !== false;
  const create = useApiCommand('post', '/team-entries', { invalidate: ENTRY_KEYS });
  const approve = useApiCommand('post', '/team-entries/{id}/approve', { invalidate: ENTRY_KEYS });
  // The season's teams, whatever the list below is filtered to: a name is used once per season.
  const entered = useApiQuery({ path: '/team-entries', request: { query: { seasonId } } });
  const [name, setName] = useState('');
  const [captainId, setCaptainId] = useState('');
  const [divisionId, setDivisionId] = useState('');
  const [accept, setAccept] = useState(true);
  const [problems, setProblems] = useState<{ name?: string; captain?: string }>({});
  // The team as last answered. An acceptance that failed is sent again for it, never a new team.
  const [saved, setSaved] = useState<TeamEntry | null>(null);

  const finish = (entry: TeamEntry) => {
    setSaved(entry);
    setName('');
    setCaptainId('');
  };
  const acceptEntry = (entry: TeamEntry) =>
    void approve
      .submit({ path: { id: entry.id }, body: { expectedRevision: entry.revision } })
      .then(finish)
      .catch(() => undefined);
  const send = () => {
    approve.reset();
    setSaved(null);
    void create
      .submit({
        body: {
          seasonId,
          team: { name: name.trim() },
          captainPersonId: captainId.trim(),
          ...(places && divisionId ? { divisionId } : {}),
        },
      })
      .then(({ entry }) => {
        finish(entry);
        if (places && accept && entry.status === 'applied') acceptEntry(entry);
      })
      .catch(() => undefined);
  };
  const submit = () => {
    const wanted = name.trim().toLowerCase();
    const found: typeof problems = {};
    if (!wanted) found.name = 'Enter the team name.';
    else if (
      (entered.data ?? []).some(
        (e) =>
          e.status !== 'rejected' &&
          e.status !== 'withdrawn' &&
          e.teamName.trim().toLowerCase() === wanted,
      )
    )
      found.name =
        'A team with this name is already entered in this season. Use a name that tells them apart.';
    if (!captainId.trim()) found.captain = 'Choose the captain.';
    else if (!isUuid(captainId.trim())) found.captain = 'Choose the captain from the results.';
    setProblems(found);
    if (Object.keys(found).length === 0) send();
  };
  const busy = create.isProcessing || approve.isProcessing;

  return (
    <form
      className="form card"
      noValidate
      aria-label="Add a team"
      onSubmit={(event) => {
        event.preventDefault();
        submit();
      }}
    >
      <TextField
        label="Team name"
        required
        value={name}
        onChange={(value) => {
          setName(value);
          setProblems((p) => ({ ...p, name: undefined }));
        }}
        error={problems.name ?? fieldErrorsOf(create.error)['team.name']}
      />
      <PersonSearchField
        label="Captain"
        required
        value={captainId}
        onChange={(value) => {
          setCaptainId(value);
          setProblems((p) => ({ ...p, captain: undefined }));
        }}
        error={problems.captain}
        hint="An adult. The captain can open the team in the app and invite the players."
      />
      {places ? (
        <>
          <SelectField
            label="Division"
            value={divisionId}
            onChange={setDivisionId}
            options={divisions.map((d) => ({ value: d.id, label: placesWords(d) }))}
            placeholder="Do not place yet"
          />
          <CheckboxField
            label="Accept the team now"
            checked={accept}
            onChange={setAccept}
            hint="The captain is told that the team is in. Without it, the team waits with the other applications."
          />
        </>
      ) : null}
      <div className="actions">
        <CommandButton type="submit" busy={busy}>
          Add the team
        </CommandButton>
        <Button variant="secondary" onClick={onClose}>
          Close
        </Button>
      </div>
      {saved && !busy ? (
        <>
          <SuccessNote>{outcome(saved)}</SuccessNote>
          <p>
            <Link to={`/teams/entries/${saved.id}/roster`}>
              Open the roster of {saved.teamName}
            </Link>
          </p>
        </>
      ) : null}
      <CommandError error={create.error} onRetry={send} />
      <CommandError error={approve.error} onRetry={saved ? () => acceptEntry(saved) : undefined} />
    </form>
  );
}
