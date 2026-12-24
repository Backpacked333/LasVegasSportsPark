/**
 * The arrival desk's league games (SPK-ENTRY-001, SPK-ENTRY-003): the games running now or starting
 * within the hour, then the rest of today's, each with its field and how many of its players the
 * desk recorded here. Shown only while there are games; program sessions stay in "Sessions now".
 */
import type { Schema } from '@sportspark/api-client';
import { useApiQuery } from '../../../api/useApiQuery';
import { attendanceQuery } from '../../../features/operations/activity';
import { useDayWindow } from '../../../features/operations/sessions';
import { useNow } from '../../../providers/AppProviders';
import { deskClock, nowAndLater } from './deskModel';

type Game = Schema<'Event'>;

export function DeskGamesNow({
  facilityId,
  timezone,
  window,
}: {
  facilityId: string;
  timezone: string | null;
  window: { start: string; end: string } | null;
}) {
  const now = useNow(60_000);
  const day = useDayWindow(window);
  const events = useApiQuery({
    path: '/events',
    request: {
      query: { facilityId, start: day.start, end: day.end, status: 'published', limit: 200 },
    },
  });
  const games = (events.data?.items ?? []).filter((e) => e.sourceType === 'fixture');
  const { now: soon, later } = nowAndLater(games, now);
  const spaces = useApiQuery({
    path: '/resources',
    request: { query: { facilityId } },
    enabled: soon.length + later.length > 0,
  });
  if (soon.length + later.length === 0) return null;
  const names = new Map((spaces.data ?? []).map((r) => [r.id, r.name]));
  const row = (game: Game) => (
    <GameRow
      key={game.id}
      game={game}
      timezone={game.timezone ?? timezone}
      place={game.resourceIds.flatMap((id) => names.get(id) ?? []).join(', ')}
    />
  );
  return (
    <section className="desk-card desk-side-card" aria-labelledby="desk-games-title">
      <h2 id="desk-games-title">Games now</h2>
      {soon.length > 0 ? (
        <ul className="desk-sessions" aria-label="Games now and in the next hour">
          {soon.map(row)}
        </ul>
      ) : (
        <p className="caption">No game running now or starting in the next hour.</p>
      )}
      {later.length > 0 ? (
        <>
          <h3 className="desk-later-title">Later today</h3>
          <ul className="desk-sessions" aria-label="Games later today">
            {later.map(row)}
          </ul>
        </>
      ) : null}
    </section>
  );
}

function GameRow({
  game,
  timezone,
  place,
}: {
  game: Game;
  timezone: string | null;
  place: string;
}) {
  const attendance = useApiQuery({
    path: '/attendance',
    request: { query: attendanceQuery({ type: 'event', eventId: game.id }) },
  });
  const here = attendance.data?.people.filter(
    (p) => p.effectiveState === 'present' || p.effectiveState === 'late',
  ).length;
  return (
    <li className="desk-session">
      <span className="desk-session-head">
        <b>{game.title}</b>
        {here === undefined ? null : <span className="desk-session-count">{here} here</span>}
      </span>
      <span className="caption">
        {deskClock(game.scheduledStart, timezone)}
        {place ? ` · ${place}` : ''}
      </span>
    </li>
  );
}
