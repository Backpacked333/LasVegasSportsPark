/**
 * The payments taken at the desk on a balance or an order, and putting one right (SPK-PAY-008,
 * SPK-PAY-012, SPK-PAY-010, §4.9): `GET /v1/cash-tenders`, then
 *
 * - "Return money" (`POST /v1/cash-tenders/{id}/refunds`): part or all of it goes back the way it
 *   came: cash from the drawer, the card refunded on the terminal, or a check written to the
 *   family. The extra of an overpayment, held as a credit, can be handed back too.
 * - "Entered by mistake" and "Check returned" (`POST /v1/cash-tenders/{id}/void`): the payment
 *   never counted, so what it paid is owed again. Only while nothing of it was handed back.
 *
 * Nothing is edited: each is a new record that names the payment, who did it and why. Who may is
 * the API's rule (finance operator, general manager, administrator): others see the list without
 * the buttons. The list itself is for the desk and finance; someone without that read sees nothing
 * here instead of an error beside a balance they may read.
 */
import type { Schema } from '@sportspark/api-client';
import { useState } from 'react';
import { usePermissions } from '../../api/permissions';
import { useApiCommand } from '../../api/useApiCommand';
import { useApiQuery } from '../../api/useApiQuery';
import { Button } from '../../ui/Button';
import { QueryBoundary } from '../../ui/QueryBoundary';
import { StatusBadge } from '../../ui/StatusBadge';
import { CommandError, fieldErrorsOf } from './CommandError';
import { DeskReceipt, tenderNumber } from './DeskReceipt';
import { useFacilities, useInstant } from './facilities';
import { SelectField, TextArea, TextField } from './fields';
import { amountText, formatMoney, parseMoneyInput } from './format';
import { TENDER_KIND } from './labels';
import { PersonName } from './names';
import { OfflineCaption, useOnline } from './offline';
import { LockedNote, outcomePending, useSameRequest } from './sameRequest';

type CashTender = Schema<'CashTender'>;
type Reversal = NonNullable<CashTender['reversals']>[number];
type TenderFilter =
  { obligationId: string } | { orderId: string } | { facilityId: string; from: string; to: string };
type Fix = 'return' | 'return_extra' | 'mistake' | 'check_returned';

const CHANGED = [
  ['api', '/cash-tenders'],
  ['api', '/obligations'],
  ['api', '/obligations/{id}'],
  ['api', '/orders/{id}'],
  ['api', '/credits'],
  ['api', '/exceptions'],
  ['api', '/exceptions/{id}'],
  ['api', '/finance/reconciliation-report'],
] as const;

/** How the money goes back, and the number that finds it again. */
export const HAND_BACK: Record<
  CashTender['tenderKind'],
  { how: string; number: string; hint: string; missing: string | null; fallback: string }
> = {
  cash: {
    how: 'Take the cash from the drawer and hand it to the person who paid, then record it here.',
    number: 'Receipt number',
    hint: 'Only if you wrote a paper receipt.',
    missing: null,
    fallback: 'Cash handed back at the front desk',
  },
  check: {
    how: 'Write the family a check, then record it here. It does not come out of the desk count.',
    number: 'Number of your check',
    hint: 'The check you give the family, not the one they paid with.',
    missing: 'Enter the number of the check you give back.',
    fallback: '',
  },
  external_terminal: {
    how: 'Refund the card on the terminal first, then record it here.',
    number: 'Refund slip number',
    hint: 'The number on the refund slip the terminal printed.',
    missing: 'Enter the number on the refund slip.',
    fallback: '',
  },
};

const FIX_LABEL: Record<Fix, string> = {
  return: 'Return money',
  return_extra: 'Hand back the extra',
  mistake: 'Entered by mistake',
  check_returned: 'Check returned by the bank',
};

function reversalText(r: Reversal): string {
  const amount = formatMoney(r.amountMinor, r.currency);
  if (r.kind === 'refund') return `${amount} handed back`;
  if (r.kind === 'returned_check') return `Check returned by the bank, ${amount} not received`;
  return `Entered by mistake, ${amount} taken off`;
}

