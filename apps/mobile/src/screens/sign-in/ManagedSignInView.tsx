/**
 * Managed customer sign-in (SCR-C-01, SCR-C-02; SPK-UX-001, §4.13, §4.14; which identity service
 * is DEC-018), on the night welcome (`NightWelcome`, ADR-008 **Proposed**). One button opens the
 * identity service's own page in the system sign-in browser. After it verifies the person, the app
 * finds their login account or, on a first sign-in, registers one (`POST /v1/accounts/register`,
 * which gives no access), and reads `GET /v1/me` before the session starts, so the app already
 * knows whether the account has a record when the first screen opens:
 *
 * - no record yet: account setup (SPK-IAM-002, `AccountGate`);
 * - a record: back to the screen that asked for the sign-in (§6.2 "Expired session", NA-04), or
 *   Home when there is none.
 *
 * States (SPK-UX-008): ready; processing; offline (button disabled); closed without signing in
 * (said plainly, nothing changed); recovery required (the answer did not belong to this attempt,
 * or the service was unreachable: try again); permission restriction (verified, but no account
 * and this build names no organization to register in).
 */
import {
  ApiError,
  OidcError,
  type ApiResponse,
  type Schema,
  type Session,
} from '@sportspark/api-client';
import { useRouter } from 'expo-router';
import { useState } from 'react';
import { useApp, useConnectivity } from '../../providers/AppProviders';
import type { ManagedSignIn } from '../../session/managed-sign-in';
import { LiveText } from '../../ui/announce';
import { Screen } from '../../ui/Screen';
import { StateView } from '../../ui/StateView';
import { Text } from '../../ui/Text';
import {
  FloodlightButton,
  LookAround,
  NightLink,
  NightWelcome,
  useNightStyles,
  useWelcomeHeader,
} from './NightWelcome';

type Problem = { kind: 'message'; text: string } | { kind: 'api'; error: ApiError };

const NOTHING_CHANGED = 'Nothing was changed. Try again.';

function describe(error: unknown): Problem {
  if (error instanceof ApiError) {
    return error.code === 'AUTHENTICATION_REQUIRED'
      ? {
          kind: 'message',
          text: 'You signed in, but no account here matches. Ask the front desk to set up your account.',
        }
      : { kind: 'api', error };
  }
  if (error instanceof OidcError && error.code === 'provider_unavailable') {
    return { kind: 'message', text: `We couldn't reach the sign-in page. ${NOTHING_CHANGED}` };
  }
  if (error instanceof OidcError && error.code === 'sign_in_refused') {
    return { kind: 'message', text: `Sign-in was cancelled or refused. ${NOTHING_CHANGED}` };
  }
  return { kind: 'message', text: `This sign-in could not be completed. ${NOTHING_CHANGED}` };
}

export function ManagedSignInView({
  managedSignIn,
  expired = false,
}: {
  managedSignIn: ManagedSignIn;
  expired?: boolean;
}) {
  const { services, api, signIn } = useApp();
  const offline = useConnectivity().reachable === false;
  const night = useNightStyles();
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<Problem | null>(null);
  const organizationSlug = services.config.organizationSlug ?? null;
  useWelcomeHeader(true);

  const start = async () => {
    setBusy(true);
    setProblem(null);
    try {
      const tokens = await managedSignIn.signIn();
      if (!tokens) {
        setProblem({ kind: 'message', text: 'Sign-in was closed before it finished.' });
        return;
      }
      const session: Session = {
        token: tokens.bearerToken,
        expiresAt: tokens.expiresAt,
        accountId: null,
        refreshToken: tokens.refreshToken,
      };
      // Stored first so the requests below carry the token; cleared again if they fail.
      await services.sessionStore.save(session);
      let me: ApiResponse<Schema<'Me'>>;
      try {
        if (organizationSlug) {
          const body = { organizationSlug };
          await api.post('/accounts/register', {
            body,
            intent: api.intentTracker().current({ body }),
          });
        }
        me = await api.request('get', '/me');
      } catch (error) {
        await services.sessionStore.clear();
        throw error;
      }
      session.accountId = me.data.principal.accountId;
      await signIn(session, { me });
      if (me.data.person === null) router.replace('/onboarding');
      else if (router.canGoBack()) router.back();
      else router.replace('/');
    } catch (error) {
      setProblem(describe(error));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Screen>
      <NightWelcome testID="managed-sign-in">
        {expired && !problem ? (
          <Text style={night.message}>Your session ended. Sign in again to continue.</Text>
        ) : null}
        <FloodlightButton
          label="Continue to sign-in"
          busyLabel="Signing in…"
          onPress={() => void start()}
          busy={busy}
          disabled={offline}
          accessibilityHint={offline ? 'Needs a connection' : 'Opens the sign-in page'}
          testID="managed-sign-in-start"
        />
        {offline ? <Text style={night.small}>Signing in needs a connection.</Text> : null}
        {problem?.kind === 'message' ? (
          <LiveText style={night.message} testID="sign-in-problem" announcement={problem.text}>
            {problem.text}
          </LiveText>
        ) : null}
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
