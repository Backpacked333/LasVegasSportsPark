/**
 * SCR-C-01 Onboarding and account verification (SPK-UX-001, SPK-IAM-001, SPK-IAM-002, §4.13,
 * §6.2 "Fresh installation", "Account verification", "Interrupted onboarding", DEC-018).
 *
 * Three illustrated steps (ADR-008, PA-11 customer words), shown with `ProgressSteps` over a list
 * of the steps and their states ("Step 2 of 3, Your record, Linked"), then the current step with its
 * artwork (`onboardingArtwork`: welcome, family, pass). Each state is read from the API, so an
 * interrupted onboarding resumes where it stopped (the "recovery required" state of the inventory)
 * without anything kept on the device:
 *
 * 1. Sign in. A build that names an identity service offers managed sign-in (which service is
 *    DEC-018, pending); development builds use the development sign-in behind the same entry.
 * 2. Your record: `GET /v1/me` `person`. Not linked yet: claim the record the front desk
 *    created (`POST /v1/claims/accept`), or, for someone new, make one's own adult record
 *    (`POST /v1/me/person`, `OwnRecordForm`). Who may do that is DEC-004 (Proposed: anyone the
 *    identity service verified). An account with no record can open nothing that is about a person
 *    (`navigation/AccountGate`), so this step always offers a way to sign out.
 * 3. Email or phone: added, made primary or removed here (ContactPointStep); verified by the
 *    identity provider (DEC-018, pending).
 *    Nothing is asked of the phone here: notifications are offered on Home and after a
 *    registration, where there is something to be told about (`push/PushInvite`), and essential
 *    notices always appear in the in-app inbox (SPK-COMMS-007). The app uses no camera.
 *
 * Someone who came to register for something and had to sign in first (the app in a browser,
 * ADR-010) goes back to it from the last step ("Continue where you were").
 *
 * The operator's privacy notice and terms are linked at the foot; the account agrees to them when it
 * opens the app after this step (`features/privacy/AgreementGate`, §4.14).
 *
 * States: loading; empty (no account yet: sign in); ready; validation failure (contact format,
 * claim code format, API VALIDATION_FAILED next to the field); permission restriction (the API's
 * reason); stale version (claim code already used, expired or withdrawn); offline (input kept,
 * commands disabled); processing (busy buttons); success (Linked, Verified); partial completion:
 * not permitted (each step is one server fact); recovery required (resumes from server state).
 */
import { useLocalSearchParams, useRouter, type Href } from 'expo-router';
import { useState } from 'react';
import { View } from 'react-native';
import { onboardingArtwork, type OnboardingArt } from '../../artwork/manifest';
import { useApiQuery } from '../../api/useApiQuery';
import { DocumentButtons } from '../../features/privacy/documents';
import { useLinkSecret } from '../../links/useLinkSecret';
import { useApp } from '../../providers/AppProviders';
import { returnAddress } from '../../session/browser/browser-sign-in';
import { SignOutButton } from '../../session/SignOutButton';
import { Artwork } from '../../ui/Artwork';
import { Button } from '../../ui/Button';
import { ProgressSteps } from '../../ui/ProgressSteps';
import { QueryBoundary } from '../../ui/QueryBoundary';
import { Screen } from '../../ui/Screen';
import { SegmentedControl, type Segment } from '../../ui/SegmentedControl';
import { StateView } from '../../ui/StateView';
import { StatusBadge, type StatusBadgeProps } from '../../ui/StatusBadge';
import { Text } from '../../ui/Text';
import { continuousCorners, layout, makeStyles, radius, spacing } from '../../ui/theme';
import { useMe } from '../account/components/account-data';
import { ClaimForm } from '../account/components/ClaimForm';
import { OwnRecordForm } from '../account/components/OwnRecordForm';
import { contactState, ContactPointStep, type ContactState } from './ContactPointStep';

const NOT_STARTED: StatusBadgeProps = { tone: 'neutral', label: 'Not started' };
const DONE: StatusBadgeProps = { tone: 'success', label: 'Done' };

/** The three steps, in order, with the artwork of each. */
export const ONBOARDING_STEPS: readonly { title: string; art: OnboardingArt }[] = [
  { title: 'Sign in', art: 'welcome' },
  { title: 'Your record', art: 'family' },
  { title: 'Email or phone', art: 'pass' },
];

/**
 * Route entry: a claim code from a link is read from memory, never from the route, and only for
 * the account signed in now (R3-SECURITY-07).
 */
export function OnboardingRoute() {
  const claimToken = useLinkSecret('claim');
  return <OnboardingScreen claimToken={claimToken} />;
}

