/**
 * Finishing a registration at the desk after its card payment failed (SPK-PAY-012, SPK-PAY-007,
 * §4.11): the same checkout is paid with cash, a check or the complex's own terminal
 * (`POST /v1/registration-checkouts/{id}/payments` with `tender`), so the held place, the order and
 * the price stay the ones the family saw. Never offered while a card payment is on its way or its
 * result is unknown, nor once the held place ran out; the API refuses it then too.
 */
import type { Schema } from '@sportspark/api-client';
import { Link } from 'react-router';
import { usePermissions } from '../../api/permissions';
import { useApiCommand } from '../../api/useApiCommand';
import { useApiQuery } from '../../api/useApiQuery';
import { useNow } from '../../providers/AppProviders';
import { Button } from '../../ui/Button';
import { StatusBadge } from '../../ui/StatusBadge';
import { CommandError } from './CommandError';
import { useInstant } from './facilities';
import { formatMoney } from './format';
import { OfflineCaption, useOnline } from './offline';
import { LockedNote, outcomePending, useSameRequest } from './sameRequest';
import { TenderFields, useTender } from './TenderFields';

type Checkout = Schema<'Checkout'>;

/** The checkout waits for money and no card payment of it can still go through. */
export function canFinishAtDesk(checkout: Checkout): boolean {
  return (
    checkout.status === 'awaiting_payment' &&
    (checkout.payment === null || ['failed', 'canceled'].includes(checkout.payment.status))
  );
}

/** The checkout a refused payment names: it was started with another way of paying. */
export function existingCheckoutOf(
  error: { code: string; details?: unknown } | null | undefined,
): string | null {
  const details = error?.details as { code?: unknown; checkoutId?: unknown } | undefined;
  return error?.code === 'RESOURCE_CONFLICT' &&
    details?.code === 'CHECKOUT_EXISTS' &&
    typeof details.checkoutId === 'string'
    ? details.checkoutId
    : null;
}

export function FinishCheckoutAtDesk({
  checkout,
  facilityId,
  heldUntil,
}: {
  checkout: Checkout;
  facilityId?: string | null;
  /** When the held place runs out; after that nothing may be taken for it (SPK-AT-006). */
  heldUntil: string | null;
}) {
  const online = useOnline();
  const now = useNow();
  const instant = useInstant();
  const mayTake = usePermissions().isPermitted('finance.record_tender') === true;
  const tender = useTender(facilityId);
  const order = useApiQuery({ path: '/orders/{id}', request: { path: { id: checkout.orderId } } });
  const pay = useApiCommand('post', '/registration-checkouts/{id}/payments', {
    invalidate: [
      ['api', '/registration-checkouts/{id}'],
      ['api', '/baskets/{id}'],
      ['api', '/orders/{id}'],
      ['api', '/operations/{id}'],
      ['api', '/payments'],
      ['api', '/desk-reservations'],
    ],
  });
  const same = useSameRequest(pay.submit);
  const locked = outcomePending(pay.error);
  if (!canFinishAtDesk(checkout)) return null;
  const placeGone = heldUntil !== null && new Date(heldUntil) <= now;
  if (placeGone || !mayTake) {
    return (
      <section className="rf-panel" aria-label="Card payment that did not go through">
        <p>
          <StatusBadge tone="warning" label="The card payment did not go through" />
        </p>
        {placeGone ? (
          <p>
            Nothing was charged, and the place was only held until {instant(heldUntil)}. Do not take
            money for it here. This registration closes by itself a few minutes after that, or{' '}
            <Link to={`/finance/checkouts/${checkout.id}`}>close it now</Link>; then register again.
          </p>
        ) : (
          <p>
            Nothing was charged. A colleague who takes payments can finish the registration here.
          </p>
        )}
      </section>
    );
  }
  const due = order.data ? formatMoney(order.data.dueNowMinor, order.data.currency) : null;
  return (
    <form
      noValidate
      className="rf-panel"
      aria-label="Take payment at the desk"
      onSubmit={(event) => {
        event.preventDefault();
        const taken = tender.check();
        if (!taken) return;
        same.send({ path: { id: checkout.id }, body: { tender: taken } }).catch(() => undefined);
      }}
    >
      <p>
        <StatusBadge tone="warning" label="The card payment did not go through" />
      </p>
      <p>
        Nothing was charged. The place is still held for a short time: take{' '}
        {due ? <b>{due}</b> : 'the payment'} here to finish the registration.
      </p>
      <fieldset className="rf-plain" disabled={locked}>
        <TenderFields tender={tender} />
        <div className="rf-actions">
          <Button type="submit" busy={pay.isProcessing} disabled={!online || locked}>
            Take payment at the desk
          </Button>
        </div>
      </fieldset>
      <OfflineCaption action="taking the payment" />
      <LockedNote
        error={pay.error}
        reread={pay.reread}
        onNewRequest={() => {
          pay.reset();
          same.forget();
        }}
      />
      <CommandError error={pay.error} currency={order.data?.currency} onRetry={same.retry} />
    </form>
  );
}
