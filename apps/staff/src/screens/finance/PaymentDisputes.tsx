/**
 * Card payments a customer's bank questioned (`GET /v1/payment-disputes`, finance.read_disputes;
 * SPK-PAY-008, SPK-PAY-010, SPK-PAY-011): one view of SCR-S-36. Each dispute says what the bank did,
 * by when it needs an answer, what is held or was lost, and the fee; the evidence is answered at the
 * payment provider, which the row says, because no provider account opens from here (DEC-019).
 *
 * A dispute never changes what a family owes by itself: a lost one asks finance to decide.
 */
import type { Schema } from '@sportspark/api-client';
import { useState } from 'react';
import { Link } from 'react-router';
import { usePermissions } from '../../api/permissions';
import { useApiPages } from '../../api/useApiPages';
import { SelectField } from '../../features/registration-finance/fields';
import { useInstant } from '../../features/registration-finance/facilities';
import { formatMoney } from '../../features/registration-finance/format';
import {
  DISPUTE_STATUS,
  disputeNextStep,
  disputeReason,
} from '../../features/registration-finance/labels';
import { ProviderReference } from '../../features/registration-finance/ProviderReference';
import { LoadMore } from '../../ui/LoadMore';
import { QueryBoundary } from '../../ui/QueryBoundary';
import { StatusBadge } from '../../ui/StatusBadge';

type Dispute = Schema<'PaymentDispute'>;
type DisputeFilter = 'open' | 'decided' | 'all';

const FILTERS: readonly { value: DisputeFilter; label: string }[] = [
  { value: 'open', label: 'Not decided yet' },
  { value: 'decided', label: 'Decided or closed' },
  { value: 'all', label: 'Every dispute' },
];

/** The money of a dispute in words: what the bank holds, what was lost, and the fee. */
function moneyWords(d: Dispute): string {
  return [
    d.withheldMinor > 0 ? `${formatMoney(d.withheldMinor, d.currency)} held by the bank` : null,
    d.lostMinor > 0 ? `${formatMoney(d.lostMinor, d.currency)} lost` : null,
    d.feeMinor > 0 ? `${formatMoney(d.feeMinor, d.currency)} dispute fee` : null,
  ]
    .filter((w) => w !== null)
    .join(' · ');
}

export function DisputeRow({ dispute, linked = true }: { dispute: Dispute; linked?: boolean }) {
  const instant = useInstant();
  const money = moneyWords(dispute);
  const next = disputeNextStep(dispute.status);
  return (
    <li aria-labelledby={`dispute-${dispute.id}`}>
      <div className="row-text">
        <span className="row-title" id={`dispute-${dispute.id}`}>
          {formatMoney(dispute.amountMinor, dispute.currency)} · {disputeReason(dispute.reason)}
        </span>
        <span>
          <StatusBadge {...DISPUTE_STATUS[dispute.status]} />
        </span>
        {next ? <span>{next}</span> : null}
        <span className="caption">
          Opened {instant(dispute.openedAt)}
          {dispute.replyBy && !dispute.resolvedAt ? ` · answer by ${instant(dispute.replyBy)}` : ''}
          {dispute.resolvedAt ? ` · decided ${instant(dispute.resolvedAt)}` : ''}
        </span>
        {money ? <span className="caption">{money}</span> : null}
        <span className="caption">
          At the payment provider: <ProviderReference reference={dispute.providerReference} />
        </span>
        {linked ? (
          <Link to={`/finance/payments/${dispute.paymentAttemptId}`}>Open the payment attempt</Link>
        ) : null}
      </div>
    </li>
  );
}

export function DisputesView() {
  const { mayRead } = usePermissions();
  const [state, setState] = useState<DisputeFilter>('open');
  const disputes = useApiPages({
    path: '/payment-disputes',
    request: { query: { state, limit: 50 } },
    enabled: mayRead('finance.read_disputes'),
  });
  return (
    <>
      <p className="caption">
        A customer&apos;s bank can question a card payment. While it is open the payment can&apos;t
        be refunded here, because the customer could get the money twice.
      </p>
      <SelectField
        label="Disputes"
        value={state}
        onChange={(v) => setState((v || 'open') as DisputeFilter)}
        options={FILTERS}
      />
      <QueryBoundary
        query={disputes}
        label="card disputes"
        isEmpty={(items) => items.length === 0}
        empty={{
          title: 'No card disputes',
          description:
            state === 'open'
              ? 'No card payment is being questioned by a bank now.'
              : 'No dispute matches.',
        }}
      >
        {(items) => (
          <ul className="list" aria-label="Card disputes">
            {items.map((d) => (
              <DisputeRow key={d.id} dispute={d} />
            ))}
          </ul>
        )}
      </QueryBoundary>
      <LoadMore pages={disputes} label="card disputes" />
    </>
  );
}

/** The disputes of one payment, on its own screen; nothing while there are none. */
export function PaymentDisputes({ paymentId }: { paymentId: string }) {
  const { mayRead } = usePermissions();
  const disputes = useApiPages({
    path: '/payment-disputes',
    request: { query: { paymentAttemptId: paymentId, state: 'all', limit: 50 } },
    enabled: mayRead('finance.read_disputes'),
  });
  if (disputes.error) {
    return (
      <section className="rf-panel" aria-labelledby="payment-disputes-title">
        <h3 id="payment-disputes-title">Card disputes</h3>
        <QueryBoundary
          query={disputes}
          label="card disputes of this payment"
          empty={{ title: '', description: '' }}
        >
          {() => null}
        </QueryBoundary>
      </section>
    );
  }
  const items = disputes.data ?? [];
  if (items.length === 0) return null;
  return (
    <section className="rf-panel" aria-labelledby="payment-disputes-title">
      <h3 id="payment-disputes-title">Card disputes</h3>
      <ul className="list" aria-label="Card disputes of this payment">
        {items.map((d) => (
          <DisputeRow key={d.id} dispute={d} linked={false} />
        ))}
      </ul>
    </section>
  );
}
