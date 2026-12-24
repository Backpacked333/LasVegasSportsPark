/**
 * Pay sheet (redesign handoff 2b and 3b; INTERACTIONS 2b; key flow "Pay a fee"; SPK-PAY-004/005,
 * SPK-PAY-007, §4.9, §4.11). Opened from Home's To do (and, later, You › Due now and the inbox)
 * over the page, so the parent never leaves Home.
 *
 * - Shows the amount due of one balance (`Obligation`, `GET /v1/obligations?...`), its activity
 *   tile, who it is for and when it is due, and pays it with `POST /v1/obligations/{id}/payments`
 *   (the remaining balance, one Idempotency-Key per intent through `useApiCommand`).
 * - **Money is never optimistic**: the button shows a spinner and "Paying…", and the sheet is
 *   locked (no grabber, ✕ disabled, scrim and drag ignored) until the API answers.
 * - Succeeded: the sheet closes and the caller shows "✓ Paid" on the row and the toast.
 * - Declined (`failed`): the sheet stays open; the method row turns red ("✕ Declined by your
 *   bank"), "You weren't charged." says money did not move, the next method is picked for the
 *   parent and the button names it; the reference is in "Details for support" (PA-11: codes only
 *   there).
 * - Processing or an unknown outcome: never success or failure (SPK-PAY-007): "Payment processing"
 *   / "Payment outcome being confirmed. Do not pay again.", paying is blocked, and the payment's
 *   own screen is one tap away.
 * - A step that waits for the payer (`cards/CardStep.tsx`): the card page opens as soon as it is
 *   chosen and paid with, the bank's page on "Authenticate with your bank"; coming back asks the
 *   API, and "Pay another way" closes the card page first.
 * - No answer, a lost answer or a refusal before running: the shared `CommandError` (money
 *   wording: "No answer yet" with "Check again" under the same key, "Not done" for a refusal).
 * - **Instalments** ("Pay in full / 3 × $40"; SPK-PAY-018 **Proposed**, PA-16, DEC-117; capability
 *   `pay_time_installments`): shown only when the API offers a plan for this fee
 *   (`GET /v1/obligations/{id}/installment-options`: the count, amounts and dates are the API's).
 *   Choosing "3 × $40" shows "Today, then 2 monthly", the dates and amounts of the later charges
 *   and what paying agrees to, and the button reads "Pay $40.00 today". Paying sends one command
 *   (`POST /v1/obligations/{id}/installment-plan`: the plan on the chosen saved card and the first
 *   charge). If that first charge is declined the API undoes the plan in the same unit of work
 *   (`PayTimePlanUndo`: the plan and its parts canceled, the fee owed again in full as a new
 *   balance with the same source, description, amount and due date): the sheet says "You weren't
 *   charged" and that no plan was set up, finds the fee owed again (`feeOwedAgain`) and offers to
 *   pay it in full with the next card, so the family is where they started (family walkthrough
 *   issue 32). Only when the API kept the plan (money already on it, a decision for finance) does
 *   the sheet go on to pay its first instalment as an ordinary balance.
 * - **Payment methods** (`pay-methods.ts`; DEC-019): the server says whether a card is taken. While
 *   it is not, the sheet shows "Paying in the app isn't available yet. Pay at the front desk for
 *   now." and no Pay button; when that could not be read it says so, with "Try again". "Or pay at
 *   the front desk" is always shown. Otherwise the sheet pays with:
 *   - the account's **saved cards** when the organization has `saved_payment_methods` on
 *     (SPK-PAY-017 **Proposed**, PA-16, DEC-116): the card row "Visa ending 4242 · Saved · expires
 *     08/28 · Change", the other saved cards under Change and "+ Add a card" (`cards/AddCard.tsx`).
 *     After a decline the next saved card is picked and the button names it ("Pay $120.00 with
 *     8810"). A card is named to the API by its id; no card number exists in the app or the API
 *     (§4.14);
 *   - **a card typed on the provider's own page** ("Credit or debit card"), for this payment only;
 *   - in a development build with the API's stand-in provider, that provider's scenarios.
 */
