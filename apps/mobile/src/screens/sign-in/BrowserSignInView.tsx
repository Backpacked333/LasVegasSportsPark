/**
 * Signing in from a browser (SCR-C-01, SCR-C-02; SPK-UX-001 as PA-23 proposes, §4.13, §4.14;
 * ADR-010), on the night welcome like the phone's (`ManagedSignInView`). The button leaves this page
 * for the identity service's own; the answer opens `/sign-in` again, where the sign-in is finished
 * and the person goes back to the screen that asked for it (§6.2 "Expired session", NA-04).
 *
 * "Keep me signed in on this device" starts unticked, because a computer may be shared (DEC-134).
 *
 * States (SPK-UX-008): ready; leaving; finishing; offline (button disabled); cancelled or refused;
 * recovery required (the answer did not belong to this attempt, or the service was unreachable); no
 * account; cookies refused (signed in until the page closes, and told so).
 */
import { useRouter, type Href } from 'expo-router';
import { useCallback, useEffect, useRef, useState } from 'react';
import { Platform, Pressable, View } from 'react-native';
import { addressBeforeSignIn } from '../../navigation/RouteNote';
import { useApp, useConnectivity } from '../../providers/AppProviders';
import type { BrowserSignIn } from '../../session/browser/browser-sign-in';
import { a11yState } from '../../ui/a11y-state';
import { LiveText } from '../../ui/announce';
import { Icon } from '../../ui/Icon';
import { Screen } from '../../ui/Screen';
import { StateView } from '../../ui/StateView';
import { Text } from '../../ui/Text';
import { fonts, makeStyles, MIN_TOUCH_SIZE, spacing, useTheme } from '../../ui/theme';
import { useToast } from '../../ui/Toast';
import {
  FloodlightButton,
  LookAround,
  NightLink,
  NightWelcome,
  useNightStyles,
  useWelcomeHeader,
} from './NightWelcome';
import { describeSignInProblem, useCompleteSignIn, type SignInProblem } from './complete-sign-in';

export const COOKIES_REFUSED =
  'This browser keeps no cookies, so you are signed in only until you close or reload this page.';

/** What a sign-in service adds to the address it sends the person back to. */
const NO_ANSWER = Object.fromEntries(
  ['code', 'state', 'error', 'error_description', 'error_uri', 'iss', 'session_state'].map(
    (name) => [name, undefined],
  ),
);

