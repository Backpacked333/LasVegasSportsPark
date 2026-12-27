/**
 * Taking a payment on a balance at the desk (`POST /v1/cash-tenders`; SPK-PAY-012, SPK-PAY-004,
 * SPK-PAY-005): cash, a check, or a card on the complex's own terminal.
 *
 * - The amount starts at what is still owed. On a team fee the players share, picking a player
 *   fills in their share and settles exactly that request.
 * - More than is owed is most often a typing mistake: the form says so and asks before it is sent;
 *   the extra is then kept as a credit that finance approves.
 * - After the payment the receipt is shown, ready to print. Nothing is said to be paid before the
 *   API answered; while the answer is unknown the form stays locked (`sameRequest.tsx`).
 * - Offered only to the roles that may record money (`finance.record_tender`), and only while the
 *   balance is open and no card payment for it is on its way. One that still waits for its payer (a
 *   card page left open, a bank's question) does not count: the API closes it at the provider before
 *   it takes the desk payment, and refuses when it can't (SPK-PAY-007, SPK-PAY-012).
 * - The balance of a registration that is still being paid is paid on that registration, which
 *   confirms the place with it (§4.11, SPK-PAY-005): the API takes no money for it here, so this
 *   links there instead of showing a form.
 */
import type { Schema } from '@sportspark/api-client';
import { useState } from 'react';
import { Link } from 'react-router';
import { usePermissions } from '../../api/permissions';
import { useApiCommand } from '../../api/useApiCommand';
import { useApiQuery } from '../../api/useApiQuery';
import { Button } from '../../ui/Button';
import { StatusBadge } from '../../ui/StatusBadge';
import { nameOf, usePersonNames } from '../operations/context';
import { CommandError, fieldErrorsOf } from './CommandError';
import { DeskReceipt } from './DeskReceipt';
import { CheckboxField, SelectField, TextField } from './fields';
import { amountText, formatMoney, parseMoneyInput } from './format';
import { OfflineCaption, useOnline } from './offline';
import { PERSON_REFERENCE, PersonReferenceField } from './PersonSearch';
import { LockedNote, outcomePending, useSameRequest } from './sameRequest';
import { TenderFields, useTender } from './TenderFields';

type Obligation = Schema<'Obligation'>;
type CashTender = Schema<'CashTender'>;

/** Whether the signed-in person may record money taken at the desk. */
export function useMayTakePayment(): boolean {
  return usePermissions().isPermitted('finance.record_tender') === true;
}

export function TakePayment({ obligation }: { obligation: Obligation }) {
  const mayTake = useMayTakePayment();
  const [taken, setTaken] = useState<CashTender | null>(null);
  const inTheWay = obligation.liveAttempt && obligation.liveAttempt.status !== 'action_required';
  const payable = obligation.status === 'open' && obligation.totals.remainingMinor > 0 && !inTheWay;
  const order = useApiQuery({
    path: '/orders/{id}',
    request: { path: { id: obligation.orderId ?? '' } },
    enabled: mayTake && payable && obligation.orderId !== null,
  });
  if (!mayTake || (!payable && !taken) || (!taken && order.isLoading)) return null;
  if (!taken && order.data?.paymentStatus === 'awaiting_payment') {
    return (
      <section className="rf-panel" aria-labelledby="take-payment-title">
        <h3 id="take-payment-title">Take a payment</h3>
        <p>
          This is for a registration or booking that is not finished yet. Take the payment there, so
          the place is confirmed with it.
        </p>
        <Link
          className="button button-primary"
          to={`/registrations/assisted/${order.data.basketId}`}
        >
          Go to the payment
        </Link>
      </section>
    );
  }
  return (
    <section className="rf-panel" aria-labelledby="take-payment-title">
      <h3 id="take-payment-title">Take a payment</h3>
      {taken ? (
        <div role="status">
          <StatusBadge
            tone="success"
            label={`Payment recorded: ${formatMoney(taken.amountMinor, taken.currency)}`}
          />
          <p>
            {obligation.totals.remainingMinor > 0
              ? `Still owed: ${formatMoney(obligation.totals.remainingMinor, obligation.totals.currency)}.`
              : 'Nothing is owed any more.'}{' '}
            {taken.receipt && taken.receipt.excessMinor > 0
              ? `${formatMoney(taken.receipt.excessMinor, taken.currency)} was more than was owed; it is kept as a credit until finance decides.`
              : ''}
          </p>
          <DeskReceipt tenders={[taken]} description={obligation.description} />
          {payable ? (
            <Button variant="secondary" onClick={() => setTaken(null)}>
              Take another payment
            </Button>
          ) : null}
        </div>
      ) : (
        <TakePaymentForm obligation={obligation} onTaken={setTaken} />
      )}
    </section>
  );
}