export function OnboardingScreen({ claimToken = null }: { claimToken?: string | null }) {
  const { session } = useApp();
  const styles = useStyles();
  return (
    <Screen>
      {/* The title bar says "Account setup": the page does not repeat it as a heading. */}
      <View style={styles.intro}>
        <Text variant="callout" tone="muted">
          Each step is saved as you finish it. If you stop, you carry on here next time.
        </Text>
      </View>
      {session.status === 'loading' ? (
        <StateView variant="loading" label="your account" />
      ) : session.status === 'signed_out' ? (
        <SignInStep expired={session.expired} />
      ) : (
        <SignedInOnboarding claimToken={claimToken} />
      )}
      {session.status === 'loading' ? null : <DocumentButtons />}
    </Screen>
  );
}

/**
 * Where the person is: the progress bar ("Step 2 of 3, Your record"), then each step with its
 * state, one element each for screen readers ("Step 2 of 3, Your record, Linked").
 */
function Steps({ current, states }: { current: number; states: readonly StatusBadgeProps[] }) {
  const styles = useStyles();
  const titles = ONBOARDING_STEPS.map((step) => step.title);
  return (
    <View style={styles.steps}>
      <ProgressSteps steps={titles} current={current} testID="onboarding-progress" />
      <View accessibilityRole="list" accessibilityLabel="Account setup steps" style={styles.list}>
        {ONBOARDING_STEPS.map((step, index) => {
          const status = states[index] ?? NOT_STARTED;
          return (
            <View
              key={step.title}
              style={styles.stepRow}
              accessible
              accessibilityLabel={`Step ${index + 1} of ${titles.length}, ${step.title}, ${status.label}`}
            >
              <Text variant="headline" tone="muted" tabular style={styles.number}>
                {index + 1}
              </Text>
              <Text variant="body" style={styles.stepTitle}>
                {step.title}
              </Text>
              <StatusBadge {...status} />
            </View>
          );
        })}
      </View>
    </View>
  );
}

/** The current step: its artwork (decorative), its title and what to do. */
function StepHero({ step, title, message }: { step: number; title: string; message: string }) {
  const styles = useStyles();
  const art = ONBOARDING_STEPS[step]?.art ?? 'welcome';
  return (
    <View style={styles.hero} testID={`onboarding-step-${step + 1}`}>
      <Artwork source={onboardingArtwork[art]} aspectRatio={4 / 3} />
      <Text variant="title2" heading>
        {title}
      </Text>
      <Text variant="body">{message}</Text>
    </View>
  );
}

function SignInStep({ expired }: { expired: boolean }) {
  const router = useRouter();
  const styles = useStyles();
  return (
    <View>
      <Steps current={0} states={[NOT_STARTED, NOT_STARTED, NOT_STARTED]} />
      <StepHero
        step={0}
        title="Welcome to the park"
        message={expired ? 'Your session ended. Sign in again to continue.' : 'Sign in to start.'}
      />
      <View style={styles.actions}>
        <Button label="Sign in" onPress={() => router.push('/sign-in')} />
        <Button
          label="Recover an existing account"
          variant="secondary"
          onPress={() => router.push('/recovery')}
        />
      </View>
    </View>
  );
}

function SignedInOnboarding({ claimToken }: { claimToken: string | null }) {
  const router = useRouter();
  const me = useMe();
  const styles = useStyles();
  return (
    <View>
      <QueryBoundary
        query={me}
        label="your account"
        empty={{ title: 'No account details', description: '' }}
        unavailableOffline={['claiming or making a record', 'adding an email or phone']}
      >
        {(data) =>
          data.person ? (
            <LinkedOnboarding personId={data.person.id} />
          ) : (
            <UnlinkedOnboarding claimToken={claimToken} />
          )
        }
      </QueryBoundary>
      {/* Until the account has a record the rest of the app is closed to it, so the way out is
          here, also while the account cannot be read (§4.13). */}
      {me.data?.person ? null : (
        <View style={styles.signOut}>
          <Text variant="callout" tone="muted">
            Signed in with the wrong account?
          </Text>
          <SignOutButton />
          {/* A sign-in without a record can be deleted too (§4.13). */}
          <Button
            label="Get my data or delete my account"
            variant="text"
            onPress={() => router.push('/privacy')}
          />
        </View>
      )}
    </View>
  );
}

type Method = 'claim' | 'new';

/** Claiming comes first: a record the desk already made is never made twice (SPK-IAM-002). */
const METHODS: readonly Segment<Method>[] = [
  { value: 'claim', label: 'I have a claim code' },
  { value: 'new', label: "I'm new here" },
];

