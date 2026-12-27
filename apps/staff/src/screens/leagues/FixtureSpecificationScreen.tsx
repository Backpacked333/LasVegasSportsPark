/**
 * SCR-S-09 Fixture generation, part 2: a saved specification and its runs (SPK-FIX-001,
 * SPK-FIX-003 hard constraints distinct from preferences, SPK-FIX-004 search limit and honest
 * outcomes, SPK-FIX-005 drafts only, SPK-AT-010, SPK-AT-011, SPK-UX-008). While the solver runs
 * the limit is shown (processing state); the outcome comes back as a recorded run. "Check only"
 * records the run without creating fixtures or a draft. A run that fails keeps the specification
 * (the input snapshot) so it can be run again. Earlier runs are listed newest first
 * (`GET /v1/fixture-specifications/{id}/solver-runs`, CMP-05) with the outcome in the same honest
 * words: "feasible" never reads as optimal and "none found within the limit" never as impossible.
 * A division whose generated games were never published can be generated again: the refusal offers
 * to replace them. The solver run page shows a recorded run. A saved specification is changed in place
 * (`PATCH /v1/fixture-specifications/{id}`, CMP-12) with its `expectedRevision`; compressed play
 * (games per team per day, officials per game, CMP-15) is part of the summary.
 */
import type { ApiError, Schema } from '@sportspark/api-client';
import { useState } from 'react';
import { Link, useParams } from 'react-router';
import { useApiCommand } from '../../api/useApiCommand';
import { useApiPages } from '../../api/useApiPages';
import { useApiQuery } from '../../api/useApiQuery';
import { CommandButton } from '../../features/competition/CommandButton';
import { useFacilityDirectory } from '../../features/competition/facilities';
import { CommandError, fieldErrorsOf } from '../../features/competition/CommandError';
import { keys, SuccessNote } from '../../features/competition/feedback';
import {
  CheckboxField,
  NumberField,
  TextField,
  parseWholeNumber,
} from '../../features/competition/fields';
import { formatDateOnly, formatInstant, shortRef } from '../../features/competition/format';
import {
  FAIRNESS_PREFERENCE,
  SOLVER_OUTCOME,
  SOLVER_STOPPED_BY,
  weekdayName,
} from '../../features/competition/labels';
import { LeaguesNav } from '../../features/competition/nav';
import { EntryName, useSeasonEntries } from '../../features/competition/names';
import { useRequiredTeamRest } from '../../features/competition/teamRest';
import { Button } from '../../ui/Button';
import { LoadMore } from '../../ui/LoadMore';
import { QueryBoundary } from '../../ui/QueryBoundary';
import { StatusBadge } from '../../ui/StatusBadge';
import { ErrorReference } from '../../ui/ErrorReference';
import { SpecificationForm } from './FixtureGenerationScreen';
import { SolverRunView } from './SolverRunView';

/** The specification's spaces by name, from the facility's inventory (walkthrough issue 4). */
function SpaceNames({ facilityId, ids }: { facilityId: string; ids: readonly string[] }) {
  const resources = useApiQuery({
    path: '/resources',
    request: { query: { facilityId } },
    enabled: ids.length > 0,
  });
  if (ids.length === 0) return <>None</>;
  if (!resources.data) return <>{resources.error ? `${ids.length} spaces` : '…'}</>;
  const names = new Map(resources.data.map((r) => [r.id, r.name]));
  return <>{ids.map((id) => names.get(id) ?? 'A space not available to you').join(', ')}</>;
}

type Specification = Schema<'FixtureSpecification'>;

