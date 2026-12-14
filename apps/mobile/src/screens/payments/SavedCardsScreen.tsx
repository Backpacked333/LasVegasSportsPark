/**
 * Saved cards (You › Payments & receipts › Saved cards; the Pay sheet's "Change" opens the same
 * list inside the sheet, handoff M 2b and INTERACTIONS 2b row 3; SPK-PAY-017 **Proposed**, PA-16,
 * DEC-116; capability `saved_payment_methods`).
 *
 * - The account's own cards only (`GET /v1/me/payment-methods`): brand, last four and expiry. The
 *   API holds a provider reference and those display facts; no card number exists (§4.14).
 * - **Make default** (`POST /v1/me/payment-methods/{id}/make-default`) and **Remove**
 *   (`POST /v1/me/payment-methods/{id}/remove`, with the revision read; confirmed in a sheet that
 *   is locked while it runs). A card a payment plan charges cannot be removed until the plan names
 *   another card: the row says so and the API refuses it (`PAYMENT_METHOD_IN_USE`).
 * - **Add a card**: the provider's hosted card fields are not selected (DEC-019), so release
 *   builds say "Pay at the front desk for now." Development builds offer the fake provider's
 *   set-up scenarios (`features/money/dev`). A card whose set-up has no answer yet is listed as
 *   "Being confirmed" and cannot be charged.
 * - While the capability is off the list stays readable and a card can still be removed (reads
 *   and removals are never gated, §1.6); adding is not offered.
 */
import type { ApiError, Schema } from '@sportspark/api-client';
import { useState } from 'react';
import { View } from 'react-native';
import { usePermissions } from '../../api/permissions';
import { useApiCommand } from '../../api/useApiCommand';
import { useApiQuery } from '../../api/useApiQuery';
import { DEV_CARD_SETUPS } from '../../features/money/dev';
import {
  expiresCaption,
  SAVED_METHOD_KEYS,
  savedMethodLabel,
  setupOutcomeText,
  type SavedMethod,
} from '../../features/money/saved-methods';
import { PAY_AT_DESK_MESSAGE, PAY_AT_DESK_SUPPORT } from '../../features/money/surfaces';
import { useConnectivity } from '../../providers/AppProviders';
import { RequireSession } from '../../session/RequireSession';
import { LiveRegion, sentences } from '../../ui/announce';
import { Button } from '../../ui/Button';
import { CapabilityGate } from '../../ui/CapabilityGate';
import { CommandError } from '../../ui/CommandError';
import { Icon } from '../../ui/Icon';
import { InfoCard } from '../../ui/InfoCard';
import { QueryBoundary } from '../../ui/QueryBoundary';
import { Screen } from '../../ui/Screen';
import { Sheet } from '../../ui/Sheet';
import { StatusBadge } from '../../ui/StatusBadge';
import { SupportDetails } from '../../ui/SupportDetails';
import { Text } from '../../ui/Text';
import { elevation, fonts, layout, makeStyles, radius, spacing, useTheme } from '../../ui/theme';

export const IN_USE_TEXT =
  'Your payment plan uses this card. Choose another card for the plan before removing it.';

function CardRow({
  card,
  busy,
  onMakeDefault,
  onRemove,
}: {
  card: SavedMethod;
  busy: boolean;
  onMakeDefault: () => void;
  onRemove: () => void;
}) {
  const styles = useStyles();
  const theme = useTheme();
  const offline = useConnectivity().reachable === false;
  const label = savedMethodLabel(card);
  const active = card.status === 'active';
  return (
    <View style={[elevation(theme, 'card'), styles.card]} testID={`saved-card-${card.id}`}>
      <View style={styles.cardHead}>
        <View style={styles.cardIcon}>
          <Icon name="credit_card" size={20} color={theme.colors.text} />
        </View>
        <View style={styles.flex}>
          <Text variant="callout" style={styles.bold}>
            {label}
          </Text>
          {expiresCaption(card) ? (
            <Text variant="footnote" tone="muted">
              {expiresCaption(card)}
            </Text>
          ) : null}
        </View>
        {card.isDefault ? <StatusBadge tone="success" label="Default" /> : null}
        {!active ? <StatusBadge tone="pending" label="Being confirmed" /> : null}
      </View>
      {card.inUseByPlan ? (
        <Text variant="footnote" tone="muted">
          {IN_USE_TEXT}
        </Text>
      ) : null}
      {active ? (
        <View style={styles.actions}>
          {!card.isDefault ? (
            <Button
              label="Make default"
              accessibilityLabel={`Make ${label} the default`}
              variant="secondary"
              disabled={busy || offline}
              onPress={onMakeDefault}
            />
          ) : null}
          <Button
            label="Remove"
            accessibilityLabel={`Remove ${label}`}
            variant="text"
            disabled={busy || offline || card.inUseByPlan}
            onPress={onRemove}
          />
        </View>
      ) : null}
    </View>
  );
}

