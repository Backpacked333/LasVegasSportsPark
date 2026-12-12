/**
 * What this build can pay with (handoff M 2b card row, M 3b; SPK-PAY-017 **Proposed**, PA-16,
 * DEC-116; DEC-019).
 *
 * - **Release builds**: nothing. The payment provider and its hosted card entry are not selected
 *   (DEC-019), so paying in the app is not offered and every pay surface shows "Pay at the front
 *   desk for now." Saved methods do not change that rule.
 * - **Development builds, `saved_payment_methods` on**: the account's own saved cards
 *   (`GET /v1/me/payment-methods`: a provider reference with brand, last four and expiry; never a
 *   card number, §4.14), the default first. A payment names the card by its id.
 * - **Development builds, capability off or not read yet**: the fake provider's scenarios, as
 *   before (`features/money/dev`).
 */
import { useMemo } from 'react';
import { usePermissions } from '../../api/permissions';
import { useApiQuery, type ApiQueryResult } from '../../api/useApiQuery';
import { DEV_PAYMENT_CAPTIONS, DEV_PAYMENT_METHODS } from './dev';
import {
  chargeable,
  expiresCaption,
  savedCaption,
  savedMethodLabel,
  type SavedMethod,
} from './saved-methods';

/** DEC-019: whether this build can take a payment at all (development builds only). */
export const IN_APP_PAYMENT = (DEV_PAYMENT_METHODS ?? null) !== null;

export interface PayMethod {
  /** The saved method's id, or the development scenario's token. */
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
  body: { paymentMethodId: string } | { paymentMethodToken: string };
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

const DEV_METHODS: readonly PayMethod[] = (DEV_PAYMENT_METHODS ?? []).map((m) => ({
  key: m.token,
  label: m.label,
  caption: DEV_PAYMENT_CAPTIONS?.selected ?? null,
  listCaption: DEV_PAYMENT_CAPTIONS?.method ?? null,
  short: m.label,
  body: { paymentMethodToken: m.token },
  saved: null,
}));

export interface PayMethods {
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
  const permissions = usePermissions({ enabled: IN_APP_PAYMENT });
  const savedOn =
    IN_APP_PAYMENT && permissions.isCapabilityEnabled('saved_payment_methods') === true;
  const plansOn = savedOn && permissions.isCapabilityEnabled('pay_time_installments') === true;
  const query = useApiQuery({ path: '/me/payment-methods', enabled: savedOn && active });
  const items = query.data?.items;
  const methods = useMemo(
    () => (savedOn ? chargeable(items).map(savedPayMethod) : DEV_METHODS),
    [savedOn, items],
  );
  return { savedOn, plansOn, methods, query };
}
