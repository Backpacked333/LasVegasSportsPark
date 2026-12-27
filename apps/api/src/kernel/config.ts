import { isIP } from 'node:net';
import os from 'node:os';
import type { FactoryProvider } from '@nestjs/common';
import {
  CLIENT_APPS,
  CLIENT_PLATFORMS,
  ProviderGateSchema,
  StaffRole,
  z,
} from '@sportspark/contracts';
import {
  DATABASE_SSL_MODES,
  databaseTransportProtected,
  UNPROTECTED_DATABASE_MESSAGE,
} from '@sportspark/db';
import { SECOND_STEP_ROLES_DEFAULT, type SecondStepClaim } from './auth/second-step';
import { APP_CONFIG } from './tokens';

/**
 * The `AUTH_LOCAL_SECRET` value once published in `.env.example`. Anyone can read it, so a host
 * configured with it would accept tokens minted by anyone (§4.14 protected secret storage).
 */
export const PUBLISHED_EXAMPLE_SECRET = 'change-me-to-at-least-32-random-characters';

/**
 * Signature algorithms a managed identity provider may use (§4.14). Symmetric algorithms are not
 * offered for `AUTH_MODE=oidc`: a key fetched from a public JWKS endpoint must be asymmetric.
 */
export const OIDC_ALGORITHMS = [
  'RS256',
  'RS384',
  'RS512',
  'PS256',
  'PS384',
  'PS512',
  'ES256',
  'ES384',
  'ES512',
  'EdDSA',
] as const;
export type OidcAlgorithm = (typeof OIDC_ALGORITHMS)[number];

/**
 * The adapter each provider-selection gate runs (§5.2), one environment variable per port:
 * `fake` is the deterministic test adapter (development and tests only, refused in production);
 * `none` means no provider is selected and the port refuses every call with a recorded failure,
 * so production can boot while a gate's decision (named here) is pending and the work that needs
 * the provider stays visibly unavailable. A real adapter's name is in the list once the adapter
 * exists; it runs only when chosen and its gate's decision is named in PROVIDER_DECISIONS.
 */
export const PROVIDER_SELECTORS = {
  // The real card adapter exists (finance/providers) and stays off until it is chosen here with
  // every setting it needs (`checkPaymentSettings`) and `payments=DEC-019` in PROVIDER_DECISIONS.
  PAYMENT_PROVIDER: {
    gate: 'payments',
    decisionRef: 'DEC-019',
    choices: ['fake', 'none', 'stripe'],
  },
  ACCOUNTING_PROVIDER: { gate: 'accounting', decisionRef: 'DEC-022', choices: ['fake', 'none'] },
  ACCESS_DEVICE_PROVIDER: { gate: 'hardware', decisionRef: 'DEC-023', choices: ['fake', 'none'] },
  // The two real messaging adapters exist (communications/providers) and stay off until chosen
  // here: each also needs its own settings (`checkMessagingSettings`) and `messaging=DEC-020` in
  // PROVIDER_DECISIONS (the integration register refuses it otherwise). Text messages have none.
  MESSAGING_PUSH_PROVIDER: {
    gate: 'messaging',
    decisionRef: 'DEC-020',
    choices: ['fake', 'none', 'expo'],
  },
  MESSAGING_EMAIL_PROVIDER: {
    gate: 'messaging',
    decisionRef: 'DEC-020',
    choices: ['fake', 'none', 'resend'],
  },
  MESSAGING_SMS_PROVIDER: { gate: 'messaging', decisionRef: 'DEC-020', choices: ['fake', 'none'] },
} as const;
export type ProviderSelector = keyof typeof PROVIDER_SELECTORS;
export type ProviderChoice = (typeof PROVIDER_SELECTORS)[ProviderSelector]['choices'][number];

const providerChoice = z.enum(['fake', 'none']).optional();

/** An optional value for which an empty variable (`NAME=`, as env files often carry) means unset. */
function blankIsUnset<T extends z.ZodType>(schema: T) {
  return z.preprocess(
    (value) => (typeof value === 'string' && value.trim() === '' ? undefined : value),
    schema.optional(),
  );
}

/** The issuer the local development identity provider writes into its tokens. */
export const LOCAL_ISSUER = 'sportspark-local';

/**
 * Typed runtime configuration. Secrets arrive through the environment (never committed).
 * Security boundary: the local HS256 identity provider is for development and automated tests only
 * and refuses to boot in production; a managed identity provider is a provider-selection gate (§5.2).
 * `NODE_ENV` has no default: the production guards (local identity, `/v1/dev/tokens`, automatic
 * migration, PGlite) all key on it, so a host that forgot to set it must fail closed, not boot as
 * development (§4.14).
 */