function UnlinkedOnboarding({ claimToken }: { claimToken: string | null }) {
  const router = useRouter();
  const styles = useStyles();
  const [method, setMethod] = useState<Method>('claim');
  const [childClaim, setChildClaim] = useState<string | null>(null);
  return (
    <View>
      <Steps
        current={1}
        states={[DONE, { tone: 'warning', label: 'Not linked yet' }, NOT_STARTED]}
      />
      <StepHero
        step={1}
        title="Link your record"
        message="If the front desk already keeps a record for you, link it with the claim code they gave you. New to the park? Make your own record."
      />
      <SegmentedControl
        label="How to link your record"
        segments={METHODS}
        value={method}
        onChange={setMethod}
        style={styles.methods}
        testID="record-method"
      />
      {/* Both forms stay mounted, so changing the choice never loses what was typed. */}
      <View style={method === 'claim' ? null : styles.hidden}>
        {/* A code from another account's link is never kept in the field (R3-SECURITY-07). */}
        <ClaimForm
          key={claimToken ?? 'typed'}
          initialToken={claimToken}
          intro="Enter the claim code from the front desk. It links this account to the record they made, so no second record is made."
          onOwnRecordRequired={(token) => {
            setChildClaim(token);
            setMethod('new');
          }}
        />
        <Text variant="callout" tone="muted" style={styles.note}>
          Already have a record but no claim code? Ask the front desk for one.
        </Text>
      </View>
      <View style={method === 'new' ? null : styles.hidden}>
        <OwnRecordForm
          claimToken={claimToken}
          childClaim={childClaim}
          onUseClaimCode={() => setMethod('claim')}
        />
      </View>
      {/* The tabs, and with them You, open only after this step: a link that did not open the app
          by itself is pasted from here. */}
      <Button
        label="I have a link"
        variant="text"
        onPress={() => router.push('/invitations')}
        accessibilityHint="Opens the page where you can paste an invitation or claim link"
      />
    </View>
  );
}

function contactStatus(state: ContactState | null): StatusBadgeProps {
  if (state === 'verified') return { tone: 'success', label: 'Verified' };
  if (state === 'pending') return { tone: 'pending', label: 'Verification pending' };
  if (state === 'none') return { tone: 'warning', label: 'Not added' };
  return { tone: 'neutral', label: 'Checking' };
}

function LinkedOnboarding({ personId }: { personId: string }) {
  const router = useRouter();
  const returnTo = returnAddress(useLocalSearchParams().returnTo);
  const styles = useStyles();
  // Same query (and cache entry) as ContactPointStep: the step list and the step agree.
  const detail = useApiQuery({ path: '/people/{id}', request: { path: { id: personId } } });
  const state = detail.data ? contactState(detail.data.contactPoints) : null;
  // A claim link opened by a linked account claims a child's record (guardian claim). Read once
  // per account: a code just used to link this account is already forgotten, so it is not offered
  // again.
  const guardianClaim = useLinkSecret('claim');
  return (
    <View>
      <Steps
        current={2}
        states={[DONE, { tone: 'success', label: 'Linked' }, contactStatus(state)]}
      />
      <StepHero
        step={2}
        title="Stay in touch"
        message="Add an email or phone, so the facility can reach you about your activities."
      />
      {guardianClaim ? (
        <View>
          <Text variant="title3" heading style={styles.heading}>
            Claim a record from the front desk
          </Text>
          <ClaimForm
            initialToken={guardianClaim}
            intro="You opened a claim link. Claiming it makes you the guardian on that record, with exactly the permissions it lists; no second record is made."
          />
        </View>
      ) : null}
      <ContactPointStep personId={personId} />
      <View style={styles.done}>
        {state === 'verified' ? (
          <>
            <StatusBadge tone="success" label="Verified" />
            <Text variant="body">Your account is set up.</Text>
          </>
        ) : null}
        {returnTo ? (
          <Button
            label="Continue where you were"
            onPress={() => router.replace(returnTo as Href)}
          />
        ) : null}
        <Button label="Go to Home" variant="secondary" onPress={() => router.replace('/')} />
      </View>
    </View>
  );
}

const useStyles = makeStyles(({ colors }) => ({
  intro: { paddingHorizontal: layout.gutter, paddingTop: spacing.md, gap: spacing.xs },
  steps: { paddingHorizontal: layout.gutter, paddingTop: spacing.lg, gap: spacing.md },
  list: { gap: spacing.sm },
  stepRow: { flexDirection: 'row', alignItems: 'center', gap: spacing.md },
  number: { width: 24, textAlign: 'center' },
  stepTitle: { flex: 1 },
  hero: {
    marginHorizontal: layout.gutter,
    marginTop: spacing.lg,
    padding: spacing.lg,
    gap: spacing.sm,
    borderRadius: radius.lg,
    ...continuousCorners,
    backgroundColor: colors.background,
    borderWidth: 1,
    borderColor: colors.border,
  },
  heading: { paddingHorizontal: layout.gutter, paddingTop: spacing.xl, paddingBottom: spacing.xs },
  note: { paddingHorizontal: layout.gutter, paddingTop: spacing.sm },
  methods: { marginHorizontal: layout.gutter, marginVertical: spacing.lg },
  hidden: { display: 'none' },
  signOut: {
    paddingHorizontal: layout.gutter,
    paddingTop: spacing.xxl,
    paddingBottom: spacing.xl,
    gap: spacing.sm,
  },
  actions: { paddingHorizontal: layout.gutter, paddingTop: spacing.lg, gap: spacing.sm },
  done: { paddingHorizontal: layout.gutter, paddingVertical: spacing.xl, gap: spacing.sm },
}));
