/**
 * The second step of a staff sign-in (§4.14 multifactor authentication for privileged staff;
 * SPK-IAM-001; which roles need it is DEC-091, pending: the API's `AUTH_SECOND_STEP_ROLES`). The
 * API holds such a role back until the session proves the step, so this page is where the person
 * proves it, and never a page that only says no. Whoever has no such role never sees it.
 *
 * - An authenticator app is set up: enter its code.
 * - None yet: set one up, with a picture to scan or a key to type, and enter its first code.
 * - A provider with its own pages asks for the step there: sign in there again.
 * - The phone is lost: an administrator resets the step at the sign-in service
 *   (docs/runbooks/first-run-setup.md). This site cannot, and must not hold the key that could.
 *
 * States (SPK-UX-008): loading; ready; processing; offline; refused; not reached, with "Try again".
 */
import type { Session } from '@sportspark/api-client';
import { useCallback, useEffect, useState, type FormEvent, type ReactNode } from 'react';
import { Navigate, useLocation, useNavigate } from 'react-router';
import type { AccountSession } from '../../account/account-service';
import {
  AuthenticatorCodeForm,
  accountWords,
  StepProblem,
  useStepRequest,
} from '../../account/AccountSteps';
import { authenticatorUri, typedKey } from '../../account/authenticator-key';
import { useApiQuery } from '../../api/useApiQuery';
import { DEFAULT_PARK_NAME } from '../../config/config';
import { useApp } from '../../providers/AppProviders';
import { accountSessionOf, type DirectSignIn } from '../../session/direct-sign-in';
import { safeReturnPath } from '../../session/managed-sign-in';
import { Button } from '../../ui/Button';
import { QrCode } from '../../ui/QrCode';
import { StateView } from '../../ui/StateView';
import { ManagedSignInPanel } from './ManagedSignInPanel';
import { SignInFrame } from './SignInFrame';

export function SecondStepScreen() {
  const { session, services, signOut } = useApp();
  const location = useLocation();
  const from = safeReturnPath((location.state as { from?: unknown } | null)?.from);
  const me = useApiQuery({ path: '/me', enabled: session.status === 'signed_in' });
  let body: ReactNode;
  if (session.status === 'signed_out') {
    return <Navigate to="/sign-in" replace state={session.left ? {} : { from }} />;
  }
  if (session.status === 'loading' || !session.session) {
    body = <StateView variant="loading" label="your session" />;
  } else if (!me.data) {
    body = me.error ? (
      <StateView variant="error" error={me.error} onRetry={() => void me.refetch()} />
    ) : (
      <StateView variant="loading" label="your account" />
    );
  } else if (!me.data.principal.secondStepRequired) {
    return <Navigate to={from} replace />;
  } else if (services.directSignIn) {
    body = (
      <OwnSecondStep
        directSignIn={services.directSignIn}
        accountId={me.data.principal.accountId}
        returnTo={from}
      />
    );
  } else if (services.managedSignIn) {
    body = (
      <>
        <p className="signin-intro">
          Sign in again, and enter the code from your authenticator app when you are asked for it.
        </p>
        <ManagedSignInPanel managedSignIn={services.managedSignIn} returnTo={from} />
      </>
    );
  } else {
    body = (
      <p className="signin-intro">This sign-in cannot ask for a code. Sign in with another one.</p>
    );
  }
  return (
    <SignInFrame title="One more step">
      <p className="signin-intro">
        Your role can reach money, records or access for the whole park, so it opens only with a
        code from an app on your phone as well as your password.
      </p>
      {body}
      <Button variant="secondary" onClick={() => void signOut()}>
        Sign in with another account
      </Button>
    </SignInFrame>
  );
}

type Stage =
  | { name: 'loading' }
  | { name: 'failed'; words: string }
  | { name: 'code'; session: AccountSession; id: string }
  | { name: 'set_up'; session: AccountSession }
  | { name: 'scan'; session: AccountSession; id: string; secret: string };

