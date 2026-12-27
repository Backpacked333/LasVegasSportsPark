/**
 * SCR-C-08 Offering detail, shown as the activity page (SPK-CAT-001, SPK-REG-002, §4.5 date-based
 * eligibility, POL-001, POL-007; journey A1; ADR-008 visual system v2, PA-11 **Proposed**
 * customer words). Reads `GET /v1/offerings/{id}` (public, child-safe view) and its sessions:
 * name, description, activity type, format, location, dates, registration window, age band,
 * capacity units, price basis with approved taxes and fees, required forms and the cancellation
 * policy, then the entry point to registration (SCR-C-09). A price for each class is shown with
 * the classes still to come and their product, and a member price with the membership it is for
 * (SPK-PAY-013, SPK-PAY-015; proposed amendments PA-02 and PA-04), all as the API states them.
 *
 * Layout: the activity's picture (`artworkFor`, decorative), its name and registration window,
 * the key facts as tags (ages, dates, days and times, place, places, price), the description
 * clamped with "Read more", then folds: Schedule, Options and add-ons, What you'll need,
 * Cancellation and eligibility, Location. A bar at the bottom shows the price and the one action
 * that fits (`detailActionFor`): Register; Book for a trial, pickup, rental or party; Join
 * waitlist when the API offers only the waitlist to everyone the account may register; "In your
 * cart" with Check out when an open cart already holds this activity; "Opens <date>" (disabled)
 * before registration opens; "Sign in to register" signed out. Register, Book and Join waitlist
 * open the registration chooser (SCR-C-09), Check out the cart. When nothing can be done online
 * (paused, closed, or a price no quote would give) there is no bar and a notice says why.
 *
 * Times are shown in the facility's time zone (`facility.timezone`, SPK-SCHED-008), with the
 * zone named. Signed in, "Who can take part" shows the read-only eligibility of each person the
 * account may register, for each intent the activity accepts
 * (`GET /v1/offerings/{id}/registration-options`, ENR-05, SPK-REG-002): reasons and permitted
 * alternatives as the API words them, unknown evidence as "not known yet", never a pass. A person
 * the account may only view is "not available to register", with no further detail (SPK-IAM-003).
 * Signed in, the customer's carts (`GET /v1/me/baskets`, the same read as Home and the header's
 * cart button) say whether this activity is already in one.
 *
 * States: loading; withdrawn or never published reads "not available" (NOT_FOUND, no hint it
 * exists); ready; stale (re-read on return to the app: a paused or closed window shows as such);
 * offline (cached detail with its age, registration disabled); registration unavailable unless the
 * API reports `registration_open`; the eligibility section has its own loading, error and
 * not-available states.
 *
 * Not shown: the responsible manager, which the API gives to staff only (`staff` is null for
 * customers; reported). Places left: the public view gives each capacity's size, not what is
 * left, so the page shows the size.
 */
import { packageGRoutes } from '../../features/package-g/routes';
import { presentationForError, type Schema } from '@sportspark/api-client';
import { Stack, useLocalSearchParams, useRouter } from 'expo-router';
import { useState, type ReactNode } from 'react';
import { Pressable, View } from 'react-native';
import { useInsets } from '../../ui/insets';
import { usePermissions } from '../../api/permissions';
import { useApiQuery } from '../../api/useApiQuery';
import { artworkFor } from '../../artwork/artworkFor';
import { ageBandLabel, formatInstant, formatMoney } from '../../features/registration/format';
import { waitingReservation } from '../../features/registration/desk-words';
import { basketInProgress, useMyBaskets } from '../../features/registration/in-progress';
import { INTENT_LABELS } from '../../features/registration/intents';
import {
  eligibilityMessages,
  eligibilityOf,
  eligibilityStatus,
  mayRegister,
  useRegistrationOptions,
  type RegistrationOptionsState,
} from '../../features/registration/options';
import { eligibilitySupportLines } from '../../features/registration/eligibility-words';
import { useParticipants } from '../../features/registration/participants';
import { listedPerSessionLine } from '../../features/registration/price-basis';
import { useApiRecords } from '../../features/registration/queries';
import { param, registrationRoutes } from '../../features/registration/routes';
import { offeringDates, registrationWindowStatus } from '../../features/registration/status';
import { useApp, useConnectivity, useNow } from '../../providers/AppProviders';
import { Artwork } from '../../ui/Artwork';
import { Avatar } from '../../ui/Avatar';
import { Card } from '../../ui/Card';
import { Disclosure } from '../../ui/Disclosure';
import { FieldValue } from '../../ui/Field';
import { InfoCard } from '../../ui/InfoCard';
import { QueryBoundary, QueryErrorView, type UnavailableCopy } from '../../ui/QueryBoundary';
import { Screen } from '../../ui/Screen';
import { StateView } from '../../ui/StateView';
import { StatusBadge, type StatusBadgeProps } from '../../ui/StatusBadge';
import { StickyActionBar, type StickyAction } from '../../ui/StickyActionBar';
import { SupportDetails } from '../../ui/SupportDetails';
import { Text } from '../../ui/Text';
import {
  fonts,
  layout,
  makeStyles,
  MIN_TOUCH_SIZE,
  radius,
  spacing,
  useTheme,
} from '../../ui/theme';
import { Icon } from '../../ui/Icon';
import { IconButton } from '../../ui/IconButton';
import { isUuid } from '../../links/link-targets';
import { linkAddress } from '../../links/share-sheet';
import { useShare } from '../../links/useShare';
import { useBusyTimes } from '../../features/register/family-busy';
import { useExploreFacts } from '../../features/register/explore-facts';
import {
  agesShort,
  fitAnswer,
  lengthWords,
  liveSessions,
  meetingPattern,
  placesBadge,
  shortRange,
  wholeMoney,
} from '../../features/register/fit';
import { adultsOnly, useWho } from '../../features/register/useWho';
import { qualifiesLine } from '../../features/register/who';
import { useKnownFacilityZone } from '../../features/today/known-zone';
import { useGate } from '../../features/today/wayfinding';
import { usePersonFilter } from '../../ui/PersonFilter';
import { shortDates } from '../discover/offering-look';