function SpecificationSummary({
  spec,
  entries,
}: {
  spec: Specification;
  entries: ReadonlyMap<string, { teamId: string }>;
}) {
  const requiredRest = useRequiredTeamRest(spec.facilityId);
  const hard = spec.fairnessPreferences.filter((p) => p.hard);
  const soft = spec.fairnessPreferences.filter((p) => !p.hard);
  return (
    <>
      <div className="constraint-group" data-kind="hard">
        <h3>
          <StatusBadge tone="danger" label="Hard constraints" />
        </h3>
        <dl className="facets" aria-label="Hard constraints">
          <div>
            <dt>Teams</dt>
            <dd>
              {spec.teamEntryIds.length === 0 ? (
                'No approved teams'
              ) : (
                <ul>
                  {spec.teamEntryIds.map((id) => (
                    <li key={id}>
                      <EntryName entryId={id} teamIdOf={entries} />
                    </li>
                  ))}
                </ul>
              )}
            </dd>
          </div>
          <div>
            <dt>Games per team</dt>
            <dd>
              {spec.gamesPerTeam}; each pair meets {spec.opponentFrequency}{' '}
              {spec.opponentFrequency === 1 ? 'time' : 'times'}
            </dd>
          </div>
          <div>
            <dt>Dates</dt>
            <dd>
              {formatDateOnly(spec.startsOn)} to {formatDateOnly(spec.endsOn)}
              {spec.blackouts.length > 0
                ? `; blackouts ${spec.blackouts
                    .map((b) => `${formatDateOnly(b.start)} to ${formatDateOnly(b.end)}`)
                    .join(', ')}`
                : '; no blackouts'}
            </dd>
          </div>
          <div>
            <dt>Byes</dt>
            <dd>{spec.byesAllowed ? 'Allowed' : 'Not allowed'}</dd>
          </div>
          <div>
            <dt>Minimum rest</dt>
            <dd>
              {spec.minimumRestMinutes} minutes
              {requiredRest !== null && spec.minimumRestMinutes < requiredRest
                ? `, planned as ${requiredRest}: the schedule accepts no less between a team's games`
                : ''}
            </dd>
          </div>
          <div>
            <dt>Allowed start times (facility-local)</dt>
            <dd>
              {spec.allowedStartTimes.map((t) => `${weekdayName(t.weekday)} ${t.time}`).join(', ')}
            </dd>
          </div>
          <div>
            <dt>Match duration</dt>
            <dd>{spec.matchDurationMinutes} minutes</dd>
          </div>
          <div>
            <dt>Spaces</dt>
            {/* Walkthrough issue 4: the spaces by name (the ids stay on the element). */}
            <dd data-ids={spec.requiredResourceIds.join(' ')}>
              <SpaceNames facilityId={spec.facilityId} ids={spec.requiredResourceIds} />
            </dd>
          </div>
          <div>
            <dt>Playoff</dt>
            <dd>
              {spec.playoffStructure
                ? `Single elimination, ${spec.playoffStructure.teams} teams`
                : 'None'}
            </dd>
          </div>
          <div>
            <dt>Most games per team on one day</dt>
            <dd>
              {spec.maxGamesPerTeamPerDay !== null && spec.maxGamesPerTeamPerDay !== undefined
                ? `${spec.maxGamesPerTeamPerDay} (facility-local day)`
                : 'No daily cap'}
            </dd>
          </div>
          {hard.map((p, index) => (
            <div key={`hard-${index}`}>
              <dt>Hard preference</dt>
              <dd>{FAIRNESS_PREFERENCE[p.kind]}</dd>
            </div>
          ))}
        </dl>
      </div>
      <p data-testid="officials-per-game">
        Referees each game needs:{' '}
        {spec.officialsPerGame !== null && spec.officialsPerGame !== undefined
          ? spec.officialsPerGame
          : 'not stated'}
      </p>
      <div className="constraint-group" data-kind="preference">
        <h3>
          <StatusBadge tone="info" label="Preferences (weighted)" />
        </h3>
        {soft.length === 0 ? (
          <p>No weighted preferences.</p>
        ) : (
          <ul aria-label="Weighted preferences">
            {soft.map((p, index) => (
              <li key={`soft-${index}`}>
                {FAIRNESS_PREFERENCE[p.kind]}, weight {p.weight ?? 1}
                {p.approvalReference ? ` (approved: ${p.approvalReference})` : ''}
              </li>
            ))}
          </ul>
        )}
      </div>
    </>
  );
}