function SavedCards() {
  const styles = useStyles();
  const offline = useConnectivity().reachable === false;
  const capabilityOn = usePermissions().isCapabilityEnabled('saved_payment_methods') === true;
  const cards = useApiQuery({ path: '/me/payment-methods' });
  const makeDefault = useApiCommand('post', '/me/payment-methods/{id}/make-default', {
    invalidate: SAVED_METHOD_KEYS,
  });
  const remove = useApiCommand('post', '/me/payment-methods/{id}/remove', {
    invalidate: SAVED_METHOD_KEYS,
  });
  const add = useApiCommand('post', '/me/payment-methods', { invalidate: SAVED_METHOD_KEYS });
  const [removing, setRemoving] = useState<SavedMethod | null>(null);
  const [failure, setFailure] = useState<ApiError | null>(null);
  const [removeFailure, setRemoveFailure] = useState<ApiError | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const busy = makeDefault.isProcessing || remove.isProcessing || add.isProcessing;

  const run = async (work: () => Promise<unknown>) => {
    setFailure(null);
    setNote(null);
    try {
      await work();
    } catch (error) {
      setFailure(error as ApiError);
    }
  };
  const confirmRemove = async () => {
    if (!removing) return;
    setRemoveFailure(null);
    try {
      await remove.submit({
        path: { id: removing.id },
        body: { expectedRevision: removing.revision },
      });
      setNote(`${savedMethodLabel(removing)} was removed.`);
      setRemoving(null);
    } catch (error) {
      setRemoveFailure(error as ApiError);
    }
  };

  return (
    <View style={styles.page} testID="saved-cards">
      <QueryBoundary
        query={cards}
        label="your saved cards"
        isEmpty={(data) => data.items.length === 0}
        empty={{
          title: 'No saved cards',
          description:
            'A card you save when paying appears here. Only its last four digits are kept.',
        }}
      >
        {(data) => (
          <View style={styles.list} accessibilityRole="list">
            {data.items.map((card) => (
              <CardRow
                key={card.id}
                card={card}
                busy={busy}
                onMakeDefault={() =>
                  void run(() => makeDefault.submit({ path: { id: card.id }, body: {} }))
                }
                onRemove={() => {
                  setRemoveFailure(null);
                  setRemoving(card);
                }}
              />
            ))}
          </View>
        )}
      </QueryBoundary>
      {note ? (
        <LiveRegion announcement={sentences(note)} occurrence={note} testID="saved-cards-note">
          <InfoCard tone="info" icon="credit_card" message={note} />
        </LiveRegion>
      ) : null}
      <CommandError error={failure} what="the change to your saved cards" />

      {capabilityOn ? (
        DEV_CARD_SETUPS ? (
          <View style={styles.setup} testID="saved-cards-entry">
            <Text variant="callout" style={styles.bold} accessibilityRole="header">
              Add a card
            </Text>
            <Text variant="footnote" tone="muted">
              {DEV_CARD_SETUPS.caption}
            </Text>
            {DEV_CARD_SETUPS.scenarios.map((scenario) => (
              <Button
                key={scenario.token}
                label={scenario.label}
                accessibilityLabel={`Save ${scenario.label}`}
                variant="secondary"
                block
                disabled={busy || offline}
                onPress={() =>
                  void run(async () => {
                    const saved = (await add.submit({
                      body: { setupToken: scenario.token, makeDefault: false },
                    })) as Schema<'SavedPaymentMethod'>;
                    setNote(setupOutcomeText(saved) ?? `${savedMethodLabel(saved)} was saved.`);
                  })
                }
              />
            ))}
          </View>
        ) : (
          // DEC-019: no hosted card entry exists in a release build.
          <InfoCard
            tone="info"
            icon="storefront"
            message={PAY_AT_DESK_MESSAGE}
            testID="saved-cards-at-desk"
          >
            <SupportDetails
              decisions={PAY_AT_DESK_SUPPORT.decisions}
              owner={PAY_AT_DESK_SUPPORT.owner}
            />
          </InfoCard>
        )
      ) : null}

      <Sheet
        open={removing !== null}
        onClose={() => setRemoving(null)}
        title={removing ? `Remove ${savedMethodLabel(removing)}?` : 'Remove card'}
        locked={remove.isProcessing}
      >
        <View style={styles.sheet} testID="saved-card-remove">
          <Text variant="body">
            This card will no longer be offered when you pay. Payments already made with it are not
            changed.
          </Text>
          <CommandError
            error={removeFailure}
            what="removing the card"
            onRetry={() => void confirmRemove()}
            onReload={() => {
              setRemoving(null);
              void cards.refetch();
            }}
          />
          <Button
            label={remove.isProcessing ? 'Removing…' : 'Remove card'}
            variant="destructive"
            block
            busy={remove.isProcessing}
            disabled={offline}
            onPress={() => void confirmRemove()}
          />
          <Button
            label="Keep card"
            variant="secondary"
            block
            disabled={remove.isProcessing}
            onPress={() => setRemoving(null)}
          />
        </View>
      </Sheet>
    </View>
  );
}

export function SavedCardsScreen() {
  return (
    <Screen title="Saved cards">
      <RequireSession what="your saved cards">
        <CapabilityGate
          capability="saved_payment_methods"
          whenOff="notice"
          stillAvailable="Cards you saved stay listed here and can be removed."
        >
          <SavedCards />
        </CapabilityGate>
      </RequireSession>
    </Screen>
  );
}

const useStyles = makeStyles(({ colors }) => ({
  flex: { flex: 1, gap: 2 },
  page: { gap: spacing.md, paddingHorizontal: layout.gutter, paddingBottom: spacing.xl },
  list: { gap: spacing.md },
  card: { padding: spacing.md, gap: spacing.sm, borderRadius: radius.lg },
  cardHead: { flexDirection: 'row', alignItems: 'center', gap: spacing.md },
  cardIcon: {
    width: 40,
    height: 40,
    borderRadius: radius.sm,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: colors.surface,
  },
  bold: { ...fonts.bold },
  actions: { flexDirection: 'row', flexWrap: 'wrap', gap: spacing.sm },
  setup: {
    gap: spacing.sm,
    padding: spacing.md,
    borderRadius: radius.lg,
    borderWidth: 1,
    borderStyle: 'dashed',
    borderColor: colors.border,
  },
  sheet: { gap: spacing.md },
}));
