/**
 * The way back from the provider's page in a browser (SPK-PAY-007, SPK-UX-008, §4.11; ADR-010). The
 * address names a payment or a card by its id and proves nothing, so this screen says "We are
 * checking", asks the API what became of it and goes on to where that is shown: the registration,
 * the team share, the payment, or the place the card was asked for. It works in another tab too:
 * a bank's own app may open one.
 *
 * On a phone the page's window closes by itself and nothing leads here.
 */
import { Redirect, useLocalSearchParams, useRouter, type Href } from 'expo-router';
import { useCallback, useEffect, useRef, useState } from 'react';
import { View } from 'react-native';
import type { ApiError, Schema } from '@sportspark/api-client';
import { useApiCommand } from '../../api/useApiCommand';
import { CARD_NOT_SAVED_YET } from '../../features/money/cards/AddCard';
import { takeCardPlace } from '../../features/money/cards/hosted-page';
import { STEP_KEYS } from '../../features/money/cards/useCardStep';
import { moneyRoutes, param } from '../../features/money/routes';
import {
  SAVED_METHOD_KEYS,
  savedMethodLabel,
  setupOutcomeText,
} from '../../features/money/saved-methods';
import { registrationRoutes } from '../../features/registration/routes';
import { teamRoutes } from '../../features/teams/routes';
import { RequireSession } from '../../session/RequireSession';
import { Button } from '../../ui/Button';
import { CommandError } from '../../ui/CommandError';
import { Screen } from '../../ui/Screen';
import { StateView } from '../../ui/StateView';
import { layout, makeStyles, spacing } from '../../ui/theme';
import { useToast } from '../../ui/Toast';

export const CHECKING_PAYMENT = 'We are checking your payment';
export const CHECKING_CARD = 'We are checking your card';

type Asked = { payment: string } | { card: string };

/** Where a payment is shown with everything that belongs to it, whatever became of it. */
export function placeOf(
  payment: Pick<Schema<'PaymentDetail'>, 'id' | 'checkoutId' | 'contributionRequestId'>,
): Href {
  if (payment.checkoutId) return registrationRoutes.outcome(payment.checkoutId);
  if (payment.contributionRequestId) return teamRoutes.contribution(payment.contributionRequestId);
  return moneyRoutes.payment(payment.id);
}

function Check({ asked }: { asked: Asked }) {
  const styles = useStyles();
  const router = useRouter();
  const toast = useToast();
  const checkPayment = useApiCommand('post', '/payments/{id}/check', { invalidate: STEP_KEYS });
  const checkCard = useApiCommand('post', '/me/payment-methods/{id}/check', {
    invalidate: SAVED_METHOD_KEYS,
  });
  const [failure, setFailure] = useState<ApiError | null>(null);

  const ask = async () => {
    setFailure(null);
    try {
      if ('payment' in asked) {
        const payment = await checkPayment.submit({ path: { id: asked.payment } });
        router.replace(placeOf(payment as Schema<'PaymentDetail'>));
        return;
      }
      const card = (await checkCard.submit({
        path: { id: asked.card },
      })) as Schema<'SavedPaymentMethod'>;
      const open = card.status === 'pending' || card.status === 'unknown';
      toast.show(
        card.status === 'active'
          ? { message: `${savedMethodLabel(card)} was saved.`, tone: 'success' }
          : {
              message: open ? CARD_NOT_SAVED_YET : (setupOutcomeText(card) as string),
              tone: 'danger',
            },
      );
      router.replace((takeCardPlace(asked.card) ?? moneyRoutes.savedCards()) as Href);
    } catch (error) {
      setFailure(error as ApiError);
    }
  };
  const latest = useRef(ask);
  latest.current = ask;
  const start = useCallback(() => void latest.current(), []);
  useEffect(start, [start]);

  const text = 'payment' in asked ? CHECKING_PAYMENT : CHECKING_CARD;
  return failure === null ? (
    <StateView variant="loading" label={text} text={text} />
  ) : (
    <View style={styles.box} testID="payment-return-failed">
      <CommandError
        wording="money"
        error={failure}
        what={'payment' in asked ? 'the payment' : 'the card'}
        // Without an answer the payment may have been made: "No answer yet", never "went wrong".
        read={'card' in asked}
        onRetry={start}
      />
      <Button
        label={'payment' in asked ? 'Open your payments' : 'Open your saved cards'}
        variant="secondary"
        block
        onPress={() =>
          router.replace('payment' in asked ? moneyRoutes.payments() : moneyRoutes.savedCards())
        }
      />
    </View>
  );
}

export function PaymentReturnScreen() {
  const params = useLocalSearchParams<{ payment?: string; card?: string }>();
  const payment = param(params.payment);
  const card = param(params.card);
  // An address that names nothing says as little as the phone's: the account's payments open.
  if (!payment && !card) return <Redirect href={moneyRoutes.payments()} />;
  return (
    <Screen>
      <RequireSession what={payment ? 'your payment' : 'your card'}>
        <Check asked={payment ? { payment } : { card: card as string }} />
      </RequireSession>
    </Screen>
  );
}

const useStyles = makeStyles(() => ({
  box: { gap: spacing.lg, paddingHorizontal: layout.gutter, paddingTop: spacing.lg },
}));
