/**
 * Charging a team or a customer (`POST /v1/obligations`; SPK-PAY-004, SPK-PAY-005, SPK-PAY-001,
 * SPK-SCHED-008): the team fee after a team is approved, or any other amount staff agree with a
 * customer (a class change with a price difference). No amount is ever suggested: staff type it.
 *
 * - A team is billed one of two ways: the captain pays all of it (`single_team_payer`), or the
 *   players share it (`team_with_contributions`: one debt, the players' shares count toward it).
 * - The due date is a day at the facility; the charge is due by the end of it.
 * - A second fee for the same season answers DUPLICATE_OBLIGATION: said in words, nothing charged.
 * - Offered only to the roles that may charge (`finance.manage_obligations`); the API decides.
 */
import type { ApiError, Schema } from '@sportspark/api-client';
import { useState } from 'react';
import { Link } from 'react-router';
import { usePermissions } from '../../api/permissions';
import { useHomeTimeZone } from '../../api/facility-directory';
import { useApiCommand } from '../../api/useApiCommand';
import { Button } from '../../ui/Button';
import { StatusBadge } from '../../ui/StatusBadge';
import { CommandError, fieldErrorsOf } from './CommandError';
import { SelectField, TextField } from './fields';
import { formatMoney, localToInstant, minorDigits, parseMoneyInput } from './format';
import { OfflineCaption, useOnline } from './offline';
import { PERSON_REFERENCE, PersonReferenceField } from './PersonSearch';
import { LockedNote, outcomePending, useSameRequest } from './sameRequest';

type Obligation = Schema<'Obligation'>;
type Body = Schema<'CreateObligationRequest'>;
type TeamMode = 'single_team_payer' | 'team_with_contributions';

export type ChargeDebtor =
  | { kind: 'team_entry'; teamEntryId: string; teamName: string }
  | { kind: 'person'; personId: string };

export interface ChargeFormProps {
  debtor: ChargeDebtor;
  /** What the charge is for; a team fee names its season, so it cannot be charged twice. */
  source: { kind: 'team_fee' | 'manual'; id?: string };
  /** Who owes it: the team's captain, or the adult who pays for a child. */
  payerPersonId?: string | null;
  description?: string;
  amountMinor?: number;
  currency?: string;
  onCharged?: (obligation: Obligation) => void;
}

/** Whether the signed-in person may charge at all (a button that cannot work is absent). */
export function useMayCharge(): boolean {
  return usePermissions().isPermitted('finance.manage_obligations') === true;
}

/** "125.00" for a prefilled amount. */
function amountText(minor: number, currency: string): string {
  const digits = minorDigits(currency);
  return (minor / 10 ** digits).toFixed(digits);
}

export function isDuplicateCharge(error: ApiError | null | undefined): boolean {
  const details = error?.details as { code?: unknown } | undefined;
  return error?.code === 'RESOURCE_CONFLICT' && details?.code === 'DUPLICATE_OBLIGATION';
}