export const ConfigSchema = z
  .object({
    NODE_ENV: z.enum(['development', 'test', 'production'], {
      error:
        'NODE_ENV must be set explicitly to development, test or production (the local identity provider, /v1/dev/tokens and automatic migration are refused only when it is production)',
    }),
    PORT: z.coerce.number().int().min(1).max(65535).default(3000),
    /**
     * The build this process runs (§5.8 rollback evidence, §6.8 item 11): `GET /v1/health` and
     * `GET /v1/ready` report it, the JSON logger and the waiting-for-handler messages name it.
     * Unset or empty, `loadConfig` derives it from `SOURCE_COMMIT` (set by the image build) or
     * `VERCEL_GIT_COMMIT_SHA` (the staging host); `0.1.0` only for a developer build.
     */
    APP_VERSION: z.string().trim().min(1).default('0.1.0'),
    DATABASE_URL: z.string().min(1).optional(),
    PGLITE_DATA_DIR: z.string().min(1).optional(),
    /** Connections the API or worker process keeps open at most (technical value). */
    DATABASE_POOL_MAX: z.coerce.number().int().min(1).max(200).default(10),
    /**
     * Transport encryption to the database (§4.14 encrypted transport): `require` encrypts,
     * `verify-full` also verifies the server certificate (against DATABASE_SSL_CA_PATH when set).
     * When set it replaces the connection string's own `sslmode`. Unset leaves it to the string,
     * where the driver reads `sslmode=require` as "verify the certificate", which fails on a
     * managed database with its own certificate authority: set DATABASE_SSL.
     */
    DATABASE_SSL: z.enum(DATABASE_SSL_MODES).optional(),
    DATABASE_SSL_CA_PATH: z.string().min(1).optional(),
    /** Server-side statement timeout for every pooled connection, in ms (unset: none). */
    DATABASE_STATEMENT_TIMEOUT_MS: z.coerce.number().int().min(100).optional(),
    /** How long an idle pooled connection is kept (technical value). */
    DATABASE_IDLE_TIMEOUT_MS: z.coerce.number().int().min(1000).default(30_000),
    /** How long opening a new connection may take before the request fails (technical value). */
    DATABASE_CONNECTION_TIMEOUT_MS: z.coerce.number().int().min(500).default(10_000),
    DB_AUTO_MIGRATE: z
      .enum(['true', 'false'])
      .default('true')
      .transform((v) => v === 'true'),
    AUTH_MODE: z.enum(['local', 'oidc']).default('local'),
    AUTH_LOCAL_SECRET: z.string().min(32).optional(),
    AUTH_ISSUER: z.string().default(LOCAL_ISSUER),
    /**
     * A protected staging host (AUTH_MODE=local outside production, reachable from the internet):
     * when set, `POST /v1/dev/tokens` mints a token only for a request carrying this passcode, so
     * knowing an account id is not enough to sign in. Leave unset on a developer machine.
     */
    DEV_TOKENS_PASSCODE: z.string().min(16).optional(),
    AUTH_AUDIENCE: z.string().default('sportspark-api'),
    /**
     * `AUTH_MODE=oidc` (§5.2, DEC-018): the managed identity provider's JSON Web Key Set, from which
     * bearer tokens are verified (https in production). `AUTH_ISSUER` and `AUTH_AUDIENCE` must then
     * name the provider's issuer and the audience it puts in access tokens.
     */
    AUTH_JWKS_URL: z.url().optional(),
    /** Accepted token signature algorithms for `AUTH_MODE=oidc` (comma-separated, asymmetric only). */
    AUTH_ALLOWED_ALGS: z
      .string()
      .default('RS256,ES256')
      .transform((value, ctx) => parseAlgorithms(value, ctx)),
    /** Tolerated clock difference when checking token times (technical value). */
    AUTH_CLOCK_SKEW_SECONDS: z.coerce.number().int().min(0).max(300).default(30),
    /**
     * Staff roles that need a second step at sign-in (§4.14 multifactor authentication for
     * privileged staff; which roles is DEC-091, pending), comma-separated; `none` asks nobody for
     * one. A token without the second step does not carry a staff membership that holds one of them:
     * the person keeps their other roles and their own family's records.
     */
    AUTH_SECOND_STEP_ROLES: blankIsUnset(z.string()).transform((value, ctx) =>
      parseSecondStepRoles(value, ctx),
    ),
    /**
     * How the provider's token says that the second step was done: `<claim>=<value>` entries,
     * comma-separated, any one of which is enough (`aal=aal2,amr=mfa`). A list claim matches when
     * it holds the value. Unset, nobody is asked, so production refuses to start without either
     * this or `AUTH_SECOND_STEP_ROLES=none`.
     */
    AUTH_SECOND_STEP_CLAIMS: blankIsUnset(z.string()).transform((value, ctx) =>
      parseSecondStepClaims(value, ctx),
    ),
    /**
     * The provider-selection decisions this deployment runs under (§5.2), as `<gate>=DEC-###`
     * entries, for example `identity=DEC-018`. A real provider adapter registers only when its
     * gate's decision record is named here (the integration register refuses it otherwise); the
     * decision itself lives in docs/package-a/decision-register.md with its named owner.
     */
    PROVIDER_DECISIONS: z
      .string()
      .default('')
      .transform((value, ctx) => parseProviderDecisions(value, ctx)),
    PAYMENT_PROVIDER: z.enum(PROVIDER_SELECTORS.PAYMENT_PROVIDER.choices).optional(),
    /** The payment service's secret (server) key. Test keys only outside production (secret). */
    PAYMENT_SECRET_KEY: blankIsUnset(z.string().trim().min(16).max(500)),
    /** The signing secret of the payment service's webhook endpoint (secret). */
    PAYMENT_WEBHOOK_SECRET: blankIsUnset(z.string().trim().min(16).max(500)),
    /** The payment service's publishable key: what an app may know of the account. */
    PAYMENT_PUBLISHABLE_KEY: blankIsUnset(z.string().trim().min(16).max(500)),
    /** The payment service's address; tests point it at a stub of their own. */
    PAYMENT_API_URL: z
      .url()
      .default('https://api.stripe.com')
      .transform((value) => value.replace(/\/+$/, '')),
    /**
     * Where the service's own card page lives; apps open no other address for a payment. Only the
     * origin counts: they compare it exactly, so a slash left at the end would open no page at all.
     */
    PAYMENT_PAGE_ORIGIN: z
      .url()
      .default('https://checkout.stripe.com')
      .transform((value) => new URL(value).origin),
    /**
     * How long one call to the payment service may take before its outcome counts as unknown
     * (SPK-PAY-007, technical value). Far below the time after which an unknown outcome is looked
     * up, so a lookup never overtakes the call it asks about.
     */
    PAYMENT_CALL_TIMEOUT_MS: z.coerce.number().int().min(100).max(60_000).default(20_000),
    ACCOUNTING_PROVIDER: providerChoice,
    ACCESS_DEVICE_PROVIDER: providerChoice,
    MESSAGING_PUSH_PROVIDER: z.enum(PROVIDER_SELECTORS.MESSAGING_PUSH_PROVIDER.choices).optional(),
    MESSAGING_EMAIL_PROVIDER: z
      .enum(PROVIDER_SELECTORS.MESSAGING_EMAIL_PROVIDER.choices)
      .optional(),
    MESSAGING_SMS_PROVIDER: providerChoice,
    /** The email service's API key (secret). Required when a real email adapter is selected. */
    MESSAGING_EMAIL_API_KEY: blankIsUnset(z.string().trim().min(8).max(500)),
    /** The address emails come from, on a domain verified with the email service. */
    MESSAGING_EMAIL_FROM: blankIsUnset(z.email()),
    /** The inbox a person's answer to an email goes to (someone must read it). */
    MESSAGING_EMAIL_REPLY_TO: blankIsUnset(z.email()),
    /** Signing secret of the email service's delivery webhook (secret, `whsec_...`). */
    MESSAGING_EMAIL_WEBHOOK_SECRET: blankIsUnset(z.string().trim().min(16).max(500)),
    /** Where the email adapter calls (technical value; a stub server in tests). */
    MESSAGING_EMAIL_API_URL: z.url().default('https://api.resend.com'),
    /**
     * The push service's access token (secret). Required when a real push adapter is selected:
     * with it, and "enhanced security" switched on at the service, nobody else who learns a
     * device's token can push to it.
     */
    MESSAGING_PUSH_ACCESS_TOKEN: blankIsUnset(z.string().trim().min(8).max(500)),
    /** Where the push adapter calls (technical value; a stub server in tests). */
    MESSAGING_PUSH_API_URL: z.url().default('https://exp.host/--/api/v2'),
    /**
     * How long one provider call may take before it is given up and recorded as `unknown`
     * (SPK-COMMS-004, technical value). Always shorter than the delivery worker's 60 s claim.
     */
    MESSAGING_SEND_TIMEOUT_MS: z.coerce.number().int().min(100).max(45_000).default(15_000),
    /**
     * The address people reach this API at from the internet (`https://api.example.org`): the
     * links in messages are built on it (`/v1/open`, `/v1/unsubscribe`). While the browser app is on,
     * a link into the app names `CUSTOMER_WEB_ORIGIN` instead of `/v1/open`.
     */
    PUBLIC_LINK_BASE_URL: blankIsUnset(z.url()),
    /** Signs the unsubscribe links in promotional email (secret, at least 32 characters). */
    PUBLIC_LINK_SECRET: blankIsUnset(z.string().trim().min(32).max(500)),
    AUTH_TOKEN_TTL_SECONDS: z.coerce
      .number()
      .int()
      .min(60)
      .default(8 * 3600),
    WORKER_ID: z.string().default(`${os.hostname()}-${process.pid}`),
    OUTBOX_POLL_INTERVAL_MS: z.coerce.number().int().min(50).default(1000),
    OUTBOX_BATCH_SIZE: z.coerce.number().int().min(1).max(500).default(25),
    OUTBOX_LOCK_LEASE_SECONDS: z.coerce.number().int().min(5).default(60),
    IDEMPOTENCY_TTL_HOURS: z.coerce.number().int().min(1).default(24),
    /**
     * How long a claimed idempotency key stays reserved for the request that claimed it (§4.9).
     * After it lapses, a retry may take the key over, but only when the first request committed
     * nothing. It must exceed the longest-running idempotent request.
     */
    IDEMPOTENCY_LEASE_SECONDS: z.coerce.number().int().min(5).default(120),
    /** How often the worker deletes idempotency records past their expiry (§4.9, §4.14). */
    IDEMPOTENCY_SWEEP_INTERVAL_MS: z.coerce.number().int().min(1000).default(60_000),
    LOG_LEVEL: z.enum(['debug', 'log', 'warn', 'error']).default('log'),
    /**
     * `json`: one JSON object per line with the request's correlation id (§5.11), the production
     * default; `text`: the framework's readable console output, the default elsewhere.
     */
    LOG_FORMAT: z.enum(['json', 'text']).optional(),
    /**
     * `GET /v1/ready` reads `degraded` once the oldest due outbox or inbox event has waited longer
     * than this (§5.11 worker age; technical value). It never takes the API out of rotation.
     */
    READY_QUEUE_LAG_SECONDS: z.coerce.number().int().min(10).default(300),
    /** `degraded` once no periodic job has succeeded for this long (worker stopped or stuck). */
    READY_WORKER_STALE_SECONDS: z.coerce.number().int().min(60).default(900),
    /**
     * How the database is backed up (§5.8), for `GET /v1/ready`: `scheduled` when the deployment's
     * backup service has a destination (BACKUP_DIR or BACKUP_S3_ENDPOINT; assumed when either is
     * set), `managed` when the database provider makes the backups. Unset without a destination
     * reads `degraded` in production: nobody is making backups.
     */
    BACKUP_ARRANGEMENT: z.enum(['scheduled', 'managed']).optional(),
    BACKUP_DIR: z.string().optional(),
    BACKUP_S3_ENDPOINT: z.string().optional(),
    /** `degraded` once the last scheduled backup is older than this: a daily one plus two hours. */
    BACKUP_MAX_AGE_HOURS: z.coerce.number().int().min(1).default(26),
    /**
     * Enables `GET /v1/metrics` (Prometheus text, global counts) for a scraper that sends this
     * value in `X-Metrics-Token` (§5.11). Unset: the route does not exist.
     */
    METRICS_TOKEN: z.string().min(24).optional(),
    /**
     * Rate-limit counters (§4.14 rate-limited recovery): `postgres` shares one count between every
     * API instance (the production default), `memory` counts per process (the default elsewhere).
     */
    RATE_LIMIT_STORE: z.enum(['memory', 'postgres']).optional(),
    /** Overrides of the named limits, `<name>=<limit>/<seconds>`, e.g. `dev_tokens=5/60`. */
    RATE_LIMITS: z
      .string()
      .default('')
      .transform((value, ctx) => parseRateLimits(value, ctx)),
    /**
     * Which forwarded headers to believe for the client address and scheme (Express
     * `trust proxy`, §4.14). The public and token rate limits key on that address, so the value
     * decides whether a limit is per visitor (security review M-3):
     *
     * - a hop count (`1` behind one load balancer or platform proxy): the address is taken that
     *   many entries from the right of `X-Forwarded-For`, which the proxies wrote themselves;
     * - the proxies' own addresses or subnets, comma-separated (`10.0.0.0/8`, `loopback`,
     *   `linklocal`, `uniquelocal`): only those senders are believed;
     * - `false`: nothing is in front of the API and forwarded headers are ignored.
     *
     * `true` (and a subnet that covers every address) believes any sender, so a caller chooses
     * its own rate-limit key by sending the header: accepted outside production only. Unset
     * means `false`; production refuses to boot without an explicit, safe value, because behind
     * a proxy an unset value puts every visitor in one bucket.
     */
    TRUST_PROXY: z
      .string()
      .optional()
      .transform((value, ctx) => parseTrustProxy(value, ctx)),
    /** `Strict-Transport-Security` max-age on https answers (0 turns it off; technical value). */
    HSTS_MAX_AGE_SECONDS: z.coerce.number().int().min(0).default(31_536_000),
    /** One access line per answered request (method, path without ids or query, status, time). */
    HTTP_ACCESS_LOG: z
      .enum(['true', 'false'])
      .default('true')
      .transform((v) => v === 'true'),
    /** How often the worker looks for due periodic jobs (K-06, §4.12; technical value). */
    PERIODIC_JOBS_TICK_MS: z.coerce.number().int().min(100).default(5000),
    /**
     * How long a claimed periodic job stays reserved for its runner without a renewal (SPK-AT-023,
     * ASYNC-06). While a pass runs, the runner renews it every third of this, but only while the
     * run shows progress (a pass start, or the job's `renewJobLease`) within this long; a run that
     * shows none for this long is given up, counted as a failure, and its job is taken over once
     * the lease lapses, as is a stopped runner's.
     */
    PERIODIC_JOBS_LEASE_SECONDS: z.coerce.number().int().min(5).default(300),
    /**
     * The longest one run of a periodic job (all its passes) may take (§4.12, ASYNC-06; technical
     * value, at least PERIODIC_JOBS_LEASE_SECONDS). At this age the runner starts no further pass,
     * and a pass still running is given up: the lease is no longer renewed, `lease.signal` is
     * aborted, the run counts as a failure and the job is taken over once the lease lapses.
     */
    PERIODIC_JOBS_MAX_RUN_SECONDS: z.coerce.number().int().min(5).default(1800),
    /** How many passes one run makes while a job reports remaining work. */
    PERIODIC_JOBS_MAX_PASSES: z.coerce.number().int().min(1).max(1000).default(10),
    /** Consecutive failures after which the job's failure owner gets an exception (§4.12). */
    PERIODIC_JOBS_FAILURE_THRESHOLD: z.coerce.number().int().min(1).max(100).default(3),
    /**
     * Minimum supported app version per client (§4.13, SPK-AT-027), as a comma-separated list of
     * `<app>-<platform>=<major.minor.patch>` (apps `mobile`, `staff`; platforms `ios`, `android`,
     * `web`), for example `mobile-ios=1.3.0,mobile-android=1.3.0`. A request whose
     * `X-Sportspark-Client` header names an older build gets 426 CLIENT_UPDATE_REQUIRED. The values
     * are pending DEC-061 (mobile release definitions), so none is enforced by default.
     */
    CLIENT_MIN_VERSIONS: z
      .string()
      .default('')
      .transform((value, ctx) => parseClientMinimums(value, ctx)),
    /**
     * Set when the database was restored from a backup after live transactions (§5.8, SPK-AT-028):
     * a reference to the restore (ticket or backup id). At boot every organization enters recovery
     * mode for that restore (a `reliability.recovery_mode` exception), consequential financial
     * commands are refused and no new charge is started until provider facts are reconciled and a
     * general manager resumes normal operation (`POST /v1/recovery/resume`). A restore already
     * resumed is not re-entered when the process restarts with the same reference.
     */
    RECOVERY_RESTORE_REFERENCE: z.string().trim().min(1).max(200).optional(),
    /**
     * Browser origins allowed to call the API cross-origin (K-03), as a comma-separated list of
     * exact origins (`https://staff.example.org`). Unset: CORS is off (same-origin hosting). Which
     * origins serve the staff dashboard is DEC-021 (hosting, pending); production refuses `*` and
     * plain `http` origins.
     */
    CORS_ALLOWED_ORIGINS: z
      .string()
      .optional()
      .transform((value, ctx) => parseOrigins(value, ctx)),
    /**
     * The customer app in a browser (SPK-UX-001 as PA-23 proposes; DEC-133, pending): `on` serves
     * `/v1/web-session` (ADR-010), `off` answers 404 there. `on` needs `AUTH_MODE=oidc` and the two
     * settings below.
     */
    CUSTOMER_WEB: z
      .enum(['on', 'off'])
      .default('off')
      .transform((value) => value === 'on'),
    /** The exact address the browser app is served at (`https://play.example.org`), without a path. */
    CUSTOMER_WEB_ORIGIN: blankIsUnset(z.string().trim().max(300)),
    /**
     * The browser app's own public client id at the sign-in service, not the phone app's: its
     * sessions can then be ended apart from the phones' (ADR-010).
     */
    AUTH_CUSTOMER_WEB_CLIENT_ID: blankIsUnset(z.string().trim().max(300)),
    /**
     * Days without use after which "Keep me signed in on this device" ends (DEC-134, pending;
     * proposed 30). Browsers keep no cookie longer than 400 days.
     */
    CUSTOMER_WEB_STAY_DAYS: z.coerce.number().int().min(1).max(400).default(30),
    /** How long a browser may cache a CORS preflight answer (technical value). */
    CORS_MAX_AGE_SECONDS: z.coerce.number().int().min(0).max(86_400).default(600),
    /**
     * The largest request body the API reads, in bytes (R3-SECURITY-02, §4.8, §4.15; technical
     * value). Every route shares it. The default (2 MiB) holds a contract-maximum offline batch
     * (`OfflineSyncBody`, 500 items with every bounded field at its maximum, even fully escaped),
     * which is about 0.35 MB in plain ASCII. A larger body answers 400 VALIDATION_FAILED with
     * `details.code = 'body_too_large'` and `details.limitBytes`, never a 5xx, so a client splits
     * it instead of retrying it. Import staging (`POST /v1/import-batches`) advertises more than
     * this in one request (17 CSV documents of 500,000 characters): stage large snapshots in
     * chunks, as the migration README says, or raise this for the migration window.
     */
    HTTP_BODY_LIMIT_BYTES: z.coerce
      .number()
      .int()
      .min(64 * 1024)
      .max(64 * 1024 * 1024)
      .default(2 * 1024 * 1024),
    /**
     * The deepest nesting of objects and arrays a JSON or form body may have (§4.10, §4.15;
     * technical value). Every route shares it. Open fields (`z.record(z.string(), z.unknown())`:
     * policy content, entitlement scope, details) pass validation as they are and are then
     * serialized by recursive code (`JSON.stringify`, the drivers), which overflows the stack at a
     * few thousand levels (about 10 KB of body); a deeper body answers 400 VALIDATION_FAILED with
     * `details.code = 'body_too_deep'` and `details.limitDepth` before any route runs, never a 5xx
     * a client would retry. No published contract nests near the default.
     */
    HTTP_BODY_MAX_DEPTH: z.coerce.number().int().min(16).max(1000).default(64),
    /**
     * How long an outbox or inbox event waits before it is tried again when the build that
     * recorded it expected a handler this build does not register (R3-OPERATIONS-01, §4.7
     * invariant 12: a software rollback or a rolling deploy). The event stays pending, its attempts
     * are not counted, and a build that registers the handler runs it (technical value).
     */
    OUTBOX_MISSING_HANDLER_RETRY_SECONDS: z.coerce.number().int().min(1).default(300),
    /**
     * How long an outbox or inbox event may wait for a missing handler (see
     * OUTBOX_MISSING_HANDLER_RETRY_SECONDS) before its owner is told (§5.11 "operational issues
     * must have owners"; technical value, longer than a rolling deploy). From then on the worker
     * keeps an operational exception open for it (`reliability.outbox_waiting_for_handler` or
     * `reliability.inbox_waiting_for_handler`, system administration) naming the missing handlers,
     * and resolves it once the event settles. The event itself keeps waiting: the wait ends when a
     * build that registers the handlers, or declares them retired, processes it.
     */
    OUTBOX_MISSING_HANDLER_ESCALATE_AFTER_SECONDS: z.coerce.number().int().min(1).default(3600),
    /**
     * The whole budget of a worker stop on SIGTERM or SIGINT (R3-OPERATIONS-10; technical value:
     * keep it under the host's termination grace period). Within it the worker waits for the work
     * in flight (the outbox and inbox event in hand, a periodic job pass, an idempotency sweep, and
     * the pass of any background worker whose `stop()` waits for it), then closes the application
     * and the database with what is left of it, and exits either way. The communications delivery
     * and finance provider loops stop starting passes but do not wait for the pass in flight
     * (**Proposed** for those modules). Work still running at the end is retried once its lease
     * lapses; the database rolls back a transaction left open by the exit.
     */
    WORKER_SHUTDOWN_TIMEOUT_MS: z.coerce.number().int().min(0).max(600_000).default(20_000),
    /**
     * The whole budget of an API stop on SIGTERM or SIGINT (R3-OPERATIONS-10; technical value,
     * under the host's termination grace period): requests in flight finish, then the modules and
     * the database close.
     */
    API_SHUTDOWN_TIMEOUT_MS: z.coerce.number().int().min(0).max(600_000).default(15_000),
    /**
     * How long a stopping API keeps answering (with `GET /v1/ready` at 503) before it closes its
     * server, so a load balancer notices and routes new requests elsewhere (technical value).
     */
    API_SHUTDOWN_DELAY_MS: z.coerce.number().int().min(0).max(60_000).default(0),
    /**
     * Development only (refused in production, like the fake providers): runs the injected clock
     * (`CLOCK`) this many milliseconds ahead of real time (behind when negative), still moving,
     * so a demo started at night can be seeded and walked through at a daytime facility hour.
     * `pnpm demo --at HH:MM` computes it. Everything that reads the injected clock (the seed,
     * the workers, every read and command) agrees; database defaults (`now()`) and the browsers'
     * own clocks do not move. Unset: real time. At most one week either way.
     */
    SPORTSPARK_DEMO_TIME_SHIFT_MS: z.coerce
      .number()
      .int()
      .min(-7 * 24 * 3_600_000)
      .max(7 * 24 * 3_600_000)
      .optional(),
  })
  .superRefine((cfg, ctx) => {
    if (cfg.NODE_ENV === 'production' && cfg.SPORTSPARK_DEMO_TIME_SHIFT_MS !== undefined) {
      ctx.addIssue({
        code: 'custom',
        path: ['SPORTSPARK_DEMO_TIME_SHIFT_MS'],
        message:
          'SPORTSPARK_DEMO_TIME_SHIFT_MS moves the clock for a demo (development only) and cannot run in production',
      });
    }
    if (cfg.AUTH_MODE === 'local') {
      if (cfg.NODE_ENV === 'production') {
        ctx.addIssue({
          code: 'custom',
          path: ['AUTH_MODE'],
          message:
            'AUTH_MODE=local is a development/test identity provider and cannot run in production; select a managed identity provider (decision register: providers).',
        });
      }
      if (!cfg.AUTH_LOCAL_SECRET) {
        ctx.addIssue({
          code: 'custom',
          path: ['AUTH_LOCAL_SECRET'],
          message: 'AUTH_LOCAL_SECRET (>= 32 chars) is required when AUTH_MODE=local',
        });
      } else if (cfg.AUTH_LOCAL_SECRET === PUBLISHED_EXAMPLE_SECRET) {
        ctx.addIssue({
          code: 'custom',
          path: ['AUTH_LOCAL_SECRET'],
          message:
            'AUTH_LOCAL_SECRET is the published example value; generate a private one (for example: openssl rand -hex 32)',
        });
      }
    }
    if (cfg.AUTH_MODE === 'oidc') {
      if (!cfg.AUTH_JWKS_URL) {
        ctx.addIssue({
          code: 'custom',
          path: ['AUTH_JWKS_URL'],
          message:
            "AUTH_JWKS_URL is required when AUTH_MODE=oidc (the managed identity provider's JSON Web Key Set)",
        });
      } else if (cfg.NODE_ENV === 'production' && !cfg.AUTH_JWKS_URL.startsWith('https://')) {
        ctx.addIssue({
          code: 'custom',
          path: ['AUTH_JWKS_URL'],
          message: 'AUTH_JWKS_URL must be an https URL in production',
        });
      }
      if (cfg.AUTH_ISSUER === LOCAL_ISSUER) {
        ctx.addIssue({
          code: 'custom',
          path: ['AUTH_ISSUER'],
          message:
            "AUTH_ISSUER must name the managed identity provider's issuer when AUTH_MODE=oidc (it is still the local default)",
        });
      }
    }
    if (
      cfg.NODE_ENV === 'production' &&
      cfg.AUTH_SECOND_STEP_ROLES.length > 0 &&
      cfg.AUTH_SECOND_STEP_CLAIMS.length === 0
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['AUTH_SECOND_STEP_CLAIMS'],
        message: `AUTH_SECOND_STEP_CLAIMS must say how the identity provider's token shows that the second sign-in step was done (for example aal=aal2,amr=mfa), because ${cfg.AUTH_SECOND_STEP_ROLES.join(', ')} need it. AUTH_SECOND_STEP_ROLES=none runs without a second step for anyone.`,
      });
    }
    if (cfg.NODE_ENV === 'production') {
      for (const [key, selector] of Object.entries(PROVIDER_SELECTORS) as Array<
        [ProviderSelector, (typeof PROVIDER_SELECTORS)[ProviderSelector]]
      >) {
        const choice = cfg[key];
        if (choice === undefined) {
          ctx.addIssue({
            code: 'custom',
            path: [key],
            message: `${key} must be set explicitly in production: "none" until the ${selector.gate} provider is selected (${selector.decisionRef}) and its adapter exists`,
          });
        } else if (choice === 'fake') {
          ctx.addIssue({
            code: 'custom',
            path: [key],
            message: `${key}=fake is a deterministic test adapter and cannot run in production (specification §5.2, ${selector.decisionRef})`,
          });
        }
      }
    }
    checkMessagingSettings(cfg, ctx);
    checkPaymentSettings(cfg, ctx);
    checkCustomerWebSettings(cfg, ctx);
    if (cfg.NODE_ENV === 'production') {
      // §4.14 (security review M-3): the rate limits of the public and token routes key on the
      // client address Express reports. Unset behind a proxy, every visitor shares the proxy's
      // address and one bucket; trusting every sender lets a caller pick its own key.
      if (cfg.TRUST_PROXY === undefined) {
        ctx.addIssue({
          code: 'custom',
          path: ['TRUST_PROXY'],
          message: `TRUST_PROXY must be set explicitly in production. ${TRUST_PROXY_WHAT_TO_SET}`,
        });
      } else if (trustsEveryProxy(cfg.TRUST_PROXY)) {
        ctx.addIssue({
          code: 'custom',
          path: ['TRUST_PROXY'],
          message: `TRUST_PROXY=${String(cfg.TRUST_PROXY)} believes X-Forwarded-For from any sender, so a caller chooses its own rate-limit key; it is refused in production. ${TRUST_PROXY_WHAT_TO_SET}`,
        });
      }
    }
    if (cfg.NODE_ENV === 'production') {
      for (const origin of cfg.CORS_ALLOWED_ORIGINS ?? []) {
        if (origin === '*' || origin.startsWith('http://')) {
          ctx.addIssue({
            code: 'custom',
            path: ['CORS_ALLOWED_ORIGINS'],
            message: `CORS_ALLOWED_ORIGINS may not contain "${origin}" in production (only exact https origins)`,
          });
        }
      }
    }
    if (cfg.PERIODIC_JOBS_MAX_RUN_SECONDS < cfg.PERIODIC_JOBS_LEASE_SECONDS) {
      ctx.addIssue({
        code: 'custom',
        path: ['PERIODIC_JOBS_MAX_RUN_SECONDS'],
        message: 'PERIODIC_JOBS_MAX_RUN_SECONDS must be at least PERIODIC_JOBS_LEASE_SECONDS',
      });
    }
    if (cfg.API_SHUTDOWN_DELAY_MS > 0 && cfg.API_SHUTDOWN_DELAY_MS >= cfg.API_SHUTDOWN_TIMEOUT_MS) {
      // R3-OPERATIONS-10: the delay counts against the stop budget; one at or past it would leave
      // no time to close the server before the host's grace period ends.
      ctx.addIssue({
        code: 'custom',
        path: ['API_SHUTDOWN_DELAY_MS'],
        message:
          'API_SHUTDOWN_DELAY_MS must be less than API_SHUTDOWN_TIMEOUT_MS (the delay is part of the stop budget)',
      });
    }
    if (
      cfg.NODE_ENV === 'production' &&
      cfg.DATABASE_URL &&
      cfg.DATABASE_SSL === undefined &&
      !databaseTransportProtected(cfg.DATABASE_URL)
    ) {
      // §4.14 encrypted transport: without DATABASE_SSL the URL decides; a remote database must
      // be reached over TLS, never plaintext by default. The database commands refuse the same.
      ctx.addIssue({
        code: 'custom',
        path: ['DATABASE_SSL'],
        message: UNPROTECTED_DATABASE_MESSAGE,
      });
    }
    if (cfg.NODE_ENV === 'production' && cfg.DATABASE_SSL === 'disable') {
      ctx.addIssue({
        code: 'custom',
        path: ['DATABASE_SSL'],
        message: 'DATABASE_SSL=disable is refused in production (§4.14 encrypted transport)',
      });
    }
    if (cfg.NODE_ENV === 'production' && !cfg.DATABASE_URL) {
      ctx.addIssue({
        code: 'custom',
        path: ['DATABASE_URL'],
        message:
          'DATABASE_URL is required in production (PGlite is for development and tests only)',
      });
    }
  });

