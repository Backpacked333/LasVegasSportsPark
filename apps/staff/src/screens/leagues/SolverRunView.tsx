/**
 * SCR-S-09 solver run outcome (SPK-FIX-002 completeness, SPK-FIX-004 solver outcomes, SPK-FIX-005
 * drafts only, SPK-AT-010, SPK-AT-011). The outcome is the API's, in honest words: "feasible" never
 * reads as optimal, "no proposal within the limit" never reads as impossible, and the client never
 * upgrades or infers an outcome. The input snapshot (rule-set version, search settings, dry run) is
 * shown with the outcome. A partial result lists the remaining obligations with owner and deadline
 * (partial completion state); a proposal stays a scheduling draft until published elsewhere.
 * A run of a specification with compressed play (CMP-15) reports, per facility-local day, the
 * games proposed, the most games running at once and the official assignments they need.
 */
import type { Schema } from '@sportspark/api-client';
import { Link } from 'react-router';
import { formatDateOnly, formatInstant, shortRef } from '../../features/competition/format';
import {
  COMPLETENESS_ISSUE,
  FAIRNESS_PREFERENCE,
  SOLVER_OUTCOME,
  SOLVER_STOPPED_BY,
  humanizeCode,
} from '../../features/competition/labels';
import { useApiQuery } from '../../api/useApiQuery';
import { EntryName, RuleSetLabel } from '../../features/competition/names';
import { OperationStatus } from '../../features/competition/OperationStatus';
import { StatusBadge } from '../../ui/StatusBadge';

type SolverRun = Schema<'SolverRun'>;

/**
 * SPK-FIX-005: what became of the schedule draft the run made, read from the draft itself, since a
 * run is opened again long after its draft was published or discarded.
 */
function RunDraft({ draftId }: { draftId: string }) {
  const draft = useApiQuery({ path: '/schedule-drafts/{id}', request: { path: { id: draftId } } });
  const status = draft.data?.status;
  const link = (text: string) => <Link to={`/schedule/drafts/${draftId}`}>{text}</Link>;
  if (status === 'published') {
    return (
      <p>
        <StatusBadge tone="success" label="Published" /> The games were published from{' '}
        {link('this schedule draft')}.
      </p>
    );
  }
  if (status === 'discarded') {
    return (
      <p>
        <StatusBadge tone="neutral" label="Draft discarded" /> {link('The schedule draft')} of this
        run was discarded; its games were not published from it.
      </p>
    );
  }
  return (
    <p>
      {status ? <StatusBadge tone="pending" label="Draft, not published" /> : null} The games are in
      a schedule draft. {link('Review and publish the draft')}; current conflicts are checked again
      there.
    </p>
  );
}

