/**
 * SCR-C-09 Registration intent chooser (SPK-REG-001, SPK-REG-002, SPK-IAM-003, SPK-REG-003,
 * SPK-REG-004; journeys A3, C2; SPK-AT-001 a returning parent registers two children).
 *
 * The intents offered are the API's: `GET /v1/offerings/{id}/registration-options`
 * `availableIntents` (ENR-05), never a table kept in the app. The same read names, per person the
 * account may register, the read-only eligibility of each intent; a person the API leaves out
 * (the account may only view them) is listed as not available to register, without a reason.
 *
 * How each intent is carried:
 * - basket intents (individual league entry, youth enrollment, membership, session package): choose the participant(s), then one basket line per participant:
 *   `POST /v1/baskets` when no open basket exists (the newest open one of `GET /v1/me/baskets`
 *   is reused), then `POST /v1/baskets/{id}/lines` with the basket's `expectedRevision`. The
 *   choice of participants belongs to one intent: choosing another intent starts from nobody,
 *   and only participants the API reports eligible for the current intent are ever sent;
 * - trials and pickup sessions: one participant in one session (`SessionBooking.tsx`,
 *   `POST /v1/trial-participations`, `POST /v1/session-bookings`), only when nothing is owed;
 * - rentals and parties exist only with their reservation: "Continue to booking" opens the
 *   Package G booking route (`/bookings/new/{offeringId}`), which this screen does not build;
 * - makeups are booked from the participant's makeup sessions (SCR-C-35); joining a known team
 *   uses the team's invitation; a new team is entered on its own form (SCR-C-27) with this
 *   league's season chosen.
 * A Package G intent whose capability switch is off reads "turned off" (DEC-016, DEC-072,
 * DEC-074, DEC-076, DEC-077, DEC-082), and a command refused with CAPABILITY_DISABLED shows the
 * same state. The registration options list such an intent under `unavailableIntents` with its
 * reason instead of `availableIntents` (CAPABILITIES-07): it is shown turned off whatever the
 * permission view says. Until `GET /v1/me/permissions` answers, a gated intent is not usable
 * (never a guess); a failed read shows its code and "Try again".
 *
 * A camp (park UI "pick weeks, see the price"): with a basket intent, the camp's weeks are listed
 * with places left (features/registration/CampWeeks.tsx); the opened week is chosen first, and
 * each chosen week is added as its own line for each chosen person. A night price bar shows the
 * informational total from `POST /v1/discounts/evaluate`; the binding price stays the quote
 * (SCR-C-12). Nothing else about the flow changes, and an offering of another kind shows no weeks.
 *
 * Tier, days, add-ons and uniform (SPK-PAY-014, SPK-REG-012; proposed amendments PA-03 and PA-07,
 * features/registration/PurchaseChoices.tsx): when the offering's purchase options list any, each
 * chosen person gets their own options (a tier, the days it allows, add-ons, a uniform size) and
 * the line is sent with them. Such an offering is registered on its own: other camp weeks are
 * chosen from their own pages, because each week has its own options. With both capabilities off
 * the options are empty and nothing here changes.
 *
 * The API checks again on every line (PARTICIPANT_AUTHORITY_REQUIRED, eligibility reasons on the
 * line, DUPLICATE_ENTITLEMENT without revealing who else registered, SPK-AT-004).
 *
 * States: loading; empty (no one to register: family setup is in Account); ready; validation
 * failure (intent not available for this offering, a participant not eligible with the API's
 * reasons and alternatives, API errors with field messages); permission restriction; stale
 * (offering no longer open, basket changed: reload); offline (cannot start, the choice is kept);
 * processing (adding); success (the basket, SCR-C-11); turned off.
 */
