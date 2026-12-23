/**
 * Accounts with no record of their own (SCR-C-01; SPK-IAM-001, SPK-IAM-002, §4.13). Signing in
 * proves who holds the login; it does not make a participant. Until the account claims its record
 * or makes one, everything about a person (calendar, inbox, cart, payments) has no one to be
 * about, and the API answers those reads as "sign in" (AUTHENTICATION_REQUIRED), which would end
 * the session the person has just started. So this gate, around every screen of the root stack
 * (`RootNavigator` `screenLayout`), reads `GET /v1/me` first and mounts the screen only when the
 * account has a record:
 *
 * - the tabs send an account with no record to account setup;
 * - any other screen says what comes first, with the way there (and back to it afterwards);
 * - while the account is being read, or cannot be, nothing behind the gate is asked for, and
 *   signing out is always possible.
 *
 * It is closed by default: a new screen is behind it unless it is named in `OPEN_SCREENS`. A
 * signed-out visitor passes; each screen asks for the sign-in itself (`session/RequireSession`).
 */
import { Redirect, useRouter } from 'expo-router';
import type { ReactNode } from 'react';
import { View } from 'react-native';
import { useMe } from '../features/today/queries';
import { useApp } from '../providers/AppProviders';
import { Button } from '../ui/Button';
import { QueryBoundary } from '../ui/QueryBoundary';
import { Screen } from '../ui/Screen';
import { StateView } from '../ui/StateView';
import { layout, makeStyles, spacing } from '../ui/theme';

/** The tabs' route in the root stack. */
const TABS = '(tabs)';

/** Root stack screens an account with no record may open. */
export const OPEN_SCREENS: ReadonlySet<string> = new Set([
  // Signing in and setting the account up.
  'sign-in',
  'onboarding',
  'recovery',
  // Resolves a link and moves on; it reads only an operation this account itself started.
  'link',
  // Public information, and "Link not available".
  'public/schedule',
  'public/standings',
  '+not-found',
  'dev-gallery',
  // Read `GET /v1/me` first themselves and say what waits for the account in their own words.
  'invitations/index',
  'invitations/[id]',
  'family',
  'forms',
]);

export function AccountGate({ screen, children }: { screen: string; children: ReactNode }) {
  const { session } = useApp();
  const me = useMe();
  if (!OPEN_SCREENS.has(screen)) {
    if (session.status === 'loading') {
      return (
        <Screen>
          <StateView variant="loading" label="your account" />
        </Screen>
      );
    }
    if (session.status === 'signed_in') {
      if (me.data === undefined) return <AccountUnread me={me} />;
      if (me.data.person === null) {
        return screen === TABS ? <Redirect href="/onboarding" /> : <SetUpFirst />;
      }
    }
  }
  return <>{children}</>;
}

/** The account is being read, or could not be: nothing behind the gate is asked for. */
function AccountUnread({ me }: { me: ReturnType<typeof useMe> }) {
  return (
    <Screen>
      <QueryBoundary
        query={me}
        label="your account"
        empty={{ title: 'No account details', description: '' }}
      >
        {() => null}
      </QueryBoundary>
      {me.error || me.fetchStatus === 'paused' ? <SignOut /> : null}
    </Screen>
  );
}

function SetUpFirst() {
  const router = useRouter();
  return (
    <Screen>
      <StateView
        variant="unavailable"
        title="Finish setting up first"
        description="This opens once your account is linked to your record at the park."
        actionLabel="Go to account setup"
        onAction={() => router.push('/onboarding')}
      />
      <SignOut />
    </Screen>
  );
}

function SignOut() {
  const { signOut } = useApp();
  const styles = useStyles();
  return (
    <View style={styles.actions}>
      <Button label="Sign out" variant="secondary" onPress={() => void signOut()} />
    </View>
  );
}

const useStyles = makeStyles(() => ({
  actions: { paddingHorizontal: layout.gutter, paddingTop: spacing.md },
}));