/**
 * Walkthrough issue 11 (SPK-FIX-001): a plan's games per team follow from its teams and how often
 * they meet; once a team joins the division, the stored number no longer matches and the API
 * refuses the run (`games_per_team_inconsistent`). The refusal names the number that matches; one
 * button sets it on the plan (`PATCH /v1/fixture-specifications/{id}` with the expected revision),
 * then the run can be sent again.
 */
function MatchTheTeams({
  spec,
  error,
  onFixed,
}: {
  spec: Specification;
  error: ApiError | null;
  onFixed: () => void;
}) {
  const update = useApiCommand('patch', '/fixture-specifications/{id}', {
    invalidate: keys('/fixture-specifications/{id}', '/divisions/{id}/fixture-specifications'),
  });
  const details = (error?.details ?? {}) as {
    code?: unknown;
    teams?: unknown;
    expectedGamesPerTeam?: unknown;
  };
  if (details.code !== 'games_per_team_inconsistent') return null;
  const expected =
    typeof details.expectedGamesPerTeam === 'number' ? details.expectedGamesPerTeam : null;
  if (expected === null) return null;
  const send = () =>
    void update
      .submit({
        path: { id: spec.id },
        body: { gamesPerTeam: expected, expectedRevision: spec.revision },
      })
      .then(onFixed)
      .catch(() => undefined);
  return (
    <div className="actions" data-code="games_per_team_inconsistent">
      <p className="caption">
        The division has {String(details.teams)} teams now; meeting {spec.opponentFrequency}{' '}
        {spec.opponentFrequency === 1 ? 'time' : 'times'}, each plays {expected} games.
      </p>
      <CommandButton busy={update.isProcessing} onClick={send}>
        Set the plan to {expected} games each
      </CommandButton>
      <CommandError error={update.error} onRetry={send} onReload={() => update.reset()} />
    </div>
  );
}

/** The refusal that says the division has games; it is explained by `DivisionHasGames` alone. */
function hasGames(error: ApiError | null): boolean {
  return (error?.details as { code?: unknown } | undefined)?.code === 'DIVISION_HAS_FIXTURES';
}

/**
 * SPK-FIX-002, SPK-FIX-005: the division already has games. Generated games that were never
 * published can give way to a new schedule, on the person's word; games that were published,
 * played or added by hand cannot.
 */
function DivisionHasGames({
  spec,
  error,
  busy,
  onReplace,
}: {
  spec: Specification;
  error: ApiError | null;
  busy: boolean;
  onReplace: () => void;
}) {
  const details = (error?.details ?? {}) as {
    code?: unknown;
    replaceable?: unknown;
    unpublishedCount?: unknown;
    scheduledCount?: unknown;
  };
  if (!error || !hasGames(error)) return null;
  if (details.replaceable !== true) {
    return (
      <div className="actions" data-code="DIVISION_HAS_FIXTURES" aria-live="polite">
        <StatusBadge tone="warning" label="This division has games" />
        <p className="caption">
          {String(details.scheduledCount)} games of this division were published, played or added by
          hand. A new schedule never replaces them. Move or cancel them one by one in{' '}
          <Link to={`/leagues/seasons/${spec.seasonId}/fixtures`}>the season&apos;s games</Link>.
        </p>
        <ErrorReference error={error} />
      </div>
    );
  }
  return (
    <div className="actions" data-code="DIVISION_HAS_FIXTURES" aria-live="polite">
      <StatusBadge tone="warning" label="This division has games" />
      <p className="caption">
        The {String(details.unpublishedCount)} generated games of this division were never
        published, so no team was told about them. If a new schedule is found, it replaces them and
        their open schedule draft is discarded.
      </p>
      <CommandButton busy={busy} onClick={onReplace}>
        Replace the unpublished schedule
      </CommandButton>
      <ErrorReference error={error} />
    </div>
  );
}

