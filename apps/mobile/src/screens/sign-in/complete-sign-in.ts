/**
 * The last part of every managed sign-in, on a phone and in a browser (SCR-C-01, SCR-C-02;
 * SPK-IAM-002, §4.13, §4.14): once the identity service has verified the person, the app finds their
 * login account or registers one (`POST /v1/accounts/register`, which gives no access) and reads
 * `GET /v1/me` before the session starts, so the first screen already knows whether the account has
 * a record. If the API does not take the session, nothing is kept.
 */
import {
  ApiError,
  OidcError,
  type ApiResponse,
  type Schema,
  type Session,
} from '@sportspark/api-client';
import { useCallback } from 'react';
import { useApp } from '../../providers/AppProviders';

export type SignInProblem = { kind: 'message'; text: string } | { kind: 'api'; error: ApiError };

const NOTHING_CHANGED = 'Nothing was changed. Try again.';

export function describeSignInProblem(error: unknown): SignInProblem {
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

/** Starts the session of a verified person and answers whose account it is. */
export function useCompleteSignIn(): (verified: Session) => Promise<Schema<'Me'>> {
  const { services, api, signIn } = useApp();
  const organizationSlug = services.config.organizationSlug ?? null;
  return useCallback(
    async (verified) => {
      const session = { ...verified };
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
      return me.data;
    },
    [api, organizationSlug, services.sessionStore, signIn],
  );
}
