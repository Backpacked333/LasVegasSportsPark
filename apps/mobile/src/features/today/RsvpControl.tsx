/**
 * SCR-C-04 / SCR-C-20 RSVP (SPK-CAP-003, §4.8 `POST /v1/fixtures/{id}/availability`, §4.9).
 *
 * - States: "Available", "Unavailable", "No response". "Tentative" is offered while the
 *   organization's `tentative_rsvp` capability is on (PA-14, DEC-064; `useTentativeOffered`); off,
 *   the control says so and shows a recorded tentative answer without offering it.
 * - One idempotency key per choice: retrying the same answer reuses it, a different answer is a
 *   new intent (useApiCommand). Nothing is queued offline: the choices are disabled with the
 *   reason (§4.15 "never pretend a queued action is committed").
 * - The API decides who may answer: a person not on an effective roster gets VALIDATION_FAILED,
 *   a missing authority ACCESS_DENIED or PARTICIPANT_AUTHORITY_REQUIRED, a fixture that no longer
 *   takes answers INVALID_TRANSITION. Each is shown with its code; nothing is retried blindly.
 * - An answer with no definite outcome (`mayHaveTakenEffect`: no response after sending, a 5xx) is
 *   never "Something went wrong" (§4.9, SPK-UX-008): the shared `ui/CommandError` (team wording) reads "No
 *   answer yet: this may already have been recorded", and "Check again" resends exactly the request
 *   that got no answer (same state, same `expectedRevision`), so it reuses its key.
 *   IDEMPOTENCY_OUTCOME_UNAVAILABLE reads "This may already have been done" with "Reload".
 * - Answers are for the signed-in person only. Which permission lets a guardian answer for a
 *   child is DEC-090 (pending), so the control does not offer it.
 * - CMP-04 (§4.9): an existing answer is changed only from the revision the person saw (the
 *   `responses` revision of `GET /v1/fixtures/{id}`, then the revision the last answer returned),
 *   sent as `expectedRevision`; STALE_REVISION offers "Reload". A person the fixture read says is
 *   on no roster (`rosterStatus: null`) is not offered the choices. Answers close at kickoff: the
 *   API answers INVALID_TRANSITION with `details.code: AVAILABILITY_CLOSED`, shown in those words.
 * - RSVP is neither attendance nor eligibility; the caption says so.
 * - Customer words (PA-11): a "game", never a "fixture"; an open decision is said as what to do
 *   now (`pendingMessage`), its code only in "Details for support".
 * - The answer logic is `useRsvpAnswer`, shared with Home's inline control (`RsvpInline.tsx`).
 */
import type { ApiError, Schema } from '@sportspark/api-client';
import { useState } from 'react';
import { Pressable, Text, View } from 'react-native';
import { useApiCommand, type CommandRequest } from '../../api/useApiCommand';
import { pendingMessage } from '../../copy/pending';
import { useConnectivity } from '../../providers/AppProviders';
import { answeredBeforeChange } from '../home/answers';
import { LiveText } from '../../ui/announce';
import { StateView } from '../../ui/StateView';
import { StatusBadge } from '../../ui/StatusBadge';
import { SupportDetails } from '../../ui/SupportDetails';
import { fonts, makeStyles, MIN_TOUCH_SIZE, radius, spacing, type } from '../../ui/theme';
import { CommandError } from '../../ui/CommandError';
import { fixtureAcceptsRsvp, rsvpStatus, suspendedAnswerNote, type RsvpState } from './status';
import { useTentativeOffered } from './tentative';
import { a11yState } from '../../ui/a11y-state';

type FixtureStatus = Schema<'FixtureStatus'>;

type RsvpRequest = CommandRequest<'post', '/fixtures/{id}/availability'>;

/** The answers offered while "tentative" is turned off (PA-14, DEC-064). */
export const OFFERED_RSVP_STATES: readonly RsvpState[] = ['available', 'unavailable'];
/** The answers offered while the organization's `tentative_rsvp` capability is on. */
export const OFFERED_RSVP_STATES_WITH_TENTATIVE: readonly RsvpState[] = [
  'available',
  'tentative',
  'unavailable',
];

/** The answers to offer now (`useTentativeOffered`). */
export function useOfferedRsvpStates(): readonly RsvpState[] {
  return useTentativeOffered() ? OFFERED_RSVP_STATES_WITH_TENTATIVE : OFFERED_RSVP_STATES;
}