/** What the real card adapter cannot run without, and why (§5.2, DEC-019). */
const PAYMENT_ADAPTER_NEEDS = {
  PAYMENT_SECRET_KEY: "the payment service's secret key",
  PAYMENT_WEBHOOK_SECRET:
    'the signing secret of its webhook, so a payment is believed only when the service reported it',
  PAYMENT_PUBLISHABLE_KEY: "the payment service's publishable key, which the apps are told",
  PUBLIC_LINK_BASE_URL: 'the public address a payer comes back to after the card page',
} as const;

const LOOPBACK = /^http:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d{1,5})?(?:\/|$)/;

/**
 * The real card adapter runs only with every setting it needs (§5.2, DEC-019). Real money and test
 * money never mix: production refuses a test key, everything else refuses a live one, and the two
 * keys must belong to the same side. Its addresses are https everywhere; a stub on this machine is
 * the one exception, outside production.
 */
function checkPaymentSettings(
  cfg: Partial<Record<keyof typeof PAYMENT_ADAPTER_NEEDS, string | undefined>> & {
    NODE_ENV: string;
    PAYMENT_PROVIDER?: string | undefined;
    PAYMENT_API_URL: string;
    PAYMENT_PAGE_ORIGIN: string;
  },
  ctx: z.RefinementCtx,
): void {
  if (cfg.PAYMENT_PROVIDER !== 'stripe') return;
  const production = cfg.NODE_ENV === 'production';
  const refuse = (key: string, message: string): void => {
    ctx.addIssue({ code: 'custom', path: [key], message });
  };
  for (const key of Object.keys(PAYMENT_ADAPTER_NEEDS) as Array<
    keyof typeof PAYMENT_ADAPTER_NEEDS
  >) {
    if (cfg[key] === undefined) {
      refuse(
        key,
        `${key} is required when PAYMENT_PROVIDER=stripe (${PAYMENT_ADAPTER_NEEDS[key]})`,
      );
    }
  }
  // https://docs.stripe.com/keys: `sk_` or `rk_` on the server, `pk_` in an app, each `_test_` or
  // `_live_`. The messages never repeat the value.
  const kinds = { PAYMENT_SECRET_KEY: '(?:sk|rk)', PAYMENT_PUBLISHABLE_KEY: 'pk' } as const;
  for (const [key, prefix] of Object.entries(kinds) as Array<[keyof typeof kinds, string]>) {
    const value = cfg[key];
    if (value === undefined) continue;
    const mode = new RegExp(`^${prefix}_(test|live)_[A-Za-z0-9_]{8,}$`).exec(value)?.[1];
    if (mode === undefined) {
      refuse(
        key,
        `${key} is not ${key === 'PAYMENT_SECRET_KEY' ? 'a secret key (sk_... or rk_...)' : 'a publishable key (pk_...)'}`,
      );
    } else if (production && mode === 'test') {
      refuse(key, `${key} is a test key; production takes real payments only with a live key`);
    } else if (!production && mode === 'live') {
      refuse(key, `${key} is a live key; only production may take real payments`);
    }
  }
  if (
    cfg.PAYMENT_WEBHOOK_SECRET !== undefined &&
    !/^whsec_\S{10,}$/.test(cfg.PAYMENT_WEBHOOK_SECRET)
  ) {
    refuse(
      'PAYMENT_WEBHOOK_SECRET',
      'PAYMENT_WEBHOOK_SECRET must be the whole signing secret of the webhook endpoint, starting with whsec_',
    );
  }
  for (const key of ['PAYMENT_API_URL', 'PAYMENT_PAGE_ORIGIN', 'PUBLIC_LINK_BASE_URL'] as const) {
    const value = cfg[key];
    if (value === undefined || value.startsWith('https://')) continue;
    if (!production && LOOPBACK.test(value)) continue;
    refuse(
      key,
      `${key} must be an https address${production ? ' in production' : ' (or one on this machine)'} (§4.14 encrypted transport)`,
    );
  }
}