import {
  type ApiError,
  CAPABILITY_PRESENTATION,
  capabilityCustomerLabel,
  type Schema,
  turnedOffLabel,
} from '@sportspark/api-client';
import { Stack, useLocalSearchParams, useRouter } from 'expo-router';
import { useState } from 'react';
import { View } from 'react-native';
import { usePermissions } from '../../api/permissions';
import { useApiCommand } from '../../api/useApiCommand';
import { useApiQuery } from '../../api/useApiQuery';
import { moneyRoutes } from '../../features/money/routes';
import { packageGRoutes } from '../../features/package-g/routes';
import {
  CampPriceBar,
  CampWeekPicker,
  useCampWeeks,
  weekChoosable,
} from '../../features/registration/CampWeeks';
import { CommandError } from '../../ui/CommandError';
import type { RegistrationIntent } from '../../features/registration/format';
import {
  MY_BASKETS_KEY,
  openBasketOf,
  useMyBaskets,
} from '../../features/registration/in-progress';
import {
  HANDLING_NOTE,
  INTENT_CAPABILITY,
  INTENT_HANDLING,
  INTENT_LABELS,
} from '../../features/registration/intents';
import {
  blockingEligibilityReasons,
  eligibilityMessages,
  eligibilityOf,
  eligibilityStatus,
  mayRegister,
  useRegistrationOptions,
} from '../../features/registration/options';
import { useParticipants } from '../../features/registration/participants';
import {
  EMPTY_SELECTION,
  PurchaseChoices,
  hasPurchaseChoices,
  missingChoices,
  purchaseLineFields,
  usePurchaseOptions,
  type PurchaseSelection,
} from '../../features/registration/PurchaseChoices';
import { SessionBookingFlow } from '../../features/registration/SessionBooking';
import { param, registrationRoutes } from '../../features/registration/routes';
import { registrationWindowStatus } from '../../features/registration/status';
import { teamRoutes } from '../../features/teams/routes';
import { RegistrationSteps } from '../../features/registration/steps';
import { eligibilitySupportLines } from '../../features/registration/eligibility-words';
import { PersonCard, RegistrationTypePicker } from '../../features/registration/WhoCards';
import { pendingMessageFor } from '../../copy/pending';
import { useApp, useConnectivity } from '../../providers/AppProviders';
import { RequireSession } from '../../session/RequireSession';
import { Button } from '../../ui/Button';
import { Hero } from '../../ui/Hero';
import { QueryBoundary, QueryErrorView } from '../../ui/QueryBoundary';
import { Screen } from '../../ui/Screen';
import { StateView } from '../../ui/StateView';
import { Section as UiSection } from '../../ui/Section';
import { StatusBadge } from '../../ui/StatusBadge';
import { SupportDetails } from '../../ui/SupportDetails';
import { Text } from '../../ui/Text';
import { layout, makeStyles, spacing } from '../../ui/theme';

type Offering = Schema<'Offering'>;
type Basket = Schema<'Basket'>;

/** Participants chosen in one intent: a change of intent never carries a choice over. */
interface Selection {
  intent: RegistrationIntent | null;
  ids: readonly string[];
}