type Offering = Schema<'Offering'>;
type OfferingSession = Schema<'OfferingSession'>;
type OfferingCoach = Schema<'OfferingCoach'>;
type ChargeLine = Schema<'ChargeLine'>;
type Basket = Schema<'Basket'>;

export const SESSIONS_SHOWN = 8;

/** The description is clamped to this many lines until "Read more". */
export const DESCRIPTION_LINES = 4;
/** A description longer than this many characters is clamped (text cannot be measured in tests). */
export const DESCRIPTION_CLAMP_CHARS = 180;

/** Kinds that are booked (a trial, a pickup game, a rental, a party) rather than registered for. */
export const BOOKED_KINDS: ReadonlySet<Offering['kind']> = new Set([
  'trial',
  'pickup',
  'rental',
  'party',
]);
/** Booked on their own booking screen (Package G), never through the who-and-intent step. */
const DIRECT_BOOKING_KINDS: ReadonlySet<Offering['kind']> = new Set(['rental', 'party']);

const WEEKDAY_ORDER = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];

/** "Mon & Thu · 3:00 PM": the weekdays of the sessions still on, in the facility's zone. */
export function sessionPattern(
  sessions: readonly Pick<OfferingSession, 'scheduledStart' | 'status'>[] | undefined,
  timeZone: string,
): string | null {
  const live = (sessions ?? []).filter((s) => s.status !== 'canceled');
  if (live.length === 0) return null;
  const weekday = new Intl.DateTimeFormat('en-US', { weekday: 'short', timeZone });
  const clock = new Intl.DateTimeFormat('en-US', { hour: 'numeric', minute: '2-digit', timeZone });
  const days = new Set(live.map((s) => weekday.format(new Date(s.scheduledStart))));
  const times = new Set(live.map((s) => clock.format(new Date(s.scheduledStart))));
  const ordered = WEEKDAY_ORDER.filter((d) => days.has(d));
  const dayText =
    ordered.length <= 1
      ? (ordered[0] ?? '')
      : `${ordered.slice(0, -1).join(', ')} & ${ordered[ordered.length - 1]}`;
  const [time] = [...times];
  return times.size === 1 && time ? `${dayText} · ${time}` : dayText;
}

/** "Opens Nov 3": the day registration opens, in the facility's zone. */
export function opensLabel(opensAt: string, timeZone: string): string {
  const day = new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric', timeZone });
  return `Opens ${day.format(new Date(opensAt))}`;
}

/** The one action of the bar, or null when nothing can be done online (a notice says why). */
export type DetailAction =
  | { kind: 'sign_in' }
  | { kind: 'register' }
  | { kind: 'book' }
  | { kind: 'waitlist' }
  | { kind: 'checkout'; basketId: string; reserved?: true }
  | { kind: 'opens'; label: string };

/**
 * Which action the bar offers, from what the screen has read: the activity's registration window
 * and price, the session, an open cart that holds it, and whether the API offers only the waitlist
 * to everyone the account may register.
 */
export function detailActionFor({
  offering,
  signedIn,
  now,
  cartBasketId,
  cartReserved = false,
  waitlistOnly,
  full = false,
}: {
  offering: Pick<Offering, 'kind' | 'publicationState' | 'registrationOpensAt' | 'price'> & {
    facility: { timezone: string };
  };
  signedIn: boolean;
  now: Date;
  cartBasketId: string | null;
  /** That cart is reserved for paying at the front desk. */
  cartReserved?: boolean;
  waitlistOnly: boolean;
  /**
   * The API's availability says no place is left (tour issue 3): the bar offers the waitlist,
   * never "Register" into a hold that cannot succeed.
   */
  full?: boolean;
}): DetailAction | null {
  if (offering.publicationState === 'published') {
    const opensAt = offering.registrationOpensAt;
    return opensAt && new Date(opensAt).getTime() > now.getTime()
      ? { kind: 'opens', label: opensLabel(opensAt, offering.facility.timezone) }
      : null;
  }
  if (offering.publicationState !== 'registration_open') return null;
  // Quality review M-6: a price no quote would give is not registered for online.
  if (offering.price?.notQuotable) return null;
  if (!signedIn) return { kind: 'sign_in' };
  if (cartBasketId) {
    return {
      kind: 'checkout',
      basketId: cartBasketId,
      ...(cartReserved ? { reserved: true as const } : {}),
    };
  }
  if (waitlistOnly || full) return { kind: 'waitlist' };
  return BOOKED_KINDS.has(offering.kind) ? { kind: 'book' } : { kind: 'register' };
}

/** The newest open or held cart of the caller that has a line for this activity. */
export function cartHolding(
  baskets: readonly Basket[] | undefined,
  offeringId: string,
): Basket | null {
  return (
    baskets?.find(
      (b) =>
        (b.status === 'open' || b.status === 'held') &&
        basketInProgress(b) &&
        b.lines.some((line) => line.offeringId === offeringId),
    ) ?? null
  );
}

