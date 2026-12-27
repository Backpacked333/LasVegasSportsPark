/**
 * What a payer does about a payment that waits for them (SPK-PAY-007, §4.11): open the card page or
 * their bank's page, ask the API what became of the payment, or close the card page to pay another
 * way. The outcome is always the API's answer, never the way the browser came back.
 */
import type { ApiError, Schema } from '@sportspark/api-client';
import { useCallback, useRef, useState } from 'react';
import { useApiCommand } from '../../../api/useApiCommand';
import { useApp } from '../../../providers/AppProviders';
import { PAYMENT_EFFECT_KEYS } from '../payment-effects';
import { mayOpen, type PaymentAction } from './card-entry';
import { hostedCardEntry } from './hosted-page';
import type { CardOffer } from './useCardOffer';

export type PaymentDetail = Schema<'PaymentDetail'>;

export const STEP_KEYS: readonly (readonly unknown[])[] = [
  ...PAYMENT_EFFECT_KEYS,
  ['api', '/payments/{id}'],
  ['api', '/registration-checkouts/{id}'],
  ['api', '/me/baskets'],
];

export type StepWork = 'page' | 'check' | 'close';

export function useCardStep(offer: CardOffer, onChanged: (payment: PaymentDetail) => void) {
  const { services } = useApp();
  const entry = services.cardEntry ?? hostedCardEntry;
  const pageOrigin = offer.kind === 'page' ? offer.pageOrigin : null;
  const check = useApiCommand('post', '/payments/{id}/check', { invalidate: STEP_KEYS });
  const close = useApiCommand('post', '/payments/{id}/close-page', { invalidate: STEP_KEYS });
  const [working, setWorking] = useState<StepWork | null>(null);
  const [failure, setFailure] = useState<{ work: StepWork; error: ApiError } | null>(null);
  const [notOpened, setNotOpened] = useState(false);
  /** Asked at least once after coming back, and still waiting. */
  const [stillWaiting, setStillWaiting] = useState(0);
  const busy = useRef(false);
  const changed = useRef(onChanged);
  changed.current = onChanged;

  const run = useCallback(async (work: StepWork, action: () => Promise<PaymentDetail | null>) => {
    if (busy.current) return;
    busy.current = true;
    setWorking(work);
    setFailure(null);
    setNotOpened(false);
    try {
      const payment = await action();
      if (!payment) return;
      if (payment.status === 'action_required') setStillWaiting((n) => n + 1);
      changed.current(payment);
    } catch (error) {
      setFailure({ work, error: error as ApiError });
    } finally {
      busy.current = false;
      setWorking(null);
    }
  }, []);

  const ask = (paymentId: string) => check.submit({ path: { id: paymentId } });

  return {
    working,
    failure,
    notOpened,
    stillWaiting,
    /** Opens the page and, once the person is back, asks what became of the payment. */
    open: (paymentId: string, action: PaymentAction) =>
      run('page', async () => {
        try {
          if (!mayOpen(action, pageOrigin)) throw new Error('not an address this app opens');
          await entry.open(action.url, { payment: paymentId });
        } catch {
          // Never the cause: it could hold the address.
          setNotOpened(true);
          return null;
        }
        return ask(paymentId);
      }),
    check: (paymentId: string) => run('check', () => ask(paymentId)),
    /** Closes the card page so the payment can be made another way. */
    closePage: (paymentId: string) =>
      run('close', () => close.submit({ path: { id: paymentId }, body: {} })),
  };
}