function IntentChooser({ offering }: { offering: Offering }) {
  const styles = useStyles();
  const router = useRouter();
  const { reachable } = useConnectivity();
  const offline = reachable === false;
  const { participants, me, namesLoading, namesError, retryNames } = useParticipants();
  const permissions = usePermissions();
  const options = useRegistrationOptions(
    offering.id,
    participants.map((p) => p.personId),
    // Only once everyone's name is known: never ask about a partial household.
    me.data !== undefined && !namesLoading && namesError === null,
  );
  const available = options.data?.availableIntents ?? [];
  /** CAPABILITIES-07: what the offering takes but cannot be used now, as the API reports it. */
  const reportedOff = new Map(
    (options.data?.unavailableIntents ?? []).map((u) => [u.intent, u.capability] as const),
  );
  const intents = [...available, ...[...reportedOff.keys()].filter((i) => !available.includes(i))];
  /**
   * DEC-016: whether an intent's switch is on. `undefined` while `GET /me/permissions` has not
   * answered: such an intent is not usable yet (never a guess either way). An intent the API
   * reports unavailable is off, whatever the permission view says.
   */
  const switchOf = (intent: RegistrationIntent): boolean | undefined => {
    if (reportedOff.has(intent)) return false;
    const capability = INTENT_CAPABILITY[intent];
    return capability ? permissions.isCapabilityEnabled(capability) : true;
  };
  const turnedOff = (intent: RegistrationIntent) => switchOf(intent) === false;
  const switchKnownOn = (intent: RegistrationIntent) => switchOf(intent) === true;
  const carried = (intent: RegistrationIntent) => {
    const handling = INTENT_HANDLING[intent];
    return (
      handling === 'basket' ||
      handling === 'booking' ||
      handling === 'session' ||
      handling === 'team_entry'
    );
  };
  const firstUsable =
    intents.find((i) => INTENT_HANDLING[i] === 'basket' && switchKnownOn(i)) ??
    intents.find((i) => carried(i) && switchKnownOn(i)) ??
    null;
  const [chosen, setChosen] = useState<RegistrationIntent | null>(null);
  const intent = chosen !== null && switchKnownOn(chosen) ? chosen : firstUsable;
  const [selection, setSelection] = useState<Selection>({ intent: null, ids: [] });
  /**
   * Lines already added, per intent, as `<offeringId>:<personId>`, so a retry never adds one twice
   * (a camp adds one line per chosen week and person).
   */
  const [added, setAdded] = useState<Partial<Record<RegistrationIntent, readonly string[]>>>({});
  const isCamp = offering.kind === 'camp';
  /** The camp weeks chosen (the opened week first); for any other kind only this offering. */
  const [chosenWeeks, setChosenWeeks] = useState<readonly string[]>([offering.id]);
  const [failure, setFailure] = useState<ApiError | null>(null);
  const [working, setWorking] = useState(false);
  /** The basket as the API last answered (its revision is the next expected one). */
  const [lastBasket, setLastBasket] = useState<Basket | null>(null);

  const baskets = useMyBaskets();
  const openBasket = openBasketOf(baskets.data);
  const createBasket = useApiCommand('post', '/baskets', { invalidate: [MY_BASKETS_KEY] });
  const addLine = useApiCommand('post', '/baskets/{id}/lines', {
    invalidate: [['api', '/baskets/{id}'], MY_BASKETS_KEY],
  });
  const camp = useCampWeeks(offering, isCamp);
  // SPK-PAY-014, SPK-REG-012: what this offering asks each participant to choose. Read only
  // while one of the two capabilities is on; with both off nothing is asked, as before.
  const purchase = usePurchaseOptions(
    offering.id,
    permissions.isCapabilityEnabled('price_tiers_addons') === true ||
      permissions.isCapabilityEnabled('uniforms') === true,
  );
  const [choices, setChoices] = useState<Readonly<Record<string, PurchaseSelection>>>({});
  const [choicesAsked, setChoicesAsked] = useState(false);

  if (me.isPending || namesLoading) {
    return <StateView variant="loading" label="your family" />;
  }
  if (me.error) {
    return <QueryErrorView error={me.error} onRetry={() => void me.refetch()} />;
  }
  if (namesError) {
    // A family member's name could not be read: never register without knowing who is listed.
    return <QueryErrorView error={namesError} onRetry={() => retryNames?.()} />;
  }
  if (participants.length === 0) {
    return (
      <StateView
        variant="empty"
        title="No one to register yet"
        description="Add yourself or your family members under You, then come back to register."
        actionLabel="Go to You"
        onAction={() => router.push('/account')}
      />
    );
  }
  if (options.data === undefined) {
    if (options.error) {
      return (
        <QueryErrorView
          error={options.error}
          onRetry={() => void options.refetch()}
          unavailable={{
            title: 'Registration not available',
            description: 'This activity cannot be registered for from your account.',
          }}
        />
      );
    }
    return <StateView variant="loading" label="how you can register" />;
  }
  const registrationOptions = options.data;
  // Open baskets are still being read, or could not be read: never start a second basket in the
  // meantime (that would orphan the open one).
  const basketUnknown = openBasket === undefined && lastBasket === null;
  const addedHere = intent ? (added[intent] ?? []) : [];
  const purchaseOptions = purchase.options.data;
  const withChoices = hasPurchaseChoices(purchaseOptions);
  /**
   * The offerings each chosen person gets a line for: the chosen camp weeks, or this one. An
   * offering with its own options is registered alone (each week has its own tiers and add-ons).
   */
  const weekIds =
    isCamp && !withChoices
      ? camp.weeks.filter((w) => chosenWeeks.includes(w.id) && weekChoosable(w)).map((w) => w.id)
      : [offering.id];
  const lineKey = (offeringId: string, personId: string) => `${offeringId}:${personId}`;
  /** Every line of this person under the current intent is in the basket already. */
  const isAdded = (personId: string) =>
    weekIds.length > 0 && weekIds.every((w) => addedHere.includes(lineKey(w, personId)));
  /** Whether this participant can be added under the current intent (SPK-REG-002). */
  const selectable = (personId: string) => {
    if (!intent || !mayRegister(registrationOptions, personId)) return false;
    if (isAdded(personId)) return false;
    const result = eligibilityOf(registrationOptions, personId, intent);
    return result ? blockingEligibilityReasons(result).length === 0 : true;
  };
  const selected = selection.intent === intent ? selection.ids : [];
  const pending = selected.filter(selectable);

  const toggle = (personId: string) =>
    setSelection({
      intent,
      ids: selected.includes(personId)
        ? selected.filter((id) => id !== personId)
        : [...selected, personId],
    });

  const submit = async () => {
    if (!intent) return;
    // Only people who can be added under this intent are ever sent (never a blocked one).
    const toAdd = selected.filter(selectable);
    if (toAdd.length === 0) return;
    // SPK-PAY-014, SPK-REG-012: nothing is sent while a participant's options are incomplete.
    if (
      withChoices &&
      toAdd.some(
        (personId) =>
          missingChoices(choices[personId] ?? EMPTY_SELECTION, purchaseOptions).length > 0,
      )
    ) {
      setChoicesAsked(true);
      return;
    }
    setWorking(true);
    setFailure(null);
    try {
      let basket: Basket | null = lastBasket ?? openBasket ?? null;
      if (!basket && basketUnknown) return;
      if (!basket) {
        // SPK-REG-004 proposed default; partial fulfillment is never offered (DEC-026).
        basket = await createBasket.submit({
          body: { fulfillmentMode: 'all_or_nothing', acceptPartialFulfillment: false },
        });
        setLastBasket(basket);
      }
      const done = new Set(addedHere);
      for (const offeringId of weekIds) {
        for (const personId of toAdd) {
          const key = lineKey(offeringId, personId);
          if (done.has(key)) continue;
          basket = await addLine.submit({
            path: { id: basket.id },
            body: {
              participantPersonId: personId,
              offeringId,
              intent,
              quantity: 1,
              expectedRevision: basket.revision,
              ...(withChoices
                ? purchaseLineFields(choices[personId] ?? EMPTY_SELECTION, purchaseOptions)
                : {}),
            },
          });
          setLastBasket(basket);
          done.add(key);
          setAdded((all) => ({ ...all, [intent]: [...(all[intent] ?? []), key] }));
        }
      }
      router.push(registrationRoutes.basket(basket.id));
    } catch (error) {
      setFailure(error as ApiError);
    } finally {
      setWorking(false);
    }
  };

  const handling = intent !== null ? INTENT_HANDLING[intent] : null;
  const basketIntent = handling === 'basket' && intent !== null && switchKnownOn(intent);
  const sessionIntent =
    handling === 'session' && (intent === 'trial' || intent === 'pickup') && switchKnownOn(intent)
      ? intent
      : null;
  const permissionsUnknown = intents.some((i) => switchOf(i) === undefined);
  /** What a type is and, when it cannot be chosen, why: in words, the decisions in the fold. */
  const typeDetail = (option: RegistrationIntent): string => {
    const optionHandling = INTENT_HANDLING[option];
    const capability = reportedOff.get(option) ?? INTENT_CAPABILITY[option];
    const { description } = INTENT_LABELS[option];
    if (turnedOff(option) && capability) {
      const presentation = CAPABILITY_PRESENTATION[capability];
      return `${description} ${turnedOffLabel(capabilityCustomerLabel(capability))}. ${pendingMessageFor(presentation.decisions)}`;
    }
    if (switchOf(option) === undefined && capability) {
      return `${description} Checking ${capabilityCustomerLabel(capability).toLowerCase()}.`;
    }
    return optionHandling === 'basket' || optionHandling === 'session'
      ? description
      : `${description} ${HANDLING_NOTE[optionHandling]}`;
  };
  /** DEC-016 and each turned-off type's own record, for the support fold only (PA-11). */
  const offDecisions = [
    ...new Set(
      intents.flatMap((option) => {
        const capability = reportedOff.get(option) ?? INTENT_CAPABILITY[option];
        return turnedOff(option) && capability ? CAPABILITY_PRESENTATION[capability].decisions : [];
      }),
    ),
  ];
  /** SPK-PAY-014, SPK-REG-012: the options of the people chosen are being asked for. */
  const askingOptions = basketIntent && withChoices && pending.length > 0;
  return (
    <View>
      <RegistrationSteps step={askingOptions ? 'Options' : 'Who'} />
      <UiSection title="Who's going?" variant="plain">
        {intents.length === 0 ? (
          <Text variant="body">This activity cannot be registered for in the app.</Text>
        ) : (
          <RegistrationTypePicker
            options={intents.map((option) => ({
              value: option,
              label: INTENT_LABELS[option].title,
              detail: typeDetail(option),
              disabled: !(switchKnownOn(option) && carried(option)),
            }))}
            value={intent}
            onChange={(option) => {
              setChosen(option);
              setFailure(null);
            }}
          />
        )}
        {offDecisions.length > 0 ? <SupportDetails decisions={offDecisions} /> : null}
        {permissionsUnknown && permissions.query.data === undefined && permissions.query.error ? (
          // The switches could not be read: the gated intents stay unusable until they are.
          <QueryErrorView
            error={permissions.query.error}
            onRetry={() => void permissions.query.refetch()}
          />
        ) : null}
        {intents.some((i) => INTENT_HANDLING[i] === 'makeup') ? (
          <Button
            label="Open your makeup sessions"
            variant="secondary"
            onPress={() => router.push(moneyRoutes.credits())}
          />
        ) : null}
        {basketIntent ? (
          <View style={styles.people}>
            {participants.map((p) => {
              const allowed = mayRegister(registrationOptions, p.personId);
              const personAdded = isAdded(p.personId);
              const result = intent ? eligibilityOf(registrationOptions, p.personId, intent) : null;
              const messages = result ? eligibilityMessages(result, p.displayName) : null;
              const summary = personAdded
                ? 'Added to your cart'
                : !allowed
                  ? 'Not available: your account can view this person but not register them.'
                  : result
                    ? eligibilityStatus(result).label
                    : undefined;
              const lines =
                personAdded || !allowed
                  ? []
                  : [...(messages?.reasons ?? []), ...(messages?.alternatives ?? [])];
              return (
                <PersonCard
                  key={p.personId}
                  personId={p.personId}
                  name={p.displayName}
                  summary={summary}
                  lines={lines}
                  checked={selected.includes(p.personId) && selectable(p.personId)}
                  disabled={!selectable(p.personId)}
                  onToggle={() => toggle(p.personId)}
                  testID={`participant-${p.self ? 'self' : p.personId}`}
                />
              );
            })}
            <SupportDetails
              lines={participants.flatMap((p) => {
                if (!intent || isAdded(p.personId)) return [];
                const result = eligibilityOf(registrationOptions, p.personId, intent);
                return result ? eligibilitySupportLines(result, p.displayName) : [];
              })}
              testID="eligibility-support"
            />
          </View>
        ) : null}
      </UiSection>

      {handling === 'booking' && intent !== null && switchKnownOn(intent) ? (
        <View style={styles.actions}>
          <Button
            label="Continue to booking"
            onPress={() => router.push(packageGRoutes.newBooking(offering.id))}
            disabled={offline}
            accessibilityHint="Opens the booking for this activity: times, space and what you need"
          />
          {offline ? (
            <Text variant="caption" tone="muted">
              Booking needs a connection.
            </Text>
          ) : null}
        </View>
      ) : null}

      {handling === 'team_entry' ? (
        <View style={styles.actions}>
          <Button
            label="Continue with a new team"
            onPress={() => router.push(teamRoutes.newEntry(registrationOptions.seasonId))}
            accessibilityHint="Opens the form for a whole team, with you as its captain"
          />
        </View>
      ) : null}

      {sessionIntent ? (
        <SessionBookingFlow
          key={sessionIntent}
          offering={offering}
          intent={sessionIntent}
          participants={participants}
          options={registrationOptions}
          permissions={permissions}
        />
      ) : null}

      {basketIntent && isCamp && !withChoices ? (
        <CampWeekPicker
          camp={camp}
          chosen={chosenWeeks}
          onToggle={(weekId) =>
            setChosenWeeks((weeks) =>
              weeks.includes(weekId) ? weeks.filter((w) => w !== weekId) : [...weeks, weekId],
            )
          }
        />
      ) : null}
      {askingOptions
        ? participants
            .filter((p) => pending.includes(p.personId))
            .map((p) => (
              <PurchaseChoices
                key={p.personId}
                personId={p.personId}
                personName={p.self ? 'you' : p.displayName}
                options={purchaseOptions}
                sessions={purchase.sessions.data ?? []}
                timeZone={offering.facility.timezone}
                value={choices[p.personId] ?? EMPTY_SELECTION}
                onChange={(value) => setChoices((all) => ({ ...all, [p.personId]: value }))}
                showMissing={choicesAsked}
              />
            ))
        : null}
      {basketIntent && purchase.options.error && purchaseOptions === undefined ? (
        // The options could not be read: the API still refuses a line that needs one.
        <QueryErrorView
          error={purchase.options.error}
          onRetry={() => void purchase.options.refetch()}
        />
      ) : null}
      {basketIntent && purchase.perDay && purchase.sessions.error ? (
        <QueryErrorView
          error={purchase.sessions.error}
          onRetry={() => void purchase.sessions.refetch()}
        />
      ) : null}
      {basketIntent && openBasket === undefined && baskets.error ? (
        <QueryErrorView error={baskets.error} onRetry={() => void baskets.refetch()} />
      ) : null}
      {basketIntent ? (
        <CommandError
          wording="registration"
          error={failure}
          onRetry={() => void submit()}
          onReload={() => {
            // STALE_REVISION: the basket changed elsewhere. Drop the basket this screen last saw
            // and take the reloaded one, so the next attempt carries its revision (a new intent).
            setLastBasket(null);
            setFailure(null);
            addLine.reset();
            void baskets.refetch();
            void options.refetch();
          }}
        />
      ) : null}
      {basketIntent && isCamp && !withChoices ? (
        <CampPriceBar
          weeks={camp.weeks}
          chosenWeekIds={weekIds}
          personIds={pending}
          personNames={participants
            .filter((p) => pending.includes(p.personId))
            .map((p) => (p.self ? 'You' : p.displayName))}
        />
      ) : null}
      {basketIntent ? (
        <View style={styles.actions}>
          <Button
            label={pending.length > 1 ? `Add ${pending.length} people to cart` : 'Add to cart'}
            onPress={() => void submit()}
            disabled={
              pending.length === 0 ||
              weekIds.length === 0 ||
              offline ||
              (basketUnknown && !baskets.error)
            }
            busy={working || (basketUnknown && baskets.fetchStatus === 'fetching')}
            size="lg"
            block
          />
          {offline ? (
            <Text variant="caption" tone="muted">
              Adding to your cart needs a connection. Your choices are kept.
            </Text>
          ) : null}
        </View>
      ) : null}
    </View>
  );
}

