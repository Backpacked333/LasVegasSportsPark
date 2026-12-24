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
 * - while an account nothing is known about is being read, or cannot be, nothing behind the gate is
 *   asked for, and signing out is always possible;
 * - an account that is known to have a record (`session/known-record-store`, remembered from the
 *   last answer and forgotten on sign-out) opens every screen without waiting: with no connection,
 *   or while the service is not answering, the facility pass kept on the phone and each screen's
 *   own offline state are what the person needs (SCR-C-05, §4.15);
 * - with no connection the facility pass opens for any signed-in account not known to have no
 *   record: it is kept on the phone and shows itself, or says it needs a connection.
 *
 * An account with a record is then asked to agree to the operator's privacy notice and terms, once
 * per version (`features/privacy/AgreementGate`, §4.14). The facility pass never waits for that.
 *
 * It is closed by default: a new screen is behind it unless it is named in `OPEN_SCREENS`. A
 * signed-out visitor passes; each screen asks for the sign-in itself (`session/RequireSession`).
 */
import { Redirect, useRouter } from 'expo-router';
import { useEffect, type ReactNode } from 'react';
import { View } from 'react-native';
import { AgreementGate } from '../features/privacy/AgreementGate';
import { useMe } from '../features/today/queries';
import { useApp, useConnectivity } from '../providers/AppProviders';
import { Button } from '../ui/Button';
import { QueryBoundary } from '../ui/QueryBoundary';
import { Screen } from '../ui/Screen';
import { StateView } from '../ui/StateView';
import { layout, makeStyles, spacing } from '../ui/theme';

/** The tabs' route in the root stack. */
const TABS = '(tabs)';
/** The facility pass, kept on the phone. */
const PASS = 'pass';

/** Root stack screens an account with no record may open. */
export const OPEN_SCREENS: ReadonlySet<string> = new Set([
  // Signing in and setting the account up.
  'sign-in',
  'onboarding',
  'recovery',
  // Resolves a link and moves on; it reads only an operation this account itself started.
  'link',
  // Asking for a copy of one's data or to delete the account: also without a record (§4.13).
  'privacy',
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
  const { session, recordKnown, rememberRecord } = useApp();
  const { reachable } = useConnectivity();
  const me = useMe();
  const hasRecord = me.data === undefined ? undefined : me.data.person !== null;
  useEffect(() => {
    if (hasRecord !== undefined) rememberRecord(hasRecord);
  }, [hasRecord, rememberRecord]);
  if (!OPEN_SCREENS.has(screen)) {
    if (session.status === 'loading') {
      return (
        <Screen>
          <StateView variant="loading" label="your account" />
        </Screen>
      );
    }
    if (session.status === 'signed_in') {
      if (hasRecord === undefined) {
        const opens = recordKnown || (screen === PASS && reachable === false);
        if (!opens) return <AccountUnread me={me} />;
      }
      if (hasRecord === false) {
        return screen === TABS ? <Redirect href="/onboarding" /> : <SetUpFirst />;
      }
      if (screen !== PASS) return <AgreementGate>{children}</AgreementGate>;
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
