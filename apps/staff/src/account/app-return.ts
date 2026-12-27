/**
 * Which apps this site's sign-in page answers, and where it may send a person with the answer
 * (§4.14; DEC-018, pending). A one-time code goes along, so both are lists of our own: the client
 * ids of this build (`VITE_AUTH_APP_CLIENT_IDS`) and the customer app's one return address.
 */
import { APP_SCHEME } from '@sportspark/api-client';
import { AccountError, type AccountService, type AccountSession } from './account-service';

/** `SIGN_IN_REDIRECT_URI` of the customer app (apps/mobile/src/session/managed-sign-in.ts). */
export const APP_RETURN_ADDRESS = `${APP_SCHEME}://sign-in`;

/** The app's return address itself, or that address with the answer behind its `?`. */
export const isAppReturn = (address: string): boolean =>
  address === APP_RETURN_ADDRESS || address.startsWith(`${APP_RETURN_ADDRESS}?`);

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
  ownClientIds: readonly string[],
): Promise<string> {
  const request = await accounts.readAppRequest(session, requestId);
  if (!isAppReturn(request.returnTo)) throw new AppNotOursError();
  if (request.kind === 'approved') return request.returnTo;
  if (!ownClientIds.includes(request.clientId)) throw new AppNotOursError();
  const { returnTo } = await accounts.approveAppRequest(session, requestId);
  if (!isAppReturn(returnTo)) throw new AccountError('unexpected');
  return returnTo;
}
