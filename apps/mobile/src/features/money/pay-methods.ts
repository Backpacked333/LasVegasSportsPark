/**
 * What a payment can be made with (handoff M 2b card row, M 3b; SPK-PAY-007, SPK-PAY-017
 * **Proposed**, PA-16, DEC-116; DEC-019). The server decides whether cards are taken
 * (`cards/useCardOffer.ts`); one list for the Pay sheet, Review, the balance and a team share.
 *
 * - **No card taken** (the default): nothing. Every pay surface shows "Pay at the front desk for
 *   now." Saved cards do not change that rule.
 * - **`saved_payment_methods` on**: the account's own saved cards (`GET /v1/me/payment-methods`: a
 *   provider reference with brand, last four and expiry; never a card number, §4.14), the default
 *   first. A payment names the card by its id.
 * - **The provider's own page**: "Credit or debit card", typed there (`cards/card-entry.ts`), after
 *   the saved cards. It pays once; a payment plan needs a saved card.
 * - **A development build with the API's stand-in provider**: that provider's scenarios while the
 *   capability is off (`features/money/dev`).
 */
import type { Schema } from '@sportspark/api-client';
import { useMemo } from 'react';
import { usePermissions } from '../../api/permissions';
import { useApiQuery, type ApiQueryResult } from '../../api/useApiQuery';
import { takesCards, useCardOffer, type CardOffer } from './cards/useCardOffer';
import { DEV_PAYMENT_CAPTIONS, DEV_PAYMENT_METHODS } from './dev';
import {
  chargeable,
  expiresCaption,
  savedCaption,
  savedMethodLabel,
  type SavedMethod,
} from './saved-methods';

export interface PayMethod {
  /** The saved method's id, `CARD_PAGE_KEY`, or the development scenario's token. */
  key: string;
  /** "Visa ending 4242". */
  label: string;
  /** Under the chosen method: "Saved · expires 08/28". */
  caption: string | null;
  /** Under a method in a list of others: "Expires 02/27". */
  listCaption: string | null;
  /** How the Pay button names it after a decline: "8810". */
  short: string;
  /** What the pay command sends for it. */
  body: { paymentMethodId: string } | { paymentMethodToken: string } | { cardPage: true };
  saved: SavedMethod | null;
}

export function savedPayMethod(method: SavedMethod): PayMethod {
  return {
    key: method.id,
    label: savedMethodLabel(method),
    caption: savedCaption(method),
    listCaption: expiresCaption(method),
    short: method.last4 ?? savedMethodLabel(method),
    body: { paymentMethodId: method.id },
    saved: method,
  };
}

export const CARD_PAGE_KEY = 'card_page';

/** A card typed on the provider's own page, for this payment only. */
export const CARD_PAGE_METHOD: PayMethod = {
  key: CARD_PAGE_KEY,
  label: 'Credit or debit card',
  caption: 'You enter it on a secure payment page',
  listCaption: 'You enter it on a secure payment page',
  short: 'another card',
  body: { cardPage: true },
  saved: null,
};

const DEV_METHODS: readonly PayMethod[] = (DEV_PAYMENT_METHODS ?? []).map((m) => ({
  key: m.token,
  label: m.label,
  caption: DEV_PAYMENT_CAPTIONS?.selected ?? null,
  listCaption: DEV_PAYMENT_CAPTIONS?.method ?? null,
  short: m.label,
  body: { paymentMethodToken: m.token },
  saved: null,
}));

/** The same choice for `POST /v1/registration-checkouts`. */
export function checkoutPaymentOf(
  method: PayMethod,
): NonNullable<Schema<'CreateCheckoutRequest'>['payment']> {
  if ('paymentMethodId' in method.body) {
    return { method: 'saved', paymentMethodId: method.body.paymentMethodId };
  }
  if ('paymentMethodToken' in method.body) {
    return { method: 'provider', paymentMethodToken: method.body.paymentMethodToken };
  }
  return { method: 'card_page' };
}

export interface PayMethods {
  /** Whether and how a card is taken here. */
  offer: CardOffer;
  /** A payment can be made in the app. */
  canPay: boolean;
  /** Saved cards are what this account pays with (the capability is on in a build that can pay). */
  savedOn: boolean;
  /** The methods to offer, the one to pick first at the top. */
  methods: readonly PayMethod[];
  /**
   * A fee may be split into instalments when paying it (SPK-PAY-018 **Proposed**, PA-16;
   * capability `pay_time_installments`): a plan always charges a saved card, so only with `savedOn`.
   */
  plansOn: boolean;
  /** The saved-cards read (only made while `savedOn` and `active`). */
  query: ApiQueryResult<'/me/payment-methods'>;
}

/** The methods a pay surface offers; `active` is whether the surface is open. */
export function usePayMethods(active: boolean): PayMethods {
  const offer = useCardOffer(active);
  const canPay = takesCards(offer);
  const permissions = usePermissions({ enabled: canPay });
  const savedOn = canPay && permissions.isCapabilityEnabled('saved_payment_methods') === true;
  const plansOn = savedOn && permissions.isCapabilityEnabled('pay_time_installments') === true;
  const query = useApiQuery({ path: '/me/payment-methods', enabled: savedOn && active });
  const items = query.data?.items;
  const page = offer.kind === 'page';
  const methods = useMemo(() => {
    if (!canPay) return [];
    const saved = savedOn ? chargeable(items).map(savedPayMethod) : [];
    if (page) return [...saved, CARD_PAGE_METHOD];
    return savedOn ? saved : DEV_METHODS;
  }, [canPay, savedOn, page, items]);
  return { offer, canPay, savedOn, plansOn, methods, query };
}
