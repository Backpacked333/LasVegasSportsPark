/**
 * SCR-S-08 Competition, season and division setup, part 2: one competition, its name and description,
 * its lifecycle, its seasons and creating a season (`SeasonForm.tsx`) against a rule-set version of the competition's format
 * (SPK-COMP-001, SPK-COMP-002, SPK-UX-008). Status moves follow CompetitionMachine and carry
 * `expectedRevision` (§4.9); a STALE_REVISION or INVALID_TRANSITION answer offers "Reload".
 * There is no "copy a season": the API has no such command, so nothing offers it.
 */
import type { Schema } from '@sportspark/api-client';
import { useState } from 'react';
import { Link, useParams } from 'react-router';
import { useApiCommand } from '../../api/useApiCommand';
import { useApiQuery } from '../../api/useApiQuery';
import { CommandButton } from '../../features/competition/CommandButton';
import { CommandError, fieldErrorsOf } from '../../features/competition/CommandError';
import { ConfirmMove, keys, SuccessNote, useRefetch } from '../../features/competition/feedback';
import { TextAreaField, TextField } from '../../features/competition/fields';
import { formatDateOnly } from '../../features/competition/format';
import {
  COMPETITION_KIND,
  COMPETITION_STATUS,
  COMPETITION_TRANSITIONS,
  IRREVERSIBLE_MOVES,
  SEASON_STATUS,
  SPORT_FORMAT,
} from '../../features/competition/labels';
import { LeaguesNav } from '../../features/competition/nav';
import { useMayManageCompetitions } from '../../features/competition/permissions';
import { Button } from '../../ui/Button';
import { PublicationPanel } from '../../features/competition/PublicationPanel';
import { QueryBoundary } from '../../ui/QueryBoundary';
import { StatusBadge, plainWords } from '../../ui/StatusBadge';
import { SeasonForm } from './SeasonForm';

type Competition = Schema<'Competition'>;

function CompetitionLifecycle({ competition }: { competition: Competition }) {
  const update = useApiCommand('patch', '/competitions/{id}', {
    invalidate: keys('/competitions', '/competitions/{id}'),
  });
  const reload = useRefetch(['/competitions/{id}']);
  const [pending, setPending] = useState<Competition['status'] | null>(null);
  const [confirming, setConfirming] = useState<Competition['status'] | null>(null);
  const [reason, setReason] = useState('');
  const move = (to: Competition['status'], why?: string) => {
    setPending(to);
    void update
      .submit({
        path: { id: competition.id },
        body: {
          expectedRevision: competition.revision,
          status: to,
          ...(why ? { reason: why } : {}),
        },
      })
      .then(() => {
        setConfirming(null);
        setReason('');
      })
      .catch(() => undefined);
  };
  const transitions = COMPETITION_TRANSITIONS[competition.status];
  const confirmLabel = transitions.find((t) => t.to === confirming)?.label;
  return (
    <div className="actions">
      {transitions.map((t) => (
        <CommandButton
          key={t.to}
          variant="secondary"
          busy={update.isProcessing && pending === t.to}
          onClick={() => (IRREVERSIBLE_MOVES[t.to] ? setConfirming(t.to) : move(t.to))}
        >
          {t.label}
        </CommandButton>
      ))}
      {confirming && confirmLabel ? (
        <ConfirmMove
          label={confirmLabel}
          consequence={IRREVERSIBLE_MOVES[confirming] ?? ''}
          reason={reason}
          onReason={setReason}
          busy={update.isProcessing}
          onConfirm={() => move(confirming, reason.trim() || undefined)}
          onCancel={() => setConfirming(null)}
        />
      ) : null}
      {update.status === 'success' && update.data ? (
        <SuccessNote>{`Competition ${plainWords(update.data.status)}`}</SuccessNote>
      ) : null}
      <CommandError
        error={update.error}
        onRetry={() => (pending ? move(pending) : undefined)}
        onReload={() => {
          update.reset();
          reload();
        }}
      />
    </div>
  );
}

