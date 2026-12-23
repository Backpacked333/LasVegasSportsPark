/**
 * The words of a place reserved for paying at the front desk (SPK-REG-006, SPK-PAY-012), shared by
 * the cart, "In progress" and the registrations list. The deadline is the API's, on the facility's
 * clock (SPK-SCHED-008).
 */
import type { Schema } from '@sportspark/api-client';
import { formatDay, formatTime } from '../today/time';

type Basket = Schema<'Basket'>;
export type DeskReservation = Schema<'DeskReservation'>;

/** "K7M-4QP": read out in two halves; the desk ignores the dash. */
export function deskCode(code: string): string {
  return code.length === 6 ? `${code.slice(0, 3)}-${code.slice(3)}` : code;
}

/** "K 7 M, 4 Q P": a screen reader spells the code instead of trying to say it. */
export function spokenDeskCode(code: string): string {
  const spell = (part: string) => [...part].join(' ');
  return code.length === 6 ? `${spell(code.slice(0, 3))}, ${spell(code.slice(3))}` : spell(code);
}

/** "9:00 PM, Thu, Dec 24" on the facility's clock. */
export function payByWords(payBy: string, zone: string): string {
  return `${formatTime(payBy, zone)}, ${formatDay(payBy, zone)}`;
}

/** The cart's reservation while its place is still kept for paying at the desk. */
export function waitingReservation(
  basket: Pick<Basket, 'status' | 'deskReservation'> | null | undefined,
): DeskReservation | null {
  const reservation = basket?.deskReservation ?? null;
  return reservation?.status === 'waiting' && basket?.status === 'held' ? reservation : null;
}

/** "Reserved. Pay at the front desk by 9:00 PM, Thu, Dec 24." */
export function reservedLabel(reservation: DeskReservation): string {
  return `Reserved. Pay at the front desk by ${payByWords(reservation.payBy, reservation.facility.timezone)}`;
}