/**
 * The browser app is on only with everything its sign-in needs (ADR-010, §4.14): the managed
 * sign-in service, the app's own client there, and the one origin its requests may come from. That
 * origin is compared as a whole string, so it is written exactly as a browser sends it.
 */
function checkCustomerWebSettings(
  cfg: {
    NODE_ENV: string;
    AUTH_MODE: string;
    CUSTOMER_WEB: boolean;
    CUSTOMER_WEB_ORIGIN?: string | undefined;
    AUTH_CUSTOMER_WEB_CLIENT_ID?: string | undefined;
  },
  ctx: z.RefinementCtx,
): void {
  if (!cfg.CUSTOMER_WEB) return;
  const refuse = (key: string, message: string): void => {
    ctx.addIssue({ code: 'custom', path: [key], message });
  };
  if (cfg.AUTH_MODE !== 'oidc') {
    refuse('CUSTOMER_WEB', 'CUSTOMER_WEB=on needs AUTH_MODE=oidc (a managed sign-in service)');
  }
  if (cfg.AUTH_CUSTOMER_WEB_CLIENT_ID === undefined) {
    refuse(
      'AUTH_CUSTOMER_WEB_CLIENT_ID',
      "AUTH_CUSTOMER_WEB_CLIENT_ID is required when CUSTOMER_WEB=on (the browser app's own client id at the sign-in service)",
    );
  }
  const origin = cfg.CUSTOMER_WEB_ORIGIN;
  if (origin === undefined) {
    refuse(
      'CUSTOMER_WEB_ORIGIN',
      'CUSTOMER_WEB_ORIGIN is required when CUSTOMER_WEB=on (the address of the browser app, such as https://play.example.org)',
    );
    return;
  }
  const exact = URL.canParse(origin) && new URL(origin).origin === origin;
  const encrypted =
    origin.startsWith('https://') || (cfg.NODE_ENV !== 'production' && LOOPBACK.test(origin));
  if (!exact || !encrypted) {
    refuse(
      'CUSTOMER_WEB_ORIGIN',
      'CUSTOMER_WEB_ORIGIN must be an https address alone, in lower case, without a path or a slash at the end, such as https://play.example.org',
    );
  }
}