/**
 * True when the API answered for everyone the account may register, nobody is eligible for any
 * intent, and each of them is offered the waitlist (SPK-REG-008).
 */
export function waitlistOnlyFor(
  options: RegistrationOptionsState['data'],
  personIds: readonly string[],
): boolean {
  if (!options) return false;
  const people = personIds.filter((id) => mayRegister(options, id));
  if (people.length === 0) return false;
  return people.every((id) => {
    const results = options.availableIntents
      .map((intent) => eligibilityOf(options, id, intent))
      .filter((r): r is NonNullable<typeof r> => r !== null && r !== undefined);
    return (
      results.length > 0 &&
      results.every((r) => !r.eligible) &&
      results.some((r) => r.alternatives.some((a) => a.kind === 'join_waitlist'))
    );
  });
}

function Body({ children, muted = false }: { children: ReactNode; muted?: boolean }) {
  return (
    <Text variant={muted ? 'footnote' : 'body'} tone={muted ? 'muted' : 'default'}>
      {children}
    </Text>
  );
}

function Detail(props: { label: string; value: string; emphasis?: boolean; testID?: string }) {
  return <FieldValue {...props} layout="inline" />;
}

function chargeText(charge: ChargeLine, currency: string): string {
  const amount =
    charge.amountMinor !== undefined
      ? formatMoney(charge.amountMinor, currency)
      : `${(charge.basisPoints ?? 0) / 100}%`;
  return `${amount}${charge.inclusive ? ', included in the price' : ', added to the price'}`;
}

function PriceDetails({ offering }: { offering: Offering }) {
  const price = offering.price;
  const perSession = price?.pricingBasis === 'per_session';
  const perSessionLine = price ? listedPerSessionLine(price) : null;
  // SPK-PAY-013 (quality review M-6): the reason is the notice at the top of the page.
  if (price?.notQuotable) return <Body>The front desk can tell you the price.</Body>;
  if (!price) return <Body>No price is published for this activity yet.</Body>;
  return (
    <>
      <Detail
        label={perSession ? 'Price per class' : 'Base price'}
        value={formatMoney(price.basePriceMinor, price.currency)}
        emphasis
      />
      {/* SPK-PAY-013: the classes still to come at the per-class price, as the API counts. */}
      {perSessionLine ? <Body>{perSessionLine}</Body> : null}
      {perSession ? (
        <Body muted>
          You pay for the classes still to come. They are counted again when you ask for a price.
        </Body>
      ) : null}
      {/* SPK-PAY-015: the member price and the membership it is for. */}
      {price.memberPrice ? (
        <>
          <Detail
            label={`Member price (${price.memberPrice.entitlementName})`}
            value={`${formatMoney(price.memberPrice.priceMinor, price.currency)}${
              perSession ? ' per class' : ''
            }`}
            testID="offering-member-price"
          />
          <Body muted>
            The member price applies to a participant who holds this membership when the price is
            made.
          </Body>
        </>
      ) : null}
      {price.chargeLines.map((charge) => (
        <Detail key={charge.code} label={charge.label} value={chargeText(charge, price.currency)} />
      ))}
      <Body muted>
        Days, extras and sizes are chosen when you register. Your price summary shows the final
        price for each participant, with discounts and credits.
      </Body>
    </>
  );
}

function ScheduleDetails({
  offering,
  sessions,
}: {
  offering: Offering;
  sessions: OfferingSession[] | undefined;
}) {
  const timeZone = offering.facility.timezone;
  const pattern = sessionPattern(sessions, timeZone);
  const shown = (sessions ?? []).slice(0, SESSIONS_SHOWN);
  return (
    <>
      <Detail label="Dates" value={offeringDates(offering)} />
      {pattern ? <Detail label="Days and times" value={pattern} /> : null}
      {offering.registrationOpensAt ? (
        <Detail
          label="Registration opens"
          value={formatInstant(offering.registrationOpensAt, timeZone)}
        />
      ) : null}
      {offering.registrationClosesAt ? (
        <Detail
          label="Registration closes"
          value={formatInstant(offering.registrationClosesAt, timeZone)}
        />
      ) : null}
      {shown.length > 0 ? (
        <View accessibilityRole="list">
          {shown.map((s) => (
            <Detail
              key={s.id}
              label={s.title ?? `Session ${s.sequence}`}
              value={
                s.status === 'canceled'
                  ? `Canceled (was ${formatInstant(s.scheduledStart, timeZone)})`
                  : formatInstant(s.scheduledStart, timeZone)
              }
            />
          ))}
        </View>
      ) : null}
      {sessions && sessions.length > shown.length ? (
        <Body muted>{`And ${sessions.length - shown.length} more sessions.`}</Body>
      ) : null}
    </>
  );
}

type PolicyTitles = (id: string) => string | null;

