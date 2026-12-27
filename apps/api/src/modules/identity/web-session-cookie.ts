import type { CookieOptions } from 'express';

/**
 * The cookie of a family's browser session (ADR-010, ADR-015, §4.14). `__Host-`: a browser accepts
 * the name only over an encrypted connection, from this address itself and for all of it. Without
 * that, any other address under the facility's domain could put its own session here, and a family
 * would work in a stranger's account.
 */
export const WEB_SESSION_COOKIE = '__Host-sportspark-session';

export interface WebSessionCookie {
  refreshToken: string;
  keepSignedIn: boolean;
}

/**
 * Without a `Domain` no other address receives it. The name asks for `Path=/`, so every request to
 * this address carries it: only the three routes read it, and the proxy hands it to no other.
 */
export function webSessionCookieOptions(stayDays: number | null): CookieOptions {
  return {
    httpOnly: true,
    secure: true,
    sameSite: 'strict',
    path: '/',
    ...(stayDays === null ? {} : { maxAge: stayDays * 86_400_000 }),
  };
}

/** The refresh token, and whether the person asked to stay signed in, which a renewal repeats. */
export function webSessionCookieValue(session: WebSessionCookie): string {
  return `${session.keepSignedIn ? 'stay' : 'visit'}.${session.refreshToken}`;
}

/**
 * Reads the cookie from a request. Null when it is missing or malformed, and when there are two of
 * the name, which no browser sends: nothing says which of them is ours.
 */
export function readWebSessionCookie(header: string | undefined): WebSessionCookie | null {
  const values = (header ?? '')
    .split(';')
    .map((pair) => pair.trim())
    .filter((pair) => pair.startsWith(`${WEB_SESSION_COOKIE}=`))
    .map((pair) => pair.slice(WEB_SESSION_COOKIE.length + 1));
  if (values.length !== 1) return null;
  let value: string;
  try {
    value = decodeURIComponent(values[0] as string);
  } catch {
    return null;
  }
  const match = /^(stay|visit)\.(.+)$/su.exec(value);
  return match ? { keepSignedIn: match[1] === 'stay', refreshToken: match[2] as string } : null;
}
