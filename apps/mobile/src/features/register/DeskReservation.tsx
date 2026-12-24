/**
 * Reserving a place and paying at the front desk (SPK-REG-006, SPK-PAY-012, SPK-REG-009): a held
 * cart is kept until the API's `payBy`, with a short code the family says at the desk.
 *
 * - `useDeskReservation`: what reserving this cart would mean (`GET /v1/baskets/{id}/desk-reservation`:
 *   until when, at which desk, or why not) and the command (`POST /v1/baskets/{id}/reserve-for-desk`).
 *   Nothing is worked out on the device: the deadline is the API's and is shown on the facility's
 *   clock (SPK-SCHED-008).
 * - `ReserveTerms`: said before the family reserves, on Review.
 * - `DeskReservedCard`: the code, where and until when, once it is reserved (the cart).
 */
import { ApiError, type Schema } from '@sportspark/api-client';
import { useEffect, useRef } from 'react';
import { View } from 'react-native';
import { useApiCommand } from '../../api/useApiCommand';
import { useApiQuery } from '../../api/useApiQuery';
import { useNow } from '../../providers/AppProviders';
import { Card } from '../../ui/Card';
import { Icon } from '../../ui/Icon';
import { InfoCard } from '../../ui/InfoCard';
import { StatusBadge } from '../../ui/StatusBadge';
import { Text } from '../../ui/Text';
import { fonts, makeStyles, spacing, useTheme } from '../../ui/theme';
import { hasPassed, timeLeftPhrase } from '../registration/format';
import { MY_BASKETS_KEY } from '../registration/in-progress';
import {
  deskCode,
  payByWords,
  spokenDeskCode,
  waitingReservation,
  type DeskReservation,
} from '../registration/desk-words';
import { PERSON_WAIVERS_KEY } from '../waivers/waivers';

type Basket = Schema<'Basket'>;
export type DeskReservationOption = Schema<'DeskReservationOption'>;

export const RESERVE_LABEL = 'Reserve and pay at the desk';

export function useDeskReservation(basket: Basket | null, asked: boolean) {
  const reserved = waitingReservation(basket);
  const option = useApiQuery({
    path: '/baskets/{id}/desk-reservation',
    request: { path: { id: basket?.id ?? '' } },
    enabled: asked && basket?.status === 'held' && reserved === null,
  });
  const command = useApiCommand('post', '/baskets/{id}/reserve-for-desk', {
    invalidate: [
      ['api', '/baskets/{id}'],
      ['api', '/baskets/{id}/desk-reservation'],
      MY_BASKETS_KEY,
      PERSON_WAIVERS_KEY,
    ],
  });
  return {
    /** Null until the API answered (or when nothing is asked). */
    option: option.data ?? null,
    optionError: option.data === undefined ? option.error : null,
    refetchOption: () => void option.refetch(),
    reserved,
    reserving: command.isProcessing,
    /** Reserves the cart as it is; the answer is the cart with its code. */
    reserve: async (): Promise<Basket> => {
      if (!basket) throw new Error('No cart to reserve.');
      try {
        return await command.submit({
          path: { id: basket.id },
          body: { expectedRevision: basket.revision },
        });
      } catch (error) {
        if (ApiError.is(error)) void option.refetch();
        throw error;
      }
    },
  };
}

/** Before reserving: until when the place is kept, where to pay and with what. */
export function ReserveTerms({
  option,
  places,
}: {
  option: DeskReservationOption;
  places: number;
}) {
  if (!option.available) {
    return option.message ? (
      <InfoCard tone="info" icon="storefront" message={option.message} testID="desk-refused" />
    ) : null;
  }
  const { payBy, facility } = option;
  if (!payBy || !facility) return null;
  const kept = places > 1 ? 'Your places are kept' : 'Your place is kept';
  return (
    <InfoCard
      tone="info"
      icon="storefront"
      title={`Pay at the front desk by ${payByWords(payBy, facility.timezone)}`}
      message={`${kept} until then. You get a short code to show at ${facility.name}. Pay there by card, cash or check. If it isn't paid by then, ${places > 1 ? 'the places are' : 'the place is'} released.`}
      testID="desk-terms"
    />
  );
}

/** Reserved: the code to say at the desk, the deadline and where to go. */
export function DeskReservedCard({
  reservation,
  onLapsed,
}: {
  reservation: DeskReservation;
  /** Called once when the deadline passes on this device: read the cart again. */
  onLapsed?: () => void;
}) {
  const styles = useStyles();
  const { colors } = useTheme();
  const now = useNow(15_000);
  const lapsed = hasPassed(reservation.payBy, now);
  const told = useRef(false);
  useEffect(() => {
    if (!lapsed || told.current) return;
    told.current = true;
    onLapsed?.();
  }, [lapsed, onLapsed]);
  const until = payByWords(reservation.payBy, reservation.facility.timezone);
  return (
    <Card style={styles.card} testID="desk-reserved">
      <StatusBadge tone={lapsed ? 'warning' : 'pending'} label="Reserved, not paid yet" />
      <View
        accessible
        accessibilityLabel={`Your code is ${spokenDeskCode(reservation.code)}`}
        style={styles.codeBox}
      >
        <Text variant="callout" tone="muted">
          Your code
        </Text>
        <Text style={styles.code} testID="desk-code" selectable>
          {deskCode(reservation.code)}
        </Text>
      </View>
      <View style={styles.row}>
        <Icon name="schedule" size={20} color={colors.textMuted} />
        <View style={styles.words}>
          <Text variant="callout" style={styles.bold}>
            {`Pay by ${until}`}
          </Text>
          <Text variant="footnote" tone="muted">
            {lapsed
              ? 'The time is up. Checking whether your place is still kept.'
              : `${timeLeftPhrase(reservation.payBy, now)}. After that the place is released.`}
          </Text>
        </View>
      </View>
      <View style={styles.row}>
        <Icon name="storefront" size={20} color={colors.textMuted} />
        <View style={styles.words}>
          <Text variant="callout" style={styles.bold}>
            {`Front desk, ${reservation.facility.name}`}
          </Text>
          <Text variant="footnote" tone="muted">
            Say your code or your name. Pay by card, cash or check. Have a promo code? Tell the
            front desk.
          </Text>
        </View>
      </View>
    </Card>
  );
}

const useStyles = makeStyles(({ colors }) => ({
  card: { gap: spacing.md },
  codeBox: { gap: spacing.xs },
  code: {
    ...fonts.bold,
    fontSize: 40,
    lineHeight: 48,
    letterSpacing: 2,
    color: colors.text,
  },
  row: { flexDirection: 'row', gap: spacing.md, alignItems: 'flex-start' },
  words: { flex: 1, gap: spacing.xs },
  bold: { ...fonts.semibold },
}));