/** What a real email adapter cannot run without, and why (§5.2, DEC-020). */
const EMAIL_ADAPTER_NEEDS = {
  MESSAGING_EMAIL_API_KEY: "the email service's API key",
  MESSAGING_EMAIL_FROM: 'the address emails come from',
  MESSAGING_EMAIL_REPLY_TO: 'the inbox that answers to emails go to',
  MESSAGING_EMAIL_WEBHOOK_SECRET:
    'the signing secret of its delivery webhook, so a bounce or complaint is believed only when the service sent it',
  PUBLIC_LINK_BASE_URL: 'the public address the links in emails are built on',
  PUBLIC_LINK_SECRET: 'the secret that signs unsubscribe links',
} as const;

/**
 * A real messaging adapter runs only with every setting it needs (§5.2, DEC-020), so a deployment
 * that half-configured email refuses to boot instead of failing one message at a time. The gate's
 * recorded decision is checked where every real adapter registers (`IntegrationRegistry`).
 */
function checkMessagingSettings(
  cfg: Partial<Record<keyof typeof EMAIL_ADAPTER_NEEDS, string | undefined>> & {
    NODE_ENV: string;
    MESSAGING_EMAIL_PROVIDER?: string | undefined;
    MESSAGING_PUSH_PROVIDER?: string | undefined;
    MESSAGING_EMAIL_API_URL: string;
    MESSAGING_PUSH_ACCESS_TOKEN?: string | undefined;
    MESSAGING_PUSH_API_URL: string;
  },
  ctx: z.RefinementCtx,
): void {
  const refuse = (key: string, message: string): void => {
    ctx.addIssue({ code: 'custom', path: [key], message });
  };
  if (cfg.MESSAGING_EMAIL_PROVIDER === 'resend') {
    for (const key of Object.keys(EMAIL_ADAPTER_NEEDS) as Array<keyof typeof EMAIL_ADAPTER_NEEDS>) {
      if (cfg[key] === undefined) {
        refuse(
          key,
          `${key} is required when MESSAGING_EMAIL_PROVIDER=resend (${EMAIL_ADAPTER_NEEDS[key]})`,
        );
      }
    }
    if (
      cfg.MESSAGING_EMAIL_WEBHOOK_SECRET !== undefined &&
      !/^whsec_[A-Za-z0-9+/]{16,}={0,2}$/.test(cfg.MESSAGING_EMAIL_WEBHOOK_SECRET)
    ) {
      refuse(
        'MESSAGING_EMAIL_WEBHOOK_SECRET',
        'MESSAGING_EMAIL_WEBHOOK_SECRET must be the whole signing secret of the webhook endpoint, starting with whsec_',
      );
    }
  }
  if (cfg.MESSAGING_PUSH_PROVIDER === 'expo' && cfg.MESSAGING_PUSH_ACCESS_TOKEN === undefined) {
    refuse(
      'MESSAGING_PUSH_ACCESS_TOKEN',
      "MESSAGING_PUSH_ACCESS_TOKEN is required when MESSAGING_PUSH_PROVIDER=expo (the push service's access token, so nobody else can push to our devices)",
    );
  }
  if (cfg.NODE_ENV !== 'production') return;
  for (const key of [
    'PUBLIC_LINK_BASE_URL',
    'MESSAGING_EMAIL_API_URL',
    'MESSAGING_PUSH_API_URL',
  ] as const) {
    const value = cfg[key];
    if (value !== undefined && !value.startsWith('https://')) {
      refuse(key, `${key} must be an https address in production (§4.14 encrypted transport)`);
    }
  }
}

