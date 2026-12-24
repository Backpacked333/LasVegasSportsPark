/**
 * Today's lists for paper (§4.15, SPK-ENTRY-001, SPK-ENTRY-004, §4.14): with the Wi-Fi down the
 * desk can only open families it already opened, so it prints the day before the doors open. One
 * sheet per session or league game of the day (`GET /v1/attendance/day-sheet`, one audited read
 * each): who is expected, whom to phone, whether there is a care note, and boxes for the times in
 * and out. A game's sheet has a table per team and says whose form is missing and who may not play,
 * never which form or why (SPK-DISC-004).
 *
 * A birth date and the text of a care note are never on it, and it says it must be destroyed at the
 * end of the day. The box for who collected a child is there only while the organization checks
 * pickup (DEC-075).
 */
import type { Schema } from '@sportspark/api-client';
import { useCallback, useEffect, useState } from 'react';
import { useApiQuery } from '../../api/useApiQuery';
import { LoadingFacilities } from '../../features/operations/LoadingFacilities';
import { ARRIVAL_TABS, AreaTabs } from '../../features/operations/AreaTabs';
import { useOperatingFacility } from '../../features/operations/context';
import { ChooseFacility } from '../../features/operations/feedback';
import { formatClock, formatInstant } from '../../features/operations/format';
import { useTodayGames, type Game } from '../../features/operations/games';
import {
  sessionTitle,
  useTodaySessions,
  type FacilitySession,
} from '../../features/operations/sessions';
import { useSupervisedPickup } from '../../features/operations/supervised-pickup';
import { useNow } from '../../providers/AppProviders';
import { Button } from '../../ui/Button';
import { Icon } from '../../ui/Icon';
import { LoadMore } from '../../ui/LoadMore';
import { PageHeader } from '../../ui/Page';
import { QueryBoundary } from '../../ui/QueryBoundary';
import { StateView } from '../../ui/StateView';
import { sessionPlace } from './SessionsNow';
import './arrival.css';

type DaySheet = Schema<'SessionDaySheet'>;

/** A session or a league game of the day, as something to print. */
interface Printable {
  id: string;
  query: { offeringId: string; sessionId: string } | { eventId: string };
  title: string;
  start: string;
  end: string;
  timezone: string | null;
  place: string;
}

const ofSession = (s: FacilitySession): Printable => ({
  id: s.sessionId,
  query: { offeringId: s.offeringId, sessionId: s.sessionId },
  title: sessionTitle(s),
  start: s.scheduledStart,
  end: s.scheduledEnd,
  timezone: s.timezone,
  place: sessionPlace(s) ?? '',
});

const ofGame = (g: Game, place: string): Printable => ({
  id: g.id,
  query: { eventId: g.id },
  title: g.title,
  start: g.scheduledStart,
  end: g.scheduledEnd,
  timezone: g.timezone,
  place,
});

/** Blank lines at the end of each sheet, for somebody who is not on it. */
const SPARE_ROWS = 3;

export function PrintSheetsScreen() {
  const facility = useOperatingFacility();
  return (
    <section aria-labelledby="print-title" className="ops-screen">
      <div className="no-print">
        <PageHeader
          eyebrow="Operate · Arrival and attendance"
          title="Print today's lists"
          titleId="print-title"
        />
        <AreaTabs label="Arrival and attendance screens" tabs={ARRIVAL_TABS} />
      </div>
      {facility.facilityId && facility.zoneSettled ? (
        <DayLists
          facilityId={facility.facilityId}
          facilityName={facility.name}
          timezone={facility.timezone}
          window={facility.window}
        />
      ) : facility.loading || facility.facilityId ? (
        <LoadingFacilities />
      ) : (
        <ChooseFacility purpose="print today's lists" />
      )}
    </section>
  );
}