function GenerateForm({
  spec,
  entries,
}: {
  spec: Specification;
  entries: ReadonlyMap<string, { teamId: string }>;
}) {
  const zone = useFacilityDirectory().timezone(spec.facilityId);
  const generate = useApiCommand('post', '/fixture-specifications/{id}/generate', {
    invalidate: keys(
      '/seasons/{id}/fixtures',
      '/fixture-specifications/{id}/solver-runs',
      '/schedule-drafts',
      '/schedule-drafts/{id}',
    ),
  });
  const [maxCandidates, setMaxCandidates] = useState('');
  const [seconds, setSeconds] = useState('');
  const [seed, setSeed] = useState('');
  const [dryRun, setDryRun] = useState(true);
  const [draftName, setDraftName] = useState('');
  const [errors, setErrors] = useState<Record<string, string>>({});
  const apiErrors = fieldErrorsOf(generate.error);

  const candidates = maxCandidates.trim() ? parseWholeNumber(maxCandidates) : null;
  const secs = seconds.trim() ? parseWholeNumber(seconds) : null;
  const limitText = `${candidates ?? 'the default number of'} candidates or ${
    secs !== null ? `${secs} seconds` : 'the default time limit'
  }`;

  const submit = (replaceUnpublished = false) => {
    const next: Record<string, string> = {};
    if (maxCandidates.trim() && (candidates === null || candidates < 1 || candidates > 500))
      next.maxCandidates = 'Enter 1 to 500, or leave empty for the default.';
    if (seconds.trim() && (secs === null || secs < 1 || secs > 60))
      next.seconds = 'Enter 1 to 60 seconds, or leave empty for the default.';
    const seedValue = seed.trim() ? parseWholeNumber(seed) : null;
    if (seed.trim() && (seedValue === null || seedValue < 0)) next.seed = 'Enter 0 or more.';
    const given = [maxCandidates, seconds, seed].filter((v) => v.trim()).length;
    if (given > 0 && given < 3)
      next.searchSettings =
        'Give all three search settings, or leave all three empty for the default.';
    setErrors(next);
    if (Object.keys(next).length > 0) return;
    const searchSettings =
      candidates !== null && secs !== null && seedValue !== null
        ? { maxCandidates: candidates, timeLimitMs: secs * 1000, seed: seedValue }
        : undefined;
    void generate
      .submit({
        path: { id: spec.id },
        body: {
          dryRun,
          ...(replaceUnpublished ? { replaceUnpublished } : {}),
          ...(searchSettings ? { searchSettings } : {}),
          ...(draftName.trim() ? { draftName: draftName.trim() } : {}),
        },
      })
      .catch(() => undefined);
  };

  return (
    <section className="panel" aria-labelledby="generate-title">
      <h3 id="generate-title">Generate a proposal</h3>
      <form
        className="form"
        noValidate
        aria-label="Generate fixtures"
        onSubmit={(event) => {
          event.preventDefault();
          submit();
        }}
      >
        <div className="field-grid">
          <NumberField
            label="Candidate limit"
            value={maxCandidates}
            onChange={setMaxCandidates}
            hint="Leave the three settings empty for the service default."
            error={errors.maxCandidates ?? apiErrors['searchSettings.maxCandidates']}
          />
          <NumberField
            label="Time limit (seconds)"
            value={seconds}
            onChange={setSeconds}
            hint="1 to 60 seconds."
            error={errors.seconds ?? apiErrors['searchSettings.timeLimitMs']}
          />
          <NumberField
            label="Seed"
            value={seed}
            onChange={setSeed}
            hint="The same seed and input give the same proposal."
            error={errors.seed}
          />
          <TextField label="Draft name" value={draftName} onChange={setDraftName} />
        </div>
        {errors.searchSettings ? (
          <p className="error-text" role="alert">
            {errors.searchSettings}
          </p>
        ) : null}
        <CheckboxField
          label="Check only (record the run; create no fixtures or schedule draft)"
          checked={dryRun}
          onChange={setDryRun}
        />
        <div className="actions">
          <CommandButton type="submit" busy={generate.isProcessing}>
            {dryRun ? 'Run a check' : 'Generate fixtures and a draft'}
          </CommandButton>
        </div>
        {generate.isProcessing ? (
          <p role="status" aria-busy="true">
            Searching for a proposal: up to {limitText}.
          </p>
        ) : null}
        {hasGames(generate.error) ? null : (
          <CommandError
            error={generate.error}
            onRetry={() => void generate.resend().catch(() => undefined)}
          />
        )}
        <DivisionHasGames
          spec={spec}
          error={generate.error}
          busy={generate.isProcessing}
          onReplace={() => submit(true)}
        />
        <MatchTheTeams spec={spec} error={generate.error} onFixed={() => generate.reset()} />
      </form>
      {generate.status === 'success' && generate.data ? (
        <>
          <p role="status">
            Run recorded. <Link to={`/leagues/solver-runs/${generate.data.id}`}>Open this run</Link>
          </p>
          <SolverRunView run={generate.data} entries={entries} timeZone={zone} />
        </>
      ) : null}
    </section>
  );
}