function ReturnForm({
  tender,
  extra,
  suggestedMinor,
  settlesEnrollmentId,
  onDone,
}: {
  tender: CashTender;
  /** Hands back the extra held as a credit, always whole, instead of money that paid the balance. */
  extra: boolean;
  suggestedMinor?: number | null;
  settlesEnrollmentId?: string;
  onDone: (text: string) => void;
}) {
  const online = useOnline();
  const { facilities } = useFacilities();
  const available = (extra ? tender.heldCreditMinor : tender.refundableMinor) ?? 0;
  const [amount, setAmount] = useState(
    suggestedMinor === null
      ? ''
      : amountText(Math.min(suggestedMinor ?? available, available), tender.currency),
  );
  const [facilityId, setFacilityId] = useState(tender.facilityId);
  const [number, setNumber] = useState('');
  const [reason, setReason] = useState('');
  const [local, setLocal] = useState<Record<string, string>>({});
  const refund = useApiCommand('post', '/cash-tenders/{id}/refunds', { invalidate: CHANGED });
  const same = useSameRequest(refund.submit);
  const locked = outcomePending(refund.error);
  const server = fieldErrorsOf(refund.error);
  const words = HAND_BACK[tender.tenderKind];

  const submit = () => {
    const errors: Record<string, string> = {};
    const minor = extra ? available : parseMoneyInput(amount, tender.currency);
    if (minor === null) errors.amount = 'Enter an amount above zero.';
    else if (minor > available)
      errors.amount = `At most ${formatMoney(available, tender.currency)} of this payment is left to return.`;
    if (words.missing && !number.trim()) errors.number = words.missing;
    if (!reason.trim()) errors.reason = 'Say why the money goes back.';
    setLocal(errors);
    if (minor === null || Object.keys(errors).length > 0) return;
    same
      .send({
        path: { id: tender.id },
        body: {
          amountMinor: minor,
          from: extra ? 'held_credit' : 'payment',
          facilityId,
          evidence: { reference: number.trim() || words.fallback },
          reason: reason.trim(),
          ...(settlesEnrollmentId ? { settlesEnrollmentId } : {}),
        },
      })
      .then(() => onDone(`${formatMoney(minor, tender.currency)} recorded as handed back.`))
      .catch(() => undefined);
  };

  return (
    <form
      noValidate
      aria-label={FIX_LABEL[extra ? 'return_extra' : 'return']}
      onSubmit={(event) => {
        event.preventDefault();
        submit();
      }}
    >
      <p>{words.how}</p>
      <fieldset className="rf-plain" disabled={locked}>
        <div className="rf-grid">
          {extra ? (
            <p>
              Amount: <b>{formatMoney(available, tender.currency)}</b>
              <br />
              <span className="caption">The credit it was kept as ends.</span>
            </p>
          ) : (
            <TextField
              label={`Amount to return (${tender.currency})`}
              inputMode="decimal"
              required
              hint={`Up to ${formatMoney(available, tender.currency)}.`}
              value={amount}
              onChange={setAmount}
              error={local.amount ?? server.amountMinor}
            />
          )}
          {facilities.length > 1 && tender.tenderKind !== 'check' ? (
            <SelectField
              label="Where it is handed back"
              required
              value={facilityId}
              onChange={setFacilityId}
              options={facilities.map((f) => ({ value: f.id, label: f.name }))}
              error={server.facilityId}
            />
          ) : null}
          <TextField
            label={words.number}
            required={words.missing !== null}
            hint={words.hint}
            value={number}
            onChange={setNumber}
            error={local.number ?? server['evidence.reference']}
          />
        </div>
        <TextArea
          label="Reason"
          required
          value={reason}
          onChange={setReason}
          error={local.reason ?? server.reason}
        />
        <div className="rf-actions">
          <Button type="submit" busy={refund.isProcessing} disabled={!online || locked}>
            Record the money returned
          </Button>
        </div>
      </fieldset>
      <OfflineCaption action="returning money" />
      <LockedNote
        error={refund.error}
        reread={refund.reread}
        onNewRequest={() => {
          refund.reset();
          same.forget();
        }}
      />
      <CommandError error={refund.error} currency={tender.currency} onRetry={same.retry} />
    </form>
  );
}