export function BrowserSignInView({
  signIn,
  expired = false,
}: {
  signIn: BrowserSignIn;
  expired?: boolean;
}) {
  const complete = useCompleteSignIn();
  const { session } = useApp();
  const offline = useConnectivity().reachable === false;
  const night = useNightStyles();
  const router = useRouter();
  const toast = useToast();
  const [busy, setBusy] = useState<'leaving' | 'finishing' | null>(() =>
    signIn.isReturn() ? 'finishing' : null,
  );
  const [problem, setProblem] = useState<SignInProblem | null>(null);
  const [keepSignedIn, setKeepSignedIn] = useState(false);
  const finished = useRef(false);
  useWelcomeHeader(true);

  const finish = useCallback(async () => {
    try {
      const { session: verified, returnTo } = await signIn.finish();
      const me = await complete(verified);
      if (!signIn.keepsCookies()) toast.show({ message: COOKIES_REFUSED, tone: 'info' });
      if (me.person !== null) router.replace(returnTo as Href);
      else if (returnTo === '/') router.replace('/onboarding');
      // Setting the account up comes first, and leads back to the screen that asked.
      else router.replace({ pathname: '/onboarding', params: { returnTo } });
    } catch (error) {
      setProblem(describeSignInProblem(error));
      setBusy(null);
    }
  }, [complete, router, signIn, toast]);

  useEffect(() => {
    if (finished.current || !signIn.isReturn()) return;
    finished.current = true;
    void finish();
    // The router keeps the address too, and would write the code back into it.
    router.setParams(NO_ANSWER);
  }, [finish, router, signIn]);
  useEffect(() => signIn.onShownAgain(() => setBusy(null)), [signIn]);

  // Signed in already, here or meanwhile in another tab: nothing to do on this page.
  const signedIn = session.status === 'signed_in';
  useEffect(() => {
    if (signedIn && !finished.current) router.replace((addressBeforeSignIn() ?? '/') as Href);
  }, [signedIn, router]);

  const start = async () => {
    setBusy('leaving');
    setProblem(null);
    try {
      await signIn.begin({ keepSignedIn, returnTo: addressBeforeSignIn() });
    } catch (error) {
      setProblem(describeSignInProblem(error));
      setBusy(null);
    }
  };

  return (
    <Screen>
      <NightWelcome testID="browser-sign-in">
        {expired && !problem && !busy ? (
          <Text style={night.message}>Your session ended. Sign in again to continue.</Text>
        ) : null}
        <FloodlightButton
          label="Continue to sign-in"
          busyLabel={busy === 'finishing' ? 'Signing in…' : 'Opening sign-in…'}
          onPress={() => void start()}
          busy={busy !== null}
          disabled={offline}
          accessibilityHint={offline ? 'Needs a connection' : 'Opens the sign-in page'}
          testID="browser-sign-in-start"
        />
        {offline ? <Text style={night.small}>Signing in needs a connection.</Text> : null}
        {problem?.kind === 'message' ? (
          <LiveText style={night.message} testID="sign-in-problem" announcement={problem.text}>
            {problem.text}
          </LiveText>
        ) : null}
        <KeepSignedIn value={keepSignedIn} onChange={setKeepSignedIn} disabled={busy !== null} />
        <Text style={[night.small, night.center]}>
          You sign in on a secure page, then come back here. New here? The same button creates your
          account.
        </Text>
        <NightLink
          label="Recover an existing account"
          onPress={() => router.push('/recovery')}
          testID="managed-sign-in-recovery"
        />
        <LookAround />
      </NightWelcome>
      {problem?.kind === 'api' ? (
        <StateView variant="error" error={problem.error} onRetry={() => void start()} />
      ) : null}
    </Screen>
  );
}

function KeepSignedIn({
  value,
  onChange,
  disabled,
}: {
  value: boolean;
  onChange: (value: boolean) => void;
  disabled: boolean;
}) {
  const styles = useStyles();
  const night = useNightStyles();
  const { colors } = useTheme();
  const toggle = () => onChange(!value);
  // A checkbox is ticked with the space bar (WCAG 2.1.1); React Native for Web gives that to buttons
  // only.
  const keyboard =
    Platform.OS === 'web'
      ? {
          onKeyDown: (event: { key: string; preventDefault(): void }) => {
            if (event.key !== ' ' || disabled) return;
            event.preventDefault();
            toggle();
          },
        }
      : {};
  return (
    <Pressable
      accessibilityRole="checkbox"
      accessibilityLabel="Keep me signed in on this device"
      accessibilityHint="Leave this off on a shared computer"
      {...a11yState({ checked: value, disabled })}
      disabled={disabled}
      onPress={toggle}
      style={styles.keep}
      testID="keep-signed-in"
      {...keyboard}
    >
      <Icon
        name={value ? 'check_box' : 'check_box_outline_blank'}
        size={24}
        color={value ? colors.floodlight : colors.nightText}
      />
      <View style={styles.keepWords}>
        <Text style={styles.keepLabel}>Keep me signed in on this device</Text>
        <Text style={night.small}>Leave this off on a shared computer.</Text>
      </View>
    </Pressable>
  );
}

const useStyles = makeStyles(({ colors }) => ({
  keep: {
    minHeight: MIN_TOUCH_SIZE,
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.md,
  },
  keepWords: { flex: 1 },
  keepLabel: { ...fonts.semibold, fontSize: 15, lineHeight: 20, color: colors.onNight },
}));
