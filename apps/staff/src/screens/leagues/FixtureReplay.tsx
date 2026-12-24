/**
 * SCR-S-10 A game that is played again (SPK-RESULT-001, SPK-RESULT-005, SPK-UX-008): the game and
 * its replay link to each other and say which result the table counts, and a played or forfeited
 * game gets its replay here (`POST /v1/fixtures` with `replayOfFixtureId`). The new game opens,
 * where it is given its date and field. An abandoned game needs no second one: it gets a new date
 * with the game's own commands (`FixtureScheduleForm.tsx`).
 */
import type { Schema } from '@sportspark/api-client';
import { Link, useNavigate } from 'react-router';
import { usePermissions } from '../../api/permissions';
import { useApiCommand } from '../../api/useApiCommand';
import { CommandButton } from '../../features/competition/CommandButton';
import { CommandError } from '../../features/competition/CommandError';
import { useRefetch } from '../../features/competition/feedback';
import { formatInstant } from '../../features/competition/format';
import { FIXTURE_READS } from './FixtureScheduleForm';

type FixtureDetail = Schema<'FixtureDetail'>;
type LinkedFixture = Schema<'LinkedFixture'>;

/** Which of the two results the table counts, as the standings do (SPK-RESULT-001). */
const COUNTS =
  'The first game’s result counts until the replay has an official result. From then on only the replay counts.';

function when(game: LinkedFixture, zone: string | null): string {
  return game.scheduledStart ? formatInstant(game.scheduledStart, zone) : 'no date yet';
}

export function FixtureReplay({ fixture }: { fixture: FixtureDetail }) {
  const zone = fixture.venue?.timezone ?? null;
  const { isPermitted } = usePermissions();
  const navigate = useNavigate();
  const reload = useRefetch(['/fixtures/{id}']);
  const create = useApiCommand('post', '/fixtures', { invalidate: FIXTURE_READS });
  const { away, replayOf, replayedBy } = fixture;
  const replayable =
    away !== null &&
    !replayedBy &&
    (fixture.status === 'played' || fixture.status === 'forfeit') &&
    isPermitted('competition.manage_fixtures');
  if (!replayOf && !replayedBy && !replayable) return null;

  const add = () => {
    if (!away) return;
    void create
      .submit({
        body: {
          seasonId: fixture.seasonId,
          homeEntryId: fixture.home.entryId,
          awayEntryId: away.entryId,
          ...(fixture.divisionId ? { divisionId: fixture.divisionId } : {}),
          ...(fixture.round !== null ? { round: fixture.round } : {}),
          replayOfFixtureId: fixture.id,
        },
      })
      .then((created) => navigate(`/leagues/fixtures/${created.fixture.id}`))
      .catch(() => undefined);
  };

  return (
    <section className="panel" aria-labelledby="replay-title">
      <h3 id="replay-title">Replay</h3>
      {replayOf ? (
        <p>
          This game is the replay of{' '}
          <Link to={`/leagues/fixtures/${replayOf.id}`}>the first game</Link> (
          {when(replayOf, zone)}).
        </p>
      ) : null}
      {replayedBy ? (
        <p>
          This game is played again:{' '}
          <Link to={`/leagues/fixtures/${replayedBy.id}`}>open the replay</Link> (
          {when(replayedBy, zone)}).
        </p>
      ) : null}
      {replayOf || replayedBy ? <p className="caption">{COUNTS}</p> : null}
      {replayable ? (
        <>
          <p className="caption">
            Add a replay when this game has to be played again, for example after a dispute. This
            game keeps its result, which counts until the replay has an official result.
          </p>
          <div className="actions">
            <CommandButton variant="secondary" busy={create.isProcessing} onClick={add}>
              Add the replay
            </CommandButton>
          </div>
          <CommandError
            error={create.error}
            onRetry={add}
            onReload={() => {
              create.reset();
              reload();
            }}
          />
        </>
      ) : null}
    </section>
  );
}
