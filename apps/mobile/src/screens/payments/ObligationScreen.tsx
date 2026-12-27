/**
 * SCR-C-34 Payments, one amount due (SPK-PAY-005, SPK-PAY-006, SPK-PAY-007,
 * SPK-REG-003, SPK-AT-004, §4.9, §4.11, SPK-UX-004, SPK-UX-008; DEC-008, DEC-019, DEC-056,
 * DEC-073 and POL-016 are the API's configuration or pending decisions, never the app's).
 *
 * - `GET /v1/obligations/{id}`: "Left to pay" and "Paid" as stat tiles (ADR-008 `StatTile`), then
 *   amount, received, applied, left to pay and any overpayment, which stays visible (SPK-PAY-005),
 *   with the due date.
 * - `GET /v1/orders/{id}`: the order lines per participant, credits applied and the order's
 *   payment and fulfillment state ("Payment received. We are completing your registration." for
 *   `recovery_required`).
 * - `GET /v1/installment-plans/{id}`: every installment with its amount, due date (and the date
 *   it was moved from), state, failure reason and notice, plus the authorization and the notice
 *   and retry rules as the API states them. A failed installment reads "Payment attention needed";
 *   retrying it is a facility action (`POST /v1/installments/{id}/collect` is finance staff only).
 * - Pay: `POST /v1/obligations/{id}/payments` with the chosen method
 *   (`features/money/pay-methods.ts`: a saved card or the provider's own card page) and one
 *   idempotency key per intent. "Payment processing" and "Payment outcome being confirmed. Do not
 *   pay again." are never shown as success or failure (SPK-PAY-007): no answer means the outcome
 *   is unknown, "Check again" repeats the same intent with the same key, and the API refuses a
 *   second payment while one is unresolved (PAYMENT_OUTCOME_UNKNOWN). A success status whose answer
 *   could not be read (RESPONSE_UNREADABLE) is such an answer too: the payment may have been taken.
 *   A refusal before running (`refusedBeforeRunning`: payments paused while the service recovers
 *   from a restore, SPK-AT-028) of a first attempt is not: nothing ran, so it reads "Not done" with
 *   the API's message and paying stays possible later, never "Do not pay again". The same refusal
 *   of "Check again" (`refusedAfterNoAnswer`) proves only that the check did not run: "Do not pay
 *   again" and the blocked Pay stay, and it reads "Check not run" with the API's message
 *   (R4-CLIENTS-A11Y-COPY-01). When "Check again" finds that
 *   the first attempt committed but its answer was lost (IDEMPOTENCY_OUTCOME_UNAVAILABLE), it reads
 *   "This may already have been done": paying stays blocked and the balance and payments are read
 *   again, so a recorded attempt shows as on its way. A receipt is shown only when the API returns
 *   one. Every outcome of Pay ("Payment outcome being confirmed. Do not pay again.", "Payment
 *   received", "Payment failed", "Payment processing", a payment on its way) is announced to
 *   screen readers with what to do next (`ui/announce`, SPK-UX-009, NA-A01).
 * - `liveAttempt` (FIN-01): a payment toward this balance that is still on its way or whose
 *   outcome is unknown, wherever it was started (another device, the front desk, an earlier visit),
 *   is shown with "Do not pay again" and paying is blocked until the API no longer reports it;
 *   "Check again" reads the balance again and "Open the payment" shows the attempt when the
 *   account's own payments list it (another payer's attempt says it may be someone else's).
 *
 * While the API takes no card (DEC-019, Technical lead/account owners) the screen says "Paying in
 * the app isn't available yet. Pay at the front desk for now." (PA-11) with the decision in the
 * "Details for support" fold, instead of a payment method. Development builds use the API's fake
 * provider (features/money/dev), gated by `__DEV__` and the release-bundle check. A step that waits
 * for the payer (`action_required`) is `features/money/cards/CardStep.tsx`.
 *
 * States: loading; empty: not applicable; ready; validation failure (the API's message, e.g. a
 * payment above the balance); permission restriction (not available; only the payer sees payment
 * details); stale version (state changed: reload); offline (cached with age, Pay disabled);
 * processing; success ("Payment received" with the receipt); partial completion: not permitted;
 * recovery required (unknown outcome: "Do not pay again").
 */