function TakeBackForm({
  tender,
  kind,
  onDone,
}: {
  tender: CashTender;
  kind: 'void' | 'returned_check';
  onDone: (text: string) => void;
}) {
  const online = useOnline();
  const [reason, setReason] = useState('');
  const [missing, setMissing] = useState<string | null>(null);
  const take = useApiCommand('post', '/cash-tenders/{id}/void', { invalidate: CHANGED });
  const same = useSameRequest(take.submit);
  const locked = outcomePending(take.error);
  const amount = formatMoney(tender.amountMinor, tender.currency);
  return (
    <form
      noValidate
      aria-label={FIX_LABEL[kind === 'void' ? 'mistake' : 'check_returned']}
      onSubmit={(event) => {
        event.preventDefault();
        setMissing(reason.trim() ? null : 'Say what happened.');
        if (!reason.trim()) return;
        same
          .send({ path: { id: tender.id }, body: { kind, reason: reason.trim() } })
          .then(() =>
            onDone(
              kind === 'void'
                ? 'The payment is taken off; what it paid is owed again.'
                : 'The check is recorded as returned; what it paid is owed again.',
            ),
          )
          .catch(() => undefined);
      }}
    >
      <p>
        {kind === 'void'
          ? `Use this when the payment of ${amount} was never taken, or was recorded with the wrong amount or method. What it paid is owed again; then record the right payment. If the family gets money back, use "Return money" instead.`
          : `Use this when the bank did not pay the check of ${amount}. What it paid is owed again.`}
      </p>
      <fieldset className="rf-plain" disabled={locked}>
        <TextArea label="Reason" required value={reason} onChange={setReason} error={missing} />
        <div className="rf-actions">
          <Button type="submit" busy={take.isProcessing} disabled={!online || locked}>
            {kind === 'void' ? 'Take the payment off' : 'Record the returned check'}
          </Button>
        </div>
      </fieldset>
      <OfflineCaption action="correcting a payment" />
      <LockedNote
        error={take.error}
        reread={take.reread}
        onNewRequest={() => {
          take.reset();
          same.forget();
        }}
      />
      <CommandError error={take.error} currency={tender.currency} onRetry={same.retry} />
    </form>
  );
}