export type AppConfig = z.infer<typeof ConfigSchema> & {
  /** Each module's parsed settings section (`defineModuleSettings`, K-15), by module name. */
  readonly moduleSettings: Readonly<Record<string, Readonly<Record<string, unknown>>>>;
  /**
   * The policy settings this process runs without (`policySetting`): whoever deploys is told, in
   * the start-up log and on the staff settings screen, what does not work until they are set.
   */
  readonly unsetPolicySettings: readonly UnsetPolicySetting[];
};

/** One policy setting with no value: its environment variable and what follows from that. */
export interface UnsetPolicySetting {
  readonly name: string;
  readonly effect: string;
}

// ---------------------------------------------------------------------------------------------
// Module settings (K-15, IF-43)
// ---------------------------------------------------------------------------------------------

export interface ModuleSettingsDefinition<S extends z.ZodRawShape> {
  readonly module: string;
  /** The environment variable prefix: the upper-case module name and `_`. */
  readonly prefix: string;
  readonly schema: z.ZodObject<S>;
  /** The injection token of the parsed section (`MODULE_SETTINGS(module)`). */
  readonly token: symbol;
}

/** The parsed settings type of a definition. */
export type ModuleSettingsOf<D> =
  D extends ModuleSettingsDefinition<infer S> ? z.infer<z.ZodObject<S>> : never;

const moduleSettingsDefinitions = new Map<string, ModuleSettingsDefinition<z.ZodRawShape>>();
const MODULE_NAME = /^[a-z]+$/;
const SETTING_KEY = /^[A-Z][A-Z0-9_]*$/;

/** The injection token of a module's parsed settings section. */
export function MODULE_SETTINGS(module: string): symbol {
  return Symbol.for(`sportspark:module-settings:${module}`);
}

/**
 * Registers a module's settings section (K-15, IF-43): each key is read from the environment
 * variable `<MODULE>_<KEY>` (for example `WORKFORCE_OFFICIAL_TURNAROUND_MINUTES`) and validated by
 * `loadConfig` at boot like the kernel's own settings, so a malformed value refuses boot. A policy
 * value is declared optional with no default (`policySetting`, K-00 (i)): absent, the module
 * applies its documented conservative behaviour; a technical value may default
 * (`technicalSetting`). Call it at module top level, before the configuration is loaded.
 */
export function defineModuleSettings<S extends z.ZodRawShape>(
  module: string,
  shape: S,
): ModuleSettingsDefinition<S> {
  if (!MODULE_NAME.test(module))
    throw new Error(`module settings name ${module} must be lower-case`);
  for (const key of Object.keys(shape)) {
    if (!SETTING_KEY.test(key)) {
      throw new Error(
        `module setting ${module}.${key} must be an upper-case name such as LEAD_DAYS`,
      );
    }
  }
  const existing = moduleSettingsDefinitions.get(module);
  if (existing) {
    if (existing.schema.shape === shape) return existing as unknown as ModuleSettingsDefinition<S>;
    throw new Error(`module settings for ${module} are already defined`);
  }
  const definition: ModuleSettingsDefinition<S> = {
    module,
    prefix: `${module.toUpperCase()}_`,
    schema: z.object(shape),
    token: MODULE_SETTINGS(module),
  };
  moduleSettingsDefinitions.set(
    module,
    definition as unknown as ModuleSettingsDefinition<z.ZodRawShape>,
  );
  return definition;
}

const unsetEffects = new WeakMap<z.ZodType, string>();
const UNDESCRIBED_EFFECT = 'The careful behaviour described where the setting is defined applies.';

/**
 * A policy value: optional, no default (absent = the item's conservative behaviour). `whenUnset`
 * says in plain words what staff and customers notice while it has no value; it is shown to
 * whoever runs the system (`unsetPolicySettings`).
 */
export function policySetting<T extends z.ZodType>(schema: T, whenUnset?: string) {
  const setting = schema.optional();
  unsetEffects.set(setting, whenUnset ?? UNDESCRIBED_EFFECT);
  return setting;
}