function FormsDetails({
  offering,
  signedIn,
  titleOf,
}: {
  offering: Offering;
  signedIn: boolean;
  titleOf: PolicyTitles;
}) {
  const forms = offering.requiredFormPolicyVersionIds;
  // The waivers it asks for are needed too (SPK-REG-011): never "No forms are required" above an
  // eligibility line asking for a waiver (family walkthrough issue 24). Only a signed-in person's
  // read answers it, so until it has the page never says that nothing is needed.
  const waiverSwitch = usePermissions({ enabled: signedIn }).isCapabilityEnabled(
    'liability_waivers',
  );
  const waiversOn = waiverSwitch === true;
  const required = useApiQuery({
    path: '/offerings/{id}/required-waivers',
    request: { path: { id: offering.id } },
    enabled: signedIn && waiversOn,
  });
  const waivers = waiversOn ? (required.data?.waivers ?? []) : [];
  const nothingNeeded =
    signedIn && (waiverSwitch === false || (waiversOn && required.data !== undefined));
  return (
    <>
      {waivers.length > 0 ? (
        <>
          <Body>
            {`${waivers.length === 1 ? 'A waiver' : `${waivers.length} waivers`} accepted once for each participant, counting for every activity that asks for ${waivers.length === 1 ? 'it' : 'them'}:`}
          </Body>
          {waivers.map((w) => (
            <Body key={w.policyKey}>{`• ${w.currentVersion?.title ?? 'Waiver'}`}</Body>
          ))}
        </>
      ) : null}
      {forms.length === 0 ? (
        waivers.length > 0 ? null : nothingNeeded ? (
          <Body>No forms are required.</Body>
        ) : signedIn ? null : (
          // Waivers are read after sign-in only: signed out, "none" would be a guess.
          <Body>If there is a form or waiver to sign, you see it here once you sign in.</Body>
        )
      ) : (
        <>
          <Body>
            {`${forms.length} form${forms.length === 1 ? '' : 's'} must be signed for each participant before a place is saved. A guardian signs for a child.`}
          </Body>
          {signedIn
            ? forms.map((id) => (titleOf(id) ? <Body key={id}>{`• ${titleOf(id)}`}</Body> : null))
            : null}
        </>
      )}
      {offering.capacity.length > 0 ? (
        <Body muted>Places are saved for you only when you check out.</Body>
      ) : null}
    </>
  );
}

function CancellationDetails({
  offering,
  signedIn,
  titleOf,
}: {
  offering: Offering;
  signedIn: boolean;
  titleOf: PolicyTitles;
}) {
  const cancellation = offering.cancellationPolicyVersionId;
  return (
    <>
      <Text variant="headline" heading>
        Cancellation
      </Text>
      {cancellation ? (
        <Body>
          {titleOf(cancellation) ??
            (signedIn
              ? 'This activity has a cancellation policy. Its wording is shown on your price summary.'
              : 'This activity has a cancellation policy. Sign in to read it.')}
        </Body>
      ) : (
        <Body>No cancellation policy is attached to this activity.</Body>
      )}
    </>
  );
}

/**
 * SPK-REG-002: read-only eligibility per participant the account may register. Nothing is saved;
 * the API evaluates again when someone is added.
 */
function EligibilityDetails({
  offering,
  people,
  options,
}: {
  offering: Offering;
  people: ReturnType<typeof useParticipants>;
  options: RegistrationOptionsState;
}) {
  const styles = useStyles();
  const { participants, me, namesLoading, namesError, retryNames } = people;
  return (
    <>
      <Text variant="headline" heading>
        Who can take part
      </Text>
      <Detail label="Age" value={ageBandLabel(offering.ageBand) ?? 'No age limits'} />
      {me.isPending ||
      namesLoading ||
      (options.data === undefined && options.isPending && options.fetchStatus === 'fetching') ? (
        <StateView variant="loading" label="eligibility for your family" />
      ) : me.error ? (
        <QueryErrorView error={me.error} onRetry={() => void me.refetch()} />
      ) : namesError ? (
        <QueryErrorView error={namesError} onRetry={() => retryNames?.()} />
      ) : options.data === undefined && options.error ? (
        <QueryErrorView
          error={options.error}
          onRetry={() => void options.refetch()}
          unavailable={{
            title: 'Eligibility not available',
            description: 'Eligibility is checked for each participant when you register.',
          }}
        />
      ) : participants.length === 0 ? (
        <Body muted>Add yourself or your family members in You to see who can take part.</Body>
      ) : (
        <View accessibilityRole="list" testID="eligibility-preview">
          {participants.map((p) => {
            if (!mayRegister(options.data, p.personId)) {
              return (
                <Detail
                  key={p.personId}
                  label={p.displayName}
                  value="Not available to register from your account"
                  testID={`eligibility-${p.self ? 'self' : p.personId}`}
                />
              );
            }
            return (
              <View key={p.personId} testID={`eligibility-${p.self ? 'self' : p.personId}`}>
                {(options.data?.availableIntents ?? []).map((intent) => {
                  const result = eligibilityOf(options.data, p.personId, intent);
                  if (!result) return null;
                  const status = eligibilityStatus(result);
                  const { reasons, alternatives } = eligibilityMessages(result, p.displayName);
                  return (
                    <View
                      key={intent}
                      style={styles.eligibility}
                      accessible
                      accessibilityLabel={[
                        `${p.displayName}, ${INTENT_LABELS[intent].title}: ${status.label}`,
                        ...reasons,
                        ...alternatives,
                      ].join('. ')}
                    >
                      <Body>{`${p.displayName}: ${INTENT_LABELS[intent].title}`}</Body>
                      <StatusBadge {...status} />
                      {reasons.map((reason) => (
                        <Body key={reason} muted>{`• ${reason}`}</Body>
                      ))}
                      {alternatives.map((alternative) => (
                        <Body key={alternative} muted>{`→ ${alternative}`}</Body>
                      ))}
                    </View>
                  );
                })}
              </View>
            );
          })}
          <SupportDetails
            lines={participants.flatMap((p) =>
              (options.data?.availableIntents ?? []).flatMap((intent) => {
                const result = eligibilityOf(options.data, p.personId, intent);
                return result
                  ? eligibilitySupportLines(
                      result,
                      `${p.displayName}, ${INTENT_LABELS[intent].title}`,
                    )
                  : [];
              }),
            )}
            testID="eligibility-preview-support"
          />
        </View>
      )}
      <Body muted>
        Eligibility is checked again when you add someone, against the activity&apos;s rules and
        dates of birth. Nothing is saved until you check out.
      </Body>
    </>
  );
}

