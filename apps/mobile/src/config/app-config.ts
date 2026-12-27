/**
 * Runtime configuration read from the Expo app config (`app.config.ts` `extra`), spec §4.13.
 * Nothing here is a policy value: the stale-data threshold is pending DEC-032/DEC-033 and stays
 * `null` until configured.
 */
import Constants from 'expo-constants';
import { Platform } from 'react-native';

export interface AppConfig {
  /** API origin plus `/v1`. */
  apiBaseUrl: string;
  /** This build's version, sent in the client identification header. */
  appVersion: string;
  platform: 'ios' | 'android' | 'web';
  /** Age after which shown data counts as stale; `null` while DEC-032/DEC-033 are pending. */
  staleDataThresholdMs: number | null;
  /**
   * Organization slug whose public catalog Discover shows to a signed-out visitor (deployment
   * setting, SCR-C-07). Signed-in customers browse their own organization; unset means signed-out
   * discovery asks the visitor to sign in.
   */
  organizationSlug?: string | null;
  /**
   * Placement fields approved for collection (SCR-C-10, SPK-PLACE-001). Pending DEC-051 (Product
   * and operations; Operator/privacy owner): `null` until configured, and the screen then shows
   * the pending state instead of inventing a field list.
   */
  placementFields?: readonly string[] | null;
  /**
   * How customers reach the facility for help (SCR-C-38). Facility facts, not app defaults:
   * unset until the operator configures them (support coverage is DEC-015).
   */
  supportContact?: SupportContact | null;
  /**
   * The operator's privacy notice and terms (§4.14), as this build names them. A document without
   * an address is not in the list, so no empty link is ever shown.
   */
  documents?: readonly DocumentLink[];
  /**
   * Hosts whose `https` links open the app as verified links (SCR-C-39, DEC-061): the operator's,
   * from the build. Empty in a build that names none, which then opens no web link.
   */
  verifiedLinkHosts?: readonly string[];
  /** The host of the links this app shares; `null` shares `sportspark://` links instead. */
  linkHost?: string | null;
  /**
   * The app's page in this phone's store: "Update the app" (SPK-AT-027), and in a browser the offer
   * of the app after a registration. `null` when the build names none, and on a computer.
   */
  storeUrl?: string | null;
  /**
   * The Expo project whose notices this build can receive on this phone (SPK-COMM-001); `null`:
   * this build cannot, and the app never asks for permission.
   */
  pushProjectId?: string | null;
  /**
   * `real` (the default) or `demo`. Demo mode (src/demo) exists in development builds only:
   * a release bundle contains no demo code whatever this says.
   */
  appMode?: 'real' | 'demo';
  /** Demo mode: seeded demo accounts by seed subject (`dev-parent` -> account UUID). */
  demoAccounts?: Readonly<Record<string, string>>;
  /** Unset (`null`): no managed sign-in in this build; the sign-in screen says so (DEC-018). */
  auth?: AuthConfig | null;
}

/**
 * Managed sign-in (§4.13, §4.14; DEC-018): the identity provider this build signs in at. Public
 * identifiers, not secrets. Which provider it is stays a recorded decision.
 */
export interface AuthConfig {
  issuer: string;
  clientId: string;
  audience?: string;
  scope?: string;
  bearer?: 'access_token' | 'id_token';
}

/** The configured identity provider, or null when the build names none. */
export function readAuthConfig(value: unknown): AuthConfig | null {
  if (!value || typeof value !== 'object') return null;
  const v = value as Record<string, unknown>;
  const issuer = text(v.issuer);
  const clientId = text(v.clientId);
  if (!issuer || !clientId) return null;
  const audience = text(v.audience);
  const scope = text(v.scope);
  return {
    issuer,
    clientId,
    ...(audience ? { audience } : {}),
    ...(scope ? { scope } : {}),
    ...(v.bearer === 'id_token' ? { bearer: 'id_token' as const } : {}),
  };
}

export interface SupportContact {
  phone: string | null;
  email: string | null;
  /** Free text, e.g. the desk's opening hours, exactly as configured. */
  hours: string | null;
}

/** A document people read before they agree to it. */
export interface DocumentLink {
  document: 'privacy' | 'terms';
  url: string;
}

interface Extra {
  apiBaseUrl?: unknown;
  staleDataThresholdMinutes?: unknown;
  organizationSlug?: unknown;
  placementFields?: unknown;
  supportContact?: unknown;
  documents?: unknown;
  verifiedLinkHosts?: unknown;
  appMode?: unknown;
  demoAccounts?: unknown;
  auth?: unknown;
  environment?: unknown;
  linkHost?: unknown;
  storeUrls?: unknown;
  push?: unknown;
  eas?: unknown;
}