function DayLists({
  facilityId,
  facilityName,
  timezone,
  window: day,
}: {
  facilityId: string;
  facilityName: string | null;
  timezone: string | null;
  window: { start: string; end: string } | null;
}) {
  const sessions = useTodaySessions({ facilityId, window: day });
  const { events, games, placeOf } = useTodayGames({ facilityId, window: day });
  const now = useNow(60_000);
  const [left, setLeft] = useState<Record<string, boolean>>({});
  /** Per session or game: its list was read, or could not be. */
  const [ready, setReady] = useState<Record<string, boolean>>({});
  const settle = useCallback(
    (id: string, ok: boolean) =>
      setReady((prev) => (prev[id] === ok ? prev : { ...prev, [id]: ok })),
    [],
  );
  const byStart = (a: Printable, b: Printable) => a.start.localeCompare(b.start);
  const sessionList = (sessions.data ?? []).map(ofSession).sort(byStart);
  const gameList = games.map((g) => ofGame(g, placeOf(g))).sort(byStart);
  // What is over is left out until the desk asks for it.
  const isLeftOut = (p: Printable) => left[p.id] ?? new Date(p.end) <= now;
  const chosen = [...sessionList, ...gameList].filter((p) => !isLeftOut(p));
  const waiting = chosen.filter((p) => ready[p.id] === undefined).length;
  const missing = chosen.filter((p) => ready[p.id] === false).length;
  const choices = (legend: string, list: Printable[]) => (
    <fieldset className="ops-fieldset">
      <legend>{legend}</legend>
      {list.map((p) => (
        <label key={p.id} className="ops-check">
          <input
            type="checkbox"
            checked={!isLeftOut(p)}
            onChange={(e) => setLeft((prev) => ({ ...prev, [p.id]: !e.target.checked }))}
          />
          {formatClock(p.start, p.timezone ?? timezone)} · {p.title}
        </label>
      ))}
    </fieldset>
  );
  return (
    <>
      <div className="ops-section no-print">
        <p>
          Print these before the doors open and keep them at the desk. If the Wi-Fi drops, write the
          times on the sheet and enter them here later.
        </p>
        <QueryBoundary
          query={sessions}
          label="today's sessions"
          isEmpty={(data) => data.length === 0}
          empty={{
            title: 'No sessions today',
            description:
              gameList.length > 0
                ? 'Only the games below can be printed.'
                : 'There is no session to print.',
          }}
        >
          {() => choices('Sessions to print', sessionList)}
        </QueryBoundary>
        <LoadMore pages={sessions} label="sessions" />
        <QueryBoundary
          query={events}
          label="today's games"
          isEmpty={() => gameList.length === 0}
          empty={{ title: 'No games today', description: 'There is no game to print.' }}
        >
          {() => choices('Games to print', gameList)}
        </QueryBoundary>
        <div className="ops-actions">
          <Button
            disabled={chosen.length === 0 || waiting > 0 || missing > 0}
            onClick={() => window.print()}
          >
            <Icon name="print" size={18} />
            {chosen.length === 1 ? 'Print 1 sheet' : `Print ${chosen.length} sheets`}
          </Button>
          {missing > 0 ? (
            <span role="alert">
              {missing === 1 ? 'One sheet' : `${missing} sheets`} could not load. Try it again below
              or leave it out.
            </span>
          ) : waiting > 0 ? (
            <span className="caption" role="status">
              Reading the lists…
            </span>
          ) : null}
        </div>
        <p className="caption">
          The lists hold family phone numbers. Reading them is recorded in the audit log.
        </p>
      </div>
      {chosen.map((p) => (
        <Sheet
          key={p.id}
          of={p}
          facilityName={facilityName}
          timezone={p.timezone ?? timezone}
          onSettled={settle}
        />
      ))}
    </>
  );
}