/** The description, clamped to a few lines until the person asks for the rest. */
function Description({ text }: { text: string }) {
  const styles = useStyles();
  const [open, setOpen] = useState(false);
  const long = text.length > DESCRIPTION_CLAMP_CHARS;
  return (
    <View style={styles.description}>
      <Text
        variant="body"
        numberOfLines={long && !open ? DESCRIPTION_LINES : undefined}
        testID="offering-description"
      >
        {text}
      </Text>
      {long ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={open ? 'Show less' : 'Read more'}
          accessibilityState={{ expanded: open }}
          onPress={() => setOpen((o) => !o)}
          style={({ pressed }) => [styles.more, pressed && styles.pressed]}
        >
          <Text variant="callout" tone="accent" style={styles.moreLabel}>
            {open ? 'Show less' : 'Read more'}
          </Text>
        </Pressable>
      ) : null}
    </View>
  );
}

/** Why nothing can be done online, when the bar has no action. */
function RegistrationNotice({ offering }: { offering: Offering }) {
  const styles = useStyles();
  if (offering.publicationState === 'registration_paused') {
    return (
      <InfoCard
        tone="warning"
        message="Registration is paused. Existing registrations are kept."
        style={styles.notice}
      />
    );
  }
  if (offering.publicationState === 'published') return null;
  if (offering.publicationState !== 'registration_open') {
    return (
      <InfoCard
        message="Registration is not open for this activity right now."
        style={styles.notice}
      />
    );
  }
  // SPK-PAY-013 (quality review M-6): the reason a quote of this price would be refused.
  if (offering.price?.notQuotable) {
    return (
      <InfoCard
        title="Not open for online registration"
        message={offering.price.notQuotable.message}
        style={styles.notice}
      />
    );
  }
  return null;
}

/**
 * "$95 · for 8 weeks · ~$12 a session" and the one action (handoff 3d): "Register Maya" opens Who
 * (1e) with Maya ticked; the name is the child chosen in Explore, or the first one who qualifies.
 */
function ActionBar({
  offering,
  action,
  registerFor,
  lengthNote,
}: {
  offering: Offering;
  action: DetailAction;
  registerFor: { personId: string; name: string } | null;
  lengthNote: string | null;
}) {
  const router = useRouter();
  const { reachable } = useConnectivity();
  const offline = reachable === false;
  const price = offering.price;
  const perSession = price?.pricingBasis === 'per_session';
  const amount = price ? wholeMoney(price.basePriceMinor, price.currency) : undefined;
  const start = () =>
    router.push(
      registerFor
        ? registrationRoutes.startFor(offering.id, registerFor.personId)
        : registrationRoutes.start(offering.id),
    );
  const needsConnection = action.kind !== 'sign_in' && action.kind !== 'opens';
  const button: StickyAction = (() => {
    switch (action.kind) {
      case 'sign_in':
        return { label: 'Sign in to register', onPress: () => router.push('/sign-in') };
      case 'opens':
        return { label: action.label, onPress: () => undefined, disabled: true };
      case 'checkout':
        return {
          label: action.reserved ? 'See your reservation' : 'Check out',
          onPress: () => router.push(registrationRoutes.basket(action.basketId)),
          accessibilityHint: action.reserved
            ? 'Shows your code for the front desk'
            : 'Opens your cart',
        };
      case 'waitlist':
        return {
          label: 'Join waitlist',
          onPress: start,
          accessibilityHint: 'Choose who to add to the waitlist',
        };
      case 'book':
        // A rental or a party is chosen on its booking screen (times, space, who comes): straight
        // there, without a "Who's going?" step that asks nothing (family walkthrough issue 16).
        return DIRECT_BOOKING_KINDS.has(offering.kind)
          ? {
              label: 'Book',
              onPress: () => router.push(packageGRoutes.newBooking(offering.id)),
              accessibilityHint: 'Opens the booking: times, space and what you need',
            }
          : { label: 'Book', onPress: start, accessibilityHint: 'Choose who to book for' };
      case 'register':
        return {
          label: registerFor ? `Register ${registerFor.name}` : 'Register',
          onPress: start,
          accessibilityHint: registerFor
            ? `Opens who's playing with ${registerFor.name} ticked`
            : 'Choose who to register and how',
        };
    }
  })();
  return (
    <StickyActionBar
      summaryLabel={
        action.kind === 'checkout' ? 'In your cart' : perSession ? 'Per class' : undefined
      }
      summaryValue={amount}
      summaryNote={
        offline && needsConnection ? 'Registration needs a connection.' : (lengthNote ?? undefined)
      }
      action={{ ...button, disabled: button.disabled || (offline && needsConnection) }}
      testID="offering-action"
    />
  );
}

function Fold({ title, children }: { title: string; children: ReactNode }) {
  const styles = useStyles();
  return (
    <Disclosure title={title} style={styles.fold}>
      {children}
    </Disclosure>
  );
}

