/**
 * SCR-C-39 verified link landing: the safe deep-link destinations (§4.13, SPK-UX-001 "Verified
 * links into relevant activities and operations"). Which links count as verified, and on which
 * domains, is DEC-061 (Technical lead/operator): only the app scheme exists today, and a scheme
 * link is not proof of origin. So every link is untrusted input: it is parsed against a closed list
 * of destinations, ids must be UUIDs, and a link never performs an action by itself. The person
 * always sees the target and confirms (an invitation is accepted only by pressing Accept).
 *
 * Link format (engineering proposal, not a policy value): `sportspark://link?to=<target>&...`.
 */

/** The app scheme from app.config.ts. */
export const APP_SCHEME = 'sportspark';
/** The one in-app route every external link is sent to (src/screens/link/LinkLandingScreen). */
export const LINK_LANDING_PATH = '/link';
/** The route the identity provider's return address (`sportspark://sign-in`) maps to. */
export const SIGN_IN_RETURN_PATH = '/sign-in';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Invitation and claim tokens are 16 to 512 characters (`Token` in packages/contracts). */
const TOKEN = /^[A-Za-z0-9_\-.~]{16,512}$/;

export function isUuid(value: unknown): value is string {
  return typeof value === 'string' && UUID.test(value);
}

export function isLinkToken(value: unknown): value is string {
  return typeof value === 'string' && TOKEN.test(value);
}

/** Where a validated link may lead. Nothing outside this list is ever opened from a link. */
export type LinkTarget =
  /** SCR-C-17: a guardian, caregiver or pickup-delegate invitation (SPK-IAM-004). */
  | { to: 'invitation'; id: string; token: string }
  /** SCR-C-17: a team invitation (SPK-CAP-001). */
  | { to: 'team-invitation'; id: string; token: string }
  /** SCR-C-17: the open invitations of the signed-in person (no token, nothing is answered). */
  | { to: 'invitations' }
  /** SCR-C-01: a claim of a participant record entered at the desk (SPK-IAM-002). */
  | { to: 'claim'; token: string }
  /** An asynchronous outcome, shown in its current state (`GET /v1/operations/{id}`). */
  | { to: 'operation'; id: string }
  /** An activity's page (handoff 3d "Share"). */
  | { to: 'activity'; id: string }
  /** A waitlist entry and its offer (handoff 2e; the push "A place opened for Maya"). */
  | { to: 'waitlist'; id: string }
  | { to: 'inbox' }
  | { to: 'account' }
  | { to: 'family' }
  | { to: 'preferences' };

export type LinkResolution =
  | { kind: 'target'; target: LinkTarget }
  /** Incomplete or damaged: a required part is missing or has the wrong form. */
  | { kind: 'malformed' }
  /** A destination this app does not open from links (or not yet). */
  | { kind: 'unsupported' };

type Params = Record<string, string | string[] | undefined>;

function single(params: Params, name: string): string | undefined {
  const value = params[name];
  if (Array.isArray(value)) return value.length === 1 ? value[0] : undefined;
  return value;
}

/** Validates the landing's query parameters. Unknown extra parameters are ignored, never used. */
export function resolveLinkParams(params: Params): LinkResolution {
  const to = single(params, 'to');
  if (to === undefined || to === '') {
    return single(params, 'problem') === 'unsupported'
      ? { kind: 'unsupported' }
      : { kind: 'malformed' };
  }
  const id = single(params, 'id');
  const token = single(params, 'token');
  switch (to) {
    case 'invitation':
    case 'team-invitation':
      return isUuid(id) && isLinkToken(token)
        ? { kind: 'target', target: { to, id: id.toLowerCase(), token } }
        : { kind: 'malformed' };
    case 'claim':
      return isLinkToken(token) ? { kind: 'target', target: { to, token } } : { kind: 'malformed' };
    case 'operation':
    case 'activity':
    case 'waitlist':
      return isUuid(id)
        ? { kind: 'target', target: { to, id: id.toLowerCase() } }
        : { kind: 'malformed' };
    case 'invitations':
    case 'inbox':
    case 'account':
    case 'family':
    case 'preferences':
      return { kind: 'target', target: { to } };
    default:
      return { kind: 'unsupported' };
  }
}

/** The shareable link for a target (invitations sent from SCR-C-31). */
export function buildAppLink(target: LinkTarget): string {
  const query = new URLSearchParams({ to: target.to });
  if ('id' in target) query.set('id', target.id);
  if ('token' in target) query.set('token', target.token);
  return `${APP_SCHEME}://link?${query.toString()}`;
}

/**
 * Splits any URI `scheme:rest` into its parts (`sportspark://x`, `sportspark:/x`, `sportspark:x`
 * alike); `null` when the input has no scheme.
 */
