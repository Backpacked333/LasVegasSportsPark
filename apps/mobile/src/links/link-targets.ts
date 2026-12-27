/**
 * SCR-C-39 verified link landing: the safe deep-link destinations (§4.13, SPK-UX-001 "Verified
 * links into relevant activities and operations"). The hosts whose links count as verified come
 * from the build (`verifiedLinkHosts`, DEC-061), and even a verified link does not prove who wrote
 * it. So every link is untrusted input: it is parsed against a closed list of destinations, ids
 * must be UUIDs, and a link never performs an action by itself. The person always sees the target
 * and confirms (an invitation is accepted only by pressing Accept).
 *
 * Two forms name the same thing (`appLink` in @sportspark/api-client writes both):
 * `https://<link host>/link/?to=<target>&id=<id>#token=<code>` and
 * `sportspark://link?to=<target>&id=<id>&token=<code>`.
 */
import { appLink, APP_SCHEME } from '@sportspark/api-client';

/** The one in-app route every external link is sent to (src/screens/link/LinkLandingScreen). */
export const LINK_LANDING_PATH = '/link';
/** The route the identity provider's return address (`sportspark://sign-in`) maps to. */
export const SIGN_IN_RETURN_PATH = '/sign-in';
/** The way back from the payment provider's page (`sportspark://payment-return`). */
const PAYMENT_RETURN_PATH = '/payment-return';
/** Where that address leads when nothing waits for it: the account's payments. */
export const PAYMENTS_PATH = '/payments';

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

/**
 * The landing's parameters in a browser, where nothing rewrote the address on the way in: the code
 * after the `#` (which the router names `#`) joins the query, as `safeSystemPath` does on a phone.
 */
export function withFragment({ '#': fragment, ...params }: Params): Params {
  const secret = typeof fragment === 'string' ? SECRET.exec(fragment)?.[1] : undefined;
  return secret && params['token'] === undefined ? { ...params, token: secret } : params;
}

/** The shareable link for a target: a web address where the build has a link host. */
export function buildAppLink(target: LinkTarget, linkHost?: string | null): string {
  return appLink(target, linkHost);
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
  options: { anyHost: boolean; verifiedHosts: readonly string[] },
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
    // build's link hosts (DEC-061).
    if (!options.anyHost && !options.verifiedHosts.includes(host)) return null;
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
   * Hosts whose `https` links count as verified (universal links / app links, DEC-061). A build
   * that names none opens no web link.
   */
  verifiedHosts?: readonly string[];
  /** The person pasted the link themselves: its address is not what makes it safe. */
  pasted?: boolean;
}

/** The one-time code after the `#` of a web link; anything else there is dropped. */
const SECRET = /(?:^|&)token=([A-Za-z0-9_\-.~]{16,512})(?=&|$)/;

const UNSUPPORTED = `${LINK_LANDING_PATH}?problem=unsupported`;

/**
 * `+native-intent` `redirectSystemPath` (§4.13 "Safe deep-link destinations"): every URL the
 * operating system hands the app is rewritten to Home or to the link landing, which validates it.
 * The code after the `#` of a web link moves into the landing's query, where the landing expects it
 * and takes it out again.
 * No other route opens from outside the app, whatever the URL's form: any scheme (with or without
 * `//`) goes through the same closed list. Only a bare path starting with `/` is left to the router
 * (it comes from in-app or test navigation; the router's unknown-path screen is "Link not
 * available"); any other input lands on "Link not available".
 *
 * The safe external destinations are Home and the link landing. Development server URLs (`exp://`,
 * `http://`) are accepted only in development builds, and `https://` links in release builds only
 * from the build's link hosts.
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
    anyHost: options.development || options.pasted === true,
    verifiedHosts: (options.verifiedHosts ?? []).map((h) => h.toLowerCase()),
  });
  if (inApp === null) return UNSUPPORTED;
  const hash = inApp.indexOf('#');
  const secret = hash === -1 ? undefined : SECRET.exec(inApp.slice(hash + 1))?.[1];
  const [rawRoute = '/', query] = (hash === -1 ? inApp : inApp.slice(0, hash)).split('?', 2);
  const normalized = rawRoute.replace(/\/+$/, '') || '/';
  if (normalized === '/') return '/';
  if (normalized === LINK_LANDING_PATH) {
    // A code already in the query wins: a link says one thing once.
    const code = secret && !/(?:^|&)token=/.test(query ?? '') ? `token=${secret}` : '';
    const landing = [query, code].filter(Boolean).join('&');
    return landing ? `${LINK_LANDING_PATH}?${landing}` : LINK_LANDING_PATH;
  }
  // The identity provider's return address (`session/managed-sign-in.ts`). The sign-in browser
  // hands the full address to the sign-in in progress; the router is given the sign-in screen
  // only, so the code and state in the query never reach a route or a screen.
  if (parts.scheme === APP_SCHEME && normalized === SIGN_IN_RETURN_PATH) return SIGN_IN_RETURN_PATH;
  // The way back from the card page (`features/money/cards/card-entry.ts`) proves nothing about a
  // payment (§4.11), so whatever the address says is dropped and the account's payments open.
  if (parts.scheme === APP_SCHEME && normalized === PAYMENT_RETURN_PATH) return PAYMENTS_PATH;
  return UNSUPPORTED;
}

/** Links in a text: our own scheme and web addresses, up to the next space or quote. */
const LINKS_IN_TEXT = /(?:https?|sportspark):[^\s<>"'“”‘’]+/gi;

/**
 * "Have a link?" (SCR-C-17): the link in whatever the person pasted, which may be the whole message
 * it came in. The same closed list applies as to a link that opened the app; where the address
 * points does not matter, since only the target and code are read from it and the API judges those.
 * `malformed` when the text holds no link at all.
 */
export function readPastedLink(text: string): LinkResolution {
  let found: LinkResolution = { kind: 'malformed' };
  for (const [link] of text.matchAll(LINKS_IN_TEXT)) {
    // A sentence may end right after the link.
    const path = safeSystemPath(link.replace(/[.,;:!?)\]]+$/, ''), {
      development: false,
      pasted: true,
    });
    const query = new URLSearchParams(path.split('?')[1] ?? '');
    const params: Params = {};
    query.forEach((value, name) => {
      params[name] = value;
    });
    const resolution = resolveLinkParams(params);
    if (resolution.kind === 'target') return resolution;
    found = resolution;
  }
  return found;
}

/**
 * The landing for an invitation link pasted where a claim code is asked for, or `null` for any
 * other text. An invitation is emailed or shared as a link; where the phone does not open it, the
 * person pastes it, and it goes the way a tapped link goes: shown first, answered only on its own
 * screen.
 */
export function pastedInvitationPath(input: string): string | null {
  const found = readPastedLink(input);
  if (found.kind !== 'target') return null;
  const { target } = found;
  if (target.to !== 'invitation' && target.to !== 'team-invitation') return null;
  return `${LINK_LANDING_PATH}?to=${target.to}&id=${target.id}&token=${encodeURIComponent(target.token)}`;
}
