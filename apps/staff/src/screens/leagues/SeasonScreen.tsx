/**
 * SCR-S-08 Competition, season and division setup, part 3: one season, its lifecycle and rule-set
 * version, and its divisions with documented criteria (SPK-COMP-001, SPK-COMP-003, SPK-UX-008).
 * The season's details (`SeasonForm.tsx`) and each division (`DivisionForm.tsx`) can be corrected
 * where they are shown. Season moves follow SeasonMachine with `expectedRevision` (§4.9). Division criteria are the
 * documented fields of SPK-COMP-003 (age band, level, category, format; location; capacity); which
 * combinations are approved is pending DEC-048, so nothing is preset. Capacity cannot drop below
 * the entries already placed: the API refuses it and the answer is shown with its code.
 */
import type { Schema } from '@sportspark/api-client';
import { useState } from 'react';
import { Link, useParams, useSearchParams } from 'react-router';
import { usePermissions } from '../../api/permissions';
import { useApiCommand } from '../../api/useApiCommand';
import { useApiQuery } from '../../api/useApiQuery';
import { CommandButton } from '../../features/competition/CommandButton';
import { CommandError } from '../../features/competition/CommandError';
import {
  ConfirmMove,
  keys,
  PendingNote,
  SuccessNote,
  useRefetch,
} from '../../features/competition/feedback';
import { useFacilityDirectory, useSeasonClock } from '../../features/competition/facilities';
import { formatDateOnly, formatInstant } from '../../features/competition/format';
import {
  COMPETITION_KIND,
  IRREVERSIBLE_MOVES,
  SEASON_STATUS,
  SEASON_TRANSITIONS,
  SPORT_FORMAT,
} from '../../features/competition/labels';
import { SeasonLinks } from '../../features/competition/nav';
import { Chip, CompeteHeader, localDay, seasonProgress } from '../../features/competition/page';
import { RuleSetLabel } from '../../features/competition/names';
import { PENDING } from '../../features/competition/pending';
import { useMayManageCompetitions } from '../../features/competition/permissions';
import { Button } from '../../ui/Button';
import { QueryBoundary } from '../../ui/QueryBoundary';
import { StatusBadge, plainWords } from '../../ui/StatusBadge';
import { Icon } from '../../ui/Icon';
import { CardHead } from '../../ui/Page';
import { useNow } from '../../providers/AppProviders';
import { CREATE_ENTRY_ACTION } from '../teams/AddTeamForm';
import { DivisionForm } from './DivisionForm';
import { NeedsYourCall } from './NeedsYourCall';
import { MessageScheduleLink } from '../communications/sequences/MessageScheduleLink';
import { SeasonForm } from './SeasonForm';
import { GameReadinessCard, SeasonStandingsCard } from './SeasonHome';
import { SeasonRegistrationCard } from './SeasonRegistration';

type Season = Schema<'Season'>;
type Division = Schema<'Division'>;

const GAME_COUNT_LIMIT = 100;

/**
 * SPK-FIX-002: what the season still owes when it is completed: games on the calendar without a
 * result, and games without a date. Null while nothing is owed or the reads did not answer.
 */
function useUnplayedGames(seasonId: string, enabled: boolean): string | null {
  const read = (query: { status: 'scheduled' } | { needsDate: 'true' }) => ({
    path: '/seasons/{id}/fixtures' as const,
    request: { path: { id: seasonId }, query: { ...query, limit: GAME_COUNT_LIMIT } },
    enabled,
  });
  const scheduled = useApiQuery(read({ status: 'scheduled' }));
  const undated = useApiQuery(read({ needsDate: 'true' }));
  const count = (
    read: { items: unknown[]; nextCursor: string | null } | undefined,
    what: string,
  ) =>
    read && read.items.length > 0
      ? `${read.nextCursor ? 'More than ' : ''}${read.items.length} ${
          read.items.length === 1 ? 'game has' : 'games have'
        } no ${what}.`
      : null;
  const parts = [count(scheduled.data, 'official result'), count(undated.data, 'date')];
  return parts.filter((part) => part !== null).join(' ') || null;
}