import type { ApiError, Schema } from '@sportspark/api-client';
import { useRouter, type Href } from 'expo-router';
import { useEffect, useMemo, useRef, useState, type RefObject } from 'react';
import { Pressable, View } from 'react-native';
import { useApiCommand } from '../../api/useApiCommand';
import { useApi } from '../../providers/AppProviders';
import { useApiQuery } from '../../api/useApiQuery';
import { activityArtwork } from '../../artwork/manifest';
import { useKnownFacilityZone } from '../today/known-zone';
import { formatDay } from '../today/time';
import { useConnectivity } from '../../providers/AppProviders';
import { LiveRegion, sentences } from '../../ui/announce';
import { Artwork } from '../../ui/Artwork';
import { Button } from '../../ui/Button';
import { CommandError } from '../../ui/CommandError';
import { Icon } from '../../ui/Icon';
import { InfoCard } from '../../ui/InfoCard';
import { SegmentedControl } from '../../ui/SegmentedControl';
import { Sheet } from '../../ui/Sheet';
import { StatusBadge } from '../../ui/StatusBadge';
import { SupportDetails } from '../../ui/SupportDetails';
import { Text } from '../../ui/Text';
import { fonts, makeStyles, radius, spacing, tabular, type, useTheme } from '../../ui/theme';
import { AddCard, AddCardNote, useAddCard } from './cards/AddCard';
import { openPageOf } from './cards/card-entry';
import { CardStep } from './cards/CardStep';
import { ADD_A_CARD, MethodList } from './cards/MethodPicker';
import type { PaymentDetail } from './cards/useCardStep';
import { feeName, formatMoney } from './format';
import { CARD_PAGE_KEY, usePayMethods, type PayMethod } from './pay-methods';
import { PAYMENT_EFFECT_KEYS } from './payment-effects';
import { PLAN_KEYS, scheduleLabel, splitLabel } from './plans';
import { paymentStatus } from './status';
import { NoCardHere } from './surfaces';

type Obligation = Schema<'Obligation'>;
type PaymentOutcome = Schema<'PaymentOutcome'>;

/**
 * The fee owed again after a declined first charge undid a plan (SPK-PAY-018): among the debtor's
 * open balances, the one the API made from the replaced fee (same source when it names one, and
 * the same description, amount, currency and due date). Null when none matches (pure, for tests).
 */
export function feeOwedAgain(replaced: Obligation, open: readonly Obligation[]): Obligation | null {
  return (
    open.find(
      (o) =>
        o.id !== replaced.id &&
        o.status === 'open' &&
        o.source.kind === replaced.source.kind &&
        o.source.id === replaced.source.id &&
        o.description === replaced.description &&
        o.totals.amountMinor === replaced.totals.amountMinor &&
        o.totals.currency === replaced.totals.currency &&
        o.dueAt === replaced.dueAt,
    ) ?? null
  );
}

/** Said when a declined first charge undid the plan: nothing changed. */
export const PLAN_NOT_SET_UP =
  'No payment plan was set up, so the fee is due in full as before. Pay it with another card, or at the front desk.';

export const NOT_CHARGED = "You weren't charged.";
export const DECLINED_TEXT =
  'Your bank said no to this card. Try another card, or call the number on the back of your card.';
export const DESK_LINE = 'Or pay at the front desk.';
/** A card page that closed (its time was up, or "Pay another way") before the payment. */
export const PAGE_ENDED_TEXT = 'The payment page is closed. Choose how to pay, or try again later.';
export const PLAN_NEEDS_SAVED_CARD =
  'Paying in parts needs a saved card, because the later payments are charged to it. Add a card, or pay in full.';

