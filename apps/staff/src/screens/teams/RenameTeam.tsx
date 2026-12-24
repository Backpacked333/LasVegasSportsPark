/**
 * SCR-S-16 Renaming a team (SPK-CAP-001, §4.9; `PATCH /v1/teams/{id}` with the team's own
 * `expectedRevision`, read when the form opens). The name is the continuing team's: it changes in
 * every season the team plays, on schedules and tables too, and the form says so.
 */
import type { Schema } from '@sportspark/api-client';
import { useState } from 'react';
import { useApiCommand } from '../../api/useApiCommand';
import { useApiQuery } from '../../api/useApiQuery';
import { CommandButton } from '../../features/competition/CommandButton';
import { CommandError, fieldErrorsOf } from '../../features/competition/CommandError';
import { keys, useRefetch } from '../../features/competition/feedback';
import { TextField } from '../../features/competition/fields';
import { Button } from '../../ui/Button';
import { QueryBoundary } from '../../ui/QueryBoundary';

type Team = Schema<'Team'>;

export const MANAGE_TEAM_ACTION = 'competition.manage_team';

/** Every read that shows a team's name. */
const TEAM_NAME_KEYS = keys(
  '/teams/{id}',
  '/team-entries',
  '/team-entries/{id}',
  '/seasons/{id}/waiting-list',
  '/seasons/{id}/fixtures',
  '/seasons/{id}/standings',
  '/fixtures/{id}',
);

function RenameForm({ team, onDone }: { team: Team; onDone: (name: string | null) => void }) {
  const update = useApiCommand('patch', '/teams/{id}', { invalidate: TEAM_NAME_KEYS });
  const reload = useRefetch(['/teams/{id}']);
  const [name, setName] = useState(team.name);
  const [problem, setProblem] = useState<string>();
  const submit = () => {
    const next = name.trim();
    if (!next) setProblem('Enter the team name.');
    else if (next === team.name) setProblem('This is already the name of the team.');
    else {
      setProblem(undefined);
      void update
        .submit({ path: { id: team.id }, body: { name: next, expectedRevision: team.revision } })
        .then((saved) => onDone(saved.name))
        .catch(() => undefined);
    }
  };
  return (
    <form
      className="form"
      noValidate
      aria-label={`Rename ${team.name}`}
      onSubmit={(event) => {
        event.preventDefault();
        submit();
      }}
    >
      <TextField
        label="New team name"
        required
        value={name}
        onChange={(value) => {
          setName(value);
          setProblem(undefined);
        }}
        error={problem ?? fieldErrorsOf(update.error).name}
        hint="The name changes in every season this team plays, on schedules and tables too."
      />
      <div className="actions">
        <CommandButton type="submit" busy={update.isProcessing}>
          Save the name
        </CommandButton>
        <Button variant="secondary" onClick={() => onDone(null)}>
          Keep the name
        </Button>
      </div>
      <CommandError
        error={update.error}
        onRetry={submit}
        onReload={() => {
          update.reset();
          reload();
        }}
      />
    </form>
  );
}

export function RenameTeam({
  teamId,
  onDone,
}: {
  teamId: string;
  /** The saved name, or null when it was kept. */
  onDone: (name: string | null) => void;
}) {
  const team = useApiQuery({ path: '/teams/{id}', request: { path: { id: teamId } } });
  return (
    <QueryBoundary
      query={team}
      label="the team"
      empty={{ title: '', description: '' }}
      unavailableOffline={['renaming the team']}
    >
      {(data) => <RenameForm key={data.revision} team={data} onDone={onDone} />}
    </QueryBoundary>
  );
}
