/**
 * Signing in from a browser (ADR-010; SPK-UX-001 as PA-23 proposes, §4.13, §4.14; DEC-018): a visit
 * to the sign-in service's own page and back to `/sign-in`, in the same tab. A window on top would
 * be blocked by some browsers and lost by others.
 *
 * What proves that the answer belongs to this attempt (state, verifier, nonce), where the person was
 * and the link secrets they had opened wait in the tab's `sessionStorage` for that one attempt. They
 * are taken out before anything else happens on the way back, and the address loses the code.
 */
import {
  OidcError,
  beginAuthorization,
  discoverOidc,
  isPendingAuthorization,
  readAuthorizationCode,
  type OidcConfig,
  type OidcPlatform,
  type Session,
} from '@sportspark/api-client';
import type { AuthConfig } from '../../config/app-config';
import { linkSecretsAfterVisit, linkSecretsForVisit } from '../../links/link-secrets';
import type { BrowserSession } from './browser-session';

export const SIGN_IN_PATH = '/sign-in';
export const ATTEMPT_STORAGE_KEY = 'sportspark.sign-in-attempt';

/** Where the browser is, and how it goes somewhere else. */
export interface BrowserPage {
  href(): string;
  origin(): string;
  /** Leaves this page for another one. */
  visit(url: string): void;
  /** Changes the address without a visit and without a step in the history. */
  rename(path: string): void;
  /** The tab's own storage, or null where the browser refuses it. */
  storage(): Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> | null;
  keepsCookies(): boolean;
  /** Calls `shown` when the browser brings back this very page, as it was left ("Back"). */
  onShownAgain(shown: () => void): () => void;
}

export interface BrowserSignIn {
  /** The page was opened by the sign-in service's answer. */
  isReturn(): boolean;
  /** Leaves for the sign-in page. `returnTo` is the address to come back to afterwards. */
  begin(options: { keepSignedIn: boolean; returnTo: string | null }): Promise<void>;
  /** Finishes the attempt this page was opened with. */
  finish(): Promise<{ session: Session; returnTo: string }>;
  /** False where the browser takes no cookies: the session then ends with the page. */
  keepsCookies(): boolean;
  /** The person came back from the sign-in page without signing in. */
  onShownAgain(shown: () => void): () => void;
}

/**
 * An address inside the app, never another site's. The sign-in screens themselves and a link's
 * landing, whose address holds a secret, are not places to come back to.
 */
export function returnAddress(value: unknown): string | null {
  if (typeof value !== 'string' || !/^\/(?![/\\])[^\\\s]*$/u.test(value)) return null;
  return /^\/(sign-in|link|onboarding|recovery)(?![a-z0-9-])/u.test(value) ? null : value;
}

export function createBrowserSignIn(
  auth: AuthConfig,
  env: { platform: OidcPlatform; page: BrowserPage; session: BrowserSession },
): BrowserSignIn {
  const { page, platform, session } = env;
  const config: OidcConfig = { ...auth, redirectUri: `${page.origin()}${SIGN_IN_PATH}` };

  function takeAttempt(): Record<string, unknown> | null {
    try {
      const raw = page.storage()?.getItem(ATTEMPT_STORAGE_KEY) ?? null;
      page.storage()?.removeItem(ATTEMPT_STORAGE_KEY);
      const value: unknown = raw === null ? null : JSON.parse(raw);
      return value && typeof value === 'object' ? (value as Record<string, unknown>) : null;
    } catch {
      return null;
    }
  }

  const isReturn = () => {
    const { pathname, searchParams } = new URL(page.href());
    return (
      pathname === SIGN_IN_PATH && ['state', 'code', 'error'].some((name) => searchParams.has(name))
    );
  };
  // Back without an answer: the attempt is over, and the links it kept are this page's again.
  if (!isReturn()) linkSecretsAfterVisit(takeAttempt()?.['links']);

  return {
    isReturn,
    async begin({ keepSignedIn, returnTo }) {
      const endpoints = await discoverOidc(config, platform);
      // The sign-in service may still remember the last person at this computer (§4.14).
      const { url, pending } = await beginAuthorization(config, endpoints, platform, {
        prompt: 'login',
      });
      const storage = page.storage();
      if (!storage) {
        throw new OidcError('response_mismatch', 'This browser keeps nothing for this site.');
      }
      storage.setItem(
        ATTEMPT_STORAGE_KEY,
        JSON.stringify({ pending, keepSignedIn, returnTo, links: linkSecretsForVisit() }),
      );
      page.visit(url);
    },
    async finish() {
      const answer = page.href();
      const attempt = takeAttempt();
      page.rename(SIGN_IN_PATH);
      try {
        const pending = attempt?.['pending'];
        if (!isPendingAuthorization(pending)) {
          throw new OidcError('response_mismatch', 'No sign-in was started in this tab.');
        }
        return {
          session: await session.start({
            code: readAuthorizationCode(pending, answer),
            codeVerifier: pending.codeVerifier,
            nonce: pending.nonce,
            keepSignedIn: attempt?.['keepSignedIn'] === true,
          }),
          returnTo: returnAddress(attempt?.['returnTo']) ?? '/',
        };
      } finally {
        // After the page has found out who was signed in, which drops what belongs to nobody.
        linkSecretsAfterVisit(attempt?.['links']);
      }
    },
    keepsCookies: () => page.keepsCookies(),
    onShownAgain: (shown) => page.onShownAgain(shown),
  };
}
