/**
 * Link secrets in memory only (§4.13, §4.14). An invitation or claim token arrives in a link and
 * is the recipient's proof; the link landing moves it here and navigates to the target screen with
 * opaque ids only, so the secret is not kept in navigation state or a route URL, never written to
 * storage and never logged. Restarting the app forgets it: the person opens the link again.
 *
 * A held secret belongs to whoever was signed in when its link arrived (§4.13 session expiry and
 * recovery; R3-SECURITY-07). `AppProviders` reports every session change before any screen sees
 * the new session, through `linkSecretsFollowSession` (load, sign-in, sign-out) and
 * `linkSecretsSessionExpired` (the API rejected the session):
 *
 * - signing out drops every secret held for the account, as the query cache is dropped;
 * - an expired session is not a sign-out: nothing is offered while nobody is signed in, but the
 *   secrets of the account whose session ended wait for it, so the same account signing in again
 *   comes back to the invitation or claim it opened (§6.2 "Expired session", NA-04
 *   "re-authentication returns the person to where they were");
 * - signing in as another account (or as a session that does not name its account) drops the
 *   previous account's secrets, also those kept through an expiry;
 * - a link opened while nobody is signed in (or before the stored session has loaded) is kept for
 *   the account that signs in next, which is how "open the link, then sign in" works.
 *
 * In a browser signing in is a visit to another page, and memory ends with this one. For that one
 * attempt the secrets wait in the tab's own storage with the owner they had, and leave it as soon as
 * the person is back (`linkSecretsForVisit`, `linkSecretsAfterVisit`; ADR-010).
 *
 * So the next person to sign in on a shared device is never offered the previous person's claim or
 * invitation code. Reads return only the secrets of the account signed in now (or, while nobody
 * is, the ones opened since), and `useLinkSecret` reads again when that changes.
 */
export type LinkSecretKind = 'invitation' | 'team-invitation' | 'claim';

/** Whom the held secrets belong to: an account, or `null` while nobody is signed in. */
export type LinkSecretOwner = string | null;

interface HeldSecret {
  token: string;
  owner: LinkSecretOwner;
}

const secrets = new Map<string, HeldSecret>();
const listeners = new Set<() => void>();
let currentOwner: LinkSecretOwner = null;
/** `currentOwner` is an account the session named, not a stand-in for an unnamed session. */
let currentOwnerNamed = false;
let unnamedSessions = 0;

function keyOf(kind: LinkSecretKind, id?: string): string {
  return id ? `${kind}:${id}` : kind;
}

function setOwner(next: LinkSecretOwner, named: boolean): void {
  currentOwnerNamed = next !== null && named;
  if (next === currentOwner) return;
  currentOwner = next;
  for (const listener of listeners) listener();
}

export function holdLinkSecret(kind: LinkSecretKind, token: string, id?: string): void {
  secrets.set(keyOf(kind, id), { token, owner: currentOwner });
}

export function readLinkSecret(kind: LinkSecretKind, id?: string): string | null {
  const held = secrets.get(keyOf(kind, id));
  return held && held.owner === currentOwner ? held.token : null;
}

/** Called once the API confirmed the outcome; a used token is not kept. */
export function forgetLinkSecret(kind: LinkSecretKind, id?: string): void {
  secrets.delete(keyOf(kind, id));
}

/**
 * Forgets the secret only while it is still `expectedToken`: a newer link opened while the command
 * that made the old one unnecessary was running is kept.
 */
export function forgetLinkSecretIfUnchanged(
  kind: LinkSecretKind,
  expectedToken: string,
  id?: string,
): void {
  if (readLinkSecret(kind, id) === expectedToken) forgetLinkSecret(kind, id);
}

/**
 * The session changed: `null` when nobody is signed in now (signed out, or no stored session),
 * otherwise the signed-in session. Secrets of any other account are dropped, including those kept
 * through an expiry for an account other than this one; secrets opened while nobody was signed in
 * pass to the account signing in.
 */
export function linkSecretsFollowSession(session: { accountId: string | null } | null): void {
  // A session that does not name its account cannot be told apart from another one: it gets an
  // owner of its own, so nothing held before it carries over (fail closed).
  const named = session !== null && session.accountId !== null;
  const next: LinkSecretOwner =
    session === null ? null : (session.accountId ?? `unnamed-session-${++unnamedSessions}`);
  for (const [key, held] of secrets) {
    if (held.owner === null) {
      if (next !== null) held.owner = next;
    } else if (held.owner !== next) {
      secrets.delete(key);
    }
  }
  setOwner(next, named);
}

/**
 * The API rejected the session (AUTHENTICATION_REQUIRED: expired or revoked, §4.13). Nothing is
 * offered while nobody is signed in, but the secrets of the account whose session ended are kept
 * for it: when the same account signs in again (`linkSecretsFollowSession` with its id) they are
 * offered again, so re-authentication returns the person to the invitation or claim they opened
 * (§6.2 "Expired session", NA-04). Another account signing in, a session that does not name its
 * account, or a sign-out drops them. An unnamed session could never be recognised again, so its
 * secrets are dropped now.
 */
export function linkSecretsSessionExpired(): void {
  if (currentOwner !== null && !currentOwnerNamed) {
    for (const [key, held] of secrets) if (held.owner === currentOwner) secrets.delete(key);
  }
  setOwner(null, false);
}

/** What is held, as text for the tab's storage while the person is on the sign-in page (ADR-010). */
export function linkSecretsForVisit(): string {
  return JSON.stringify([...secrets].map(([key, { token, owner }]) => [key, token, owner]));
}

/** Takes back what `linkSecretsForVisit` wrote. Anything else is ignored; a newer link wins. */
export function linkSecretsAfterVisit(value: unknown): void {
  let held: unknown;
  try {
    held = JSON.parse(String(value));
  } catch {
    return;
  }
  if (!Array.isArray(held)) return;
  for (const entry of held) {
    const [key, token, owner] = Array.isArray(entry) ? (entry as unknown[]) : [];
    if (typeof key !== 'string' || typeof token !== 'string' || secrets.has(key)) continue;
    if (owner === null || typeof owner === 'string') secrets.set(key, { token, owner });
  }
}

/** The owner reads are answered for now (for `useLinkSecret`). */
export function linkSecretOwner(): LinkSecretOwner {
  return currentOwner;
}

/** Notifies `listener` whenever the owner changes; returns the unsubscribe. */
export function subscribeLinkSecretOwner(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Test isolation: nothing held, nobody signed in. */
export function clearLinkSecrets(): void {
  secrets.clear();
  setOwner(null, false);
}
