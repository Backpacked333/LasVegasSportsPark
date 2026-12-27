/**
 * What the browser session asks of the sign-in service (ADR-010, §5.2; DEC-018 leaves the service
 * open). The three endings are kept apart because they mean different things to a family (§4.12):
 * - `granted`: the service gave tokens;
 * - `refused`: it said no (a spent code, an ended session), so the person signs in again;
 * - `unavailable`: it gave no usable answer, so nothing is known and nobody is signed out.
 */
export interface GrantedTokens {
  accessToken: string;
  expiresAt: Date | null;
  /** Null when the service gives none: the session then ends with the access token. */
  refreshToken: string | null;
}

export type SignInOutcome =
  { kind: 'granted'; tokens: GrantedTokens } | { kind: 'refused' } | { kind: 'unavailable' };

export interface WebSignInProviderPort {
  /** Exchanges the code of a sign-in the browser app started (RFC 6749 §4.1.3, RFC 7636). */
  exchange(request: { code: string; codeVerifier: string; nonce: string }): Promise<SignInOutcome>;
  /** RFC 6749 §6. A service may accept each refresh token once. */
  renew(refreshToken: string): Promise<SignInOutcome>;
  /** Ends the session at the service where it can (RFC 7009). False when that is not certain. */
  revoke(refreshToken: string): Promise<boolean>;
}

export const WEB_SIGN_IN_PROVIDER = Symbol('WEB_SIGN_IN_PROVIDER');
