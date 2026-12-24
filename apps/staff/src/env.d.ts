/// <reference types="vite/client" />

/** The build's version from package.json (vite `define`), sent in the client header (§4.13). */
declare const __APP_VERSION__: string;

/** True only in `--mode demo` builds (vite.config.ts); see src/demo/mode.ts. */
declare const __DEMO__: boolean;

interface ImportMetaEnv {
  /** API origin plus `/v1`; defaults to the same-origin `/v1` proxy. */
  readonly VITE_API_BASE_URL?: string;
  /** `true` in a protected staging build: keeps the development sign-in (passcode on the API). */
  readonly VITE_STAGING?: string;
  /** Pending DEC-032/DEC-033: unset means data age is shown but never called stale. */
  readonly VITE_STALE_DATA_THRESHOLD_MINUTES?: string;
  /** Pending DEC-033: maximum roster age for queuing offline observations; unset = not configured. */
  readonly VITE_OFFLINE_ROSTER_MAX_AGE_MINUTES?: string;
  /**
   * Demo mode only: the seeded demo accounts as JSON, `{"dev-desk": "<account uuid>", ...}`.
   * Written by `pnpm demo` from the seed's output; ignored by real builds.
   */
  readonly VITE_DEMO_ACCOUNTS?: string;
  /**
   * Whose page people sign in on. `provider` (default): the identity provider shows its own, and
   * this site only sends people there and back. `own`: the provider has none, so this site shows
   * it (`/sign-in` for staff, `/sign-in/provider` for the customer app).
   */
  readonly VITE_SIGN_IN_PAGE?: string;
  /** With `own`: the public key a hosted service asks for with every call. Never a secret key. */
  readonly VITE_AUTH_PUBLIC_KEY?: string;
  /** With `own`: the client ids of our apps at the provider, comma separated; no other is approved. */
  readonly VITE_AUTH_APP_CLIENT_IDS?: string;
  /** The facility's name on the sign-in page. */
  readonly VITE_PARK_NAME?: string;
  /** Managed sign-in (DEC-018): the identity provider's issuer, as the API's `AUTH_ISSUER`. */
  readonly VITE_AUTH_ISSUER?: string;
  /** With `provider`: this site's public client id at the identity provider (no secret exists). */
  readonly VITE_AUTH_CLIENT_ID?: string;
  /** The API audience, for providers that issue an API access token only when asked. */
  readonly VITE_AUTH_AUDIENCE?: string;
  /** Scopes to ask for; defaults to `openid email profile offline_access`. */
  readonly VITE_AUTH_SCOPE?: string;
  /** `id_token` when the API accepts the ID token as its bearer token; default the access token. */
  readonly VITE_AUTH_BEARER?: string;
  /** The organization a first-time sign-in registers its login account in. */
  readonly VITE_ORGANIZATION_SLUG?: string;
  /** `false` removes the stored page (`public/sw.js`) from the browsers that load this build. */
  readonly VITE_OFFLINE_PAGE?: string;
  /** The web host of the customer app's links, as `SPORTSPARK_LINK_HOST` in the app's build. */
  readonly VITE_LINK_HOST?: string;
}
