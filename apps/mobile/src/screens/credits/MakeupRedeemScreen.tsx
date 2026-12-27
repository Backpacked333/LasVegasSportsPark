/**
 * SCR-C-35 Credits and makeup entitlements: redeem a makeup against an eligible session
 * (SPK-YOUTH-004, SPK-AT-020, §4.9, SPK-UX-008; POL-010, POL-035 are the API's rules).
 *
 * The eligible replacements come from the entitlement: its eligible offerings
 * (`GET /v1/offerings/{id}`) and the published offerings of its eligible programs
 * (`GET /v1/offerings?programId=`). Choosing one lists its upcoming scheduled sessions
 * (`GET /v1/offerings/{id}/sessions`) without those the participant is already registered for
 * (`GET /v1/enrollments`; the API refuses them too); "Book this session" sends
 * `POST /v1/makeup-entitlements/{id}/redeem` with `expectedRevision` and one idempotency key per
 * intent. The database enforces the redemption limit, so two guardians booking at once can never
 * both use the last makeup: the loser reads "Not available: already redeemed" (SPK-AT-020).
 *
 * States: loading; empty (no eligible session to book); ready; validation failure (the session is
 * not an eligible replacement: the API's reasons); permission restriction (not available);
 * stale version (the makeup changed, for example it was just used: reload); offline (booking
 * disabled); processing (busy); success ("Booked" or "Booking pending" with the session time);
 * partial completion: not permitted; recovery required: not applicable, a failed booking is
 * retried under the same key.
 */
import type { ApiError } from '@sportspark/api-client';
import { Stack, useLocalSearchParams, useRouter } from 'expo-router';
import { useState } from 'react';
import { View } from 'react-native';
import { useApiCommand } from '../../api/useApiCommand';
import { useApiQuery } from '../../api/useApiQuery';
import { CommandError } from '../../ui/CommandError';
import { useEligibleOfferings } from '../../features/money/eligible-offerings';
import { formatDateRange, formatInstant, hasPassed } from '../../features/money/format';
import { useNameOf } from '../../features/money/people';
import { moneyRoutes, param } from '../../features/money/routes';
import {
  bookingStatus,
  makeupRedeemable,
  makeupStatus,
  type MakeupEntitlement,
  type SessionBooking,
} from '../../features/money/status';
import { ChoiceCard } from '../../ui/ChoiceList';
import { useConnectivity, useNow } from '../../providers/AppProviders';
import { RequireSession } from '../../session/RequireSession';
import { Button } from '../../ui/Button';
import { QueryBoundary } from '../../ui/QueryBoundary';
import { Screen } from '../../ui/Screen';
import { NotFoundScreen } from '../not-found/NotFoundScreen';
import { StateView } from '../../ui/StateView';
import { StatusBadge } from '../../ui/StatusBadge';
import { Text } from '../../ui/Text';
import { FieldValue as Field } from '../../ui/Field';
import { Section } from '../../ui/Section';
import { Actions, Choices } from '../../features/money/surfaces';
import { SupportDetails } from '../../ui/SupportDetails';

/** Why the API refused a redemption, in the customer's words (SPK-AT-020). */
export function redemptionRefusal(error: ApiError): string | null {
  const details = (error.details ?? {}) as { code?: unknown; status?: unknown };
  if (error.code === 'CAPACITY_UNAVAILABLE') return 'This session is full: choose another one';
  if (error.code === 'DUPLICATE_ENTITLEMENT') return 'Already booked: choose another session';
  if (error.code !== 'RESOURCE_CONFLICT') return null;
  if (details.code === 'MAKEUP_REDEMPTION_LIMIT') return 'Not available: already redeemed';
  if (details.code === 'MAKEUP_NOT_REDEEMABLE') {
    if (details.status === 'exhausted') return 'Not available: already redeemed';
    if (details.status === 'revoked') return 'Not available: this makeup was revoked';
    return 'Not available: this makeup has expired';
  }
  return null;
}

function Booked({ booking }: { booking: SessionBooking }) {
  const router = useRouter();
  return (
    <Section title="Makeup session booked">
      <StatusBadge {...bookingStatus(booking.status)} testID="redeem-success" />
      <Field
        label="Session"
        value={`${formatInstant(booking.scheduledStart)} to ${formatInstant(booking.scheduledEnd)}`}
      />
      <Actions>
        <Button
          label="Back to credits and makeups"
          onPress={() => router.replace(moneyRoutes.credits())}
        />
      </Actions>
    </Section>
  );
}