export function SolverRunView({
  run,
  entries,
  timeZone,
}: {
  run: SolverRun;
  entries: ReadonlyMap<string, { teamId: string }>;
  /** The facility's zone: proposed games are shown in it (SPK-SCHED-008). */
  timeZone: string | null;
}) {
  const outcome = SOLVER_OUTCOME[run.outcome];
  const report = run.completenessReport;
  const explanation = run.explanation;
  const games = run.proposal?.games ?? [];
  return (
    <section className="panel" aria-labelledby={`run-${run.id}-title`}>
      <h3 id={`run-${run.id}-title`}>Solver run {shortRef(run.id)}</h3>
      <p>
        <StatusBadge tone={outcome.tone} label={outcome.label} />
      </p>
      <p>{outcome.explanation}</p>
      <p>{explanation.summary}</p>
      <dl className="facets" aria-label="Input snapshot and search">
        <div>
          <dt>Search stopped because</dt>
          <dd>{SOLVER_STOPPED_BY[explanation.stoppedBy]}</dd>
        </div>
        <div>
          <dt>Search limit</dt>
          <dd>
            {run.searchSettings.maxCandidates ?? 'default'} candidates or{' '}
            {run.searchSettings.timeLimitMs !== undefined
              ? `${run.searchSettings.timeLimitMs / 1000} seconds`
              : 'the default time'}
            ; seed {run.searchSettings.seed ?? 'default'}
          </dd>
        </div>
        <div>
          <dt>Candidates tried</dt>
          <dd>{explanation.candidatesTried}</dd>
        </div>
        {explanation.occupiedStartTimes !== undefined ? (
          <div>
            <dt>Start times already taken</dt>
            <dd>
              {explanation.occupiedStartTimes === 0
                ? 'None: the calendar was free'
                : `${explanation.occupiedStartTimes} left out (other bookings, games or closures)`}
            </dd>
          </div>
        ) : null}
        {explanation.plannedElsewhere && explanation.plannedElsewhere.length > 0 ? (
          <div>
            <dt>Start times other divisions plan to use</dt>
            <dd>
              <ul>
                {explanation.plannedElsewhere.map((d) => (
                  <li key={`${d.scheduleDraftId}-${d.divisionId}`}>
                    {d.divisionName}: {d.startTimes} left out for{' '}
                    <Link to={`/schedule/drafts/${d.scheduleDraftId}`}>
                      its unpublished schedule
                    </Link>
                  </li>
                ))}
              </ul>
            </dd>
          </div>
        ) : null}
        {explanation.teamRest ? (
          <div>
            <dt>Rest between a team&apos;s games</dt>
            <dd>
              {explanation.teamRest.applied} minutes
              {explanation.teamRest.specified < explanation.teamRest.applied
                ? ` (the plan asks for ${explanation.teamRest.specified}; the schedule accepts no less than ${explanation.teamRest.required})`
                : ''}
            </dd>
          </div>
        ) : null}
        <div>
          <dt>Rule-set version</dt>
          <dd>
            <RuleSetLabel ruleSetId={run.ruleSetId} />
          </dd>
        </div>
        <div>
          <dt>Run</dt>
          <dd>
            {formatInstant(run.startedAt, timeZone)}
            {run.dryRun ? ' (check only: no fixtures or draft created)' : ''}
          </dd>
        </div>
      </dl>

      <section aria-labelledby={`run-${run.id}-completeness`}>
        <h4 id={`run-${run.id}-completeness`}>Season completeness</h4>
        <p>
          <StatusBadge
            tone={report.complete ? 'success' : 'warning'}
            label={report.complete ? 'Complete season' : 'Incomplete season'}
          />{' '}
          {report.proposedGames} of {report.expectedGames} games proposed, {report.scheduledGames}{' '}
          with a time and resource.
        </p>
        {report.byes.length > 0 ? (
          <ul aria-label="Byes per team">
            {report.byes.map((bye) => (
              <li key={bye.teamEntryId}>
                <EntryName entryId={bye.teamEntryId} teamIdOf={entries} />: {bye.count}{' '}
                {bye.count === 1 ? 'bye' : 'byes'}
              </li>
            ))}
          </ul>
        ) : null}
        {report.issues.length > 0 ? (
          <ul className="list" aria-label="Completeness problems">
            {report.issues.map((issue, index) => (
              <li key={`${issue.code}-${index}`}>
                <div className="row-text">
                  <StatusBadge tone="danger" label={COMPLETENESS_ISSUE[issue.code]} />
                  <span>{issue.message}</span>
                </div>
              </li>
            ))}
          </ul>
        ) : null}
        {report.remainingObligations.length > 0 ? (
          <div role="group" aria-label="Remaining obligations">
            <p>
              <StatusBadge tone="warning" label="Partial season: obligations remain" />
            </p>
            <ul className="list">
              {report.remainingObligations.map((obligation, index) => (
                <li key={`${obligation.code}-${index}`}>
                  <div className="row-text">
                    <span>{obligation.message}</span>
                    <span className="caption">
                      Owner: {humanizeCode(obligation.owner)} · Deadline:{' '}
                      {obligation.deadline
                        ? formatInstant(obligation.deadline, timeZone)
                        : 'none recorded'}
                    </span>
                  </div>
                </li>
              ))}
            </ul>
          </div>
        ) : null}
      </section>

      <section aria-labelledby={`run-${run.id}-constraints`}>
        <h4 id={`run-${run.id}-constraints`}>Constraints and preferences</h4>
        {explanation.hardViolations.length > 0 ? (
          <ul className="list" aria-label="Hard constraint violations">
            {explanation.hardViolations.map((v, index) => (
              <li key={`${v.constraint}-${index}`}>
                <div className="row-text">
                  <StatusBadge
                    tone="danger"
                    label={`${v.hard ? 'Hard constraint' : 'Preference'}: ${humanizeCode(v.constraint)}`}
                  />
                  <span>{v.message}</span>
                </div>
              </li>
            ))}
          </ul>
        ) : run.proposal !== null &&
          (run.outcome === 'feasible' || run.outcome === 'proven_optimal') ? (
          <p>No hard constraint is violated by this proposal.</p>
        ) : (
          <p>No proposal to check against the constraints.</p>
        )}
        {explanation.preferenceScores.length > 0 ? (
          <div className="table-scroll">
            <table className="data-table">
              <caption>Preference scores (total penalty {explanation.totalPenalty})</caption>
              <thead>
                <tr>
                  <th scope="col">Preference</th>
                  <th scope="col">Kind</th>
                  <th scope="col">Weight</th>
                  <th scope="col">Penalty</th>
                  <th scope="col">Explanation</th>
                </tr>
              </thead>
              <tbody>
                {explanation.preferenceScores.map((score, index) => (
                  <tr key={`${score.kind}-${index}`}>
                    <td>{FAIRNESS_PREFERENCE[score.kind]}</td>
                    <td>{score.hard ? 'Hard constraint' : 'Preference'}</td>
                    <td>{score.weight}</td>
                    <td>{score.penalty}</td>
                    <td>{score.explanation}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : null}
      </section>

      {explanation.dailyDemand && explanation.dailyDemand.length > 0 ? (
        <div className="table-scroll">
          <table className="data-table">
            <caption>Demand per facility-local day</caption>
            <thead>
              <tr>
                <th scope="col">Day</th>
                <th scope="col">Games</th>
                <th scope="col">Most games at once</th>
                <th scope="col">Official assignments</th>
                <th scope="col">Most officials at once</th>
              </tr>
            </thead>
            <tbody>
              {explanation.dailyDemand.map((day) => (
                <tr key={day.date}>
                  <td>{formatDateOnly(day.date)}</td>
                  <td>{day.games}</td>
                  <td>{day.peakConcurrentGames}</td>
                  <td>{day.officialAssignments ?? 'Officials per game not stated'}</td>
                  <td>{day.peakConcurrentOfficials ?? 'Not stated'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : null}

      {games.length > 0 ? (
        <div className="table-scroll">
          <table className="data-table">
            <caption>Proposed games ({games.length})</caption>
            <thead>
              <tr>
                <th scope="col">Round</th>
                <th scope="col">Home</th>
                <th scope="col">Away</th>
                <th scope="col">Start</th>
              </tr>
            </thead>
            <tbody>
              {games.map((game) => (
                <tr key={game.key}>
                  <td>{game.round}</td>
                  <td>
                    <EntryName entryId={game.homeEntryId} teamIdOf={entries} />
                  </td>
                  <td>
                    {game.awayEntryId ? (
                      <EntryName entryId={game.awayEntryId} teamIdOf={entries} />
                    ) : (
                      'Bye'
                    )}
                  </td>
                  <td>
                    {game.scheduledStart
                      ? formatInstant(game.scheduledStart, timeZone)
                      : 'No time found'}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <p>No proposal: nothing was created.</p>
      )}

      {run.scheduleDraftId ? <RunDraft draftId={run.scheduleDraftId} /> : null}
      {run.fixtureIds.length > 0 ? (
        <p>
          {run.fixtureIds.length === 1 ? '1 game was' : `${run.fixtureIds.length} games were`} added
          to the season.
        </p>
      ) : null}
      <OperationStatus operationId={run.operationId} />
    </section>
  );
}
