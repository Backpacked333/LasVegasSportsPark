/**
 * Counting the desk at the end of the day (`POST /v1/settlement-reconciliations`, kind
 * `cash_drawer`; SPK-PAY-011, SPK-PAY-012, SPK-SCHED-008): cash in the drawer, checks, and the
 * card terminal's own day total, each on its own line. The three are never added up against each
 * other: checks that are missing are not covered by extra cash.
 *
 * - A count covers whole days at the facility. The API works out what should be there: what was
 *   taken, less what was taken off or handed back.
 * - When a line does not match, the person counts again (the new count replaces the first, which
 *   stays on record) or accepts the difference with a reason. Until then nothing counts as
 *   counted, so a recount still expects everything. A difference always reaches the finance queue.
 * - Days whose payments were all counted before are not counted twice: the form says when and by
 *   whom they were counted, never "too much". With newer payments, only those are expected.
 * - The expected amounts are shown only after the count is sent, so the count is a real one.
 */
import type { ApiError, Schema } from '@sportspark/api-client';
import { useState } from 'react';
import { useApiCommand } from '../../api/useApiCommand';
import { CommandError, fieldErrorsOf } from '../../features/registration-finance/CommandError';
import { DeskPayments } from '../../features/registration-finance/DeskPayments';
import { useFacilities, useInstant } from '../../features/registration-finance/facilities';
import { SelectField, TextArea, TextField } from '../../features/registration-finance/fields';
import {
  formatMoney,
  localDay,
  localDayToInstant,
  parseMoneyInput,
} from '../../features/registration-finance/format';
import { TENDER_KIND } from '../../features/registration-finance/labels';
import { OfflineCaption, useOnline } from '../../features/registration-finance/offline';
import {
  LockedNote,
  outcomePending,
  useSameRequest,
} from '../../features/registration-finance/sameRequest';
import { useOperatingFacility, usePersonNames } from '../../features/operations/context';
import { useNow } from '../../providers/AppProviders';
import { Button } from '../../ui/Button';
import { StatusBadge } from '../../ui/StatusBadge';

type Count = Schema<'SettlementReconciliation'>;
type Kind = Schema<'CashTenderKind'>;
type CountedBefore = NonNullable<Count['countedBefore']>;

const KINDS: readonly { kind: Kind; label: string; hint: string }[] = [
  {
    kind: 'cash',
    label: 'Cash in the drawer',
    hint: 'Without the change you started with. With a minus sign when more was handed back than taken.',
  },
  { kind: 'check', label: 'Checks', hint: 'The checks added together.' },
  {
    kind: 'external_terminal',
    label: 'Card terminal total',
    hint: 'The day total the terminal prints, after refunds. With a minus sign when it is below zero.',
  },
];
/** The currency of the desk, and of this screen's other forms until the organization sets one. */
export const DESK_CURRENCY = 'USD';

/** What was counted, in minor units; "-600" on a day that gave back more than it took. */
function countedMinor(text: string): number | null {
  const [, minus, amount] = /^([-\u2212]?)(.*)$/.exec(text.trim()) as unknown as [
    string,
    string,
    string,
  ];
  const minor = parseMoneyInput(amount, DESK_CURRENCY, true);
  return minus && minor ? -minor : minor;
}

