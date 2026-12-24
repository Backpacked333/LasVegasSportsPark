/**
 * Today's league games at a facility (SPK-ENTRY-001, SPK-ENTRY-003): the published events a fixture
 * owns, each with its field by name, for the arrival desk and the lists for paper.
 */
import type { Schema } from '@sportspark/api-client';
import { useApiQuery } from '../../api/useApiQuery';
import { useDayWindow } from './sessions';

export type Game = Schema<'Event'>;

export function useTodayGames({
  facilityId,
  window,
}: {
  facilityId: string;
  window: { start: string; end: string } | null;
}) {
  const day = useDayWindow(window);
  const events = useApiQuery({
    path: '/events',
    request: {
      query: { facilityId, start: day.start, end: day.end, status: 'published', limit: 200 },
    },
  });
  const games = (events.data?.items ?? []).filter((e) => e.sourceType === 'fixture');
  const spaces = useApiQuery({
    path: '/resources',
    request: { query: { facilityId } },
    enabled: games.length > 0,
  });
  const names = new Map((spaces.data ?? []).map((r) => [r.id, r.name]));
  return {
    events,
    games,
    placeOf: (game: Game) => game.resourceIds.flatMap((id) => names.get(id) ?? []).join(', '),
  };
}

type Player = NonNullable<Schema<'ExpectedParticipant'>['player']>;

/** "Desert Foxes · No. 7": the team first, so a list of both teams reads as two. */
export function teamLine(player: Player): string {
  return player.jerseyNumber === null
    ? player.teamName
    : `${player.teamName} · No. ${player.jerseyNumber}`;
}
