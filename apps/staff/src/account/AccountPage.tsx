/**
 * The facility's own sign-in page (§4.13, §4.14; SPK-IAM-001; DEC-018, pending), for the customer
 * app: the app opens the identity provider in the phone's browser, and a provider without pages of
 * its own sends the person here (`/sign-in/provider?authorization_id=…`). They sign in, or make an
 * account, and go straight back to the app. It is loaded on its own (`main.tsx`): nothing of the
 * staff site comes with it, and it reads nothing of a staff session.
 *
 * - Only our own apps are approved, without asking; any other app is refused (`app-return.ts`).
 * - The page keeps no session: it lives in memory, and is ended at the service as soon as the app
 *   has its answer, so the next person with this phone or browser is asked to sign in again.
 * - The request in the address is good for one approval and a few minutes. When it has ended, the
 *   person is told that their account is fine and to start again from the app.
 *
 * States (SPK-UX-008): ready (`AccountSteps`); processing; returning, with a button for a browser
 * that does not open the app by itself; ended; refused; not reached, with "Try again".
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import type { ConnectivitySource } from '../connectivity/sources';
import { Button } from '../ui/Button';
import { Icon } from '../ui/Icon';
import { StateView } from '../ui/StateView';
import { accountErrorCode, type AccountService, type AccountSession } from './account-service';
import { AccountSteps, accountWords } from './AccountSteps';
import {
  APP_RETURN_ADDRESS,
  AppNotOursError,
  appRequestId,
  approveOwnApp,
  type OwnApp,
} from './app-return';
import './account.css';

export interface AccountPageProps {
  parkName: string;
  /** `null`: this build's people sign in on the provider's own page. */
  accounts: AccountService | null;
  ownApps: readonly OwnApp[];
  /** The query part of the address the page was opened with. */
  search: string;
  connectivity: ConnectivitySource;
  /** Leaves the page for the app. */
  leave: (address: string) => void;
}

type Stage =
  | { name: 'forms' }
  | { name: 'finishing' }
  | { name: 'returning'; address: string }
  | { name: 'ended' }
  | { name: 'refused' }
  | { name: 'failed'; session: AccountSession; words: string };

export function AccountPage(props: AccountPageProps) {
  const { parkName, accounts, search } = props;
  const requestId = appRequestId(search);
  return (
    <div className="account-page">
      <header>
        <p className="account-park">
          <Icon name="sports_soccer" size={24} filled />
          {parkName}
        </p>
      </header>
      <main id="main" className="account-card">
        {accounts && requestId ? (
          <AppSignIn {...props} accounts={accounts} requestId={requestId} />
        ) : (
          <>
            <h1 className="account-title">Open this page from the app</h1>
            <p>
              This page signs you in to the {parkName} app. Open the app and press Sign in: it
              brings you here.
            </p>
          </>
        )}
      </main>
    </div>
  );
}

function AppSignIn({
  parkName,
  accounts,
  ownApps,
  requestId,
  connectivity,
  leave,
}: AccountPageProps & { accounts: AccountService; requestId: string }) {
  const [stage, setStage] = useState<Stage>({ name: 'forms' });
  const [online, setOnline] = useState(() => connectivity.current());
  useEffect(() => connectivity.subscribe(setOnline), [connectivity]);

  const finish = useCallback(
    async (session: AccountSession) => {
      setStage({ name: 'finishing' });
      let address: string;
      try {
        address = await approveOwnApp(accounts, session, requestId, ownApps);
      } catch (error) {
        const code = accountErrorCode(error);
        const refused = error instanceof AppNotOursError;
        if (refused || code === 'request_ended' || code === 'session_ended') {
          await accounts.signOut(session).catch(() => undefined);
          setStage(refused ? { name: 'refused' } : { name: 'ended' });
        } else {
          setStage({ name: 'failed', session, words: accountWords(error) });
        }
        return;
      }
      // Before the app opens: a phone may stop the page the moment it is left.
      await accounts.signOut(session).catch(() => undefined);
      setStage({ name: 'returning', address });
      leave(address);
    },
    [accounts, ownApps, leave, requestId],
  );

  if (stage.name === 'forms') {
    return (
      <AccountSteps
        accounts={accounts}
        online={online}
        onSignedIn={finish}
        heading="h1"
        intro={<p>Sign in to the {parkName} app.</p>}
      />
    );
  }
  if (stage.name === 'finishing') return <StateView variant="loading" label="your sign-in" />;
  if (stage.name === 'returning') {
    return (
      <Told title="You are signed in">
        <p>The app opens now. If it does not, press the button.</p>
        <a className="button button-primary" href={stage.address}>
          Back to the app
        </a>
      </Told>
    );
  }
  if (stage.name === 'ended') {
    // An ended request does not say which app asked, so each of ours has its way back.
    const inBrowser = ownApps.find((app) => app.returnTo !== APP_RETURN_ADDRESS);
    return (
      <Told title="Start again from the app">
        <p>
          Your account is fine, but the app waited too long for this sign-in. Go back to the app,
          press “Continue to sign-in”, and enter your email address and password.
        </p>
        <a className="button button-primary" href={APP_RETURN_ADDRESS}>
          Back to the app
        </a>
        {inBrowser && (
          <a className="button button-secondary" href={inBrowser.returnTo}>
            Back to the app in the browser
          </a>
        )}
      </Told>
    );
  }
  if (stage.name === 'refused') {
    return (
      <Told title="This app is not ours">
        <p>
          Something other than the {parkName} app asked for this sign-in. It got nothing. Close this
          page and sign in from the app.
        </p>
      </Told>
    );
  }
  const { session, words } = stage;
  return (
    <Told title="Not finished yet">
      <p role="alert" className="error-text">
        {words}
      </p>
      <Button onClick={() => void finish(session)} disabled={!online}>
        Try again
      </Button>
    </Told>
  );
}

/** What happened, read out as soon as it shows. */
function Told({ title, children }: { title: string; children: React.ReactNode }) {
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => heading.current?.focus(), []);
  return (
    <>
      <h1 className="account-title" ref={heading} tabIndex={-1}>
        {title}
      </h1>
      {children}
    </>
  );
}