function OwnSecondStep({
  directSignIn,
  accountId,
  returnTo,
}: {
  directSignIn: DirectSignIn;
  accountId: string | null;
  returnTo: string;
}) {
  const { services, online, signIn } = useApp();
  const navigate = useNavigate();
  const { accounts } = directSignIn;
  const [stage, setStage] = useState<Stage>({ name: 'loading' });
  const [attempt, setAttempt] = useState(0);
  const { sessionStore } = services;

  useEffect(() => {
    let active = true;
    setStage({ name: 'loading' });
    void (async () => {
      try {
        const held = await sessionStore.load();
        if (!held) return;
        const session = await accounts.current(accountSessionOf(held));
        if (!active) return;
        setStage(
          session.authenticatorId
            ? { name: 'code', session, id: session.authenticatorId }
            : { name: 'set_up', session },
        );
      } catch (error) {
        if (active) setStage({ name: 'failed', words: accountWords(error) });
      }
    })();
    return () => {
      active = false;
    };
  }, [accounts, sessionStore, attempt]);

  /** The checked session replaces the one without the step; nothing read before is kept. */
  const done = useCallback(
    async (checked: AccountSession) => {
      const session: Session = {
        token: checked.accessToken,
        expiresAt: checked.expiresAt,
        accountId,
        refreshToken: checked.refreshToken,
      };
      await signIn(session);
      navigate(returnTo, { replace: true });
    },
    [accountId, navigate, returnTo, signIn],
  );

  if (stage.name === 'loading') return <StateView variant="loading" label="your second step" />;
  if (stage.name === 'failed') {
    return (
      <div className="signin-return">
        <p className="error-text" role="alert">
          {stage.words}
        </p>
        <Button onClick={() => setAttempt((n) => n + 1)} disabled={!online}>
          Try again
        </Button>
      </div>
    );
  }
  if (stage.name === 'code') {
    return (
      <>
        <AuthenticatorCodeForm
          accounts={accounts}
          online={online}
          session={stage.session}
          id={stage.id}
          intro="Enter the 6 digits your authenticator app shows for this account."
          onChecked={done}
        />
        <LostPhone />
      </>
    );
  }
  if (stage.name === 'set_up') {
    return (
      <SetUp
        online={online}
        begin={() => accounts.beginAuthenticator(stage.session)}
        onBegun={(key) => setStage({ name: 'scan', session: stage.session, ...key })}
      />
    );
  }
  return (
    <>
      <AuthenticatorKey
        uri={authenticatorUri(
          services.config.parkName ?? DEFAULT_PARK_NAME,
          stage.session.email,
          stage.secret,
        )}
        secret={stage.secret}
      />
      <AuthenticatorCodeForm
        accounts={accounts}
        online={online}
        session={stage.session}
        id={stage.id}
        intro="Then enter the 6 digits the app shows for it. From now on you are asked for them when you sign in."
        submitLabel="Finish"
        onChecked={done}
      />
    </>
  );
}

function SetUp({
  online,
  begin,
  onBegun,
}: {
  online: boolean;
  begin: () => Promise<{ id: string; secret: string }>;
  onBegun: (key: { id: string; secret: string }) => void;
}) {
  const { busy, problem, run } = useStepRequest();
  const submit = (event: FormEvent) => {
    event.preventDefault();
    void run(async () => onBegun(await begin()));
  };
  return (
    <form
      className="form signin-form account-form"
      onSubmit={submit}
      aria-label="Set up the second step"
    >
      <p>
        You need an authenticator app on your phone. Many password managers have one built in, and
        the app store of your phone has free ones. Have it ready, then go on.
      </p>
      <Button type="submit" busy={busy} disabled={!online}>
        Set up my authenticator app
      </Button>
      <StepProblem online={online} problem={problem} />
    </form>
  );
}

function AuthenticatorKey({ uri, secret }: { uri: string; secret: string }) {
  const [copied, setCopied] = useState<string | null>(null);
  const copy = () => {
    const failed = () => setCopied('Could not copy. Select the key above instead.');
    const clipboard = typeof navigator !== 'undefined' ? navigator.clipboard : undefined;
    if (!clipboard) return failed();
    void clipboard.writeText(secret).then(() => setCopied('Copied.'), failed);
  };
  return (
    <div className="account-key">
      <p>In the app, add an account and scan this picture.</p>
      <QrCode value={uri} label="Picture to scan with your authenticator app" />
      <p>No camera, or the app is on this device? Enter this key in the app instead.</p>
      <p className="account-key-text">
        <code data-testid="authenticator-key">{typedKey(secret)}</code>
      </p>
      <Button variant="secondary" onClick={copy}>
        Copy the key
      </Button>
      <p className="caption" role="status">
        {copied ?? 'Whoever has this key can make your codes. Do not send it to anyone.'}
      </p>
    </div>
  );
}

function LostPhone() {
  return (
    <details className="account-lost">
      <summary>Lost your phone, or a new one?</summary>
      <p>
        Codes come from the app on the phone you set it up with. Without it, speak to an
        administrator of the park: they reset your second step. Then sign in with your password and
        set it up again.
      </p>
    </details>
  );
}
