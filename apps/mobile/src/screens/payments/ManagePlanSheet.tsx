/**
 * "Manage plan" (handoff M 4a: "change card, pay off early"; SPK-PAY-018 **Proposed**, PA-16,
 * DEC-117; capability `pay_time_installments`).
 *
 * - The account's own active plans (`GET /v1/me/installment-plans`): what each pays for, how much
 *   is left, and each payment with its date and state. A payment that did not go through says so
 *   in words (never colour alone); the later ones are charged to the plan's card on their dates.
 * - **Change card** (`POST /v1/installment-plans/{id}/payment-method`, with the plan's revision):
 *   another of the account's saved cards; choosing it authorizes the later charges on that card.
 * - **Pay off early**: each payment still to come is an ordinary balance, so "Pay the rest now"
 *   pays them one after the other with the plan's card (`POST /v1/obligations/{id}/payments`, one
 *   idempotency key each, never optimistic) and stops at the first that does not succeed, saying
 *   whether money moved. A bank that asks for the payer's confirmation gets it here
 *   (`features/money/cards/CardStep.tsx`). While the API takes no card (DEC-019) "Pay at the front
 *   desk for now." stands in its place.
 */
import type { ApiError, Schema } from '@sportspark/api-client';
import { useState } from 'react';
import { Pressable, View } from 'react-native';
import { useApiCommand } from '../../api/useApiCommand';
import { useApiQuery } from '../../api/useApiQuery';
import { feeName, formatMoney } from '../../features/money/format';
import { PAYMENT_EFFECT_KEYS } from '../../features/money/payment-effects';
import { PLAN_KEYS, planProgress, remainingSteps } from '../../features/money/plans';
import { chargeable, expiresCaption, savedMethodLabel } from '../../features/money/saved-methods';
import { CardStep } from '../../features/money/cards/CardStep';
import { takesCards, useCardOffer } from '../../features/money/cards/useCardOffer';
import { NoCardHere } from '../../features/money/surfaces';
import { useKnownFacilityZone } from '../../features/today/known-zone';
import { formatDay } from '../../features/today/time';
import { useConnectivity } from '../../providers/AppProviders';
import { LiveRegion, sentences } from '../../ui/announce';
import { Button } from '../../ui/Button';
import { CommandError } from '../../ui/CommandError';
import { InfoCard } from '../../ui/InfoCard';
import { QueryBoundary } from '../../ui/QueryBoundary';
import { Sheet } from '../../ui/Sheet';
import { StatusBadge, type StatusBadgeProps } from '../../ui/StatusBadge';
import { Text } from '../../ui/Text';
import { fonts, makeStyles, radius, spacing, tabular } from '../../ui/theme';

type MyPlan = Schema<'MyInstallmentPlan'>;
type Installment = Schema<'Installment'>;
type PaymentOutcome = Schema<'PaymentOutcome'>;

export const NOT_CHARGED_REST = "You weren't charged for this payment.";

function stepStatus(step: Installment): StatusBadgeProps {
  switch (step.status) {
    case 'paid':
      return { tone: 'success', label: 'Paid' };
    case 'failed':
      return { tone: 'danger', label: "Didn't go through" };
    case 'canceled':
      return { tone: 'neutral', label: 'Canceled' };
    default:
      return { tone: 'info', label: 'Scheduled' };
  }
}