/** Each kind of payment on its own line, as the API compared them. */
export function CountedKinds({ count }: { count: Count }) {
  return (
    <div className="rf-table-wrap">
      <table className="rf-table" aria-label="Count by payment method">
        <thead>
          <tr>
            <th scope="col">Payment method</th>
            <th scope="col">Payments</th>
            <th scope="col">Expected</th>
            <th scope="col">Counted</th>
            <th scope="col">Difference</th>
          </tr>
        </thead>
        <tbody>
          {(count.kinds ?? []).map((k) => (
            <tr key={k.tenderKind}>
              <td>{TENDER_KIND[k.tenderKind]}</td>
              <td>{k.tenderCount}</td>
              <td>
                {formatMoney(k.expectedMinor, count.currency)}
                {k.takenBackMinor > 0 ? (
                  <div className="caption">
                    after {formatMoney(k.takenBackMinor, count.currency)} taken off or handed back
                  </div>
                ) : null}
              </td>
              <td>{formatMoney(k.countedMinor, count.currency)}</td>
              <td>
                {k.differenceMinor === 0 ? (
                  <StatusBadge tone="success" label="Matches" />
                ) : (
                  <StatusBadge
                    tone="danger"
                    label={`${formatMoney(Math.abs(k.differenceMinor), count.currency)} ${k.differenceMinor < 0 ? 'missing' : 'too much'}`}
                  />
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/** The earlier count of days that hold nothing new to count (`DESK_ALREADY_COUNTED`). */
function alreadyCounted(error: ApiError | null | undefined): CountedBefore | null {
  const details = error?.details as (CountedBefore & { code?: string }) | null | undefined;
  return details?.code === 'DESK_ALREADY_COUNTED' ? details : null;
}

function CountedBeforeNote({ count, zone }: { count: CountedBefore; zone: string | null }) {
  const instant = useInstant();
  const id = count.countedByPersonId;
  const name = usePersonNames(id ? [id] : [], id !== null).get(id ?? '');
  return (
    <>
      These days were counted before: {instant(count.countedAt, zone)} by{' '}
      {name?.status === 'ok' ? name.name : 'a colleague'}.
    </>
  );
}

export function DeskCount() {
  const online = useOnline();
  const now = useNow();
  const { facilities, timeZoneOf } = useFacilities();
  const operating = useOperatingFacility();
  const [chosenFacility, setFacility] = useState('');
  const known = facilities.some((f) => f.id === operating.facilityId) ? operating.facilityId : null;
  const facilityId =
    chosenFacility || known || (facilities.length === 1 ? (facilities[0]?.id ?? '') : '');
  const zone = timeZoneOf(facilityId);
  const today = zone ? localDay(now, zone) : '';
  const [chosenFrom, setFrom] = useState<string | null>(null);
  const [chosenTo, setTo] = useState<string | null>(null);
  const from = chosenFrom ?? today;
  const to = chosenTo ?? from;
  const [counted, setCounted] = useState<Record<Kind, string>>({
    cash: '',
    check: '',
    external_terminal: '',
  });
  const [notes, setNotes] = useState('');
  const [accepting, setAccepting] = useState(false);
  const [reason, setReason] = useState('');
  const [local, setLocal] = useState<Record<string, string>>({});
  const count = useApiCommand('post', '/settlement-reconciliations', {
    invalidate: [
      ['api', '/finance/reconciliation-report'],
      ['api', '/cash-tenders'],
      ['api', '/exceptions'],
    ],
  });
  const same = useSameRequest(count.submit);
  const locked = outcomePending(count.error);
  const server = fieldErrorsOf(count.error);
  const before = alreadyCounted(count.error);
  const result = before ? undefined : count.data;
  // What the result on the screen compared: only that difference may be accepted.
  const [comparedDraft, setComparedDraft] = useState('');
  const draft = JSON.stringify([facilityId, from, to, KINDS.map(({ kind }) => counted[kind])]);
  const changed = draft !== comparedDraft;
  const open = result?.status === 'discrepancy' && !result.acceptedReason;
  const periodStart = zone ? localDayToInstant(from, zone) : null;
  const periodEnd = zone ? localDayToInstant(to, zone, true) : null;

  const submit = (accept: boolean) => {
    const errors: Record<string, string> = {};
    if (!facilityId) errors.facilityId = 'Choose the facility.';
    else if (!zone)
      errors.facilityId =
        'The time zone of this facility is not known to you, so its days cannot be counted. Ask an administrator.';
    if (zone && !periodStart) errors.from = 'Enter the first day.';
    if (zone && !periodEnd) errors.to = 'Enter the last day.';
    if (periodStart && periodEnd && periodStart >= periodEnd)
      errors.to = 'The last day is before the first.';
    const amounts = {} as Record<Kind, number>;
    for (const { kind } of KINDS) {
      const minor = countedMinor(counted[kind]);
      if (minor === null) errors[kind] = 'Enter what you counted; 0 when there is none.';
      else amounts[kind] = minor;
    }
    if (accept && !reason.trim()) errors.reason = 'Say why the difference is accepted.';
    setLocal(errors);
    if (!periodStart || !periodEnd || Object.keys(errors).length > 0) return;
    same
      .send({
        body: {
          kind: 'cash_drawer',
          facilityId,
          periodStart,
          periodEnd,
          currency: DESK_CURRENCY,
          counted: amounts,
          ...(notes.trim() ? { notes: notes.trim() } : {}),
          ...(accept ? { acceptDifference: true, reason: reason.trim() } : {}),
        },
      })
      .then(() => {
        setComparedDraft(draft);
        setAccepting(false);
        setReason('');
      })
      .catch(() => undefined);
  };

  return (
    <section className="rf-panel" aria-labelledby="desk-count-title">
      <h3 id="desk-count-title">Count the desk</h3>
      <p className="caption">
        Count what came in since the last count that matched or was accepted: payments counted then
        are not expected again.
      </p>
      <form
        noValidate
        aria-label="Count the desk"
        onSubmit={(event) => {
          event.preventDefault();
          submit(false);
        }}
      >
        <fieldset className="rf-plain" disabled={locked}>
          <div className="rf-grid">
            {facilities.length > 1 || facilityId === '' ? (
              <SelectField
                label="Facility"
                required
                value={facilityId}
                placeholder="Choose a facility"
                onChange={setFacility}
                options={facilities.map((f) => ({ value: f.id, label: f.name }))}
                error={local.facilityId ?? server.facilityId}
              />
            ) : null}
            <TextField
              label="First day"
              type="date"
              required
              hint={zone ? `A day at the facility (${zone}).` : undefined}
              value={from}
              onChange={setFrom}
              error={local.from ?? server.periodStart}
            />
            <TextField
              label="Last day"
              type="date"
              required
              hint="The same day for one day."
              value={to}
              onChange={setTo}
              error={local.to ?? server.periodEnd}
            />
          </div>
          <div className="rf-grid">
            {KINDS.map(({ kind, label, hint }) => (
              <TextField
                key={kind}
                label={`${label} (${DESK_CURRENCY})`}
                inputMode="decimal"
                required
                hint={hint}
                value={counted[kind]}
                onChange={(value) => setCounted((prev) => ({ ...prev, [kind]: value }))}
                error={local[kind] ?? server[`counted.${kind}`]}
              />
            ))}
          </div>
          <TextArea label="Note" value={notes} onChange={setNotes} />
          {facilities.length === 1 && local.facilityId ? (
            <span className="rf-error">{local.facilityId}</span>
          ) : null}
          <div className="rf-actions">
            <Button
              type="submit"
              busy={count.isProcessing && !accepting}
              disabled={!online || locked || count.isProcessing}
            >
              {open ? 'Send the new count' : 'Compare with the payments'}
            </Button>
          </div>
        </fieldset>
        <OfflineCaption action="counting the desk" />
        {result ? (
          <div role="status">
            <p>
              {result.status === 'balanced' ? (
                <StatusBadge tone="success" label="The count matches" />
              ) : result.acceptedReason ? (
                <StatusBadge tone="warning" label="Difference accepted" />
              ) : (
                <StatusBadge tone="danger" label="The count does not match" />
              )}{' '}
              {result.supersedesId ? (
                <span className="caption">This count replaces the one before it.</span>
              ) : null}
            </p>
            {result.countedBefore ? (
              <p>
                <CountedBeforeNote count={result.countedBefore} zone={zone} /> Only what was taken
                since then is expected.
              </p>
            ) : null}
            <CountedKinds count={result} />
            {open ? (
              <p>
                {changed
                  ? 'You changed the count. Send the new count to see its difference.'
                  : 'Count again and send the new count, or accept the difference. Finance sees it either way.'}
              </p>
            ) : null}
          </div>
        ) : null}
        {open && !changed && !accepting ? (
          <Button variant="secondary" onClick={() => setAccepting(true)}>
            Accept the difference
          </Button>
        ) : null}
        {open && !changed && accepting ? (
          <fieldset className="rf-plain" disabled={locked}>
            <TextArea
              label="Why the difference is accepted"
              required
              value={reason}
              onChange={setReason}
              error={local.reason ?? server.reason}
            />
            <div className="rf-actions">
              <Button
                busy={count.isProcessing}
                disabled={!online || locked}
                onClick={() => submit(true)}
              >
                Accept the difference
              </Button>
              <Button variant="secondary" onClick={() => setAccepting(false)}>
                Cancel
              </Button>
            </div>
          </fieldset>
        ) : null}
        <LockedNote
          error={count.error}
          reread={count.reread}
          onNewRequest={() => {
            count.reset();
            same.forget();
          }}
        />
        {before ? (
          <div role="status">
            <p>
              <StatusBadge tone="info" label="Counted before" />
            </p>
            <p>
              <CountedBeforeNote count={before} zone={zone} /> Nothing was taken at the desk since
              then, so there is nothing to count. If there is more money than payments, record the
              missing payment first.
            </p>
          </div>
        ) : (
          <CommandError error={count.error} currency={DESK_CURRENCY} onRetry={same.retry} />
        )}
      </form>
      {facilityId && periodStart && periodEnd && periodStart < periodEnd ? (
        <DeskPayments
          filter={{ facilityId, from: periodStart, to: periodEnd }}
          description={null}
          title="Payments taken in these days"
          emptyText="No payment was taken at the desk in these days."
        />
      ) : null}
    </section>
  );
}