import type { ApiError, Schema } from '@sportspark/api-client';
import { useQueryClient } from '@tanstack/react-query';
import { Stack, useLocalSearchParams, useRouter } from 'expo-router';
import { useEffect, useState } from 'react';
import { View } from 'react-native';
import {
  RESPONSE_UNREADABLE_CODE,
  mayHaveTakenEffect,
  refusedAfterNoAnswer,
  tookEffectOutcomeLost,
} from '../../api/command-outcome';
import { useApiCommand } from '../../api/useApiCommand';
import { useApiQuery } from '../../api/useApiQuery';
import { CommandError } from '../../ui/CommandError';
import { DevPaymentMethodPicker } from '../../features/money/dev';
import { feeName, formatInstant, formatMoney } from '../../features/money/format';
import { useKnownFacilityZone } from '../../features/today/known-zone';
import {
  liveAttemptStatus,
  liveAttemptText,
  type LiveAttempt,
} from '../../features/money/payment-lists';
import { PAYMENT_EFFECT_KEYS } from '../../features/money/payment-effects';
import { moneyRoutes, param } from '../../features/money/routes';
import { SecondaryRead } from '../../features/money/SecondaryRead';
import {
  obligationStatus,
  paymentIsUnresolved,
  paymentStatus,
  type Obligation,
  type PaymentAttempt,
  type PaymentOutcome,
  type Receipt,
  failureWords,
} from '../../features/money/status';
import { Actions, NoCardHere, usePullToRefresh } from '../../features/money/surfaces';
import { openPageOf } from '../../features/money/cards/card-entry';
import { CardStep } from '../../features/money/cards/CardStep';
import { MethodPicker, useMethodChoice } from '../../features/money/cards/MethodPicker';
import { useConnectivity, useNow } from '../../providers/AppProviders';
import { RequireSession } from '../../session/RequireSession';
import { LiveRegion, sentences } from '../../ui/announce';
import { Button } from '../../ui/Button';
import { FieldValue as Field } from '../../ui/Field';
import { QueryBoundary } from '../../ui/QueryBoundary';
import { RefusedBeforeRunning } from '../../ui/RefusedBeforeRunning';
import { Screen } from '../../ui/Screen';
import { Section } from '../../ui/Section';
import { StatTile } from '../../ui/StatTile';
import { StatusBadge } from '../../ui/StatusBadge';
import { SupportDetails } from '../../ui/SupportDetails';
import { Text } from '../../ui/Text';
import { layout, makeStyles, spacing } from '../../ui/theme';
import { NotFoundScreen } from '../not-found/NotFoundScreen';
import { InstallmentsSection, OrderSection } from './OrderSections';

type PayBody = Schema<'PayObligationRequest'>;

const UNCONFIRMED_LABEL = 'Payment outcome being confirmed. Do not pay again.';
const NO_ANSWER_BODY =
  'We did not get an answer, so the payment may have gone through. Checking again is safe: it asks about the same payment and cannot charge twice.';
/** RESPONSE_UNREADABLE: the service answered success, but its answer could not be read. */
const UNREADABLE_ANSWER_BODY =
  'The service answered, but its answer could not be read, so the payment may have gone through. Checking again is safe: it asks about the same payment and cannot charge twice.';

/** "Left to pay" and "Paid" at the top of the page: the figures the customer came for. */
function Tiles({ obligation }: { obligation: Obligation }) {
  const styles = useStyles();
  const now = useNow();
  const zone = useKnownFacilityZone().zone;
  const t = obligation.totals;
  const status = obligationStatus(obligation, now, zone);
  return (
    <View style={styles.tiles} testID="obligation-tiles">
      <StatTile
        label="Left to pay"
        value={formatMoney(t.remainingMinor, t.currency)}
        sublabel={status.label}
        tone={status.tone === 'warning' ? 'warning' : 'default'}
        testID="obligation-left"
      />
      <StatTile
        label="Paid"
        value={formatMoney(t.receivedMinor, t.currency)}
        sublabel={`of ${formatMoney(t.amountMinor, t.currency)}`}
        testID="obligation-paid"
      />
    </View>
  );
}

/**
 * The rest of the figures the API states. "Left to pay", the due date and the state are in the
 * tiles above, so they are not repeated here.
 */
