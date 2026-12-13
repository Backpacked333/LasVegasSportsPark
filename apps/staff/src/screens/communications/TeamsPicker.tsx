/**
 * Teams in the composer's audience, by name (management walkthrough issue 14; SPK-COMMS-001,
 * SPK-COMMS-006). The audience holds team entries (`teamEntryIds`); staff choose a season and a
 * division and add one team, or every approved team of the division at once (a division
 * audience: the API has no division of its own, so the division is its teams). The season's
 * entries come from `GET /v1/team-entries?seasonId=` (the competition read), names only; a viewer
 * who may not read them is told so, and record ids typed or carried by a link still work below.
 */
import { presentationForError, type Schema } from '@sportspark/api-client';
import { useState } from 'react';
import { useApiQuery } from '../../api/useApiQuery';
import { Button } from '../../ui/Button';

type TeamEntry = Schema<'TeamEntry'>;

export function TeamsPicker({
  chosen,
  onAdd,
}: {
  /** Team entry ids already in the audience. */
  chosen: readonly string[];
  onAdd: (teamEntryIds: readonly string[]) => void;
}) {
  const [seasonId, setSeasonId] = useState('');
  const [divisionId, setDivisionId] = useState('');
  const seasons = useApiQuery({ path: '/seasons', staleTime: 5 * 60_000 });
  const divisions = useApiQuery({
    path: '/divisions',
    request: { query: { seasonId } },
    enabled: seasonId !== '',
  });
  const entries = useApiQuery({
    path: '/team-entries',
    request: { query: { seasonId } },
    enabled: seasonId !== '',
  });
  if (seasons.error && !seasons.data) {
    return (
      <p className="caption">
        {presentationForError(seasons.error) === 'unavailable'
          ? 'Teams are not available to you; add a team by its record id below.'
          : `Teams could not load (${seasons.error.code}); add a team by its record id below.`}
      </p>
    );
  }
  const inPlay = (seasons.data ?? []).filter((s) => s.status === 'active' || s.status === 'open');
  const approved = (entries.data ?? []).filter(
    (e: TeamEntry) => e.status === 'approved' && (divisionId === '' || e.divisionId === divisionId),
  );
  const fresh = approved.filter((e) => !chosen.includes(e.id));
  const divisionName = (divisions.data ?? []).find((d) => d.id === divisionId)?.name ?? null;
  return (
    <div className="ops-section" role="group" aria-label="Add teams to the audience">
      <label className="ops-field">
        <span>Season</span>
        <select
          value={seasonId}
          onChange={(e) => {
            setSeasonId(e.target.value);
            setDivisionId('');
          }}
        >
          <option value="">Choose a season</option>
          {inPlay.map((s) => (
            <option key={s.id} value={s.id}>
              {s.name}
            </option>
          ))}
        </select>
      </label>
      {seasonId ? (
        <label className="ops-field">
          <span>Division</span>
          <select value={divisionId} onChange={(e) => setDivisionId(e.target.value)}>
            <option value="">Every division</option>
            {(divisions.data ?? []).map((d) => (
              <option key={d.id} value={d.id}>
                {d.name}
              </option>
            ))}
          </select>
        </label>
      ) : null}
      {seasonId && entries.error && !entries.data ? (
        <p className="caption">
          {presentationForError(entries.error) === 'unavailable'
            ? 'The teams of this season are not available to you.'
            : `The teams could not load (${entries.error.code}).`}
        </p>
      ) : null}
      {seasonId && entries.data ? (
        approved.length === 0 ? (
          <p className="caption">No approved teams here yet.</p>
        ) : (
          <>
            <Button
              variant="secondary"
              className="button-sm"
              disabled={fresh.length === 0}
              onClick={() => onAdd(fresh.map((e) => e.id))}
            >
              {divisionName
                ? `Add every team of ${divisionName} (${approved.length})`
                : `Add every team of the season (${approved.length})`}
            </Button>
            <ul className="list" aria-label="Teams to add">
              {approved.map((e) => (
                <li key={e.id}>
                  <span>{e.teamName}</span>{' '}
                  {chosen.includes(e.id) ? (
                    <span className="caption">In the audience</span>
                  ) : (
                    <Button
                      variant="secondary"
                      className="button-sm"
                      aria-label={`Add ${e.teamName}`}
                      onClick={() => onAdd([e.id])}
                    >
                      Add
                    </Button>
                  )}
                </li>
              ))}
            </ul>
          </>
        )
      ) : null}
    </div>
  );
}