/** Every policy setting of every module: its environment variable and what being unset means. */
export function policySettingList(): Array<UnsetPolicySetting & { module: string; key: string }> {
  return moduleSettingsDefinitionList().flatMap((definition) =>
    Object.entries(definition.schema.shape).flatMap(([key, schema]) => {
      const effect = unsetEffects.get(schema as z.ZodType);
      return effect === undefined
        ? []
        : [{ module: definition.module, key, name: `${definition.prefix}${key}`, effect }];
    }),
  );
}

/** One line per policy setting without a value, for the start-up log of a deployed process. */
export function unsetPolicySettingLines(
  config: Pick<AppConfig, 'NODE_ENV' | 'unsetPolicySettings'>,
): string[] {
  if (config.NODE_ENV !== 'production') return [];
  return config.unsetPolicySettings.map(({ name, effect }) => `${name} is not set. ${effect}`);
}

/** A technical value (interval, batch size, retry threshold): may default. */
export function technicalSetting<T extends z.ZodType>(schema: T, fallback: z.input<T>) {
  return schema.default(fallback as never);
}

/** The defined module settings sections (for .env documentation and tests). */
export function moduleSettingsDefinitionList(): ReadonlyArray<
  ModuleSettingsDefinition<z.ZodRawShape>
> {
  return [...moduleSettingsDefinitions.values()].sort((a, b) => a.module.localeCompare(b.module));
}

function parseModuleSettings(env: NodeJS.ProcessEnv): {
  settings: Record<string, Record<string, unknown>>;
  issues: string[];
} {
  const settings: Record<string, Record<string, unknown>> = {};
  const issues: string[] = [];
  for (const definition of moduleSettingsDefinitions.values()) {
    const raw: Record<string, unknown> = {};
    for (const key of Object.keys(definition.schema.shape)) {
      const value = env[`${definition.prefix}${key}`];
      if (value !== undefined && value !== '') raw[key] = value;
    }
    const parsed = definition.schema.safeParse(raw);
    if (parsed.success) settings[definition.module] = parsed.data as Record<string, unknown>;
    else {
      for (const issue of parsed.error.issues) {
        issues.push(`  ${definition.prefix}${issue.path.join('.')}: ${issue.message}`);
      }
    }
  }
  return { settings, issues };
}

export { CLIENT_APPS, CLIENT_PLATFORMS };
/** `<app>-<platform>` → minimum supported version (DEC-061 pending; empty by default). */
export type ClientMinimums = Readonly<Record<string, string>>;

const VERSION = /^\d+\.\d+\.\d+$/;

function parseClientMinimums(value: string, ctx: z.RefinementCtx): ClientMinimums {
  const out: Record<string, string> = {};
  for (const entry of value
    .split(',')
    .map((e) => e.trim())
    .filter(Boolean)) {
    const [client, version] = entry.split('=').map((p) => p.trim());
    const [app, platform] = (client ?? '').split('-');
    if (
      !version ||
      !VERSION.test(version) ||
      !(CLIENT_APPS as readonly string[]).includes(app ?? '') ||
      !(CLIENT_PLATFORMS as readonly string[]).includes(platform ?? '')
    ) {
      ctx.addIssue({
        code: 'custom',
        message: `CLIENT_MIN_VERSIONS entry "${entry}" must be <mobile|staff>-<ios|android|web>=<major.minor.patch>`,
      });
      continue;
    }
    out[`${app}-${platform}`] = version;
  }
  return out;
}

const ORIGIN = /^https?:\/\/[A-Za-z0-9.-]+(?::\d{1,5})?$/;

/** `https://a.example,https://b.example` → exact origins; `*` is kept so production can refuse it. */
function parseOrigins(
  value: string | undefined,
  ctx: z.RefinementCtx,
): readonly string[] | undefined {
  if (value === undefined || value.trim() === '') return undefined;
  const origins = value
    .split(',')
    .map((o) => o.trim())
    .filter(Boolean);
  for (const origin of origins) {
    if (origin !== '*' && !ORIGIN.test(origin)) {
      ctx.addIssue({
        code: 'custom',
        message: `CORS_ALLOWED_ORIGINS entry "${origin}" must be an exact origin such as https://staff.example.org (scheme, host, optional port; no path)`,
      });
    }
  }
  return origins;
}

/** The routes' named rate limits (`DEFAULT_RATE_LIMITS` in http/rate-limit.ts). */
export const RATE_LIMIT_NAMES = [
  'dev_tokens',
  'claims',
  'invitations',
  'account_recovery',
  'public_views',
  'account_registration',
  'client_reports',
  'public_catalog',
  'web_sessions',
  'calendar_feeds',
  'payment_checks',
  'discount_codes',
] as const;
type RateLimitOverrides = Readonly<
  Partial<Record<(typeof RATE_LIMIT_NAMES)[number], { limit: number; windowSeconds: number }>>
>;

const TRUST_PROXY_WHAT_TO_SET =
  'Set the number of proxies in front of the API (for example 1 behind one load balancer), the addresses or subnets of those proxies (for example 10.0.0.0/8), or false when the API is reached directly.';
const TRUST_PROXY_NAMED_RANGES = ['loopback', 'linklocal', 'uniquelocal'];
const TRUST_PROXY_MAX_HOPS = 32;

/** The value Express is given: a hop count, a list of trusted senders, or a plain yes or no. */
export type TrustProxySetting = boolean | number | string;

function parseTrustProxy(
  value: string | undefined,
  ctx: z.RefinementCtx,
): TrustProxySetting | undefined {
  const text = value?.trim() ?? '';
  if (text === '') return undefined;
  const refuse = (message: string): undefined => {
    ctx.addIssue({ code: 'custom', message: `TRUST_PROXY: ${message} ${TRUST_PROXY_WHAT_TO_SET}` });
    return undefined;
  };
  if (text === 'true') return true;
  if (text === 'false' || text === 'none') return false;
  if (/^\d+$/.test(text)) {
    const hops = Number(text);
    if (hops === 0) return refuse('0 is not a hop count; use false when no proxy is in front.');
    if (hops > TRUST_PROXY_MAX_HOPS) {
      return refuse(`${text} proxies in front of the API is not a plausible hop count.`);
    }
    return hops;
  }
  const entries = text.split(',').map((entry) => entry.trim());
  for (const entry of entries) {
    if (!isTrustedSender(entry)) {
      return refuse(
        `"${entry}" is not an address, a subnet or one of ${TRUST_PROXY_NAMED_RANGES.join(', ')}.`,
      );
    }
  }
  return entries.join(',');
}

/** An IP address, a CIDR subnet, or one of the named private ranges Express knows. */
function isTrustedSender(entry: string): boolean {
  if (TRUST_PROXY_NAMED_RANGES.includes(entry)) return true;
  const [address, prefix, ...rest] = entry.split('/');
  if (!address || rest.length > 0) return false;
  const family = isIP(address);
  if (family === 0) return false;
  if (prefix === undefined) return true;
  if (!/^\d{1,3}$/.test(prefix)) return false;
  return Number(prefix) <= (family === 4 ? 32 : 128);
}

/** Whether the setting believes forwarded headers from any sender at all. */
export function trustsEveryProxy(setting: TrustProxySetting): boolean {
  if (setting === true) return true;
  if (typeof setting !== 'string') return false;
  return setting.split(',').some((entry) => {
    const [address, prefix] = entry.split('/');
    return prefix !== undefined && Number(prefix) === 0 && isIP(address ?? '') !== 0;
  });
}

function parseRateLimits(value: string, ctx: z.RefinementCtx): RateLimitOverrides {
  const out: Partial<
    Record<(typeof RATE_LIMIT_NAMES)[number], { limit: number; windowSeconds: number }>
  > = {};
  for (const entry of value
    .split(',')
    .map((e) => e.trim())
    .filter(Boolean)) {
    const match = /^([a-z_]+)=(\d+)\/(\d+)$/.exec(entry);
    const name = match?.[1] as (typeof RATE_LIMIT_NAMES)[number] | undefined;
    if (
      !match ||
      !name ||
      !RATE_LIMIT_NAMES.includes(name) ||
      Number(match[2]) < 1 ||
      Number(match[3]) < 1
    ) {
      ctx.addIssue({
        code: 'custom',
        message: `RATE_LIMITS entry "${entry}" must be <name>=<limit>/<seconds> with name one of ${RATE_LIMIT_NAMES.join(', ')}`,
      });
      continue;
    }
    out[name] = { limit: Number(match[2]), windowSeconds: Number(match[3]) };
  }
  return out;
}