/** A row of the facts card: an icon, a bold line and a quiet one. */
function FactRow({
  icon,
  title,
  detail,
  first = false,
  testID,
}: {
  icon: string;
  title: string;
  detail: string | null;
  first?: boolean;
  testID?: string;
}) {
  const styles = useStyles();
  const { colors } = useTheme();
  return (
    <View
      style={[styles.factRow, first ? null : styles.factDivider]}
      accessible
      accessibilityLabel={[title, detail].filter(Boolean).join('. ')}
      testID={testID}
    >
      <Icon name={icon} size={22} color={colors.primary} />
      <View style={styles.factWords}>
        <Text variant="callout" style={styles.factTitle}>
          {title}
        </Text>
        {detail ? (
          <Text variant="footnote" tone="muted">
            {detail}
          </Text>
        ) : null}
      </View>
    </View>
  );
}

/**
 * "Coach Ana Ruiz · Coaches Maya's team" (handoff M 3d): the coaches the API names for the
 * activity (`GET /v1/offerings/{id}/coaches`: accepted coaches of its sessions, by name only).
 * The second line is said only when the API says this coach leads a team one of the family's own
 * people plays on. Nothing is drawn while the read loads, fails or names nobody.
 */
export function coachLine(
  coaches: readonly OfferingCoach[],
  nameOf: (personId: string) => { name: string; self: boolean } | null,
): { title: string; detail: string | null } | null {
  const first = coaches[0];
  if (!first) return null;
  const known = first.coachesTeamsOf
    .map((team) => nameOf(team.personId))
    .find((person) => person !== null);
  const more = coaches.length - 1;
  return {
    title: `Coach ${first.displayName}`,
    detail: known
      ? known.self
        ? 'Coaches your team'
        : `Coaches ${known.name}'s team`
      : more > 0
        ? `With ${more} more ${more === 1 ? 'coach' : 'coaches'}`
        : null,
  };
}

function CoachRow({ title, detail }: { title: string; detail: string | null }) {
  const styles = useStyles();
  return (
    <View
      style={[styles.factRow, styles.factDivider]}
      accessible
      accessibilityLabel={[title, detail].filter(Boolean).join('. ')}
      testID="offering-coach"
    >
      <Avatar name={title.replace(/^Coach /, '')} size={36} decorative />
      <View style={styles.factWords}>
        <Text variant="callout" style={styles.factTitle}>
          {title}
        </Text>
        {detail ? (
          <Text variant="footnote" tone="muted">
            {detail}
          </Text>
        ) : null}
      </View>
    </View>
  );
}

function OfferingPage({
  offering: o,
  sessions,
  signedIn,
  titleOf,
  people,
  options,
  answers,
  agesLine,
  coach,
}: {
  offering: Offering;
  sessions: OfferingSession[] | undefined;
  signedIn: boolean;
  titleOf: PolicyTitles;
  people: ReturnType<typeof useParticipants>;
  options: RegistrationOptionsState;
  /** The fit and places answers for this family (3d). */
  answers: StatusBadgeProps[];
  /** "Maya qualifies · Leo is too young". */
  agesLine: string | null;
  /** "Coach Ana Ruiz" and what the family knows them from; null when the API names nobody. */
  coach: { title: string; detail: string | null } | null;
}) {
  const styles = useStyles();
  const router = useRouter();
  const insets = useInsets();
  const zone = o.facility.timezone;
  const pattern = sessions ? meetingPattern(sessions, zone, { range: true }) : null;
  const length = sessions ? lengthWords(sessions, zone) : null;
  // "North Complex, Gate A" when the activity's place is a space with a gate recorded (M 3d).
  const gate = useGate({ facilityId: o.facilityId, name: o.locationLabel });
  const { linkHost } = useApp().services.config;
  const { verb, share: send } = useShare();
  const share = () =>
    void send(
      `${o.name} · ${shortRange(o.startsOn, o.endsOn)}\n${linkAddress({ to: 'activity', id: o.id }, linkHost)}`,
    );
  return (
    <View>
      <View>
        <Artwork source={artworkFor(o, 'wide').source} aspectRatio={3 / 2} rounded={false} />
        <View style={[styles.floating, { top: insets.top + spacing.sm }]}>
          <IconButton
            icon="arrow_back"
            label="Back"
            variant="onMedia"
            onPress={() => (router.canGoBack() ? router.back() : router.replace('/discover'))}
            testID="offering-back"
          />
          <IconButton
            icon="ios_share"
            label={verb === 'Share' ? 'Share' : 'Copy link'}
            variant="onMedia"
            onPress={share}
            testID="offering-share"
          />
        </View>
      </View>
      <View style={styles.sheet}>
        {answers.length > 0 ? (
          <View style={styles.answers} testID="offering-answers">
            {answers.map((a) => (
              <StatusBadge key={a.label} {...a} />
            ))}
          </View>
        ) : null}
        {o.publicationState !== 'registration_open' || answers.length === 0 ? (
          <StatusBadge {...registrationWindowStatus(o)} testID="offering-window" />
        ) : null}
        <Text variant="title1" heading>
          {o.name}
        </Text>
        {o.description ? <Description text={o.description} /> : null}
        <Card style={styles.facts} testID="offering-facts">
          <FactRow
            first
            icon="event_repeat"
            title={pattern ?? shortDates(o)}
            // Without a weekly pattern the title is already the dates: said once (family
            // walkthrough issue 16: "Nov 12–May 11" twice).
            detail={
              [length, pattern ? shortRange(o.startsOn, o.endsOn) : null]
                .filter(Boolean)
                .join(' · ') || null
            }
          />
          <FactRow
            icon="location_on"
            title={o.locationLabel ?? o.facility.name}
            detail={
              o.locationLabel ? (gate ? `${o.facility.name}, ${gate.name}` : o.facility.name) : null
            }
          />
          {coach ? <CoachRow title={coach.title} detail={coach.detail} /> : null}
          <FactRow
            icon="cake"
            title={agesShort(o.ageBand)}
            detail={agesLine}
            testID="offering-ages"
          />
        </Card>
      </View>
      <RegistrationNotice offering={o} />
      <Card style={styles.folds}>
        <Fold title="Schedule">
          <ScheduleDetails offering={o} sessions={sessions} />
        </Fold>
        <Fold title="Options and add-ons">
          <Detail label="Activity" value={o.activityType} />
          {o.format ? <Detail label="Format" value={o.format} /> : null}
          <PriceDetails offering={o} />
        </Fold>
        <Fold title="What you'll need">
          <FormsDetails offering={o} signedIn={signedIn} titleOf={titleOf} />
        </Fold>
        <Fold title="Cancellation and eligibility">
          {signedIn ? (
            <EligibilityDetails offering={o} people={people} options={options} />
          ) : (
            <>
              <Text variant="headline" heading>
                Who can take part
              </Text>
              <Detail label="Age" value={ageBandLabel(o.ageBand) ?? 'No age limits'} />
              <Body muted>
                Sign in to see whether you or your family members can take part. Eligibility is
                checked against the activity&apos;s rules and dates of birth.
              </Body>
            </>
          )}
          <CancellationDetails offering={o} signedIn={signedIn} titleOf={titleOf} />
        </Fold>
        <Fold title="Location">
          <Detail label="Facility" value={o.facility.name} />
          {o.locationLabel ? <Detail label="Location" value={o.locationLabel} /> : null}
          <Body
            muted
          >{`Times are shown in the facility's time zone (${o.facility.timezone}).`}</Body>
        </Fold>
      </Card>
    </View>
  );
}

