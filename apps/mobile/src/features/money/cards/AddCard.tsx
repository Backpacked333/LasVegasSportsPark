/**
 * Saving a card for later payments (SPK-PAY-017 **Proposed**, PA-16; §4.14, DEC-019): the Pay
 * sheet, Review and Saved cards share it. The card is typed on the provider's own page
 * (`card-entry.ts`); a development build with the API's stand-in provider offers that provider's
 * scenarios instead (`features/money/dev`). Neither the app nor the API ever holds a card number.
 *
 * A card counts as saved only when the API says so: after the page closes the API is asked
 * (`POST /v1/me/payment-methods/{id}/check`), and a set-up without an answer stays "not saved yet"
 * with "Check again".
 */
import type { ApiError, Schema } from '@sportspark/api-client';
import { useState } from 'react';
import { View } from 'react-native';
import { useApiCommand } from '../../../api/useApiCommand';
import { useApp, useConnectivity } from '../../../providers/AppProviders';
import { LiveRegion, sentences } from '../../../ui/announce';
import { Button } from '../../../ui/Button';
import { CommandError } from '../../../ui/CommandError';
import { InfoCard } from '../../../ui/InfoCard';
import { Text } from '../../../ui/Text';
import { fonts, makeStyles, radius, spacing } from '../../../ui/theme';
import { DEV_CARD_SETUPS } from '../dev';
import { SAVED_METHOD_KEYS, setupOutcomeText, type SavedMethod } from '../saved-methods';
import { mayOpen } from './card-entry';
import { NOT_OPENED_TEXT, pageHint } from './CardStep';
import { hostedCardEntry } from './hosted-page';
import type { CardOffer } from './useCardOffer';

export const ADD_CARD_TEXT =
  'You enter the card on a secure payment page. We keep only its brand, last four digits and expiry.';
export const CARD_NOT_SAVED_YET =
  "The card isn't saved yet. If you did finish on the page, check again in a moment.";
const CARD_PAGE_NOT_OPENED = NOT_OPENED_TEXT.replace('paid', 'saved');

export function useAddCard(offer: CardOffer, onSaved: (method: SavedMethod) => void) {
  const { services } = useApp();
  const entry = services.cardEntry ?? hostedCardEntry;
  const add = useApiCommand('post', '/me/payment-methods', { invalidate: SAVED_METHOD_KEYS });
  const check = useApiCommand('post', '/me/payment-methods/{id}/check', {
    invalidate: SAVED_METHOD_KEYS,
  });
  const [note, setNote] = useState<string | null>(null);
  const [failure, setFailure] = useState<ApiError | null>(null);
  const [busy, setBusy] = useState(false);
  /** The set-up whose page was opened and whose outcome is not known yet. */
  const [waiting, setWaiting] = useState<string | null>(null);

  const settle = (method: SavedMethod) => {
    if (method.status === 'active') {
      setWaiting(null);
      onSaved(method);
      return;
    }
    const open = method.status === 'pending' || method.status === 'unknown';
    setWaiting(open ? method.id : null);
    setNote(offer.kind === 'page' && open ? CARD_NOT_SAVED_YET : setupOutcomeText(method));
  };
  const run = async (action: () => Promise<void>) => {
    setBusy(true);
    setNote(null);
    setFailure(null);
    try {
      await action();
    } catch (error) {
      setFailure(error as ApiError);
    } finally {
      setBusy(false);
    }
  };
  const ask = async (id: string) =>
    settle((await check.submit({ path: { id } })) as Schema<'SavedPaymentMethod'>);

  return {
    note,
    failure,
    busy,
    waiting,
    reset: () => {
      setNote(null);
      setFailure(null);
      setWaiting(null);
    },
    /** The development stand-in's one-time set-up token. */
    withToken: (setupToken: string) =>
      run(async () => {
        settle(
          (await add.submit({
            body: { setupToken, makeDefault: false },
          })) as Schema<'SavedPaymentMethod'>,
        );
      }),
    /** Opens the provider's page, then asks whether the card was saved. */
    onPage: () =>
      run(async () => {
        const started = (await add.submit({
          body: { cardPage: true, makeDefault: false },
        })) as Schema<'SavedPaymentMethod'>;
        const action = started.actionRequired;
        if (!action) {
          settle(started);
          return;
        }
        setWaiting(started.id);
        try {
          if (!mayOpen(action, offer.kind === 'page' ? offer.pageOrigin : null)) throw new Error();
          await entry.open(action.url, { card: started.id });
        } catch {
          setNote(CARD_PAGE_NOT_OPENED);
          return;
        }
        await ask(started.id);
      }),
    checkAgain: () => {
      const id = waiting;
      if (id) void run(() => ask(id));
    },
  };
}

export function AddCard({
  offer,
  adding,
  disabled = false,
  testID,
}: {
  offer: CardOffer;
  adding: ReturnType<typeof useAddCard>;
  disabled?: boolean;
  /** The box with the ways to add a card. */
  testID?: string;
}) {
  const styles = useStyles();
  const offline = useConnectivity().reachable === false;
  const off = disabled || offline || adding.busy;
  if (offer.kind === 'page') {
    return (
      <View style={styles.box} testID={testID}>
        <Text variant="footnote" tone="muted">
          {ADD_CARD_TEXT}
        </Text>
        <Button
          label="Continue to the card page"
          icon="lock"
          variant="secondary"
          block
          busy={adding.busy}
          disabled={off}
          accessibilityHint={pageHint()}
          onPress={() => void adding.onPage()}
          testID="add-card-page"
        />
        {adding.waiting && !adding.busy ? (
          <Button
            label="Check again"
            variant="text"
            block
            disabled={off}
            accessibilityHint="Asks whether the card was saved"
            onPress={adding.checkAgain}
            testID="add-card-check"
          />
        ) : null}
      </View>
    );
  }
  if (offer.kind === 'test' && DEV_CARD_SETUPS) {
    return (
      <View style={[styles.box, styles.development]} testID={testID}>
        <Text variant="footnote" tone="muted" style={styles.semibold}>
          {DEV_CARD_SETUPS.caption}
        </Text>
        {DEV_CARD_SETUPS.scenarios.map((scenario) => (
          <Button
            key={scenario.token}
            label={scenario.label}
            accessibilityLabel={`Save ${scenario.label}`}
            variant="secondary"
            block
            disabled={off}
            onPress={() => void adding.withToken(scenario.token)}
          />
        ))}
      </View>
    );
  }
  return null;
}

/** What adding a card answered, when it was not simply saved. */
export function AddCardNote({
  adding,
  testID,
}: {
  adding: ReturnType<typeof useAddCard>;
  testID?: string;
}) {
  return (
    <>
      {adding.note ? (
        <LiveRegion announcement={sentences(adding.note)} occurrence={adding.note} testID={testID}>
          <InfoCard tone="warning" icon="credit_card" message={adding.note} />
        </LiveRegion>
      ) : null}
      <CommandError error={adding.failure} what="saving the card" />
    </>
  );
}

const useStyles = makeStyles(({ colors }) => ({
  box: { gap: spacing.sm },
  development: {
    padding: spacing.md,
    borderRadius: radius.lg,
    borderWidth: 1,
    borderStyle: 'dashed',
    borderColor: colors.border,
  },
  semibold: { ...fonts.semibold },
}));
