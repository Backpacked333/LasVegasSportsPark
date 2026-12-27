/**
 * "Cancel the fee" on a fee that staff recorded (SPK-PAY-004, SPK-PAY-010, §4.9):
 * `POST /v1/obligations/{id}/cancel`. For a fee entered wrong, or a team that left: what is still
 * open is not asked for any more, and what was paid stays paid (it is returned with "Return
 * money"). A balance of a registration or a payment plan ends with the registration or the plan,
 * so it is not offered there.
 */
import type { Schema } from '@sportspark/api-client';
import { useState } from 'react';
import { usePermissions } from '../../api/permissions';
import { useApiCommand } from '../../api/useApiCommand';
import { Button } from '../../ui/Button';
import { CommandError } from './CommandError';
import { TextArea } from './fields';
import { formatMoney } from './format';
import { OfflineCaption, useOnline } from './offline';
import { LockedNote, outcomePending, useSameRequest } from './sameRequest';

const CHANGED = [
  ['api', '/obligations'],
  ['api', '/obligations/{id}'],
  ['api', '/team-entries'],
  ['api', '/team-entries/{id}'],
] as const;

export function CancelFee({ obligation }: { obligation: Schema<'Obligation'> }) {
  const online = useOnline();
  const permissions = usePermissions();
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState('');
  const [missing, setMissing] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);
  const cancel = useApiCommand('post', '/obligations/{id}/cancel', { invalidate: CHANGED });
  const same = useSameRequest(cancel.submit);
  const locked = outcomePending(cancel.error);
  const { totals } = obligation;
  const rest = formatMoney(totals.remainingMinor, totals.currency);

  if (done) return <p role="status">{done}</p>;
  const ownFee = obligation.source.kind === 'team_fee' || obligation.source.kind === 'manual';
  if (obligation.status !== 'open' || !ownFee) return null;
  if (permissions.isPermitted('finance.manage_obligations') !== true) return null;
  if (!open) {
    return (
      <p>
        <Button variant="secondary" onClick={() => setOpen(true)}>
          Cancel the fee
        </Button>
      </p>
    );
  }
  return (
    <form
      noValidate
      className="rf-panel"
      aria-label="Cancel the fee"
      onSubmit={(event) => {
        event.preventDefault();
        setMissing(reason.trim() ? null : 'Say why the fee is canceled.');
        if (!reason.trim()) return;
        same
          .send({
            path: { id: obligation.id },
            body: { reason: reason.trim(), expectedRevision: obligation.revision },
          })
          .then(() => setDone(`The fee is canceled: ${rest} is not asked for any more.`))
          .catch(() => undefined);
      }}
    >
      <p>
        {totals.allocatedMinor > 0
          ? `The ${rest} that is still open is not asked for any more. The ${formatMoney(totals.allocatedMinor, totals.currency)} already paid stays paid; use "Return money" below to give it back.`
          : `The ${rest} is not asked for any more. To correct a wrong amount, cancel this fee and charge the right one.`}{' '}
        Who has to pay it is told.
      </p>
      <fieldset className="rf-plain" disabled={locked}>
        <TextArea label="Reason" required value={reason} onChange={setReason} error={missing} />
        <div className="rf-actions">
          <Button type="submit" busy={cancel.isProcessing} disabled={!online || locked}>
            Cancel this fee
          </Button>
          <Button variant="secondary" onClick={() => setOpen(false)}>
            Keep it
          </Button>
        </div>
      </fieldset>
      <OfflineCaption action="canceling a fee" />
      <LockedNote
        error={cancel.error}
        reread={cancel.reread}
        onNewRequest={() => {
          cancel.reset();
          same.forget();
        }}
      />
      <CommandError error={cancel.error} currency={totals.currency} onRetry={same.retry} />
    </form>
  );
}