export function RegistrationIntentScreen({ offeringId }: { offeringId: string }) {
  const { session } = useApp();
  const offering = useApiQuery({
    path: '/offerings/{id}',
    request: { path: { id: offeringId } },
    enabled: session.status === 'signed_in',
  });
  return (
    <Screen>
      <RequireSession what="registration">
        <QueryBoundary
          query={offering}
          label="activity"
          empty={{ title: 'Not available', description: '' }}
          unavailableOffline={['Registration']}
        >
          {(o) => (
            <View>
              <Hero eyebrow="Register for" title={o.name}>
                <StatusBadge {...registrationWindowStatus(o)} />
              </Hero>
              {o.publicationState === 'registration_open' ? (
                <IntentChooser offering={o} />
              ) : (
                <StateView
                  variant="unavailable"
                  title="Registration is not open"
                  description="Registration for this activity is not open now. Existing registrations are kept."
                />
              )}
            </View>
          )}
        </QueryBoundary>
      </RequireSession>
    </Screen>
  );
}

/** Route component for app/registration/start/[offeringId].tsx. */
export function RegistrationIntentRoute() {
  const offeringId = param(useLocalSearchParams<{ offeringId: string }>().offeringId) ?? '';
  return (
    <>
      <Stack.Screen options={{ title: 'Register' }} />
      <RegistrationIntentScreen offeringId={offeringId} />
    </>
  );
}

const useStyles = makeStyles(() => ({
  people: { gap: spacing.sm },
  actions: { gap: spacing.sm, paddingHorizontal: layout.gutter, paddingVertical: spacing.lg },
}));
