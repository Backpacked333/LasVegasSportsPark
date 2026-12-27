/**
 * The step a payment waits for (SPK-PAY-007, SPK-UX-004, §4.11): entering the card on the
 * provider's page, or confirming with the bank. Shown wherever a payment with `action_required`
 * is: the Pay sheet, the registration's outcome, the payment and the balance.
 *
 * - The payer gets "Open the payment page" or "Authenticate with your bank", "Check now", and, for
 *   a card page, "Pay another way", which closes the page at the provider first so the payment can
 *   never be made twice. The page of a payment started a moment ago opens by itself, once.
 * - Everyone else who may see the payment reads what it waits for and gets no button: only the
 *   payer receives the address (`actionRequired`).
 * - After coming back the API is asked at once; "Check now" asks again. Nothing here ever says
 *   that a payment was made because a page returned.
 * - Without an answer the person may have paid: "Check again" is offered and the page is not.
 * - In a browser the whole app can be closed on the card page. Whoever comes back later to a payment
 *   that still waits has it asked about once, without a tap (spec 3.7 "We are checking").
 */
import type { Schema } from '@sportspark/api-client';
import { useEffect, useRef } from 'react';
import { Platform, View } from 'react-native';
import { useConnectivity, useNow } from '../../../providers/AppProviders';
import { LiveRegion, sentences } from '../../../ui/announce';
import { Button } from '../../../ui/Button';
import { CommandError } from '../../../ui/CommandError';
import { InfoCard } from '../../../ui/InfoCard';
import { Text } from '../../../ui/Text';
import { makeStyles, spacing } from '../../../ui/theme';
import { useKnownFacilityZone } from '../../today/known-zone';
import { formatTime } from '../../today/time';
import { onStarted, takeStarted } from './card-entry';
import { useCardOffer } from './useCardOffer';
import { useCardStep, type PaymentDetail } from './useCardStep';

export const PAGE_TEXT =
  'Enter your card on the secure payment page. It opens in your browser and brings you back here.';
/** The app in a browser goes to the page itself, in the same tab (ADR-010). */
export const PAGE_TEXT_IN_BROWSER =
  'Enter your card on the secure payment page. It brings you back here afterwards.';
const inBrowser = () => Platform.OS === 'web';
/** What the button that opens the provider's or the bank's page does. */
export const pageHint = () =>
  inBrowser() ? 'Leaves this page and brings you back afterwards' : 'Opens in your browser';
export const PAGE_CLOSED_TEXT =
  'The payment page has closed. Check what became of this payment before you pay again.';
export const BANK_TEXT =
  "Your bank wants to confirm this payment with you. It isn't paid until you do.";
export const OTHERS_PAGE_TEXT =
  "Waiting for the person who is paying to enter their card. It isn't paid yet.";
export const OTHERS_BANK_TEXT =
  "Waiting for the person who is paying to confirm with their bank. It isn't paid yet.";
export const NOT_OPENED_TEXT = "The page couldn't be opened. Nothing was paid. Try again.";
export const NOT_FINISHED_TEXT =
  "This payment isn't finished yet. If you did finish it, check again in a moment.";
/**
 * A payment started here opens its page by itself within this time of being shown (technical
 * value). One that does not was started before: in another tab, or in one that was closed.
 */
const STARTED_HERE_MS = 1_000;
const DEV_TEXT =
  'The development payment provider finishes this step by itself; this screen updates when it does.';

type WaitingPayment = Pick<
  NonNullable<Schema<'PaymentAttempt'>>,
  'id' | 'status' | 'actionRequired' | 'waitingFor'
>;