function Totals({ obligation }: { obligation: Obligation }) {
  const t = obligation.totals;
  return (
    <Section title={feeName(obligation.description)}>
      <Field label="Amount" value={formatMoney(t.amountMinor, t.currency)} />
      <Field label="Received" value={formatMoney(t.receivedMinor, t.currency)} />
      <Field label="Applied to this balance" value={formatMoney(t.allocatedMinor, t.currency)} />
      {t.excessMinor > 0 ? (
        <>
          <Field label="Paid beyond the balance" value={formatMoney(t.excessMinor, t.currency)} />
          <Text variant="caption" tone="muted">
            The extra is not lost: the facility holds it under its overpayment policy.
          </Text>
        </>
      ) : null}
    </Section>
  );
}

function ReceiptView({ receipt }: { receipt: Receipt }) {
  const zone = useKnownFacilityZone().zone;
  return (
    <View testID="receipt">
      <Field
        label="Receipt"
        value={`${formatMoney(receipt.amountMinor, receipt.currency)} received ${formatInstant(receipt.receivedAt, zone)}`}
      />
      <Field
        label="Applied to this balance"
        value={formatMoney(receipt.allocatedMinor, receipt.currency)}
      />
      {receipt.excessMinor > 0 ? (
        <Field
          label="Paid beyond the balance"
          value={formatMoney(receipt.excessMinor, receipt.currency)}
        />
      ) : null}
    </View>
  );
}

function PaymentResult({
  outcome,
  attempt,
  onCheck,
  onStep,
  checking,
}: {
  outcome: PaymentOutcome;
  attempt: PaymentAttempt;
  onCheck: () => void;
  /** The API's answer after the card page, the bank's page or "Check now". */
  onStep: (payment: PaymentAttempt) => void;
  checking: boolean;
}) {
  const status = paymentStatus(attempt.status);
  const unresolved = paymentIsUnresolved(attempt.status);
  const explanation =
    attempt.status === 'unknown'
      ? 'We have not had a final answer from the payment provider. Do not pay again: the facility confirms the outcome'
      : attempt.status === 'processing' || attempt.status === 'created'
        ? 'The provider is still working on this payment. Do not pay again.'
        : attempt.status === 'failed' && attempt.failureReason
          ? /^[a-z0-9_]+$/u.test(attempt.failureReason)
            ? `${failureWords(attempt.failureReason)} You can try another payment.`
            : `${attempt.failureReason}. Nothing was charged; you can try another payment.`
          : attempt.status === 'canceled'
            ? failureWords('canceled')
            : null;
  const overpaid = outcome.overpaymentCreditId
    ? 'The amount beyond the balance is held as a credit awaiting approval.'
    : null;
  // SPK-UX-009, NA-A01: the outcome of Pay, and every re-read that changes it, is announced with
  // what to do next. The waiting time and the receipt's time are left out of the words.
  const announcement = sentences(
    status.label,
    explanation,
    outcome.receipt && attempt.status === 'succeeded'
      ? `Receipt: ${formatMoney(outcome.receipt.amountMinor, outcome.receipt.currency)} received`
      : null,
    overpaid,
    unresolved ? 'Check again' : null,
  );
  return (
    <Section title="Your payment" testID="payment-result">
      <LiveRegion announcement={announcement} testID="payment-result-live">
        <StatusBadge {...status} testID="payment-status" />
        <Field label="Amount" value={formatMoney(attempt.amountMinor, attempt.currency)} />
        {explanation ? (
          <Text variant="body">
            {attempt.status === 'unknown'
              ? `${explanation}${attempt.unknownSince ? ` (waiting since ${formatInstant(attempt.unknownSince)})` : ''}.`
              : explanation}
          </Text>
        ) : null}
      </LiveRegion>
      {attempt.status === 'action_required' ? (
        <CardStep payment={attempt} onChanged={onStep} />
      ) : null}
      {unresolved && !attempt.actionRequired ? (
        <Actions>
          <Button label="Check again" variant="secondary" onPress={onCheck} busy={checking} />
        </Actions>
      ) : null}
      {outcome.receipt && attempt.status === 'succeeded' ? (
        <ReceiptView receipt={outcome.receipt} />
      ) : null}
      {overpaid ? (
        <Text variant="caption" tone="muted">
          {overpaid}
        </Text>
      ) : null}
    </Section>
  );
}