function parseAlgorithms(value: string, ctx: z.RefinementCtx): readonly OidcAlgorithm[] {
  const algorithms = value
    .split(',')
    .map((a) => a.trim())
    .filter(Boolean);
  if (algorithms.length === 0) {
    ctx.addIssue({ code: 'custom', message: 'AUTH_ALLOWED_ALGS must name at least one algorithm' });
  }
  for (const algorithm of algorithms) {
    if (!(OIDC_ALGORITHMS as readonly string[]).includes(algorithm)) {
      ctx.addIssue({
        code: 'custom',
        message: `AUTH_ALLOWED_ALGS entry "${algorithm}" is not an accepted asymmetric algorithm (${OIDC_ALGORITHMS.join(', ')})`,
      });
    }
  }
  return algorithms as OidcAlgorithm[];
}

function parseSecondStepRoles(
  value: string | undefined,
  ctx: z.RefinementCtx,
): readonly StaffRole[] {
  if (value === undefined) return SECOND_STEP_ROLES_DEFAULT;
  if (value.trim() === 'none') return [];
  const names = value
    .split(',')
    .map((role) => role.trim())
    .filter(Boolean);
  const roles: StaffRole[] = [];
  for (const name of names) {
    const role = StaffRole.safeParse(name);
    if (role.success) roles.push(role.data);
    else {
      ctx.addIssue({
        code: 'custom',
        message: `AUTH_SECOND_STEP_ROLES entry "${name}" is not a staff role (${StaffRole.options.join(', ')}); none, on its own, asks nobody for a second step`,
      });
    }
  }
  if (names.length === 0) {
    ctx.addIssue({ code: 'custom', message: 'AUTH_SECOND_STEP_ROLES names no role' });
  }
  return [...new Set(roles)];
}

/** What a token says after a password alone; as proof of the second step it would turn it off. */
const PASSWORD_ALONE: readonly string[] = ['aal=aal1', 'amr=password', 'amr=pwd'];

function parseSecondStepClaims(
  value: string | undefined,
  ctx: z.RefinementCtx,
): readonly SecondStepClaim[] {
  return (value ?? '')
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean)
    .map((entry) => {
      const at = entry.indexOf('=');
      const claim = { name: entry.slice(0, at).trim(), value: entry.slice(at + 1).trim() };
      if (at < 1 || !claim.name || !claim.value) {
        ctx.addIssue({
          code: 'custom',
          message: `AUTH_SECOND_STEP_CLAIMS entry "${entry}" must be <claim>=<value>, for example aal=aal2`,
        });
      } else if (PASSWORD_ALONE.includes(`${claim.name}=${claim.value}`)) {
        ctx.addIssue({
          code: 'custom',
          message: `AUTH_SECOND_STEP_CLAIMS entry "${entry}" is what a sign-in with a password alone says; name what only the second step adds, for example aal=aal2`,
        });
      }
      return claim;
    });
}

const DECISION_REF = /^DEC-\d{3}$/;

/** `identity=DEC-018,payments=DEC-019` → gate → decision record. */
function parseProviderDecisions(
  value: string,
  ctx: z.RefinementCtx,
): Readonly<Partial<Record<z.infer<typeof ProviderGateSchema>, string>>> {
  const out: Partial<Record<z.infer<typeof ProviderGateSchema>, string>> = {};
  for (const entry of value
    .split(',')
    .map((e) => e.trim())
    .filter(Boolean)) {
    const [gate, decisionRef] = entry.split('=').map((p) => p.trim());
    const parsedGate = ProviderGateSchema.safeParse(gate);
    if (!parsedGate.success || !decisionRef || !DECISION_REF.test(decisionRef)) {
      ctx.addIssue({
        code: 'custom',
        message: `PROVIDER_DECISIONS entry "${entry}" must be <gate>=DEC-### with gate one of ${ProviderGateSchema.options.join(', ')}`,
      });
      continue;
    }
    out[parsedGate.data] = decisionRef;
  }
  return out;
}

/**
 * The adapter a provider-selection gate runs (§5.2): the configured choice, else the fake outside
 * production (production refuses an unset selector at boot, so it never falls through to here).
 */
export function providerSelection(config: AppConfig, key: ProviderSelector): ProviderChoice {
  const choice = config[key];
  if (choice) return choice;
  if (config.NODE_ENV === 'production') {
    throw new Error(`${key} must be set explicitly in production`);
  }
  return 'fake';
}

/** Who makes the database backups (§5.8); see `BACKUP_ARRANGEMENT`. */
export function backupArrangement(
  config: Pick<AppConfig, 'BACKUP_ARRANGEMENT' | 'BACKUP_DIR' | 'BACKUP_S3_ENDPOINT'>,
): 'scheduled' | 'managed' | 'none' {
  if (config.BACKUP_ARRANGEMENT) return config.BACKUP_ARRANGEMENT;
  return config.BACKUP_DIR || config.BACKUP_S3_ENDPOINT ? 'scheduled' : 'none';
}

/**
 * The build identifier a process reports as `APP_VERSION` (§5.8 rollback evidence, §6.8 item 11):
 * an explicit `APP_VERSION` wins (a named release), else the commit the image was built from
 * (`SOURCE_COMMIT`, set by the Dockerfile from the CI and deploy workflows), else the commit the
 * staging host deployed (`VERCEL_GIT_COMMIT_SHA`). Empty values and the image's `unknown`
 * placeholder count as unset; `undefined` lets the developer-build default (`0.1.0`) apply.
 */
export function buildVersion(env: NodeJS.ProcessEnv): string | undefined {
  const present = (value: string | undefined): string | undefined => {
    const trimmed = value?.trim();
    return trimmed && trimmed !== 'unknown' ? trimmed : undefined;
  };
  return (
    present(env['APP_VERSION']) ??
    present(env['SOURCE_COMMIT']) ??
    present(env['VERCEL_GIT_COMMIT_SHA'])
  );
}

/**
 * Reads and checks the whole configuration. An empty value counts as unset (an environment file
 * may list a variable without a value), so it gets its default or its "must be set" message.
 */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const present = Object.fromEntries(Object.entries(env).filter(([, value]) => value !== ''));
  const parsed = ConfigSchema.safeParse({ ...present, APP_VERSION: buildVersion(env) });
  const modules = parseModuleSettings(env);
  const lines = [
    ...(parsed.success
      ? []
      : parsed.error.issues.map((i) => `  ${i.path.join('.')}: ${i.message}`)),
    ...modules.issues,
  ];
  if (!parsed.success || lines.length > 0) {
    throw new Error(`Invalid configuration:\n${lines.join('\n')}`);
  }
  return {
    ...parsed.data,
    moduleSettings: modules.settings,
    unsetPolicySettings: policySettingList()
      .filter(({ module, key }) => modules.settings[module]?.[key] === undefined)
      .map(({ name, effect }) => ({ name, effect })),
  };
}

/**
 * The provider of a module's parsed settings section, injected with
 * `@Inject(MODULE_SETTINGS('<module>'))` (K-15, IF-43). Add it to the module's providers.
 */
export function moduleSettings(module: string): FactoryProvider {
  return {
    provide: MODULE_SETTINGS(module),
    inject: [APP_CONFIG],
    useFactory: (config: AppConfig) => {
      const section = config.moduleSettings[module];
      if (!section) {
        throw new Error(
          `no settings section for module ${module}: defineModuleSettings must run before the configuration is loaded`,
        );
      }
      return section;
    },
  };
}

/**
 * Where the browser app is while it is on (`CUSTOMER_WEB`), else null: every address this API gives
 * a family for it starts with this one (ADR-012).
 */
export function browserAppAddress(
  config: Pick<AppConfig, 'CUSTOMER_WEB' | 'CUSTOMER_WEB_ORIGIN'>,
): string | null {
  return config.CUSTOMER_WEB ? (config.CUSTOMER_WEB_ORIGIN ?? null) : null;
}
