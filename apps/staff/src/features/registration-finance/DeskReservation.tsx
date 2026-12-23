/**
 * A place the family pays for at the front desk (SPK-REG-006, SPK-PAY-012): the code they say, the
 * deadline in the facility's time, and, for a held basket that is not reserved yet, reserving it
 * for them (a family on the phone) instead of letting the ten-minute hold run out.
 */
import type { Schema } from '@sportspark/api-client';
import { useApiCommand } from '../../api/useApiCommand';
import { useApiQuery } from '../../api/useApiQuery';
import { Button } from '../../ui/Button';
import { StatusBadge } from '../../ui/StatusBadge';
import { CommandError } from './CommandError';
import { formatInstant } from './format';
import { OfflineCaption, useOnline } from './offline';

type Basket = Schema<'Basket'>;
type Reservation = Schema<'DeskReservation'>;

/** "K7M4QP" as people say it: "K7M-4QP". */
export function deskCode(code: string): string {
  return `${code.slice(0, 3)}-${code.slice(3)}`;
}

/** "2 h left", "35 min left", or "Time is up". */
export function timeLeft(payBy: string, now: Date): { text: string; soon: boolean } {
  const minutes = Math.floor((Date.parse(payBy) - now.getTime()) / 60_000);
  if (minutes < 1) return { text: 'Time is up', soon: true };
  if (minutes < 60) return { text: `${minutes} min left`, soon: true };
  const hours = Math.floor(minutes / 60);
  return hours < 48
    ? { text: `${hours} h left`, soon: hours < 3 }
    : { text: `${Math.floor(hours / 24)} days left`, soon: false };
}

export function ReservationNote({ reservation }: { reservation: Reservation }) {
  const payBy = formatInstant(reservation.payBy, reservation.facility.timezone);
  if (reservation.status === 'paid') {
    return (
      <p>
        <StatusBadge tone="success" label="Paid at the front desk" />{' '}
        <span className="caption">Code {deskCode(reservation.code)}</span>
      </p>
    );
  }
  if (reservation.status !== 'waiting') {
    return (
      <p>
        <StatusBadge
          tone="neutral"
          label={reservation.status === 'expired' ? 'Not paid in time' : 'Reservation released'}
        />{' '}
        <span className="caption">
          Code {deskCode(reservation.code)}, to be paid by {payBy}.
        </span>
      </p>
    );
  }
  return (
    <p>
      <StatusBadge tone="info" label="Reserved, waiting to pay" />{' '}
      <span>
        Code <b>{deskCode(reservation.code)}</b>. Pay at {reservation.facility.name} by {payBy}, or
        the place is released.
      </span>
    </p>
  );
}

export function DeskReservationPanel({ basket }: { basket: Basket }) {
  const online = useOnline();
  const reservation = basket.deskReservation ?? null;
  const offer = basket.status === 'held' && reservation?.status !== 'waiting';
  const option = useApiQuery({
    path: '/baskets/{id}/desk-reservation',
    request: { path: { id: basket.id } },
    enabled: offer,
  });
  const reserve = useApiCommand('post', '/baskets/{id}/reserve-for-desk', {
    invalidate: [
      ['api', '/baskets/{id}'],
      ['api', '/desk-reservations'],
    ],
  });
  const terms = option.data?.available ? option.data : null;
  if (!reservation && !terms && !reserve.error) return null;
  return (
    <section className="rf-panel" aria-label="Pay at the front desk">
      {reservation ? <ReservationNote reservation={reservation} /> : null}
      {offer && terms?.payBy ? (
        <>
          <p>
            Not paying now? Reserve the place until{' '}
            {formatInstant(terms.payBy, terms.facility?.timezone)}. The family gets a code and pays
            at the front desk.
          </p>
          <div className="rf-actions">
            <Button
              variant="secondary"
              busy={reserve.isProcessing}
              disabled={!online}
              onClick={() => {
                reserve
                  .submit({
                    path: { id: basket.id },
                    body: { expectedRevision: basket.revision },
                  })
                  .catch(() => undefined);
              }}
            >
              Reserve and pay later
            </Button>
          </div>
          <OfflineCaption action="reserving the place" />
        </>
      ) : null}
      <CommandError error={reserve.error} />
    </section>
  );
}