const notAvailable = (onAction: () => void): UnavailableCopy => ({
  title: 'This activity is not available',
  description: 'It may be over, or the link may be incomplete. See what is open now.',
  actionLabel: 'See what is open',
  onAction,
});

export function OfferingDetailScreen({ offeringId }: { offeringId: string }) {
  const router = useRouter();
  const { session } = useApp();
  const now = useNow();
  const signedIn = session.status === 'signed_in';
  const offering = useApiQuery({
    path: '/offerings/{id}',
    request: { path: { id: offeringId } },
    enabled: session.status !== 'loading',
  });
  const sessions = useApiQuery({
    path: '/offerings/{id}/sessions',
    request: { path: { id: offeringId } },
    enabled: offering.data !== undefined,
  });
  const o = offering.data;
  // M 3d: the activity's coaches by name (a signed-in read; absent while it loads or fails).
  const coaches = useApiQuery({
    path: '/offerings/{id}/coaches',
    request: { path: { id: offeringId } },
    enabled: signedIn && offering.data !== undefined,
  });
  const zone = useKnownFacilityZone(o?.facility.timezone).zone;
  // Read for the folds and the bar at once, so the reads do not wait for a fold to open.
  const policyIds = o
    ? [
        ...o.requiredFormPolicyVersionIds,
        ...(o.cancellationPolicyVersionId ? [o.cancellationPolicyVersionId] : []),
      ]
    : [];
  const policies = useApiRecords('/policy-versions/{id}', policyIds, signedIn);
  const titleOf: PolicyTitles = (id) => policies[id]?.data?.title ?? null;
  const people = useParticipants();
  const personIds = people.participants.map((p) => p.personId);
  const options = useRegistrationOptions(
    offeringId,
    personIds,
    signedIn &&
      o !== undefined &&
      people.me.data !== undefined &&
      !people.namesLoading &&
      people.namesError === null,
  );
  // 3d: the answers for this family, for the child chosen in Explore (the shared who-filter).
  const who = useWho(offeringId, zone, signedIn && o !== undefined, null, adultsOnly(o));
  const lookingFor = usePersonFilter(who.people.map((p) => ({ id: p.personId })));
  // The children, and the account holder too when they can join or are in (a membership the
  // whole family can take: family walkthrough issue 28, "Maya qualifies · Leo qualifies" without
  // Dana); a grown-up is never listed as "too old" for a children's class.
  const forGrownUps = o
    ? o.kind === 'membership' || (o.ageBand?.maxAgeYears ?? null) === null
    : false;
  const children = who.rows.filter(
    (row) =>
      !who.people.find((p) => p.personId === row.personId)?.self ||
      (forGrownUps && (row.tickable || row.state === 'already_in')),
  );
  const chosen = who.people.find((p) => p.personId === lookingFor.selected) ?? null;
  const chosenRow = who.rows.find((row) => row.personId === chosen?.personId);
  const firstFit = who.rows.find((row) => row.tickable);
  const registerFor =
    chosenRow?.tickable && chosen
      ? { personId: chosen.personId, name: chosen.self ? 'me' : chosen.name }
      : firstFit
        ? { personId: firstFit.personId, name: firstFit.name }
        : null;
  const answerFor =
    chosen && !chosen.self
      ? chosen
      : (who.people.find((p) => p.personId === firstFit?.personId && !p.self) ?? null);
  const busy = useBusyTimes(answerFor?.personId ?? null, zone).busy;
  const coach = coachLine(coaches.data?.coaches ?? [], (personId) => {
    const person = who.people.find((p) => p.personId === personId);
    return person ? { name: person.name, self: person.self } : null;
  });
  const facts = useExploreFacts([], o ? [o.id] : [], signedIn);
  const availability = o ? facts.availabilityOf(o.id) : undefined;
  const fit = fitAnswer({
    offeringIds: [offeringId],
    availability,
    sessions: sessions.data,
    busy,
    childName: answerFor?.name ?? null,
  });
  const places = placesBadge(availability, {
    few: (n) => `${n} ${n === 1 ? 'place' : 'places'} left`,
    full: 'Full · waitlist',
  });
  const answers = [fit?.badge, fit?.kind === 'full' || fit?.kind === 'in' ? null : places].filter(
    (b): b is StatusBadgeProps => b !== null && b !== undefined,
  );
  const agesLine = qualifiesLine(children, (personId) =>
    who.intent ? eligibilityOf(who.options.data, personId, who.intent) : null,
  );
  const baskets = useMyBaskets(signedIn && o !== undefined);
  const cart = cartHolding(baskets.data?.items, offeringId);
  const action = o
    ? detailActionFor({
        offering: o,
        signedIn,
        now,
        cartBasketId: cart?.id ?? null,
        cartReserved: waitingReservation(cart) !== null,
        waitlistOnly: waitlistOnlyFor(options.data, personIds),
        full:
          availability?.status === 'full' ||
          (availability?.remaining !== null &&
            availability?.remaining !== undefined &&
            availability.remaining <= 0),
      })
    : null;
  const lengthNote = (() => {
    if (!o?.price || !sessions.data) return null;
    const length = lengthWords(sessions.data, o.facility.timezone);
    const count = liveSessions(sessions.data).length;
    if (!length || count < 2 || o.price.pricingBasis === 'per_session') return length;
    const each = Math.round(o.price.basePriceMinor / count / 100);
    return `for ${length} · ~${wholeMoney(each * 100, o.price.currency)} a session`;
  })();
  // §4.10: once the API answers NOT_FOUND or ACCESS_DENIED, the cached activity is not shown.
  const shown =
    o && !(offering.error && presentationForError(offering.error) === 'unavailable')
      ? o
      : undefined;
  return (
    <Screen
      footer={
        shown && action ? (
          <ActionBar
            offering={shown}
            action={action}
            registerFor={registerFor}
            lengthNote={lengthNote}
          />
        ) : undefined
      }
    >
      <QueryBoundary
        query={offering}
        label="activity"
        empty={{ title: 'Not available', description: '' }}
        unavailableOffline={['Registration']}
        hideUpdated
        unavailable={notAvailable(() => router.replace('/discover'))}
      >
        {(data) => (
          <OfferingPage
            offering={data}
            sessions={sessions.data}
            signedIn={signedIn}
            titleOf={titleOf}
            people={people}
            options={options}
            answers={answers}
            agesLine={agesLine}
            coach={coach}
          />
        )}
      </QueryBoundary>
    </Screen>
  );
}

