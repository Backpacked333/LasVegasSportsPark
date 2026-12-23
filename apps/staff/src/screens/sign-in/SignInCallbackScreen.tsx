/**
 * Where the identity provider returns the person (§4.13, §4.14; DEC-018; SPK-IAM-002). The code in
 * the address is exchanged once for a bearer token, the login account is found (or, where the build
 * names an organization, registered: `POST /v1/accounts/register`, which gives no access), and a
 * person with a staff role continues to the page they first asked for.
 *
 * The code and state are removed from the address bar before anything else, so they are not left
 * in the browser history of a shared desk device.
 *
 * States (SPK-UX-008): processing; recovery required (the answer did not belong to a sign-in
 * started here, was refused, or the provider was unreachable: start again); permission restriction
 * (the identity is verified but has no account here, or its account has no staff role: said
 * plainly, nothing is kept in this browser, and the person can sign in as someone else).
 */
import { ApiError, OidcError, type Session } from '@sportspark/api-client';
import { useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router';
import { useApp } from '../../providers/AppProviders';
import { Button } from '../../ui/Button';
import { StateView } from '../../ui/StateView';
import { SignInFrame } from './SignInFrame';

type Outcome =
  | { kind: 'working' }
  /** `verified`: the provider signed this person in, so trying again would sign in the same one. */
  | { kind: 'failed'; title: string; description: string; verified?: boolean }
  | { kind: 'error'; error: ApiError };

const START_AGAIN = 'Start again from the sign-in page. Nothing was changed.';

const NO_STAFF_ACCESS: Outcome = {
  kind: 'failed',
  title: 'No staff access yet',
  description:
    'You signed in, but this account has no staff role. Ask an administrator to give you one, then sign in again.',
  verified: true,
};

function describe(error: unknown): Outcome {
  if (error instanceof ApiError) {
    return error.code === 'AUTHENTICATION_REQUIRED'
      ? {
          kind: 'failed',
          title: 'No staff account for this sign-in',
          description:
            'You signed in, but no active account here matches. Ask an administrator to set up your access.',
          verified: true,
        }
      : { kind: 'error', error };
  }
  if (error instanceof OidcError) {
    if (error.code === 'provider_unavailable') {
      return {
        kind: 'failed',
        title: 'Sign-in service not available',
        description: `The sign-in service could not be reached. ${START_AGAIN}`,
      };
    }
    if (error.code === 'sign_in_refused') {
      return {
        kind: 'failed',
        title: 'Sign-in was not completed',
        description: `It was cancelled or refused. ${START_AGAIN}`,
      };
    }
  }
  return {
    kind: 'failed',
    title: 'This sign-in could not be completed',
    description: `The answer did not belong to a sign-in started in this tab. ${START_AGAIN}`,
  };
}

export function SignInCallbackScreen() {
  const { services, api, signIn } = useApp();
  const navigate = useNavigate();
  const started = useRef(false);
  const [outcome, setOutcome] = useState<Outcome>({ kind: 'working' });
  const managedSignIn = services.managedSignIn ?? null;
  const organizationSlug = services.config.organizationSlug ?? null;

  useEffect(() => {
    // One answer, one exchange: an effect that runs twice must not spend the code twice.
    if (started.current) return;
    started.current = true;
    const callbackUrl = window.location.href;
    window.history.replaceState(window.history.state, '', window.location.pathname);
    if (!managedSignIn) {
      setOutcome(describe(null));
      return;
    }
    void (async () => {
      try {
        const { tokens, returnTo } = await managedSignIn.complete(callbackUrl);
        const session: Session = {
          token: tokens.bearerToken,
          expiresAt: tokens.expiresAt,
          accountId: null,
          refreshToken: tokens.refreshToken,
        };
        // Stored first so the requests below carry the token; cleared again if they fail.
        await services.sessionStore.save(session);
        let isStaff: boolean;
        try {
          if (organizationSlug) {
            const body = { organizationSlug };
            await api.post('/accounts/register', {
              body,
              intent: api.intentTracker().current({ body }),
            });
          }
          const { principal } = await api.get('/me');
          session.accountId = principal.accountId;
          isStaff = principal.kind === 'staff';
        } catch (error) {
          await services.sessionStore.clear();
          throw error;
        }
        if (!isStaff) {
          await services.sessionStore.clear();
          setOutcome(NO_STAFF_ACCESS);
          return;
        }
        await signIn(session);
        navigate(returnTo, { replace: true });
      } catch (error) {
        setOutcome(describe(error));
      }
    })();
  }, [api, managedSignIn, navigate, organizationSlug, services.sessionStore, signIn]);

  const back = () => navigate('/sign-in', { replace: true });
  // The provider still remembers this person: its session ends first, where it can be ended.
  const switchAccount = async () => {
    if (!(await managedSignIn?.signOut())) back();
  };

  return (
    <SignInFrame title={outcome.kind === 'working' ? 'Signing you in' : 'Not signed in'}>
      {outcome.kind === 'working' ? (
        <StateView variant="loading" label="your sign-in" />
      ) : (
        <div className="signin-return">
          {outcome.kind === 'error' ? (
            <StateView variant="error" error={outcome.error} />
          ) : (
            <StateView
              variant="unavailable"
              title={outcome.title}
              description={outcome.description}
            />
          )}
          {outcome.kind === 'failed' && outcome.verified ? (
            <Button variant="secondary" onClick={() => void switchAccount()}>
              Sign in with another account
            </Button>
          ) : (
            <Button variant="secondary" onClick={back}>
              Back to sign-in
            </Button>
          )}
        </div>
      )}
    </SignInFrame>
  );
}