function PaySection({
  obligation,
  onOutcome,
  blocked,
}: {
  obligation: Obligation;
  onOutcome: (outcome: PaymentOutcome) => void;
  /** A payment from this screen is unresolved: another must not start (SPK-PAY-007). */
  blocked: boolean;
}) {
  const { reachable } = useConnectivity();
  const offline = reachable === false;
  const queryClient = useQueryClient();
  const pay = useApiCommand('post', '/obligations/{id}/payments', {
    invalidate: PAYMENT_EFFECT_KEYS,
  });
  // What a payment changes, read again when the payment may have been (or was) made without an
  // answer: a recorded attempt then shows as on its way and blocks paying (SPK-PAY-007).
  const reread = () => {
    for (const queryKey of PAYMENT_EFFECT_KEYS) void queryClient.invalidateQueries({ queryKey });
  };
  const choice = useMethodChoice();
  const { offer, canPay, savedOn } = choice.pay;
  // The development stand-in's scenarios are picked one by one; nothing is chosen beforehand.
  const Scenarios = offer.kind === 'test' && !savedOn ? DevPaymentMethodPicker : null;
  const [token, setToken] = useState<string | null>(null);
  const body: PayBody | null = Scenarios
    ? token
      ? { paymentMethodToken: token }
      : null
    : canPay
      ? (choice.method?.body ?? null)
      : null;
  const [failure, setFailure] = useState<ApiError | null>(null);
  /**
   * The last attempt that got no definite answer (`mayHaveTakenEffect`): no response, still running
   * under this key, a server failure, or a success whose answer could not be read. Kept while it is
   * checked again and while a check of it is refused before running (`refusedAfterNoAnswer`, which
   * says nothing about this attempt); cleared by any other answer.
   */
  const [unanswered, setUnanswered] = useState<ApiError | null>(null);
  const [sent, setSent] = useState<PayBody | null>(null);
  const t = obligation.totals;

  const submit = async (body: PayBody) => {
    setFailure(null);
    setSent(body);
    try {
      const outcome = (await pay.submit({
        path: { id: obligation.id },
        body,
      })) as PaymentOutcome;
      openPageOf(outcome.payment);
      onOutcome(outcome);
      setToken(null);
      setUnanswered(null);
    } catch (error) {
      const apiError = error as ApiError;
      const refusedCheck = refusedAfterNoAnswer(apiError);
      setFailure(apiError);
      if (!refusedCheck) {
        setUnanswered(
          mayHaveTakenEffect(apiError) && apiError.code !== 'PAYMENT_OUTCOME_UNKNOWN'
            ? apiError
            : null,
        );
      }
      if (mayHaveTakenEffect(apiError) || tookEffectOutcomeLost(apiError) || refusedCheck) {
        reread();
      }
    }
  };

  // No definite answer yet: the payment may still take effect, so it is never shown as a failure
  // (SPK-PAY-007) and paying stays blocked; "Check again" re-sends the same request under the same
  // key. A refusal before running of a first attempt is not one (CommandError shows "Not done");
  // a refusal of "Check again" leaves it unanswered and is shown beside it ("Check not run").
  const unknown = unanswered !== null;
  const checkRefused = failure !== null && refusedAfterNoAnswer(failure);
  const noAnswerBody =
    unanswered?.code === RESPONSE_UNREADABLE_CODE ? UNREADABLE_ANSWER_BODY : NO_ANSWER_BODY;
  // The API refused because a payment for this balance is unresolved (SPK-PAY-007).
  const inProgressElsewhere = failure?.code === 'PAYMENT_OUTCOME_UNKNOWN';
  // An earlier attempt under this key committed and its answer was lost
  // (IDEMPOTENCY_OUTCOME_UNAVAILABLE): the payment may have been made, so paying stays blocked.
  const lost = failure !== null && tookEffectOutcomeLost(failure);
  const disabled = !body || offline || blocked || unknown || inProgressElsewhere || lost;

  return (
    <Section title="Pay" testID="pay-section">
      {Scenarios ? (
        <Scenarios value={token} onChange={setToken} />
      ) : !canPay ? (
        // DEC-019 (PA-11): what to do instead, in words; the decision is in the fold.
        <NoCardHere offer={offer} />
      ) : blocked || unknown || inProgressElsewhere || lost ? null : (
        <MethodPicker choice={choice} disabled={pay.isProcessing} />
      )}
      {offline ? (
        <Text variant="caption" tone="muted">
          Needs a connection.
        </Text>
      ) : null}
      {canPay ? (
        <Actions>
          <Button
            label={`Pay ${formatMoney(t.remainingMinor, t.currency)}`}
            onPress={() => body && void submit(body)}
            disabled={disabled}
            busy={pay.isProcessing}
            accessibilityHint="Pays the amount left to pay"
          />
        </Actions>
      ) : null}
      {unknown && sent ? (
        <>
          <LiveRegion
            testID="payment-no-answer"
            announcement={sentences(UNCONFIRMED_LABEL, noAnswerBody, 'Check again')}
            occurrence={unanswered}
          >
            <StatusBadge tone="warning" label={UNCONFIRMED_LABEL} />
            <Text variant="body">{noAnswerBody}</Text>
            <Actions>
              <Button
                label="Check again"
                onPress={() => void submit(sent)}
                busy={pay.isProcessing}
                disabled={offline}
              />
            </Actions>
            <SupportDetails errorCode={unanswered?.code} reference={unanswered?.correlationId} />
          </LiveRegion>
          {checkRefused && failure ? (
            <RefusedBeforeRunning
              error={failure}
              priorUnknown
              payment
              testID="payment-check-refused"
            />
          ) : null}
        </>
      ) : inProgressElsewhere ? (
        <LiveRegion
          testID="payment-in-progress"
          announcement={sentences(UNCONFIRMED_LABEL, failure?.message)}
          occurrence={failure}
        >
          <StatusBadge tone="warning" label={UNCONFIRMED_LABEL} />
          <Text variant="body">{failure?.message}</Text>
          <SupportDetails errorCode={failure?.code} reference={failure?.correlationId} />
        </LiveRegion>
      ) : failure ? (
        <CommandError
          wording="money"
          error={failure}
          what="the payment"
          onRetry={() => sent && void submit(sent)}
        />
      ) : null}
    </Section>
  );
}

