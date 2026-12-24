/**
 * The last part of every staff sign-in, whichever way the person proved who they are (§4.13, §4.14;
 * SPK-IAM-002; DEC-018): the session is stored, the login account is found (or, where the build
 * names an organization, registered: `POST /v1/accounts/register`, which gives no access), and the
 * person continues where they belong. A role that counts only with the second step leads to that
 * step first; an account without a staff role leads to `/accept-invitation` (SPK-IAM-004).
 *
 * If the API does not take the session, nothing is kept in this browser.
 */
import { ApiError, OidcError, type OidcTokens, type Session } from '@sportspark/api-client';
import { useCallback } from 'react';
import { useNavigate } from 'react-router';
import { useApp } from '../../providers/AppProviders';
import { SECOND_STEP_PATH } from '../../session/paths';
import { ACCEPT_INVITATION_PATH } from '../../session/pending-invitation';
import { Button } from '../../ui/Button';
import { StateView } from '../../ui/StateView';

export function useFinishSignIn(): (tokens: OidcTokens, returnTo: string) => Promise<void> {
  const { services, api, signIn } = useApp();
  const navigate = useNavigate();
  const organizationSlug = services.config.organizationSlug ?? null;
  return useCallback(
    async (tokens, returnTo) => {
      const session: Session = {
        token: tokens.bearerToken,
        expiresAt: tokens.expiresAt,
        accountId: null,
        refreshToken: tokens.refreshToken,
      };
      // Stored first so the requests below carry the token; cleared again if they fail.
      await services.sessionStore.save(session);
      let next: string;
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
        if (principal.secondStepRequired) next = SECOND_STEP_PATH;
        else next = principal.kind === 'staff' ? returnTo : ACCEPT_INVITATION_PATH;
      } catch (error) {
        await services.sessionStore.clear();
        void services.directSignIn?.end(session);
        throw error;
      }
      await signIn(session);
      navigate(next, { replace: true, state: next === SECOND_STEP_PATH ? { from: returnTo } : {} });
    },
    [api, navigate, organizationSlug, services.directSignIn, services.sessionStore, signIn],
  );
}

export type SignInOutcome =
  | { kind: 'working' }
  /** `verified`: the provider signed this person in, so trying again would sign in the same one. */
  | { kind: 'failed'; title: string; description: string; verified?: boolean }
  | { kind: 'error'; error: ApiError };

const START_AGAIN = 'Start again from the sign-in page. Nothing was changed.';

export function describeSignInProblem(error: unknown): SignInOutcome {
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

export function SignInOutcomeView({
  outcome,
  onBack,
  onOtherAccount,
}: {
  outcome: SignInOutcome;
  onBack: () => void;
  onOtherAccount: () => void;
}) {
  if (outcome.kind === 'working') return <StateView variant="loading" label="your sign-in" />;
  return (
    <div className="signin-return">
      {outcome.kind === 'error' ? (
        <StateView variant="error" error={outcome.error} />
      ) : (
        <StateView variant="unavailable" title={outcome.title} description={outcome.description} />
      )}
      {outcome.kind === 'failed' && outcome.verified ? (
        <Button variant="secondary" onClick={onOtherAccount}>
          Sign in with another account
        </Button>
      ) : (
        <Button variant="secondary" onClick={onBack}>
          Back to sign-in
        </Button>
      )}
    </div>
  );
}
