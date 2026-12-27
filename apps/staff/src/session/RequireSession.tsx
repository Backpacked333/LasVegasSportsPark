/**
 * Routes inside the shell need a session; otherwise the sign-in page (§4.13 session expiry), which
 * leads back here unless the person signed out: the next one at the desk is somebody else. An
 * account that holds no staff role has nothing to open here (every read would be refused), so it
 * goes to the page where a staff invitation is accepted (SPK-IAM-004, §4.14). An account whose
 * staff role counts only after the second step goes to the page for that. Until `GET /v1/me`
 * answers, or when it cannot, the screen itself says what is known.
 */
import type { ReactNode } from 'react';
import { Navigate, useLocation } from 'react-router';
import { useApiQuery } from '../api/useApiQuery';
import { useApp } from '../providers/AppProviders';
import { StateView } from '../ui/StateView';
import { SECOND_STEP_PATH } from './paths';
import { ACCEPT_INVITATION_PATH } from './pending-invitation';

export function RequireSession({ children }: { children: ReactNode }) {
  const { session } = useApp();
  const location = useLocation();
  const me = useApiQuery({ path: '/me', enabled: session.status === 'signed_in' });
  if (session.status === 'loading') return <StateView variant="loading" label="your session" />;
  const here = `${location.pathname}${location.search}`;
  if (session.status === 'signed_out') {
    const from = session.left ? undefined : here;
    return <Navigate to="/sign-in" replace state={{ from, expired: session.expired }} />;
  }
  if (me.data?.principal.secondStepRequired) {
    return <Navigate to={SECOND_STEP_PATH} replace state={{ from: here }} />;
  }
  if (me.data && me.data.principal.kind !== 'staff') {
    return <Navigate to={ACCEPT_INVITATION_PATH} replace />;
  }
  return <>{children}</>;
}