/** The competition's own name and description (§4.9): only what changed is sent. */
function CompetitionForm({
  competition,
  onSaved,
  onClose,
}: {
  competition: Competition;
  onSaved: () => void;
  onClose: () => void;
}) {
  const update = useApiCommand('patch', '/competitions/{id}', {
    invalidate: keys('/competitions', '/competitions/{id}', '/competitions/{id}/publication'),
  });
  const reload = useRefetch(['/competitions/{id}']);
  const [name, setName] = useState(competition.name);
  const [description, setDescription] = useState(competition.description ?? '');
  const [problem, setProblem] = useState<string>();
  const [unchanged, setUnchanged] = useState(false);
  const submit = () => {
    setProblem(name.trim() ? undefined : 'Enter the competition name.');
    if (!name.trim()) return;
    const changed = {
      ...(name.trim() !== competition.name ? { name: name.trim() } : {}),
      ...(description.trim() !== (competition.description ?? '')
        ? { description: description.trim() || null }
        : {}),
    };
    setUnchanged(Object.keys(changed).length === 0);
    if (Object.keys(changed).length === 0) return;
    void update
      .submit({
        path: { id: competition.id },
        body: { ...changed, expectedRevision: competition.revision },
      })
      .then(onSaved)
      .catch(() => undefined);
  };
  return (
    <form
      className="form"
      noValidate
      aria-label={`Edit ${competition.name}`}
      onSubmit={(event) => {
        event.preventDefault();
        submit();
      }}
    >
      <TextField
        label="Competition name"
        required
        value={name}
        onChange={setName}
        error={problem ?? fieldErrorsOf(update.error).name}
      />
      <TextAreaField label="Description" value={description} onChange={setDescription} />
      <div className="actions">
        <CommandButton type="submit" busy={update.isProcessing}>
          Save the competition
        </CommandButton>
        <Button variant="secondary" onClick={onClose}>
          Close without saving
        </Button>
      </div>
      {unchanged ? <p className="caption">Nothing has changed yet.</p> : null}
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

function CompetitionDetails({ competition }: { competition: Competition }) {
  const [editing, setEditing] = useState(false);
  const [saved, setSaved] = useState(false);
  if (editing) {
    return (
      <CompetitionForm
        key={competition.revision}
        competition={competition}
        onSaved={() => {
          setEditing(false);
          setSaved(true);
        }}
        onClose={() => setEditing(false)}
      />
    );
  }
  return (
    <div className="actions">
      {competition.status !== 'archived' ? (
        <Button
          variant="secondary"
          onClick={() => {
            setSaved(false);
            setEditing(true);
          }}
        >
          Edit name and description
        </Button>
      ) : null}
      {saved ? <SuccessNote>Competition saved</SuccessNote> : null}
    </div>
  );
}

function Seasons({ competition }: { competition: Competition }) {
  const seasons = useApiQuery({
    path: '/seasons',
    request: { query: { competitionId: competition.id } },
  });
  const [creating, setCreating] = useState(false);
  const manages = useMayManageCompetitions();
  return (
    <section className="panel" aria-labelledby="seasons-title">
      <h3 id="seasons-title">Seasons</h3>
      {manages ? (
        <div className="actions">
          <Button
            variant="secondary"
            aria-expanded={creating}
            onClick={() => setCreating((open) => !open)}
          >
            {creating ? 'Close the new season form' : 'New season'}
          </Button>
        </div>
      ) : null}
      {creating ? <SeasonForm competition={competition} /> : null}
      <QueryBoundary
        query={seasons}
        label="seasons"
        isEmpty={(data) => data.length === 0}
        empty={{
          title: 'No seasons',
          description: manages
            ? 'Seasons of this competition appear here. Use "New season" to add one.'
            : 'Seasons of this competition appear here once a league manager adds one.',
        }}
        unavailableOffline={['creating seasons']}
      >
        {(data) => (
          <ul className="list" aria-label="Seasons">
            {data.map((season) => {
              const badge = SEASON_STATUS[season.status];
              return (
                <li key={season.id}>
                  <div className="row-text">
                    <Link className="row-title" to={`/leagues/seasons/${season.id}`}>
                      {season.name}
                    </Link>
                    <span className="caption">
                      {formatDateOnly(season.startsOn)} to {formatDateOnly(season.endsOn)}
                    </span>
                  </div>
                  <StatusBadge tone={badge.tone} label={`Season ${badge.label}`} />
                </li>
              );
            })}
          </ul>
        )}
      </QueryBoundary>
    </section>
  );
}

export function CompetitionScreen() {
  const { competitionId = '' } = useParams();
  const manages = useMayManageCompetitions();
  const competition = useApiQuery({
    path: '/competitions/{id}',
    request: { path: { id: competitionId } },
  });
  return (
    <section aria-labelledby="competition-title" className="compete">
      <span className="eyebrow">Compete · Leagues and tournaments</span>
      <h2 id="competition-title">{competition.data?.name ?? 'Competition'}</h2>
      <LeaguesNav />
      <QueryBoundary
        query={competition}
        label="the competition"
        empty={{ title: '', description: '' }}
        unavailableOffline={['changing the competition', 'creating seasons']}
      >
        {(data) => {
          const badge = COMPETITION_STATUS[data.status];
          return (
            <>
              <div className="card">
                <dl className="facets" aria-label="Competition details">
                  <div>
                    <dt>Kind</dt>
                    <dd>{COMPETITION_KIND[data.kind]}</dd>
                  </div>
                  <div>
                    <dt>Format</dt>
                    <dd>{SPORT_FORMAT[data.sportFormat]}</dd>
                  </div>
                  <div>
                    <dt>Status</dt>
                    <dd>
                      <StatusBadge tone={badge.tone} label={`Competition ${badge.label}`} />
                    </dd>
                  </div>
                </dl>
                {data.description ? <p>{data.description}</p> : null}
                {manages ? (
                  <>
                    <CompetitionDetails competition={data} />
                    <CompetitionLifecycle competition={data} />
                  </>
                ) : null}
              </div>
              <PublicationPanel competitionId={data.id} />
              <Seasons competition={data} />
            </>
          );
        }}
      </QueryBoundary>
    </section>
  );
}