function PlanCard({ item, onChanged }: { item: MyPlan; onChanged: () => void }) {
  const styles = useStyles();
  const zone = useKnownFacilityZone().zone;
  const offline = useConnectivity().reachable === false;
  const { plan } = item;
  const cards = useApiQuery({ path: '/me/payment-methods' });
  const move = useApiCommand('post', '/installment-plans/{id}/payment-method', {
    invalidate: PLAN_KEYS,
  });
  const pay = useApiCommand('post', '/obligations/{id}/payments', {
    invalidate: [...PAYMENT_EFFECT_KEYS, ...PLAN_KEYS],
  });
  const [changing, setChanging] = useState(false);
  const [failure, setFailure] = useState<ApiError | null>(null);
  const [note, setNote] = useState<{ text: string; tone: 'info' | 'warning' } | null>(null);
  const [paying, setPaying] = useState(false);
  const offer = useCardOffer();
  /** The payment of the plan that waits for the payer's bank. */
  const [waiting, setWaiting] = useState<PaymentOutcome['payment'] | null>(null);
  const usable = chargeable(cards.data?.items);
  const card = (cards.data?.items ?? []).find((m) => m.id === plan.paymentMethodId) ?? null;
  const rest = remainingSteps(plan);
  const busy = move.isProcessing || pay.isProcessing || paying;
  const dayOf = (iso: string) => formatDay(iso, zone).split(', ')[1] ?? formatDay(iso, zone);

  const changeCard = async (paymentMethodId: string) => {
    setFailure(null);
    setNote(null);
    try {
      await move.submit({
        path: { id: plan.id },
        body: {
          paymentMethodId,
          authorizeFutureInstallments: true,
          expectedRevision: plan.revision,
        },
      });
      setChanging(false);
      setNote({ text: 'The card for the payments still to come was changed.', tone: 'info' });
      onChanged();
    } catch (error) {
      setFailure(error as ApiError);
    }
  };

  /** Pays what is left, one payment at a time, and stops at the first that is not paid. */
  const payRest = async () => {
    if (!card || card.status !== 'active') return;
    setFailure(null);
    setNote(null);
    setPaying(true);
    try {
      for (const step of rest) {
        const outcome = (await pay.submit({
          path: { id: step.obligationId },
          body: { paymentMethodId: card.id },
        })) as PaymentOutcome;
        if (outcome.payment.status === 'failed') {
          setNote({
            text: `${NOT_CHARGED_REST} Your bank said no to this card. Change the card, then try again.`,
            tone: 'warning',
          });
          return;
        }
        if (outcome.payment.status === 'action_required') {
          setWaiting(outcome.payment);
          return;
        }
        if (outcome.payment.status !== 'succeeded') {
          setNote({
            text: 'A payment is still being confirmed. Do not pay again: it will show here once the provider answers.',
            tone: 'warning',
          });
          return;
        }
      }
      setNote({ text: 'The plan is paid off.', tone: 'info' });
    } catch (error) {
      setFailure(error as ApiError);
    } finally {
      setPaying(false);
      onChanged();
    }
  };

  const restAmount = formatMoney(plan.outstandingMinor, plan.currency);
  return (
    <View style={styles.plan} testID={`plan-${plan.id}`}>
      <Text variant="headline" style={styles.bold}>
        {feeName(item.description)}
      </Text>
      <Text variant="footnote" tone="muted">
        {planProgress(plan)}
      </Text>
      <View accessibilityRole="list" style={styles.steps}>
        {plan.installments.map((step) => (
          <View
            key={step.id}
            style={styles.step}
            accessible
            accessibilityLabel={`Payment ${step.sequence} of ${plan.installments.length}, ${formatMoney(step.amountMinor, step.currency)}, ${dayOf(step.paidAt ?? step.dueAt)}, ${stepStatus(step).label}`}
          >
            <View style={styles.flex}>
              <Text variant="callout" style={styles.semibold}>
                {`${step.sequence} of ${plan.installments.length} · ${dayOf(step.paidAt ?? step.dueAt)}`}
              </Text>
              <StatusBadge {...stepStatus(step)} />
            </View>
            <Text variant="callout" style={styles.amount}>
              {formatMoney(step.amountMinor, step.currency)}
            </Text>
          </View>
        ))}
      </View>

      <View style={styles.card} testID="plan-card">
        <View style={styles.flex}>
          <Text variant="footnote" tone="muted">
            Charged to
          </Text>
          <Text variant="callout" style={styles.semibold}>
            {card ? savedMethodLabel(card) : 'The card used at checkout'}
          </Text>
        </View>
        <Button
          label="Change card"
          variant="text"
          disabled={busy || offline}
          onPress={() => setChanging((v) => !v)}
        />
      </View>
      {changing ? (
        <View
          accessibilityRole="radiogroup"
          accessibilityLabel="Card for this plan"
          style={styles.steps}
        >
          {usable.length === 0 ? (
            <Text variant="callout" tone="muted">
              No saved card to choose. Add one under Saved cards.
            </Text>
          ) : null}
          {usable.map((m) => (
            <Pressable
              key={m.id}
              accessibilityRole="radio"
              accessibilityLabel={savedMethodLabel(m)}
              accessibilityState={{ checked: m.id === plan.paymentMethodId, disabled: busy }}
              disabled={busy || m.id === plan.paymentMethodId}
              onPress={() => void changeCard(m.id)}
              style={styles.choice}
            >
              <View style={[styles.radio, m.id === plan.paymentMethodId ? styles.radioOn : null]}>
                {m.id === plan.paymentMethodId ? <View style={styles.radioDot} /> : null}
              </View>
              <View style={styles.flex}>
                <Text variant="callout" style={styles.semibold}>
                  {savedMethodLabel(m)}
                </Text>
                {expiresCaption(m) ? (
                  <Text variant="footnote" tone="muted">
                    {expiresCaption(m)}
                  </Text>
                ) : null}
              </View>
            </Pressable>
          ))}
          <Text variant="footnote" tone="muted">
            Choosing a card agrees that it is charged for the payments still to come.
          </Text>
        </View>
      ) : null}

      {note ? (
        <LiveRegion announcement={sentences(note.text)} occurrence={note.text} testID="plan-note">
          <InfoCard tone={note.tone} icon="event_repeat" message={note.text} />
        </LiveRegion>
      ) : null}
      <CommandError
        wording="money"
        error={failure}
        what="the change to your plan"
        onReload={onChanged}
      />

      {waiting ? (
        <CardStep
          payment={waiting}
          onChanged={(payment) => {
            setWaiting(payment.status === 'action_required' ? payment : null);
            if (payment.status === 'succeeded') {
              setNote({ text: 'This payment went through.', tone: 'info' });
            } else if (payment.status === 'failed' || payment.status === 'canceled') {
              setNote({ text: NOT_CHARGED_REST, tone: 'warning' });
            }
            onChanged();
          }}
        />
      ) : null}
      {rest.length > 0 && !waiting ? (
        takesCards(offer) ? (
          <Button
            label={busy && paying ? 'Paying…' : `Pay the rest now · ${restAmount}`}
            accessibilityHint="Pays every payment still to come with the plan's card"
            variant="secondary"
            block
            busy={paying}
            disabled={busy || offline || !card || card.status !== 'active'}
            onPress={() => void payRest()}
            testID="plan-pay-rest"
          />
        ) : (
          <NoCardHere offer={offer} />
        )
      ) : null}
    </View>
  );
}