export interface PaySheetProps {
  open: boolean;
  onClose: () => void;
  obligation: Obligation | null;
  /** "Maya · due Fri, Nov 27". */
  subtitle: string;
  /** Called when the payment succeeded, with the API's outcome. */
  onPaid: (outcome: PaymentOutcome) => void;
  returnFocusTo?: RefObject<unknown>;
}

export function PaySheet({
  open,
  onClose,
  obligation,
  subtitle,
  onPaid,
  returnFocusTo,
}: PaySheetProps) {
  const styles = useStyles();
  const { colors } = useTheme();
  const router = useRouter();
  const offline = useConnectivity().reachable === false;
  const api = useApi();
  const pay = useApiCommand('post', '/obligations/{id}/payments', {
    invalidate: PAYMENT_EFFECT_KEYS,
  });
  const choosePlan = useApiCommand('post', '/obligations/{id}/installment-plan', {
    invalidate: [...PAYMENT_EFFECT_KEYS, ...PLAN_KEYS],
  });
  const { offer, canPay, savedOn, plansOn, methods, query: savedCards } = usePayMethods(open);
  const zone = useKnownFacilityZone().zone;
  // After a plan was made and its first charge did not go through, the sheet pays the plan's first
  // instalment (an ordinary balance) instead of the fee the plan replaced.
  const [target, setTarget] = useState<Obligation | null>(null);
  // The declined first charge undid the plan (the API's answer), so the fee is owed in full again.
  const [undone, setUndone] = useState(false);
  const [split, setSplit] = useState(false);
  const planOptions = useApiQuery({
    path: '/obligations/{id}/installment-options',
    request: { path: { id: obligation?.id ?? '' } },
    enabled: open && plansOn && obligation !== null && target === null,
  });
  // The parent's own choice (or the card picked for them after a decline); the first method until then.
  const [picked, setPicked] = useState<string | null>(null);
  const [choosing, setChoosing] = useState(false);
  const [adding, setAdding] = useState(false);
  const addCard = useAddCard(offer, (saved) => {
    setPicked(saved.id);
    setAdding(false);
    setChoosing(false);
  });
  const resetAddCard = addCard.reset;
  const [declined, setDeclined] = useState<{
    key: string;
    label: string;
    paymentId: string;
  } | null>(null);
  const [pending, setPending] = useState<PaymentOutcome | null>(null);
  /** What the pending payment was made with. */
  const usedMethod = useRef<PayMethod | null>(null);
  /** The payment whose page closed before it was paid: nothing was charged. */
  const [ended, setEnded] = useState<string | null>(null);
  const [failure, setFailure] = useState<ApiError | null>(null);

  // A new balance starts clean.
  useEffect(() => {
    if (!open) return;
    setDeclined(null);
    setPending(null);
    setEnded(null);
    setFailure(null);
    setChoosing(false);
    setAdding(false);
    resetAddCard();
    setPicked(null);
    setTarget(null);
    setUndone(false);
    setSplit(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- only when another balance opens
  }, [open, obligation?.id]);

  const current = target ?? obligation;
  const option =
    plansOn && target === null && !undone && planOptions.data?.available
      ? planOptions.data.option
      : null;
  const splitting = split && option !== null;
  const amount = current
    ? formatMoney(
        splitting ? (option.schedule[0]?.amountMinor ?? 0) : current.totals.remainingMinor,
        current.totals.currency,
      )
    : '';
  // The card page takes any card, so it stays offered after one was declined there.
  const offered = useMemo(
    () => methods.filter((m) => m.key !== declined?.key || m.key === CARD_PAGE_KEY),
    [methods, declined],
  );
  // After a decline nothing is picked unless there is another method to pick.
  const method: PayMethod | null =
    offered.find((m) => m.key === picked) ?? (declined ? null : (offered[0] ?? null));
  const processing = pay.isProcessing || choosePlan.isProcessing;
  const blocked = pending !== null;
  const loadingCards = savedOn && savedCards.data === undefined && !savedCards.isError;

  const submit = async () => {
    if (!current || !obligation || !method) return;
    // After an undone plan only the fee owed again is payable; the replaced one is closed.
    if (undone && target === null) return;
    setFailure(null);
    setEnded(null);
    try {
      let outcome: PaymentOutcome;
      if (splitting) {
        // A plan always charges a saved card (SPK-PAY-018).
        if (!method.saved) return;
        const chosen = (await choosePlan.submit({
          path: { id: obligation.id },
          body: {
            count: option.count,
            paymentMethodId: method.saved.id,
            authorizeFutureInstallments: true,
          },
        })) as Schema<'ChosenInstallmentPlan'>;
        outcome = chosen.firstPayment;
        setSplit(false);
        if (outcome.payment.status === 'failed' && chosen.plan.status === 'canceled') {
          // The API undid the plan: the fee is owed again in full, as a new balance. The sheet
          // pays that one (the replaced fee is closed); until it is found, nothing is payable.
          setUndone(true);
          setTarget(null);
          const debtor = obligation.debtor.personId;
          const open = debtor
            ? await api
                .get('/obligations', { query: { debtorPersonId: debtor, status: 'open' } })
                .then((page) => page.items)
                .catch(() => [])
            : [];
          setTarget(feeOwedAgain(obligation, open));
        } else if (outcome.payment.status !== 'succeeded') {
          // The plan stands (an unknown charge, or money already on it): from here the sheet is
          // about its first instalment.
          setTarget(outcome.obligation);
        }
      } else {
        outcome = (await pay.submit({
          path: { id: current.id },
          body: method.body,
        })) as PaymentOutcome;
      }
      // "Pay" with a card page: the page opens as soon as its step is on the sheet.
      usedMethod.current = method;
      openPageOf(outcome.payment);
      settle(outcome, method);
    } catch (error) {
      setFailure(error as ApiError);
    }
  };

  /** What the sheet does with an answer about the payment it made with `used`. */
  const settle = (outcome: PaymentOutcome, used: PayMethod) => {
    const { status } = outcome.payment;
    if (status === 'succeeded') {
      onPaid(outcome);
      return;
    }
    if (status === 'failed') {
      // 3b: the failed method turns red and the next one is picked for the parent.
      setPending(null);
      setDeclined({ key: used.key, label: used.label, paymentId: outcome.payment.id });
      const next = methods.find(
        (m) => m.key !== used.key && !/decline|timeout|unreachable/u.test(m.key),
      );
      setPicked(next?.key ?? null);
      setChoosing(false);
      return;
    }
    if (status === 'canceled') {
      setPending(null);
      setEnded(outcome.payment.id);
      return;
    }
    setPending(outcome);
  };

  /** The payment the sheet waits for, as the API answers after its page or "Check now". */
  const stepChanged = (payment: PaymentDetail) => {
    const used = usedMethod.current;
    if (pending && used) settle({ ...pending, payment }, used);
  };

  const payLabel = processing
    ? 'Paying…'
    : declined && method
      ? `Pay ${amount} with ${method.short}`
      : splitting
        ? `Pay ${amount} today`
        : `Pay ${amount}`;
  const laterSteps = splitting ? option.schedule.slice(1) : [];
  const dayOf = (iso: string) => formatDay(iso, zone).split(', ')[1] ?? formatDay(iso, zone);
  const art = activityArtwork['soccer-league'].square;
  // The card page or the bank's page is what is left to do: nothing else to choose meanwhile.
  const stepWaits = pending?.payment.status === 'action_required' && offer.kind === 'page';
  const needsSavedCard = splitting && !method?.saved;
  const othersTitle =
    savedOn && offer.kind !== 'page' ? 'Other saved cards' : 'Other payment methods';

  return (
    <Sheet
      open={open && obligation !== null}
      onClose={onClose}
      title={
        obligation
          ? feeName(obligation.description) === 'Order'
            ? 'Pay for your order'
            : `Pay for ${obligation.description}`
          : 'Pay'
      }
      locked={processing}
      returnFocusTo={returnFocusTo}
      headerContent={
        obligation ? (
          <View style={styles.tile}>
            <Artwork source={art} aspectRatio={1} style={styles.tileArt} />
            <View style={styles.tileWords}>
              <Text variant="headline" style={styles.tileTitle}>
                {feeName(obligation.description)}
              </Text>
              <Text variant="footnote" tone="muted">
                {subtitle}
              </Text>
            </View>
          </View>
        ) : undefined
      }
      testID="pay-sheet"
    >
      {obligation ? (
        <View style={styles.body}>
          <View
            style={styles.amountBox}
            accessible
            accessibilityLabel={`${splitting ? scheduleLabel(option) : 'Amount due'} ${amount}`}
          >
            <Text variant="callout" tone="muted" style={styles.center}>
              {splitting ? scheduleLabel(option) : 'Amount due'}
            </Text>
            <Text style={styles.amount} testID="pay-amount">
              {amount}
            </Text>
          </View>

          {option && canPay && !stepWaits && !declined && !pending ? (
            <SegmentedControl
              label="How to pay"
              pattern="radio"
              segments={[
                { value: 'full', label: 'Pay in full' },
                {
                  value: 'split',
                  label: splitLabel(option),
                  accessibilityLabel: `${option.count} payments, ${scheduleLabel(option)}`,
                },
              ]}
              value={split ? 'split' : 'full'}
              onChange={(value) => setSplit(value === 'split')}
              disabled={processing}
              testID="pay-plan"
            />
          ) : null}
          {undone ? (
            <InfoCard
              tone="info"
              icon="event_repeat"
              message={PLAN_NOT_SET_UP}
              testID="pay-plan-undone"
            />
          ) : target ? (
            <InfoCard
              tone="info"
              icon="event_repeat"
              message="Your payment plan is set up. Pay its first payment to start it."
              testID="pay-plan-made"
            />
          ) : null}

          {stepWaits ? null : canPay ? (
            <>
              {ended ? (
                <LiveRegion
                  announcement={sentences(NOT_CHARGED, PAGE_ENDED_TEXT)}
                  occurrence={ended}
                  testID="pay-page-ended"
                >
                  <InfoCard tone="info" title={NOT_CHARGED} message={PAGE_ENDED_TEXT} />
                </LiveRegion>
              ) : null}
              {declined ? (
                <View style={[styles.method, styles.methodDeclined]} testID="pay-method-declined">
                  <View style={[styles.methodIcon, styles.methodIconDeclined]}>
                    <Icon name="credit_card_off" size={20} color={colors.danger} />
                  </View>
                  <View style={styles.methodWords}>
                    <Text variant="callout" style={styles.methodTitle}>
                      {declined.label}
                    </Text>
                    <StatusBadge tone="danger" label="Declined by your bank" />
                  </View>
                </View>
              ) : loadingCards ? (
                <View style={styles.method} testID="pay-method-loading">
                  <Text variant="callout" tone="muted">
                    Loading your saved cards…
                  </Text>
                </View>
              ) : savedOn && savedCards.isError && savedCards.data === undefined ? (
                <InfoCard
                  tone="warning"
                  icon="credit_card_off"
                  message="Your saved cards couldn't be loaded."
                  testID="pay-method-error"
                >
                  <Button
                    label="Try again"
                    variant="secondary"
                    onPress={() => void savedCards.refetch()}
                  />
                </InfoCard>
              ) : method ? (
                <MethodRow
                  label={method.label}
                  caption={method.caption}
                  onChange={() => setChoosing((v) => !v)}
                  disabled={processing}
                />
              ) : (
                // INTERACTIONS 2b row 3: no saved card, so the row adds one and Pay is disabled.
                <Pressable
                  onPress={() => setAdding((v) => !v)}
                  accessibilityRole="button"
                  accessibilityLabel={ADD_A_CARD}
                  accessibilityState={{ expanded: adding }}
                  style={styles.method}
                  testID="pay-add-card-row"
                >
                  <View style={styles.methodIcon}>
                    <Icon name="add_card" size={20} color={colors.text} />
                  </View>
                  <View style={styles.methodWords}>
                    <Text variant="callout" style={styles.methodTitle}>
                      {ADD_A_CARD}
                    </Text>
                    <Text variant="footnote" tone="muted">
                      No saved card yet
                    </Text>
                  </View>
                </Pressable>
              )}
              {declined ? (
                <LiveRegion
                  announcement={sentences(NOT_CHARGED, DECLINED_TEXT)}
                  occurrence={declined.paymentId}
                  style={styles.declinedBox}
                  testID="pay-declined"
                >
                  <Text variant="callout" style={styles.declinedTitle}>
                    {NOT_CHARGED}
                  </Text>
                  <Text variant="callout">{DECLINED_TEXT}</Text>
                  <SupportDetails errorCode="card_declined" reference={declined.paymentId} />
                </LiveRegion>
              ) : null}
              {choosing || declined ? (
                <MethodList
                  label={declined ? othersTitle : 'Payment method'}
                  heading={declined && (offered.length > 0 || savedOn) ? othersTitle : null}
                  methods={offered}
                  selected={method?.key ?? null}
                  onSelect={(key) => {
                    setPicked(key);
                    if (!declined) setChoosing(false);
                  }}
                  disabled={processing}
                  onAdd={savedOn ? () => setAdding((v) => !v) : null}
                  adding={adding}
                />
              ) : null}
              {savedOn && adding ? (
                <AddCard
                  offer={offer}
                  adding={addCard}
                  disabled={processing}
                  testID="pay-card-entry"
                />
              ) : null}
              {savedOn ? <AddCardNote adding={addCard} testID="pay-card-note" /> : null}
              {needsSavedCard && !loadingCards ? (
                <Text variant="footnote" tone="muted" testID="pay-plan-needs-card">
                  {PLAN_NEEDS_SAVED_CARD}
                </Text>
              ) : null}
            </>
          ) : (
            <NoCardHere offer={offer} />
          )}

          {pending ? (
            <LiveRegion
              announcement={sentences(paymentStatus(pending.payment.status).label)}
              occurrence={pending.payment.id}
              style={styles.pendingBox}
              testID="pay-pending"
            >
              <StatusBadge {...paymentStatus(pending.payment.status)} />
              {pending.payment.status === 'action_required' ? (
                <CardStep payment={pending.payment} onChanged={stepChanged} />
              ) : (
                <Text variant="callout">
                  The payment is still being confirmed. Do not pay again: it will show in Payments
                  once the provider answers.
                </Text>
              )}
              <Button
                label="Open the payment"
                variant="secondary"
                onPress={() => {
                  onClose();
                  router.push(`/payments/attempt/${pending.payment.id}` as Href);
                }}
              />
            </LiveRegion>
          ) : null}

          {splitting && method?.saved ? (
            <View style={styles.schedule} testID="pay-plan-schedule">
              {laterSteps.map((step) => (
                <View key={step.sequence} style={styles.scheduleRow}>
                  <Text variant="callout">{dayOf(step.dueAt)}</Text>
                  <Text variant="callout" style={styles.scheduleAmount}>
                    {formatMoney(step.amountMinor, option.currency)}
                  </Text>
                </View>
              ))}
              <Text variant="footnote" tone="muted">
                {`Paying today agrees that ${method.label} is charged on those dates. You can change the card or pay early in Payments.`}
              </Text>
            </View>
          ) : null}

          <CommandError
            wording="money"
            error={failure}
            what="the payment"
            onRetry={() => void submit()}
          />

          {canPay && !stepWaits ? (
            <Button
              label={payLabel}
              icon="lock"
              size="lg"
              block
              busy={processing}
              disabled={
                !method || offline || blocked || needsSavedCard || (undone && target === null)
              }
              onPress={() => void submit()}
              accessibilityHint="Pays the amount due now"
              testID="pay-submit"
            />
          ) : null}
          {offline ? (
            <Text variant="footnote" tone="muted" style={styles.center}>
              Paying needs a connection.
            </Text>
          ) : null}
          <Text variant="footnote" tone="muted" style={styles.center} testID="pay-desk-line">
            {DESK_LINE}
          </Text>
        </View>
      ) : null}
    </Sheet>
  );
}

function MethodRow({
  label,
  caption,
  onChange,
  disabled,
}: {
  label: string;
  caption: string | null;
  onChange: () => void;
  disabled: boolean;
}) {
  const styles = useStyles();
  const { colors } = useTheme();
  return (
    <View style={styles.method} testID="pay-method">
      <View style={styles.methodIcon}>
        <Icon name="credit_card" size={20} color={colors.text} />
      </View>
      <View style={styles.methodWords}>
        <Text variant="callout" style={styles.methodTitle}>
          {label}
        </Text>
        {caption ? (
          <Text variant="footnote" tone="muted">
            {caption}
          </Text>
        ) : null}
      </View>
      <Pressable
        onPress={onChange}
        disabled={disabled}
        accessibilityRole="button"
        accessibilityLabel="Change payment method"
        style={styles.change}
        hitSlop={8}
      >
        <Text variant="callout" tone="accent" style={styles.semibold}>
          Change
        </Text>
      </Pressable>
    </View>
  );
}

const useStyles = makeStyles(({ colors, toneBackgrounds }) => ({
  tile: { flexDirection: 'row', alignItems: 'center', gap: spacing.md },
  tileArt: { width: 52, height: 52, borderRadius: radius.sm },
  tileWords: { flex: 1, gap: 2 },
  tileTitle: { ...fonts.bold, fontSize: 19, lineHeight: 24 },
  body: { gap: spacing.md, paddingBottom: spacing.sm },
  amountBox: { alignItems: 'center', gap: spacing.xxs, paddingVertical: spacing.sm },
  center: { textAlign: 'center' },
  amount: { ...tabular(type.largeTitle), fontSize: 40, lineHeight: 46, color: colors.text },
  method: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.md,
    padding: spacing.md,
    borderRadius: radius.lg,
    borderWidth: 1,
    borderColor: colors.border,
    backgroundColor: colors.background,
  },
  methodDeclined: {
    borderWidth: 2,
    borderColor: colors.danger,
    backgroundColor: toneBackgrounds.danger,
  },
  methodIcon: {
    width: 40,
    height: 40,
    borderRadius: radius.sm,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: colors.surface,
  },
  methodIconDeclined: { backgroundColor: colors.background },
  methodWords: { flex: 1, gap: 2 },
  methodTitle: { ...fonts.bold },
  change: { minHeight: 44, justifyContent: 'center', paddingHorizontal: spacing.xs },
  semibold: { ...fonts.semibold },
  declinedBox: {
    gap: spacing.xs,
    padding: spacing.md,
    borderRadius: radius.md,
    backgroundColor: toneBackgrounds.danger,
  },
  declinedTitle: { ...fonts.bold, color: colors.danger },
  pendingBox: { gap: spacing.sm },
  schedule: {
    gap: spacing.xs,
    padding: spacing.md,
    borderRadius: radius.lg,
    backgroundColor: colors.surface,
  },
  scheduleRow: { flexDirection: 'row', justifyContent: 'space-between' },
  scheduleAmount: { ...tabular({}), ...fonts.semibold },
}));