export function CardStep({
  payment,
  onChanged,
}: {
  payment: WaitingPayment;
  /** The API's answer after the page, "Check now" or "Pay another way". */
  onChanged: (payment: PaymentDetail) => void;
}) {
  const styles = useStyles();
  const offline = useConnectivity().reachable === false;
  const now = useNow();
  const zone = useKnownFacilityZone().zone;
  const offer = useCardOffer();
  const step = useCardStep(offer, onChanged);
  const action = payment.actionRequired;
  const ready = offer.kind !== 'loading';
  const { open } = step;
  const startedHere = useRef(false);
  // "Pay" was pressed a moment ago: the page opens by itself, once.
  useEffect(() => {
    if (!ready || !action) return undefined;
    const openIfStarted = () => {
      if (!takeStarted(payment.id)) return;
      startedHere.current = true;
      void open(payment.id, action);
    };
    openIfStarted();
    return onStarted(openIfStarted);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once per payment; `open` is new each render
  }, [ready, payment.id, action?.url]);

  // Somebody who paid and closed the browser comes back to this step, minutes or seconds later: it
  // asks what became of the payment before they are told to enter a card again (SPK-PAY-007).
  const { check } = step;
  const waits = action !== null && action !== undefined;
  useEffect(() => {
    if (!inBrowser() || !ready || !waits) return undefined;
    const asking = setTimeout(() => {
      if (!startedHere.current) void check(payment.id);
    }, STARTED_HERE_MS);
    return () => clearTimeout(asking);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once, as the step is first shown
  }, [ready, waits, payment.id]);

  if (offer.kind === 'test') return <Text variant="body">{DEV_TEXT}</Text>;
  if (!action) {
    return (
      <Text variant="body" testID="card-step-other">
        {payment.waitingFor === 'bank' ? OTHERS_BANK_TEXT : OTHERS_PAGE_TEXT}
      </Text>
    );
  }
  const page = action.type === 'hosted_page';
  const closed = page && action.expiresAt !== undefined && Date.parse(action.expiresAt) <= +now;
  // They may have paid and nobody could say: only asking again is offered, never the page.
  const unsure = step.failure !== null && step.failure.work !== 'close';
  const words = closed
    ? PAGE_CLOSED_TEXT
    : page
      ? inBrowser()
        ? PAGE_TEXT_IN_BROWSER
        : PAGE_TEXT
      : BANK_TEXT;
  const note = step.notOpened
    ? NOT_OPENED_TEXT
    : step.stillWaiting > 0 && step.working === null && step.failure === null
      ? NOT_FINISHED_TEXT
      : null;
  return (
    <View style={styles.box} testID="card-step">
      {unsure ? null : <Text variant="body">{words}</Text>}
      {page && !closed && !unsure && action.expiresAt ? (
        <Text variant="footnote" tone="muted">
          {`The page is open until ${formatTime(action.expiresAt, zone)}.`}
        </Text>
      ) : null}
      {note ? (
        <LiveRegion
          announcement={sentences(note)}
          occurrence={`${step.stillWaiting}:${note}`}
          testID="card-step-note"
        >
          <InfoCard tone="warning" icon="credit_card" message={note} />
        </LiveRegion>
      ) : null}
      <CommandError
        wording="money"
        error={step.failure?.error ?? null}
        what={step.failure?.work === 'close' ? 'closing the payment page' : 'the payment'}
        onRetry={() =>
          void (step.failure?.work === 'close'
            ? step.closePage(payment.id)
            : step.check(payment.id))
        }
      />
      {closed || unsure ? null : (
        <Button
          label={page ? 'Open the payment page' : 'Authenticate with your bank'}
          icon="lock"
          block
          busy={step.working === 'page'}
          // Which page may be opened is the API's answer (`mayOpen`), so it is awaited first.
          disabled={offline || !ready || step.working !== null}
          onPress={() => {
            if (offer.kind === 'unreachable') offer.retry();
            void step.open(payment.id, action);
          }}
          accessibilityHint={pageHint()}
          testID="card-step-open"
        />
      )}
      {unsure ? null : (
        <Button
          label="Check now"
          variant="secondary"
          block
          busy={step.working === 'check'}
          disabled={offline || step.working !== null}
          onPress={() => void step.check(payment.id)}
          accessibilityHint="Asks what became of this payment; it never pays again"
          testID="card-step-check"
        />
      )}
      {page && !closed ? (
        <Button
          label="Pay another way"
          variant="text"
          block
          busy={step.working === 'close'}
          disabled={offline || step.working !== null}
          onPress={() => void step.closePage(payment.id)}
          accessibilityHint="Closes the payment page first, so you can't pay twice"
          testID="card-step-close"
        />
      ) : null}
    </View>
  );
}

const useStyles = makeStyles(() => ({ box: { gap: spacing.sm } }));