function splitScheme(url: string): { scheme: string; rest: string } | null {
  const m = /^([a-z][a-z0-9+.-]*):(.*)$/is.exec(url);
  if (!m) return null;
  return { scheme: (m[1] as string).toLowerCase(), rest: m[2] as string };
}

/** The in-app path a URL names, or `null` when it names none this app accepts. */
function pathOf(
  rest: string,
  scheme: string,
  options: { development: boolean; verifiedHosts: readonly string[] },
): string | null {
  if (scheme === 'exp' || scheme === 'exps') {
    // Development server URLs: exp://host:port/--/path?query
    const marker = rest.indexOf('/--/');
    return marker === -1 ? '/' : rest.slice(marker + 3);
  }
  if (scheme === 'http' || scheme === 'https') {
    if (!rest.startsWith('//')) return null;
    const authority = rest.slice(2);
    const end = authority.search(/[/?#]/);
    const host = (end === -1 ? authority : authority.slice(0, end)).toLowerCase();
    // Development builds open links from the development server; release builds only from the
    // verified-link domains, which are none until DEC-061 is decided.
    if (!options.development && !options.verifiedHosts.includes(host)) return null;
    const after = end === -1 ? '' : authority.slice(end);
    return after.startsWith('/') ? after : `/${after}`;
  }
  // Custom scheme: sportspark://link?x, sportspark:///link?x, sportspark:/link?x and
  // sportspark:link?x all name the path "/link?x".
  return `/${rest.replace(/^\/+/, '')}`;
}

export interface SafeSystemPathOptions {
  development: boolean;
  /**
   * Hosts whose `https` links count as verified (universal links / app links). Pending DEC-061
   * (Technical lead/operator): empty, so a release build opens no web link.
   */
  verifiedHosts?: readonly string[];
}

const UNSUPPORTED = `${LINK_LANDING_PATH}?problem=unsupported`;

/**
 * The landing for a pasted invitation link, or `null` for any other text. An invitation is emailed
 * as a link; where the email app does not open it, the person pastes it where a code is asked for,
 * and it goes the way a tapped link goes: shown first, answered only on its own screen.
 */
export function pastedInvitationPath(input: string): string | null {
  const text = input.trim();
  if (!text.toLowerCase().startsWith(`${APP_SCHEME}:`)) return null;
  const path = safeSystemPath(text, { development: false });
  const params = Object.fromEntries(new URLSearchParams(path.split('?', 2)[1] ?? ''));
  const resolved = resolveLinkParams(params);
  if (resolved.kind !== 'target') return null;
  return resolved.target.to === 'invitation' || resolved.target.to === 'team-invitation'
    ? path
    : null;
}

/**
 * `+native-intent` `redirectSystemPath` (§4.13 "Safe deep-link destinations"): every URL the
 * operating system hands the app is rewritten to Home or to the link landing, which validates it.
 * No other route opens from outside the app, whatever the URL's form: any scheme (with or without
 * `//`) goes through the same closed list. Only a bare path starting with `/` is left to the router
 * (it comes from in-app or test navigation; the router's unknown-path screen is "Link not
 * available"); any other input lands on "Link not available".
 *
 * Proposed default pending DEC-061: the safe external destinations are Home and the link landing.
 * Development server URLs (`exp://`, `http://`) are accepted only in development builds, and
 * `https://` links in release builds only from configured verified hosts (none yet).
 */
export function safeSystemPath(path: string, options: SafeSystemPathOptions): string {
  const input = path.trim();
  const parts = splitScheme(input);
  if (!parts) return input.startsWith('/') && !input.startsWith('//') ? input : UNSUPPORTED;
  const allowedSchemes = new Set([APP_SCHEME, 'https']);
  if (options.development) {
    allowedSchemes.add('exp');
    allowedSchemes.add('exps');
    allowedSchemes.add('http');
  }
  if (!allowedSchemes.has(parts.scheme)) return UNSUPPORTED;
  const inApp = pathOf(parts.rest, parts.scheme, {
    development: options.development,
    verifiedHosts: (options.verifiedHosts ?? []).map((h) => h.toLowerCase()),
  });
  if (inApp === null) return UNSUPPORTED;
  const [rawRoute = '/', query] = (inApp.split('#', 1)[0] ?? '').split('?', 2);
  const normalized = rawRoute.replace(/\/+$/, '') || '/';
  if (normalized === '/') return '/';
  if (normalized === LINK_LANDING_PATH) {
    return query ? `${LINK_LANDING_PATH}?${query}` : LINK_LANDING_PATH;
  }
  // The identity provider's return address (`session/managed-sign-in.ts`). The sign-in browser
  // hands the full address to the sign-in in progress; the router is given the sign-in screen
  // only, so the code and state in the query never reach a route or a screen.
  if (parts.scheme === APP_SCHEME && normalized === SIGN_IN_RETURN_PATH) return SIGN_IN_RETURN_PATH;
  return UNSUPPORTED;
}