/**
 * A payment toward this balance that the API reports as still on its way or unknown (FIN-01),
 * wherever it was started. Paying again is blocked while it shows (SPK-PAY-007).
 */
function LiveAttemptSection({
  live,
  onCheck,
  checking,
}: {
  live: LiveAttempt;
  onCheck: () => void;
  checking: boolean;
}) {
  const router = useRouter();
  const { reachable } = useConnectivity();
  // FIN-01: for an individual balance the API also reports the payment of someone else who pays
  // for it (a co-guardian), which this account may not open (`GET /payments/{id}` needs `pay`
  // over its payer). "Open the payment" is offered only for an attempt the account's own payments
  // list; LiveAttempt names no payer and no "readable" flag (reported).
  const mine = useApiQuery({
    path: '/me/payments',
    request: { query: { status: live.status, limit: 50 } },
  });
  const openable = mine.data?.items.some((attempt) => attempt.id === live.id) === true;
  return (
    <Section title="A payment is on its way" testID="live-attempt">
      {/* Appears when a read finds it (after Pay got no answer, or on "Check again"). */}
      <LiveRegion
        announcement={sentences(
          liveAttemptStatus(live).label,
          liveAttemptText(live),
          'Check again',
        )}
      >
        <StatusBadge {...liveAttemptStatus(live)} testID="live-attempt-status" />
        <Text variant="body">{liveAttemptText(live)}</Text>
      </LiveRegion>
      {mine.data !== undefined && !openable ? (
        <Text variant="caption" tone="muted">
          It may have been started by someone else who pays for this balance. It is shown here so
          the balance is not paid twice.
        </Text>
      ) : null}
      {live.status === 'action_required' && openable ? (
        <Text variant="body">Open the payment to finish it, or to pay another way.</Text>
      ) : null}
      <Actions>
        <Button
          label="Check again"
          variant="secondary"
          onPress={onCheck}
          busy={checking}
          disabled={reachable === false}
          accessibilityHint="Reads this balance again; it never pays"
        />
        {openable ? (
          <Button
            label="Open the payment"
            variant="secondary"
            onPress={() => router.push(moneyRoutes.payment(live.id))}
          />
        ) : null}
      </Actions>
    </Section>
  );
}