function DeskPayment({
  tender,
  description,
  suggestedMinor,
  settlesEnrollmentId,
}: {
  tender: CashTender;
  description: string | null;
  suggestedMinor?: number | null;
  settlesEnrollmentId?: string;
}) {
  const instant = useInstant();
  const permissions = usePermissions();
  const [fix, setFix] = useState<Fix | 'receipt' | null>(null);
  const [done, setDone] = useState<string | null>(null);
  const mayRefund = permissions.isPermitted('finance.refund') === true;
  const mayVoid = permissions.isPermitted('finance.void_tender') === true;
  const number = tenderNumber(tender.evidence);
  const reversals = tender.reversals ?? [];
  const takenOff = reversals.some((r) => r.kind !== 'refund');
  const fixes: Fix[] = [
    ...(mayRefund && (tender.refundableMinor ?? 0) > 0 ? (['return'] as const) : []),
    ...(mayRefund && (tender.heldCreditMinor ?? 0) > 0 ? (['return_extra'] as const) : []),
    ...(mayVoid && tender.canVoid ? (['mistake'] as const) : []),
    ...(mayVoid && tender.canVoid && tender.tenderKind === 'check'
      ? (['check_returned'] as const)
      : []),
  ];
  const finish = (text: string) => {
    setFix(null);
    setDone(text);
  };
  return (
    <li className="desk-payment">
      <div>
        <div className="row-text">
          <span className="row-title">
            {formatMoney(tender.amountMinor, tender.currency)} · {TENDER_KIND[tender.tenderKind]}
            {number ? `, number ${number}` : ''}
          </span>
          <span className="caption">
            {instant(tender.recordedAt)} · paid by{' '}
            <PersonName id={tender.payerPersonId} fallback="Payer" /> · taken by{' '}
            <PersonName id={tender.recordedByPersonId} fallback="Staff" />
          </span>
        </div>
        {reversals.length > 0 ? (
          <ul aria-label="Corrections of this payment">
            {reversals.map((r) => (
              <li key={r.id}>
                <StatusBadge tone="warning" label={reversalText(r)} />{' '}
                <span className="caption">
                  {instant(r.reversedAt)} by{' '}
                  <PersonName id={r.reversedByPersonId} fallback="Staff" />: {r.reason}
                </span>
              </li>
            ))}
          </ul>
        ) : null}
        {done ? <p role="status">{done}</p> : null}
        <div className="rf-actions">
          {fixes.map((f) => (
            <Button
              key={f}
              variant="secondary"
              aria-expanded={fix === f}
              onClick={() => {
                setDone(null);
                setFix(fix === f ? null : f);
              }}
            >
              {FIX_LABEL[f]}
            </Button>
          ))}
          {takenOff || description === null ? null : (
            <Button
              variant="secondary"
              aria-expanded={fix === 'receipt'}
              onClick={() => setFix(fix === 'receipt' ? null : 'receipt')}
            >
              Receipt
            </Button>
          )}
        </div>
        {fix === 'return' || fix === 'return_extra' ? (
          <ReturnForm
            key={fix}
            tender={tender}
            extra={fix === 'return_extra'}
            suggestedMinor={suggestedMinor}
            settlesEnrollmentId={fix === 'return' ? settlesEnrollmentId : undefined}
            onDone={finish}
          />
        ) : null}
        {fix === 'mistake' || fix === 'check_returned' ? (
          <TakeBackForm
            key={fix}
            tender={tender}
            kind={fix === 'mistake' ? 'void' : 'returned_check'}
            onDone={finish}
          />
        ) : null}
        {fix === 'receipt' && description !== null ? (
          <DeskReceipt tenders={[tender]} description={description} />
        ) : null}
      </div>
    </li>
  );
}

export function DeskPayments({
  filter,
  description,
  suggestedMinor,
  settlesEnrollmentId,
  title = 'Payments taken at the desk',
  emptyText = null,
}: {
  filter: TenderFilter;
  /** What the money paid, for the receipt; null where the list does not say (no receipt then). */
  description: string | null;
  /** What to hand back, as a policy worked it out; null when it names no amount, left empty then. */
  suggestedMinor?: number | null;
  /** The canceled registration a return settles: finance's follow-up of it is resolved with it. */
  settlesEnrollmentId?: string;
  title?: string;
  /** Said when no desk payment was taken; nothing is shown at all without it. */
  emptyText?: string | null;
}) {
  const mayRead = usePermissions().isPermitted('finance.read_tenders') === true;
  const tenders = useApiQuery({
    path: '/cash-tenders',
    request: { query: { ...filter, limit: 50 } },
    enabled: mayRead,
  });
  if (!mayRead) return null;
  if (tenders.data?.items.length === 0 && emptyText === null) return null;
  return (
    <section className="rf-panel" aria-label={title}>
      <h3>{title}</h3>
      <QueryBoundary
        query={tenders}
        label="the desk payments"
        empty={{ title: '', description: '' }}
      >
        {(data) =>
          data.items.length === 0 ? (
            <p>{emptyText}</p>
          ) : (
            <ul className="list" aria-label={title}>
              {data.items.map((tender) => (
                <DeskPayment
                  key={tender.id}
                  tender={tender}
                  description={description}
                  suggestedMinor={suggestedMinor}
                  settlesEnrollmentId={settlesEnrollmentId}
                />
              ))}
            </ul>
          )
        }
      </QueryBoundary>
    </section>
  );
}
