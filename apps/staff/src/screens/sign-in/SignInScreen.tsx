/**
 * Staff sign-in (§4.13, §4.14 MFA for privileged staff). A build that names an identity provider
 * (`VITE_AUTH_ISSUER`) signs people in on the provider's page (`ManagedSignInPanel`) or, for a
 * provider that has none, on this one (`DirectSignInPanel`, `VITE_SIGN_IN_PAGE=own`). Which
 * provider that is remains DEC-018 (Technical lead/account owners), so a build that names none
 * says that sign-in is not connected. Development builds also offer the development sign-in, which
 * production bundles do not contain.
 *
 * The page around the card is `SignInFrame`, shared with the return page (`SignInCallbackScreen`).
 */
import { Suspense } from 'react';
import { Link, useLocation } from 'react-router';
import { DemoRolePicker } from '../../demo';
import { DevSignIn } from '../../dev';
import { useApp } from '../../providers/AppProviders';
import { ACCEPT_INVITATION_PATH } from '../../session/pending-invitation';
import { Icon } from '../../ui/Icon';
import { StateView } from '../../ui/StateView';
import { DirectSignInPanel } from './DirectSignInPanel';
import { ManagedSignInPanel } from './ManagedSignInPanel';
import { SignInFrame } from './SignInFrame';

export function SignInScreen() {
  const location = useLocation();
  const expired = (location.state as { expired?: boolean } | null)?.expired === true;
  const { services } = useApp();
  const managedSignIn = services.managedSignIn ?? null;
  const directSignIn = services.directSignIn ?? null;
  const named = managedSignIn !== null || directSignIn !== null;
  return (
    <SignInFrame title="Sportspark staff">
      <p className="signin-intro">
        For park staff, coaches and officials. Sign in to open your workspace.
      </p>
      {expired ? (
        <p role="status" className="signin-expired">
          <Icon name="schedule" size={18} />
          Your session ended. Sign in again.
        </p>
      ) : null}
      {DemoRolePicker ? (
        <Suspense fallback={<StateView variant="loading" label="demo roles" />}>
          <DemoRolePicker />
        </Suspense>
      ) : directSignIn ? (
        <DirectSignInPanel directSignIn={directSignIn} />
      ) : managedSignIn ? (
        <ManagedSignInPanel managedSignIn={managedSignIn} />
      ) : null}
      {DemoRolePicker ? null : DevSignIn ? (
        <Suspense fallback={<StateView variant="loading" label="sign-in" />}>
          <DevSignIn />
        </Suspense>
      ) : named ? null : (
        <StateView
          variant="not-set-up"
          title="Staff sign-in is not connected"
          today="Nobody can sign in on this site yet. Ask whoever runs the system to connect it."
          decisions={['DEC-018']}
        />
      )}
      {named && !DemoRolePicker ? (
        <p className="caption">
          New here? <Link to={ACCEPT_INVITATION_PATH}>Open your staff invitation</Link>
        </p>
      ) : null}
    </SignInFrame>
  );
}
