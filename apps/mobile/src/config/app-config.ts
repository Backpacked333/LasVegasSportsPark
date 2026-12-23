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
   * Hosts whose `https` links open the app as verified links (SCR-C-39). Pending DEC-061
   * (Technical lead/operator): empty until decided, so a release build opens no web link.
   */
  verifiedLinkHosts?: readonly string[];
  /**
   * Whether supervised pickup is used (DEC-075, Product owner; procedure DEC-005, Operations).
   * `null` while pending: screens show the pending state instead of presenting pickup as decided.
   */
  supervisedPickup?: boolean | null;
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

interface Extra {
  apiBaseUrl?: unknown;
  staleDataThresholdMinutes?: unknown;
  organizationSlug?: unknown;
  placementFields?: unknown;
  supportContact?: unknown;
  verifiedLinkHosts?: unknown;
  supervisedPickup?: unknown;
  appMode?: unknown;
  demoAccounts?: unknown;
  auth?: unknown;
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

export function readAppConfig(): AppConfig {
  const expoConfig = Constants.expoConfig;
  const extra = (expoConfig?.extra ?? {}) as Extra;
  const minutes = extra.staleDataThresholdMinutes;
  return {
    apiBaseUrl:
      typeof extra.apiBaseUrl === 'string' ? extra.apiBaseUrl : 'http://localhost:3000/v1',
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
    verifiedLinkHosts: Array.isArray(extra.verifiedLinkHosts)
      ? extra.verifiedLinkHosts.filter((h): h is string => typeof h === 'string' && h.length > 0)
      : [],
    supervisedPickup: typeof extra.supervisedPickup === 'boolean' ? extra.supervisedPickup : null,
    appMode: extra.appMode === 'demo' ? 'demo' : 'real',
    demoAccounts: readDemoAccounts(extra.demoAccounts),
    auth: readAuthConfig(extra.auth),
  };
}
