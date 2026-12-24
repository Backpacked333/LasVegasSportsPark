/**
 * What the money screens (SCR-C-34, SCR-C-35 and the Package G money screens) share on top of the
 * visual system v2 in `src/ui` (ADR-008; PA-11 customer words). An empty money list is the
 * boundary's own illustrated empty state (`QueryBoundary` `empty.source`, the `empty-payments`
 * illustration), announced with its words (SPK-UX-008, SPK-UX-009).
 *
 * - `PAY_AT_DESK_MESSAGE`: what paying in the app says while the payment provider is not
 *   selected (DEC-019, Technical lead/account owners): "Pay at the front desk for now." The
 *   decision stays in the "Details for support" fold. `NoCardHere` shows it, or that the app could
 *   not find out whether a card is taken ("Try again").
 * - `usePullToRefresh`: pull to refresh for a money screen: every read on the page again, as the
 *   connectivity banner's "Refresh" does (`refetchQueries({ type: 'active' })`).
 * - `Actions`: a row of buttons that wraps as text grows.
 * - `Choices`: a radio group of `ChoiceCard`s with the shared spacing, named for screen readers.
 */
import { useQueryClient } from '@tanstack/react-query';
import { useState, type ReactNode } from 'react';
import { View } from 'react-native';
import { pendingMessage } from '../../copy/pending';
import { Button } from '../../ui/Button';
import { InfoCard } from '../../ui/InfoCard';
import { SupportDetails } from '../../ui/SupportDetails';
import { Text } from '../../ui/Text';
import { makeStyles, spacing } from '../../ui/theme';
import type { CardOffer } from './cards/useCardOffer';

/** DEC-019 (PA-11): paying in the app waits on the payment provider; what to do instead. */
export const PAY_AT_DESK_MESSAGE = `Paying in the app isn't available yet. ${pendingMessage('DEC-019')}`;

/** The decision and its owner for the "Details for support" fold of every pay-at-desk notice. */
export const PAY_AT_DESK_SUPPORT = {
  decisions: ['DEC-019'],
  owner: 'Technical lead/account owners',
} as const;

export const CARDS_UNCHECKED_MESSAGE =
  "We couldn't check whether you can pay here right now. Try again, or pay at the front desk.";

/** What stands where a card would be entered, while no card can be (`cards/useCardOffer.ts`). */
export function NoCardHere({
  offer,
  testID = 'pay-at-desk',
}: {
  offer: CardOffer;
  testID?: string;
}) {
  if (offer.kind === 'loading') {
    return (
      <Text variant="callout" tone="muted" testID="pay-checking">
        Checking how you can pay…
      </Text>
    );
  }
  if (offer.kind === 'unreachable') {
    return (
      <InfoCard
        tone="warning"
        icon="credit_card_off"
        message={CARDS_UNCHECKED_MESSAGE}
        testID="pay-unchecked"
      >
        <Button
          label="Try again"
          variant="secondary"
          onPress={offer.retry}
          busy={offer.retrying}
          testID="pay-unchecked-retry"
        />
      </InfoCard>
    );
  }
  return (
    <InfoCard tone="info" icon="storefront" message={PAY_AT_DESK_MESSAGE} testID={testID}>
      <SupportDetails decisions={PAY_AT_DESK_SUPPORT.decisions} owner={PAY_AT_DESK_SUPPORT.owner} />
    </InfoCard>
  );
}

export function usePullToRefresh(): { refreshing: boolean; onRefresh: () => void } {
  const queryClient = useQueryClient();
  const [refreshing, setRefreshing] = useState(false);
  const onRefresh = () => {
    setRefreshing(true);
    void queryClient.refetchQueries({ type: 'active' }).finally(() => setRefreshing(false));
  };
  return { refreshing, onRefresh };
}

export function Actions({ children }: { children: ReactNode }) {
  const styles = useStyles();
  return <View style={styles.actions}>{children}</View>;
}

export function Choices({ label, children }: { label: string; children: ReactNode }) {
  const styles = useStyles();
  return (
    <View accessibilityRole="radiogroup" accessibilityLabel={label} style={styles.choices}>
      {children}
    </View>
  );
}

const useStyles = makeStyles(() => ({
  actions: { flexDirection: 'row', flexWrap: 'wrap', gap: spacing.sm },
  choices: { gap: spacing.sm },
}));