function ObligationDetail({
  obligation,
  onCheck,
  checking,
}: {
  obligation: Obligation;
  /** Reads the balance again (its `liveAttempt` with it). */
  onCheck: () => void;
  checking: boolean;
}) {
  const order = useApiQuery({
    path: '/orders/{id}',
    request: { path: { id: obligation.orderId ?? '' } },
    enabled: obligation.orderId !== null,
  });
  const planId = order.data?.installmentPlanId ?? null;
  const plan = useApiQuery({
    path: '/installment-plans/{id}',
    request: { path: { id: planId ?? '' } },
    enabled: planId !== null,
  });
  const [outcome, setOutcome] = useState<PaymentOutcome | null>(null);
  const unresolved = outcome !== null && paymentIsUnresolved(outcome.payment.status);
  const latest = useApiQuery({
    path: '/payments/{id}',
    request: { path: { id: outcome?.payment.id ?? '' } },
    enabled: unresolved,
    staleTime: 0,
  });
  const attempt: PaymentAttempt | null = latest.data ?? outcome?.payment ?? null;
  // The API's live attempt for this balance; the one paid from this screen is shown by its result.
  const live = obligation.liveAttempt ?? null;
  const liveElsewhere = live !== null && live.id !== attempt?.id ? live : null;
  const blocked = (attempt !== null && paymentIsUnresolved(attempt.status)) || live !== null;
  const queryClient = useQueryClient();
  const latestStatus = latest.data?.status;
  // A re-read that settles the attempt (processing or unknown to succeeded or failed) changes the
  // balance, the installments, the order and credits: read them again.
  const [refreshing, setRefreshing] = useState(false);
  useEffect(() => {
    if (!latestStatus || paymentIsUnresolved(latestStatus)) return;
    setRefreshing(true);
    void Promise.all(
      PAYMENT_EFFECT_KEYS.map((queryKey) => queryClient.invalidateQueries({ queryKey })),
    ).finally(() => setRefreshing(false));
  }, [latestStatus, queryClient]);
  return (
    <View>
      <Tiles obligation={obligation} />
      <Totals obligation={obligation} />
      {liveElsewhere ? (
        <LiveAttemptSection live={liveElsewhere} onCheck={onCheck} checking={checking} />
      ) : null}
      {outcome && attempt ? (
        <PaymentResult
          outcome={outcome}
          attempt={attempt}
          onCheck={() => void latest.refetch()}
          onStep={(payment) => setOutcome({ ...outcome, payment })}
          checking={latest.fetchStatus === 'fetching'}
        />
      ) : null}
      {obligation.status === 'open' && obligation.totals.remainingMinor > 0 && !refreshing ? (
        <PaySection obligation={obligation} onOutcome={setOutcome} blocked={blocked} />
      ) : null}
      {obligation.orderId !== null ? (
        <SecondaryRead query={order} label="the order" title="Order">
          {(data) => <OrderSection order={data} />}
        </SecondaryRead>
      ) : null}
      {planId !== null ? (
        <SecondaryRead query={plan} label="the installments" title="Installments">
          {(data) => <InstallmentsSection plan={data} />}
        </SecondaryRead>
      ) : null}
    </View>
  );
}

export function ObligationScreen({ obligationId }: { obligationId: string }) {
  const obligation = useApiQuery({
    path: '/obligations/{id}',
    request: { path: { id: obligationId } },
  });
  const { refreshing, onRefresh } = usePullToRefresh();
  return (
    <Screen onRefresh={onRefresh} refreshing={refreshing}>
      <RequireSession what="this balance">
        <QueryBoundary
          query={obligation}
          label="the balance"
          empty={{ title: 'Not available', description: '' }}
          unavailableOffline={['paying a balance']}
        >
          {(data) => (
            <ObligationDetail
              obligation={data}
              onCheck={() => void obligation.refetch()}
              checking={obligation.fetchStatus === 'fetching'}
            />
          )}
        </QueryBoundary>
      </RequireSession>
    </Screen>
  );
}

/** Route component for app/payments/[obligationId].tsx. */
export function ObligationRoute() {
  const id = param(useLocalSearchParams<{ obligationId: string }>().obligationId);
  return (
    <>
      <Stack.Screen options={{ title: 'Amount due' }} />
      {id ? <ObligationScreen obligationId={id} /> : <NotFoundScreen />}
    </>
  );
}

const useStyles = makeStyles(() => ({
  tiles: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: spacing.md,
    paddingHorizontal: layout.gutter,
    marginTop: spacing.sm,
  },
}));
