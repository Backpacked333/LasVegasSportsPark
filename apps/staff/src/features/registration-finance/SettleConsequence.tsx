/**
 * Settling the money of a canceled or changed place from its follow-up (SPK-REG-010, SPK-PAY-008,
 * SPK-PAY-004, §4.7 invariant 12): the exception names the registration, the payer and what was
 * accepted, so staff finish it here instead of retyping it.
 *
 * - The new place costs more: the difference is charged to the payer, filled in, for that one
 *   change, so it cannot be charged twice; the follow-up is then resolved with a note.
 * - Money goes back: the payments taken at the desk for the place are listed, with the accepted
 *   amount filled in. Returning money for a canceled place resolves its follow-up by itself.
 *
 * A card paid in the app is refunded on its payment, and a credit is given on Credits.
 */
import type { Schema } from '@sportspark/api-client';
import { Link } from 'react-router';
import { useApiCommand } from '../../api/useApiCommand';
import { useApiQuery } from '../../api/useApiQuery';
import { StatusBadge } from '../../ui/StatusBadge';
import { ChargeForm, useMayCharge } from './ChargeForm';
import { CommandError } from './CommandError';
import { DeskPayments } from './DeskPayments';
import { formatMoney } from './format';
import { PersonName } from './names';

type Exception = Schema<'OperationalException'>;

const CANCELED = 'enrollment.cancellation_consequence_pending';
const CHANGED = 'enrollment.transfer_consequence_pending';

interface Consequence {
  kind: string;
  amountMinor: number | null;
  currency: string;
  explanation: string | null;
}

const text = (value: unknown): string | null => (typeof value === 'string' && value ? value : null);

function consequenceOf(details: Exception['details']): Consequence | null {
  const c = details.consequence as Record<string, unknown> | undefined;
  const kind = text(c?.kind);
  if (!c || !kind) return null;
  return {
    kind,
    amountMinor: typeof c.amountMinor === 'number' ? c.amountMinor : null,
    currency: text(c.currency) ?? 'USD',
    explanation: text(c.explanation),
  };
}

export function SettleConsequence({
  exception,
  mayResolve,
  onResolved,
}: {
  exception: Exception;
  /** Whether the API lets the viewer resolve this exception now. */
  mayResolve: boolean;
  /** Query keys to read again once it is resolved are the caller's; it is told here. */
  onResolved?: () => void;
}) {
  const consequence = consequenceOf(exception.details);
  if (!consequence) return null;
  if (exception.category === CHANGED && consequence.kind === 'charge') {
    return (
      <ChargeDifference
        exception={exception}
        consequence={consequence}
        mayResolve={mayResolve}
        onResolved={onResolved}
      />
    );
  }
  if (exception.category !== CANCELED && exception.category !== CHANGED) return null;
  const orderId = text(exception.details.orderRef);
  const open = exception.status === 'open' || exception.status === 'acknowledged';
  return (
    <section className="panel" aria-labelledby="settle-title">
      <h3 id="settle-title">Settle the money</h3>
      <WhatWasBought
        enrollmentId={
          text(exception.details.enrollmentId) ?? text(exception.details.fromEnrollmentId)
        }
      />
      {consequence.amountMinor === null && consequence.explanation ? (
        <p>{consequence.explanation}</p>
      ) : null}
      <p>
        {consequence.amountMinor !== null
          ? `${formatMoney(consequence.amountMinor, consequence.currency)} goes back to the family (${consequence.kind === 'credit' ? 'as a credit' : 'as a refund'}).`
          : 'Decide what goes back.'}{' '}
        <Link to="/finance/credits">Give a credit</Link>
        {orderId ? (
          <>
            {' '}
            or <Link to={`/finance/orders/${orderId}`}>open the order and its payments</Link>
          </>
        ) : null}
        .
      </p>
      {orderId ? (
        <DeskPayments
          filter={{ orderId }}
          description="Registration"
          suggestedMinor={consequence.amountMinor}
          settlesEnrollmentId={
            open && exception.category === CANCELED
              ? (text(exception.details.enrollmentId) ?? undefined)
              : undefined
          }
          emptyText="Nothing was paid at the desk for this place."
        />
      ) : null}
    </section>
  );
}

/**
 * Whose place it was, and how many of its sessions were held before it ended: what the amount is
 * decided from when the policy leaves it to staff (SPK-REG-010). A makeup the place gave outlives it
 * until staff take it back (SPK-YOUTH-004), so it is named here: its session is not paid back and
 * made up as well. Nothing for a role that may not read the registration.
 */
