/**
 * Session storage port (spec §4.13: "Store session secrets using appropriate platform-backed
 * secure storage"). The client reads the bearer token from an injected store on every request; it
 * never keeps its own copy. The mobile app implements this with expo-secure-store, the staff
 * dashboard with session-scoped browser storage, and tests with `MemorySessionStore`.
 */

export interface Session {
  /** Bearer token. Never logged, never put in a URL. */
  token: string;
  /** ISO timestamp when the token stops being accepted, when the issuer states it. */
  expiresAt: string | null;
  /** The login account the token belongs to (an id, never a name). */
  accountId: string | null;
  /**
   * The identity provider's refresh token, when managed sign-in issued one (`oidc.ts`). As secret
   * as the bearer token: kept only in the session store, never logged, never put in a URL.
   */
  refreshToken?: string | null;
  /**
   * The session is renewed without a refresh token in here: the app in a browser never sees it, the
   * API keeps it in a cookie no script can read (ADR-010).
   */
  renewable?: boolean;
}

export interface SessionStore {
  load(): Promise<Session | null>;
  save(session: Session): Promise<void>;
  clear(): Promise<void>;
}

export class MemorySessionStore implements SessionStore {
  private session: Session | null;

  constructor(initial: Session | null = null) {
    this.session = initial;
  }

  async load(): Promise<Session | null> {
    return this.session;
  }

  async save(session: Session): Promise<void> {
    this.session = session;
  }

  async clear(): Promise<void> {
    this.session = null;
  }
}

/**
 * True for a session that should have been renewed by now and was not: its token has run out, and
 * the store would have replaced it (or cleared it) had the identity provider answered. The API can
 * only answer such a token with "sign in again", which would end a session that is still good.
 */
export function awaitsRenewal(session: Session, now: Date): boolean {
  if (!(session.refreshToken || session.renewable) || !session.expiresAt) return false;
  const expires = Date.parse(session.expiresAt);
  return !Number.isNaN(expires) && expires <= now.getTime();
}

/** Validates a stored value read back from storage; corrupt values count as no session. */
export function parseStoredSession(raw: string | null): Session | null {
  if (!raw) return null;
  try {
    const value = JSON.parse(raw) as Partial<Session>;
    if (typeof value.token !== 'string' || value.token.length === 0) return null;
    return {
      token: value.token,
      expiresAt: typeof value.expiresAt === 'string' ? value.expiresAt : null,
      accountId: typeof value.accountId === 'string' ? value.accountId : null,
      ...(typeof value.refreshToken === 'string' && value.refreshToken.length > 0
        ? { refreshToken: value.refreshToken }
        : {}),
    };
  } catch {
    return null;
  }
}