export interface RsvpControlProps {
  fixtureId: string;
  fixtureStatus: FixtureStatus;
  /** The signed-in person's recorded answer from `GET /v1/fixtures/{id}` (`responses`). */
  myResponse: RsvpState | null;
  /** The revision of that answer (CMP-04); null or absent while none is recorded. */
  responseRevision?: number | null;
  /** The person answered before the game's time changed (`outdated`): asked to answer again. */
  outdated?: boolean;
  /** Whether the person is on a roster (`rosterStatus`); null or absent when the read did not say. */
  onRoster?: boolean | null;
  /** A suspension keeps the person out of this game: said next to the answer (SPK-AT-013). */
  suspended?: boolean;
  /** Called after a stale or closed answer so the screen reloads the fixture. */
  onReload?: () => void;
}

export const NEEDS_CONNECTION =
  'Answering needs a connection. Nothing is saved until you are back online.';
export const SAVING = 'Saving your answer…';
export const recordedText = (state: RsvpState) => `Answer recorded: ${rsvpStatus(state).label}.`;

/** `details.code` of the API's refusal of an answer after kickoff (CMP-04). */
export const AVAILABILITY_CLOSED = 'AVAILABILITY_CLOSED';

export function detailsCode(error: ApiError): string | null {
  const details = error.details as { code?: unknown } | null | undefined;
  return typeof details?.code === 'string' ? details.code : null;
}

function rsvpErrorView(
  styles: ReturnType<typeof useStyles>,
  error: ApiError,
  onRetry: () => void,
  onReload?: () => void,
) {
  if (error.code === 'PARTICIPANT_AUTHORITY_REQUIRED' || error.code === 'ACCESS_DENIED') {
    const forChild = error.code === 'PARTICIPANT_AUTHORITY_REQUIRED';
    return (
      <View style={styles.box}>
        <StateView
          variant="unavailable"
          title="Responding is not available"
          description={
            forChild
              ? `You can't answer for this person. ${pendingMessage('DEC-090')}`
              : "You can't answer for this game."
          }
        />
        <SupportDetails
          decisions={forChild ? ['DEC-090'] : undefined}
          errorCode={error.code}
          reference={error.correlationId}
        />
      </View>
    );
  }
  if (error.code === 'INVALID_TRANSITION' && detailsCode(error) === AVAILABILITY_CLOSED) {
    return (
      <View style={styles.box} testID="rsvp-closed">
        <StatusBadge tone="neutral" label="Availability closed at kickoff" />
        <StateView variant="error" error={error} onAction={onReload} />
      </View>
    );
  }
  if (error.code === 'INVALID_TRANSITION' || error.code === 'STALE_REVISION') {
    return <StateView variant="error" error={error} onAction={onReload} />;
  }
  // No definite answer ("No answer yet", "Check again" under the same key), a lost outcome ("This
  // may already have been done") or a definite refusal, decided by the shared predicates.
  return <CommandError wording="team" error={error} onRetry={onRetry} testID="rsvp-failure" />;
}

/**
 * The answer logic both RSVP controls share (this one and Home's `RsvpInline`): the command, the
 * answer shown, whether answers are open, and "Check again" resending exactly the last request.
 */
export function useRsvpAnswer({
  fixtureId,
  fixtureStatus,
  myResponse,
  responseRevision,
  outdated = false,
  onRoster,
}: Omit<RsvpControlProps, 'onReload'>) {
  const { reachable } = useConnectivity();
  const offline = reachable === false;
  const rsvp = useApiCommand('post', '/fixtures/{id}/availability', {
    // The fixture and the lists that carry its answers (Home, Schedule) are read again.
    invalidate: [
      ['api', '/fixtures/{id}'],
      ['api', '/me/fixtures'],
    ],
  });
  // The request last sent: "Check again" resends exactly it (same body, so the same key, §4.9).
  const [lastRequest, setLastRequest] = useState<RsvpRequest | null>(null);
  // The answer just given here, unless the read knows a newer time of the game than it was about.
  const askedAgain =
    outdated && (rsvp.data === undefined || (responseRevision ?? 0) >= rsvp.data.revision);
  const recorded = (askedAgain ? null : (rsvp.data?.state as RsvpState)) ?? myResponse ?? null;
  const open = fixtureAcceptsRsvp(fixtureStatus) && onRoster !== false;
  // The revision this person last saw: the answer just recorded, else the fixture read's.
  const expectedRevision = rsvp.data?.revision ?? responseRevision ?? undefined;

  const send = (request: RsvpRequest) => {
    if (rsvp.isProcessing) return;
    setLastRequest(request);
    // The same request retried reuses its idempotency key; a different answer is a new intent.
    void rsvp.submit(request).catch(() => undefined);
  };
  const choose = (state: RsvpState) =>
    send({
      path: { id: fixtureId },
      body: expectedRevision === undefined ? { state } : { state, expectedRevision },
    });
  const retry = () => {
    if (lastRequest) send(lastRequest);
  };
  return { rsvp, recorded, askedAgain, open, offline, choose, retry };
}

