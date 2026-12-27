/**
 * Whether a card can be used here, and how it is entered (`GET /v1/payment-configuration`;
 * SPK-PAY-007, §5.2; DEC-019). The server decides, so cards are switched on or off in every
 * installed app without a new release:
 *
 * - `page`: the provider's own page (`card-entry.ts`);
 * - `test`: the API runs its stand-in provider and this is a development build, which offers the
 *   stand-in's scenarios (`features/money/dev`). A build families install never offers them;
 * - `none`: no card is taken; every pay surface says to pay at the front desk;
 * - `loading` and `unreachable`: not known yet. No card is offered, and "unreachable" says so with
 *   "Try again" instead of claiming that cards are not taken.
 */
import { useApiQuery } from '../../../api/useApiQuery';
import { DEV_PAYMENT_METHODS } from '../dev';

export type CardOffer =
  | { kind: 'loading' }
  | { kind: 'none' }
  | { kind: 'unreachable'; retry: () => void; retrying: boolean }
  | { kind: 'test' }
  | { kind: 'page'; pageOrigin: string };

/** How long an answer is used before the app asks again (a freshness, not a policy). */
const FRESH_MS = 60_000;

export function useCardOffer(enabled = true): CardOffer {
  const query = useApiQuery({ path: '/payment-configuration', enabled, staleTime: FRESH_MS });
  const cards = query.data?.cards;
  if (!cards) {
    return query.isError
      ? {
          kind: 'unreachable',
          retry: () => void query.refetch(),
          retrying: query.fetchStatus === 'fetching',
        }
      : { kind: 'loading' };
  }
  if (cards.accepted && cards.entry === 'hosted_page' && cards.pageOrigin) {
    return { kind: 'page', pageOrigin: cards.pageOrigin };
  }
  if (cards.accepted && cards.entry === 'test_token' && (DEV_PAYMENT_METHODS ?? null) !== null) {
    return { kind: 'test' };
  }
  return { kind: 'none' };
}

/** Whether a payment can be made in the app at all. */
export function takesCards(offer: CardOffer): boolean {
  return offer.kind === 'page' || offer.kind === 'test';
}
