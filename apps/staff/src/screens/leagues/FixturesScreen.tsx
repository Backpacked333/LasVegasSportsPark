/**
 * SCR-S-10 Fixtures and match readiness, part 1: the fixtures of a season with their machine
 * state and derived readiness (SPK-READY-001, SPK-READY-002, SPK-READY-004, SPK-STAFF-002,
 * SPK-UX-008). The fixture state (`unscheduled`, `scheduled`, …) and readiness are shown apart: a
 * scheduled fixture may still be blocked. Readiness for the page comes from one season summary
 * read (`GET /v1/seasons/{id}/readiness`, CMP-01), never one read per row; until it answers, or
 * when it cannot, a row says unknown, never ready. Team names come with each fixture (CMP-01);
 * start times are in the division facility's time zone when known (SPK-SCHED-008). "Needs a date"
 * lists the unscheduled and postponed games (`needsDate`, SPK-FIX-002); the season's follow-up task
 * opens it with `?show=needs-date`. The games of one team open with `?team=`: the task about a team
 * that left the season leads there (SPK-UX-006, SPK-COMP-004). "Add a game" (`AddGameForm.tsx`) adds one by hand. Pages follow the API's cursor (§4.5).
 */
import type { Schema } from '@sportspark/api-client';
import { useState } from 'react';
import { Link, useParams, useSearchParams } from 'react-router';
import { usePermissions } from '../../api/permissions';
import { useApiQuery } from '../../api/useApiQuery';
import { useDivisionZones } from '../../features/competition/facilities';
import { SelectField } from '../../features/competition/fields';
import { formatInstant } from '../../features/competition/format';
import { FIXTURE_STATUS } from '../../features/competition/labels';
import { SeasonLinks } from '../../features/competition/nav';
import { CompeteHeader } from '../../features/competition/page';
import { SeasonEyebrow } from '../../features/competition/season-context';
import { Button } from '../../ui/Button';
import { QueryBoundary } from '../../ui/QueryBoundary';
import { StatusBadge } from '../../ui/StatusBadge';
import { AddGameForm } from './AddGameForm';
import {
  SeasonReadinessStatus,
  SummaryReadinessBadge,
  nothingToPrepare,
  useSeasonReadiness,
} from './Readiness';
import { Toolbar } from '../../ui/glass/GlassCard';

type FixtureStatus = Schema<'FixtureStatus'>;

const PAGE_SIZE = 25;
/** The filter for games without a date; the rest of the choices are the states themselves. */
const NEEDS_DATE = 'needs-date';
const STATUS_OPTIONS = [
  { value: NEEDS_DATE, label: 'Needs a date' },
  ...Object.entries(FIXTURE_STATUS).map(([value, badge]) => ({ value, label: badge.label })),
];

/** The season's games that still need a date. */
export const needsDatePath = (seasonId: string): string =>
  `/leagues/seasons/${seasonId}/fixtures?show=${NEEDS_DATE}`;