function Sheet({
  of: { id, query, title, start, end, place },
  facilityName,
  timezone,
  onSettled,
}: {
  of: Printable;
  facilityName: string | null;
  timezone: string | null;
  onSettled: (id: string, ok: boolean) => void;
}) {
  const sheet = useApiQuery({
    path: '/attendance/day-sheet',
    request: { query },
    staleTime: 60_000,
  });
  const settled = sheet.data ? true : sheet.error ? false : null;
  useEffect(() => {
    if (settled !== null) onSettled(id, settled);
  }, [id, settled, onSettled]);
  if (!sheet.data) {
    return (
      <div className="ops-section no-print">
        {sheet.error ? (
          <>
            <h3>{title}</h3>
            <StateView variant="error" error={sheet.error} onRetry={() => void sheet.refetch()} />
          </>
        ) : (
          <StateView variant="loading" label={title} />
        )}
      </div>
    );
  }
  const { people, readAt } = sheet.data;
  // A game has two teams, each with a table of its own, in the order of the title.
  const teams = [...new Set(people.flatMap((p) => p.player?.teamName ?? []))].sort(
    (a, b) => title.indexOf(a) - title.indexOf(b),
  );
  return (
    <section className="paper-sheet" aria-label={`Sheet: ${title}`}>
      <h3>{title}</h3>
      <p>
        {facilityName ? `${facilityName} · ` : ''}
        {formatInstant(start, timezone)} to {formatClock(end, timezone)}
        {place ? ` · ${place}` : ''}
      </p>
      {teams.length === 0 ? (
        <SheetTable people={people} label={`Expected in ${title}`} />
      ) : (
        teams.map((team) => (
          <div key={team}>
            <h4>{team}</h4>
            <SheetTable
              people={people.filter((p) => p.player?.teamName === team)}
              label={`Expected for ${team}`}
            />
          </div>
        ))
      )}
      <p>
        Expected: {people.length} · Printed {formatInstant(readAt, timezone)}
      </p>
      <p className="paper-foot">
        Keep this sheet at the desk, out of sight of visitors. Destroy it at the end of the day.
      </p>
    </section>
  );
}

/** What the desk settles before a player goes on the field: never which form, or why (§4.14). */
function toSettle(player: NonNullable<DaySheet['people'][number]['player']>): string {
  return [
    player.mayPlay ? '' : 'May not play: ask the league office',
    player.formsMissing ? 'Form missing' : '',
  ]
    .filter(Boolean)
    .join('. ');
}

function SheetTable({ people, label }: { people: DaySheet['people']; label: string }) {
  const pickup = useSupervisedPickup();
  const care = people.some((p) => p.hasCareNote !== null);
  const game = people.some((p) => p.player);
  const columns = 4 + (care ? 1 : 0) + (game ? 1 : 0) + (pickup ? 1 : 0);
  return (
    <div className="paper-scroll">
      <table aria-label={label}>
        <thead>
          <tr>
            <th scope="col">Name</th>
            {game ? <th scope="col">To settle first</th> : null}
            {care ? <th scope="col">Care note</th> : null}
            <th scope="col">Phone</th>
            <th scope="col">In</th>
            <th scope="col">Out</th>
            {pickup ? <th scope="col">Collected by (name and signature)</th> : null}
          </tr>
        </thead>
        <tbody>
          {people.map((p) => (
            <tr key={p.personId}>
              <th scope="row">
                {p.displayName}
                {p.player
                  ? p.player.jerseyNumber === null
                    ? ''
                    : ` (no. ${p.player.jerseyNumber})`
                  : p.kind === 'adult'
                    ? ' (adult)'
                    : ''}
              </th>
              {game ? <td>{p.player ? toSettle(p.player) : ''}</td> : null}
              {care ? <td>{p.hasCareNote ? 'Yes, ask the desk' : ''}</td> : null}
              <td>
                {p.phones.length === 0
                  ? 'No number on file'
                  : p.phones.map((n) => (
                      <span key={`${n.relation}-${n.phone}`} className="paper-phone">
                        {n.phone}
                        {n.relation === 'participant' ? '' : ` ${n.name}`}
                      </span>
                    ))}
              </td>
              <td className="paper-blank" />
              <td className="paper-blank" />
              {pickup ? <td className="paper-blank paper-sign" /> : null}
            </tr>
          ))}
          {Array.from({ length: SPARE_ROWS }, (_, i) => (
            <tr key={`spare-${i}`} aria-hidden="true">
              {Array.from({ length: columns }, (_, c) => (
                <td key={c} className="paper-blank" />
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
