/**
 * Entry of the facility's own sign-in page (`AccountPage`): its services and its theme. It follows
 * the phone's light or dark setting; whoever chose a theme on this site keeps it. Failures no code
 * caught are reported with the path only: an address here names a request, and what a person types
 * is never part of a report (§4.14).
 */
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { readConfig } from '../config/config';
import { browserConnectivity } from '../connectivity/sources';
import {
  apiCrashReporter,
  consoleCrashReporter,
  installGlobalCrashHandlers,
} from '../providers/crash-report';
import { browserPreferences, memoryPreferences } from '../providers/preferences';
import { ACCOUNT_PAGE_PATH } from '../session/paths';
import { ThemeProvider, THEME_STORAGE_KEY } from '../theme/ThemeProvider';
import { ErrorBoundary } from '../ui/ErrorBoundary';
import { AccountPage } from './AccountPage';
import { createGotrueAccountService } from './gotrue-account-service';
import '@fontsource-variable/archivo/wdth.css';
import '../ui/styles.css';

export function startAccountPage(root: HTMLElement): void {
  const config = readConfig();
  const now = () => new Date();
  const reporter = import.meta.env.PROD ? apiCrashReporter(config) : consoleCrashReporter;
  installGlobalCrashHandlers(window, reporter, now);
  const parkName = config.parkName ?? '';
  document.title = `Sign in · ${parkName}`;

  const dark =
    browserPreferences().get(THEME_STORAGE_KEY) === 'legends' ||
    window.matchMedia?.('(prefers-color-scheme: dark)').matches;
  const theme = memoryPreferences(dark ? { [THEME_STORAGE_KEY]: 'legends' } : {});
  const own = config.ownSignIn;

  createRoot(root).render(
    <StrictMode>
      <ThemeProvider store={theme}>
        <ErrorBoundary
          reporter={reporter}
          now={now}
          path={ACCOUNT_PAGE_PATH}
          fallback={
            <main className="account-page" role="alert">
              <h1 className="account-title">Something went wrong on this page</h1>
              <p>Go back to the {parkName} app and start the sign-in again.</p>
            </main>
          }
        >
          <AccountPage
            parkName={parkName}
            accounts={
              own ? createGotrueAccountService({ url: own.issuer, key: own.publicKey }) : null
            }
            appClientIds={own?.appClientIds ?? []}
            search={window.location.search}
            connectivity={browserConnectivity}
            leave={(address) => window.location.assign(address)}
          />
        </ErrorBoundary>
      </ThemeProvider>
    </StrictMode>,
  );
}