function TakePaymentForm({
  obligation,
  onTaken,
}: {
  obligation: Obligation;
  onTaken: (tender: CashTender) => void;
}) {
  const online = useOnline();
  const tender = useTender();
  const { currency, remainingMinor } = obligation.totals;
  const team = obligation.debtor.kind === 'team_entry';
  const shares = (obligation.contributions ?? []).filter((c) => c.status === 'requested');
  const names = usePersonNames(shares.map((c) => c.requestedPersonId));
  const [amount, setAmount] = useState(amountText(remainingMinor, currency));
  const [shareId, setShareId] = useState('');
  const [payer, setPayer] = useState(obligation.responsiblePayerPersonId ?? '');
  const [extraTaken, setExtraTaken] = useState(false);
  const [local, setLocal] = useState<Record<string, string>>({});
  const record = useApiCommand('post', '/cash-tenders', {
    invalidate: [
      ['api', '/obligations'],
      ['api', '/obligations/{id}'],
      ['api', '/cash-tenders'],
      ['api', '/orders/{id}'],
      // A card page the family had open is stopped by it (SPK-PAY-012).
      ['api', '/payments'],
      ['api', '/payments/{id}'],
      ['api', '/finance/reconciliation-report'],
    ],
  });
  const server = fieldErrorsOf(record.error);
  const same = useSameRequest(record.submit);
  const locked = outcomePending(record.error);
  const minor = parseMoneyInput(amount, currency);
  const extraMinor = minor !== null ? Math.max(0, minor - remainingMinor) : 0;

  const pickShare = (id: string) => {
    setShareId(id);
    const share = shares.find((c) => c.id === id);
    setAmount(amountText(Math.min(share?.amountMinor ?? remainingMinor, remainingMinor), currency));
    setExtraTaken(false);
  };

  const submit = () => {
    const errors: Record<string, string> = {};
    if (minor === null) errors.amountMinor = 'Enter an amount above zero.';
    if (extraMinor > 0 && !extraTaken)
      errors.amountMinor = `Only ${formatMoney(remainingMinor, currency)} is still owed. Correct the amount, or confirm the extra below.`;
    const payerId = payer.trim();
    if (team && !shareId && !PERSON_REFERENCE.test(payerId)) errors.payer = 'Choose who paid.';
    setLocal(errors);
    const taken = tender.check();
    if (minor === null || !taken || Object.keys(errors).length > 0) return;
    same
      .send({
        body: {
          obligationId: obligation.id,
          ...taken,
          amountMinor: minor,
          currency,
          ...(shareId ? { contributionRequestId: shareId } : {}),
          ...(team && !shareId ? { payerPersonId: payerId } : {}),
          ...(extraMinor > 0 ? { acceptExcess: true } : {}),
        },
      })
      .then((made) => onTaken(made as CashTender))
      .catch(() => undefined);
  };

  return (
    <form
      noValidate
      aria-label="Take a payment"
      onSubmit={(event) => {
        event.preventDefault();
        submit();
      }}
    >
      <fieldset className="rf-plain" disabled={locked}>
        {shares.length > 0 ? (
          <SelectField
            label="Whose share"
            value={shareId}
            placeholder="Not one player's share"
            hint="Choosing a player fills in their share and marks it paid."
            onChange={pickShare}
            options={shares.map((c) => ({
              value: c.id,
              label: `${nameOf(names, c.requestedPersonId, 'Player')}: ${formatMoney(c.amountMinor, c.currency)}`,
            }))}
          />
        ) : null}
        <TextField
          label={`Amount taken (${currency})`}
          inputMode="decimal"
          required
          hint={`${formatMoney(remainingMinor, currency)} is still owed.`}
          value={amount}
          onChange={(value) => {
            setAmount(value);
            setExtraTaken(false);
          }}
          error={local.amountMinor ?? server.amountMinor}
        />
        {extraMinor > 0 ? (
          <CheckboxField
            label={`We really took ${formatMoney(extraMinor, currency)} more than is owed`}
            hint="The extra is kept as a credit for the person who paid, until finance decides."
            checked={extraTaken}
            onChange={setExtraTaken}
          />
        ) : null}
        <TenderFields tender={tender} />
        {team && !shareId ? (
          <PersonReferenceField
            label="Who paid"
            person="Payer"
            required
            value={payer}
            onChange={setPayer}
            error={local.payer ?? server.payerPersonId}
          />
        ) : null}
        <div className="rf-actions">
          <Button type="submit" busy={record.isProcessing} disabled={!online || locked}>
            Record the payment
          </Button>
        </div>
      </fieldset>
      <OfflineCaption action="recording a payment" />
      <LockedNote
        error={record.error}
        reread={record.reread}
        onNewRequest={() => {
          record.reset();
          same.forget();
        }}
      />
      <CommandError
        error={record.error}
        currency={currency}
        onRetry={same.retry}
        onReload={() => void record.reread().then(() => record.reset())}
      />
    </form>
  );
}