export function RsvpControl({
  fixtureId,
  fixtureStatus,
  myResponse,
  responseRevision,
  outdated,
  onRoster,
  suspended = false,
  onReload,
}: RsvpControlProps) {
  const styles = useStyles();
  const { rsvp, recorded, askedAgain, open, offline, choose, retry } = useRsvpAnswer({
    fixtureId,
    fixtureStatus,
    myResponse,
    responseRevision,
    outdated,
    onRoster,
  });
  const offered = useOfferedRsvpStates();
  const current = rsvpStatus(recorded);

  return (
    <View style={styles.box} testID="rsvp">
      <Text style={styles.heading} accessibilityRole="header">
        Your availability
      </Text>
      <StatusBadge {...current} testID="rsvp-current" />
      {suspended ? (
        <Text style={styles.caption} testID="rsvp-suspended">
          {suspendedAnswerNote(null)}
        </Text>
      ) : askedAgain && open ? (
        <Text style={styles.caption} testID="rsvp-outdated">
          {answeredBeforeChange(null)}
        </Text>
      ) : null}
      {open ? (
        <View
          accessibilityRole="radiogroup"
          accessibilityLabel="Your availability for this game"
          style={styles.choices}
        >
          {offered.map((state) => {
            const label = rsvpStatus(state).label;
            const selected = recorded === state;
            const disabled = offline || rsvp.isProcessing;
            return (
              <Pressable
                key={state}
                accessibilityRole="radio"
                accessibilityLabel={label}
                accessibilityHint={offline ? 'Needs a connection' : undefined}
                {...a11yState({ checked: selected, disabled, busy: rsvp.isProcessing })}
                disabled={disabled}
                onPress={() => choose(state)}
                style={[styles.choice, selected && styles.selected, disabled && styles.disabled]}
                testID={`rsvp-${state}`}
              >
                <Text style={[styles.choiceText, selected && styles.selectedText]}>
                  {selected ? '✓ ' : ''}
                  {label}
                </Text>
              </Pressable>
            );
          })}
        </View>
      ) : onRoster === false ? (
        <View style={styles.box}>
          <Text style={styles.caption} testID="rsvp-not-on-roster">
            {`You are not on this game's roster, so there is no answer for you to give. ${pendingMessage('DEC-090')}`}
          </Text>
          <SupportDetails decisions={['DEC-090']} />
        </View>
      ) : (
        <Text style={styles.caption}>This game no longer takes availability answers.</Text>
      )}
      {open && !offered.includes('tentative') ? (
        <View style={styles.box}>
          <Text style={styles.caption}>
            {`"Maybe" isn't offered yet. ${pendingMessage('DEC-064')}`}
          </Text>
          <SupportDetails decisions={['DEC-064']} />
        </View>
      ) : null}
      {offline && open ? (
        <LiveText style={styles.caption} announcement={NEEDS_CONNECTION}>
          {NEEDS_CONNECTION}
        </LiveText>
      ) : null}
      {rsvp.isProcessing ? (
        <LiveText style={styles.caption} announcement={SAVING}>
          {SAVING}
        </LiveText>
      ) : null}
      {rsvp.status === 'success' && rsvp.data ? (
        <LiveText
          style={styles.caption}
          announcement={recordedText(rsvp.data.state as RsvpState)}
          testID="rsvp-recorded"
        >
          {recordedText(rsvp.data.state as RsvpState)}
        </LiveText>
      ) : null}
      {rsvp.error
        ? rsvpErrorView(styles, rsvp.error, retry, () => {
            // Clear the stale answer before reloading, so the reloaded state stands alone.
            rsvp.reset();
            onReload?.();
          })
        : null}
      <Text style={styles.caption}>
        Your answer helps the team plan. It is not a check-in and does not affect eligibility.
      </Text>
    </View>
  );
}

const useStyles = makeStyles(({ colors }) => ({
  box: { gap: spacing.sm },
  heading: { ...type.eyebrow, color: colors.textMuted },
  choices: { flexDirection: 'row', flexWrap: 'wrap', gap: spacing.sm },
  choice: {
    minHeight: MIN_TOUCH_SIZE,
    minWidth: MIN_TOUCH_SIZE,
    flexGrow: 1,
    paddingHorizontal: spacing.lg,
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: radius.md,
    borderWidth: 1,
    borderColor: colors.control,
    backgroundColor: colors.background,
  },
  selected: { backgroundColor: colors.primary, borderColor: colors.primary },
  disabled: { opacity: 0.55 },
  choiceText: { ...type.body, ...fonts.extrabold, color: colors.text },
  selectedText: { color: colors.primaryText },
  caption: { ...type.caption, color: colors.textMuted },
}));
