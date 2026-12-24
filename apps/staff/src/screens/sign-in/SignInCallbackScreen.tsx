/**
 * Where the identity provider returns the person (§4.13, §4.14; DEC-018; SPK-IAM-002). The code in
 * the address is exchanged once for a bearer token; what follows is the same for every sign-in
 * (`finish-sign-in.tsx`): a person with a staff role continues to the page they first asked for, and
 * signing in never ends in a page that only says no.
 *
 * The code and state are removed from the address bar before anything else, so they are not left
 * in the browser history of a shared desk device.
 *
 * States (SPK-UX-008): processing; recovery required (the answer did not belong to a sign-in
 * started here, was refused, or the provider was unreachable: start again); permission restriction
 * (the identity is verified but has no account here, in a build that registers none: said plainly,
 * nothing is kept in this browser, and the person can sign in as someone else).
 */
import { useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router';
import { useApp } from '../../providers/AppProviders';
import {
  describeSignInProblem,
  SignInOutcomeView,
  useFinishSignIn,
  type SignInOutcome,
} from './finish-sign-in';
import { SignInFrame } from './SignInFrame';

export function SignInCallbackScreen() {
  const { services } = useApp();
  const navigate = useNavigate();
  const finish = useFinishSignIn();
  const started = useRef(false);
  const [outcome, setOutcome] = useState<SignInOutcome>({ kind: 'working' });
  const managedSignIn = services.managedSignIn ?? null;

  useEffect(() => {
    // One answer, one exchange: an effect that runs twice must not spend the code twice.
    if (started.current) return;
    started.current = true;
    const callbackUrl = window.location.href;
    window.history.replaceState(window.history.state, '', window.location.pathname);
    if (!managedSignIn) {
      setOutcome(describeSignInProblem(null));
      return;
    }
    void (async () => {
      try {
        const { tokens, returnTo } = await managedSignIn.complete(callbackUrl);
        await finish(tokens, returnTo);
      } catch (error) {
        setOutcome(describeSignInProblem(error));
      }
    })();
  }, [finish, managedSignIn]);

  const back = () => navigate('/sign-in', { replace: true });
  // The provider still remembers this person: its session ends first, where it can be ended.
  const switchAccount = async () => {
    if (!(await managedSignIn?.signOut())) back();
  };

  return (
    <SignInFrame title={outcome.kind === 'working' ? 'Signing you in' : 'Not signed in'}>
      <SignInOutcomeView
        outcome={outcome}
        onBack={back}
        onOtherAccount={() => void switchAccount()}
      />
    </SignInFrame>
  );
}