function SeasonLifecycle({ season }: { season: Season }) {
  const update = useApiCommand('patch', '/seasons/{id}', {
    invalidate: keys('/seasons', '/seasons/{id}'),
  });
  const reload = useRefetch(['/seasons/{id}']);
  const [pending, setPending] = useState<Season['status'] | null>(null);
  const [confirming, setConfirming] = useState<Season['status'] | null>(null);
  const [reason, setReason] = useState('');
  const move = (to: Season['status'], why?: string) => {
    setPending(to);
    void update
      .submit({
        path: { id: season.id },
        body: { expectedRevision: season.revision, status: to, ...(why ? { reason: why } : {}) },
      })
      .then(() => {
        setConfirming(null);
        setReason('');
      })
      .catch(() => undefined);
  };
  const unplayed = useUnplayedGames(season.id, confirming === 'completed');
  const transitions = SEASON_TRANSITIONS[season.status];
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
          consequence={[IRREVERSIBLE_MOVES[confirming], confirming === 'completed' && unplayed]
            .filter(Boolean)
            .join(' ')}
          reason={reason}
          onReason={setReason}
          busy={update.isProcessing}
          onConfirm={() => move(confirming, reason.trim() || undefined)}
          onCancel={() => setConfirming(null)}
        />
      ) : null}
      {update.status === 'success' && update.data ? (
        <SuccessNote>{`Season ${plainWords(update.data.status)}`}</SuccessNote>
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

export function describeCriteria(criteria: Division['criteria']): string {
  const parts: string[] = [];
  const band = criteria.ageBand;
  if (band && (band.minAge !== null || band.maxAge !== null)) {
    if (band.minAge !== null && band.maxAge !== null)
      parts.push(`Ages ${band.minAge} to ${band.maxAge}`);
    else if (band.minAge !== null) parts.push(`Ages ${band.minAge} and over`);
    else parts.push(`Ages up to ${band.maxAge}`);
  }
  if (criteria.level) parts.push(`Level: ${criteria.level}`);
  if (criteria.category) parts.push(`Category: ${criteria.category}`);
  if (criteria.format) parts.push(`Format: ${criteria.format}`);
  return parts.length > 0 ? parts.join(' · ') : 'No documented criteria';
}

/** Whether the season's competition is public now; false while unknown or the pages are off. */
function useIsPublic(competitionId: string): boolean {
  const pagesOn = usePermissions().isCapabilityEnabled('public_schedule') === true;
  const publication = useApiQuery({
    path: '/competitions/{id}/publication',
    request: { path: { id: competitionId } },
    enabled: pagesOn,
  });
  return publication.data?.visibility === 'public';
}

function Divisions({ season, editing: opened }: { season: Season; editing: string | null }) {
  const divisions = useApiQuery({
    path: '/divisions',
    request: { query: { seasonId: season.id } },
  });
  const isPublic = useIsPublic(season.competitionId);
  const entersTeams = usePermissions().isPermitted(CREATE_ENTRY_ACTION) !== false;
  // The API adds no division to a season that is over, and an archived one stays as it is.
  const adds = season.status !== 'completed' && season.status !== 'archived';
  const manages = useMayManageCompetitions();
  const corrects = manages && season.status !== 'archived';
  const [creating, setCreating] = useState(false);
  const [editing, setEditing] = useState<string | null>(opened);
  const [saved, setSaved] = useState<string | null>(null);
  const facilities = useFacilityDirectory();
  return (
    <section className="card card-flush" aria-labelledby="divisions-title">
      <CardHead
        aside={
          adds ? (
            <span className="actions-row">
              {entersTeams ? (
                <Link
                  className="button button-secondary button-sm"
                  to={`/teams/seasons/${season.id}/entries?add=team`}
                >
                  Add a team
                </Link>
              ) : null}
              {manages ? (
                <Button
                  variant="secondary"
                  className="button-sm"
                  aria-expanded={creating}
                  onClick={() => setCreating((open) => !open)}
                >
                  {creating ? 'Close the new division form' : 'New division'}
                </Button>
              ) : null}
            </span>
          ) : null
        }
      >
        <h3 id="divisions-title">Divisions</h3>
      </CardHead>
      <div className="card-body">
        <PendingNote decision={PENDING.divisionCombinations} />
        {creating && adds ? <DivisionForm season={season} isPublic={isPublic} /> : null}
        {saved ? <SuccessNote>{`${saved} saved`}</SuccessNote> : null}
        <QueryBoundary
          query={divisions}
          label="divisions"
          isEmpty={(data) => data.length === 0}
          empty={{
            title: 'No divisions',
            description: manages
              ? 'Divisions of this season appear here. Use "New division" to add one.'
              : 'Divisions of this season appear here once a league manager adds one.',
          }}
          unavailableOffline={['creating divisions', 'generating fixtures']}
        >
          {(data) => (
            <ul className="list division-list" aria-label="Divisions">
              {data.map((division) => (
                <li key={division.id}>
                  <div className="row-text">
                    <span className="row-title">{division.name}</span>
                    <span className="caption">{describeCriteria(division.criteria)}</span>
                    <span className="division-fill">
                      {division.capacityTeamEntries !== null ? (
                        <span className="season-bar" aria-hidden="true">
                          <span
                            style={{
                              width: `${Math.min(
                                100,
                                Math.round(
                                  (division.entryCount /
                                    Math.max(1, division.capacityTeamEntries)) *
                                    100,
                                ),
                              )}%`,
                            }}
                          />
                        </span>
                      ) : null}
                      <span>
                        Teams placed: {division.entryCount}
                        {division.capacityTeamEntries !== null
                          ? ` of ${division.capacityTeamEntries}`
                          : ' (no division limit)'}
                        {division.facilityId ? ` · ${facilities.name(division.facilityId)}` : ''}
                      </span>
                    </span>
                  </div>
                  <div className="actions-row">
                    <Link
                      className="button button-secondary button-sm"
                      to={`/leagues/divisions/${division.id}/fixture-generation`}
                    >
                      <Icon name="autorenew" size={16} />
                      Generate fixtures for {division.name}
                    </Link>
                    <Link
                      className="button button-secondary button-sm"
                      to={`/leagues/divisions/${division.id}/pools`}
                    >
                      Tournament pools of {division.name}
                    </Link>
                    {corrects ? (
                      <Button
                        variant="secondary"
                        className="button-sm"
                        aria-expanded={editing === division.id}
                        onClick={() => {
                          setSaved(null);
                          setEditing((open) => (open === division.id ? null : division.id));
                        }}
                      >
                        Edit {division.name}
                      </Button>
                    ) : null}
                  </div>
                  {corrects && editing === division.id ? (
                    <DivisionForm
                      key={division.revision}
                      season={season}
                      division={division}
                      isPublic={isPublic}
                      takeFocus={opened === division.id}
                      onSaved={(changed) => {
                        setEditing(null);
                        setSaved(changed.name);
                      }}
                      onClose={() => setEditing(null)}
                    />
                  ) : null}
                </li>
              ))}
            </ul>
          )}
        </QueryBoundary>
      </div>
    </section>
  );
}

function SeasonEyebrowText({ competitionId }: { competitionId: string }) {
  const competition = useApiQuery({
    path: '/competitions/{id}',
    request: { path: { id: competitionId } },
    staleTime: 5 * 60_000,
  });
  const c = competition.data;
  return (
    <>
      {c
        ? `${COMPETITION_KIND[c.kind]} · ${SPORT_FORMAT[c.sportFormat]} · ${c.name}`
        : 'Compete · Season'}
    </>
  );
}

/** When registration opens and closes, in the clock the form reads it in (SPK-SCHED-008). */
function RegistrationWindow({ season }: { season: Season }) {
  const clock = useSeasonClock(season.id);
  const { registrationOpensAt: opens, registrationClosesAt: closes } = season;
  if (!opens && !closes) return 'No registration window set';
  if (!clock.settled) return 'Finding the facility’s time zone.';
  return `${formatInstant(opens, clock.zone)} to ${formatInstant(closes, clock.zone)}`;
}

/** Correcting the season's own details; the format decides which rule sets are offered. */
function SeasonCorrection({ season, opened }: { season: Season; opened: boolean }) {
  const competition = useApiQuery({
    path: '/competitions/{id}',
    request: { path: { id: season.competitionId } },
    staleTime: 5 * 60_000,
  });
  const [editing, setEditing] = useState(opened);
  const [saved, setSaved] = useState(false);
  if (season.status === 'archived' || !competition.data) return null;
  return editing ? (
    <SeasonForm
      key={season.revision}
      competition={competition.data}
      season={season}
      onSaved={() => {
        setEditing(false);
        setSaved(true);
      }}
      onClose={() => setEditing(false)}
    />
  ) : (
    <div className="actions">
      <Button
        variant="secondary"
        onClick={() => {
          setSaved(false);
          setEditing(true);
        }}
      >
        Edit season details
      </Button>
      {saved ? <SuccessNote>Season saved</SuccessNote> : null}
    </div>
  );
}

export function SeasonScreen() {
  const { seasonId = '' } = useParams();
  const manages = useMayManageCompetitions();
  // `?edit=season` or `?edit=<division>` opens that form: the reasons under Public pages link here.
  const [params] = useSearchParams();
  const edit = params.get('edit');
  const now = useNow(60_000);
  const season = useApiQuery({ path: '/seasons/{id}', request: { path: { id: seasonId } } });
  // The same read as the divisions card (one request): divisions feed the chips, the standings
  // picker and the facility time zones of the readiness card.
  const divisions = useApiQuery({
    path: '/divisions',
    request: { query: { seasonId } },
    enabled: !!season.data,
  });
  const data = season.data;
  const progress = data ? seasonProgress(data, localDay(now)) : null;
  const badge = data ? SEASON_STATUS[data.status] : null;
  const teams = (divisions.data ?? []).reduce((sum, d) => sum + d.entryCount, 0);
  return (
    <section aria-labelledby="season-title" className="compete">
      <CompeteHeader
        eyebrow={
          data ? <SeasonEyebrowText competitionId={data.competitionId} /> : 'Compete · Season'
        }
        title={data?.name ?? 'Season'}
        titleId="season-title"
        titleClassName="season-title"
        chips={
          data && badge ? (
            <>
              <StatusBadge tone={badge.tone} label={`Season ${badge.label}`} />
              {progress ? <Chip icon="calendar_month">{progress.label}</Chip> : null}
              {divisions.data ? (
                <Chip icon="groups">
                  {divisions.data.length} {divisions.data.length === 1 ? 'division' : 'divisions'} ·{' '}
                  {teams} {teams === 1 ? 'team' : 'teams'} placed
                </Chip>
              ) : null}
            </>
          ) : null
        }
        actions={
          data ? (
            <>
              <Link
                className="button button-secondary"
                to={`/leagues/seasons/${seasonId}/fixtures`}
              >
                <Icon name="event" size={18} />
                Fixtures and readiness
              </Link>
              <Link className="button button-primary" to="/leagues/results-review">
                Review results
              </Link>
            </>
          ) : null
        }
      />
      <SeasonLinks seasonId={seasonId} />
      <MessageScheduleLink subject="season" id={seasonId} />
      <QueryBoundary
        query={season}
        label="the season"
        empty={{ title: '', description: '' }}
        unavailableOffline={['changing the season', 'creating divisions']}
      >
        {(data) => (
          <div className="season-grid">
            <div className="season-main">
              <SeasonStandingsCard
                seasonId={data.id}
                ruleSetId={data.ruleSetId}
                divisions={divisions.data ?? (divisions.error ? [] : undefined)}
              />
              <GameReadinessCard seasonId={data.id} divisions={divisions.data} />
              <Divisions season={data} editing={edit === 'season' ? null : edit} />
            </div>
            <aside className="season-side" aria-label="Season decisions and details">
              <NeedsYourCall seasonId={data.id} />
              <SeasonRegistrationCard season={data} />
              <section className="card" aria-labelledby="season-details-title">
                <h3 id="season-details-title">Season details</h3>
                <dl className="facets" aria-label="Season details">
                  <div>
                    <dt>Status</dt>
                    <dd>
                      <StatusBadge
                        tone={SEASON_STATUS[data.status].tone}
                        label={`Season ${SEASON_STATUS[data.status].label}`}
                      />
                    </dd>
                  </div>
                  <div>
                    <dt>Dates</dt>
                    <dd>
                      {formatDateOnly(data.startsOn)} to {formatDateOnly(data.endsOn)}
                    </dd>
                  </div>
                  <div>
                    <dt>Rule set</dt>
                    <dd>
                      <RuleSetLabel ruleSetId={data.ruleSetId} />
                    </dd>
                  </div>
                  <div>
                    <dt>Registration</dt>
                    <dd>
                      <RegistrationWindow season={data} />
                    </dd>
                  </div>
                </dl>
                <p className="caption">
                  The rule set can change only while the season is a draft. Renewal creates new
                  season records and never rewrites this one.
                </p>
                {manages ? (
                  <>
                    <SeasonCorrection season={data} opened={edit === 'season'} />
                    <SeasonLifecycle season={data} />
                  </>
                ) : null}
              </section>
            </aside>
          </div>
        )}
      </QueryBoundary>
    </section>
  );
}
