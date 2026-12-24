/**
 * SCR-S-16 The division of an accepted team (SPK-COMP-004; `POST /v1/team-entries/{id}/division`):
 * a team accepted without a division is placed when the divisions are known, and a team in the
 * wrong one is moved, with a reason. Only teams placed in a division are drawn into its games. A
 * team that already has games stays where it is; the API says so.
 */
import type { Schema } from '@sportspark/api-client';
import { useState } from 'react';
import { usePermissions } from '../../api/permissions';
import { useApiCommand } from '../../api/useApiCommand';
import { CommandButton } from '../../features/competition/CommandButton';
import { CommandError } from '../../features/competition/CommandError';
import { SuccessNote, keys, useRefetch } from '../../features/competition/feedback';
import { SelectField, TextAreaField } from '../../features/competition/fields';
import { Button } from '../../ui/Button';
import { ENTRY_KEYS } from './AddTeamForm';

type TeamEntry = Schema<'TeamEntry'>;
type Division = Schema<'Division'>;

export const PLACE_ENTRY_ACTION = 'competition.approve_team_entry';

/** The reads that show which teams a division has. */
const PLACE_KEYS = [
  ...ENTRY_KEYS,
  ...keys('/team-entries/{id}', '/seasons/{id}/standings', '/seasons/{id}/placement-board'),
];

export const placesUsed = (division: Division) =>
  division.capacityTeamEntries !== null
    ? `${division.name} (${division.entryCount} of ${division.capacityTeamEntries} places used)`
    : division.name;

export function PlaceInDivision({
  entry,
  divisions,
}: {
  entry: TeamEntry;
  divisions: readonly Division[];
}) {
  const place = useApiCommand('post', '/team-entries/{id}/division', { invalidate: PLACE_KEYS });
  const reload = useRefetch(['/team-entries']);
  const mayPlace = usePermissions().isPermitted(PLACE_ENTRY_ACTION) !== false;
  const [open, setOpen] = useState(false);
  const [divisionId, setDivisionId] = useState('');
  const [reason, setReason] = useState('');
  const [problem, setProblem] = useState<{ division?: string; reason?: string }>({});
  const [done, setDone] = useState<string | null>(null);
  const moves = entry.divisionId !== null;
  const others = divisions.filter((d) => d.id !== entry.divisionId);
  if (!mayPlace || entry.status !== 'approved' || others.length === 0) return null;

  const settle = (sent: ReturnType<typeof place.submit>) =>
    void sent
      .then((saved) => {
        const chosen = divisions.find((d) => d.id === saved.divisionId);
        setDone(`${entry.teamName} is now in ${chosen?.name ?? 'the division'}`);
        setOpen(false);
        setDivisionId('');
        setReason('');
      })
      .catch(() => undefined);
  const submit = () => {
    const found = {
      ...(divisionId ? {} : { division: 'Choose the division.' }),
      ...(moves && !reason.trim() ? { reason: 'Say why the team moves.' } : {}),
    };
    setProblem(found);
    if (Object.keys(found).length > 0) return;
    settle(
      place.submit({
        path: { id: entry.id },
        body: {
          divisionId,
          expectedRevision: entry.revision,
          ...(reason.trim() ? { reason: reason.trim() } : {}),
        },
      }),
    );
  };

  const action = moves ? 'Move to another division' : 'Place in a division';
  return (
    <>
      {open ? null : (
        <div className="actions">
          <Button
            variant="secondary"
            aria-label={`${action}: ${entry.teamName}`}
            onClick={() => {
              place.reset();
              setDone(null);
              setOpen(true);
            }}
          >
            {action}
          </Button>
        </div>
      )}
      {open ? (
        <form
          className="form"
          noValidate
          aria-label={`${action}: ${entry.teamName}`}
          onSubmit={(event) => {
            event.preventDefault();
            submit();
          }}
        >
          <SelectField
            label="Division"
            required
            value={divisionId}
            onChange={setDivisionId}
            options={others.map((d) => ({ value: d.id, label: placesUsed(d) }))}
            placeholder="Choose the division"
            hint="Games are drawn up for the teams placed in a division."
            error={problem.division}
          />
          {moves ? (
            <TextAreaField
              label="Reason"
              required
              value={reason}
              onChange={setReason}
              error={problem.reason}
            />
          ) : null}
          <div className="actions">
            <CommandButton type="submit" busy={place.isProcessing}>
              {moves ? 'Move the team' : 'Place the team'}
            </CommandButton>
            <Button variant="secondary" onClick={() => setOpen(false)}>
              Close
            </Button>
          </div>
          <CommandError
            error={place.error}
            onRetry={() => settle(place.resend())}
            onReload={() => {
              place.reset();
              reload();
            }}
          />
        </form>
      ) : null}
      {done ? <SuccessNote>{done}</SuccessNote> : null}
    </>
  );
}
