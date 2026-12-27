/**
 * Links into the customer app (SCR-C-39, §4.13), written the same way by both apps. With a link
 * host they are web addresses, which every message app makes tappable and which open the app, or
 * its page for people without the app; without one they use the app's own scheme, which only works
 * where the app is installed.
 *
 * A one-time code goes after the `#`: a browser never sends that part to a server, so the code
 * reaches no access log (§4.14). The app reads both forms (apps/mobile/src/links/link-targets.ts).
 */

/** The customer app's own scheme (apps/mobile/app.config.ts). */
export const APP_SCHEME = 'sportspark';
/** The one path of the link host that belongs to the customer app. */
export const APP_LINK_PATH = '/link';

export interface AppLinkTarget {
  /** A destination the app knows, e.g. `invitation`. */
  to: string;
  id?: string;
  /** The one-time code of an invitation or claim. */
  token?: string;
}

function partsOf(target: AppLinkTarget): { query: string; secret: string } {
  const query = new URLSearchParams({ to: target.to });
  if (target.id) query.set('id', target.id);
  const secret = target.token ? new URLSearchParams({ token: target.token }).toString() : '';
  return { query: query.toString(), secret };
}

/** The part of a web link after the host. */
export function appLinkPath(target: AppLinkTarget): string {
  const { query, secret } = partsOf(target);
  // With the closing slash the address names a folder, so any web server finds its page.
  return `${APP_LINK_PATH}/?${query}${secret ? `#${secret}` : ''}`;
}

export function appLink(target: AppLinkTarget, host?: string | null): string {
  if (host) return `https://${host}${appLinkPath(target)}`;
  const { query, secret } = partsOf(target);
  return `${APP_SCHEME}://link?${query}${secret ? `&${secret}` : ''}`;
}
