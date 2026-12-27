/**
 * Which kinds are booked rather than registered for; shared by the class page and the basket.
 */
import type { Schema } from '@sportspark/api-client';

type Offering = Schema<'Offering'>;

/** Kinds that are booked (a trial, a pickup game, a rental, a party) rather than registered for. */
export const BOOKED_KINDS: ReadonlySet<Offering['kind']> = new Set([
  'trial',
  'pickup',
  'rental',
  'party',
]);