function WhatWasBought({ enrollmentId }: { enrollmentId: string | null }) {
  const enrollment = useApiQuery({
    path: '/enrollments/{id}',
    request: { path: { id: enrollmentId ?? '' } },
    enabled: enrollmentId !== null,
  });
  const offeringId = enrollment.data?.offeringId;
  const sessions = useApiQuery({
    path: '/offerings/{id}/sessions',
    request: { path: { id: offeringId ?? '' } },
    enabled: offeringId !== undefined,
  });
  const participant = enrollment.data?.participantPersonId;
  const makeups = useApiQuery({
    path: '/makeup-entitlements',
    request: { query: { participantPersonId: participant ?? '' } },
    enabled: participant !== undefined,
  });
  if (!enrollment.data) return null;
  const usable = (makeups.data ?? []).filter(
    (m) => m.originatingEnrollmentId === enrollmentId && m.status === 'active',
  ).length;
  const { participantPersonId, offering, canceledAt, selectedSessionIds } = enrollment.data;
  const mine = (sessions.data ?? []).filter(
    (s) => !selectedSessionIds || selectedSessionIds.includes(s.id),
  );
  const until = canceledAt ? Date.parse(canceledAt) : null;
  const canceled = mine.filter((s) => s.status === 'canceled').length;
  const held = mine.filter(
    (s) => s.status !== 'canceled' && until !== null && Date.parse(s.scheduledEnd) <= until,
  ).length;
  return (
    <p>
      <PersonName id={participantPersonId} /> · {offering?.name ?? 'the activity'}
      {mine.length > 0 && until !== null ? (
        <>
          <br />
          {held} of {mine.length} sessions were held before the registration ended
          {canceled > 0 ? `; ${canceled} ${canceled === 1 ? 'was' : 'were'} canceled` : ''}.
        </>
      ) : null}
      {usable > 0 ? (
        <>
          <br />
          {usable === 1 ? 'One makeup' : `${usable} makeups`} given for this place can still be
          used. Leave {usable === 1 ? 'its session' : 'those sessions'} out of the amount, or have{' '}
          {usable === 1 ? 'it' : 'them'} taken back on{' '}
          <Link to={`/registrations/enrollments/${enrollmentId}`}>the registration</Link>.
        </>
      ) : null}
    </p>
  );
}

function ChargeDifference({
  exception,
  consequence,
  mayResolve,
  onResolved,
}: {
  exception: Exception;
  consequence: Consequence;
  mayResolve: boolean;
  onResolved?: () => void;
}) {
  const mayCharge = useMayCharge();
  const toEnrollmentId = text(exception.details.toEnrollmentId);
  const payer = text(exception.details.payerPersonId);
  const enrollment = useApiQuery({
    path: '/enrollments/{id}',
    request: { path: { id: toEnrollmentId ?? '' } },
    enabled: mayCharge && toEnrollmentId !== null,
  });
  const resolve = useApiCommand('post', '/exceptions/{id}/resolve', {
    invalidate: [
      ['api', '/exceptions/{id}'],
      ['api', '/exceptions'],
      ['api', '/today'],
    ],
  });
  const open = exception.status === 'open' || exception.status === 'acknowledged';
  const named = enrollment.data !== undefined || enrollment.error !== null;
  if (!mayCharge || !toEnrollmentId || !payer || (!open && !resolve.data)) return null;
  const className = enrollment.data?.offering?.name;
  return (
    <section className="panel" aria-labelledby="settle-title">
      <h3 id="settle-title">Charge the difference</h3>
      <p>
        The family changed to a place that costs more
        {consequence.amountMinor !== null
          ? ` and accepted ${formatMoney(consequence.amountMinor, consequence.currency)}`
          : ''}
        . Charge it here, then take the payment at the desk.
      </p>
      {named ? (
        <ChargeForm
          debtor={{ kind: 'person', personId: payer }}
          payerPersonId={payer}
          source={{ kind: 'manual', id: toEnrollmentId }}
          description={className ? `Price difference: change to ${className}` : 'Price difference'}
          amountMinor={consequence.amountMinor ?? undefined}
          currency={consequence.currency}
          onCharged={(obligation) => {
            if (!mayResolve) return;
            resolve
              .submit({
                path: { id: exception.id },
                body: {
                  expectedRevision: exception.revision,
                  reason: `Charged ${formatMoney(obligation.totals.amountMinor, obligation.totals.currency)} to the family (balance ${obligation.id}).`,
                },
              })
              .then(() => onResolved?.())
              .catch(() => undefined);
          }}
        />
      ) : (
        <p aria-busy="true">Loading the new place…</p>
      )}
      {resolve.data ? (
        <p role="status">
          <StatusBadge tone="success" label="This follow-up is resolved" />
        </p>
      ) : null}
      <CommandError
        error={resolve.error}
        onRetry={() => void resolve.resend().catch(() => undefined)}
      />
    </section>
  );
}