export function ManagePlanSheet({ open, onClose }: { open: boolean; onClose: () => void }) {
  const styles = useStyles();
  const plans = useApiQuery({
    path: '/me/installment-plans',
    request: { query: { status: 'active' } },
    enabled: open,
  });
  return (
    <Sheet open={open} onClose={onClose} title="Manage plan" testID="manage-plan">
      <View style={styles.body}>
        <QueryBoundary
          query={plans}
          label="your payment plans"
          isEmpty={(data) => data.items.length === 0}
          empty={{
            title: 'No payment plan',
            description:
              'When a fee can be paid in parts, the Pay sheet offers it. A plan you start shows here.',
          }}
          hideUpdated
        >
          {(data) => (
            <View style={styles.body}>
              {data.items.map((item) => (
                <PlanCard key={item.plan.id} item={item} onChanged={() => void plans.refetch()} />
              ))}
            </View>
          )}
        </QueryBoundary>
      </View>
    </Sheet>
  );
}

const useStyles = makeStyles(({ colors }) => ({
  flex: { flex: 1, gap: 2 },
  body: { gap: spacing.lg, paddingBottom: spacing.sm },
  plan: { gap: spacing.sm },
  bold: { ...fonts.bold },
  semibold: { ...fonts.semibold },
  steps: { gap: spacing.sm },
  step: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.md,
    padding: spacing.md,
    borderRadius: radius.lg,
    borderWidth: 1,
    borderColor: colors.border,
    backgroundColor: colors.background,
  },
  amount: { ...tabular({}), ...fonts.bold },
  card: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.md,
    padding: spacing.md,
    borderRadius: radius.lg,
    backgroundColor: colors.surface,
  },
  choice: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.md,
    minHeight: 56,
    paddingHorizontal: spacing.md,
    borderRadius: radius.lg,
    borderWidth: 1,
    borderColor: colors.border,
    backgroundColor: colors.background,
  },
  radio: {
    width: 24,
    height: 24,
    borderRadius: radius.pill,
    borderWidth: 2,
    borderColor: colors.control,
    alignItems: 'center',
    justifyContent: 'center',
  },
  radioOn: { borderColor: colors.primary },
  radioDot: { width: 12, height: 12, borderRadius: radius.pill, backgroundColor: colors.primary },
}));