/**
 * What a run created, from what the API recorded (SPK-FIX-004, SPK-FIX-005): a check creates
 * nothing; a generation creates fixtures and a schedule draft only when its proposal met every
 * hard constraint, so an infeasible run or one that found nothing within the limit says so.
 */
export function runProduct(run: Schema<'SolverRun'>): string {
  if (run.dryRun) return 'Check only: no fixtures or draft created';
  const fixtures = run.fixtureIds.length;
  const count = `${fixtures} ${fixtures === 1 ? 'fixture' : 'fixtures'}`;
  if (run.scheduleDraftId !== null) return `Created ${count} in a schedule draft`;
  if (fixtures > 0) return `Created ${count}; no schedule draft (no game had a time and resource)`;
  return 'No fixtures or draft created';
}

/** Earlier runs of the specification, newest first (CMP-05, SPK-FIX-004, SPK-AT-011). */
function EarlierRuns({ specificationId }: { specificationId: string }) {
  const runs = useApiPages({
    path: '/fixture-specifications/{id}/solver-runs',
    request: { path: { id: specificationId }, query: { limit: 20 } },
  });
  return (
    <section className="panel" aria-labelledby="earlier-runs-title">
      <h3 id="earlier-runs-title">Earlier runs</h3>
      <QueryBoundary
        query={runs}
        label="earlier runs"
        isEmpty={(items) => items.length === 0}
        empty={{
          title: 'No runs yet',
          description: 'Each check or generation from this specification is recorded here.',
        }}
      >
        {(items) => (
          <ul className="list" aria-label="Earlier runs">
            {items.map((run) => {
              const outcome = SOLVER_OUTCOME[run.outcome];
              return (
                <li key={run.id}>
                  <div className="row-text">
                    <Link className="row-title" to={`/leagues/solver-runs/${run.id}`}>
                      Run {shortRef(run.id)}, {formatInstant(run.finishedAt)}
                    </Link>
                    <StatusBadge tone={outcome.tone} label={outcome.label} />
                    <span className="caption">
                      {runProduct(run)} · search stopped because{' '}
                      {SOLVER_STOPPED_BY[run.explanation.stoppedBy]} ·{' '}
                      {run.explanation.candidatesTried} candidates tried
                    </span>
                    <span className="caption">{outcome.explanation}</span>
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </QueryBoundary>
      <LoadMore pages={runs} label="runs" />
    </section>
  );
}

/** CMP-12: change the saved specification from its current values, with `expectedRevision`. */
function ChangeSpecification({ spec }: { spec: Specification }) {
  const [open, setOpen] = useState(false);
  const [saved, setSaved] = useState<number | null>(null);
  const division = useApiQuery({
    path: '/divisions/{id}',
    request: { path: { id: spec.divisionId } },
    enabled: open,
  });
  const season = useApiQuery({
    path: '/seasons/{id}',
    request: { path: { id: spec.seasonId } },
    enabled: open,
  });
  return (
    <section className="panel" aria-labelledby="change-specification-title">
      <h3 id="change-specification-title">Change this specification</h3>
      <p className="caption">
        Earlier runs keep the input they ran with. A change is refused while a schedule draft
        generated from this specification is open.
      </p>
      {saved !== null && !open ? (
        <SuccessNote>{`Specification saved (revision ${saved})`}</SuccessNote>
      ) : null}
      {!open ? (
        <Button
          variant="secondary"
          onClick={() => {
            setSaved(null);
            setOpen(true);
          }}
        >
          Change the specification
        </Button>
      ) : division.data && season.data ? (
        <SpecificationForm
          key={spec.revision}
          division={division.data}
          season={season.data}
          existing={spec}
          onSaved={(next) => {
            setSaved(next.revision);
            setOpen(false);
          }}
          onCancel={() => setOpen(false)}
        />
      ) : division.error || season.error ? (
        <CommandError
          error={division.error ?? season.error}
          onRetry={() => {
            void division.refetch();
            void season.refetch();
          }}
        />
      ) : (
        <p aria-busy="true">Loading the division and season…</p>
      )}
    </section>
  );
}

export function FixtureSpecificationScreen() {
  const { specificationId = '' } = useParams();
  const spec = useApiQuery({
    path: '/fixture-specifications/{id}',
    request: { path: { id: specificationId } },
  });
  const { byId } = useSeasonEntries(spec.data?.seasonId);
  return (
    <section aria-labelledby="specification-title" className="compete">
      <span className="eyebrow">Compete · Leagues · Fixture generation</span>
      <h2 id="specification-title">{spec.data?.name ?? 'Fixture specification'}</h2>
      <LeaguesNav />
      <QueryBoundary
        query={spec}
        label="the specification"
        empty={{ title: '', description: '' }}
        unavailableOffline={['generating fixtures']}
      >
        {(data) => (
          <>
            <p>
              <Link to={`/leagues/seasons/${data.seasonId}/fixtures`}>Season fixtures</Link>
            </p>
            <SpecificationSummary spec={data} entries={byId} />
            <ChangeSpecification spec={data} />
            <GenerateForm spec={data} entries={byId} />
            <EarlierRuns specificationId={data.id} />
          </>
        )}
      </QueryBoundary>
    </section>
  );
}

export function SolverRunScreen() {
  const { runId = '' } = useParams();
  const run = useApiQuery({ path: '/solver-runs/{id}', request: { path: { id: runId } } });
  const spec = useApiQuery({
    path: '/fixture-specifications/{id}',
    request: { path: { id: run.data?.specificationId ?? '' } },
    enabled: !!run.data,
  });
  const zone = useFacilityDirectory().timezone(spec.data?.facilityId);
  const { byId } = useSeasonEntries(spec.data?.seasonId);
  return (
    <section aria-labelledby="solver-run-title" className="compete">
      <span className="eyebrow">Compete · Leagues · Fixture generation</span>
      <h2 id="solver-run-title">Solver run</h2>
      <LeaguesNav />
      <QueryBoundary query={run} label="the solver run" empty={{ title: '', description: '' }}>
        {(data) => (
          <>
            <p>
              <Link to={`/leagues/fixture-specifications/${data.specificationId}`}>
                Back to the specification
              </Link>
            </p>
            <SolverRunView run={data} entries={byId} timeZone={zone} />
          </>
        )}
      </QueryBoundary>
    </section>
  );
}
