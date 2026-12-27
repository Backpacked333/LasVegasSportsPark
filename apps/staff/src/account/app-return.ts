/**
 * Which apps this site's sign-in page answers, and where it may send a person with the answer
 * (§4.14; DEC-018, pending). A one-time code goes along, so both are ours to say: this build
 * names each app's client id with the one address its answers go to (`VITE_AUTH_APP_CLIENT_IDS`).
 */
import { APP_SCHEME } from '@sportspark/api-client';
import { AccountError, type AccountService, type AccountSession } from './account-service';

/** One of our apps at the provider, and the one address its answers go to. */
export interface OwnApp {
  clientId: string;
  returnTo: string;
}

/** `SIGN_IN_REDIRECT_URI` of the customer app (apps/mobile/src/session/managed-sign-in.ts). */
export const APP_RETURN_ADDRESS = `${APP_SCHEME}://sign-in`;

/**
 * Reads `VITE_AUTH_APP_CLIENT_IDS`: the phone app by its client id alone, the app in a browser with
 * its address behind an "=" (`<client id>=https://play.example.org/sign-in`), comma between them.
 */
export function readOwnApps(value: string | undefined): OwnApp[] {
  return (value ?? '')
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean)
    .map((entry) => {
      const at = entry.indexOf('=');
      return at < 0
        ? { clientId: entry, returnTo: APP_RETURN_ADDRESS }
        : { clientId: entry.slice(0, at).trim(), returnTo: entry.slice(at + 1).trim() };
    });
}

/** An app's return address itself, or that address with the answer behind its `?`. */
const isReturnOf = (app: OwnApp, address: string): boolean =>
  address === app.returnTo || address.startsWith(`${app.returnTo}?`);

/** An id as the provider makes them; anything else never came from it. */
export function appRequestId(search: string): string | null {
  const id = new URLSearchParams(search).get('authorization_id');
  return id && /^[A-Za-z0-9_-]{8,200}$/.test(id) ? id : null;
}

/** Another app asks, or the answer would go somewhere else: nothing is approved. */
export class AppNotOursError extends Error {
  constructor() {
    super('The app that asks for this sign-in is not one of ours.');
    this.name = 'AppNotOursError';
  }
}

/**
 * Approves the waiting request when it is one of our apps', and gives the address that carries the
 * answer back. The provider takes an approval once: a second one is refused as ended.
 */
export async function approveOwnApp(
  accounts: AccountService,
  session: AccountSession,
  requestId: string,
  ownApps: readonly OwnApp[],
): Promise<string> {
  const request = await accounts.readAppRequest(session, requestId);
  if (request.kind === 'approved') {
    // The provider names no app here, so the address has to be one of ours.
    if (!ownApps.some((app) => isReturnOf(app, request.returnTo))) throw new AppNotOursError();
    return request.returnTo;
  }
  // One app's answer never goes to the other's address.
  const app = ownApps.find((own) => own.clientId === request.clientId);
  if (!app || !isReturnOf(app, request.returnTo)) throw new AppNotOursError();
  const { returnTo } = await accounts.approveAppRequest(session, requestId);
  if (!isReturnOf(app, returnTo)) throw new AccountError('unexpected');
  return returnTo;
}