/**
 * The API when the build names none: the browser app's own address (ADR-012), or this computer for a
 * development build; anything else says what is wrong.
 */
export function readApiBaseUrl(value: unknown, environment: unknown): string {
  if (typeof value === 'string' && value.length > 0) return value;
  if (environment === 'browser') return `${globalThis.location.origin}/v1`;
  if (environment === undefined || environment === 'development') return 'http://localhost:3000/v1';
  throw new Error(
    `This ${String(environment)} build has no API address. Set SPORTSPARK_API_BASE_URL and build it again.`,
  );
}

function field(value: unknown, name: string): unknown {
  return value && typeof value === 'object' ? (value as Record<string, unknown>)[name] : undefined;
}

/** The store page for this phone; only a web address is ever opened. */
export function readStoreUrl(value: unknown, os: string): string | null {
  const url = text(field(value, os));
  return url && /^https:\/\//.test(url) ? url : null;
}

/** The phone a browser runs on, as far as it says so; `web` for anything else. */
export function phoneOf(userAgent: string): 'ios' | 'android' | 'web' {
  if (/\b(iPhone|iPod|iPad)\b/.test(userAgent)) return 'ios';
  return /\bAndroid\b/.test(userAgent) ? 'android' : 'web';
}

/** The project notices come from, where this build can receive them on this phone. */
export function readPushProjectId(eas: unknown, push: unknown, os: string): string | null {
  if (os !== 'ios' && !(os === 'android' && field(push, 'android') === true)) return null;
  return text(field(eas, 'projectId'));
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Seed subject to account UUID pairs from JSON text; anything else is dropped. */
export function readDemoAccounts(value: unknown): Record<string, string> {
  if (typeof value !== 'string' || value.length === 0) return {};
  try {
    const parsed: unknown = JSON.parse(value);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    return Object.fromEntries(
      Object.entries(parsed).filter(
        (entry): entry is [string, string] => typeof entry[1] === 'string' && UUID.test(entry[1]),
      ),
    );
  } catch {
    return {};
  }
}

function text(value: unknown): string | null {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null;
}

/** The configured support contact, or null when nothing is configured. */
export function readSupportContact(value: unknown): SupportContact | null {
  if (!value || typeof value !== 'object') return null;
  const v = value as Record<string, unknown>;
  const contact = { phone: text(v.phone), email: text(v.email), hours: text(v.hours) };
  return contact.phone || contact.email ? contact : null;
}

/** The documents this build has a web address for; anything else is not a link. */
export function readDocuments(value: unknown): DocumentLink[] {
  return (['privacy', 'terms'] as const).flatMap((document) => {
    const url = text(field(value, document));
    return url && /^https:\/\//i.test(url) ? [{ document, url }] : [];
  });
}

export function readAppConfig(): AppConfig {
  const expoConfig = Constants.expoConfig;
  const extra = (expoConfig?.extra ?? {}) as Extra;
  const minutes = extra.staleDataThresholdMinutes;
  return {
    apiBaseUrl: readApiBaseUrl(extra.apiBaseUrl, extra.environment),
    appVersion: expoConfig?.version ?? '0.0.0',
    platform: Platform.OS === 'ios' || Platform.OS === 'android' ? Platform.OS : 'web',
    staleDataThresholdMs:
      typeof minutes === 'number' && Number.isFinite(minutes) && minutes > 0
        ? minutes * 60_000
        : null,
    organizationSlug:
      typeof extra.organizationSlug === 'string' && extra.organizationSlug.length > 0
        ? extra.organizationSlug
        : null,
    placementFields: Array.isArray(extra.placementFields)
      ? extra.placementFields.filter((f): f is string => typeof f === 'string')
      : null,
    supportContact: readSupportContact(extra.supportContact),
    documents: readDocuments(extra.documents),
    verifiedLinkHosts: Array.isArray(extra.verifiedLinkHosts)
      ? extra.verifiedLinkHosts.filter((h): h is string => typeof h === 'string' && h.length > 0)
      : [],
    linkHost: text(extra.linkHost),
    storeUrl: readStoreUrl(
      extra.storeUrls,
      Platform.OS === 'web' ? phoneOf(globalThis.navigator?.userAgent ?? '') : Platform.OS,
    ),
    pushProjectId: readPushProjectId(extra.eas, extra.push, Platform.OS),
    appMode: extra.appMode === 'demo' ? 'demo' : 'real',
    demoAccounts: readDemoAccounts(extra.demoAccounts),
    auth: readAuthConfig(extra.auth),
  };
}
