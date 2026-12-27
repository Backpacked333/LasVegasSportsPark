/**
 * What the app remembers about the person who uses it, in memory only: a typed name, the choices of
 * a registration (§4.13, §4.14). It belongs to one account. `AppProviders` reports every change of
 * the session: signing out forgets it, and so does another account signing in. A session that only
 * expired keeps it, for the same person who signs in again at the same step (NA-04).
 */
const forgetting = new Set<() => void>();
let owner: string | null = null;

/** `forget` runs when the person using the app is no longer the one it is about. */
export function forgetWithPerson(forget: () => void): void {
  forgetting.add(forget);
}

/** The session changed; `null` when nobody is signed in now. An expiry is not reported. */
export function personalMemoryFollowsSession(session: { accountId: string | null } | null): void {
  const next = session?.accountId ?? null;
  // What was chosen before anybody signed in belongs to whoever signs in first.
  if (next === null || (owner !== null && owner !== next)) {
    for (const forget of forgetting) forget();
  }
  owner = next;
}
