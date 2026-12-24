/**
 * The arrival desk's league games (SPK-ENTRY-001, SPK-ENTRY-003): the games running now or starting
 * within the hour, then the rest of today's, each with its field, how many of its expected players
 * the desk recorded here, and the way to its attendance list. Shown only while there are games;
 * program sessions stay in "Sessions now".
 */
import { Link } from 'react-router';
import { useApiQuery } from '../../../api/useApiQuery';
import {
  activitySearch,
  attendanceQuery,
  type ActivityRef,
} from '../../../features/operations/activity';
import { useTodayGames, type Game } from '../../../features/operations/games';
import { useNow } from '../../../providers/AppProviders';
import { deskClock, nowAndLater } from './deskModel';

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
  const { games, placeOf } = useTodayGames({ facilityId, window });
  const { now: soon, later } = nowAndLater(games, now);
  if (soon.length + later.length === 0) return null;
  const row = (game: Game) => (
    <GameRow key={game.id} game={game} timezone={game.timezone ?? timezone} place={placeOf(game)} />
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
  const activity: ActivityRef = { type: 'event', eventId: game.id };
  const attendance = useApiQuery({
    path: '/attendance',
    request: { query: attendanceQuery(activity) },
  });
  const expected = new Set((attendance.data?.expected ?? []).map((e) => e.personId));
  // "1 of 12 here" counts the players expected; a coach who checked in is not one of them.
  const here = attendance.data?.people.filter(
    (p) =>
      (p.effectiveState === 'present' || p.effectiveState === 'late') &&
      (expected.size === 0 || expected.has(p.personId)),
  ).length;
  return (
    <li className="desk-session">
      <span className="desk-session-head">
        <b>
          <Link to={`/arrival/attendance${activitySearch(activity)}`}>{game.title}</Link>
        </b>
        {here === undefined ? null : (
          <span className="desk-session-count">
            {expected.size > 0 ? `${here} of ${expected.size} here` : `${here} here`}
          </span>
        )}
      </span>
      <span className="caption">
        {deskClock(game.scheduledStart, timezone)}
        {place ? ` · ${place}` : ''}
      </span>
    </li>
  );
}
