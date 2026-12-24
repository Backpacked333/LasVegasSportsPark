/**
 * Staff sign-in on this site's own page (§4.13, §4.14; DEC-018, pending; `VITE_SIGN_IN_PAGE=own`):
 * the forms every person signs in with (`account/AccountSteps`), and then what every staff sign-in
 * ends with (`finish-sign-in.tsx`). The password goes from the form to the sign-in service and is
 * kept nowhere.
 */
import { useState } from 'react';
import { useLocation } from 'react-router';
import { AccountSteps } from '../../account/AccountSteps';
import { useApp } from '../../providers/AppProviders';
import { tokensOf, type DirectSignIn } from '../../session/direct-sign-in';
import { safeReturnPath } from '../../session/managed-sign-in';
import {
  describeSignInProblem,
  SignInOutcomeView,
  useFinishSignIn,
  type SignInOutcome,
} from './finish-sign-in';

export function DirectSignInPanel({
  directSignIn,
  returnTo,
}: {
  directSignIn: DirectSignIn;
  /** Where to continue afterwards; the page that sent the person here when left out. */
  returnTo?: string;
}) {
  const { online } = useApp();
  const location = useLocation();
  const finish = useFinishSignIn();
  const [outcome, setOutcome] = useState<SignInOutcome | null>(null);
  const from = (location.state as { from?: string } | null)?.from;
  if (outcome) {
    const back = () => setOutcome(null);
    return <SignInOutcomeView outcome={outcome} onBack={back} onOtherAccount={back} />;
  }
  return (
    <AccountSteps
      accounts={directSignIn.accounts}
      online={online}
      onSignedIn={async (session) => {
        setOutcome({ kind: 'working' });
        try {
          await finish(tokensOf(session), returnTo ?? safeReturnPath(from));
        } catch (error) {
          setOutcome(describeSignInProblem(error));
        }
      }}
    />
  );
}