function RedeemForm({ makeup, reload }: { makeup: MakeupEntitlement; reload: () => void }) {
  const now = useNow();
  const nameOf = useNameOf();
  const { reachable } = useConnectivity();
  const offline = reachable === false;
  const { offerings, loading: loadingChoices } = useEligibleOfferings(
    makeup.eligibleOfferingIds,
    makeup.eligibleProgramIds,
  );
  const [offeringId, setOfferingId] = useState<string | null>(null);
  const [sessionId, setSessionId] = useState<string | null>(null);
  const [failure, setFailure] = useState<ApiError | null>(null);
  const [booking, setBooking] = useState<SessionBooking | null>(null);
  /** The booking met a newer version of the makeup (another guardian booked at the same time). */
  const [raced, setRaced] = useState(false);
  const redeem = useApiCommand('post', '/makeup-entitlements/{id}/redeem', {
    invalidate: [
      ['api', '/makeup-entitlements'],
      ['api', '/makeup-entitlements/{id}'],
    ],
  });
  const sessions = useApiQuery({
    path: '/offerings/{id}/sessions',
    request: { path: { id: offeringId ?? '' } },
    enabled: offeringId !== null,
  });

  const registrations = useApiQuery({
    path: '/enrollments',
    request: { query: { participantPersonId: makeup.participantPersonId, limit: 50 } },
  });

  if (booking) return <Booked booking={booking} />;

  const scheduled = (sessions.data ?? []).filter(
    (s) => s.status === 'scheduled' && !hasPassed(s.scheduledStart, now),
  );
  // A makeup is for another session, never for one the participant comes to anyway.
  const registered = (registrations.data?.items ?? []).filter(
    (e) => e.offeringId === offeringId && (e.status === 'confirmed' || e.status === 'pending'),
  );
  const upcoming = scheduled.filter(
    (s) => !registered.some((e) => !e.selectedSessionIds || e.selectedSessionIds.includes(s.id)),
  );

  const submit = async (body: {
    offeringId: string;
    sessionId: string;
    expectedRevision: number;
  }) => {
    setFailure(null);
    setRaced(false);
    try {
      setBooking((await redeem.submit({ path: { id: makeup.id }, body })) as SessionBooking);
    } catch (error) {
      const apiError = error as ApiError;
      if (apiError.code === 'STALE_REVISION') {
        // SPK-AT-020: every redemption bumps the makeup's revision, so the loser of a race gets
        // STALE_REVISION. Read it again: exhausted reads "already redeemed"; otherwise the choice
        // is kept and booking again is a new attempt with the fresh revision.
        setRaced(true);
        redeem.reset();
        reload();
        return;
      }
      setFailure(apiError);
    }
  };
  const book = () => {
    if (!offeringId || !sessionId) return;
    void submit({ offeringId, sessionId, expectedRevision: makeup.revision });
  };
  const refusal = failure ? redemptionRefusal(failure) : null;
  const ineligible = failure?.code === 'ELIGIBILITY_FAILED';
  const reasons = ineligible
    ? (((failure?.details ?? {}) as { reasons?: { message?: string }[] }).reasons ?? [])
        .map((r) => r.message)
        .filter((m): m is string => typeof m === 'string')
    : [];

  return (
    <View>
      <Section title="Makeup">
        <Field label="Participant" value={nameOf(makeup.participantPersonId)} />
        <StatusBadge {...makeupStatus(makeup, now)} />
      </Section>
      {!makeupRedeemable(makeup, now) ? (
        raced ? (
          <Section title="Book">
            <StatusBadge
              tone="neutral"
              label="Not available: already redeemed"
              testID="redeem-refused"
            />
            <Text variant="caption" tone="muted">
              Someone else on your account booked with this makeup at the same time.
            </Text>
          </Section>
        ) : (
          <StateView
            variant="unavailable"
            title="Nothing left to book"
            description="This makeup can no longer be booked."
          />
        )
      ) : (
        <>
          <Section title="Choose an activity">
            {loadingChoices && offerings.size === 0 ? (
              <StateView variant="loading" label="eligible activities" />
            ) : offerings.size === 0 ? (
              <StateView
                variant="empty"
                title="No eligible activity is listed"
                description="None of the activities this makeup can replace is published right now. The front desk can help."
              />
            ) : (
              <Choices label="Eligible activity">
                {[...offerings.values()].map((o) => (
                  <ChoiceCard
                    key={o.id}
                    mode="single"
                    option={{
                      value: o.id,
                      label: o.name,
                      description: formatDateRange(o.startsOn, o.endsOn),
                    }}
                    checked={offeringId === o.id}
                    onPress={() => {
                      setOfferingId(o.id);
                      setSessionId(null);
                      setFailure(null);
                    }}
                  />
                ))}
              </Choices>
            )}
          </Section>
          {offeringId ? (
            <Section title="Choose a session">
              <QueryBoundary
                query={sessions}
                label="sessions"
                isEmpty={() => upcoming.length === 0}
                empty={
                  scheduled.length > 0
                    ? {
                        title: 'No other session here',
                        description: `${nameOf(makeup.participantPersonId)} is already registered for every session of this activity. Choose another activity, or ask the front desk where the makeup can be used.`,
                      }
                    : {
                        title: 'No upcoming sessions',
                        description:
                          'This activity has no upcoming session to book. Choose another.',
                      }
                }
                unavailableOffline={['booking a makeup session']}
              >
                {() => (
                  <Choices label="Session">
                    {upcoming.map((s) => (
                      <ChoiceCard
                        key={s.id}
                        mode="single"
                        option={{
                          value: s.id,
                          label: s.title ?? `Session ${s.sequence}`,
                          description: formatInstant(s.scheduledStart),
                        }}
                        checked={sessionId === s.id}
                        onPress={() => {
                          setSessionId(s.id);
                          setFailure(null);
                        }}
                      />
                    ))}
                  </Choices>
                )}
              </QueryBoundary>
            </Section>
          ) : null}
          <Section title="Book">
            <Text variant="caption" tone="muted">
              Session times are shown in this device’s time zone.
            </Text>
            {offline ? (
              <Text variant="caption" tone="muted">
                Needs a connection.
              </Text>
            ) : null}
            <Actions>
              <Button
                label="Book this session"
                onPress={book}
                disabled={!offeringId || !sessionId || offline || refusal !== null}
                busy={redeem.isProcessing}
                accessibilityHint="Uses one makeup to book the chosen session"
              />
            </Actions>
            {raced && !failure ? (
              <Text variant="caption" tone="muted">
                This makeup changed since you opened it. Check your choice and book again.
              </Text>
            ) : null}
            {refusal ? (
              <StatusBadge tone="neutral" label={refusal} testID="redeem-refused" />
            ) : ineligible ? (
              <View testID="redeem-ineligible">
                <StatusBadge tone="warning" label="This session is not an eligible replacement" />
                {reasons.map((m) => (
                  <Text variant="body" key={m}>
                    {m}
                  </Text>
                ))}
                <SupportDetails errorCode={failure?.code} reference={failure?.correlationId} />
              </View>
            ) : failure ? (
              <CommandError
                wording="money"
                error={failure}
                what="the booking"
                onRetry={book}
                onReload={() => {
                  setFailure(null);
                  redeem.reset();
                  reload();
                }}
              />
            ) : null}
          </Section>
        </>
      )}
    </View>
  );
}

export function MakeupRedeemScreen({ makeupId }: { makeupId: string }) {
  const makeup = useApiQuery({
    path: '/makeup-entitlements/{id}',
    request: { path: { id: makeupId } },
  });
  return (
    <Screen>
      <RequireSession what="this makeup">
        <QueryBoundary
          query={makeup}
          label="the makeup"
          empty={{ title: 'Not available', description: '' }}
          unavailableOffline={['booking a makeup session']}
        >
          {(data) => <RedeemForm makeup={data} reload={() => void makeup.refetch()} />}
        </QueryBoundary>
      </RequireSession>
    </Screen>
  );
}

/** Route component for app/credits/makeup/[id].tsx. */
export function MakeupRedeemRoute() {
  const id = param(useLocalSearchParams<{ id: string }>().id);
  return (
    <>
      <Stack.Screen options={{ title: 'Book a makeup session' }} />
      {id ? <MakeupRedeemScreen makeupId={id} /> : <NotFoundScreen />}
    </>
  );
}