const useStyles = makeStyles(({ colors }) => ({
  floating: {
    position: 'absolute',
    left: spacing.md,
    right: spacing.md,
    flexDirection: 'row',
    justifyContent: 'space-between',
  },
  sheet: {
    marginTop: -20,
    paddingHorizontal: layout.gutter,
    paddingTop: 18,
    gap: spacing.md,
    borderTopLeftRadius: radius.xl,
    borderTopRightRadius: radius.xl,
    backgroundColor: colors.page,
  },
  answers: { flexDirection: 'row', flexWrap: 'wrap', gap: 6 },
  facts: { paddingVertical: spacing.xs },
  factRow: { flexDirection: 'row', alignItems: 'center', gap: spacing.md, paddingVertical: 11 },
  factDivider: { borderTopWidth: 1, borderTopColor: colors.divider },
  factWords: { flex: 1, gap: 1 },
  factTitle: { ...fonts.semibold },
  description: { gap: spacing.xxs },
  more: { minHeight: MIN_TOUCH_SIZE, justifyContent: 'center', alignSelf: 'flex-start' },
  moreLabel: { ...fonts.semibold },
  pressed: { opacity: 0.6 },
  notice: { marginHorizontal: layout.gutter, marginTop: spacing.lg },
  folds: { marginHorizontal: layout.gutter, marginTop: spacing.lg, marginBottom: spacing.xl },
  fold: { paddingVertical: spacing.xxs },
  eligibility: { paddingVertical: spacing.xs, gap: spacing.xs },
}));

/** Route component for app/registration/offering/[offeringId].tsx (3d draws its own back button). */
/** The same words for an activity that is not public and an address that names none (§4.10). */
export function ActivityNotAvailable() {
  const router = useRouter();
  return <StateView variant="unavailable" {...notAvailable(() => router.replace('/discover'))} />;
}

/** The screen's name, which a browser shows on its tab, from the read the page makes itself. */
function ActivityName({ offeringId }: { offeringId: string }) {
  const { session } = useApp();
  const { data, error } = useApiQuery({
    path: '/offerings/{id}',
    request: { path: { id: offeringId } },
    enabled: session.status !== 'loading' && isUuid(offeringId),
  });
  const title = (error ? null : data?.name) ?? 'Activity';
  return <Stack.Screen options={{ title, headerShown: false }} />;
}

export function OfferingDetailRoute() {
  const offeringId = param(useLocalSearchParams<{ offeringId: string }>().offeringId) ?? '';
  return (
    <>
      <ActivityName offeringId={offeringId} />
      {isUuid(offeringId) ? (
        <OfferingDetailScreen offeringId={offeringId} />
      ) : (
        <Screen>
          <ActivityNotAvailable />
        </Screen>
      )}
    </>
  );
}