export function ChargeForm({
  debtor,
  source,
  payerPersonId,
  description: initialDescription = '',
  amountMinor,
  currency = 'USD',
  onCharged,
}: ChargeFormProps) {
  const online = useOnline();
  const zone = useHomeTimeZone();
  const team = debtor.kind === 'team_entry';
  const [mode, setMode] = useState<TeamMode | ''>('');
  const [amount, setAmount] = useState(
    amountMinor === undefined ? '' : amountText(amountMinor, currency),
  );
  const [dueOn, setDueOn] = useState('');
  const [description, setDescription] = useState(initialDescription);
  const [payer, setPayer] = useState(payerPersonId ?? '');
  const [local, setLocal] = useState<Record<string, string>>({});
  const create = useApiCommand('post', '/obligations', {
    invalidate: [
      ['api', '/obligations'],
      ['api', '/team-entries/{id}'],
      ['api', '/exceptions'],
    ],
  });
  const same = useSameRequest(create.submit);
  const locked = outcomePending(create.error);
  const server = fieldErrorsOf(create.error);

  const submit = () => {
    const errors: Record<string, string> = {};
    const minor = parseMoneyInput(amount, currency);
    if (minor === null) errors.amountMinor = 'Enter an amount above zero.';
    const dueAt = /^\d{4}-\d{2}-\d{2}$/.test(dueOn) ? localToInstant(`${dueOn}T23:59`, zone) : null;
    if (!dueAt) errors.dueAt = 'Choose the last day to pay.';
    if (!description.trim()) errors.description = 'Say what it is for; the customer reads this.';
    if (team && !mode) errors.mode = 'Choose who pays.';
    const payerId = payer.trim();
    if (payerId && !PERSON_REFERENCE.test(payerId)) errors.payer = 'Choose the person who pays.';
    if (mode === 'single_team_payer' && !payerId)
      errors.payer = 'Choose the person who pays for the team.';
    setLocal(errors);
    if (minor === null || !dueAt || Object.keys(errors).length > 0) return;
    const body: Body = {
      debtor:
        debtor.kind === 'team_entry'
          ? { kind: 'team_entry', teamEntryId: debtor.teamEntryId }
          : { kind: 'person', personId: debtor.personId },
      mode: team ? (mode as TeamMode) : 'individual',
      ...(payerId ? { responsiblePayerPersonId: payerId } : {}),
      amountMinor: minor,
      currency,
      dueAt,
      description: description.trim(),
      source,
    };
    same
      .send({ body })
      .then((made) => onCharged?.(made as Obligation))
      .catch(() => undefined);
  };

  if (create.data) return <Charged obligation={create.data} />;
  return (
    <form
      noValidate
      className="rf-panel"
      aria-label={team ? `Charge the team fee: ${debtor.teamName}` : 'Add a charge'}
      onSubmit={(event) => {
        event.preventDefault();
        submit();
      }}
    >
      <fieldset className="rf-plain" disabled={locked}>
        <div className="rf-grid">
          <TextField
            label={`Amount (${currency})`}
            inputMode="decimal"
            required
            value={amount}
            onChange={setAmount}
            error={local.amountMinor ?? server.amountMinor}
          />
          <TextField
            label="Last day to pay"
            type="date"
            required
            hint={zone ? 'A day at the facility.' : 'A day in UTC.'}
            value={dueOn}
            onChange={setDueOn}
            error={local.dueAt ?? server.dueAt}
          />
          <TextField
            label="What it is for"
            required
            hint="Shown to the person who pays."
            value={description}
            onChange={setDescription}
            error={local.description ?? server.description}
          />
          {team ? (
            <SelectField
              label="Who pays"
              required
              value={mode}
              placeholder="Choose who pays"
              onChange={(v) => setMode(v as TeamMode | '')}
              options={[
                { value: 'single_team_payer', label: 'The captain pays all of it' },
                { value: 'team_with_contributions', label: 'The players share it' },
              ]}
              hint="Shared: the captain asks players for their part; every part counts toward this one fee."
              error={local.mode ?? server.mode}
            />
          ) : null}
        </div>
        <PersonReferenceField
          label={team ? 'Person who pays for the team' : 'Person who pays'}
          person={team && payer !== '' && payer === payerPersonId ? 'Captain' : 'Payer'}
          required={mode === 'single_team_payer'}
          value={payer}
          onChange={setPayer}
          error={local.payer ?? server.responsiblePayerPersonId}
          hint={
            team
              ? 'An adult: the captain, or whoever settles the fee.'
              : 'An adult. Leave empty when the customer pays for themselves.'
          }
        />
        <div className="rf-actions">
          <Button type="submit" busy={create.isProcessing} disabled={!online || locked}>
            {source.kind === 'team_fee' ? 'Charge the team fee' : 'Add the charge'}
          </Button>
        </div>
      </fieldset>
      <OfflineCaption action="adding a charge" />
      <LockedNote
        error={create.error}
        reread={create.reread}
        onNewRequest={() => {
          create.reset();
          same.forget();
        }}
      />
      {isDuplicateCharge(create.error) ? (
        <div role="alert">
          <StatusBadge
            tone="warning"
            label={team ? 'This team already has a fee for this season' : 'This is already charged'}
          />
          <p className="caption">Nothing was charged again. Reload to see the charge.</p>
        </div>
      ) : (
        <CommandError error={create.error} currency={currency} onRetry={same.retry} />
      )}
    </form>
  );
}

function Charged({ obligation }: { obligation: Obligation }) {
  return (
    <p role="status">
      <StatusBadge
        tone="success"
        label={`Charged ${formatMoney(obligation.totals.amountMinor, obligation.totals.currency)}`}
      />{' '}
      <Link to={`/finance/obligations/${obligation.id}`}>Open it to take a payment</Link>
    </p>
  );
}