export function FixturesScreen() {
  const { seasonId = '' } = useParams();
  const [divisionId, setDivisionId] = useState('');
  const [params, setParams] = useSearchParams();
  const [status, setStatus] = useState(params.get('show') === NEEDS_DATE ? NEEDS_DATE : '');
  const teamEntryId = params.get('team');
  const [cursors, setCursors] = useState<string[]>([]);
  const cursor = cursors[cursors.length - 1];
  const divisions = useApiQuery({ path: '/divisions', request: { query: { seasonId } } });
  const zoneOf = useDivisionZones(divisions.data);
  const season = useApiQuery({ path: '/seasons/{id}', request: { path: { id: seasonId } } });
  const over = season.data?.status === 'completed' || season.data?.status === 'archived';
  const adds = usePermissions().isPermitted('competition.manage_fixtures') !== false && !over;
  const [adding, setAdding] = useState(false);
  const fixtures = useApiQuery({
    path: '/seasons/{id}/fixtures',
    request: {
      path: { id: seasonId },
      query: {
        limit: PAGE_SIZE,
        ...(cursor ? { cursor } : {}),
        ...(divisionId ? { divisionId } : {}),
        ...(teamEntryId ? { teamEntryId } : {}),
        ...(status === NEEDS_DATE
          ? { needsDate: 'true' as const }
          : status
            ? { status: status as FixtureStatus }
            : {}),
      },
    },
  });
  const matches = fixtures.data?.items.filter((f) => f.awayEntryId !== null);
  const readiness = useSeasonReadiness(seasonId, matches);
  const divisionName = new Map((divisions.data ?? []).map((d) => [d.id, d.name]));
  const ofTeam = fixtures.data?.items.find(
    (f) => f.homeEntryId === teamEntryId || f.awayEntryId === teamEntryId,
  );
  const teamName =
    ofTeam?.homeEntryId === teamEntryId ? ofTeam?.homeTeamName : ofTeam?.awayTeamName;

  return (
    <section aria-labelledby="fixtures-title" className="compete">
      <CompeteHeader
        eyebrow={<SeasonEyebrow seasonId={seasonId} />}
        title="Fixtures and readiness"
        titleId="fixtures-title"
        intro="A fixture's state and its readiness are shown apart: a scheduled game can still be blocked. Readiness is derived from rosters, fees and officials on every evaluation."
        actions={
          adds && !adding ? <Button onClick={() => setAdding(true)}>Add a game</Button> : null
        }
      />
      <SeasonLinks seasonId={seasonId} />
      {adding && adds && divisions.data ? (
        <AddGameForm
          seasonId={seasonId}
          divisions={divisions.data}
          divisionId={divisionId}
          onClose={() => setAdding(false)}
        />
      ) : null}
      <Toolbar>
        <SelectField
          label="Division"
          value={divisionId}
          onChange={(v) => {
            setDivisionId(v);
            setCursors([]);
          }}
          options={(divisions.data ?? []).map((d) => ({ value: d.id, label: d.name }))}
          placeholder="All divisions"
        />
        <SelectField
          label="Fixture state"
          value={status}
          onChange={(v) => {
            setStatus(v);
            setCursors([]);
            // The address keeps only the filter it can open with.
            setParams(
              {
                ...(v === NEEDS_DATE ? { show: NEEDS_DATE } : {}),
                ...(teamEntryId ? { team: teamEntryId } : {}),
              },
              { replace: true },
            );
          }}
          options={STATUS_OPTIONS}
          placeholder="All states"
        />
      </Toolbar>
      {teamEntryId ? (
        <div className="actions">
          <span>Only the games of {teamName ?? 'one team'}.</span>
          <Button
            variant="secondary"
            onClick={() => {
              setCursors([]);
              setParams(status === NEEDS_DATE ? { show: NEEDS_DATE } : {}, { replace: true });
            }}
          >
            Show all games
          </Button>
        </div>
      ) : null}
      <QueryBoundary
        query={fixtures}
        label="fixtures"
        isEmpty={(data) => data.items.length === 0 && cursors.length === 0}
        empty={
          status === NEEDS_DATE
            ? {
                title: 'Every game has a date',
                description: 'Postponed games and games without a time appear here.',
              }
            : teamEntryId
              ? { title: 'No games', description: 'This team has no such games in the season.' }
              : {
                  title: 'No fixtures',
                  description:
                    'Fixtures of this season appear here once created or generated from a division’s fixture specification.',
                }
        }
        unavailableOffline={['re-evaluating readiness']}
      >
        {(data) => (
          <>
            <SeasonReadinessStatus readiness={readiness} />
            <div className="table-scroll">
              <table className="data-table">
                <caption>Fixtures</caption>
                <thead>
                  <tr>
                    <th scope="col">Round</th>
                    <th scope="col">Match</th>
                    <th scope="col">Start</th>
                    <th scope="col">Fixture state</th>
                    <th scope="col">Readiness</th>
                  </tr>
                </thead>
                <tbody>
                  {data.items.map((fixture) => {
                    const state = FIXTURE_STATUS[fixture.status];
                    return (
                      <tr key={fixture.id}>
                        <td>{fixture.round ?? 'None'}</td>
                        <td>
                          <Link to={`/leagues/fixtures/${fixture.id}`}>
                            {fixture.homeTeamName} v {fixture.awayTeamName ?? 'bye'}
                          </Link>
                          {fixture.divisionId ? (
                            <span className="caption">
                              {' '}
                              · {divisionName.get(fixture.divisionId) ?? 'Division'}
                            </span>
                          ) : null}
                          {fixture.replayOfFixtureId ? (
                            <span className="caption"> · Replay</span>
                          ) : null}
                          {fixture.replayedByFixtureId ? (
                            <span className="caption"> · Played again</span>
                          ) : null}
                        </td>
                        <td>
                          {fixture.scheduledStart
                            ? formatInstant(fixture.scheduledStart, zoneOf(fixture.divisionId))
                            : 'No time yet'}
                        </td>
                        <td>
                          <StatusBadge tone={state.tone} label={state.label} />
                        </td>
                        <td>
                          {nothingToPrepare(fixture.status) ? (
                            <span className="caption">{nothingToPrepare(fixture.status)}</span>
                          ) : fixture.awayEntryId ? (
                            <SummaryReadinessBadge
                              fixtureId={fixture.id}
                              scheduled={fixture.scheduledStart !== null}
                              readiness={readiness}
                            />
                          ) : (
                            <span className="caption">Bye: no match to prepare</span>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
            <div className="actions">
              {cursors.length > 0 ? (
                <Button variant="secondary" onClick={() => setCursors((list) => list.slice(0, -1))}>
                  Previous page
                </Button>
              ) : null}
              {data.nextCursor ? (
                <Button
                  variant="secondary"
                  onClick={() => setCursors((list) => [...list, data.nextCursor as string])}
                >
                  Next page
                </Button>
              ) : null}
            </div>
          </>
        )}
      </QueryBoundary>
    </section>
  );
}
